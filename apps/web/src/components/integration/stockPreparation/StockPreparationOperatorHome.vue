<template>
  <div class="sp-home" data-testid="stock-prep-operator-home">
    <header ref="toolbar" class="sp-home__toolbar">
      <h2 class="sp-home__heading">{{ bi('备料工作台', 'Stock preparation') }}</h2>
      <label class="sp-home__search">
        <svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="7" /><path d="m16 16 5 5" /></svg>
        <input
          ref="searchInput" v-model="keyword" type="search" data-testid="stock-prep-operator-home-search"
          :aria-label="bi('搜索项目号或名称', 'Project number or name')" :readonly="!!pullingProjectNo"
          :placeholder="bi('搜索项目号或名称', 'Project number or name')"
          @keydown.esc="!pullingProjectNo && clearSearch()"
        >
      </label>
      <button
        v-if="allCards.length" type="button" class="sp-home__link sp-home__more-toggle"
        data-testid="stock-prep-operator-home-more-toggle"
        :aria-expanded="moreOpen" :aria-controls="moreFiltersId" @click="moreOpen = !moreOpen"
      >{{ bi('更多筛选', 'More filters') }}{{ moreCount ? bi(`（${moreCount}）`, ` (${moreCount})`) : '' }}</button>
      <button
        class="sp-home__quick" type="button"
        data-testid="stock-prep-home-quick-open" :disabled="!!pullingProjectNo"
        @click="submitSearch"
      >
        <svg aria-hidden="true" viewBox="0 0 24 24">
          <path v-if="canPull" d="M12 4v16M4 12h16" />
          <path v-else d="M3 6h7l2 3h9v10H3zM3 11h18" />
        </svg>
        {{ pullingProjectNo ? pullButtonLabel : canPull ? bi('拉取项目', 'Pull project') : bi('按项目号打开', 'Open by number') }}
      </button>
    </header>
    <div
      v-if="allCards.length" v-show="moreOpen" :id="moreFiltersId" class="sp-home__more-filters"
      data-testid="stock-prep-operator-home-more-filters"
    >
      <label>
        {{ bi('来源', 'Source') }}
        <select v-model="source" data-testid="stock-prep-operator-home-source" :disabled="!sourceAvailable">
          <option v-for="key in STOCK_PREP_PROJECT_QUERY_SOURCE_KEYS" :key="key" :value="key">{{ bi(...SOURCE_LABELS[key]) }}</option>
        </select>
      </label>
      <label>
        <input v-model="showDetails" type="checkbox" data-testid="stock-prep-operator-home-show-details">
        {{ bi('每行显示来源和最近导出', 'Show source and last export on each row') }}
      </label>
      <label v-if="removedCount > 0">
        <input v-model="includeRemoved" type="checkbox" data-testid="stock-prep-operator-home-include-removed">
        {{ bi(`一起显示已从列表移除的 ${removedCount} 个项目`, `Also show the ${removedCount} project(s) removed from this list`) }}
      </label>
      <p v-if="sourceHint" data-testid="stock-prep-operator-home-source-hint" :data-source-hint="sourceHint.key">
        {{ bi(sourceHint.zh, sourceHint.en) }}
      </p>
      <p v-if="memoryOnlyStatuses" data-testid="stock-prep-operator-home-status-note">
        {{ bi(
          '「受阻」「可导出」「未拉取」只统计这台电脑打开过的项目；项目清单本身只提供「待确认」的数量。',
          'Blocked, Ready to export and Not pulled only count projects this computer has opened. The project list itself reports only Pending.',
        ) }}
      </p>
    </div>
    <p
      v-if="searchHint || (pullError && !dismissedFeedback)" ref="pullFeedback" tabindex="-1" class="sp-home__pull-error" role="alert"
      data-testid="stock-prep-home-pull-error">
      {{ searchHint || pullError }}
      <button
        v-if="searchHint && typedNumber" type="button" class="sp-home__link"
        data-testid="stock-prep-home-use-typed-number" @click="pullOrOpen(typedNumber)"
      >{{ canPull ? bi(`就是这个项目号，拉取「${typedNumber}」`, `This is the full number: pull ${typedNumber}`)
        : bi(`就是这个项目号，打开「${typedNumber}」`, `This is the full number: open ${typedNumber}`) }}</button>
    </p>
    <p
      v-else-if="pullingProjectNo || (pullNotice && !dismissedFeedback)" ref="pullFeedback" tabindex="-1" class="sp-home__pull-banner" role="status"
      data-testid="stock-prep-home-pull-status">
      {{ pullNotice || pullStatusLabel }}
    </p>

    <p
      v-if="!directorySettled"
      class="sp-home__loading"
      data-testid="stock-prep-operator-home-loading"
      role="status"
    >
      {{ bi('正在读取您的项目清单…', 'Reading your project list…') }}
    </p>
    <p
      v-else-if="guidance && !projectTargets"
      class="sp-home__guidance"
      data-testid="stock-prep-operator-home-guidance"
    >
      {{ guidance }}
    </p>
    <p
      v-if="pullBanner"
      class="sp-home__pull-banner"
      data-testid="stock-prep-operator-home-pull-banner"
      :data-pull-banner="pullBanner.key"
    >
      {{ bi(pullBanner.text.zh, pullBanner.text.en) }}
    </p>

    <EmptyState
      v-if="emptyState && (emptyState !== 'nothing_today' || !(projectTargets || fillUnread))"
      class="sp-home__empty"
      :data-testid="'stock-prep-operator-home-empty'"
      :data-empty-state="emptyState"
      :title="emptyStateText.title"
      :hint="emptyStateText.hint"
    >
      <template v-if="emptyState !== 'nothing_today'" #action>
        <button type="button" class="sp-home__link" :disabled="!!pullingProjectNo" @click="searchInput?.focus()">
          {{ bi('输入项目号', 'Enter a project number') }}
        </button>
      </template>
    </EmptyState>
    <p
      v-if="hiddenCount > 0"
      class="sp-home__hidden-banner"
      data-testid="stock-prep-operator-home-hidden-banner"
    >
      {{ bi(`已从列表移除 ${hiddenCount} 个项目 · `, `Removed ${hiddenCount} project(s) from this list · `) }}
      <button
        type="button"
        class="sp-home__link"
        data-testid="stock-prep-operator-home-restore-all"
        @click="onRestoreAll"
      >
        {{ bi('全部恢复', 'Restore all') }}
      </button>
      <template v-if="removedMatchCount > 0">
        {{ bi(` · 其中 ${removedMatchCount} 个符合搜索 `, ` · ${removedMatchCount} match your search `) }}
        <button
          type="button" class="sp-home__link" data-testid="stock-prep-operator-home-show-removed"
          @click="includeRemoved = true"
        >{{ bi('一起显示', 'Show them') }}</button>
      </template>
    </p>

    <p
      v-if="removalNoticeText"
      class="sp-home__removed-notice"
      data-testid="stock-prep-operator-home-removed-notice"
      :data-notice-kind="removalNotice?.kind"
      role="status"
    >
      {{ bi(removalNoticeText[0], removalNoticeText[1]) }}
    </p>

    <p v-if="oldLinkExtra > 0" class="sp-home__hidden-banner" data-testid="stock-prep-operator-home-old-link-note">
      {{ bi(
        `您打开的是原「项目查询」的链接。按那一页的分类，还有 ${oldLinkExtra} 个项目也算「${stockPrepHomeStatusLabel(oldLinkStatus)[0]}」，在这里归在「待填写」或「待确认」。`,
        `This link was made on the former Project Query page. It also counted ${oldLinkExtra} more project(s) as ${stockPrepHomeStatusLabel(oldLinkStatus)[1]}; here they are under To fill or Pending.`,
      ) }}
    </p>

    <StockPreparationProjectSummary
      v-if="selection" ref="summaryEl" :scope="scope" :project-no="selection"
      :listed="!!selectedCard" :can-pull="canPull" :project-name="selectedCard?.projectName" :outside-list="selectionOutsideList"
      @close="closeSummary"
      @open-board="emit('open-project', selection)"
      @open-queue="emit('navigate-stage', 'confirmation-queue', selection)"
    />

    <p v-if="!cards.length && allArchivedCards.length && !archivedCards.length" class="sp-home__hidden-banner" data-testid="stock-prep-operator-home-archived-empty">
      {{ bi('没有符合条件的项目。请改一下搜索内容或「更多筛选」里的来源。', 'No matching projects. Change the search or the source under More filters.') }}
    </p>

    <section v-if="cards.length" class="sp-home__list" :aria-label="bi('项目列表', 'Projects')">
      <div class="sp-home__filterbar">
        <div class="sp-home__filters" role="group" :aria-label="bi('项目状态', 'Project status')" data-testid="stock-prep-operator-home-filters">
          <button
            v-for="filter in filters"
            :key="filter.key"
            type="button"
            class="sp-home__filter"
            :class="{ 'sp-home__filter--active': activeFilter === filter.key }"
            :data-testid="`stock-prep-operator-home-filter-${filter.key}`"
            :aria-pressed="activeFilter === filter.key ? 'true' : 'false'"
            :title="filter.key === 'ready' ? bi(readyTooltip.zh, readyTooltip.en) : undefined"
            @click="toggleFilter(filter.key)"
          >
            {{ filter.label }} <span v-if="countsKnown">{{ filter.count }}</span>
          </button>
        </div>
        <button
          v-if="pullProjects.length" type="button" class="sp-home__filter sp-home__filter--pull"
          :class="{ 'sp-home__filter--active': pullOnly }" :aria-pressed="pullOnly"
          data-testid="stock-prep-operator-home-pull-filter" @click="togglePullFilter"
        >
          {{ bi('只看物料变更确认', 'Material changes only') }} {{ matchingPullCount }}
        </button>
        <button
          v-if="isFiltered" type="button" class="sp-home__link"
          data-testid="stock-prep-operator-home-clear-search" @click="clearSearch"
        >{{ bi('清除筛选', 'Clear filters') }}</button>
      </div>
      <p v-if="fillUnread" class="sp-home__hidden-banner" data-testid="stock-prep-operator-home-counts-unread">
        {{ sharedPullUnread
          ? bi('暂时看不到拉取进度，导出已暂停。请稍后刷新。', 'Pull progress is unavailable. Refresh shortly to check which projects can be exported.')
          : bi('各项目填完了没有，现在还没有读到。过一会儿请刷新页面；一直这样请联系管理员。', 'Whether the projects are filled in has not been read yet. Refresh the page shortly; if it stays like this, contact an administrator.') }}
      </p>
      <div
        class="sp-home__cards" data-testid="stock-prep-operator-home-cards"
      >
        <div v-if="visibleCards.length" class="sp-home__columns" aria-hidden="true">
          <span>{{ bi('项目', 'Project') }}</span>
          <span>{{ bi('当前状态', 'Status') }}</span>
          <span>{{ bi('有效明细', 'Active rows') }}</span>
          <span>{{ projectTargets ? bi('最近拉取', 'Last pull') : bi('最近更新', 'Last update') }}</span>
          <span>{{ bi('操作', 'Actions') }}</span>
        </div>
        <!-- Nothing is said about matches until the list has been read: a link can start the page filtered. -->
        <p
          v-if="directorySettled && visibleCards.length === 0"
          class="sp-home__filter-empty"
          data-testid="stock-prep-operator-home-filter-empty"
          data-empty-state="filter_empty"
        >
          {{ !directoryAvailable
            ? bi('完整的项目清单这次没有读到，列表里只有这台电脑记得的项目，其中没有符合条件的。清除筛选后可以查看这些项目。', 'The full project list could not be read. This list only has projects this computer remembers, and none of them match. Clear filters to see them.')
            : groupUnread
            ? bi('这一类有哪些项目，现在还没有读到。选择「全部」查看项目。', 'Which projects are in this group has not been read yet. Select All to see the projects.')
            : searchTerm && !searchMatches.length && archivedCards.length
            ? bi(`未归档的项目里没有匹配的，下面「已归档」里有 ${archivedCards.length} 个。清除筛选后可以查看全部项目。`, `No match among projects that are not archived. ${archivedCards.length} under Archived below. Clear filters to see all projects.`)
            : searchTerm && !searchMatches.length && canPull
            ? bi('当前列表没有匹配的项目。输入完整项目号后点「＋ 拉取项目」查询 PLM，或清除筛选查看全部项目。', 'No matching project. Enter the full number and select Pull project to check PLM, or clear filters to see all projects.')
            : searchTerm || pullOnly || effectiveSource !== 'all'
            ? bi('当前列表中没有匹配的项目。清除筛选后可以查看全部项目。', 'No matches in this list. Clear filters to see all projects.')
            : bi('这一类现在一个项目都没有。选择「全部」查看其他项目。', 'Nothing is in this group right now. Select All to see other projects.') }}
        </p>
        <article
          v-for="card in visibleCards"
          :key="card.projectNo"
          class="sp-home__card"
          data-testid="stock-prep-operator-home-card"
          :data-project-no="card.projectNo"
          :data-posture="card.posture.key"
        >
          <header class="sp-home__card-head">
            <button
              type="button" class="sp-home__project-link" data-testid="stock-prep-home-project-sheet"
              :disabled="!!openingSheet || !!pullingProjectNo" @click="openSheet(card.projectNo)"
              :aria-label="sheetLinkLabel(card)"
            >
              <span v-if="card.projectName" class="sp-home__card-name">{{ card.projectName }}</span>
              <span class="sp-home__card-no">{{ card.projectNo }}</span>
            </button>
          </header>
          <div class="sp-home__status">
            <span
              class="sp-home__badge"
              :class="`sp-home__badge--${needsFill(card) ? 'primary' : card.posture.tone}`"
              data-testid="stock-prep-operator-home-card-badge"
            >{{ badgeText(card) }}</span>
            <button
              v-if="offersPull(card)" type="button" class="sp-home__card-open sp-home__status-action"
              data-testid="stock-prep-operator-home-pull-action" @click="openPull(card)"
            >{{ pullLabel(card) }}</button>
            <button
              v-if="hasStatusAction(card)" type="button" class="sp-home__card-open sp-home__status-action"
              data-testid="stock-prep-operator-home-card-action" :disabled="!directorySettled || exportingProjectNo === card.projectNo"
              @click="onCardAction(card)"
            >{{ cardActionLabel(card) }}</button>
            <p v-if="card.postureFromMemory" class="sp-home__card-note">
              {{ bi('这台电脑上次打开时的状态', 'As last known on this computer') }}
            </p>
            <p v-else-if="card.posture.key === 'unknown'" class="sp-home__card-note">
              {{ bi('进度可在项目页上方核对', 'Check progress at the top of the project page') }}
            </p>
            <p v-if="pullGapNote(card)" class="sp-home__card-note" data-testid="stock-prep-operator-home-pull-gap">
              {{ pullGapNote(card) }}
            </p>
            <p
              v-if="workNote(card)" class="sp-home__card-note"
              data-testid="stock-prep-operator-home-work-note"
            >{{ workNote(card) }}</p>
            <p v-if="isRemoved(card)" class="sp-home__card-note" data-testid="stock-prep-operator-home-removed-tag">
              {{ bi('已从列表移除', 'Removed from list') }}
            </p>
          </div>
          <div class="sp-home__quantity" :data-label="bi('有效明细 · ', 'Active rows · ')">
            <span v-if="activeCount(card.projectNo) !== null" data-testid="stock-prep-operator-home-card-rows" :title="rowCounts.get(card.projectNo)">
              {{ bi(`${activeCount(card.projectNo)} 行`, `${activeCount(card.projectNo)} rows`) }}
            </span>
            <span v-else-if="rowCounts.get(card.projectNo)" data-testid="stock-prep-operator-home-card-rows">{{ rowCounts.get(card.projectNo) }}</span>
            <span v-else class="sp-home__unavailable" :aria-label="bi('明细数未知', 'Count unknown')">—</span>
          </div>
          <div
            class="sp-home__updated" data-testid="stock-prep-operator-home-card-updated"
            :title="projectTargets ? bi('最近一次拉取的时间，不管有没有写入表格', 'Time of the last pull, whether or not it changed the sheet') : bi('最近一次 PLM 变更', 'Last change from PLM')"
          >{{ updatedAt(card.projectNo) || '—' }}</div>
          <div class="sp-home__card-actions">
            <button
              type="button" class="sp-home__card-action" data-testid="stock-prep-home-open-sheet"
              :disabled="!!openingSheet || !!pullingProjectNo"
              :aria-busy="openingSheet === card.projectNo"
              @click="openSheet(card.projectNo)"
            >
              {{ openSheetLabel(card) }}<svg aria-hidden="true" viewBox="0 0 24 24"><path d="m9 5 7 7-7 7"/></svg>
            </button>
            <button
              v-if="canPull" type="button" class="sp-home__card-open sp-home__card-pull"
              data-testid="stock-prep-home-pull-project" :disabled="!!pullingProjectNo"
              :aria-label="bi(`拉取项目 ${card.projectNo}`, `Pull project ${card.projectNo}`)"
              @click="requestPull(card.projectNo)"
            >{{ pullingProjectNo === card.projectNo ? pullButtonLabel : bi('拉取', 'Pull') }}</button>
            <button
              type="button"
              class="sp-home__card-open"
              data-testid="stock-prep-operator-home-card-open"
              @click="emit('open-project-settings', card.projectNo)"
            >
              {{ bi('表设置', 'Sheet settings') }}
            </button>
            <button
              v-if="offersDeferredLookup(card)" type="button" class="sp-home__card-open"
              data-testid="stock-prep-home-deferred-summary"
              :disabled="deferredLookup?.projectNo === card.projectNo && deferredLookup.status === 'loading'"
              @click="checkDeferred(card)"
            >{{ bi('查暂缓', 'Check deferrals') }}</button>
            <details
              class="sp-home__more" @keydown.esc.stop.prevent="closeActions($event, true)"
              @focusout="leaveActions"
            >
              <summary :aria-label="bi(`${card.projectNo} 的更多操作`, `More actions for ${card.projectNo}`)">
                <svg aria-hidden="true" viewBox="0 0 24 24">
                  <circle cx="5" cy="12" r="1.25" /><circle cx="12" cy="12" r="1.25" /><circle cx="19" cy="12" r="1.25" />
                </svg>
              </summary>
              <div class="sp-home__menu">
                <button
                  type="button" class="sp-home__card-open" data-testid="stock-prep-operator-home-card-summary"
                  @click="openSummary($event, card.projectNo)"
                >{{ bi('项目摘要', 'Project summary') }}</button>
                <button
                  v-if="!isRemoved(card)"
                  type="button"
                  class="sp-home__card-remove"
                  data-testid="stock-prep-operator-home-card-remove"
                  :disabled="!canRemoveCard(card)"
                  :title="!canRemoveCard(card) ? bi('有等您处理的事，不能移除', 'This card has something waiting on you — it cannot be removed') : undefined"
                  @click="removeFromList($event, card)"
                >
                  {{ bi('从列表移除', 'Remove from list') }}
                </button>
                <small>{{ isRemoved(card)
                  ? bi('已标记为从列表移除，点上方「全部恢复」可取消标记。', 'Marked as removed. Select “Restore all” above to undo this.')
                  : canRemoveCard(card)
                  ? bi('只隐藏本机入口，项目数据会保留。', 'Only hides this shortcut on this device.')
                  : bi('还有待办，暂时不能移除。', 'Finish pending work before removal.') }}</small>
              </div>
            </details>
          </div>
          <p v-if="showDetails" class="sp-home__card-notice" data-testid="stock-prep-operator-home-card-details">{{ detailsText(card.projectNo) }}</p>
          <p
            v-if="missingSheet === card.projectNo" class="sp-home__card-notice sp-home__card-notice--error"
            data-testid="stock-prep-home-sheet-unavailable" role="alert"
          >{{ sheetUnavailable }}</p>
          <p
            v-if="deferredLookup?.projectNo === card.projectNo && offersDeferredLookup(card)"
            class="sp-home__deferred-status" role="status" data-testid="stock-prep-operator-home-deferred-status"
          >
            <template v-if="deferredLookup.status === 'ready'">
              {{ deferredLookup.openCount === 0
                ? bi('当前表没有未处理的变更。', 'There are no open changes on this sheet.')
                : bi(`当前表还有 ${deferredLookup.openCount} 项未处理，其中 ${deferredLookup.deferredCount} 项已暂缓`,
                  `${deferredLookup.openCount} open on this sheet, including ${deferredLookup.deferredCount} deferred`) }}
            </template>
            <template v-else-if="deferredLookup.status === 'loading'">{{ bi('正在查询暂缓数…', 'Checking deferrals…') }}</template>
            <template v-else>{{ bi('暂缓数暂时无法核实。', 'The deferred count is unavailable.') }}</template>
          </p>
          <p
            v-if="exportNotice && exportNotice.projectNo === card.projectNo"
            class="sp-home__card-notice"
            :class="{ 'sp-home__card-notice--error': exportNotice.tone === 'error' }"
            :data-testid="exportNotice.tone === 'error'
              ? 'stock-prep-operator-home-card-error'
              : 'stock-prep-operator-home-card-export-empty'"
            role="status"
          >
            {{ bi(exportNotice.zh, exportNotice.en) }}
          </p>
        </article>
      </div>
    </section>

    <dialog ref="exportDialog" class="sp-home__export-dialog" aria-labelledby="sp-export-heading" @close="exportDialog?.open || (exportPreview = null)">
      <template v-if="exportPreview">
        <h3 id="sp-export-heading">{{ bi('导出预览', 'Export preview') }}</h3>
        <p>{{ [exportPreview.projectName, exportPreview.projectNo].filter(Boolean).join(' · ') }}</p>
        <p>{{ rowCounts.get(exportPreview.projectNo) || bi('尚未统计有效明细', 'Active count unavailable') }}</p>
        <fieldset class="sp-home__export-options">
          <legend>{{ bi('选择 Excel 内容', 'Choose workbook contents') }}</legend>
          <label>
            <input v-model="exportLayout" type="radio" name="export-layout" value="materials" />
            <span>{{ bi('物料清单', 'Materials list') }}
              <small>{{ bi('按原格式导出，供仓库和采购使用。', 'Standard format for warehouse and purchasing.') }}</small>
            </span>
          </label>
          <label>
            <input v-model="exportLayout" type="radio" name="export-layout" value="reconciliation" data-testid="stock-prep-export-reconciliation" />
            <span>{{ bi('BOM 对账明细', 'BOM reconciliation') }}
              <small>{{ bi('逐行列出路径、安装位置、用量和单位。信息不足的行标为待核。', 'Review each path, position, quantity and unit. Incomplete rows are flagged.') }}</small>
            </span>
          </label>
        </fieldset>
        <div><button class="sp-home__link" type="button" @click="exportDialog?.close()">{{ bi('取消', 'Cancel') }}</button>
          <button class="sp-home__quick" type="button" data-testid="stock-prep-export-confirm" @click="confirmPreviewExport">{{ bi('导出 Excel', 'Export Excel') }}</button>
        </div>
      </template>
    </dialog>

    <!-- 「已归档（N）」 (S3, ADR §5 「首页」): archived projects leave the main list above and wait here,
         collapsed, each with the 「已归档」 tag. Archiving changes no grant, so table access stays — the
         project's page says what an archived sheet can and cannot do. Absent when N = 0. -->
    <details
      v-if="archivedCards.length > 0"
      class="sp-home__archived"
      data-testid="stock-prep-operator-home-archived"
      :data-archived-count="archivedCards.length"
      :open="(fromQueryPage && activeFilter === 'all') || !!searchTerm"
    >
      <summary class="sp-home__archived-summary" data-testid="stock-prep-operator-home-archived-summary">
        {{ bi(archivedHeading.zh, archivedHeading.en) }}
      </summary>
      <ul class="sp-home__archived-list">
        <li
          v-for="card in archivedCards"
          :key="card.projectNo"
          class="sp-home__archived-item"
          data-testid="stock-prep-operator-home-archived-card"
          :data-project-no="card.projectNo"
        >
          <button
            type="button" class="sp-home__project-link" data-testid="stock-prep-home-project-sheet"
            :disabled="!!openingSheet || !!pullingProjectNo" @click="openSheet(card.projectNo)"
            :aria-label="sheetLinkLabel(card)"
          >
            <span v-if="card.projectName" class="sp-home__card-name">{{ card.projectName }}</span>
            <span class="sp-home__card-no">{{ card.projectNo }}</span>
          </button>
          <span
            class="sp-home__badge sp-home__badge--neutral"
            data-testid="stock-prep-operator-home-archived-tag"
          >{{ bi(overviewPlain('archived_tag').zh, overviewPlain('archived_tag').en) }}</span>
          <button
            type="button" class="sp-home__card-action" data-testid="stock-prep-home-open-sheet"
            :disabled="!!openingSheet || !!pullingProjectNo"
            :aria-busy="openingSheet === card.projectNo"
            @click="openSheet(card.projectNo)"
          >
            {{ openSheetLabel(card) }}<svg aria-hidden="true" viewBox="0 0 24 24"><path d="m9 5 7 7-7 7"/></svg>
          </button>
          <button
            type="button"
            class="sp-home__card-open"
            data-testid="stock-prep-operator-home-archived-open"
            @click="emit('open-project-settings', card.projectNo)"
          >
            {{ bi('表设置', 'Sheet settings') }}
          </button>
          <button
            type="button" class="sp-home__card-open" data-testid="stock-prep-operator-home-card-summary"
            @click="openSummary($event, card.projectNo)"
          >{{ bi('项目摘要', 'Project summary') }}</button>
          <span v-if="isRemoved(card)" data-testid="stock-prep-operator-home-removed-tag">{{ bi('已从列表移除', 'Removed from list') }}</span>
          <p v-if="showDetails" class="sp-home__card-notice" data-testid="stock-prep-operator-home-card-details">{{ detailsText(card.projectNo) }}</p>
          <p
            v-if="missingSheet === card.projectNo" class="sp-home__card-notice sp-home__card-notice--error"
            data-testid="stock-prep-home-sheet-unavailable" role="alert"
          >{{ sheetUnavailable }}</p>
        </li>
      </ul>
    </details>

    <footer class="sp-home__footer" data-testid="stock-prep-home-footer">
      <div v-if="cards.length && !groupUnread && (countsKnown || isFiltered)" class="sp-home__total" role="status" aria-atomic="true">
        <span v-if="countsKnown" data-testid="stock-prep-home-project-total">{{ bi(`共 ${visibleCards.length} 个项目`, `${visibleCards.length} projects`) }}</span>
        <span v-if="isFiltered">{{ bi('已筛选', 'Filtered') }}</span>
      </div>
      <div class="sp-home__tools" :class="{ 'sp-home__tools--expanded': toolsExpanded }">
        <div class="sp-home__tools-heading">
          <button type="button" class="sp-home__tools-title" data-testid="stock-prep-home-overview-title" @click="openFooterOverview">
            {{ bi('备料表与项目总览', 'Sheets and overview') }}
          </button>
          <button
            type="button" class="sp-home__tools-toggle" data-testid="stock-prep-home-overview-toggle"
            :aria-label="toolsExpanded ? bi('收起备料表与项目总览选项', 'Collapse sheet and overview options') : bi('展开备料表与项目总览选项', 'Expand sheet and overview options')"
            :aria-expanded="toolsExpanded" :aria-controls="overviewOptionsId" @click="toolsExpanded = !toolsExpanded">
            <span aria-hidden="true"></span>
          </button>
        </div>
        <p v-if="overviewLinkHint" role="status" data-testid="stock-prep-home-overview-hint">{{ overviewLinkHint }}</p>
        <!-- Keep the shared sheet and the registered project sheets distinct. -->
        <div v-show="toolsExpanded" :id="overviewOptionsId" class="sp-home__destinations">
          <p v-if="!fillTarget && !projectTargets">{{ bi('暂无可用的备料表或项目总览。', 'No sheets or overview are available.') }}</p>
          <p
            v-if="fillTarget"
            class="sp-home__fill"
            data-testid="stock-prep-operator-home-fill"
          >
            <button
              type="button"
              class="sp-home__link"
              data-testid="stock-prep-operator-home-open-multitable"
              @click="emit('open-multitable')"
            >
              {{ bi('打开备料多维表', 'Open the stock-preparation table') }}
            </button>
          </p>
          <div
            v-if="projectTargets"
            class="sp-home__project-sheets"
            data-testid="stock-prep-project-target-list"
            :data-registered-count="projectTargets.count"
          >
            <p class="sp-home__project-sheets-line">
              {{ bi(oneSheetPerProject.zh, oneSheetPerProject.en) }}
              {{ bi(`已经有 ${projectTargets.count} 个项目建了表。`, `${projectTargets.count} projects have a sheet.`) }}
            </p>
            <p
              v-if="showEnsureOverview || showRefreshOverview || overviewOpenTarget"
              class="sp-home__overview"
              data-testid="stock-prep-project-overview"
            >
              <button
                v-if="showEnsureOverview"
                type="button"
                class="sp-home__link"
                data-testid="stock-prep-project-overview-ensure"
                :disabled="overviewBusy"
                @click="onEnsureOverview"
              >
                {{ overviewBusy
                  ? bi(overviewPlain('overview_ensuring').zh, overviewPlain('overview_ensuring').en)
                  : bi(overviewPlain('overview_ensure_action').zh, overviewPlain('overview_ensure_action').en) }}
              </button>
              <button
                v-if="showRefreshOverview"
                type="button"
                class="sp-home__link"
                data-testid="stock-prep-project-overview-refresh"
                :disabled="overviewBusy"
                @click="onRefreshOverview"
              >
                {{ overviewBusy
                  ? bi(overviewPlain('overview_refreshing').zh, overviewPlain('overview_refreshing').en)
                  : bi(overviewPlain('overview_refresh_action').zh, overviewPlain('overview_refresh_action').en) }}
              </button>
              <button
                v-if="overviewOpenTarget"
                type="button"
                class="sp-home__link"
                data-testid="stock-prep-project-overview-open"
                @click="openFooterOverview"
              >
                {{ bi(overviewPlain('overview_open_action').zh, overviewPlain('overview_open_action').en) }}
              </button>
            </p>
            <p
              v-if="showOverviewAbsentHint"
              class="sp-home__overview-result"
              data-testid="stock-prep-project-overview-absent"
            >
              {{ bi(overviewPlain('overview_absent_hint').zh, overviewPlain('overview_absent_hint').en) }}
            </p>
            <p
              v-if="overviewNotice"
              class="sp-home__overview-result"
              data-testid="stock-prep-project-overview-result"
              :data-result="overviewNotice.kind"
              role="status"
            >
              {{ bi(overviewNoticeText.zh, overviewNoticeText.en) }}
              <span v-if="overviewNoticeText.zhNext">{{ bi(overviewNoticeText.zhNext, overviewNoticeText.enNext ?? '') }}</span>
              <code v-if="overviewNotice.kind === 'refused' && overviewNotice.code" class="sp-home__token">{{ overviewNotice.code }}</code>
            </p>
          </div>
        </div>
      </div>
      <details class="sp-home__quick-open" data-testid="stock-prep-operator-home-quick-open">
        <summary>{{ bi('列表说明', 'About this list') }}</summary>
        <p>{{ bi('点击项目名称、项目号或「打开表格」进入备料表。通过「表设置」查看和修改本项目的配置，项目进度在项目页上方。', 'Select a project name, number or Open table to view its sheet. Use Sheet settings for project options; progress is at the top of the project page.') }}</p>
        <p>{{ bi('原来的「项目查询」已并入这里：来源和最近导出在「更多筛选」里，项目摘要在每行的更多操作里。', 'The former Project Query page is part of this list: source and last export are under More filters, and the project summary is in each row’s More actions menu.') }}</p>
        <h3 class="sp-home__quick-open-title">{{ canPull ? bi('拉一个新项目', 'Pull a new project in') : bi('打开一个项目', 'Open a project') }}</h3>
        <p class="sp-home__quick-open-hint" data-testid="stock-prep-operator-home-quick-open-hint">
          <template v-if="projectTargets">{{ bi(oneSheetPerProject.zhNext ?? '', oneSheetPerProject.enNext ?? '') }}</template>
          <template v-else>{{ bi(
            '找不到号码?列表里有这台电脑最近开过的项目、平台登记的项目,以及备料表里已经有数据的项目(不论是谁拉进去的)。直接把号码打进去也一样能打开。',
            'Cannot find the number? The list includes projects this computer recently opened, platform-registered projects, and projects that already have data in the stock-preparation table, whoever pulled them in — typing the number in directly always works too.',
          ) }}</template>
        </p>
        <span v-if="fillTarget" class="sp-home__fill-hint">
          {{ bi(
            '请按项目号在备料表里找到您的项目。',
            'Find your project in the stock-preparation table by its project number.',
          ) }}
        </span>
        <p
          v-if="cards.length > 0"
          class="sp-home__cards-explainer"
          data-testid="stock-prep-operator-home-cards-explainer"
        >
          {{ bi(
            '列表中的项目是快捷入口，移除不会删除任何数据。重新登录后，本机记录的列表会清空，隐藏也会失效。',
            'These projects are shortcuts. Removing one does not delete any data. Signing in again clears what this computer remembers, including anything hidden.',
          ) }}
        </p>
      </details>
    </footer>
  </div>
</template>

<script setup lang="ts">
// 今天要处理 (P0-2) — the operator's task-oriented landing page, mounted by
// StockPreparationProjectBoardView.vue whenever no project number is open yet (§2.3: 寄生 in the
// existing `project-board` tab, ZERO tab-structure change).
//
// DATA SOURCE (D1=A). "目录 + 本机记忆两路并集" — both halves are HANDED to this component by the
// parent (which already loads the directory once and already owns the memory read, so a predread
// failure is absorbed exactly once, not doubled). See `operatorHomeCards.ts` for the per-field merge
// and why a directory row does NOT simply win.
//
// ONE DELIBERATE EXCEPTION (客户反馈 2026-09-24 #1a / A8): 从列表移除's hidden-project list. See the
// `remove-recent-project` emit's own comment for why this component reads/writes that ONE piece of
// storage itself instead of asking the parent.
//
// No per-card reads on mount. A click can export a ready project or fetch the current sheet's
// deferred count. The latter never loads a hold page, creates a receipt or changes the directory.
//
// One filled action for quick open. Per-project actions stay outlined.
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue'
import { readAuthSessionSignature } from '../../../composables/authPrincipal'
import { useAuth } from '../../../composables/useAuth'
import { useLocale } from '../../../composables/useLocale'
import { useStockPrepSessionGuard } from '../../../composables/useStockPrepSessionGuard'
import EmptyState from '../../status/EmptyState.vue'
import { readStockPrepBrowserScope } from '../../../utils/stockPrepBrowserScope'
import StockPreparationProjectSummary from './StockPreparationProjectSummary.vue'
import type { IntegrationScope } from '../../../services/integration/workbench'
import type { StockPreparationOperatorDirectory } from '../../../services/integration/stockPreparation/confirmationQueue'
import { homePendingWork } from '../../../services/integration/stockPreparation/operatorHomePending'
import { stockPrepPosture } from '../../../services/integration/stockPreparation/projectPosture'
import { readDeferredSummary } from '../../../services/integration/stockPreparation/deferredSummary'
import { canOpenStockPrepRefreshQueue } from '../../../services/integration/stockPreparation/workbenchAccess'
import { exportStockPreparationPrepLines } from '../../../services/integration/stockPreparation/confirmationQueue'
import {
  clearStockPrepHiddenProjects,
  HIDDEN_MAX_ENTRIES,
  readStockPrepHiddenProjects,
  removeStockPrepRecentProject,
  type StockPrepRecentProjectEntry,
} from '../../../services/integration/stockPreparation/operatorHomeMemory'
import {
  buildOperatorHomeCards,
  countActionableOperatorHomeCards,
  partitionOperatorHomeCards,
  resolveOperatorHomeEmptyState,
  sortOperatorHomeCards,
  stockPrepHomeStatusLabel,
  type StockPrepHomeCard,
} from '../../../services/integration/stockPreparation/operatorHomeCards'
import { stockPrepPullGapStep } from '../../../services/integration/stockPreparation/operatorNextStep'
import { stockPrepPullGap } from '../../../services/integration/stockPreparation/projectPosture'
import {
  resolveStockPrepPullBanner,
  STOCK_PREP_SOURCE_MVP_LABEL,
  stockPrepAccountRefusalPlain,
  stockPrepErrorPlain,
  stockPrepExportRefreshGatePlain,
  stockPrepExportTenantWallPlain,
  stockPrepHomeArchivedHeading,
  stockPrepProjectOverviewPlain,
  stockPrepProjectOverviewRefreshText,
  stockPrepProjectTargetPlain,
  stockPrepProjectTargetRowCountText,
  STOCK_PREP_TOOLTIP_READY_TO_EXPORT,
  type StockPrepPlainEntry,
} from '../../../services/integration/stockPreparation/plainLanguage'
import {
  createStockPreparationProjectTargetApi,
  ensureStockPreparationProjectOverview,
  isStockPrepProjectNo,
  probeStockPreparationProjectOverviewReadable,
  refreshStockPreparationProjectOverview,
  stockPrepProjectOverviewOpenTarget,
  type StockPrepProjectOverviewEnsureOutcome,
  type StockPrepProjectOverviewEnsureResult,
  type StockPrepProjectOverviewRefreshOutcome,
  type StockPrepProjectOverviewRefreshResult,
  type StockPrepProjectTargetList,
  type StockPreparationProjectTargetApi,
} from '../../../services/integration/stockPreparation/projectTarget'

import {
  matchesStockPrepProjectSource,
  stockPrepLastExportDisplay,
  stockPrepProjectQueryArchiveKnown,
  stockPrepProjectQuerySourceAvailable,
  stockPrepProjectSources,
  STOCK_PREP_PROJECT_QUERY_SOURCE_KEYS,
  type StockPrepListQuery,
  type StockPrepListStatusKey,
  type StockPrepProjectQuerySourceKey,
} from '../../../services/integration/stockPreparation/projectQuery'

const props = withDefaults(
  defineProps<{
    scope?: IntegrationScope
    /** Loaded once by the parent (StockPreparationProjectBoardView.vue) — this component fetches nothing. */
    directory?: StockPreparationOperatorDirectory | null
    /** False only while the parent's very first directory read is still in flight. True once it has
     *  settled either way — the two are different facts and this page says different things for them. */
    directoryLoaded?: boolean
    /** Why that read failed, when the server said so. */
    directoryErrorCode?: string | null
    /** This browser's memory of projects it opened before, read ONCE by the parent (D1=A's local half). */
    memory?: readonly StockPrepRecentProjectEntry[]
    /**
     * R-33 (2026-10-08): whether THIS viewer may pull from PLM — the parent passes the same predicate
     * its pull button renders on (`canRunStockPrepProjectSync`). `false` rewrites the three
     * pull-inviting lines on this page (empty-state action, fallback heading, no_projects hint) to
     * 「打开一个项目」 / 「由拉取人员拉取」, so a floor operator is never invited to do a step they
     * cannot. Defaults to `true` so a parent without a principal keeps today's words.
     */
    canPull?: boolean
    pullingProjectNo?: string
    pullPhase?: 'checking' | 'waiting'
    pullError?: string
    pullNotice?: string
    /** The PULL rail has a separate access predicate from running a project sync. */
    canOpenRefreshQueue?: boolean
    /**
     * S2 (R-36): the tenant's project-sheet registry list, loaded by the parent with the directory.
     * `null` = the server's switch is off (404 DISABLED) or the list was unreadable — the page then
     * says exactly what it said before S2.
     */
    projectTargets?: StockPrepProjectTargetList | null
    /** The registry list was not read (yet). Then no project with its own sheet is said to be ready: rows may be open. */
    countsUnread?: boolean
    /**
     * S3 (R-37): whether THIS viewer holds `projectOverview.refresh` — the parent resolves it from the
     * workbench manifest mirror (`grantedStockPrepCapabilities`), the same way it resolves the
     * archive / restore controls. Defaults to `false`: no principal, no button.
     */
    canRefreshOverview?: boolean
    /**
     * S3 fix round 1 (R6): whether THIS viewer holds `projectOverview.ensure` (PULL) — resolved by the
     * parent from the same manifest mirror. Defaults to `false`.
     */
    canEnsureOverview?: boolean
    /** Test seam ONLY (S3) — the project-target client for the refresh. Null in production: built from `scope`. */
    targetApi?: StockPreparationProjectTargetApi | null
    /** The filters the URL asks for. Read once, at setup; later changes go out as `list-query-change`. */
    listQuery?: StockPrepListQuery | null
  }>(),
  {
    scope: () => ({}),
    directory: null,
    directoryLoaded: false,
    directoryErrorCode: null,
    memory: () => [],
    canPull: true,
    pullingProjectNo: '',
    pullPhase: undefined,
    pullError: '',
    pullNotice: '',
    canOpenRefreshQueue: false,
    projectTargets: null,
    countsUnread: false,
    canRefreshOverview: false,
    canEnsureOverview: false,
    targetApi: null,
    listQuery: null,
  },
)

const emit = defineEmits<{
  /** Open this project's workspace — mirrors the board's own search box. */
  (e: 'open-project', projectNo: string): void
  /** Open the project page at its 「表设置」 section. */
  (e: 'open-project-settings', projectNo: string): void
  /** Open the project AND land directly in the confirmation queue, seeded with its number. */
  (e: 'open-project-in-queue', projectNo: string): void
  (e: 'open-project-in-refresh', projectNo: string): void
  (e: 'pull-project', projectNo: string): void
  /** Project and overview links send verified handles. Only the shared footer uses the default. */
  (e: 'open-multitable', target?: { sheetId: string; viewId: string }): void
  /** S3: the overview was refreshed — the parent re-reads the registry list (counts, handles). */
  (e: 'overview-refreshed', result: StockPrepProjectOverviewRefreshResult): void
  /** S3 fix round 1 (R6): the overview was created (or found) by a puller — the parent re-reads the list. */
  (e: 'overview-ensured', result: StockPrepProjectOverviewEnsureResult): void
  /**
   * 从列表移除 (客户反馈 2026-09-24 #1a / A8) — informational only. Every OTHER mutation on this page
   * follows the contract at the top of `props`: this component reads nothing from storage and asks the
   * parent to write. This one is the deliberate exception: `StockPreparationProjectBoardView.vue` is a
   * pinned file another concurrent PR (A6) is editing at the time of this change, so this component
   * calls `removeStockPrepRecentProject` / `readStockPrepHiddenProjects` itself (below) rather than
   * adding a parent-side listener, and keeps its own `hiddenProjectNos` state to react immediately.
   * This event still fires so a LATER pass can move the write up to the parent (restoring the usual
   * contract) without this component needing another change — the parent choosing not to listen today
   * changes nothing about what already happened.
   */
  (e: 'remove-recent-project', projectNo: string): void
  /** The filters, options or open summary changed. The shell mirrors them into the URL. */
  (e: 'list-query-change', query: StockPrepListQuery): void
  /** The shell's own navigation, for the summary's 「去数据冲突确认」. */
  (e: 'navigate-stage', viewKey: string, projectNo: string): void
}>()

const { locale } = useLocale()

const pullButtonLabel = computed(() => props.pullPhase === 'waiting' ? bi('等待确认', 'Awaiting confirmation')
  : props.pullPhase === 'checking' ? bi('正在查询 PLM…', 'Checking PLM…') : bi('拉取中…', 'Pulling…'))
const pullStatusLabel = computed(() => {
  const project = props.pullingProjectNo
  if (props.pullPhase === 'waiting') return bi(`项目 ${project} 等待确认，请核对下方提示。`, `Project ${project} is awaiting confirmation. Review the prompt below.`)
  if (props.pullPhase === 'checking') return bi(`正在查询 PLM，核对项目 ${project} 的物料…`, `Checking PLM for materials in project ${project}…`)
  return bi(`正在拉取项目 ${project}…`, `Pulling project ${project}…`)
})
function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

/**
 * The deep-link handle the SERVER issued for this tenant, or null. Read defensively: the key is
 * absent on a backend that predates it and on any read that did not opt into the union, and a
 * half-shaped object must render as 「没有」 rather than as a link to nothing.
 */
const fillTarget = computed(() => {
  const target = props.directory?.fillTarget
  if (!target || typeof target.sheetId !== 'string' || typeof target.viewId !== 'string') return null
  return target.sheetId.length > 0 && target.viewId.length > 0 ? target : null
})

const directoryProjects = computed(() => {
  const list = props.directory?.projects
  return Array.isArray(list) ? list : []
})

/**
 * 从列表移除 (客户反馈 2026-09-24 #1a / A8). Read once at setup — the same "no prop watch" posture
 * `recentProjects` takes in the parent — and mutated in place by `onRemoveCard` below rather than
 * re-read from storage on every render, so a removal is reflected the instant it happens with no extra
 * round trip through `props.scope`. See the `remove-recent-project` emit's own doc for why this
 * component owns this one read/write pair instead of the parent. Unhiding on a REOPEN happens inside
 * `recordStockPrepProjectVisit` itself (operatorHomeMemory.ts) — the parent already calls that on every
 * live posture change, so a project this browser hides and then reopens unhides on its own, with no
 * change needed here or in the parent for that half of the contract.
 */
const hiddenProjectNos = ref<Set<string>>(new Set(readStockPrepHiddenProjects(props.scope)))

/** [S2] How many projects this browser is currently choosing not to show — see `resolveOperatorHomeEmptyState`'s own doc for why the empty-state logic needs this, and the persistent banner below for why the UI does too. */
const pendingWork = computed(() => homePendingWork(props.directory, props.scope.tenantId))
// A local shortcut hidden yesterday must reappear when a change now needs review,
// even if the ordinary confirmation count is still zero.
const effectiveHidden = computed(() => new Set(
  [...hiddenProjectNos.value].filter(no => !pendingWork.value.has(no)),
))
const hiddenCount = computed(() => effectiveHidden.value.size)

/**
 * S3 (ADR §5 「首页」): the MAIN list excludes archived projects; they go to the collapsed
 * 「已归档（N）」 section below it. Every count on this page — the five chips, the guidance line, the
 * explainer — is over the main list; only the empty-state decision also counts the archived half, so
 * a tenant whose every project is archived is never told 「这里还没有您的项目」.
 */
const partitionedCards = computed(() => partitionOperatorHomeCards(allCards.value
  .filter(card => includeRemoved.value || !isRemoved(card))))
// Use the newest complete directory and registry snapshot. Never issue one request per project.
const targetRows = computed(() => {
  const indexed = new Map<string, StockPrepProjectTargetList['items'][number] | null>()
  for (const row of props.projectTargets?.items ?? []) {
    indexed.set(row.projectNo, indexed.has(row.projectNo) ? null : row)
  }
  return indexed
})
/**
 * The directory, with the row counts of the registry list: the directory can be read while edited sheets are still being
 * counted again, the list is read after that.
 */
const countedProjects = computed(() => directoryProjects.value.map((project) => {
  const rowCount = typeof project.archived === 'boolean' ? targetRows.value.get(project.projectNo ?? '')?.rowCount : null
  return typeof rowCount === 'number' ? { ...project, pulledRowCount: rowCount } : project
}))
const registeredNos = computed(() => new Set(directoryProjects.value.filter(({ archived }) => typeof archived === 'boolean').map(({ projectNo }) => projectNo)))
/** Shared projects use the write marks. Only projects with their own sheets depend on the registry counts. */
const sharedPullUnread = computed(() => props.directory?.pullProgressUnread === true)
const fillUnread = computed(() => sharedPullUnread.value || (props.countsUnread === true && registeredNos.value.size > 0))
/** Every project this page knows, including the ones this computer removed from the list. */
const allCards = computed(() => {
  const built = buildOperatorHomeCards(countedProjects.value, props.memory ?? [])
  if (!fillUnread.value) return sortOperatorHomeCards(built)
  // Neither the directory nor what this computer remembers says whether rows of a project sheet are still open.
  return sortOperatorHomeCards(built.map(card => card.posture.key === 'ready' && (sharedPullUnread.value || registeredNos.value.has(card.projectNo))
    ? { ...card, posture: stockPrepPosture({ progressUnknown: true }), postureFromMemory: false } : card))
})
const includeRemoved = ref(props.listQuery?.includeRemoved ?? false)
function isRemoved(card: StockPrepHomeCard): boolean {
  // The same exception the card builder makes: a project with live pending work is never hidden.
  return effectiveHidden.value.has(card.projectNo) && (card.pendingDecisionCount ?? 0) <= 0
}
const removedCount = computed(() => allCards.value.filter(isRemoved).length)

const cards = computed<StockPrepHomeCard[]>(() => partitionedCards.value.active)
const pullProjects = computed(() => cards.value.filter(card => pendingWork.value.get(card.projectNo)?.kind === 'pull'))
const allArchivedCards = computed<StockPrepHomeCard[]>(() => partitionedCards.value.archived)
/** Search and source apply to archived projects too, so a search finds every project. */
const archivedCards = computed(() => allArchivedCards.value.filter(card => matchesSearch(card) && matchesSource(card)))
const archivedHeading = computed(() => stockPrepHomeArchivedHeading(archivedCards.value.length))

const actionable = computed(() => countActionableOperatorHomeCards(cards.value))

const directorySettled = computed(() => props.directoryLoaded === true)
const directoryAvailable = computed(() => props.directory !== null)
/** Until the list was read, the rows are only what this computer remembers, so no count is the total. */
const countsKnown = computed(() => directorySettled.value && directoryAvailable.value)

const emptyState = computed(() => resolveOperatorHomeEmptyState({
  directorySettled: directorySettled.value,
  directoryAvailable: directoryAvailable.value,
  cardCount: cards.value.length + allArchivedCards.value.length,
  actionableCount: actionable.value.any || cards.value.filter(card => pendingWork.value.has(card.projectNo)).length,
  hiddenCount: hiddenCount.value,
}))

const EMPTY_STATE_TEXT: Record<string, { title: [string, string]; hint: [string, string] }> = {
  no_projects: {
    title: ['这里还没有您的项目', 'There is nothing here for you yet'],
    hint: [
      '输入完整项目号，点击「拉取项目」查询 PLM。新项目找到可拉取物料后会自动建表，试算后由您确认写入。',
      'Enter the full project number and select Pull project to check PLM. For a new project with available materials, the system creates its table and previews the changes for your confirmation.',
    ],
  },
  nothing_today: {
    title: ['今天没有等您的事', 'Nothing is waiting on you today'],
    hint: [
      // N1 (adversarial review 2026-09-26): this used to say 「最近开过的」, which is only true of a
      // MEMORY card — a directory-only card below may be one this browser has never opened at all.
      '下面是您能看到的项目,随时可以打开看看。',
      'Below are the projects you can see — open any of them whenever you like.',
    ],
  },
  directory_unavailable: {
    title: ['项目清单暂时读不到', 'The project list could not be read right now'],
    hint: ['这不影响您用项目号直接打开。', 'That does not stop you from opening a project directly by its number.'],
  },
}

const emptyStateText = computed(() => {
  const state = emptyState.value
  const entry = state ? EMPTY_STATE_TEXT[state] : null
  if (!entry) return { title: '', hint: '' }
  // The account is refused everywhere, so 「可以用项目号直接打开」 would be untrue.
  const refused = state === 'directory_unavailable' ? stockPrepAccountRefusalPlain(props.directoryErrorCode) : null
  if (refused) return { title: bi(refused.zh, refused.en), hint: bi(refused.zhNext ?? '', refused.enNext ?? '') }
  // R-33: a viewer who cannot pull is told who does, not 「可以自己拉」.
  if (state === 'no_projects' && !props.canPull) {
    return {
      title: bi(...entry.title),
      hint: bi(
        '备料从"把项目从 PLM 拉进来"开始,由拉取人员拉取。知道项目号可以直接打开查看。',
        'Stock preparation starts by pulling a project in from PLM — a pull operator (拉取人员) does that. If you know the number you can open it directly.',
      ),
    }
  }
  return { title: bi(...entry.title), hint: bi(...entry.hint) }
})

/**
 * 指引位, worded as §4.1 I-1 words it: the badge phrase becomes a SENTENCE
 * (「有 2 件事等您拿主意」), not a label spliced into one. Driven by the LIVE actionable count only —
 * a remembered conclusion may have been resolved by a colleague on another machine, and 「今天有 N 个
 * 项目在等您」 is an assertion about right now.
 */
const guidance = computed<string | null>(() => {
  if (emptyState.value) return null
  if (cards.value.some(card => {
    const work = pendingWork.value.get(card.projectNo)
    return work && work.kind !== 'regular'
  })) {
    return bi('待办按项目号汇总，打开后以当前表为准。物料变更确认和普通确认分开处理。',
      'Counts cover the whole project. Open it to see the current sheet. Material changes and regular confirmations are handled separately.')
  }
  const n = actionable.value.live
  if (n <= 0) return null
  const top = cards.value.find((card) => !card.postureFromMemory
    && (card.posture.key === 'pending_decision' || card.posture.key === 'blocked'))
  if (!top) return null
  const lead = top.posture.key === 'pending_decision'
    ? [
      `有 ${top.pendingDecisionCount ?? 0} 件事等您拿主意。`,
      `${top.pendingDecisionCount ?? 0} thing(s) need your call.`,
    ] as const
    : ['有零件在源系统里找不到,补齐之前写不进去。', 'Parts are missing in the source system; nothing can be written until they are fixed.'] as const
  return bi(
    `今天有 ${n} 个项目待处理。${top.projectNo} ${lead[0]}`,
    `${n} project(s) need attention today. ${top.projectNo} · ${lead[1]}`,
  )
})

/** I-20: the 可以导出 filter chip's tooltip. */
const readyTooltip = STOCK_PREP_TOOLTIP_READY_TO_EXPORT

// ── 一个项目一张备料表 (S2, R-36) ────────────────────────────────────────────────────────────────

const oneSheetPerProject: StockPrepPlainEntry = stockPrepProjectTargetPlain('home_one_sheet_per_project')
  ?? { zh: '', en: '' }

/**
 * ADR §7 「首页卡片:共 N 行(有效 M 行)」 — from the registry row of THIS card's project, and only
 * when the server counted (the registry's count columns are filled by the overview refresh, S3; until
 * then they are null and the card says nothing rather than 「0 行」).
 */
const rowCounts = computed(() => {
  const counts = new Map<string, string>()
  for (const row of props.projectTargets?.items ?? []) {
    if (counts.has(row.projectNo)) continue
    const text = row.status === 'absent' ? null : stockPrepProjectTargetRowCountText({
      rowCount: row.rowCount,
      activeRowCount: row.activeRowCount,
      rowCountBounded: row.countsBounded,
    })
    counts.set(row.projectNo, text ? bi(text.zh, text.en) : '')
  }
  return counts
})

// ── 项目总览表 (S3, ADR §5, register R-37) ──────────────────────────────────────────────────────────

function overviewPlain(id: string): StockPrepPlainEntry {
  return stockPrepProjectOverviewPlain(id) ?? { zh: id, en: id }
}

/** The last refresh / ensure answer on THIS page — it carries the handles before the parent's list re-read lands. */
const refreshedOverview = ref<{ sheetId: string; activeViewId: string | null } | null>(null)

function targetApiOf() {
  return props.targetApi ?? createStockPreparationProjectTargetApi(props.scope)
}

/** The overview's handles as known now: this page's last answer, else the server's list (only a STAMPED one). */
const overviewHandles = computed(() => stockPrepProjectOverviewOpenTarget(refreshedOverview.value)
  ?? (props.projectTargets?.overview?.status === 'ready' ? stockPrepProjectOverviewOpenTarget(props.projectTargets.overview) : null))

/**
 * S3 fix round 1 (R1): may THIS caller open the overview? The HOST answers (the multitable context's
 * `canRead` for the overview sheet) — a floor operator without the G1 READ grant is not offered a link
 * the host would refuse. Re-asked whenever the handles change; a stale answer is dropped.
 */
const overviewReadable = ref(false)
const overviewOptionsId = useId()
const toolsExpanded = ref(false)
const overviewLinkHint = ref('')
let overviewProbeGeneration = 0
let overviewClick = 0
watch(() => props.projectTargets, () => { refreshedOverview.value = null }, { flush: 'sync' })
watch([overviewHandles, () => props.scope.tenantId, () => props.scope.workspaceId, () => props.targetApi], async ([handles]) => {
  overviewProbeGeneration += 1
  const generation = overviewProbeGeneration
  overviewReadable.value = false
  overviewLinkHint.value = ''
  if (!handles) return
  const readable = await probeStockPreparationProjectOverviewReadable(targetApiOf(), handles)
  if (generation === overviewProbeGeneration) overviewReadable.value = readable
}, { immediate: true, flush: 'sync' })
async function openFooterOverview() {
  if (!deferredSession.current()) return
  const handles = overviewHandles.value
  const click = ++overviewClick
  const generation = overviewProbeGeneration
  if (!handles) {
    overviewLinkHint.value = overviewAbsent.value
      ? bi('项目总览尚未建立，请联系拉取人员。', 'The overview has not been created. Contact a pull operator.')
      : bi('项目总览不可用，请核对当前工作区和访问权限。', 'The overview is unavailable. Check the workspace and your access.')
    return
  }
  overviewLinkHint.value = ''
  const readable = await probeStockPreparationProjectOverviewReadable(targetApiOf(), handles)
  if (click !== overviewClick || generation !== overviewProbeGeneration || !deferredSession.current()) return
  if (readable) emit('open-multitable', handles)
  else overviewLinkHint.value = bi('无法打开项目总览，请核对访问权限后重试。', 'Cannot open the overview. Check your access and try again.')
}

/** 「打开项目总览」's target: handles the host said this caller can read — never a half link, never a guess. */
const overviewOpenTarget = computed(() => (overviewReadable.value ? overviewHandles.value : null))

/** The overview exists (the server reported it stamped, or this page just ensured / refreshed it). */
const overviewExists = computed(() => overviewHandles.value !== null)
const overviewAbsent = computed(() => !overviewExists.value && props.projectTargets?.overview?.status === 'absent')
const showRefreshOverview = computed(() => props.canRefreshOverview && overviewExists.value)
const showEnsureOverview = computed(() => props.canEnsureOverview && overviewAbsent.value)
const showOverviewAbsentHint = computed(() => overviewAbsent.value && !props.canEnsureOverview && props.canRefreshOverview)

const overviewBusy = ref(false)
const overviewNotice = ref<StockPrepProjectOverviewRefreshOutcome | StockPrepProjectOverviewEnsureOutcome | null>(null)
let overviewWorkspace = 0
watch([() => props.scope.tenantId, () => props.scope.workspaceId, () => props.targetApi], () => {
  overviewWorkspace++
  refreshedOverview.value = null
  overviewNotice.value = null
  overviewBusy.value = false
}, { flush: 'sync' })

/**
 * 刷新项目总览 — a write-shaped click, so its answer is VISIBLE either way (G3): the one result line,
 * or the refusal's plain sentence and code. The server re-checks the gate (OPERATE) and answers 404
 * DISABLED while the switch is off; this page only renders the button for a holder of the capability.
 */
async function onRefreshOverview(): Promise<void> {
  if (overviewBusy.value || !props.canRefreshOverview) return
  const workspace = overviewWorkspace
  overviewBusy.value = true
  overviewNotice.value = null
  try {
    const outcome = await refreshStockPreparationProjectOverview(targetApiOf())
    if (workspace !== overviewWorkspace || !deferredSession.current()) return
    overviewNotice.value = outcome
    if (outcome.kind === 'done') {
      refreshedOverview.value = { sheetId: outcome.result.sheetId, activeViewId: outcome.result.activeViewId }
      emit('overview-refreshed', outcome.result)
    }
  } finally {
    if (workspace === overviewWorkspace) overviewBusy.value = false
  }
}

/**
 * 建立项目总览 (S3 fix round 1, R6) — a puller's write-shaped click: the answer is visible either way. The
 * server re-checks the PULL gate and the switch; on success the parent re-reads the list (handles + status).
 */
async function onEnsureOverview(): Promise<void> {
  if (overviewBusy.value || !props.canEnsureOverview) return
  const workspace = overviewWorkspace
  overviewBusy.value = true
  overviewNotice.value = null
  try {
    const outcome = await ensureStockPreparationProjectOverview(targetApiOf())
    if (workspace !== overviewWorkspace || !deferredSession.current()) return
    overviewNotice.value = outcome
    if (outcome.kind === 'done') {
      refreshedOverview.value = { sheetId: outcome.result.sheetId, activeViewId: outcome.result.activeViewId }
      emit('overview-ensured', outcome.result)
    }
  } finally {
    if (workspace === overviewWorkspace) overviewBusy.value = false
  }
}

const overviewNoticeText = computed<StockPrepPlainEntry>(() => {
  const notice = overviewNotice.value
  if (!notice) return { zh: '', en: '' }
  if (notice.kind === 'done') {
    return 'fresh' in notice.result ? stockPrepProjectOverviewRefreshText(notice.result) : overviewPlain('overview_ensured')
  }
  // Follow-ups 2 (item 1): a cooldown after an INCOMPLETE refresh never says the numbers are current.
  if (notice.kind === 'cooled') return overviewPlain(notice.incomplete ? 'overview_cooled_incomplete' : 'overview_cooled')
  return stockPrepErrorPlain(notice.code ?? '')
})

/**
 * U2 契约 (P0 补项 5)'s three-sentence priority chain (see
 * `resolveStockPrepPullBanner`'s own comment in plainLanguage.ts for the priority order and why every
 * check is `=== true` / `=== false` rather than a truthiness test, never restated here).
 */
const pullBanner = computed(() => resolveStockPrepPullBanner(props.directory))

const toolbar = ref<HTMLElement>()
const searchInput = ref<HTMLInputElement>()
const keyword = ref(props.listQuery?.search ?? '')
const searchHint = ref('')
// Offered with the hint above: what was typed can be complete although it is part of a listed number, as P2026-1 is of P2026-10.
const typedNumber = ref('')
const dismissedFeedback = ref(false)
const pullFeedback = ref<HTMLElement>()
async function focusPullFeedback() {
  await nextTick()
  const feedback = pullFeedback.value ?? searchInput.value
  feedback?.focus({ preventScroll: true })
  feedback?.scrollIntoView?.({ block: 'nearest' })
}
defineExpose({ focusPullFeedback })
watch(keyword, () => {
  searchHint.value = ''
  dismissedFeedback.value = true
})
watch([() => props.pullError, () => props.pullNotice, () => props.pullingProjectNo], () => { dismissedFeedback.value = false })

function requestPull(projectNo: string) {
  if (!props.canPull || props.pullingProjectNo || !projectNo.trim()) return
  searchHint.value = ''
  dismissedFeedback.value = false
  emit('pull-project', projectNo.trim())
}

function pullOrOpen(projectNo: string) {
  typedNumber.value = ''
  if (props.canPull) requestPull(projectNo)
  else void openSheet(projectNo, true)
}

function submitSearch() {
  if (props.pullingProjectNo || openingSheet.value) return
  typedNumber.value = ''
  const value = keyword.value.trim()
  if (!value) {
    searchHint.value = bi('请先在搜索框输入完整项目号。', 'Enter the full project number in the search box.')
    searchInput.value?.focus()
    return
  }
  const byNumber = searchMatches.value.find(card => card.projectNo === value)
  const byName = searchMatches.value.filter(card => card.projectName === value)
  // A name that reads like a project number may be meant as one, so the person chooses.
  const mayBeNumber = isStockPrepProjectNo(value)
  const exact = byNumber ?? (byName.length === 1 && !mayBeNumber ? byName[0] : undefined)
  if (!exact && searchMatches.value.length) {
    searchHint.value = bi('请填写完整项目号，或在下方选择对应项目操作。', 'Enter the full project number or use the action on the matching row.')
    if (mayBeNumber) typedNumber.value = value
    searchInput.value?.focus()
    return
  }
  pullOrOpen(exact?.projectNo ?? value)
}
const searchTerm = computed(() => keyword.value.trim().toLowerCase())
const pullOnly = ref(props.listQuery?.pullOnly ?? false)
function matchesSearch(card: StockPrepHomeCard): boolean {
  return !searchTerm.value || card.projectNo.toLowerCase().includes(searchTerm.value)
    || (typeof card.projectName === 'string' && card.projectName.toLowerCase().includes(searchTerm.value))
}
const searchMatches = computed(() => cards.value.filter(matchesSearch))
const sourceMatches = computed(() => searchMatches.value.filter(matchesSource))
const removedMatchCount = computed(() => !searchTerm.value || includeRemoved.value ? 0
  : allCards.value.filter(card => isRemoved(card) && matchesSearch(card) && matchesSource(card)).length)
const matchingPulls = computed(() => sourceMatches.value.filter(card => pendingWork.value.get(card.projectNo)?.kind === 'pull'))
const matchingPullCount = computed(() => matchingPulls.value.length)
const filteredProjects = computed(() => pullOnly.value ? matchingPulls.value : sourceMatches.value)
const directoryRows = computed(() => new Map(directoryProjects.value.map(row => [row.projectNo, row])))

function activeCount(no: string) {
  const row = targetRows.value.get(no)
  const count = row?.activeRowCount
  if (row?.status !== 'active' || row.countsBounded !== false || count == null || count < 0 || !Number.isSafeInteger(count)) return null
  return count
}

function updatedAt(no: string) {
  // With one sheet per project nobody scans the sheets for their last PLM change; the registry knows the last pull.
  const row = directoryRows.value.get(no)
  const at = props.projectTargets ? targetRows.value.get(no)?.lastPullAt
    : row?.lastChangedFromPlmBounded === true ? null : row?.lastChangedFromPlmAt
  if (!at) return ''
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(locale.value, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date)
}

function needsFill(card: StockPrepHomeCard): boolean {
  if (card.postureFromMemory || card.posture.key !== 'ready' || pendingWork.value.has(card.projectNo)) return false
  const row = targetRows.value.get(card.projectNo)
  // Only active rows count as open. A count that stopped at its limit is a floor: what it found open is open.
  return row?.status === 'active' && !!row.sheetId && ((row.procurementOpenCount ?? 0) > 0 || (row.warehouseOpenCount ?? 0) > 0)
}

function listStatus(card: StockPrepHomeCard) {
  if (needsFill(card)) return 'fill'
  const work = pendingWork.value.get(card.projectNo)
  if (work && (work.kind === 'review' || work.kind === 'pull')) return 'pending_decision'
  return card.posture.key
}
const activeFilter = ref<StockPrepListStatusKey>(props.listQuery?.status ?? 'all')
const groupUnread = computed(() => fillUnread.value && (activeFilter.value === 'fill' || activeFilter.value === 'ready'))
const filters = computed(() => {
  const counts = new Map<string, number>()
  for (const card of filteredProjects.value) {
    const key = listStatus(card)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const order: StockPrepListStatusKey[] = ['all', 'pending_decision', 'fill', 'ready', 'blocked', 'not_pulled']
  return order.map(key => ({
    key,
    label: key === 'fill' ? bi('待填写', 'To fill') : bi(...stockPrepHomeStatusLabel(key)),
    // Not 0 while the counts are unread: every ready project then shows 「看不到进度」.
    count: key === 'all' ? filteredProjects.value.length : fillUnread.value && (key === 'fill' || key === 'ready') ? '—' : counts.get(key) ?? 0,
  })).filter(({ key, count }) => (key !== 'not_pulled' && key !== 'blocked') || count || activeFilter.value === key)
})

function toggleFilter(key: StockPrepListStatusKey): void {
  activeFilter.value = activeFilter.value === key ? 'all' : key
}

function togglePullFilter(): void {
  pullOnly.value = !pullOnly.value
  activeFilter.value = 'all'
}

function clearSearch(): void {
  keyword.value = ''
  pullOnly.value = false
  activeFilter.value = 'all'
  source.value = 'all'
}

watch([() => props.scope.tenantId, () => props.scope.workspaceId], () => {
  clearSearch()
  selection.value = ''
})
watch(pullProjects, projects => { if (!projects.length) pullOnly.value = false })
const visibleCards = computed(() => {
  if (activeFilter.value !== 'all') return filteredProjects.value.filter(card => listStatus(card) === activeFilter.value)
  // Keep the original priority of blockers. Within ready projects, show outstanding work first.
  return [...filteredProjects.value].sort((a, b) => a.posture.key === 'ready' && b.posture.key === 'ready'
    ? Number(needsFill(b)) - Number(needsFill(a)) : 0)
})

// ── 更多筛选 and 项目摘要: what the former 项目查询 page added ───────────────────────────────────────

const moreFiltersId = useId()
/** The link came from the former 项目查询 page, which listed archived projects under 「全部」 only. */
const fromQueryPage = props.listQuery?.fromQueryPage === true
const source = ref<StockPrepProjectQuerySourceKey>(props.listQuery?.source ?? 'all')
const showDetails = ref(props.listQuery?.showDetails ?? false)
const moreOpen = ref(source.value !== 'all' || showDetails.value || includeRemoved.value)

const SOURCE_LABELS: Record<StockPrepProjectQuerySourceKey, [string, string]> = {
  all: ['全部', 'All'],
  mvp: [STOCK_PREP_SOURCE_MVP_LABEL.zh, STOCK_PREP_SOURCE_MVP_LABEL.en],
  pull_target: ['自助拉取', 'Pulled in-house'],
  both: ['两者都有', 'Both'],
}
const sourceAvailable = computed(() => stockPrepProjectQuerySourceAvailable(props.directory))
/** 「全部」 whenever the control is disabled, so a link's `source=` cannot empty a list nobody can un-filter. */
const effectiveSource = computed(() => (sourceAvailable.value ? source.value : 'all'))
function matchesSource(card: StockPrepHomeCard): boolean {
  return matchesStockPrepProjectSource(stockPrepProjectSources(directoryRows.value.get(card.projectNo)), effectiveSource.value)
}

const isFiltered = computed(() => !!searchTerm.value || pullOnly.value || activeFilter.value !== 'all' || effectiveSource.value !== 'all')
const moreCount = computed(() => Number(effectiveSource.value !== 'all') + Number(showDetails.value)
  + Number(includeRemoved.value && removedCount.value > 0))

/** Why 来源 is greyed out: a list that could not be read is not the same as a server that sent no source. */
const sourceHint = computed(() => {
  if (sourceAvailable.value || !directorySettled.value) return null
  const ignored = source.value !== 'all'
  const ignoredZh = ignored ? '链接里带的来源筛选这次没有生效。' : ''
  const ignoredEn = ignored ? ' The source filter in the link did not take effect.' : ''
  return props.directory === null
    ? { key: 'directory_unavailable',
      zh: `项目清单这次没读到，所以不能按来源筛选；列表里是这台电脑记得的项目。${ignoredZh}`,
      en: `The project list could not be read, so filtering by source is unavailable. The list shows projects this computer remembers.${ignoredEn}` }
    : { key: 'not_reported',
      zh: `系统没有提供项目来源，这一项筛选用不了；列表不受影响。${ignoredZh}`,
      en: `The system did not report project sources, so this filter is unavailable. The list is unaffected.${ignoredEn}` }
})

/** A 0 on these statuses is not 「没有」 when only this computer's memory can report them. */
const memoryOnlyStatuses = computed(() => directorySettled.value && !stockPrepProjectQueryArchiveKnown(props.directory)
  && !allCards.value.some(card => card.postureFromMemory))

function detailsText(no: string): string {
  const row = directoryRows.value.get(no)
  const sources = stockPrepProjectSources(row)
  const origin = sources === null ? bi('看不到', 'Not visible')
    : (['mvp', 'pull_target'] as const).filter(key => sources.includes(key)).map(key => bi(...SOURCE_LABELS[key])).join(' + ') || '—'
  const at = row?.lastExportAt ?? null
  // 「从未导出过」 only when the server said it had read the whole export history.
  const display = row ? stockPrepLastExportDisplay(at, props.directory?.lastExportAtMayBeIncomplete) : 'unknown'
  const date = display === 'timestamp' ? new Date(at as string) : null
  const exported = display === 'never' ? bi('从未导出过', 'Never exported')
    : date && !Number.isNaN(date.getTime()) ? date.toLocaleString(locale.value) : '—'
  return bi(`来源：${origin} · 最近导出：${exported}`, `Source: ${origin} · Last export: ${exported}`)
}

/**
 * 项目查询 grouped by the project's posture alone. This list moves some of those projects to 待填写 or
 * 待确认, so an old link's status can show fewer of them; the line above the list says how many.
 */
const oldLinkStatus = computed(() => props.listQuery?.fromQueryPage && activeFilter.value === props.listQuery.status
  && activeFilter.value !== 'fill' ? activeFilter.value : 'all')
const oldLinkExtra = computed(() => oldLinkStatus.value === 'all' ? 0
  : filteredProjects.value.filter(card => card.posture.key === oldLinkStatus.value && listStatus(card) !== oldLinkStatus.value).length)

const selection = ref(props.listQuery?.selection ?? '')
const summaryEl = ref<InstanceType<typeof StockPreparationProjectSummary>>()
const selectedCard = computed(() => allCards.value.find(card => card.projectNo === selection.value))
const selectionOutsideList = computed(() => directorySettled.value && !!selectedCard.value
  && ![...visibleCards.value, ...archivedCards.value].some(card => card.projectNo === selection.value))
let summaryOpener: HTMLElement | null = null

async function openSummary(event: MouseEvent, no: string): Promise<void> {
  if (!deferredSession.current()) return
  const button = event.currentTarget as HTMLElement
  summaryOpener = button.closest('details.sp-home__more')?.querySelector('summary') ?? button
  if (summaryOpener !== button) closeActions(event)
  selection.value = no
  await nextTick()
  summaryEl.value?.focusTitle()
}

async function closeSummary(): Promise<void> {
  selection.value = ''
  await nextTick()
  ;(summaryOpener?.isConnected ? summaryOpener : searchInput.value)?.focus()
}

watch([keyword, activeFilter, pullOnly, source, selection, showDetails, includeRemoved], () => {
  emit('list-query-change', {
    search: keyword.value,
    status: activeFilter.value,
    source: source.value,
    selection: selection.value,
    pullOnly: pullOnly.value,
    showDetails: showDetails.value,
    includeRemoved: includeRemoved.value,
    fromQueryPage: false,
  })
})

// An empty table has a view too. Resolve it only on demand and never guess a destination
// from a remembered project, a row count or another project's sheet.
const openingSheet = ref('')
const missingSheet = ref('')
const sheetUnavailable = computed(() => bi(
  '暂时无法打开表格。请点「表设置」，在项目页上方核对是否已建表及访问权限。',
  'Cannot open this table. Choose Sheet settings, then check the sheet and your access at the top of the project page.',
))
function sheetLinkLabel(card: StockPrepHomeCard) {
  const name = [card.projectName, card.projectNo].filter(Boolean).join(' ')
  return bi('打开表格 ' + name, 'Open table ' + name)
}
function openSheetLabel(card: StockPrepHomeCard) {
  return openingSheet.value === card.projectNo ? bi('正在打开…', 'Opening…') : bi('打开表格', 'Open table')
}
let sheetAttempt = 0
watch([visibleCards, archivedCards, targetRows, () => props.targetApi, () => props.scope.tenantId,
  () => props.scope.workspaceId, () => props.pullingProjectNo], () => {
  sheetAttempt++
  openingSheet.value = missingSheet.value = ''
}, { flush: 'sync' })
onBeforeUnmount(() => { sheetAttempt++ })

async function openSheet(no: string, fromSearch = false) {
  if (!no || openingSheet.value || props.pullingProjectNo || !deferredSession.current()) return
  const attempt = ++sheetAttempt
  const row = targetRows.value.get(no)
  const sheet = row?.sheetId ?? null
  const current = () => attempt === sheetAttempt && deferredSession.current()
    && !props.pullingProjectNo && targetRows.value.get(no) === row
  function unavailable() {
    if (!current()) return
    if (fromSearch) searchHint.value = sheetUnavailable.value
    else missingSheet.value = no
  }
  searchHint.value = ''
  missingSheet.value = ''
  // A duplicate binding is ambiguous. A project missing from the list can still be
  // verified via the exact project endpoint, including a browser-only recent item.
  if (row === null || (row && (!sheet || row.status === 'absent'))) return unavailable()
  openingSheet.value = no
  try {
    const checked = await targetApiOf().readVerifiedSheet?.(no, sheet, current)
    if (!current()) return
    if (checked && 'none' in checked) {
      // Where the site uses no project sheets (whatever this page listed before), a project is worked on in its page,
      // as is an unlisted number typed in without a sheet. A sheet that cannot be read is never replaced by a page.
      if (checked.none === 'disabled' || (fromSearch && !row)) emit('open-project', no)
      else unavailable()
    } else if (checked?.sheetId && checked.viewId && (!sheet || checked.sheetId === sheet)) {
      emit('open-multitable', checked)
    } else unavailable()
  } catch {
    unavailable()
  } finally {
    if (attempt === sheetAttempt) openingSheet.value = ''
  }
}

type DeferredLookup =
  | { projectNo: string; status: 'loading' | 'unavailable' }
  | { projectNo: string; status: 'ready'; openCount: number; deferredCount: number }
const deferredLookup = shallowRef<DeferredLookup | null>(null)
const deferredSession = useStockPrepSessionGuard()
const auth = useAuth()
function hasDeferredGrant(): boolean {
  return props.canOpenRefreshQueue && canOpenStockPrepRefreshQueue(auth.getAccessSnapshot())
}
const deferredAllowed = computed(() => !deferredSession.expired.value && props.directoryLoaded && hasDeferredGrant())
function offersDeferredLookup(card: StockPrepHomeCard): boolean {
  return deferredAllowed.value && pendingWork.value.get(card.projectNo)?.kind === 'pull'
}

// Keep only the result requested on this screen. Changing the list or scope also retires in-flight reads.
watch([() => props.directory, visibleCards, deferredAllowed, () => props.scope.tenantId, () => props.scope.workspaceId],
  () => { deferredLookup.value = null }, { flush: 'sync' })

async function checkDeferred(card: StockPrepHomeCard): Promise<void> {
  if (!offersDeferredLookup(card) || !deferredSession.current() || !hasDeferredGrant()) {
    deferredLookup.value = null
    return
  }
  const projectNo = card.projectNo
  if (deferredLookup.value?.projectNo === projectNo && deferredLookup.value.status === 'loading') return
  const request = { projectNo, status: 'loading' } as const
  deferredLookup.value = request
  let result: DeferredLookup
  try {
    const counts = await readDeferredSummary(props.scope, projectNo)
    result = { projectNo, status: 'ready', ...counts }
  } catch {
    result = { projectNo, status: 'unavailable' }
  }
  if (deferredLookup.value !== request) return
  deferredLookup.value = deferredSession.current() && hasDeferredGrant() ? result : null
}

function badgeText(card: StockPrepHomeCard): string {
  if (needsFill(card)) return bi('待填写', 'To fill')
  if (props.projectTargets && !card.postureFromMemory && !pendingWork.value.has(card.projectNo) && card.posture.key === 'ready') return bi('可导出', 'Ready to export')
  if (props.projectTargets && pendingWork.value.get(card.projectNo)?.kind === 'regular') return bi('待确认', 'Pending')
  const work = pendingWork.value.get(card.projectNo)
  if (work?.kind === 'regular') return bi(card.posture.zh, card.posture.en)
  if (work?.kind === 'check') return bi('需核对项目', 'Check project')
  if (work?.ledger === null) return bi('普通确认数量未知', 'Regular count unavailable')
  if (work && card.posture.key === 'pending_decision') return bi(`待确认 ${card.pendingDecisionCount} 项`, `${card.pendingDecisionCount} pending`)
  return bi(card.posture.zh, card.posture.en)
}

function hasLedger(card: StockPrepHomeCard): boolean {
  const work = pendingWork.value.get(card.projectNo)
  return (work?.ledger ?? 0) > 0
}

function offersPull(card: StockPrepHomeCard): boolean {
  const work = pendingWork.value.get(card.projectNo)
  return props.canOpenRefreshQueue && (work?.kind === 'pull' || work?.kind === 'review')
}

function pullLabel(card: StockPrepHomeCard): string {
  const work = pendingWork.value.get(card.projectNo)
  if (work?.kind === 'review') return bi('查看变更待复核', 'Review changes')
  return work?.holds ? bi(`物料变更确认 ${work.holds} 项`, `Material changes (${work.holds})`) : bi('查看物料变更确认', 'View material changes')
}

function workNote(card: StockPrepHomeCard): string {
  const work = pendingWork.value.get(card.projectNo)
  if (!work || work.kind === 'regular') return ''
  if (work.kind === 'check') return bi('请在项目页上方核对拉取状态和待办', 'Check the pull status and pending items at the top of the project page')
  if (offersPull(card)) return ''
  return work.kind === 'review' ? bi('变更待复核，请联系拉取人员。', 'Ask a pull operator to review the changes.')
    : bi(`有${work.holds ? ' ' + work.holds + ' 项' : ''}物料变更等着确认，请联系拉取人员。`, 'Ask a pull operator to confirm the material changes.')
}

function pullGapNote(card: StockPrepHomeCard): string {
  if (card.posture.key !== 'pull_incomplete' || card.postureFromMemory) return ''
  const row = directoryRows.value.get(card.projectNo)
  const gap = stockPrepPullGap(row ?? {})
  if (!gap) return ''
  const step = stockPrepPullGapStep(gap, props.canPull, row?.pulledRowCount ?? null)
  return bi(step.zh, step.en)
}

function openPull(card: StockPrepHomeCard): void {
  if (offersPull(card)) emit('open-project-in-refresh', card.projectNo)
}

function hasStatusAction(card: StockPrepHomeCard): boolean {
  if (hasLedger(card)) return true
  if (needsFill(card) || pendingWork.value.has(card.projectNo)) return false
  return card.posture.key === 'blocked' || card.posture.key === 'ready'
}

function cardActionLabel(card: StockPrepHomeCard): string {
  const work = pendingWork.value.get(card.projectNo)
  if (props.projectTargets && work?.kind === 'regular') return bi('去确认', 'Review')
  if (work?.ledger) return bi('普通确认 ' + work.ledger + ' 项', 'Regular confirmations (' + work.ledger + ')')
  if (canPreviewExport(card)) return bi('导出预览', 'Preview export')
  if (card.posture.key === 'blocked') return bi('看缺哪些件', 'See which parts are missing')
  return bi('导出物料清单(Excel)', 'Export materials (Excel)')
}

/**
 * [S3, adversarial review 2026-09-26] A card the ledger says is waiting on this operator RIGHT NOW must
 * not even offer 从列表移除 — `buildOperatorHomeCards`'s own guard would keep it visible anyway (belt),
 * but disabling the button here (braces) means the notice below can never claim 已移除 for a card that
 * plainly did not go anywhere, and the operator gets told WHY before clicking rather than after.
 * `pendingDecisionCount` is only ever non-null on a `directory` card carrying a LIVE ledger count (see
 * its own field doc in operatorHomeCards.ts) — a memory-only card's `null` here always allows removal.
 */
function canRemoveCard(card: StockPrepHomeCard): boolean {
  return !pendingWork.value.has(card.projectNo) && (card.pendingDecisionCount ?? 0) <= 0
}

/**
 * 从列表移除 (客户反馈 2026-09-24 #1a / A8). The card may not actually leave the grid on this click —
 * `buildOperatorHomeCards` still shows a directory row with a LIVE `pendingDecisionCount > 0` — so the
 * confirmation line below is rendered at the page level, never inside the card's own DOM node, and
 * survives whether or not that node is still there after this render.
 *
 * [N4] Names the project and auto-clears after a short delay, rather than sitting on screen forever or
 * silently getting replaced by the next unrelated render.
 */
const REMOVAL_NOTICE_DISMISS_MS = 6000

const removalNotice = ref<{ projectNo: string; kind: 'removed' | 'limit_reached' } | null>(null)
let removalNoticeTimer: ReturnType<typeof setTimeout> | null = null

function clearRemovalNoticeTimer(): void {
  if (removalNoticeTimer !== null) {
    clearTimeout(removalNoticeTimer)
    removalNoticeTimer = null
  }
}

function showRemovalNotice(notice: { projectNo: string; kind: 'removed' | 'limit_reached' }): void {
  clearRemovalNoticeTimer()
  removalNotice.value = notice
  removalNoticeTimer = setTimeout(() => {
    removalNotice.value = null
    removalNoticeTimer = null
  }, REMOVAL_NOTICE_DISMISS_MS)
}

onBeforeUnmount(clearRemovalNoticeTimer)

/**
 * [S1] `removeStockPrepRecentProject` REFUSES rather than evicts once the hidden list is full — this
 * only updates `hiddenProjectNos` (so the grid actually changes) and emits `remove-recent-project` on
 * an ACTUAL hide (`'hidden'`), never on `'limit_reached'`: a card that stayed exactly where it was must
 * never be reported upstream as removed.
 */
function onRemoveCard(card: StockPrepHomeCard): void {
  if (!canRemoveCard(card)) return
  const result = removeStockPrepRecentProject(card.projectNo, props.scope)
  if (result === 'limit_reached') {
    showRemovalNotice({ projectNo: card.projectNo, kind: 'limit_reached' })
    return
  }
  hiddenProjectNos.value = new Set(hiddenProjectNos.value).add(card.projectNo)
  showRemovalNotice({ projectNo: card.projectNo, kind: 'removed' })
  emit('remove-recent-project', card.projectNo)
}

function closeActions(event: Event, restoreFocus = false): void {
  const menu = (event.currentTarget as HTMLElement).closest('details')
  if (!menu) return
  menu.open = false
  if (restoreFocus) menu.querySelector('summary')?.focus()
}

function leaveActions(event: FocusEvent): void {
  if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) closeActions(event)
}

async function removeFromList(event: MouseEvent, card: StockPrepHomeCard): Promise<void> {
  const button = event.currentTarget as HTMLButtonElement
  const wasInMenu = button.closest('details')?.open
  closeActions(event, true)
  onRemoveCard(card)
  if (wasInMenu) {
    await nextTick()
    if (!button.isConnected) toolbar.value?.querySelector<HTMLElement>('input, button')?.focus()
  }
}

/** 全部恢复 (S2) — clears every project this scope hid, on this one browser, right now. */
function onRestoreAll(): void {
  clearStockPrepHiddenProjects(props.scope)
  hiddenProjectNos.value = new Set()
  clearRemovalNoticeTimer()
  removalNotice.value = null
}

/**
 * [N4] Names the removed (or refused) project every time, rather than a generic sentence — the two
 * kinds are worded differently on purpose (S3/S1's own point): one claims a removal happened, the
 * other explicitly says it did not.
 */
const removalNoticeText = computed<readonly [string, string] | null>(() => {
  const notice = removalNotice.value
  if (!notice) return null
  if (notice.kind === 'limit_reached') {
    return [
      `隐藏列表已满(最多 ${HIDDEN_MAX_ENTRIES} 个),项目 ${notice.projectNo} 这次没有被移除。`,
      `The hidden list is full (limit ${HIDDEN_MAX_ENTRIES}) — project ${notice.projectNo} was not removed this time.`,
    ]
  }
  if (includeRemoved.value) return [
    '已标记为从列表移除；因为勾选了一起显示，它仍在下面。',
    'Marked as removed. It still appears below because you chose to show removed projects.',
  ]
  return [
    `已从这台电脑的列表里移除项目 ${notice.projectNo}。数据没有删除。点击「全部恢复」可重新显示。`,
    `Removed project ${notice.projectNo} from this computer's list. No data was deleted. Select Restore all to show it again.`,
  ]
})

// Shallow: a deep ref would hold a proxy, and confirming looks for this very card in the plain list.
const exportPreview = shallowRef<StockPrepHomeCard | null>(null)
const exportDialog = ref<HTMLDialogElement>()
const exportLayout = ref<'materials' | 'reconciliation'>('materials')
function canPreviewExport(card: StockPrepHomeCard) {
  return card.posture.key === 'ready' && !card.postureFromMemory && !needsFill(card)
    && targetRows.value.get(card.projectNo)?.status === 'active' && !pendingWork.value.has(card.projectNo)
}
watch([visibleCards, targetRows, () => props.scope.tenantId, () => props.scope.workspaceId], () => {
  exportPreview.value = null
  exportDialog.value?.close?.()
}, { flush: 'sync' })
function confirmPreviewExport() {
  const card = exportPreview.value
  if (!card || !canPreviewExport(card) || !visibleCards.value.includes(card) || !deferredSession.current()) return
  exportDialog.value?.close()
  void exportCard(card.projectNo, exportLayout.value === 'reconciliation' ? 'reconciliation' : undefined)
}
function onCardAction(card: StockPrepHomeCard): void {
  if (!hasStatusAction(card)) return
  if (canPreviewExport(card)) {
    exportLayout.value = 'materials'
    exportPreview.value = card
    exportDialog.value?.showModal()
    return
  }
  if (hasLedger(card)) {
    emit('open-project-in-queue', card.projectNo)
    return
  }
  if (card.posture.key === 'ready' && !pendingWork.value.has(card.projectNo)) {
    void exportCard(card.projectNo)
    return
  }
  emit('open-project', card.projectNo)
}

const exportingProjectNo = ref<string | null>(null)
const exportNotice = ref<{ projectNo: string; tone: 'error' | 'info'; zh: string; en: string } | null>(null)

/** The same authenticated-Blob download trigger StockPreparationProjectBoardView.vue uses (#5437). */
function triggerExportDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  URL.revokeObjectURL(url)
}

async function exportCard(projectNo: string, layout?: 'reconciliation'): Promise<void> {
  const signature = () => JSON.stringify([readAuthSessionSignature(), readStockPrepBrowserScope(), props.scope])
  const requested = signature()
  const sameSession = () => signature() === requested
  exportNotice.value = null
  exportingProjectNo.value = projectNo
  try {
    const result = await exportStockPreparationPrepLines({ ...props.scope, projectNo, layout }, () => {
      if (!sameSession()) throw new Error('session changed')
    })
    if (!sameSession()) return
    triggerExportDownload(result.blob, result.filename)
    // The SAME sentence the workspace's own export uses for an empty result. A file that downloads
    // with nothing but headers, silently, is how somebody sends an empty sheet on to the next person.
    if (result.activeRowCount === 0) {
      exportNotice.value = {
        projectNo,
        tone: 'info',
        zh: '这个项目号下没有有效的物料行,已下载一份仅含表头的空白模板。',
        en: 'This project number has no active material rows — an empty, headers-only template was downloaded.',
      }
    }
  } catch (error) {
    if (!sameSession()) return
    // THE TENANT WALL gets its own words: the bound 备料主表 is not provably this factory's, and
    // 「稍后再点一次」 would send the operator round in circles on a refusal no retry can change.
    const wall = stockPrepExportTenantWallPlain((error as { code?: unknown } | null)?.code)
    if (wall) {
      exportNotice.value = {
        projectNo,
        tone: 'error',
        zh: wall.zhNext ? `${wall.zh}${wall.zhNext}` : wall.zh,
        en: wall.enNext ? `${wall.en} ${wall.enNext}` : wall.en,
      }
      return
    }
    // 备料分批拉取第一期 step 4 PR-7: the formal-export gate's refusals (and the retarget wall) say which state it is —
    // for `not_settled` / `state` 「稍后再点一次」 is the one instruction that never works. Reason-aware, values-free.
    const failure = error as { code?: unknown; reason?: unknown } | null
    const gate = layout && (failure?.code === 'PREP_LINE_EXPORT_RECONCILIATION_INVALID' || failure?.code === 'FORBIDDEN')
      ? stockPrepErrorPlain(failure.code)
      : stockPrepExportRefreshGatePlain(failure?.code, typeof failure?.reason === 'string' ? failure.reason : null)
    if (gate) {
      exportNotice.value = {
        projectNo,
        tone: 'error',
        zh: gate.zhNext ? `${gate.zh}${gate.zhNext}` : gate.zh,
        en: gate.enNext ? `${gate.en} ${gate.enNext}` : gate.en,
      }
      return
    }
    // A generic, values-free failure line — this button is a genuine write-shaped click (G3), so it
    // gets a visible answer, unlike the silent predreads elsewhere on this page.
    exportNotice.value = {
      projectNo,
      tone: 'error',
      zh: '文件没有下载成功,数据没有变化。稍后再点一次;还是不行就找管理员。',
      en: 'The file did not download; nothing changed. Try again shortly, or ask an administrator if it keeps failing.',
    }
  } finally {
    exportingProjectNo.value = null
  }
}
</script>


<style scoped>
.sp-home {
  --ink: var(--ms-text-1);
  --sub: var(--ms-text-2);
  --line: var(--ms-border-light);
  --paper: var(--ms-bg-card);
  --blue: var(--ms-color-primary);
  --wash: color-mix(in srgb, var(--blue) 6%, var(--paper));
  container: projects / inline-size;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  color: var(--ink);
  font-size: 14px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.sp-home p, .sp-home h2, .sp-home h3 { margin: 0; }
.sp-home :is(button, input, summary) { font: inherit; }
.sp-home button, .sp-home summary { cursor: pointer; }
.sp-home button:disabled { opacity: .55; cursor: not-allowed; }
.sp-home :is(button, summary):focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
.sp-home svg {
  flex: none;
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: 1.8;
}
.sp-home__toolbar, .sp-home__search, .sp-home__quick, .sp-home__destinations,
.sp-home__overview, .sp-home__project-sheets, .sp-home__filterbar, .sp-home__filters,
.sp-home__card-head, .sp-home__card-actions, .sp-home__archived-item {
  display: flex;
  align-items: center;
  gap: 12px;
}
.sp-home__toolbar { flex-wrap: wrap; gap: 12px; margin-bottom: 4px; }
.sp-home .sp-home__heading { margin-right: auto; font-size: var(--ms-font-size-page-title); font-weight: 700; line-height: 1.35; }
.sp-home__search {
  gap: 8px;
  width: clamp(200px, 30%, 340px);
  min-width: 0;
  height: 36px;
  padding: 0 12px;
  box-sizing: border-box;
  background: var(--paper);
  border: 1px solid color-mix(in srgb, var(--sub) 20%, var(--line));
  border-radius: 8px;
  color: var(--sub);
}
.sp-home__search:focus-within { border-color: var(--blue); box-shadow: 0 0 0 3px var(--wash); }
.sp-home .sp-home__search input[type="search"] {
  width: 100%;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: none;
  background: transparent;
  box-shadow: none;
  color: var(--ink);
  outline: none;
}
.sp-home__search input::placeholder { color: var(--sub); opacity: 1; }
.sp-home .sp-home__quick {
  gap: 7px;
  min-height: 36px;
  padding: 6px 14px;
  border: 1px solid var(--blue);
  border-radius: 8px;
  background: var(--blue);
  color: #fff;
  font-weight: 600;
  font-size: 14px;
}
.sp-home__quick:hover { filter: brightness(.93); }
.sp-home__pull-error { padding: 9px 13px; border-radius: 8px; background: color-mix(in srgb, var(--ms-color-danger) 6%, var(--paper)); color: var(--sp-danger); }
.sp-home .sp-home__card-pull { font-weight: 600; }
.sp-home .sp-home__quick:disabled, .sp-home .sp-home__card-pull:disabled { opacity: .65; cursor: wait; }
.sp-home__more-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 22px;
  padding: 10px 14px;
  border: 1px solid var(--line);
  border-radius: 8px;
  color: var(--sub);
}
.sp-home__more-filters label { display: inline-flex; align-items: center; gap: 7px; }
.sp-home__more-filters select {
  min-height: 32px;
  padding: 3px 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink);
  font: inherit;
}
.sp-home__more-filters p { flex-basis: 100%; font-size: 13px; }
.sp-home__loading, .sp-home__guidance, .sp-home__destinations, .sp-home__hidden-banner,
.sp-home__removed-notice, .sp-home__pull-banner { color: var(--sub); font-size: 13px; }
.sp-home__guidance, .sp-home__pull-banner, .sp-home__hidden-banner, .sp-home__removed-notice {
  padding: 9px 13px;
  background: var(--wash);
  border-radius: 7px;
}
.sp-home__guidance::before {
  content: '';
  display: inline-block;
  background: var(--blue);
  width: 7px;
  height: 7px;
  border-radius: 50%;
  margin-right: 9px;
  vertical-align: 2px;
}
.sp-home__pull-banner { color: var(--ink); background: color-mix(in srgb, var(--ms-color-warning) 12%, var(--paper)); }
.sp-home__empty[data-empty-state="nothing_today"] { padding: 8px 0; }
.sp-home__destinations, .sp-home__overview, .sp-home__project-sheets { flex-wrap: wrap; gap: 6px 16px; }
.sp-home__overview-result { flex-basis: 100%; }
.sp-home__token { font-size: 12px; }
.sp-home .sp-home__link, .sp-home .sp-home__card-open, .sp-home .sp-home__card-remove {
  border: 0;
  padding: 3px 0;
  font-size: 14px;
  background: transparent;
  color: var(--blue);
}
.sp-home :is(.sp-home__link, .sp-home__card-open, .sp-home__card-remove):enabled:hover { text-decoration: underline; }
.sp-home__list { background: var(--paper); border: 1px solid var(--line); border-radius: 12px; }
.sp-home__filterbar { padding: 0 var(--ms-space-4); flex-wrap: wrap; gap: 4px 14px; }
.sp-home__filters { display: flex; flex: 1 1 auto; gap: 0 20px; flex-wrap: wrap; }
.sp-home .sp-home__filter {
  display: inline-flex;
  align-items: center;
  flex: none;
  gap: 6px;
  padding: 11px 0 9px;
  font-size: 14px;
  color: var(--sub);
  border: 0;
  border-bottom: 3px solid transparent;
  background: transparent;
}
.sp-home__filter span { font-variant-numeric: tabular-nums; font-size: 13px; }
.sp-home .sp-home__filter:hover { color: var(--blue); }
.sp-home .sp-home__filter--active { font-weight: 600; color: var(--blue); border-color: currentColor; }
.sp-home__filter-empty { text-align: center; padding: 40px 16px; border-top: 1px solid var(--line); color: var(--sub); }
.sp-home__cards { --columns: minmax(120px, 1.55fr) minmax(104px, 1fr) minmax(76px, .85fr) minmax(108px, 1fr) minmax(240px, 1.35fr); }
.sp-home__columns, .sp-home__card {
  display: grid;
  grid-template-columns: var(--columns);
  align-items: center;
  gap: 8px 14px;
  border-top: 1px solid var(--line);
  padding: 12px var(--ms-space-4);
}
.sp-home__columns {
  background: color-mix(in srgb, var(--sub) 5%, var(--paper));
  color: var(--sub);
  font-size: 14px;
  font-weight: 500;
  padding-block: 9px;
}
.sp-home__columns > :last-child { text-align: right; padding-right: 32px; }
.sp-home__card:last-child { border-radius: 0 0 12px 12px; }
.sp-home__card:is(:hover, :focus-within) { background: color-mix(in srgb, var(--blue) 3%, var(--paper)); }
.sp-home__card > *, .sp-home__project-link { min-width: 0; }
.sp-home .sp-home__card-name, .sp-home__card-no { display: block; font-size: 15px; font-weight: 650; }
.sp-home .sp-home__project-link {
  padding: 0;
  background: transparent;
  border: 0;
  text-align: left;
  color: var(--ink);
  max-width: 100%;
  overflow-wrap: anywhere;
}
.sp-home .sp-home__project-link:enabled:hover :is(.sp-home__card-name, .sp-home__card-no) { color: var(--blue); }
.sp-home .sp-home__status-action { margin-inline-start: 8px; vertical-align: middle; }
.sp-home__status { overflow-wrap: anywhere; }
.sp-home .sp-home__card-actions button { white-space: nowrap; }
.sp-home__card-name + .sp-home__card-no, .sp-home__card-note, .sp-home__unavailable {
  font-size: 13px;
  color: var(--sub);
  font-weight: 400;
}
.sp-home__quantity, .sp-home__updated, .sp-home__total { font-size: 14px; font-variant-numeric: tabular-nums; }
.sp-home__updated, .sp-home__total { color: var(--sub); }
.sp-home__footer {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 22px;
  color: var(--sub);
}
.sp-home__total {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-inline-end: auto;
}
.sp-home__footer details { min-width: 0; max-width: 100%; }
.sp-home__tools { min-width: 0; max-width: 100%; }
.sp-home__tools--expanded { flex-basis: 100%; }
.sp-home__tools-heading { display: flex; align-items: center; }
.sp-home__tools-heading button { border: 0; background: transparent; color: inherit; font: inherit; min-height: 36px; padding: 0; cursor: pointer; }
.sp-home__tools-heading button:is(:hover, :focus-visible) { color: var(--blue); }
.sp-home__tools-toggle { display: grid; place-items: center; min-width: 32px; }
.sp-home__tools-toggle span { width: 6px; height: 6px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: translateY(-2px) rotate(45deg); }
.sp-home__tools-toggle[aria-expanded="true"] span { transform: translateY(1px) rotate(225deg); }
.sp-home__tools > p { margin: 3px 0; }
.sp-home__footer details[open] { flex-basis: 100%; }
.sp-home__footer summary {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 32px;
  width: fit-content;
  list-style: none;
}
.sp-home__footer summary::-webkit-details-marker { display: none; }
.sp-home__footer summary::after {
  content: '';
  width: 6px;
  height: 6px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: translateY(-2px) rotate(45deg);
}
.sp-home__footer details[open] summary::after { transform: translateY(1px) rotate(225deg); }
.sp-home__footer details[open] summary,
.sp-home__footer summary:is(:hover, :focus-visible) { color: var(--blue); }
.sp-home__footer details[open] > :not(summary) { line-height: 1.65; }
.sp-home__export-dialog {
  margin: auto;
  box-sizing: border-box;
  width: min(420px, 92vw);
  border-radius: 16px;
  border: 1px solid var(--line);
  background: var(--paper);
  color: var(--ink);
  padding: 24px;
}
.sp-home__export-dialog::backdrop { background: #101f3744; }
.sp-home__export-dialog h3 { margin: 0 0 12px; }
.sp-home__export-dialog p { margin-block: 4px; overflow-wrap: anywhere; }
.sp-home__export-options { min-width: 0; margin: 20px 0; padding: 0; border: 0; }
.sp-home__export-options legend { padding: 0; font-size: 13px; color: var(--sub); }
.sp-home__export-options label {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  margin-top: 8px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
}
.sp-home__export-options label:has(:checked) {
  border-color: var(--blue);
  background: color-mix(in srgb, var(--blue) 5%, var(--paper));
}
.sp-home .sp-home__export-options input[type="radio"] {
  flex: 0 0 18px;
  width: 18px;
  height: 18px;
  min-width: 0;
  min-height: 0;
  margin: 2px 0 0;
  accent-color: var(--blue);
}
.sp-home__export-options small { display: block; margin-top: 4px; font-size: 13px; line-height: 1.55; color: var(--sub); font-weight: 400; }
.sp-home__export-dialog > div { display: flex; gap: 16px; justify-content: flex-end; }
.sp-home .sp-home__card-note { margin-top: 3px; }
.sp-home__badge {
  --tone: var(--sub);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 500;
  color: var(--tone);
  background: color-mix(in srgb, var(--tone) 9%, var(--paper));
}
.sp-home__badge::before {
  content: '';
  flex: none;
  width: 6px;
  height: 6px;
  background: currentColor;
  border-radius: 50%;
}
.sp-home__badge--warning { --tone: var(--ms-color-warning); color: var(--sp-warning); }
.sp-home__badge--danger { --tone: var(--ms-color-danger); color: var(--sp-danger); }
.sp-home__badge--primary { --tone: var(--blue); }
.sp-home__badge--success { --tone: var(--ms-color-success); color: var(--sp-success); }
.sp-home__card-actions { flex-wrap: wrap; gap: 6px 10px; justify-content: flex-end; }
.sp-home .sp-home__card-action {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  border: 0;
  padding: 5px 0;
  background: transparent;
  color: var(--blue);
  font-size: 14px;
  font-weight: 500;
}
.sp-home .sp-home__card-action svg { width: 15px; height: 15px; }
.sp-home__card-action:enabled:hover { text-decoration: underline; }
.sp-home__more { position: relative; }
.sp-home__more summary {
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  list-style: none;
  border-radius: 7px;
  color: var(--sub);
}
.sp-home__more summary::-webkit-details-marker { display: none; }
.sp-home__more summary:hover, .sp-home__more[open] summary { background: var(--wash); color: var(--blue); }
.sp-home__more svg { fill: currentColor; stroke-width: 1; }
.sp-home__menu {
  position: absolute;
  z-index: 3;
  top: calc(100% + 4px);
  right: 0;
  width: 170px;
  padding: 12px;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: 10px;
  box-shadow: 0 6px 20px #182c4a1a;
}
.sp-home__menu button { display: block; }
.sp-home__menu small { display: block; margin-top: 5px; color: var(--sub); font-size: 12px; }
.sp-home__deferred-status, .sp-home__card-notice { grid-column: 1/-1; color: var(--sub); font-size: 13px; }
.sp-home__card-notice--error { color: var(--ms-color-danger); }
.sp-home__archived { color: var(--sub); font-size: 13px; }
.sp-home__archived-summary { width: fit-content; padding: 5px 0; }
.sp-home__quick-open :is(h3, p) { font-size: 13px; margin-top: 5px; }
.sp-home__archived-list { padding: 0; margin: 0; }
.sp-home__archived-item { padding-block: 10px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
.sp-home__archived-item .sp-home__card-action { margin-left: auto; }
.sp-home__archived-item .sp-home__card-notice { flex-basis: 100%; }

@container projects (max-width: 880px) {
  .sp-home__filterbar { padding-inline: 12px; }
  .sp-home__filters { gap: 0 16px; }
  .sp-home__columns { display: none; }
  .sp-home__card { grid-template-columns: minmax(0, 1fr) auto; gap: 10px; padding: 14px; }
  .sp-home__status { max-width: 155px; text-align: right; }
  .sp-home .sp-home__status-action { display: block; margin-inline-start: auto; }
  .sp-home__quantity, .sp-home__updated { font-size: 13px; color: var(--sub); }
  .sp-home__updated { text-align: right; }
  .sp-home__quantity::before { content: attr(data-label); }
  .sp-home__card-actions { grid-column: 1 / -1; justify-content: flex-start; }
  .sp-home__more { margin-left: auto; }
}
@container projects (max-width: 560px) {
  .sp-home__search { order: 1; width: 100%; height: 42px; }
  .sp-home .sp-home__quick { padding: 6px 10px; min-height: 40px; font-size: 14px; }
  .sp-home__toolbar { gap: 10px; }
  .sp-home__more-toggle { order: 2; }
  .sp-home__filterbar { padding-inline: 10px; }
  .sp-home__filters {
    min-width: 0;
    flex-wrap: wrap;
    gap: 0 12px;
  }
  .sp-home .sp-home__filter { padding-block: 10px; gap: 3px; font-size: 14px; }
  .sp-home__filters:has(> :nth-child(5)) { display: grid; grid-template-columns: repeat(3, 1fr); }
  .sp-home__filters:has(> :nth-child(5)) .sp-home__filter { justify-content: center; }
  .sp-home .sp-home__filter:focus-visible { outline-offset: -2px; }
  .sp-home__filter span { box-sizing: border-box; min-width: 16px; padding: 0 3px; }
  .sp-home__card-head { gap: 8px; }
  .sp-home__status { max-width: 142px; }
  .sp-home__card-actions { gap: 6px 14px; }
  .sp-home__footer { gap: 2px 14px; }
  .sp-home__footer, .sp-home__total { font-size: 13px; }
}
</style>
