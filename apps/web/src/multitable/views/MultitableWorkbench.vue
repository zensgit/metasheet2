<template>
  <div ref="workbenchRootRef" class="mt-workbench" @keydown="onGlobalKeydown">
    <MetaToast ref="toastRef" />
    <div v-if="grid.conflict.value" class="mt-workbench__conflict" role="alert">
      <div class="mt-workbench__conflict-copy">
        <strong>{{ wb('conflict.title', isZh) }}</strong>
        <span>{{ conflictMessage }}</span>
      </div>
      <div class="mt-workbench__conflict-actions">
        <MtButton class="mt-workbench__conflict-btn" @click="onReloadConflict">{{ wb('conflict.reload', isZh) }}</MtButton>
        <MtButton class="mt-workbench__conflict-btn mt-workbench__conflict-btn--primary" @click="onRetryConflict">{{ wb('conflict.retry', isZh) }}</MtButton>
        <MtButton class="mt-workbench__conflict-btn" @click="grid.dismissConflict()">{{ wb('conflict.dismiss', isZh) }}</MtButton>
      </div>
    </div>
    <div class="mt-workbench__actions">
      <button
        class="mt-workbench__mgr-btn"
        :class="{ 'mt-workbench__mgr-btn--attention': commentInboxBadgeCount > 0 }"
        :title="fmtCommentInboxTitle(commentInboxBadgeCount, isZh)"
        @click="openCommentInbox()"
      >
        <el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.commentInbox" /></el-icon> {{ wb('toolbar.commentInbox', isZh) }}
        <span v-if="commentInboxBadgeCount > 0" class="mt-workbench__mgr-badge">{{ commentInboxBadgeCount }}</span>
      </button>
      <MetaNotificationBell
        :key="bellSessionRevision"
        :api-client="workbench.client"
        :capture-session="captureBaseSession"
        @navigate="onNotificationNavigate"
      />
      <div class="mt-workbench__sheet-actions" @focusin="revealFocusedControl">
        <div
          v-if="sheetPresenceState.activeCollaboratorCount.value > 0"
          class="mt-workbench__presence-chip"
          :title="sheetPresenceTitle"
        >
          &#x1F465; <strong>{{ sheetPresenceState.activeCollaboratorCount.value }}</strong>
          <span>{{ sheetPresenceLabel }}</span>
        </div>
        <button
          v-if="mentionInboxState.summary.value && mentionInboxState.summary.value.unresolvedMentionCount > 0"
          class="mt-workbench__mention-chip"
          :class="{ 'mt-workbench__mention-chip--unread': mentionInboxState.unreadMentionCount.value > 0 }"
          @click="onMentionChipClick"
        >
          <el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.mentions" /></el-icon> {{ wb('toolbar.mentions', isZh) }} <strong>{{ mentionInboxState.unreadMentionCount.value || mentionInboxState.summary.value.unresolvedMentionCount }}</strong>
          <span v-if="mentionInboxState.unreadMentionCount.value > 0" class="mt-workbench__mention-chip-unread">{{ fmtMentionsUnread(mentionInboxState.unreadMentionCount.value, isZh) }}</span>
          <span class="mt-workbench__mention-chip-records">{{ fmtMentionsRecords(mentionInboxState.summary.value.mentionedRecordCount, isZh) }}</span>
        </button>
        <button v-if="caps.canManageFields.value" class="mt-workbench__mgr-btn" @click="showFieldManager = true"><el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.fields" /></el-icon> {{ wb('toolbar.fields', isZh) }}</button>
        <button v-if="caps.canManageSheetAccess.value" class="mt-workbench__mgr-btn" @click="showPermissionManager = true; void loadPermissionEntries()"><el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.access" /></el-icon> {{ wb('toolbar.access', isZh) }}</button>
        <button v-if="caps.canManageViews.value && canConfigureCurrentView" class="mt-workbench__mgr-btn" @click="showViewManager = true"><el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.views" /></el-icon> {{ wb('toolbar.views', isZh) }}</button>
        <button v-if="canOpenWorkflowDesigner" class="mt-workbench__mgr-btn" @click="openWorkflowDesigner()"><el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.workflow" /></el-icon> {{ wb('toolbar.workflow', isZh) }}</button>
        <button v-if="caps.canManageAutomation.value" class="mt-workbench__mgr-btn" @click="showAutomationManager = true"><el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.automations" /></el-icon> {{ wb('toolbar.automations', isZh) }}</button>
        <MetaMaterialChangeRules
          v-if="assistantCanReadSheet && workbench.activeSheetId.value"
          :key="workbench.activeSheetId.value" :sheet-id="workbench.activeSheetId.value" :is-zh="isZh"
        />
        <button v-if="canConfigureWorkflowLinks" class="mt-workbench__mgr-btn" data-testid="workflow-links-open" @click="showWorkflowLinks = true">
          <el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.workflow" /></el-icon>
          {{ isZh ? '表设置 · 关联流程' : 'Sheet settings · Linked workflows' }}
        </button>
        <button v-if="canCreateBasesAndSheets" class="mt-workbench__mgr-btn" data-action="open-template-library" @click="openTemplateLibrary"><el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.templates" /></el-icon> {{ wb('toolbar.templates', isZh) }}</button>
        <button v-if="caps.canManageFields.value && workbench.activeSheetId.value" class="mt-workbench__mgr-btn" data-action="save-sheet-as-template" @click="openSaveSheetAsTemplate"><el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.templates" /></el-icon> {{ wb('saveTpl.open', isZh) }}</button>
        <button v-if="!assistantFollowUpActive" class="mt-workbench__mgr-btn" :class="{ 'mt-workbench__mgr-btn--active': showDashboardView }" :aria-pressed="showDashboardView" @click="toggleDashboard" data-action="toggle-dashboard"><el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.dashboard" /></el-icon> {{ wb('toolbar.dashboard', isZh) }}</button>
        <button v-if="activeViewType === 'form'" class="mt-workbench__mgr-btn" @click="showFormShareManager = true"><el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.shareForm" /></el-icon> {{ wb('toolbar.shareForm', isZh) }}</button>
        <button class="mt-workbench__mgr-btn" @click="openApiTokenManager(null)"><el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.apiWebhooks" /></el-icon> {{ wb('toolbar.apiWebhooks', isZh) }}</button>
        <button v-if="activeBaseId" class="mt-workbench__mgr-btn" data-action="open-trash" @click="showTrash = true"><el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.trash" /></el-icon> {{ wb('toolbar.trash', isZh) }}</button>
        <button v-if="activeBaseId" class="mt-workbench__mgr-btn" data-action="open-history" @click="historyDeepLinkBatchId = null; showHistory = true"><el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.history" /></el-icon> {{ isZh ? '历史' : 'History' }}</button>
        <button v-if="workbench.activeSheetId.value" class="mt-workbench__mgr-btn" data-action="open-config-history" @click="openConfigHistory"><el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.configHistory" /></el-icon> {{ isZh ? '配置历史' : 'Config history' }}</button>
        <button v-if="workbench.activeSheetId.value" class="mt-workbench__mgr-btn" data-action="open-archive-recovery" @click="showRecoveryArchive = true"><el-icon class="mt-workbench__mgr-btn-icon"><component :is="ICON.archiveRecovery" /></el-icon> {{ isZh ? '归档恢复' : 'Archive recovery' }}</button>
      </div>
      <MetaBusinessAssistant
        :client="workbench.client"
        :is-zh="isZh"
        :base-id="activeBaseId || ''"
        :base-name="activeBaseName"
        :sheet-id="workbench.activeSheetId.value || ''"
        :sheet-name="activeSheetName"
        :view-id="workbench.activeViewId.value || ''"
        :view-name="workbench.activeView.value?.name || ''"
        :can-read-sheet="assistantCanReadSheet"
        :can-read-view="assistantCanReadView"
        :follow-up-view="assistantFollowUpActive"
        :follow-up-panel="assistantFollowUpPanel"
        :can-create-sheet="canCreateBasesAndSheets"
        :can-manage-fields="caps.canManageFields.value"
        :unsaved-filters="grid.sortFilterDirty?.value === true"
        :search="searchText"
        :viewer-filter="grid.viewerFilterParam?.value"
        :open-table="onOpenAssistantTable"
        :refresh-summary-fields="onRefreshAssistantSummaryFields"
      />
    </div>
    <ResetToPointPicker
      v-if="workbench.activeSheetId.value"
      :pit-reset-enabled="pitResetEnabled"
      :sheet-revert-enabled="sheetRevertEnabled"
      :base-id="activeBaseId || ''"
      :sheet-id="workbench.activeSheetId.value"
      :list-history-events="listHistoryEventsWire"
      :reset-preview="resetPreviewWire"
      :reset-execute="resetExecuteWire"
      :revert-preview="revertPreviewWire"
      :revert-execute="revertExecuteWire"
      :on-done="onRecoveryDone"
    />
    <div v-if="showTemplateLibrary" class="mt-template-library" data-testid="multitable-template-library">
      <div class="mt-template-library__header">
        <div>
          <strong>{{ wb('tpl.title', isZh) }}</strong>
          <span>{{ wb('tpl.subtitle', isZh) }}</span>
        </div>
        <button class="mt-template-library__close" @click="showTemplateLibrary = false">&times;</button>
      </div>
      <div v-if="templateLibraryLoading" class="mt-template-library__state">{{ wb('tpl.loading', isZh) }}</div>
      <div v-else-if="templateLibraryError" class="mt-template-library__state mt-template-library__state--error">{{ templateLibraryError }}</div>
      <div v-else class="mt-template-library__grid">
        <MetaTemplateCard
          v-for="template in templates"
          :key="template.id"
          :template="template"
          :installing="installingTemplateId === template.id"
          @install="onInstallTemplate"
        />
      </div>
      <footer class="mt-template-library__footer">
        <!-- F5: programmatic navigation (NOT <router-link>) so closing this panel can wait for the
             push RESULT. A router-link fires its inline @click synchronously while the guard
             (MultitableEmbedHost onBeforeRouteLeave -> confirmPageLeave) can still abort the
             navigation, which looked like "clicked, nothing happened, panel just closed".
             The href is still real (resolved through the router) so Ctrl/Cmd/middle click, "copy
             link address" and the status-bar preview keep working; onGoToTemplateCenter only
             preventDefault()s the plain left click it actually handles. -->
        <a
          class="mt-template-library__more"
          :href="templateCenterHref"
          role="link"
          tabindex="0"
          data-testid="multitable-workbench-template-center-link"
          @click="onGoToTemplateCenter"
          @keydown.enter="onGoToTemplateCenter"
        >
          {{ wb('tpl.more', isZh) }}
        </a>
      </footer>
    </div>
    <!--
      F7「把当前数据表存为模板」。作用于**当前激活的数据表**,提交
      { baseId, sheetIds: [activeSheetId], fieldIds: 勾选的那几个 } —— 服务端把这两个选择器
      当成收窄参数下推,可读性/授权闸一条不少。这里的显隐只是 UX,门在服务端
      (univer-meta.ts 的 canManageFields 判定)。
    -->
    <div v-if="showSaveSheetAsTemplate" class="mt-save-tpl__overlay">
      <div class="mt-save-tpl" role="dialog" aria-modal="true" data-testid="save-sheet-as-template-dialog">
        <header class="mt-save-tpl__header">
          <strong>{{ wb('saveTpl.title', isZh) }}</strong>
          <button class="mt-save-tpl__close" data-action="save-sheet-as-template-close" @click="closeSaveSheetAsTemplate">&times;</button>
        </header>
        <!-- A10 phase 1(客户反馈 2026-09-24 #8):对话框不点名来源,用户存错表都不知道。 -->
        <p class="mt-save-tpl__source" data-testid="save-sheet-as-template-source">{{ fmtSaveTplSource(activeBaseName, activeSheetName, isZh) }}</p>
        <p class="mt-save-tpl__hint">{{ wb('saveTpl.hint', isZh) }}</p>
        <template v-if="!saveTemplateResult">
          <label class="mt-save-tpl__row">
            <span class="mt-save-tpl__label">{{ wb('saveTpl.nameLabel', isZh) }}</span>
            <input
              v-model="saveTemplateName"
              class="mt-save-tpl__input"
              type="text"
              maxlength="255"
              data-testid="save-sheet-as-template-name"
            />
          </label>
          <div class="mt-save-tpl__fields">
            <div class="mt-save-tpl__fields-head">
              <span class="mt-save-tpl__label">{{ wb('saveTpl.fieldsLabel', isZh) }}</span>
              <span class="mt-save-tpl__count" data-testid="save-sheet-as-template-count">{{ saveTemplateFieldIds.length }} / {{ saveTemplateFieldChoices.length }}</span>
              <button class="mt-save-tpl__link" data-action="save-sheet-as-template-select-all" @click="setAllSaveTemplateFields(true)">{{ wb('saveTpl.selectAll', isZh) }}</button>
              <button class="mt-save-tpl__link" data-action="save-sheet-as-template-select-none" @click="setAllSaveTemplateFields(false)">{{ wb('saveTpl.selectNone', isZh) }}</button>
            </div>
            <ul class="mt-save-tpl__list">
              <li v-for="field in saveTemplateFieldChoices" :key="field.id" class="mt-save-tpl__item">
                <label>
                  <input
                    type="checkbox"
                    :data-save-template-field="field.id"
                    :checked="saveTemplateFieldIds.includes(field.id)"
                    @change="toggleSaveTemplateField(field.id)"
                  />
                  <span class="mt-save-tpl__item-name">{{ field.name }}</span>
                  <em class="mt-save-tpl__item-type">{{ fieldTypeLabel(field.type, isZh) }}</em>
                </label>
              </li>
            </ul>
          </div>
          <!-- A10 phase 1(客户反馈 2026-09-24 #8):视图清单只读展示——服务端把这张表的**全部**
               视图都存进模板(custom-template-store.ts 不按 sheetIds/fieldIds 之外再收窄视图),
               这里的清单必须是 workbench.views(未做权限过滤),才能和实际保存范围对得上。 -->
          <div class="mt-save-tpl__views">
            <div class="mt-save-tpl__fields-head">
              <span class="mt-save-tpl__label">{{ wb('saveTpl.viewsLabel', isZh) }}</span>
            </div>
            <ul class="mt-save-tpl__list" data-testid="save-sheet-as-template-views">
              <li v-for="view in saveTemplateViewChoices" :key="view.id" class="mt-save-tpl__item">
                <span class="mt-save-tpl__item-name">{{ view.name }}</span>
                <em class="mt-save-tpl__item-type">{{ viewTypeLabel(view.type, isZh) }}</em>
              </li>
            </ul>
            <p class="mt-save-tpl__hint" data-testid="save-sheet-as-template-views-note">{{ wb('saveTpl.viewsNote', isZh) }}</p>
          </div>
          <label class="mt-save-tpl__share">
            <input v-model="saveTemplateShare" type="checkbox" data-testid="save-sheet-as-template-share" />
            <span>{{ wb('saveTpl.shareLabel', isZh) }}</span>
          </label>
          <p class="mt-save-tpl__hint">{{ wb('saveTpl.shareHint', isZh) }}</p>
          <label class="mt-save-tpl__share">
            <input v-model="saveTemplateIncludeBatch" type="checkbox" data-testid="save-sheet-as-template-batch" />
            <span>{{ wb('saveTpl.batchLabel', isZh) }}</span>
          </label>
          <p class="mt-save-tpl__hint">{{ wb('saveTpl.batchHint', isZh) }}</p>
          <p v-if="saveTemplateBatchState === 'loading'" class="mt-save-tpl__hint" data-testid="save-sheet-as-template-batch-loading">{{ wb('saveTpl.batchLoading', isZh) }}</p>
          <p v-if="saveTemplateBatchFieldError" class="mt-save-tpl__error" data-testid="save-sheet-as-template-batch-fields">{{ saveTemplateBatchFieldError }}</p>
          <p v-else-if="saveTemplateBatchState === 'error'" class="mt-save-tpl__error" data-testid="save-sheet-as-template-batch-error">{{ saveTemplateBatchError }}</p>
          <p v-if="saveTemplateError" class="mt-save-tpl__error" data-testid="save-sheet-as-template-error">{{ saveTemplateError }}</p>
          <footer class="mt-save-tpl__footer">
            <MtButton data-action="save-sheet-as-template-cancel" @click="closeSaveSheetAsTemplate">{{ wb('saveTpl.cancel', isZh) }}</MtButton>
            <MtButton
              variant="primary"
              data-action="save-sheet-as-template-submit"
              :disabled="saveTemplateSubmitting"
              @click="onSaveSheetAsTemplate"
            >
              {{ saveTemplateSubmitting ? wb('saveTpl.saving', isZh) : wb('saveTpl.submit', isZh) }}
            </MtButton>
          </footer>
          <button v-if="canCopySheet" type="button" class="mt-save-tpl__link" data-action="save-sheet-as-template-copy-with-data" @click="openCopySheetFromSaveTemplate">{{ copySheetLabel('copySheet.entryFromTemplate', isZh) }}</button>
        </template>
        <div v-else class="mt-save-tpl__result" data-testid="save-sheet-as-template-result">
          <strong>{{ wb('saveTpl.successTitle', isZh) }}</strong>
          <span class="mt-save-tpl__result-name">{{ saveTemplateResult.template.name }}</span>
          <template v-if="saveTemplateResult.warnings.length > 0">
            <p class="mt-save-tpl__label">{{ wb('saveTpl.warningsTitle', isZh) }}</p>
            <ul class="mt-save-tpl__warnings" data-testid="save-sheet-as-template-warnings">
              <li v-for="(warning, index) in saveTemplateResult.warnings" :key="index">{{ warning }}</li>
            </ul>
          </template>
          <!-- A10 phase 1(客户反馈 2026-09-24 #8):存完之后说清楚「装模板」是什么后果——
               新建工作区+空表,不是把这张表复制一份数据。 -->
          <p class="mt-save-tpl__hint" data-testid="save-sheet-as-template-install-note">{{ wb('saveTpl.installNote', isZh) }}</p>
          <p v-if="saveTemplateResultHasBatch" class="mt-save-tpl__hint" data-testid="save-sheet-as-template-batch-note">{{ wb('saveTpl.batchSavedNote', isZh) }}</p>
          <footer class="mt-save-tpl__footer">
            <RouterLink
              class="mt-save-tpl__link"
              :to="{ name: TemplateCenterRouteName }"
              data-testid="save-sheet-as-template-center-link"
              @click="closeSaveSheetAsTemplate"
            >
              {{ wb('saveTpl.openCenter', isZh) }}
            </RouterLink>
            <MtButton data-action="save-sheet-as-template-done" @click="closeSaveSheetAsTemplate">{{ wb('saveTpl.close', isZh) }}</MtButton>
          </footer>
        </div>
      </div>
    </div>
    <div
      v-if="capabilityOriginNotice"
      class="mt-workbench__capability-banner"
      :class="`mt-workbench__capability-banner--${capabilityOriginNotice.source}`"
      :data-capability-origin-source="capabilityOriginNotice.source"
      data-capability-origin-banner="true"
    >
      <strong>{{ capabilityOriginNotice.title }}</strong>
      <span>{{ capabilityOriginNotice.message }}</span>
    </div>
    <div
      v-if="batchSetupNotice"
      class="mt-workbench__capability-banner"
      role="status"
      data-testid="batch-setup-permission"
    >
      <span>{{ batchSetupNotice }}</span>
    </div>
    <div
      v-if="recordCreateBlockedByLock && caps.canCreateRecord.value && !manualRowsBlock"
      class="mt-workbench__capability-banner mt-workbench__create-locked-note"
      role="status"
      data-testid="record-create-locked-note"
    >
      <span>{{ wb('notice.recordCreateBlockedByLock', isZh) }}</span>
    </div>
    <!-- 人工补充行 B3 (ADR adr-stock-prep-manual-rows-20261030 §3.1 / §3.7 / §8 B3.3): on a registered project sheet the
         R68 note above gives way to this one — in state `allowed` the line that points to 「新增人工补充行」, otherwise the
         state's reason (an unlocked sheet: 「需管理员修复本表」). Every generic create entry is hidden meanwhile
         (canCreateRecordByHand); in `allowed` the toolbar's, the inline row's and the footer's places hold
         「新增人工补充行」 instead (`manualRowsCreateAvailable`), so this note carries no button of its own. -->
    <div
      v-if="manualRowsBannerVisible && manualRowsNotice"
      class="mt-workbench__capability-banner mt-workbench__manual-rows-note"
      role="status"
      data-testid="manual-rows-note"
      :data-manual-rows-state="manualRowsBlock?.state"
    >
      <template v-if="manualRowsNotice.kind === 'entry'">
        <span>{{ manualRowLabel('notice.useManualRow', isZh) }}</span>
      </template>
      <template v-else>
        <strong v-if="manualRowsNotice.headlineKey" data-testid="manual-rows-reason-headline">{{ manualRowLabel(manualRowsNotice.headlineKey, isZh) }}</strong>
        <span data-testid="manual-rows-reason">{{ manualRowLabel(manualRowsNotice.key, isZh) }}</span>
      </template>
    </div>
    <MetaMentionPopover
      :visible="showMentionPopover"
      :items="mentionInboxState.summary.value?.items ?? []"
      :rows="grid.rows.value"
      :fields="propertyVisibleGridFields"
      :display-field-id="mentionDisplayFieldId"
      @close="showMentionPopover = false"
      @select-record="onMentionPopoverSelect"
    />
    <MetaToolbar
      v-if="!assistantFollowUpActive"
      :fields="propertyVisibleGridFields" :hidden-field-ids="grid.hiddenFieldIds.value"
      :sort-rules="grid.sortRules.value" :filter-rules="grid.filterRules.value"
      :filter-groups="grid.filterGroups.value"
      :filter-conjunction="grid.filterConjunction.value"
      :sort-filter-dirty="grid.sortFilterDirty.value"
      @filter-invalid="grid.setFilterInvalid"
      :can-create-record="canCreateRecordByHand" :can-export="caps.canExport.value" :can-undo="grid.canUndo.value" :can-redo="grid.canRedo.value"
      :export-closed-reason="gridExportClosedReason" :export-pending="capabilitiesStale"
      @toggle-field="grid.toggleFieldVisibility" @add-sort="grid.addSortRule" @remove-sort="grid.removeSortRule"
      @update-sort="onUpdateSort" @add-filter="grid.addFilterRule" @update-filter="grid.updateFilterRule"
      @remove-filter="grid.removeFilterRule" @clear-filters="onClearFilters" @set-conjunction="onSetConjunction"
      @add-filter-group="grid.addFilterGroup" @update-filter-group="grid.updateFilterGroup" @remove-filter-group="grid.removeFilterGroup"
      :group-field-ids="grid.groupFieldIds.value"
      :search-text="searchText" :total-rows="grid.page.value.total" :row-density="rowDensity"
      :can-reset-to-shared="canResetToShared" :view-settings-locked-hint="toolbarViewSettingsLockedHint"
      :manual-row-create="manualRowsCreateAvailable" @add-manual-row="openManualRowDialog"
      :create-in-footer="activeViewType === 'grid' && !showDashboardView && !(viewLoadError && grid.rows.value.length === 0)"
      @apply-sort-filter="grid.applySortFilter" @add-record="onAddRecord" @undo="grid.undo" @redo="grid.redo"
      @set-group-fields="onSetGroupFields" @export-csv="onExportCsv" @export-xlsx="onExportXlsx" @import="onOpenImportModal" @update:search-text="onSearchTextUpdate"
      @print="onPrint" @set-row-density="onSetRowDensity" @auto-fit-columns="onAutoFitColumns"
      @reset-to-shared="onResetToShared"
    >
      <template #view-actions>
        <StockPreparationYidaTargets
          v-if="showYidaTargets"
          ref="yidaTargets"
          class="meta-toolbar__view-action"
          :key="JSON.stringify(['yida', workbench.activeSheetId.value, workbench.activeViewId.value, gridPageSizeUserId])"
          :sheet-id="workbench.activeSheetId.value" :fields="workbench.fields.value" :views="visibleWorkbenchViews"
          :open-settings-on-entry="yidaSettingsRequested" @settings-entry="consumeYidaSettingsEntry"
          :available-rows="yidaAvailableRows" :selected-ids="yidaGridSelection" :labels="yidaRowLabels" :read-cell="readYidaCell"
        />
        <div
          v-if="workbench.activeSheetId.value && !showDashboardView && !recordViewDenied && !capabilitiesStale && canSubmitApproval"
          class="meta-toolbar__view-action mt-workbench__batch-push"
        >
          <MetaBatchPush
            :project-no-field-id="bomRelationsBlock?.projectNoFieldId"
            :link-revision="workflowLinkRevision"
            :key="JSON.stringify(['batch-push', workbench.activeSheetId.value, workbench.activeViewId.value, gridPageSizeUserId])"
            :sheet-id="workbench.activeSheetId.value" :fields="grid.visibleFields.value" :sheet-fields="workbench.fields.value" :selected-ids="handoffSelection" :client="workbench.client"
          >
            <MetaLinkedWorkflowStart :project-no-field-id="bomRelationsBlock?.projectNoFieldId" :sheet-id="workbench.activeSheetId.value" :selected-ids="handoffSelection" :client="workbench.client" :fields="twoLayerVisibleFields" :rows="grid.rows.value" />
          </MetaBatchPush>
        </div>
      </template>
    </MetaToolbar>
    <div class="mt-workbench__content">
      <aside
        class="mt-workbench__rail"
        :class="{ 'mt-workbench__rail--collapsed': railCollapsed, 'mt-workbench__rail--drawer': isRailDrawerOpen }"
      >
        <div class="mt-workbench__rail-head">
          <div v-if="basePickerBases.length" v-show="!railCollapsed" class="mt-workbench__base-bar">
            <MetaBasePicker
              :bases="basePickerBases"
              :active-base-id="activeBaseId"
              :can-create="canCreateBasesAndSheets"
              :can-manage-fields="caps.canManageFields.value"
              @select="onSelectBase"
              @create="onCreateBase"
              @toggle-favorite="onToggleFavoriteBase"
              @rename="onRenameBase"
            />
          </div>
          <button
            ref="railToggleRef"
            type="button"
            data-testid="rail-collapse-toggle"
            class="mt-workbench__rail-toggle"
            :aria-expanded="!railCollapsed"
            :aria-label="railCollapsed ? wb('rail.expand', isZh) : wb('rail.collapse', isZh)"
            :title="railCollapsed ? wb('rail.expand', isZh) : wb('rail.collapse', isZh)"
            @click="railCollapsed = !railCollapsed"
          >{{ railCollapsed ? '›' : '‹' }}</button>
        </div>
        <MetaSheetViewRail v-show="!railCollapsed" :sheets="workbench.sheets.value" :views="visibleWorkbenchViews" :active-sheet-id="workbench.activeSheetId.value" :active-view-id="workbench.activeViewId.value" :can-create-sheet="canCreateBasesAndSheets" :can-manage-fields="caps.canManageFields.value" :can-delete-sheet="canDeleteSheet" :can-copy-sheet="canCopySheet" :personal-views-enabled="personalViewsEnabled" :is-personal-mode="personalView.isPersonalMode" @select-sheet="onSelectSheet" @select-view="onSelectView" @create-sheet="onCreateSheet" @toggle-personal="onTogglePersonalView" @rename-sheet="onRenameSheet" @delete-sheet="onDeleteSheet" @copy-sheet="onOpenCopySheet" />
      </aside>
      <div class="mt-workbench__main">
        <MetaBatchRowsBanner
          v-if="batchRows !== undefined && !showDashboardView && !assistantFollowUpActive"
          :is-zh="isZh" :refused="batchRowsRefused" :total="grid.batchRowsTotal?.value ?? null"
          :partial="grid.batchRowsPartial?.value"
          :shown="grid.loading.value || viewLoadError ? null : grid.page.value.total"
          @show-all="onShowWholeTable"
        />
        <!-- 备料 「查看子件」 / 「查看所有使用位置」: the viewer filter the drawer set (utils/bom-relations.ts). Per-viewer and
             never stored; 清除 drops it and reloads the page the grid was on, with the view exactly as stored. -->
        <div
          v-if="viewerFilterState && !showDashboardView && !assistantFollowUpActive"
          class="mt-workbench__viewer-filter"
          role="status"
          data-testid="workbench-viewer-filter-banner"
        >
          <div class="mt-workbench__viewer-filter-copy">
            <strong data-testid="workbench-viewer-filter-label">{{ viewerFilterState.label }}</strong>
            <span class="mt-workbench__viewer-filter-note">{{ bomRelationsLabel('banner.note', isZh) }}</span>
          </div>
          <MtButton size="sm" data-testid="workbench-viewer-filter-clear" @click="onClearViewerFilter">{{ bomRelationsLabel('banner.clear', isZh) }}</MtButton>
        </div>
        <p v-if="handoffLinkNotice" class="mt-workbench__conflict" role="status" data-testid="handoff-link-notice">
          {{ handoffLinkNotice }}
        </p>
        <template v-if="workbench.activeSheetId.value && !showDashboardView && !assistantFollowUpActive && !recordViewDenied && !capabilitiesStale">
          <MetaWorkflowLinks
            v-if="canConfigureWorkflowLinks && showWorkflowLinks"
            :key="JSON.stringify(['links', workbench.activeSheetId.value, gridPageSizeUserId])"
            :client="workbench.client" :sheet-id="workbench.activeSheetId.value" :sheet-name="activeSheetName"
            :fields="twoLayerVisibleFields.filter(field => !effectiveFieldPermissions[field.id]?.readOnly)"
            @close="showWorkflowLinks = false"
            @saved="onWorkflowLinksSaved"
          />
          <StockPrepRowHandoffs
            v-if="canShowRowHandoffs"
            ref="handoffPanel"
            :key="JSON.stringify([workbench.activeSheetId.value, workbench.activeViewId.value])"
            :sheet-id="workbench.activeSheetId.value" :initial-batch-id="linkedHandoffId" :client="workbench.client"
            :selected-ids="handoffSelection" :labels="gridSelectionLabels" :is-zh="isZh" :fill-page="stockPrepFillPage"
            :displayed-records="gridTableRef?.displayedRecords ?? []"
            @open-record="openRecord" @changed="grid.loadViewData(grid.page.value.offset)"
          />
        </template>
        <div
          v-if="viewLoadError && !batchRowsRefused && !showDashboardView && activeViewType !== 'form'"
          class="mt-workbench__conflict"
          role="alert"
          data-testid="workbench-view-load-error"
          :data-load-error-kind="viewLoadError.kind"
        >
          <div class="mt-workbench__conflict-copy">
            <strong>{{ wb(viewLoadError.kind === 'denied' ? 'viewLoad.denied' : 'viewLoad.failed', isZh) }}</strong>
            <span v-if="grid.rows.value.length">{{ wb('viewLoad.staleRows', isZh) }}</span>
          </div>
          <MtButton
            v-if="manualRowsFilterAvailable && manualRowsOnly && !grid.rows.value.length"
            class="mt-workbench__conflict-btn" data-testid="workbench-view-load-error-show-all" @click="onToggleManualRowsFilter"
          >
            {{ manualRowLabel('filter.showAll', isZh) }}
          </MtButton>
          <MtButton class="mt-workbench__conflict-btn" data-testid="workbench-view-load-error-retry" @click="grid.reloadCurrentPage()">
            {{ wb('viewLoad.retry', isZh) }}
          </MtButton>
        </div>
        <MetaBusinessAssistantFollowUp
          v-if="assistantFollowUpActive"
          ref="assistantFollowUpPanel"
          :sheet-id="workbench.activeSheetId.value"
          :view-id="workbench.activeViewId.value"
          :is-zh="isZh"
          :open-source="onOpenAssistantFollowUpSource"
          :download="triggerDownloadNamed"
        />
        <MetaDashboardView
          v-else-if="showDashboardView"
          :sheet-id="workbench.activeSheetId.value"
          :fields="scopedAllFields"
          :client="workbench.client"
          @close="exitDashboard"
        />
        <MetaFormView
          v-else-if="activeViewType === 'form'"
          :key="rowsOwnerGeneration"
          :fields="scopedAllFields" :hidden-field-ids="workbench.activeView.value?.hiddenFieldIds"
          :record="selectedRecordResolved" :loading="grid.loading.value"
          :read-only="formReadOnly"
          :field-permissions="effectiveFieldPermissions"
          :row-actions="effectiveRowActions"
          :submitting="formSubmitting"
          :success-message="formSuccessMessage"
          :error-message="formErrorMessage"
          :field-errors="formFieldErrors"
          :link-summaries-by-field="selectedRecordLinkSummaries"
          :person-summaries-by-field="selectedRecordPersonSummaries"
          :attachment-summaries-by-field="selectedRecordAttachmentSummaries"
          :upload-fn="uploadAttachmentFn"
          :delete-attachment-fn="deleteAttachmentFn"
          :can-comment="effectiveRowActions.canComment"
          :comment-presence="selectedRecordCommentPresence"
          @submit="onFormSubmit" @open-link-picker="openLinkPicker" @open-person-picker="openPersonPicker" @update:dirty="formDirty = $event"
          @comment-field="onToggleFieldComments"
        />
        <template v-else-if="viewLoadError && grid.rows.value.length === 0"></template>
        <MetaKanbanView
          v-else-if="activeViewType === 'kanban'"
          :key="rowsOwnerGeneration"
          :rows="grid.rows.value" :fields="scopedAllFields" :loading="grid.loading.value"
          :group-info="workbench.activeView.value?.groupInfo"
          :view-config="workbench.activeView.value?.config"
          :link-summaries="grid.linkSummaries.value" :person-summaries="grid.personSummaries.value" :attachment-summaries="grid.attachmentSummaries.value"
          :can-create="canCreateRecordByHand" :can-edit="effectiveRowActions.canEdit"
          :can-comment="effectiveRowActions.canComment"
          :comment-presence="commentPresenceState.presenceByRecordId.value"
          @select-record="onSelectRecord" @patch-cell="onPatchCell" @create-record="onKanbanCreateRecord"
          @open-comments="onOpenRecordComments"
          @open-field-comments="onOpenGridFieldComments"
          :view-id="workbench.activeViewId.value" :view-config-refusals="viewConfigRefusals" :view-settings-locked-hint="sharedViewSettingsLockedHint"
          @update-view-config="onPersistActiveViewConfig"
        />
        <MetaGalleryView
          v-else-if="activeViewType === 'gallery'"
          :rows="grid.rows.value" :fields="scopedAllFields" :loading="grid.loading.value"
          :view-config="workbench.activeView.value?.config"
          :link-summaries="grid.linkSummaries.value" :person-summaries="grid.personSummaries.value" :attachment-summaries="grid.attachmentSummaries.value"
          :can-create="canCreateRecordByHand"
          :current-page="grid.currentPage.value" :total-pages="grid.totalPages.value"
          :can-comment="effectiveRowActions.canComment"
          :comment-presence="commentPresenceState.presenceByRecordId.value"
          @select-record="onSelectRecord" @go-to-page="onGridGoToPage" @create-record="onKanbanCreateRecord"
          @open-comments="onOpenRecordComments"
          @open-field-comments="onOpenGridFieldComments"
          :view-id="workbench.activeViewId.value" :view-config-refusals="viewConfigRefusals" :view-settings-locked-hint="sharedViewSettingsLockedHint"
          @update-view-config="onPersistActiveViewConfig"
        />
        <MetaCalendarView
          v-else-if="activeViewType === 'calendar'"
          :key="rowsOwnerGeneration"
          :rows="grid.rows.value" :fields="scopedAllFields" :loading="grid.loading.value"
          :view-config="workbench.activeView.value?.config"
          :link-summaries="grid.linkSummaries.value" :person-summaries="grid.personSummaries.value" :attachment-summaries="grid.attachmentSummaries.value"
          :calendar-holidays="calendarHolidays"
          :calendar-holiday-notice="calendarHolidayNotice"
          :can-create="canCreateRecordByHand" :can-edit="effectiveRowActions.canEdit"
          :can-comment="effectiveRowActions.canComment"
          :comment-presence="commentPresenceState.presenceByRecordId.value"
          @select-record="onSelectRecord" @create-record="onKanbanCreateRecord"
          @patch-cell="onPatchCell"
          @open-comments="onOpenRecordComments"
          @open-field-comments="onOpenGridFieldComments"
          :view-id="workbench.activeViewId.value" :view-config-refusals="viewConfigRefusals" :view-settings-locked-hint="sharedViewSettingsLockedHint"
          @update-view-config="onPersistActiveViewConfig"
          @visible-range-change="onCalendarVisibleRangeChange"
        />
        <MetaTimelineView
          v-else-if="activeViewType === 'timeline'"
          :key="rowsOwnerGeneration"
          :rows="grid.rows.value" :fields="scopedAllFields" :loading="grid.loading.value"
          :view-config="workbench.activeView.value?.config"
          :link-summaries="grid.linkSummaries.value" :person-summaries="grid.personSummaries.value" :attachment-summaries="grid.attachmentSummaries.value"
          :can-create="canCreateRecordByHand" :can-edit="effectiveRowActions.canEdit"
          :can-comment="effectiveRowActions.canComment"
          :comment-presence="commentPresenceState.presenceByRecordId.value"
          @select-record="onSelectRecord" @create-record="onKanbanCreateRecord"
          @open-comments="onOpenRecordComments"
          @open-field-comments="onOpenGridFieldComments"
          @patch-dates="onTimelinePatchDates"
          :view-id="workbench.activeViewId.value" :view-config-refusals="viewConfigRefusals" :view-settings-locked-hint="sharedViewSettingsLockedHint"
          @update-view-config="onPersistActiveViewConfig"
        />
        <MetaGanttView
          v-else-if="activeViewType === 'gantt'"
          :key="rowsOwnerGeneration"
          :sheet-id="workbench.activeSheetId.value"
          :rows="grid.rows.value" :fields="scopedAllFields" :loading="grid.loading.value"
          :view-config="workbench.activeView.value?.config"
          :group-info="workbench.activeView.value?.groupInfo"
          :link-summaries="grid.linkSummaries.value" :person-summaries="grid.personSummaries.value" :attachment-summaries="grid.attachmentSummaries.value"
          :can-create="canCreateRecordByHand" :can-edit="effectiveRowActions.canEdit"
          @select-record="onSelectRecord" @create-record="onKanbanCreateRecord"
          @patch-dates="onTimelinePatchDates"
          :view-id="workbench.activeViewId.value" :view-config-refusals="viewConfigRefusals" :view-settings-locked-hint="sharedViewSettingsLockedHint"
          @update-view-config="onPersistActiveViewConfig"
        />
        <MetaHierarchyView
          v-else-if="activeViewType === 'hierarchy'"
          :key="rowsOwnerGeneration"
          :person-summaries="grid.personSummaries.value"
          :rows="grid.rows.value" :fields="scopedAllFields" :loading="grid.loading.value"
          :view-config="workbench.activeView.value?.config"
          :can-create="canCreateRecordByHand"
          :can-edit="effectiveRowActions.canEdit"
          :can-comment="effectiveRowActions.canComment"
          :comment-presence="commentPresenceState.presenceByRecordId.value"
          @select-record="onSelectRecord" @create-record="onKanbanCreateRecord"
          @open-comments="onOpenRecordComments"
          @reparent-record="onHierarchyReparentRecord"
          :view-id="workbench.activeViewId.value" :view-config-refusals="viewConfigRefusals" :view-settings-locked-hint="sharedViewSettingsLockedHint"
          @update-view-config="onPersistActiveViewConfig"
        />
        <!--
          MetaGridTable: enable-multi-select must be canDelete OR canEdit so
          canEdit-only users (no delete permission) can still select rows
          for bulk edit. Gating selection solely on delete-capability
          locks them out. See PR #1451 review.
        -->
        <MetaGridTable
          v-else
          :key="rowsOwnerGeneration"
          ref="gridTableRef"
          :capture-realtime-owner="captureRealtimeOwner"
          :rows="grid.rows.value" :visible-fields="scopedGridFields" :sort-rules="appliedSortRules"
          :sort-locked="toolbarViewSettingsLockedHint !== null" :view-settings-locked-hint="sharedViewSettingsLockedHint"
          :loading="grid.loading.value" :current-page="grid.currentPage.value" :total-pages="grid.totalPages.value"
          :start-index="pageStartIndex" :selected-record-id="selectedRecordId" :can-edit="effectiveRowActions.canEdit"
          :can-delete="gridAllowsAnyDelete" :can-bulk-edit="effectiveRowActions.canEdit" :can-bulk-restore="effectiveRowActions.canEdit" :can-create="canCreateRecordByHand" :frozen-left-column-ids="activeFrozenLeftColumnIds" :frozen-top-row-count="activeFrozenTopRowCount" :aggregation-config="activeAggregationConfig" :aggregates="aggregateValues" :aggregate-too-large="aggregateTooLarge" :aggregate-groups="aggregateGroups" :field-read-only-ids="readOnlyFieldIds" :column-widths="activeColumnWidths" :collapsed-group-keys="activeCollapsedGroupKeys"
          :row-action-overrides="grid.rowActionOverrides.value"
          :manual-row-record-ids="manualRowRecordIdsInGrid" :manual-row-field-ids="manualRowEditableFieldIds"
          :manual-row-create="manualRowsCreateAvailable"
          :context-menu-enabled="!capabilitiesStale && !recordViewDenied && !manualRowDialog.visible"
          :can-copy-as-new-row="gridCopyRoute !== null && !manualRowDialog.visible"
          :can-copy-manual-sibling="manualShortcutsAvailable && gridCopyRoute === 'manual' && !manualRowDialog.visible"
          :can-add-manual-child="manualShortcutsAvailable && !!manualRowComponentFieldIds && gridCopyRoute === 'manual' && !manualRowDialog.visible"
          :manual-row-menu-applicability="manualRowMenuApplicability"
          :paste-row-count="pasteRowCount"
          :can-prefill-manual-row="manualRowPrefillAvailable"
          :can-use-fill-history="fillHistoryFields.length > 0"
          :manual-row-filter-available="manualRowsFilterAvailable"
          :effective-demand-dates="effectiveDemandDates"
          :manual-rows-only="manualRowsOnly"
          :manual-row-filter-error="manualRowsOnly && Boolean(grid.error.value)"
          :commit-range="grid.patchRange"
          :range-context-key="JSON.stringify([workbench.activeSheetId.value, workbench.activeViewId.value, rowScopeKey])"
          :link-summaries="grid.linkSummaries.value" :person-summaries="grid.personSummaries.value" :attachment-summaries="grid.attachmentSummaries.value"
          :enable-multi-select="gridAllowsAnyDelete || effectiveRowActions.canEdit || rowCopyRoute !== null"
          :group-fields="grid.groupFields.value"
          :search-text="searchText" :row-density="rowDensity"
          :can-load-more="gridCanLoadMore" :infinite-scroll="gridUsesInfiniteScroll"
          :page-size="grid.pageSize?.value" :page-size-options="GRID_PAGE_SIZE_OPTIONS" @set-page-size="onSetGridPageSize"
          :total-rows="grid.page.value.total"
          :upload-fn="uploadAttachmentFn"
          :delete-attachment-fn="deleteAttachmentFn"
          :can-comment="effectiveRowActions.canComment"
          :comment-presence="commentPresenceState.presenceByRecordId.value"
          :conditional-formatting="conditionalFormattingByRecord"
          :conditional-formatting-scale="conditionalFormattingScaleByField"
          :ai-run-enabled="aiAvailable && effectiveRowActions.canEdit"
          :ai-run-pending="Boolean(aiShortcut.state.pending)"
          :ai-run-busy="aiShortcutBusy"
          :button-run-pending="buttonRunPending"
          :fetch-record="fetchLinkedRecordFn"
          :mention-suggestions="commentMentionSuggestions"
          :mention-search="searchCommentMentions"
          :remote-cursors-by-cell="sheetPresenceState.remoteCursorsByCell.value"
          @cursor-focus="onCellCursorFocus"
          @select-record="onSelectRecord" @toggle-sort="onToggleSort" @patch-cell="onPatchCell"
          @go-to-page="onGridGoToPage" @load-more="grid.loadMore" @open-link-picker="onGridLinkPicker" @open-person-picker="onGridPersonPicker" @resize-column="onSetColumnWidth"
          @bulk-delete="onBulkDelete" @bulk-edit="onBulkEditRequest" @bulk-restore="onBulkRestoreRequest" @reorder-field="onReorderField"
          @create-record="onAddRecord"
          @create-manual-row="openManualRowDialog"
          @toggle-manual-row-filter="onToggleManualRowsFilter"
          @duplicate-record="onDuplicateRecord"
          @copy-as-new-row="onCopyAsNewRow"
          @copy-as-new-rows="onCopyAsNewRows"
          @copy-rows="onCopyRows"
          @paste-rows="onPasteRows"
          @copy-manual-sibling="onManualSiblingCopy"
          @add-manual-child="onAddManualChild"
          @delete-rows="onDeleteMenuRows"
          @prefill-manual-row="onPrefillManualRow"
          @use-fill-history="openFillHistory"
          @set-frozen="onSetFrozen"
          @set-frozen-rows="onSetFrozenRows"
          @set-aggregation="onSetAggregation"
          @toggle-group="onToggleGroup"
          @open-comments="onOpenRecordComments"
          @open-field-comments="onOpenGridFieldComments"
          @toggle-lock="onToggleRecordLock"
          @ai-run="onGridAiRun"
          @run-button="onRunButton"
          @selection-change="onGridSelectionChange"
          @expand-record="onExpandRecord"
        />
      </div>
      <MetaRecordInspector
        ref="recordInspectorRef"
        preserve-focus-on-close
        :class="{ 'meta-record-drawer--overlay': isInspectorOverlay }"
        :visible="inspectorOpen && !!selectedRecordId && !recordViewDenied" :record="selectedRecordResolved" :fields="scopedAllFields"
        :inspector-field-layout="inspectorFieldLayout"
        :fetch-record="fetchLinkedRecordFn"
        :opener-el="inspectorOpenerEl"
        :field-errors="inspectorFieldErrors"
        :sheet-id="workbench.activeSheetId.value ?? undefined"
        :view-id="workbench.activeViewId.value ?? undefined"
        :base-id="activeBaseId || undefined"
        :dispatch-binding="dispatchBinding"
        :api-client="workbench.client"
        :can-edit="effectiveRowActions.canEdit" :can-comment="effectiveRowActions.canComment" :can-delete="effectiveRowActions.canDelete"
        :can-create="canCreateRecordByHand"
        :duplicate-blocked-reason="recordDuplicateBlockedReason"
        :manual-copy-available="manualRowsCreateAvailable"
        :bom-relations="inspectorBomRelations"
        :manual-parent="inspectorManualParent"
        :row-fills="rowFills"
        :can-submit-approval="canSubmitApproval"
        :can-manage-automation="canOpenWorkflowDesigner"
        :field-permissions="inspectorFieldPermissions"
        :row-actions="effectiveRowActions"
        :comment-presence="selectedRecordCommentPresence"
        :link-summaries-by-field="selectedRecordLinkSummaries"
        :person-summaries-by-field="selectedRecordPersonSummaries"
        :attachment-summaries-by-field="selectedRecordAttachmentSummaries"
        :record-ids="drawerRecordIds"
        :upload-fn="drawerUploadAttachmentFn"
        :delete-attachment-fn="drawerDeleteAttachmentFn"
        :ai-shortcut="aiShortcut.state"
        :ai-available="aiAvailable"
        :button-run-pending="buttonRunPending"
        :mention-suggestions="commentMentionSuggestions"
        :mention-search="searchCommentMentions"
        :comments="commentsState.comments.value"
        :comments-loading="commentsState.loading.value"
        :can-resolve-comments="effectiveRowActions.canComment"
        :comment-draft="commentDraft"
        :highlighted-comment-id="highlightedCommentId"
        :comment-target-field-id="activeCommentFieldId"
        :comments-scope-label="commentsScopeLabel"
        :comment-reply-to-id="selectedReplyCommentId"
        :comment-editing-id="selectedEditingCommentId"
        :comment-unread-count="commentInboxState.unreadCount.value"
        :comment-submitting="commentsState.submitting.value"
        :comment-composer-disabled="commentComposerClosed"
        :comments-error="commentsState.error.value"
        :comment-resolving-ids="commentsState.resolvingIds.value"
        :comment-updating-ids="commentsState.updatingIds.value"
        :comment-deleting-ids="commentsState.deletingIds.value"
        :comment-reacting-keys="commentsState.reactingKeys.value"
        :current-user-id="currentUserId"
        :comment-composer-initial-mentions="commentComposerInitialMentions"
        :open-comments="showComments"
        @comments-visible="onCommentsVisible"
        @close="onCloseDrawer" @delete="onDeleteRecord" @duplicate="onDuplicateRecord(selectedRecordId)" @patch="onDrawerPatch"
        @manual-copy="onInspectorManualCopy"
        @bom-relations="onBomRelations"
        @edit-manual-parent="openManualParentDialog"
        @copy-link="onCopyRecordLink"
        @toggle-comments="onToggleComments" @comment-field="onToggleFieldComments" @open-automation="openWorkflowDesigner(selectedRecordId ?? undefined)" @open-link-picker="openLinkPicker" @open-person-picker="openPersonPicker"
        @toggle-lock="onToggleRecordLock"
        @navigate="onDrawerNavigate"
        @restore="onRestoreRecordVersion"
        @ai-preview="onAiPreviewField" @ai-run="onAiRunField"
        @run-button="onRunButton"
        @approval-submitted="onRecordApprovalSubmitted"
        @records-changed="onRowFilled"
        @comment-submit="onSubmitComment" @comment-resolve="onResolveComment" @comment-reply="onReplyToComment" @comment-edit="onEditComment" @comment-delete="onDeleteComment" @comment-cancel-reply="onCancelCommentReply" @comment-cancel-edit="onCancelCommentEdit" @update:comment-draft="commentDraft = $event" @comment-react="onReactToComment" @comment-unreact="onUnreactToComment"
      />
    </div>
    <div v-if="showShortcuts" class="mt-workbench__shortcuts-overlay" @click.self="showShortcuts = false">
      <div class="mt-workbench__shortcuts">
        <div class="mt-workbench__shortcuts-header">
          <strong>{{ wb('kbd.title', isZh) }}</strong>
          <button class="mt-workbench__shortcuts-close" @click="showShortcuts = false">&times;</button>
        </div>
        <div class="mt-workbench__shortcuts-grid">
          <div class="mt-workbench__shortcut"><kbd>&#x2191; &#x2193; &#x2190; &#x2192;</kbd><span>{{ wb('kbd.navigateCells', isZh) }}</span></div>
          <div class="mt-workbench__shortcut"><kbd>Enter</kbd><span>{{ wb('kbd.editCell', isZh) }}</span></div>
          <div class="mt-workbench__shortcut"><kbd>Escape</kbd><span>{{ wb('kbd.cancelClose', isZh) }}</span></div>
          <div class="mt-workbench__shortcut"><kbd>Tab</kbd><span>{{ wb('kbd.nextCell', isZh) }}</span></div>
          <div class="mt-workbench__shortcut"><kbd>Ctrl+C</kbd><span>{{ wb('kbd.copy', isZh) }}</span></div>
          <div class="mt-workbench__shortcut"><kbd>Ctrl+V</kbd><span>{{ wb('kbd.paste', isZh) }}</span></div>
          <div class="mt-workbench__shortcut"><kbd>Ctrl+Z</kbd><span>{{ wb('kbd.undo', isZh) }}</span></div>
          <div class="mt-workbench__shortcut"><kbd>Ctrl+Y</kbd><span>{{ wb('kbd.redo', isZh) }}</span></div>
          <div class="mt-workbench__shortcut"><kbd>Ctrl+Shift+,</kbd><span>{{ wb('kbd.recordPrev', isZh) }}</span></div>
          <div class="mt-workbench__shortcut"><kbd>Ctrl+Shift+.</kbd><span>{{ wb('kbd.recordNext', isZh) }}</span></div>
          <div class="mt-workbench__shortcut"><kbd>?</kbd><span>{{ wb('kbd.toggleHelp', isZh) }}</span></div>
        </div>
      </div>
    </div>
    <MetaBulkEditDialog
      :visible="bulkEditDialog.visible && bulkEditDialog.mode === 'clear'"
      :mode="bulkEditDialog.mode"
      :fields="scopedAllFields"
      :can-edit="effectiveRowActions.canEdit"
      :field-permissions="effectiveFieldPermissions"
      :record-ids="bulkEditDialog.recordIds"
      :busy="bulkEditDialog.busy"
      :error="bulkEditDialog.error"
      :result-message="bulkEditDialog.resultMessage"
      @apply="onBulkEditApply"
      @cancel="onBulkEditCancel"
    />
    <MetaFillHistoryDialog
      v-if="fillHistorySession"
      :session="fillHistorySession"
      @close="fillHistorySession = null"
      @saved="onFillHistorySaved"
    />
    <MetaBulkFillDialog
      :visible="bulkEditDialog.visible && bulkEditDialog.mode === 'set'"
      :fields="scopedAllFields"
      :rows="bulkFill.rows"
      :sheet-id="bulkFill.sheetId || undefined"
      :person-summaries="bulkFill.people"
      :record-ids="bulkEditDialog.recordIds"
      :labels="bulkFill.labels"
      :can-edit="effectiveRowActions.canEdit"
      :field-permissions="effectiveFieldPermissions"
      :busy="bulkEditDialog.busy"
      :error="bulkEditDialog.error"
      :result="bulkFill.result"
      :refresh-token="bulkFill.refreshToken"
      @apply="onBulkFillApply"
      @refresh-failed="onBulkFillRefreshFailed"
      @cancel="onBulkEditCancel"
    />
    <MetaManualRowDialog
      :visible="manualRowDialog.visible"
      :plan="manualRowDialogPlan"
      :submitting="manualRowDialog.submitting"
      :error="manualRowDialog.error"
      :field-errors="manualRowDialog.fieldErrors"
      :prefill-status="manualRowDialog.preview?.status"
      :prefill-values="manualRowDialog.preview?.values"
      :can-restore-prefill-focus="manualRowDialog.canRestorePrefillFocus"
      :parent-field-ids="manualRowParentFieldIds"
      :destination="manualRowDialog.parent?.shown"
      :allow-unnumbered-parents="manualRowsBlock?.allowUnnumberedParents"
      :number-parent="manualRowsEditGate ? numberManualParent : undefined"
      :own-code-field-id="manualRowCodeFieldId"
      :search-parent-options="searchManualRowParentOptions"
      @submit="onManualRowDialogSubmit"
      @cancel="closeManualRowDialog"
    />
    <MetaManualRowParentDialog
      :visible="manualParentDialog.visible"
      :current="manualParentDialog.current"
      :allow-unnumbered-parents="manualRowsBlock?.allowUnnumberedParents"
      :number-parent="manualRowsEditGate ? numberManualParent : undefined"
      :own-code="manualParentDialog.ownCode"
      :search="searchManualRowParentOptions"
      :submitting="manualParentDialog.submitting"
      :error="manualParentDialog.error"
      @submit="onManualParentDialogSubmit"
      @cancel="closeManualParentDialog"
    />
    <MetaImportModal
      :visible="showImportModal"
      :sheet-id="workbench.activeSheetId.value"
      :fields="importSurfaceFields"
      :existing-field-names="importExistingFieldNames"
      :field-resolvers="importFieldResolvers"
      :importing="importSubmitting"
      :result="importResult"
      :can-create-fields="caps.canManageFields.value"
      :create-fields-error="importCreateFieldsError"
      :created-field-columns="importCreatedFieldColumns"
      @update:dirty="importDirty = $event"
      @close="closeImportModal"
      @cancel-import="cancelImport"
      @import="onBulkImport"
    />
    <MetaExportDialog
      :visible="exportDialogVisible"
      :fields="scopedGridFields"
      :selected-row-count="exportSelectedRecordIds.size"
      :initial-format="exportInitialFormat"
      @confirm="onExportDialogConfirm"
      @cancel="exportDialogVisible = false"
    />
    <MetaCopySheetDialog
      :visible="showCopySheetDialog"
      :sheet-id="copySheetSourceId"
      :sheet-name="copySheetSourceName"
      :base-name="copySheetBaseName"
      :fields="copySheetFieldChoices"
      :views="copySheetViewChoices"
      :client="workbench.client"
      @close="closeCopySheetDialog"
      @copied="onCopySheetCopied"
    />
    <RestorePreviewDialog
      :visible="restorePreview.visible"
      :loading="restorePreview.loading"
      :changes="restorePreview.changes"
      :schema-drift="restorePreview.schemaDrift"
      :executable="restorePreview.executable"
      :field-name="restorePreviewFieldName"
      :is-zh="isZh"
      @confirm="onConfirmRestore"
      @cancel="onCancelRestore"
    />
    <RestoreBatchDialog
      :visible="batchRestore.visible"
      :phase="batchRestore.phase"
      :loading="batchRestore.loading"
      :executing="batchRestoreExecuting"
      :target-version="batchRestore.targetVersion"
      :preview-records="batchRestore.records"
      :restorable-count="batchRestore.restorableCount"
      :skipped-count="batchRestore.skippedCount"
      :executable="batchRestore.executable"
      :result-records="batchRestore.resultRecords"
      :restored-count="batchRestore.restoredCount"
      :record-label-of="batchRecordLabel"
      :is-zh="isZh"
      @preview-version="onBatchPreviewVersion"
      @confirm="onConfirmBatchRestore"
      @cancel="onBatchRestoreCancel"
      @done="onBatchRestoreDone"
    />
    <MetaLinkPicker
      :visible="linkPickerVisible"
      :field="linkPickerField"
      :current-value="linkPickerCurrentValue"
      @close="pickerSessions.close('link')"
      @confirm="onLinkPickerConfirm"
    />
    <MetaPersonPicker
      v-if="personPickerVisible || workbench.activeSheetId.value"
      :visible="personPickerVisible"
      :field="personPickerField"
      :sheet-id="workbench.activeSheetId.value"
      :current-value="personPickerCurrentValue"
      :current-summaries="personPickerCurrentSummaries"
      @close="pickerSessions.close('person')"
      @confirm="onPersonPickerConfirm"
    />
    <MetaFieldManager
      :visible="showFieldManager"
      :fields="propertyVisibleWorkbenchFields"
      :sheets="workbench.sheets.value"
      :sheet-id="workbench.activeSheetId.value"
      :hierarchy-parent-field-ids="hierarchyParentFieldIds"
      :dry-run-fn="dryRunFormulaFn"
      :current-record-id="selectedRecordId"
      :ai-preview-fn="aiPreviewFn"
      :ai-preview-busy="aiShortcutBusy"
      :ai-usage-summary-fn="aiUsageSummaryFn"
      :formula-suggest-fn="formulaSuggestFn"
      :ai-available="aiAvailable"
      :ai-unavailable-confirmed="aiUnavailableConfirmed"
      :list-bases-fn="listBasesForFieldFn"
      :list-foreign-sheets-fn="listForeignSheetsForFieldFn"
      :list-foreign-fields-fn="listForeignFieldsForFieldFn"
      @update:dirty="fieldManagerDirty = $event"
      @bulk-fill="onFieldManagerBulkFill"
      @close="showFieldManager = false" @create-field="onCreateField" @update-field="onUpdateField" @delete-field="onDeleteField"
    />
    <MetaAiBulkFillDialog
      :visible="aiBulkFillVisible"
      :controller="aiBulkFill"
      :field-id="aiBulkFillFieldId"
      :view-id="workbench.activeViewId.value"
      :selected-record-ids="[...exportSelectedRecordIds]"
      :field-name="bulkFillFieldName"
      :record-name="bulkFillRecordName"
      :is-zh="isZh"
      @close="onBulkFillClose"
      @committed="onBulkFillCommitted"
    />
    <MetaViewManager
      v-if="showViewManager || workbench.activeSheetId.value"
      :visible="showViewManager" :views="workbench.views.value" :fields="propertyVisibleWorkbenchFields" :sheet-id="workbench.activeSheetId.value"
      :active-view-id="workbench.activeViewId.value" :field-permissions="effectiveFieldPermissions"
      :view-permissions="effectiveViewPermissions"
      @update:dirty="viewManagerDirty = $event"
      @close="showViewManager = false" @create-view="onCreateView" @update-view="onUpdateView" @delete-view="onDeleteView"
    />
    <MetaSheetPermissionManager
      v-if="showPermissionManager || workbench.activeSheetId.value"
      :visible="showPermissionManager"
      :sheet-id="workbench.activeSheetId.value"
      :client="workbench.client"
      :fields="grid.fields.value"
      :views="workbench.views.value"
      :field-permission-entries="fieldPermissionEntries"
      :view-permission-entries="viewPermissionEntries"
      @close="showPermissionManager = false"
      @updated="onSheetPermissionsUpdated"
      @update-field-permission="onFieldPermissionUpdated"
      @update-view-permission="onViewPermissionUpdated"
    />
    <!-- B1-06: rule updates (toggle/delete/save all emit `updated`) must NOT dismiss the manager —
         it maintains its own list state in place; only an explicit close does. Closing on every
         update forced users to reopen the modal after each toggle/delete/save. -->
    <MetaAutomationManager
      v-if="showAutomationManager || workbench.activeSheetId.value"
      :visible="showAutomationManager"
      :sheet-id="workbench.activeSheetId.value"
      :selected-record-ids="!capabilitiesStale && canSubmitApproval ? handoffSelection : []"
      :fields="grid.fields.value"
      :client="workbench.client"
      :views="workbench.views.value"
      :can-open-ding-talk-group-settings="true"
      @updated="refreshRowFills"
      @records-changed="grid.reloadCurrentPage()"
      @close="showAutomationManager = false"
      @open-dingtalk-groups="openApiTokenManager('dingtalk-groups')"
    />
    <MetaFormShareManager
      v-if="showFormShareManager || workbench.activeSheetId.value"
      :visible="showFormShareManager"
      :sheet-id="workbench.activeSheetId.value"
      :view-id="workbench.activeViewId.value"
      :client="workbench.client"
      :locked-hint="sharedViewSettingsLockedHint"
      @close="showFormShareManager = false"
      @updated="showFormShareManager = false"
    />
    <MetaApiTokenManager
      :visible="showApiTokenManager"
      :sheet-id="workbench.activeSheetId.value"
      :client="workbench.client"
      :can-manage-automation="caps.canManageAutomation.value"
      :initial-tab="apiTokenManagerInitialTab"
      @close="showApiTokenManager = false"
    />

    <SheetTrashModal
      :open="showTrash"
      :base-id="activeBaseId || ''"
      :client="workbench.client"
      @close="showTrash = false"
      @restored="onSheetTrashRestored"
    />

    <HistoryCenterModal
      :open="showHistory"
      :base-id="activeBaseId || ''"
      :sheet-id="workbench.activeSheetId.value"
      :fields="twoLayerVisibleFields"
      :link-summaries="grid.linkSummaries.value"
      :person-summaries="grid.personSummaries.value"
      :initial-batch-id="historyDeepLinkBatchId"
      :can-restore-records="caps.canDeleteRecord.value"
      @close="closeHistory"
      @open-record="onHistoryOpenRecord"
      @restored="onHistoryRecordRestored"
    />
    <MetaConfigHistoryModal
      :visible="configHistory.visible"
      :scope-key="workbench.activeSheetId.value"
      :items="configHistory.items"
      :loading="configHistory.loading"
      :entity-type="configHistory.entityType"
      :record-label-of="configHistoryLabelOf"
      :is-zh="isZh"
      :preview-revert="configRestorePreview"
      :execute-revert="configRestoreExecute"
      :view-permissions="effectiveViewPermissions"
      @close="closeConfigHistory"
      @filter-change="onConfigHistoryFilter"
      @reverted="onConfigReverted"
    />
    <RecoveryArchiveModal
      v-if="showRecoveryArchive || workbench.activeSheetId.value"
      :visible="showRecoveryArchive"
      :sheet-id="workbench.activeSheetId.value"
      :sheet-name="activeSheetExportName"
      :capture-archive="recoveryArchiveCaptureWire"
      :read-capture="recoveryArchiveReadCaptureWire"
      :is-zh="isZh"
      :fields="scopedGridFields"
      :selected-record-ids="[...exportSelectedRecordIds]"
      :list-catalog="recoveryArchiveCatalogWire"
      :list-jobs="recoveryArchiveListJobsWire"
      :preview-archive="recoveryArchivePreviewWire"
      :execute-archive="recoveryArchiveExecuteWire"
      :accept-job="recoveryArchiveAcceptJobWire"
      :read-job="recoveryArchiveReadJobWire"
      :resume-job="recoveryArchiveResumeJobWire"
      :cancel-job="recoveryArchiveCancelJobWire"
      @close="showRecoveryArchive = false"
      @executed="onRecoveryArchiveExecuted"
      @refresh="onRecoveryArchiveChanged"
    />
  </div>
</template>

<script setup lang="ts">
import { notificationFormOpener, revealFocusedControl } from '../utils/reveal-focused-control'
import { copyText } from '../../utils/clipboard'
import { isWriteRefused } from '../../utils/networkErrors'
import { ref, shallowRef, reactive, computed, inject, nextTick, onMounted, onBeforeUnmount, watch } from 'vue'
import { RouterLink, useRouter, isNavigationFailure, NavigationFailureType, routeLocationKey } from 'vue-router'
import { AppRouteNames } from '../../router/types'
import { useAuth } from '../../composables/useAuth'
import { useLocale } from '../../composables/useLocale'
import { scheduleIdle } from '../../utils/scheduleIdle'
import { randomUuid } from '../../utils/uuid'
import type { CalendarVisibleRange } from '../../composables/useCalendarDays'
import {
  EffectiveCalendarFetchError,
  effectiveCalendarItemToChip,
  fetchEffectiveCalendar,
  isCalendarEffectiveItemNoteworthy,
  type CalendarEffectiveChip,
} from '../../services/attendance/effectiveCalendar'
import { useFeatureFlags } from '../../stores/featureFlags'
import {
  workbenchLabel as wb,
  conflictMessage as fmtConflictMessage,
  presenceLabel as fmtPresenceLabel,
  presenceTitle as fmtPresenceTitle,
  commentInboxTitle as fmtCommentInboxTitle,
  mentionsUnread as fmtMentionsUnread,
  mentionsRecords as fmtMentionsRecords,
  templateInstalled as fmtTemplateInstalled,
  formSubmitSuccess as fmtFormSubmitSuccess,
  recordsImported as fmtRecordsImported,
  recordsFailedToImport as fmtRecordsFailedToImport,
  duplicateRowsSkipped as fmtDuplicateRowsSkipped,
  recordsDeleted as fmtRecordsDeleted,
  pasteRowsConfirm as fmtPasteRowsConfirm,
  pasteRowsLimit as fmtPasteRowsLimit,
  rowsPasted as fmtRowsPasted,
  rowsPastedElsewhere as fmtRowsPastedElsewhere,
  rowsPastePartial as fmtRowsPastePartial,
  deleteRowsConfirm as fmtDeleteRowsConfirm,
  recordNotFound as fmtRecordNotFound,
  sheetDeleteConfirm as fmtSheetDeleteConfirm,
  sheetDeleteErrorMessage as fmtSheetDeleteErrorMessage,
  fieldDeleteErrorMessage as fmtFieldDeleteErrorMessage,
  saveTplSource as fmtSaveTplSource,
  saveTplBatchFields as fmtSaveTplBatchFields,
  limitedSheetAccessMessage,
  type LimitedSheetAction,
} from '../utils/workbench-labels'
import {
  batchBindingFieldIds,
  classifyMissingBatchBindings,
  decideImportedBatchSetup,
  readBatchSetupFlag,
  withIncludeBatchWorkflow,
} from '../utils/batch-config-reuse'
import { recordApprovalSubmittedToast, recordLabel } from '../utils/meta-record-labels'
import { createWorkbenchUndo, drawerCommitContainers, installWorkbenchUndo, isWorkbenchGridSurface, isWorkbenchGridTarget } from '../utils/workbench-undo'
import { resolveMentionDisplayField, resolvePrimaryField } from '../utils/recordDisplay'
import { DEFAULT_GRID_PAGE_SIZE, GRID_PAGE_SIZE_OPTIONS, clampGridPageSize, readGridPageSize, writeGridPageSize } from '../utils/grid-page-size'
import type { MetaRecordInspectorFieldLayout } from '../utils/recordDisplay'
import { attachmentLimitError, resolveButtonFieldProperty } from '../utils/field-config'
import { DIALOG_META_REFRESH_INTERVAL_MS } from '../utils/dialog-meta-refresh'
import {
  bulkFailure as fmtBulkFailure,
  bulkFailureSamples as fmtBulkFailureSamples,
  bulkPartialSuccess as fmtBulkPartialSuccess,
  bulkSuccess as fmtBulkSuccess,
  bulkVersionConflict as fmtBulkVersionConflict,
  bulkEditLabel,
  fillHistoryLabel,
} from '../utils/meta-bulk-edit-labels'
import type {
  CellChange,
  LinkedRecordSummary,
  MetaAttachment,
  MetaAttachmentDeleteFn,
  MetaAttachmentUploadContext,
  MetaAttachmentUploadFn,
  MetaCommentMentionSearchResult,
  MetaCommentMentionSuggestion,
  MetaCommentsScope,
  MetaManualRowParentFieldIds,
  MetaFieldPermission,
  MetaField,
  MetaFieldCreateType,
  MetaFieldType,
  MetaRecord,
  MetaRecordApprovalSubmission,
  MetaRowActions,
  MetaViewPermission,
  MetaFieldPermissionEntry,
  MetaViewPermissionEntry,
  MetaTemplate,
  CreateTemplateFromBaseResult,
  PatchResult,
  PersonSummary,
  RowDensity,
} from '../types'
import type { MultitableRole } from '../composables/useMultitableCapabilities'
import type { SortRule, FilterConjunction, ManualCellWrite } from '../composables/useMultitableGrid'
import { manualRowDestinationText, manualRowLabel } from '../utils/manual-row-labels'
import { confirmManualRowParentDependents } from '../utils/manual-row-parent-dependents'
import {
  isBlankManualRowValue,
  isManualRowSelfParent,
  isManualSupplementMarked,
  manualChildParentName,
  manualRowCodeChangeNeedsDependentsCheck,
  manualRowDestination,
  manualRowParentCellText,
  manualRowsCreateEnabled,
  manualRowsCreateRefusalKey,
  manualRowsEditEnabled,
  manualRowsNoticeOf,
  readManualRowsBlock,
  resolveManualRowDialogPlan,
  resolveManualRowEditableFieldIds,
  type ManualRowDestination,
} from '../utils/manual-rows'
import MetaManualRowDialog from '../components/MetaManualRowDialog.vue'
import MetaManualRowParentDialog from '../components/MetaManualRowParentDialog.vue'
import type { MetaManualParentRef } from '../types'
import {
  bomRelationsLabel,
  bomRelationsSourceValue,
  buildBomRelationsViewerFilter,
  readBomRelationsBlock,
  type BomRelationKind,
} from '../utils/bom-relations'
import { useMultitableWorkbench } from '../composables/useMultitableWorkbench'
import { useRowFills } from '../composables/useRowFills'
import { useStockPrepDemandDates } from '../composables/useStockPrepDemandDates'
import { useMultitableGrid } from '../composables/useMultitableGrid'
import { useBatchRowsScope } from '../composables/useBatchRowsScope'
import { CELL_WRITE_SUPERSEDED } from '../utils/cell-write'
import { fieldAnchoredPatchMessage, resolvePatchFailureRoute } from '../utils/patch-failure-routing'
import { metaCoreLabel, fieldTypeLabel } from '../utils/meta-core-labels'
import { linkPickerLabel } from '../utils/meta-link-picker-labels'
import { onYjsClientOutdated } from '../utils/yjsClientOutdatedNotice'
import { onYjsInvalidChange } from '../utils/yjsInvalidChangeNotice'
import { onYjsRecordLocked } from '../utils/yjsRecordLockedNotice'
import { viewTypeLabel } from '../utils/meta-manager-labels'
import { useMultitableCapabilities } from '../composables/useMultitableCapabilities'
import { usePersonalViewToggle } from '../composables/usePersonalViewToggle'
import { reorderViewFields } from '../utils/reorder-view-fields'
import { useMultitableComments } from '../composables/useMultitableComments'
import { useMultitableCommentPresence } from '../composables/useMultitableCommentPresence'
import { useMultitableCommentInbox } from '../composables/useMultitableCommentInbox'
import { useMultitableCommentInboxSummary } from '../composables/useMultitableCommentInboxSummary'
import { useMultitableCommentRealtime } from '../composables/useMultitableCommentRealtime'
import { useMultitableSheetPresence } from '../composables/useMultitableSheetPresence'
import { useMultitableSheetRealtime } from '../composables/useMultitableSheetRealtime'
import { subscribeToMultitableCommentSheetRealtime } from '../realtime/comments-realtime'
import MetaBatchRowsBanner from '../components/MetaBatchRowsBanner.vue'
import MetaSheetViewRail from '../components/MetaSheetViewRail.vue'
import MetaToolbar from '../components/MetaToolbar.vue'
import MetaGridTable from '../components/MetaGridTable.vue'
import StockPreparationYidaTargets from '../../components/integration/stockPreparation/StockPreparationYidaTargets.vue'
import StockPrepRowHandoffs from '../components/StockPrepRowHandoffs.vue'
import type { StockPrepFillPage } from '../stockPrepLightFill'
import { readStockPrepBrowserScope } from '../../utils/stockPrepBrowserScope'
import { stockPrepHandoffLink } from '../stockPrepHandoffLink'
import MetaExportDialog, { type ExportConfirmPayload } from '../components/MetaExportDialog.vue'
import MetaCopySheetDialog from '../components/MetaCopySheetDialog.vue'
import { copySheetLabel, copySheetSuccessToast } from '../utils/meta-copy-sheet-labels'
import type { CopySheetResult } from '../types'
import RestorePreviewDialog from '../components/RestorePreviewDialog.vue'
import RestoreBatchDialog from '../components/RestoreBatchDialog.vue'
import type {
  ConfigRestoreExecuteConfirm,
  ExactAnchorRequest,
  RecoveryArchiveExecuteResult,
  RecoveryArchiveJobPage,
  RecoveryArchiveJobSnapshot,
  RecoveryArchivePreview,
  RecoveryArchiveScope,
  RestoreBatchExecuteRecord,
  RestoreBatchPreviewRecord,
  RestorePreviewChange,
} from '../api/client'
import { buildBatchExpectedVersions } from '../utils/batch-restore-expected-versions'
import { resolveSelectionLabels } from '../utils/batch-restore-labels'
import MetaFormView from '../components/MetaFormView.vue'
import MetaRecordInspector from '../components/MetaRecordInspector.vue'
import { createDispatchBinding } from '../../tasks/recordTaskDispatchIdentity'
import { useFormPickerSession, type PickerOwner } from '../composables/useFormPickerSession'
import { onMultitableBeforeSend } from '../api/beforeSend'
import MetaNotificationBell from '../components/MetaNotificationBell.vue'
import MetaLinkPicker from '../components/MetaLinkPicker.vue'
import MetaPersonPicker from '../components/MetaPersonPicker.vue'
import MetaTemplateCard from '../components/MetaTemplateCard.vue'
import MetaFieldManager from '../components/MetaFieldManager.vue'
import MetaAiBulkFillDialog from '../components/MetaAiBulkFillDialog.vue'
import MetaViewManager from '../components/MetaViewManager.vue'
import SheetTrashModal from '../components/SheetTrashModal.vue'
import HistoryCenterModal from '../components/HistoryCenterModal.vue'
import MetaConfigHistoryModal from '../components/MetaConfigHistoryModal.vue'
import RecoveryArchiveModal from '../components/RecoveryArchiveModal.vue'
import ResetToPointPicker from '../components/ResetToPointPicker.vue'
import { refreshAfterConfigRevert } from './config-revert-refresh'
import type { MetaConfigRevision } from '../api/client'
import MetaSheetPermissionManager from '../components/MetaSheetPermissionManager.vue'
import MetaAutomationManager from '../components/MetaAutomationManager.vue'
import MetaFormShareManager from '../components/MetaFormShareManager.vue'
import MetaApiTokenManager from '../components/MetaApiTokenManager.vue'
import MetaBasePicker from '../components/MetaBasePicker.vue'
import MetaKanbanView from '../components/MetaKanbanView.vue'
import MetaGalleryView from '../components/MetaGalleryView.vue'
import MetaCalendarView from '../components/MetaCalendarView.vue'
import MetaTimelineView from '../components/MetaTimelineView.vue'
import MetaGanttView from '../components/MetaGanttView.vue'
import MetaHierarchyView from '../components/MetaHierarchyView.vue'
import MetaToast, { type ToastAction } from '../components/MetaToast.vue'
import MetaImportModal from '../components/MetaImportModal.vue'
import MetaBulkEditDialog from '../components/MetaBulkEditDialog.vue'
import MetaBulkFillDialog from '../components/MetaBulkFillDialog.vue'
import MetaFillHistoryDialog from '../components/MetaFillHistoryDialog.vue'
import type { FillHistorySession } from '../utils/fill-history-plan'
import MetaBatchPush from '../components/MetaBatchPush.vue'
import MetaWorkflowLinks from '../components/MetaWorkflowLinks.vue'
import MetaMaterialChangeRules from '../components/MetaMaterialChangeRules.vue'
import MetaLinkedWorkflowStart from '../components/MetaLinkedWorkflowStart.vue'
import MetaMentionPopover from '../components/MetaMentionPopover.vue'
import MetaDashboardView from '../components/MetaDashboardView.vue'
import MetaBusinessAssistant from '../components/MetaBusinessAssistant.vue'
import MetaBusinessAssistantFollowUp from '../components/MetaBusinessAssistantFollowUp.vue'
import type { AssistantTableResult } from '../api/businessAssistantDrafts'
import type { FollowUpSource } from '../api/businessAssistantFollowUp'
import { MtButton } from '../ui'
import type { MetaBase } from '../types'
import { bulkImportRecords } from '../import/bulk-import'
import {
  createImportAbortError,
  extractImportTokens,
  type ImportBuildFailure,
  type ImportResolveContext,
  type ImportValueResolver,
} from '../import/delimited'
import { buildXlsxBuffer } from '../import/xlsx-mapping'
import { dateTimeExportText } from '../utils/field-display'
import { loadLookupTargetFields, lookupTargetSignature } from '../utils/lookup-target-fields'
import {
  MAX_FIELD_NAME_LENGTH,
  MAX_SHEET_FIELDS,
  createFieldPlaceholderId,
  planCreateFieldNames,
  type ImportSubmitPayload,
} from '../import/create-fields'
import {
  importLabel,
  createFieldFailed as fmtCreateFieldFailed,
  createFieldLimitReached as fmtCreateFieldLimitReached,
  createFieldNameInvalid as fmtCreateFieldNameInvalid,
  createFieldNameTooLong as fmtCreateFieldNameTooLong,
  importPersonValueTooBroad as fmtImportPersonValueTooBroad,
} from '../utils/meta-import-labels'
import { filterPropertyVisibleFields, isFieldAlwaysReadOnly, isFieldBulkEditable } from '../utils/field-permissions'
import { writableFormSubmission } from '../utils/form-submission'
import { isLinkField, isNativePersonField, isPersonField } from '../utils/link-fields'
import {
  calendarHolidaySyncNotice,
  type CalendarHolidayFetchState,
} from '../utils/calendar-holiday-notice'
import { addPeopleLookupToken, inferPeopleLookupKind, resolvePeopleImportValue } from '../utils/people-import'
import { parseFrozenIds } from '../utils/frozen-columns'
import { parseFrozenTopRowCount } from '../utils/frozen-rows'
import {
  parseColumnWidths,
  parseRowDensity,
  resolveActiveCollapsedKeysForFields,
  mergeColumnWidths,
  mergeRowDensity,
  mergeGroupCollapse,
} from '../utils/view-display-prefs'
import { resolveAiAvailability, useAiShortcut, type AiAvailabilityState } from '../composables/useAiShortcut'
import { useAiBulkFill } from '../composables/useAiBulkFill'
import type { AiShortcutConfigInput } from '../api/client'
import { buildFieldScaleMap, buildRecordFormattingMap, decideScaleStatsRefetch, extractRulesFromConfig, extractScaleRulesFromConfig, scaleStatsFieldIds, type FieldScaleServerStats } from '../utils/conditional-formatting'
import {
  decorateAndSortBases,
  readFavoriteBaseIds,
  toggleFavoriteBaseId,
} from '../utils/base-local-state'
import { useRecentBaseSession } from '../composables/useRecentBaseSession'
import { recordShellRecentBaseOpen } from '../../utils/shellRecentOpens'
import { ElIcon } from 'element-plus'
import {
  MessageBox as IconMentions,
  ChatDotRound as IconCommentInbox,
  Setting as IconFields,
  Lock as IconAccess,
  Menu as IconViews,
  Setting as IconWorkflow,
  Lightning as IconAutomations,
  Files as IconTemplates,
  DataBoard as IconDashboard,
  Link as IconShareForm,
  Key as IconApiWebhooks,
  Delete as IconTrash,
  Clock as IconHistory,
  Setting as IconConfigHistory,
  FolderOpened as IconArchiveRecovery,
} from '@element-plus/icons-vue'

// Feature-row chrome icon map (UI-P1b). Same idiom as MetaToolbar's ICON map (UI-P1 slice-1): keyed by
// action so the template reads `ICON.trash` etc. `fields`/`workflow`/`configHistory` intentionally share
// the Setting glyph — the source markup already rendered the same gear character (&#x2699;) for all three,
// so this is a like-for-like swap, not a new distinction.
const ICON = {
  mentions: IconMentions,
  commentInbox: IconCommentInbox,
  fields: IconFields,
  access: IconAccess,
  views: IconViews,
  workflow: IconWorkflow,
  automations: IconAutomations,
  templates: IconTemplates,
  dashboard: IconDashboard,
  shareForm: IconShareForm,
  apiWebhooks: IconApiWebhooks,
  trash: IconTrash,
  history: IconHistory,
  configHistory: IconConfigHistory,
  archiveRecovery: IconArchiveRecovery,
} as const

const props = defineProps<{ sheetId?: string; viewId?: string; baseId?: string; batchRows?: string; recordId?: string; commentId?: string; fieldId?: string; openComments?: boolean; mode?: string; role?: MultitableRole }>()
const emit = defineEmits<{
  (e: 'ready', payload: { baseId: string; sheetId: string; viewId: string }): void
  (e: 'batch-rows-end'): void
  (e: 'external-context-result', payload: {
    status: 'applied' | 'failed' | 'superseded'
    context: { baseId: string; sheetId: string; viewId: string }
    reason?: 'sync-failed' | 'superseded'
    requestId?: string | number
  }): void
}>()

const role = ref<MultitableRole>(props.role ?? 'editor')
const router = useRouter()
const auth = useAuth()
// useLocale().isZh is a ComputedRef<boolean>; template auto-unwraps it,
// script reads isZh.value (see T2 i18n dev MD).
const { isZh } = useLocale()
// 派发任务 (R-45 step 1): this page's dispatch binding (tasks/recordTaskDispatchIdentity.ts), made before the
// first request. A dispatch from the record drawer is sent only under the identity it holds, and not at all
// once any other identity has been seen. Every multitable request of this page checks it right before it is
// sent (api/beforeSend.ts: told in the same run as apiFetch reads the session headers), so record
// content read while another user or org was signed in, rows and single records alike, poisons it even when
// the identity has changed back since. The signal is app-wide (every multitable client tells it), so no
// client the page reads through is left out.
const dispatchBinding = createDispatchBinding()
const stopDispatchSendChecks = onMultitableBeforeSend(() => { dispatchBinding.check() })
onBeforeUnmount(() => {
  stopDispatchSendChecks()
  dispatchBinding.dispose()
})
const demandDateSessionEpoch = ref(0)
const bellSessionRevision = ref(0)
const { recentBaseOpens, captureBaseSession, rememberRecentBase } = useRecentBaseSession(() => {
  demandDateSessionEpoch.value += 1
  bellSessionRevision.value += 1
  bases.value = []
  installingTemplateId.value = null
  refreshRowFills()
  // A host owner change remounts us in this flush. Only the surviving instance should reload.
  void nextTick(() => { if (workbenchAlive) void loadBases({ force: true }) })
})
const workbench = useMultitableWorkbench({
  initialBaseId: props.baseId,
  initialSheetId: props.sheetId,
  initialViewId: props.viewId,
  captureSession: captureBaseSession,
})
const capabilitySource = computed(() => workbench.capabilities.value ?? role.value)
const caps = useMultitableCapabilities(capabilitySource)
// 人工补充行 B3 (ADR adr-stock-prep-manual-rows-20261030 §3.7, OQ3–OQ8): /context sends `stockPreparationManualRows`
// ONLY on a registered project sheet (P_reg), to an actor who can create, edit or delete. While it is present — WHATEVER
// its state — every generic create entry below is hidden (`canCreateRecordByHand`). In state `allowed` the toolbar's, the
// grid's inline row's and the footer's places hold 「新增人工补充行」 instead (`manualRowsCreateAvailable`, R74's footer
// kept); in every other state there is no entry at all and the note shows the state's reason. Every manual-row control
// is gated on THIS block, never on a row's `manualSupplement` mark (#6664 note N2), which is only the 「人工补充」 label.
// Read fail-closed (utils/manual-rows.ts): absent ⇒ exactly the old behaviour; present but malformed ⇒ `unavailable`,
// no manual control.
const manualRowsBlock = computed(() => readManualRowsBlock(capabilitySource.value))
// R68 (#6454 judge note): /context sends `recordCreateBlockedByLock: true` when the sheet has a column people may
// not write (the 备料 project sheet's PLM columns) that its own validation also marks required, so a record a
// person creates can never pass. Every hand-create entry below (toolbar add / import, grid "+ row", the
// duplicate action, kanban / gallery / calendar / timeline / gantt / hierarchy create, a new form submission)
// reads `canCreateRecordByHand`, and the note under the capability banner says why. Same fail-closed read as
// canDeleteSheet (`=== true` off the /context object): absent ⇒ exactly the old `caps.canCreateRecord`. (Since B3 the
// new form submission reads `canSubmitNewFormRecord` — this same R68 rule without the manual-rows block, OQ7.)
const recordCreateBlockedByLock = computed(() => capabilitySource.value?.recordCreateBlockedByLock === true)
const canCreateRecordByHand = computed(() => caps.canCreateRecord.value && !recordCreateBlockedByLock.value && manualRowsBlock.value === null)
// 人工补充行 OQ7 「表单不改」: a NEW form-view submission goes through the form route (POST /views/:viewId/submit), which
// the series leaves exactly as it was — so it keeps the pre-B3 rule (R68 only), not the manual-rows block. (On an
// unlocked registered sheet the form's create stays usable until the lock is repaired; on a locked one R68 closes it.)
const canSubmitNewFormRecord = computed(() => caps.canCreateRecord.value && !recordCreateBlockedByLock.value)
// 备料分批拉取第一期 step 3: /context sends `gridExportClosure` ONLY on a sheet the host stamped closed for generic
// grid export (canExport is then already false). The toolbar keeps its export buttons visible but disabled with
// this reason, and every client-side export entry below re-checks `canRunGridExport()` before it builds a file.
// Same fail-closed read as recordCreateBlockedByLock: absent ⇒ exactly the old behaviour.
// Review round 1, fix 3 / round 2: `selectSheet` switches the active sheet at once, but the capabilities (and so the
// closure marker) stay the PREVIOUS sheet's until its `/context` lands. In that window nothing about the active
// sheet is known: no generic export may start (`canRunGridExport` refuses), the toolbar keeps its export pair
// mounted but disabled (`exportPending`), and a closure reason is shown only when the capabilities belong to the
// active sheet (no stale reason after closed -> open). Only a string owner can be stale: before any context it is
// null. Typed through the composable's return type (no cast), so removing `capabilitiesSheetId` there is a type
// error here; the `?.` only tolerates the many spec doubles of the composable that predate the ref.
const capabilitiesStale = computed(() => {
  const owner = workbench.capabilitiesSheetId?.value
  return typeof owner === 'string' && owner !== workbench.activeSheetId.value
})
const gridExportClosed = computed(() => {
  const marker = (capabilitySource.value as { gridExportClosure?: unknown } | null | undefined)?.gridExportClosure
  return marker !== null && marker !== undefined && marker !== false
})
const gridExportClosedReason = computed(() => (
  gridExportClosed.value && !capabilitiesStale.value ? wb('notice.gridExportClosed', isZh.value) : null
))
const featureFlags = useFeatureFlags()
const { rowFills, refreshRowFills } = useRowFills(workbench.client, workbench.activeSheetId)
// The workflow designer lives at a route gated by the global `workflow` product
// feature (appRoutes.ts requiredFeature). On deployments without that feature the
// router guard redirects to resolveHomePath() (often /attendance), which surfaces
// as the multitable Workflow entry "jumping to attendance" (#1673). Hide the
// designer entries unless the feature is actually reachable.
const canOpenWorkflowDesigner = computed(
  () => caps.canManageAutomation.value && featureFlags.hasFeature('workflow'),
)
// Slice 3 personal-views "My view" toggle (design-lock multitable-personal-views-slice3-fe-toggle-design-
// lock-20260706.md). `enabled()` mirrors the flag-derived session capability (never a client-side env const)
// so a flag-off session can never latch a view into personal mode (G-FE-4). Instantiated BEFORE the grid so
// its `isPersonalMode` getter can be threaded into useMultitableGrid's write-routing switch (G-FE-2).
const personalViewsEnabled = computed(() => capabilitySource.value?.personalViewsEnabled === true)
const personalView = usePersonalViewToggle({ client: workbench.client, enabled: () => personalViewsEnabled.value })
// Rows-per-page is a per-viewer choice kept in localStorage per user + sheet (客户反馈 2026-10-21). Its own ref,
// declared before the grid: the grid's first load runs during useMultitableGrid() itself and reads it through
// resolvePageSize, before `currentUserId` further down exists. Null until the user id resolves (onMounted) =>
// the default size; the resolve then applies the stored size (see onGridPageSizeOwnerResolved).
const gridPageSizeUserId = ref<string | null>(null)
// An attachment upload or delete is a write the grid's history does not hold yet: the drawer, and a grid upload,
// patch the field once it is done (the grid's cell editor patches a remove or clear when it closes; the form view
// keeps it in its draft). The grid's undo and redo wait for it as they do for a cell patch (`holdsHistory`).
let attachmentWrites = 0
// The grid's undo and redo also wait while its cell editor holds a remove or clear that it has not patched into the
// cell yet. The grid is asked each time; while no grid is shown (a view that is not a grid) nothing holds them. Another
// grid view of the sheet keeps the same grid, with its editor still open.
const gridTableRef = ref<InstanceType<typeof MetaGridTable> | null>(null)
async function holdingHistory<T>(write: () => Promise<T>): Promise<T> {
  attachmentWrites += 1
  try {
    return await write()
  } finally {
    attachmentWrites -= 1
  }
}
// Editors can hold a draft even when the new page has the same record IDs.
const rowsOwnerGeneration = ref(0)
// 「打开来源表」 of a pushed batch (?batchRows=): declared before the grid so that its very first read is already narrowed.
const { batchRows, endBatchRows } = useBatchRowsScope({
  sheetId: workbench.activeSheetId,
  viewId: workbench.activeViewId,
  route: () => props,
  opening: () => !workbenchReady.value,
  onEnd: () => emit('batch-rows-end'),
})
const grid = useMultitableGrid({
  sheetId: workbench.activeSheetId,
  viewId: workbench.activeViewId,
  batchRows,
  sessionEpoch: demandDateSessionEpoch,
  isPersonalMode: personalView.isPersonalMode,
  isSharedViewConfigLocked: (viewId) => isSharedViewSettingsLocked(viewId),
  resolvePageSize: (sheetId) => readGridPageSize(gridPageSizeUserId.value, sheetId),
  // #6075 round 3 (S2): a rejected sort/filter write (403 for a viewer without canManageViews, 400 hidden-filter
  // mismatch, network) — the reload after it shows the view's stored rules again, so the edit would otherwise just
  // vanish. Shown with the toast the other grid write failures use; values-free copy (no rules, no server prose).
  onSortFilterWriteFailed: (_viewId, facet) => showError(wb(facet ? 'toast.viewSettingSaveFailed' : 'toast.sortFilterSaveFailed', isZh.value)),
  // A member with view management saves hidden columns / grouping to the view, so a refused or failed write is put
  // back and reported. A viewer without it keeps the edit as a temporary local one, silently, as before.
  canSaveViewState: () => caps.canManageViews.value,
  // An undo or redo that was not applied (someone else saved the cell since, the server refused it, the session
  // changed): undo and redo return nothing, so this toast is the only way the user learns of it.
  onHistoryReplayFailed: (message) => showError(message),
  onHistoryReplayStored: (recordId, fieldId, value, version) => copyTakesReplay(recordId, fieldId, value, version),
  // 人工补充行 B3 (ADR §3.4, N12): the six fillable cells of a manual row write through PATCH …/manual-fields — edit,
  // undo, redo and the conflict retry alike (see `resolveManualCellWrite` below; gated on the /context block).
  resolveManualCellWrite: (recordId, fieldId) => resolveManualCellWrite(recordId, fieldId),
  onRowsOwnerChanged() {
    rowsOwnerGeneration.value++
    formDirty.value = false
    formSubmitting.value = false
    formSuccessMessage.value = null
    formErrorMessage.value = null
    formFieldErrors.value = {}
    resetRecordCopies()
  },
  holdsHistory: () => attachmentWrites > 0 || gridTableRef.value?.attachmentEditPending?.() === true,
  canReplayFill: (fieldId): boolean | null => fillHistoryAccess.value?.some(field => field.id === fieldId) ?? null,
})

// W2 exact-anchor recovery entry wiring. Both capability signals already encode canManageSheetAccess; the picker
// owns the (sheetId, exact-anchor) composition and the dialogs execute token-only. Revert keeps post-anchor-created
// records; Reset may delete them and retains its typed confirmation. No wall-clock asOf crosses either wire.
const pitResetEnabled = computed(() => capabilitySource.value?.pitResetEnabled === true)
const sheetRevertEnabled = computed(() => capabilitySource.value?.sheetRevertEnabled === true)
// Whole-sheet delete authority for the SELECTED sheet — the same server-derived, FE-read-only shape as
// pitResetEnabled: read straight off the /context capabilities object (`=== true`), never a role fallback,
// so an old backend, a legacy role-string source or a stale object all fail CLOSED (trash button hidden).
const canDeleteSheet = computed(() => capabilitySource.value?.canDeleteSheet === true)
// 记录级送审 (多维表 × 审批 阶段二 §4.2/§5): server-derived `multitable:submit-approval`, read with the
// SAME shape as canDeleteSheet/pitResetEnabled above — straight off the /context capabilities object
// (`=== true`), never a role fallback, so an old backend, a legacy role-string source or a stale object
// all fail CLOSED (送审 entry hidden). `useMultitableCapabilities` exposes the same key for any other
// consumer (composable-tier contract, see that file); this view deliberately reads the source object so a
// capability the server has not sent is `undefined`, not a lookup on a partially-shaped capabilities bag.
const canSubmitApproval = computed(() => capabilitySource.value?.canSubmitApproval === true)
const listHistoryEventsWire = (
  baseId: string,
  params?: Parameters<typeof workbench.client.listHistoryEvents>[1],
) => workbench.client.listHistoryEvents(baseId, params)
const resetPreviewWire = (sid: string, anchor: ExactAnchorRequest) => workbench.client.resetPreview(sid, anchor)
const resetExecuteWire = (sid: string, previewIdentity: string) => workbench.client.resetExecute(sid, previewIdentity)
const revertPreviewWire = (sid: string, anchor: ExactAnchorRequest) => workbench.client.revertPreview(sid, anchor)
const revertExecuteWire = (sid: string, previewIdentity: string) => workbench.client.revertExecute(sid, previewIdentity)
const onRecoveryDone = async (): Promise<void> => { await grid.reloadCurrentPage() }

// D6 archive recovery is a server-led sheet surface. There is no local flag or capability inference:
// catalog, preview, sync execute, and durable job actions render only the server's current decision.
const showRecoveryArchive = ref(false)
const recoveryArchiveCaptureWire = (sheetId: string, requestId: string) =>
  workbench.client.captureRecoveryArchive(sheetId, requestId)
const recoveryArchiveReadCaptureWire = (sheetId: string, requestId: string) =>
  workbench.client.readRecoveryArchiveCapture(sheetId, requestId)
const recoveryArchiveCatalogWire = (sheetId: string, params?: { cursor?: string; limit?: number }) =>
  workbench.client.listRecoveryArchiveCatalog(sheetId, params)
const recoveryArchiveListJobsWire = (
  sheetId: string,
  params?: { cursor?: string; limit?: number },
): Promise<RecoveryArchiveJobPage> => workbench.client.listRecoveryArchiveJobs(sheetId, params)
const recoveryArchivePreviewWire = (
  sheetId: string,
  input: { generationId: string; mode: 'revert' | 'reset'; scope: RecoveryArchiveScope },
): Promise<RecoveryArchivePreview> => workbench.client.previewRecoveryArchive(sheetId, input)
const recoveryArchiveExecuteWire = (
  sheetId: string,
  input: { previewIdentity: string; scope: RecoveryArchiveScope },
): Promise<RecoveryArchiveExecuteResult> => workbench.client.executeRecoveryArchive(sheetId, input)
const recoveryArchiveAcceptJobWire = (
  sheetId: string,
  previewIdentity: string,
): Promise<RecoveryArchiveJobSnapshot> => workbench.client.acceptRecoveryArchiveJob(sheetId, previewIdentity)
const recoveryArchiveReadJobWire = (
  sheetId: string,
  jobId: string,
): Promise<RecoveryArchiveJobSnapshot> => workbench.client.readRecoveryArchiveJob(sheetId, jobId)
const recoveryArchiveResumeJobWire = (
  sheetId: string,
  jobId: string,
): Promise<RecoveryArchiveJobSnapshot> => workbench.client.resumeRecoveryArchiveJob(sheetId, jobId)
const recoveryArchiveCancelJobWire = (
  sheetId: string,
  jobId: string,
): Promise<RecoveryArchiveJobSnapshot> => workbench.client.cancelRecoveryArchiveJob(sheetId, jobId)
async function onRecoveryArchiveExecuted(): Promise<void> {
  await grid.reloadCurrentPage()
  showSuccess(isZh.value ? '归档恢复已完成。' : 'Archive recovery completed.')
}
async function onRecoveryArchiveChanged(): Promise<void> {
  await grid.reloadCurrentPage()
}

// Slice 3: per-view personal-toggle click + "reset to shared". Reset deletes the actor's own personal-config
// row then re-fetches via loadSheetMeta so the rendered config becomes whatever the server now resolves
// (shared, since the override row is gone) — G-FE-3. Never touches the shared view itself.
const canResetToShared = computed(() =>
  personalViewsEnabled.value && personalView.isPersonalMode(workbench.activeViewId.value),
)
// Refetch used after an ON→OFF reset: reload the effective (now shared) view config from /context, then
// reload the grid page so the rows reflect it. Only runs on the reset path (see handleToggleClick).
function refetchAfterReset(viewId: string) {
  return async () => {
    const sheetId = workbench.activeSheetId.value
    // The toolbar still holds the personal rules: nothing made from them is saved until the shared ones are read.
    if (workbench.activeViewId.value === viewId) grid.discardUnappliedSortFilterEdits()
    if (sheetId) await workbench.loadSheetMeta(sheetId, { viewId })
    if (workbench.activeViewId.value !== viewId) return
    await grid.reloadCurrentPage()
  }
}
// Toggle semantics owned by the composable (design-lock §1-B/§1-C): ON→OFF = delete personal row + refetch;
// OFF→ON = enter personal mode (row created lazily on first edit). The toolbar "Reset to shared" is the same
// reset path.
async function onTogglePersonalView(viewId: string) {
  await personalView.handleToggleClick(viewId, refetchAfterReset(viewId))
}
async function onResetToShared() {
  const viewId = workbench.activeViewId.value
  if (!viewId) return
  await personalView.resetToShared(viewId, refetchAfterReset(viewId))
}
// Initialize/re-sync the toggle from the server's persisted override set (/context personalOverrideViewIds) on
// every context (re)load, so a saved personal row shows the toggle ON after refresh — mode reflects server
// state, not local guesswork (P1). Flag-off clears it (G-FE-4, enforced inside syncFromServer).
watch(
  // `?.` so a partial embedding/test-stub of the workbench that omits this ref degrades to "no personal
  // overrides" instead of throwing at setup; the real useMultitableWorkbench always exposes it.
  () => workbench.personalOverrideViewIds?.value,
  (ids) => personalView.syncFromServer(ids ?? []),
  { immediate: true },
)
const commentsState = useMultitableComments()
const commentPresenceState = useMultitableCommentPresence()
const commentInboxState = useMultitableCommentInbox()
const mentionInboxState = useMultitableCommentInboxSummary()
const sheetPresenceState = useMultitableSheetPresence({
  sheetId: computed(() => workbench.activeSheetId.value || undefined),
})

const selectedRecordId = ref<string | null>(null)
// Record inspector v3 (2026-09-05, PR-A §1.1 explicit-open erratum): `selectedRecordId` stays the
// grid CURSOR (row highlight, collab presence, comment scope, `aria-selected`) — every one of its
// 69 pre-existing consumers is untouched by this line. `inspectorOpen` is the NEW, second axis: the
// panel is visible only while BOTH are true (`:visible="inspectorOpen && !!selectedRecordId"` on
// `<MetaRecordInspector>` below). Session-only (no storage, OD-W2-2 discipline) — a fresh mount
// always starts closed regardless of what a previous tab session left it at.
const inspectorOpen = ref(false)
// Captured by `openRecord` below (see its own comment), written by `selectRecord`'s open branch, and
// forwarded to the inspector's `openerEl` prop for focus-restore-on-close; `null` for a caller that
// has no natural opener element (a deep-link/comment-click-through open) — the inspector itself
// falls back to the element focused at the moment it becomes visible in that case (see
// MetaRecordInspector.vue's `captureOpenerAndFocusTitle`). Round 4 (2026-09-05, refuter P2): this
// ref describes the CURRENT open only — `onCloseDrawer` clears it, and a fresh open reached without
// an opener resets it to `null` inside `selectRecord` — so an opener from an earlier, already-closed
// open can never be handed to a later open that did not come from that element (expand-icon open →
// close → comment click-through open used to restore focus to the expand icon on Escape).
const inspectorOpenerEl = ref<HTMLElement | null>(null)

/** Record inspector v3 (2026-09-05, PR-A §1.1): the SINGLE explicit-open entry point — every
 *  trigger that should OPEN the panel (not just move the cursor) routes through this, per the
 *  design's own enumeration: (i) the grid row-number expand icon, (ii) Shift+Space on a focused
 *  grid row, (iv) `resolveDeepLink` (see that function's own comment), (v) every
 *  `selectRecord(..., { openComments: true })` caller. `opener` names the element that triggered
 *  this open (when the caller has one to hand — the grid handlers below read
 *  `document.activeElement` themselves, which at the moment their synchronous handler runs IS the
 *  element the user just interacted with); omitted for a deep-link/programmatic open.
 *  `inspectorOpen` itself is set INSIDE `selectRecord` (via `{ open: true }`), AFTER that
 *  function's own discard-guard passes — not here, eagerly — so a DECLINED discard-changes prompt
 *  (navigating away from an unsaved edit on a different record) cancels the open too, instead of
 *  opening the panel on the record that was never actually navigated away from. Round 4
 *  (2026-09-05, refuter P2): the resolved opener is now THREADED through `selectRecord`'s opts (not
 *  written eagerly here) so the single open branch there is the ONE writer of `inspectorOpenerEl`
 *  and can tell "this open has an opener" (this caller) from "this open has none" (deep-link /
 *  comment click-through) — the latter must not inherit a stale opener from an earlier open. A
 *  consequence: a DECLINED discard prompt now leaves the opener untouched too (the panel it kept
 *  open was opened by something else, and that is what Escape should restore focus to). Round 5
 *  (2026-09-05, refuter P3): the resolved candidate — explicit or `document.activeElement` — goes
 *  through `resolveOpenerEl` below, so `document.body` (what `activeElement` IS at the instant the
 *  expand handler runs in Safari and Firefox/macOS, where a mouse click does not focus a `<button>`,
 *  and after any programmatic `.click()`), a disconnected element and `null` all reach `selectRecord`
 *  as `opener: null` — the "this open has no opener" value the inspector already handles — never as
 *  an element whose close-time `.focus()` would be a no-op that also pre-empts the inspector's
 *  `.meta-grid` last resort. */
function openRecord(recordId: string, opener?: HTMLElement | null) {
  const candidate = opener ?? (typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null)
  void selectRecord(recordId, { open: true, opener: resolveOpenerEl(candidate) })
}

/** Round 5 (2026-09-05, refuter P3): the ONE filter `openRecord` applies to whatever opener it
 *  resolved. `document.body` is what `document.activeElement` reports when NOTHING is focused — it is
 *  not an element the user interacted with, and restoring focus to it on close is a no-op that (in
 *  the inspector) also pre-empted the `.meta-grid` fallback. A disconnected element can never be
 *  refocused either. Both collapse to `null` here so the inspector's own fallbacks (pre-open
 *  activeElement, then `.meta-grid`) run. The inspector applies the same predicate to its `openerEl`
 *  prop on its side too (`isRestorableOpener` in MetaRecordInspector.vue) — each side guards
 *  independently, so neither relies on the other having done it. */
function resolveOpenerEl(candidate: HTMLElement | null | undefined): HTMLElement | null {
  if (!candidate || !candidate.isConnected) return null
  if (typeof document !== 'undefined' && candidate === document.body) return null
  return candidate
}

function onExpandRecord(recordId: string) {
  openRecord(recordId)
}

// --- A3: AI field shortcut — ONE instance drives all three trigger surfaces
// (drawer preview/run, cell-editor run, field-manager config-time preview) so
// the in-flight pending guard is unified (LOCKED §2.2).
const aiShortcut = useAiShortcut({
  client: workbench.client,
  sheetId: () => workbench.activeSheetId.value,
  getLocalRecordVersion: (recordId) => grid.rows.value.find((row) => row.id === recordId)?.version,
  applyPatchResult: grid.applyPatchResult,
})
// Review F3: the unified busy signal (in-flight OR rate-limit countdown)
// reaches ALL trigger surfaces — drawer (via aiShortcut.state), cell-editor
// run button (aiRunBusy) and field-manager config preview (aiPreviewBusy) —
// so no surface offers a click the composable guard would silently refuse.
const aiShortcutBusy = aiShortcut.busy
// A11 (customer feedback 2026-09-24 #7c): the AI surfaces (drawer preview/run, cell-editor run,
// field-manager AI section + bulk fill + usage card, formula AI-suggest) render only when the server
// reports AI available. Starts 'unknown' (hidden) and stays hidden on any failure
// (resolveAiAvailability is fail-closed, one retry for network/5xx); set once per mount in onMounted
// below. UI-only — every AI request is still gated server-side. The field manager says 「未开通」
// only when the server EXPLICITLY answered available:false; an error gets neutral wording.
const aiAvailabilityState = ref<AiAvailabilityState>('unknown')
const aiAvailable = computed(() => aiAvailabilityState.value === 'available')
const aiUnavailableConfirmed = computed(() => aiAvailabilityState.value === 'unavailable')

function onAiPreviewField(field: MetaField) {
  const recordId = selectedRecordId.value
  if (recordId) void aiShortcut.preview(recordId, field.id)
}

function onAiRunField(field: MetaField) {
  const recordId = selectedRecordId.value
  if (recordId) void aiShortcut.run(recordId, field.id)
}

function onGridAiRun(recordId: string, field: MetaField) {
  void aiShortcut.run(recordId, field.id)
}

// --- B-3: AI bulk-fill (whole-column) review-before-write ---
// Separate state machine from useAiShortcut (its in-flight guard is keyed per
// recordId; bulk is per-run). The Workbench owns the dialog so it can supply the
// active view + grid selection scope and the record/field display resolvers.
const aiBulkFill = useAiBulkFill({
  client: workbench.client,
  sheetId: () => workbench.activeSheetId.value,
})
const aiBulkFillVisible = ref(false)
const aiBulkFillFieldId = ref<string>('')

// MetaFieldManager emits bulk-fill for a field that has a PERSISTED aiShortcut.
function onFieldManagerBulkFill(payload: { fieldId: string }) {
  aiBulkFill.reset()
  aiBulkFillFieldId.value = payload.fieldId
  aiBulkFillVisible.value = true
}
function onBulkFillClose() {
  aiBulkFillVisible.value = false
  aiBulkFillFieldId.value = ''
}

function onBulkFillCommitted() {
  // A bulk-fill commit wrote records server-side; reload the current page so the AI values
  // appear in the grid immediately (the dialog stays open showing the summary). Without this
  // the grid renders the pre-fill cells until a manual reload.
  void grid.reloadCurrentPage()
}

// Display resolvers for the diff table (the dialog is presentation-only).
function bulkFillFieldName(fieldId: string): string {
  return grid.fields.value.find((field) => field.id === fieldId)?.name ?? fieldId
}
function bulkFillRecordName(recordId: string): string {
  const row = grid.rows.value.find((r) => r.id === recordId)
  if (!row) return recordId
  // Record inspector v3 (2026-09-05): resolvePrimaryField (utils/recordDisplay.ts) replaces this
  // function's own field-picking — previously the first `string`/`longText` field, now the same
  // primary-field convention the inspector title uses (fields[0]). Falls back to the id when that
  // field's value isn't a non-empty string (unchanged discipline).
  const primary = resolvePrimaryField(grid.visibleFields.value)
  const label = primary ? row.data[primary.id] : undefined
  return typeof label === 'string' && label.trim().length > 0 ? label : recordId
}

// B1-b: run a button field's configured action against one record. Per-cell
// in-flight keys disable just that button + guard double-fire. A FAILED action
// returns HTTP 200 (resolves), so branch on result.status; reserve catch for
// contract/permission/server errors (403/etc.).
const buttonRunPending = ref<string[]>([])
async function onRunButton({ recordId, field }: { recordId: string; field: MetaField }) {
  const sheetId = workbench.activeSheetId.value
  if (!sheetId) return
  const key = `${recordId}:${field.id}`
  if (buttonRunPending.value.includes(key)) return

  // B1-S1 D0-A: CONFIRM dialog (UX affordance — the SERVER is the gate). If the
  // button declares confirm.enabled, prompt BEFORE the side-effecting call;
  // cancelling writes NOTHING. On confirm we send confirmed:true so the server's
  // §4 confirm gate passes (a direct POST without it is rejected server-side). A
  // requestId scopes server-side at-most-once dedup for side effects.
  const buttonProperty = resolveButtonFieldProperty(field.property)
  let confirmed = false
  if (buttonProperty.confirm.enabled) {
    const prompt = buttonProperty.confirm.message || wb('confirm.buttonRun', isZh.value)
    if (!window.confirm(prompt)) return
    confirmed = true
  }
  const requestId = randomUuid()

  buttonRunPending.value = [...buttonRunPending.value, key]
  try {
    const result = await workbench.client.runButton(sheetId, recordId, field.id, { requestId, confirmed })
    if (result.status === 'failed') {
      showError(result.message || wb('toast.buttonRunFailed', isZh.value))
    } else {
      showSuccess(wb('toast.buttonRunSuccess', isZh.value))
    }
  } catch (e: any) {
    showError(e?.message ?? wb('toast.buttonRunFailed', isZh.value))
  } finally {
    buttonRunPending.value = buttonRunPending.value.filter((k) => k !== key)
  }
}

// MetaFieldManager is emit/fn-prop based (dryRunFn precedent): config-time
// preview routes through the SAME composable guard; usage summary is the raw
// client call (403 probe caching lives in fetchAiUsageSummaryWithProbeCache).
const aiPreviewFn = (params: { recordId: string; config: AiShortcutConfigInput }) =>
  aiShortcut.previewWithConfig(params.recordId, params.config)
const aiUsageSummaryFn = () => workbench.client.aiUsageSummary()
// A3: cross-sheet linked-record fetcher for the clickable link-chip popover.
// NO sheetId/viewId — the foreign record may live in another sheet and resolves
// by its global id under the backend field mask (the current sheetId would
// mis-scope and 404). Threaded into MetaGridTable → MetaCellRenderer.
const fetchLinkedRecordFn = (recordId: string) => workbench.client.getRecord(recordId)
// M4 / Lane B2: NL→formula suggest routes through the SAME composable guard
// (sheet-scoped; the unified pending/countdown covers this entry point too).
const formulaSuggestFn = (params: { instruction: string }) =>
  aiShortcut.suggestFormula(workbench.activeSheetId.value, params.instruction)

const showComments = ref(false)
const commentsVisible = ref(false)
let pendingCommentRead: { id: string } | { mentions: true } | null = null

function onCommentsVisible(visible: boolean) {
  commentsVisible.value = visible
  if (!visible) {
    showComments.value = false
    pendingCommentRead = null
  }
}
const selectedCommentFieldId = ref<string | null>(null)
const selectedReplyCommentId = ref<string | null>(null)
const selectedEditingCommentId = ref<string | null>(null)
const showMentionPopover = ref(false)
const linkPickerVisible = ref(false)
const linkPickerField = ref<MetaField | null>(null)
const linkPickerRecordId = ref<string | null>(null)
const linkPickerCurrentValue = ref<unknown>(null)
// Native person (人员) picker state — member-scoped userId[] selection (distinct from link picker).
const personPickerVisible = ref(false)
const personPickerField = ref<MetaField | null>(null)
const personPickerRecordId = ref<string | null>(null)
const personPickerCurrentValue = ref<unknown>(null)
// #5781 follow-up: the display names we ALREADY hold for the cell being edited, handed to the picker
// so its "Selected" chips (and the summaries it echoes back on confirm) are real names. Since #5781
// the picker's own term-less open fetch returns nothing, so it can no longer learn them itself, and
// an un-searched assignee would round-trip into the grid as a raw userId. Snapshot (not a computed)
// so a background refetch mid-dialog cannot swap the set under the open picker.
const personPickerCurrentSummaries = ref<PersonSummary[]>([])
const pickerSessions = useFormPickerSession((kind) => {
  const visible = kind === 'link' ? linkPickerVisible : personPickerVisible
  visible.value = false
})
const showFieldManager = ref(false)
const showPermissionManager = ref(false)
const showAutomationManager = ref(false)
const showWorkflowLinks = ref(false)
const workflowLinkRevision = ref(0)
function onWorkflowLinksSaved(count: number) {
  showWorkflowLinks.value = false
  workflowLinkRevision.value++
  showSuccess(count
    ? isZh.value
      ? `已关联 ${count} 个流程，${canSubmitApproval.value ? '请点击工具栏的「发起流程」发起。' : '有送审权限的人员可在工具栏发起。'}`
      : `${count} workflow(s) linked. ${canSubmitApproval.value ? 'Use Start workflow in the toolbar.' : 'People with submit permission can start them from the toolbar.'}`
    : isZh.value ? '已取消本表的全部关联流程。' : 'All workflow links were removed from this sheet.')
}
// UI-P2-2b (design docs/development/multitable-ui-p2-2b-vertical-tree-design-20260713.md §3.1,
// owner decision A pending -> recommended default applied): session-local only, default expanded,
// NOT persisted (no localStorage/server write) — component remount resets to expanded.
const railCollapsed = ref(false)

// UI-P2-2c (design docs/development/multitable-ui-p2-2c-responsive-design-20260714.md): narrow-width
// responsive rail. `isRailNarrow` is viewport-derived (window.innerWidth), NOT user-controlled — it
// only ever WRITES `railCollapsed` on the transition INTO narrow (auto-collapse to the existing
// icon-strip), and never touches it while already wide or already narrow, so desktop-width behavior
// (>= RAIL_NARROW_BREAKPOINT) is a byte-for-byte no-op versus pre-2c code (see syncRailViewportState).
// `isRailDrawerOpen` composes that with the pre-existing `railCollapsed` toggle: narrow + user-expanded
// = the rail becomes an absolute-positioned overlay ("drawer") instead of an in-flow column (CSS only,
// see .mt-workbench__rail--drawer) — the SAME `rail-collapse-toggle` button that already exists closes
// it, no new emit/prop/testid. Breakpoint is a single JS constant (tokens.css has no --ms-bp-* family,
// per the 2b design's "no width token vocabulary" carve-out at §6) — deliberately NOT mirrored into a
// CSS @media query, so there is exactly one source of truth for the threshold.
const RAIL_NARROW_BREAKPOINT = 768
const isRailNarrow = ref(false)
const railToggleRef = ref<HTMLButtonElement | null>(null)
const isRailDrawerOpen = computed(() => isRailNarrow.value && !railCollapsed.value)

// W2 S7 (design docs/development/multitable-w2-unified-record-inspector-design-lock-20260714.md §3.4,
// §6bis OD-W2-6=(b)): the right record inspector's overlay-vs-push mode reuses the SAME `isRailNarrow`
// signal as the left rail — there is deliberately no second breakpoint constant (the lock's own words:
// "同一 RAIL_NARROW_BREAKPOINT 常量、零阈值分叉"). `isInspectorOverlay` is a plain alias (the literal
// SAME ref), named separately only so the `<MetaRecordInspector>` class binding below reads clearly; it
// carries no independent state and is therefore false-by-construction at desktop width for the exact
// same reason `isRailNarrow` already is (see that ref's own transitions in `syncRailViewportState`'s
// wide-branch early return) — no separate desktop-invariance proof is needed for the alias itself.
const isInspectorOverlay = isRailNarrow

function syncRailViewportState(): void {
  if (typeof window === 'undefined') return
  const narrow = window.innerWidth <= RAIL_NARROW_BREAKPOINT
  const wasNarrow = isRailNarrow.value
  isRailNarrow.value = narrow
  if (!narrow) return // wide viewport: never mutate railCollapsed here — desktop path is untouched by 2c
  if (!wasNarrow) railCollapsed.value = true // just crossed into narrow: auto-collapse to the icon-strip
}

// OD-W2-6=(b) mutual exclusion (lock §3.4/§6bis): at narrow viewport, the left rail's drawer overlay
// and the right inspector's overlay cannot both be open — opening one auto-closes the other. Both
// watches below gate purely on `isRailDrawerOpen`, which is already false-by-construction at desktop
// width (it requires `isRailNarrow`, which the wide branch of `syncRailViewportState` above never
// sets), so NEITHER watch ever writes state at desktop — reusing that existing P2-2c invariant rather
// than re-proving it, so desktop behavior (both rail and inspector may be open together, push layout,
// OD-W2-3=a) stays a byte-for-byte no-op versus pre-S7 code.
// Record inspector v3 (2026-09-05, PR-A §1.1): both watches below keyed on `selectedRecordId`
// alone pre-PR-A, back when that ref WAS the inspector's own visibility (`visible="!!selectedRecordId"`).
// Now that a selected record can exist with the panel CLOSED, "the inspector opened" means
// `inspectorOpen && selectedRecordId` together — watching `selectedRecordId` alone would collapse
// the rail on a plain cursor move that never opened anything.
watch([selectedRecordId, inspectorOpen], ([rid, open]) => {
  // Opening the inspector (not just moving the cursor) while the rail drawer is open: close the drawer.
  if (rid && open && isRailDrawerOpen.value) railCollapsed.value = true
})
watch(isRailDrawerOpen, (open) => {
  // Opening the rail drawer while the inspector is open: close the inspector — `inspectorOpen=false`
  // (unified close semantics with `onCloseDrawer`/Esc/×), NOT clearing `selectedRecordId` (the
  // cursor survives a close exactly like every other close path now does).
  if (open && inspectorOpen.value) inspectorOpen.value = false
})

const showDashboardView = ref(false)
const viewLoadError = computed(() => grid.loadError?.value ?? null)
const showTemplateLibrary = ref(false)
const TemplateCenterRouteName = AppRouteNames.MULTITABLE_TEMPLATES
// F7「把当前数据表存为模板」对话框状态。字段清单直接用 workbench.fields(已经在手上,零新请求),
// 默认全勾。注意 fieldIds 只是**收窄**参数:它是经视图/权限过滤后的字段集,不是权威 ——
// 服务端拿到它只做交集,读不到的字段不会因为出现在这个清单里就进模板。
const showSaveSheetAsTemplate = ref(false)
const saveTemplateName = ref('')
const saveTemplateShare = ref(false)
const saveTemplateIncludeBatch = ref(false)
const saveTemplateBatchState = ref<'idle' | 'loading' | 'ready' | 'error'>('idle')
const saveTemplateBatchError = ref('')
const saveTemplateBatchProbe = ref<{ templateId: string; fieldIds: string[] } | null>(null)
let saveTemplateBatchGeneration = 0
const saveTemplateFieldIds = ref<string[]>([])
const saveTemplateSubmitting = ref(false)
const saveTemplateError = ref<string | null>(null)
const saveTemplateResult = ref<CreateTemplateFromBaseResult | null>(null)
const saveTemplateResultHasBatch = computed(() =>
  saveTemplateResult.value?.template.sheets.some((sheet) => sheet.batchWorkflow != null) === true,
)

// Imported batch setup opens the existing automation panel only after THIS sheet's
// capabilities arrive. A role fallback must not grant or deny the request.
const pendingBatchSetupSheetId = ref<string | null>(null)
const batchSetupSawSheet = ref(false)
const batchSetupNotice = ref('')
const handledBatchSetupSheets = new Set<string>()
const importedRoute = typeof routeLocationKey === 'symbol'
  ? inject(routeLocationKey, null as never) ?? null
  : null

function resetSaveTemplateBatchProbe(): void {
  saveTemplateBatchGeneration += 1
  saveTemplateIncludeBatch.value = false
  saveTemplateBatchState.value = 'idle'
  saveTemplateBatchError.value = ''
  saveTemplateBatchProbe.value = null
}

function probeSaveTemplateBatch(sheetId: string | null): void {
  const own = ++saveTemplateBatchGeneration
  saveTemplateBatchProbe.value = null
  saveTemplateBatchError.value = ''
  if (!saveTemplateIncludeBatch.value) {
    saveTemplateBatchState.value = 'idle'
    return
  }
  if (!sheetId) {
    saveTemplateBatchState.value = 'error'
    saveTemplateBatchError.value = wb('saveTpl.errorBatchUnread', isZh.value)
    return
  }
  const isCurrent = captureBaseSession()
  saveTemplateBatchState.value = 'loading'
  void workbench.client.getBatchResultConfig(sheetId).then((config) => {
    if (own !== saveTemplateBatchGeneration || !isCurrent() || workbench.activeSheetId.value !== sheetId || !saveTemplateIncludeBatch.value) return
    const templateId = typeof config.workflow?.templateId === 'string' ? config.workflow.templateId.trim() : ''
    if (!templateId) {
      saveTemplateBatchState.value = 'error'
      saveTemplateBatchError.value = wb('saveTpl.errorBatchWorkflow', isZh.value)
      return
    }
    saveTemplateBatchProbe.value = { templateId, fieldIds: batchBindingFieldIds(config) }
    saveTemplateBatchState.value = 'ready'
  }).catch(() => {
    if (own !== saveTemplateBatchGeneration || !isCurrent() || workbench.activeSheetId.value !== sheetId || !saveTemplateIncludeBatch.value) return
    saveTemplateBatchState.value = 'error'
    saveTemplateBatchError.value = wb('saveTpl.errorBatchUnread', isZh.value)
  })
}

function applyImportedBatchSetup(): void {
  const requested = pendingBatchSetupSheetId.value
  if (!requested || handledBatchSetupSheets.has(requested)) {
    pendingBatchSetupSheetId.value = null
    return
  }
  const active = workbench.activeSheetId.value || null
  if (active === requested) batchSetupSawSheet.value = true
  const decision = decideImportedBatchSetup({
    requestedSheetId: requested,
    activeSheetId: active,
    capabilitiesSheetId: workbench.capabilitiesSheetId?.value ?? null,
    canManageAutomation: caps.canManageAutomation.value === true,
    arrived: batchSetupSawSheet.value,
  })
  if (decision === 'wait') return
  pendingBatchSetupSheetId.value = null
  batchSetupSawSheet.value = false
  handledBatchSetupSheets.add(requested)
  if (decision === 'open') {
    batchSetupNotice.value = ''
    showAutomationManager.value = true
    return
  }
  if (decision === 'denied') {
    showAutomationManager.value = false
    batchSetupNotice.value = wb('batchSetup.denied', isZh.value)
  }
}

function requestImportedBatchSetup(sheetId: string | null | undefined): void {
  if (!sheetId || handledBatchSetupSheets.has(sheetId)) return
  if (pendingBatchSetupSheetId.value !== sheetId) {
    pendingBatchSetupSheetId.value = sheetId
    batchSetupSawSheet.value = false
    batchSetupNotice.value = ''
  }
  applyImportedBatchSetup()
}

watch(() => workbench.activeSheetId.value, (sheetId, previous) => {
  if (!(sheetId && sheetId === pendingBatchSetupSheetId.value)) batchSetupNotice.value = ''
  if (saveTemplateIncludeBatch.value && sheetId !== previous) probeSaveTemplateBatch(sheetId)
})
watch(
  () => [
    pendingBatchSetupSheetId.value,
    workbench.activeSheetId.value,
    workbench.capabilitiesSheetId?.value ?? null,
    caps.canManageAutomation.value,
  ] as const,
  () => { applyImportedBatchSetup() },
)
watch(saveTemplateIncludeBatch, () => {
  probeSaveTemplateBatch(workbench.activeSheetId.value)
})
watch(demandDateSessionEpoch, () => {
  pendingBatchSetupSheetId.value = null
  batchSetupSawSheet.value = false
  batchSetupNotice.value = ''
  showAutomationManager.value = false
  handledBatchSetupSheets.clear()
  resetSaveTemplateBatchProbe()
})
watch(
  () => importedRoute
    ? [importedRoute.query.batchSetup, importedRoute.params.sheetId, props.sheetId] as const
    : null,
  () => {
    if (!importedRoute || !readBatchSetupFlag(importedRoute.query.batchSetup)) return
    const param = importedRoute.params.sheetId
    const fromRoute = Array.isArray(param) ? param[0] : param
    requestImportedBatchSetup(typeof fromRoute === 'string' && fromRoute ? fromRoute : props.sheetId ?? null)
  },
  { immediate: true },
)

// F5: the "More templates ->" entry navigates programmatically (so the panel can wait for the push
// RESULT), but it must keep the native link affordances a <router-link> used to give it -- Ctrl/Cmd
// or middle click opening a new tab, "copy link address", the status-bar preview. Hence a REAL href
// resolved through the router (never a hardcoded path: createWebHistory(import.meta.env.BASE_URL)
// means the app can be served from a sub-path). Guarded because several specs mock useRouter() with
// a push-only object; a missing href only costs the new-tab affordance, the click path still works.
const templateCenterHref = computed<string | undefined>(() => {
  if (typeof router.resolve !== 'function') return undefined
  try {
    return router.resolve({ name: TemplateCenterRouteName }).href
  } catch {
    return undefined
  }
})
const showFormShareManager = ref(false)
const showApiTokenManager = ref(false)
// 客户反馈 2026-10-21 (c): the automation rule editor opens this dialog directly on its DingTalk Groups tab.
const apiTokenManagerInitialTab = ref<'dingtalk-groups' | null>(null)
function openApiTokenManager(tab: 'dingtalk-groups' | null) {
  apiTokenManagerInitialTab.value = tab
  showApiTokenManager.value = true
}
const showTrash = ref(false)
const showHistory = ref(false)
// W3-5: set by a commit toast's "view in history" action — deep-links the History Center straight to the
// batch that toast is about. Cleared on close so re-opening the modal manually (toolbar button) shows the
// normal unfiltered list, not a stale deep-link from a previous toast.
const historyDeepLinkBatchId = ref<string | null>(null)
function openHistoryForBatch(batchId: string) {
  historyDeepLinkBatchId.value = batchId
  showHistory.value = true
}
// PR-C: click-through from a History Center change row to the record drawer — same shape as the
// Notification Center's click-to-locate (onNotificationNavigate): switch to the change's sheet first
// (resolveDeepLink resolves against the active sheet; a declined unsaved-changes discard aborts, so we
// never look the record up in the wrong sheet), then locate via resolveDeepLink (loaded row → drawer;
// off-page → getRecord fetch; gone/denied → the existing not-found toast).
async function onHistoryOpenRecord(payload: { sheetId: string; recordId: string }) {
  if (payload.sheetId && payload.sheetId !== workbench.activeSheetId.value) {
    if (!onSelectSheet(payload.sheetId)) return
  } else {
    // S4 (2026-09-25 review): the same-sheet branch skips onSelectSheet (and its own exitDashboard
    // call) entirely — same gap as onNotificationNavigate's same-sheet case. No confirm gates this
    // branch (nothing is switching), so exiting unconditionally here is safe.
    exitDashboard()
  }
  closeHistory()
  await resolveDeepLink(payload.recordId)
}

function closeHistory() {
  showHistory.value = false
  historyDeepLinkBatchId.value = null
}

// T9-R4: config/schema-change history view. The server gates per entity type — the FE renders what it returns
// (faithful client; no client-side security filtering). The entity-type filter only narrows within the gated set.
const configHistory = ref<{ visible: boolean; items: MetaConfigRevision[]; loading: boolean; entityType: string }>({ visible: false, items: [], loading: false, entityType: '' })
let configHistoryGeneration = 0
const configHistoryLabelOf = (entityId: string): string => {
  const f = scopedAllFields.value.find((x) => x.id === entityId)
  if (f) return f.name
  const v = (workbench.views.value as Array<{ id: string; name?: string }>).find((x) => x.id === entityId)
  return v?.name ?? entityId
}
async function loadConfigHistory(entityType: string) {
  const baseId = workbench.activeBaseId.value
  const sheetId = workbench.activeSheetId.value
  if (!sheetId || !configHistory.value.visible) return
  const generation = ++configHistoryGeneration
  const isCurrent = () => generation === configHistoryGeneration && configHistory.value.visible
    && baseId === workbench.activeBaseId.value && sheetId === workbench.activeSheetId.value
  configHistory.value = { ...configHistory.value, loading: true, entityType }
  try {
    const items = await workbench.client.getConfigHistory(sheetId, entityType ? { entityType } : {})
    if (!isCurrent()) return
    configHistory.value = { ...configHistory.value, loading: false, items }
  } catch (error) {
    if (!isCurrent()) return
    configHistory.value = { ...configHistory.value, loading: false, items: [] }
    showError((error as Error)?.message ?? recordLabel('record.errorHistoryLoad', isZh.value))
  }
}
// T9-W: the modal owns the revert UI; the workbench owns the client. The server gates — these just forward.
function configRestorePreview(revisionId: string) {
  return workbench.client.getConfigRestorePreview(workbench.activeSheetId.value, revisionId)
}
async function configRestoreExecute(revisionId: string, previewToken: string, confirm?: ConfigRestoreExecuteConfirm) {
  // #6075 round 3 (S3): a revert may restore the current view's sort/filter, so the toolbar's staged, unapplied edits
  // are discarded BEFORE the revert is sent — a realtime reload or a pending search reload running while it is in
  // flight must not PATCH them over what it restores — and put back if it fails. (onConfigReverted discards again
  // before its reload, for whatever was staged after this point.)
  const restoreToolbarEdits = grid.discardUnappliedSortFilterEdits()
  try {
    return await workbench.client.executeConfigRestore(workbench.activeSheetId.value, revisionId, previewToken, confirm)
  } catch (error) {
    restoreToolbarEdits()
    throw error
  }
}
async function onConfigReverted() {
  // A revert changes field name/order or view filter/config — reload sheet meta + grid so the field
  // names / view filter / grid reflect the reverted state, not just the history list (otherwise the
  // user sees "撤销成功" over stale config until manual refresh). See refreshAfterConfigRevert.
  await refreshAfterConfigRevert({
    sheetId: workbench.activeSheetId.value,
    discardUnappliedEdits: () => grid.discardUnappliedSortFilterEdits(),
    loadSheetMeta: (id) => workbench.loadSheetMeta(id),
    loadViewData: (off) => grid.loadViewData(off),
    offset: grid.page.value.offset,
  })
  void loadConfigHistory(configHistory.value.entityType) // a revert added a source=restore row + changed the entity
}
function openConfigHistory() {
  if (!workbench.activeSheetId.value) return
  configHistory.value = { visible: true, items: [], loading: true, entityType: '' }
  void loadConfigHistory('')
}
function onConfigHistoryFilter(entityType: string) { void loadConfigHistory(entityType) }
function closeConfigHistory() {
  configHistoryGeneration += 1
  configHistory.value = { visible: false, items: [], loading: false, entityType: '' }
}
watch(
  [() => workbench.activeBaseId.value, () => workbench.activeSheetId.value],
  closeConfigHistory,
  { flush: 'sync' },
)

function onHistoryRecordRestored(payload: { sheetId: string; recordId: string }): void {
  if (payload.sheetId === workbench.activeSheetId.value) void grid.reloadCurrentPage()
}
async function onSheetTrashRestored(payload: { baseId: string; sheetId: string }): Promise<void> {
  if (payload.baseId !== workbench.activeBaseId.value) return
  // Keep a live current sheet selected; recover an empty base through its existing context loader.
  const sheetId = workbench.activeSheetId.value
  const ok = sheetId
    ? await workbench.loadSheetMeta(sheetId)
    : await workbench.loadBaseContext(payload.baseId, { sheetId: payload.sheetId })
  if (!ok && payload.baseId === workbench.activeBaseId.value && sheetId === workbench.activeSheetId.value) {
    showError(wb('toast.sheetRefreshFailed', isZh.value))
  }
}
const fieldPermissionEntries = ref<MetaFieldPermissionEntry[]>([])
const viewPermissionEntries = ref<MetaViewPermissionEntry[]>([])
const showViewManager = ref(false)
const bases = ref<MetaBase[]>([])
const favoriteBaseIds = ref<string[]>(readFavoriteBaseIds())
const basePickerBases = computed(() => decorateAndSortBases(bases.value, favoriteBaseIds.value, recentBaseOpens.value))
const activeBaseId = computed(() => workbench.activeBaseId.value)
const toastRef = ref<InstanceType<typeof MetaToast> | null>(null)
// PR-B2 round 2 (§1.3 "Field-anchored server errors"): imperative query handle on the record inspector —
// `onDrawerPatch` asks its exposed `canAnchorFieldError(recordId, fieldId)` BEFORE writing an inline
// entry and keeps today's toast when the alert could not render (other tab active, field row not
// rendered, inspector closed or showing another record). Same idiom as `toastRef.showError` above.
const recordInspectorRef = ref<InstanceType<typeof MetaRecordInspector> | null>(null)
const commentDraft = ref('')
const currentUserId = ref<string | null>(null)
// #5795: NOT a roster any more. The mention-candidate endpoint is search-required and capped, so this
// only remembers people the mention editors' searches returned on the active sheet (newest first,
// capped) — a secondary label source for buildEditingMentionSuggestions (the list response's own
// `mentionLabels` is the primary one, #5808), without a term-less fetch. Cleared on sheet switch.
const commentMentionSuggestions = ref<MetaCommentMentionSuggestion[]>([])
const searchText = ref('')
const templates = ref<MetaTemplate[]>([])
const templateLibraryLoading = ref(false)
const templateLibraryError = ref<string | null>(null)
// A10 phase 1(客户反馈 2026-09-24 #8):openTemplateLibrary 原来只在 templates 为空时才拉取,
// 面板一旦加载过一次,后面新建的自定义模板就永远进不来,直到整页刷新。存模板成功后打一个
// "需要刷新"的标记,面板不管当前是不是空列表都会在下次打开时重新拉;若面板此刻正开着,直接重拉。
//
// S3/N4(2026-09-26 对抗评审):用两个单调递增的标记而不是一个布尔值——一个更早发起、比较晚才
// 落地的成功响应,不能把**它开始之后**才打上的"需要刷新"标记误清掉(那样会看着像刷新过了,
// 其实还是漏了刚存的那条)。loadTemplateLibrary 在**发起时**记下当时的 dirty 值,只有响应落地
// 时这个值仍然是"最新的"才把 loaded 赶上去;如果中途又有新的存模板事件把 dirty 继续推高,
// loaded 就追不上,下一次开面板/存模板还会再重试。两者都不进模板、不进任何 computed,只在这段
// 脚本逻辑内部读写,不用 ref。
let templateLibraryDirtyMark = 0
let templateLibraryLoadedMark = 0
function markTemplateLibraryStale(): void {
  templateLibraryDirtyMark += 1
}
const calendarHolidays = ref<CalendarEffectiveChip[]>([])
const calendarHolidayFetchState = ref<CalendarHolidayFetchState>('idle')
// Composite cache key `${from}|${to}|${userId}` — when userId arrives later
// (auth resolving after MetaCalendarView's first visible-range emit) the new
// key forces a refetch instead of skipping on stale (range-only) match.
let calendarEffectiveCacheKey: string | null = null
let calendarHolidayLoadVersion = 0
// Last range emitted by MetaCalendarView — replayed once currentUserId
// resolves so the user does not see an empty calendar for the gap window.
const lastCalendarVisibleRange = ref<CalendarVisibleRange | null>(null)
const calendarHolidayNotice = computed(() => calendarHolidaySyncNotice({
  state: calendarHolidayFetchState.value,
  range: lastCalendarVisibleRange.value,
  isZh: isZh.value,
}))
const installingTemplateId = ref<string | null>(null)
const showShortcuts = ref(false)
const showImportModal = ref(false)
const importSubmitting = ref(false)
const importAbortController = ref<AbortController | null>(null)
const formDirty = ref(false)
const fieldManagerDirty = ref(false)
const viewManagerDirty = ref(false)
const importDirty = ref(false)
type WorkbenchContext = { baseId: string; sheetId: string; viewId: string }
type PendingExternalContext = {
  context: WorkbenchContext
  requestId?: string | number
  openRouteRecord?: (applied: WorkbenchContext) => void
}
const pendingExternalContext = ref<PendingExternalContext | null>(null)
let contextMoveGeneration = 0
let activeMove: Promise<boolean> | null = null
let replayingExternalContext: {
  request: PendingExternalContext
  result: Promise<boolean>
  generation: number
} | null = null
const pendingExternalContextReason = ref<Extract<ExternalContextSyncReason, 'busy' | 'unsaved-drafts'> | null>(null)
const pendingExternalContextNoticeKey = ref('')
type ExternalContextSyncStatus = 'applied' | 'deferred' | 'blocked' | 'failed' | 'superseded'
type ExternalContextSyncReason = 'busy' | 'unsaved-drafts' | 'user-cancelled' | 'sync-failed' | 'superseded'
type ExternalContextSyncResult = {
  status: ExternalContextSyncStatus
  context: { baseId: string; sheetId: string; viewId: string }
  reason?: ExternalContextSyncReason
  requestId?: string | number
}
type ImportFailure = ImportBuildFailure & { rowIndex: number; retryable?: boolean; skipped?: boolean }
type ImportResult = {
  attempted: number
  succeeded: number
  failed: number
  skipped: number
  firstError: string | null
  failures: ImportFailure[]
}
const importResult = ref<ImportResult | null>(null)
// Import → "create the missing columns as new text fields": the modal only ASKS (payload.createFields);
// the write happens here, behind the same manage-fields capability that gates the field manager, and
// behind the server's own 403 on POST /api/multitable/fields.
const importCreateFieldsError = ref<string | null>(null)
const importCreatedFieldColumns = ref<Record<number, string> | null>(null)
// --- Display prefs (column width / row density / group collapse): server-persisted in view.config
// (persist-display-prefs arc 2026-06-16). Each is OPTIMISTIC-LOCAL: a writable ref updates the UI
// instantly, then `persistDisplayPref` writes the merged config in the background (no row refetch).
// The refs are SEEDED from the active view's config and RE-SEEDED on view switch (see the watch
// below) so prefs survive reload + follow the view, but never bleed across views.
const rowDensity = ref<RowDensity>('normal')
// Live width overrides applied during/after a resize drag; merged OVER the persisted config so the
// column doesn't "snap back" while the debounced PATCH is in flight. Reset on view switch.
const columnWidthOverrides = ref<Record<string, number>>({})
// Collapsed group keys for the ACTIVE groupField (controlled child state, persisted scoped to fieldId).
const collapsedGroupKeys = ref<string[]>([])
const peopleResolverCache = new Map<string, Promise<ImportValueResolver | null>>()
const linkResolverCache = new Map<string, Map<string, Promise<string[] | null>>>()
// Native person (人员) import (#5809): one bounded, exact directory lookup per UNIQUE token, keyed by
// sheet + field + normalized token, so a token repeated across the whole import costs one request.
const nativePersonTokenCache = new Map<string, Promise<ImportPersonTokenOutcome>>()
// Legacy person email fallback (#5807 sibling): People-sheet id + active sheet + normalized email.
const legacyPersonEmailCache = new Map<string, Promise<ImportPersonTokenOutcome>>()
// Every per-token person lookup of the import path shares this gate (≤ 4 requests in flight).
const IMPORT_PERSON_LOOKUP_CONCURRENCY = 4
const runImportPersonLookup = createBoundedLookupRunner(IMPORT_PERSON_LOOKUP_CONCURRENCY)
// Rows per person lookup — the servers' own ceiling (PERSON_DIRECTORY_MAX_ITEMS /
// MENTION_CANDIDATES_MAX_ITEMS), stated explicitly so the request never relies on a server default.
const IMPORT_PERSON_LOOKUP_PAGE_SIZE = 50
// #5809 refuter round — the longest token a person lookup is sent for. users.id / name / email are
// TEXT, so this is a policy ceiling, not a schema bound: it sits well above what the app writes (the
// admin user create/update routes cap a name at 100 characters; RFC 5321 caps an address at 254) and
// low enough that the request line stays inside common proxy limits (nginx's default 8 KiB) even when
// every UTF-16 unit percent-encodes to 9 bytes (512 × 9 = 4608). A longer token cannot be one person's
// id / name / email under that policy, so it counts as "no match" without a request. In practice it is
// the whole-cell token extractImportTokens adds for a multi-person cell (an exported list of ~200 user
// ids is ~8 KB and would otherwise 414 at the proxy and fail the whole row).
const IMPORT_PERSON_LOOKUP_MAX_TOKEN_LENGTH = 512
const formSubmitting = ref(false)
const formSuccessMessage = ref<string | null>(null)
const formErrorMessage = ref<string | null>(null)
const formFieldErrors = ref<Record<string, string>>({})
// Record inspector v3 PR-B2 (docs/development/multitable-record-inspector-v3-design-20260905.md §1.3
// "Field-anchored server errors", §4 item 11): per-field server rejections for the OPEN inspector
// record, keyed by fieldId — the inspector-side twin of `formFieldErrors` above (same prop shape, same
// `:field-errors` idiom, WB → MetaRecordInspector → MetaRecordFieldsPanel). Written only by
// `onDrawerPatch` (field / conflict routes, and only when the inspector confirms the alert can render —
// see `recordInspectorRef`), cleared per field on that field's next successful patch, wholesale on
// record/view change, and — for entries the VERSION_CONFLICT path wrote, and ONLY those — when
// `grid.conflict` clears. Round 2: each entry is tagged with its ORIGIN so the conflict-clear watch
// cannot wipe a validation alert that happens to sit on the same field (e.g. a grid-path conflict on
// that field raised and dismissed while the drawer's validation alert is up); the panel-facing prop
// (`inspectorFieldErrors`) is the derived fieldId → message map, recomputed as a fresh object on every
// write so the panel's prev/next `fieldErrors` watch keeps seeing distinct snapshots.
type InspectorFieldErrorOrigin = 'field' | 'conflict'
const inspectorFieldErrorEntries = ref<Record<string, { message: string; origin: InspectorFieldErrorOrigin }>>({})
const inspectorPatchOwners = new Map<string, object>()
const inspectorFieldErrors = computed<Record<string, string>>(() =>
  Object.fromEntries(Object.entries(inspectorFieldErrorEntries.value).map(([fieldId, entry]) => [fieldId, entry.message])),
)
const deepLinkedRecordLinkSummaries = ref<Record<string, LinkedRecordSummary[]>>({})
const deepLinkedRecordPersonSummaries = ref<Record<string, PersonSummary[]>>({})
const deepLinkedRecordAttachmentSummaries = ref<Record<string, MetaAttachment[]>>({})
const deepLinkedRecordCommentsScope = ref<MetaCommentsScope | null>(null)
const deepLinkedRecordFieldPermissions = ref<Record<string, MetaFieldPermission>>({})
const deepLinkedRecordViewPermissions = ref<Record<string, MetaViewPermission>>({})
const deepLinkedRecordRowActions = ref<MetaRowActions | null>(null)
// declared up-front (before effectiveFieldPermissions/scopedAllFields that read it) to avoid a TDZ on eager eval.
const deepLinkedRecord = ref<MetaRecord | null>(null)
const standaloneFormFieldPermissions = ref<Record<string, MetaFieldPermission>>({})
const standaloneFormViewPermissions = ref<Record<string, MetaViewPermission>>({})
const standaloneFormRowActions = ref<MetaRowActions | null>(null)
const highlightedCommentId = ref<string | null>(props.commentId ?? null)
const workbenchReady = ref(false)
let dialogMetaRefreshTimer: number | null = null
let dialogMetaRefreshInFlight = false
let dialogMetaRefreshQueued = false
let dialogMetaVisibilityListener: (() => void) | null = null
// Cleared on unmount so an idle-deferred callback scheduled during mount, or a dialog-meta refresh
// that was still in flight, can never fire into a torn-down workbench (or eat a later test's
// mocked fetch). Declared up here because refreshDialogMeta() below reads it.
let workbenchAlive = true
let standaloneFormLoadVersion = 0
let unsubscribeMentionRealtime: (() => void) | null = null

function hasGrantedPermission(permissions: string[], code: string): boolean {
  if (permissions.includes(code)) return true
  const [resource] = code.split(':')
  return permissions.includes(`${resource}:*`) || permissions.includes('*:*')
}

function showError(msg: string) {
  workbench.error.value = null
  toastRef.value?.showError(msg)
}

function showSuccess(msg: string, action?: ToastAction) {
  toastRef.value?.showSuccess(msg, action)
}

// W3-5: a commit toast's "View in history" action — deep-links straight to the batch this commit wrote.
// Omitted (no action) when the server response carried no batchId (e.g. a server predating the seam, or a
// no-op commit where nothing was actually written).
function historyLinkAction(batchId: string | null): ToastAction | undefined {
  if (!batchId) return undefined
  return { label: wb('toast.viewInHistory', isZh.value), onClick: () => openHistoryForBatch(batchId) }
}

// 记录级送审 (多维表 × 审批 阶段二 §5): the inspector owns the dialog and its own panel refresh; the
// workbench's whole job here is the toast, so a user who submitted from a drawer that is about to close
// still sees the server-issued request number. No capability decision is made here — `canSubmitApproval`
// (passed to the inspector above) already gated the entry, and the route re-enforces it.
function onRecordApprovalSubmitted(submission: MetaRecordApprovalSubmission): void {
  showSuccess(recordApprovalSubmittedToast(submission.requestNo, isZh.value))
}

function ensureCanCreateRecord(): boolean {
  if (canCreateRecordByHand.value) return true
  // 人工补充行 B3: on a P_reg sheet a stale generic-create gesture says what the note says (ADR §3.1 by state) — to an
  // actor who could create; anyone else keeps the plain "no permission" toast.
  if (caps.canCreateRecord.value && manualRowsBlock.value) {
    showError(manualRowLabel(manualRowsCreateRefusalKey(manualRowsBlock.value), isZh.value))
    return false
  }
  showError(wb(recordCreateBlockedByLock.value ? 'notice.recordCreateBlockedByLock' : 'toast.recordCreateBlocked', isZh.value))
  return false
}

// OQ7: the form view's NEW submission (the form route) keeps its pre-B3 gate — see `canSubmitNewFormRecord`.
function ensureCanSubmitNewFormRecord(): boolean {
  if (canSubmitNewFormRecord.value) return true
  showError(wb(recordCreateBlockedByLock.value ? 'notice.recordCreateBlockedByLock' : 'toast.recordCreateBlocked', isZh.value))
  return false
}

function ensureCanEditRecord(recordId?: string | null): boolean {
  const allowed = recordId ? (grid.resolveRowActions(recordId)?.canEdit ?? effectiveRowActions.value.canEdit) : effectiveRowActions.value.canEdit
  if (allowed) return true
  showError(wb('toast.recordEditBlocked', isZh.value))
  return false
}

function ensureCanDeleteRecord(recordId?: string | null): boolean {
  const actions = recordId ? (grid.resolveRowActions(recordId) ?? effectiveRowActions.value) : effectiveRowActions.value
  const allowed = actions.canDelete
  if (allowed) return true
  // R-66: a PLM row (server-derived `deleteBlockedReason`) says why — nobody may delete it.
  showError(wb(actions.deleteBlockedReason === 'plm_row' ? 'notice.plmRowDeleteBlocked' : 'toast.recordDeleteBlocked', isZh.value))
  return false
}

const FORCED_VIEW_MODES = new Set(['grid', 'form', 'kanban', 'gallery', 'calendar', 'timeline', 'gantt', 'hierarchy'])
// Column-resize fires `resize-column` per-mousemove (MetaFieldHeader has no resize-end), so the
// view.config PATCH is debounced: one drag = one trailing server write. ~400ms covers a normal drag.
const COLUMN_WIDTH_PERSIST_DEBOUNCE_MS = 400

function normalizeForcedViewMode(mode?: string): string | null {
  const value = typeof mode === 'string' ? mode.trim() : ''
  return FORCED_VIEW_MODES.has(value) ? value : null
}

const activeViewType = computed(() => {
  const forcedMode = normalizeForcedViewMode(props.mode)
  if (forcedMode) return forcedMode
  return workbench.activeView.value?.type ?? 'grid'
})
const handoffPanel = shallowRef<InstanceType<typeof StockPrepRowHandoffs> | null>(null)
const handoffDraft = computed(() => handoffPanel.value?.hasDraft === true)
const handoffSubmitting = computed(() => handoffPanel.value?.submitting === true)
const handoffLink = computed(() => stockPrepHandoffLink(router?.currentRoute?.value))
const linkedHandoffId = computed(() => {
  const link = handoffLink.value
  if (link.kind !== 'notification' || link.sheetId !== workbench.activeSheetId.value ||
      link.viewId !== workbench.activeViewId.value) return ''
  return link.batchId
})
const canReadRowHandoffs = computed(() => capabilitySource.value?.stockPreparationRowHandoffs === true)
// A sheet can already be selected while the previous capabilities are still mounted.
// Only the confirmed owner may even list handoffs. The server separately grants each detail.
const canShowRowHandoffs = computed(() => workbench.capabilitiesSheetId?.value === workbench.activeSheetId.value &&
  !!workbench.activeSheetId.value && workbench.capabilities.value?.canRead === true &&
  grid.viewPermission.value?.canAccess !== false &&
  workbench.viewPermissions.value[workbench.activeViewId.value]?.canAccess !== false &&
  currentViewPermission.value?.canAccess !== false && (
    canReadRowHandoffs.value || !!linkedHandoffId.value || handoffDraft.value || handoffSubmitting.value
  ))
const handoffLinkNotice = computed(() => {
  const link = handoffLink.value
  if (link.kind === 'absent' || !workbenchReady.value || workbench.loading.value) return ''
  if (link.kind === 'invalid') return isZh.value
    ? '交接链接格式不正确，请重新打开原通知。' : 'Invalid handoff link. Reopen the original notification.'
  if (handoffDraft.value || handoffSubmitting.value || showDashboardView.value) return ''
  if (!linkedHandoffId.value || !canShowRowHandoffs.value || recordViewDenied.value || assistantFollowUpActive.value) {
    return isZh.value ? '未打开通知中的交接，请核对当前表、视图和访问权限。'
      : 'Could not open the notified handoff. Check the table, view and your access.'
  }
  return ''
})
const yidaTargets = shallowRef<InstanceType<typeof StockPreparationYidaTargets>>()
// A project link is valid only for that exact sheet and grid. The existing
// toolbar capability check and the owner's initialization check still apply.
const yidaSettingsRequested = computed(() => {
  const route = router?.currentRoute?.value
  return route?.query?.stockPrepYida === 'settings'
    && !!props.sheetId && !!props.viewId && route.params?.sheetId === props.sheetId && route.params?.viewId === props.viewId
    && workbench.activeSheetId.value === props.sheetId && workbench.activeViewId.value === props.viewId
})
function consumeYidaSettingsEntry(opened: boolean) {
  if (!yidaSettingsRequested.value) return
  const { path, query, hash } = router.currentRoute.value
  void router.replace({ path, query: { ...query, stockPrepYida: undefined }, hash })
  if (!opened) showError(isZh.value
    ? '暂时无法打开宜搭推送与配置，请到备料工作台「数据来源与体检」里的「宜搭首次接入」核对首次接入和权限。只有首次接入时登记的负责人账号可以配置。'
    : 'Yida settings unavailable. Check first-time setup and permissions in “First-time Yida setup”, under “Sources & Health Check” in the stock preparation workbench. Only the owner account registered there can configure Yida.')
}
const canOpenYidaTargets = computed(() => activeViewType.value === 'grid' && caps.canExport.value
  && workbench.capabilities.value?.canRead === true && workbench.capabilities.value.canExport === true
  && !gridExportClosed.value && !capabilitiesStale.value
  && auth.hasPermission?.('integration:admin') === true
  && (canReadRowHandoffs.value || capabilitySource.value?.stockPreparationManualRowsFilter === true
    || scopedAllFields.value.some(field => (field.property?.stockPreparation as { key?: boolean } | undefined)?.key === true)))
const recordViewDenied = computed(() =>
  viewLoadError.value?.kind === 'denied' && !showDashboardView.value && activeViewType.value !== 'form',
)
const showYidaTargets = computed(() => !!workbench.activeSheetId.value && !showDashboardView.value
  && !recordViewDenied.value && canOpenYidaTargets.value)
// A denied toolbar never mounts the dialog, so it cannot acknowledge the route itself.
watch(() => yidaSettingsRequested.value && workbenchReady.value && !workbench.loading.value
  && !grid.loading.value && !capabilitiesStale.value && !showYidaTargets.value, denied => {
  if (denied) consumeYidaSettingsEntry(false)
}, { flush: 'post' })
const canConfigureWorkflowLinks = computed(() => workbench.activeSheetId.value && !capabilitiesStale.value
  && !showDashboardView.value && !assistantFollowUpActive.value && !recordViewDenied.value && caps.canManageAutomation.value)
let inspectorDenialGeneration = 0
watch(recordViewDenied, (denied) => {
  if (denied) resetRecordCopies()
})
function resetRecordCopies() {
  inspectorDenialGeneration += 1
  // Batch previews and the inspector hold their own copies beyond the grid page.
  resetBulkEdit()
  onCancelRestore()
  invalidateBatchRestore()
  standaloneFormLoadVersion++
  standaloneFormFieldPermissions.value = {}
  standaloneFormViewPermissions.value = {}
  standaloneFormRowActions.value = null
  pickerSessions.close('person')
  pickerSessions.close('link')
  onGridSelectionChange([])
  inspectorOpen.value = false
  selectedRecordId.value = null
  showComments.value = false
  resetCommentInteractionState()
  inspectorOpenerEl.value = null
  clearDeepLinkedRecordState()
  if (manualParentDialog.value.visible) {
    manualParentDialog.value = { visible: false, submitting: false, error: null, recordId: null, current: { code: null, name: null }, ownCode: null }
  }
  // 「在此组件下新增子件」 shows a row's 图号 and 名称, read for the user before.
  if (manualRowDialog.value.parent) resetManualRowDialog()
}
const manualRowsFilterAvailable = computed(() => (
  activeViewType.value === 'grid' && !capabilitiesStale.value && capabilitySource.value?.stockPreparationManualRowsFilter === true
))
const manualRowsOnly = computed(() => grid.manualRowsOnly?.value === true)
watch(manualRowsFilterAvailable, (available) => {
  if (!available && manualRowsOnly.value) void grid.setManualRowsOnly(false)
})
function onToggleManualRowsFilter() {
  if (!manualRowsFilterAvailable.value) return
  onGridSelectionChange([])
  void grid.setManualRowsOnly(!manualRowsOnly.value)
}
const batchRowsRefused = computed(() => batchRows.value !== undefined && viewLoadError.value?.batchRows === true)
// Which rows of the view are read. Totals and cell ranges of one scope never carry over to another.
const rowScopeKey = computed(() => JSON.stringify([manualRowsOnly.value, batchRows.value ?? null]))
function onShowWholeTable() {
  onGridSelectionChange([])
  endBatchRows()
}
const canCreateBasesAndSheets = computed(() => {
  const access = auth.getAccessSnapshot()
  return access.isAdmin || hasGrantedPermission(access.permissions, 'multitable:write')
})
const activeCapabilityOrigin = computed(() => grid.capabilityOrigin.value ?? workbench.capabilityOrigin.value ?? null)
const effectiveViewPermissions = computed<Record<string, MetaViewPermission>>(() => {
  const merged: Record<string, MetaViewPermission> = { ...workbench.viewPermissions.value }
  // The grid's annotation is the view it last LOADED: until the active view's own data arrives it still describes the
  // previous view, and the sheet context's annotation is the one to go by. (The grid names that view whenever it has
  // an annotation; a grid that names none is taken as before.)
  const annotatedViewId = grid.viewPermissionViewId?.value ?? workbench.activeViewId.value
  if (workbench.activeViewId.value && grid.viewPermission.value && annotatedViewId === workbench.activeViewId.value) {
    merged[workbench.activeViewId.value] = grid.viewPermission.value
  }
  Object.assign(merged, standaloneFormViewPermissions.value)
  Object.assign(merged, deepLinkedRecordViewPermissions.value)
  return merged
})
const currentViewPermission = computed<MetaViewPermission | null>(() => {
  const activeViewId = workbench.activeViewId.value
  return activeViewId ? effectiveViewPermissions.value[activeViewId] ?? null : null
})
// P3-2 (2026-09-05, record inspector v3 header follow-up): routed through the SAME
// `resolveMentionDisplayField` (utils/recordDisplay.ts) that hoists this idiom — see that
// function's own comment for why "prefer the primary field, fall back to the first text field" is
// byte-identical to the plain `.find()` this replaces for every input, and unifies with the
// inspector title / bulk-fill idioms whenever the sheet's primary field is itself text.
const mentionDisplayFieldId = computed(() =>
  resolveMentionDisplayField(grid.visibleFields.value)?.id
  ?? resolveMentionDisplayField(grid.fields.value)?.id
  ?? null,
)
const canConfigureCurrentView = computed(() => currentViewPermission.value?.canConfigure ?? true)
// Owner decision 2026-12-24: the server now refuses a write to a view's SHARED settings from a member whose grant on
// that view is read only, so the client stops offering those edits as if they were saved. "Locked" is exactly that
// member: view management on the sheet (`canManageViews`) but `canConfigure === false` on the view. A viewer without
// `canManageViews` was refused before this change too and keeps the behaviour they had (the "not saved" toast).
// GET /view takes no ad-hoc sort and only a three-condition equality viewer filter, so there is no temporary
// filter/sort to offer instead: the controls stay visible, read-only, under one hint.
function isSharedViewSettingsLocked(viewId: string | null | undefined): boolean {
  return Boolean(viewId) && caps.canManageViews.value && effectiveViewPermissions.value[viewId as string]?.canConfigure === false
}
// Frozen columns / rows and the footer aggregation live only in the shared config, in personal mode too.
const sharedViewSettingsLockedHint = computed(() => (
  isSharedViewSettingsLocked(workbench.activeViewId.value) ? metaCoreLabel('view.settingsLocked', isZh.value) : null
))
// Filter / sort / group / hidden columns go to the member's own overlay in personal mode, so they are not locked there;
// where personal views are on, the hint points to 「个人视图」.
const toolbarViewSettingsLockedHint = computed(() => {
  if (!sharedViewSettingsLockedHint.value || canResetToShared.value) return null
  // 「个人视图」 is only named where the rail really offers its toggle for this view (it leaves out a view without access),
  // and on a grid: the hint promises grouping, which the other view types do not take from the toolbar.
  const personalToggleOffered = personalViewsEnabled.value && activeViewType.value === 'grid'
    && visibleWorkbenchViews.value.some((view) => view.id === workbench.activeViewId.value)
  return metaCoreLabel(personalToggleOffered ? 'view.settingsLockedPersonal' : 'view.settingsLocked', isZh.value)
})
const assistantCanReadSheet = computed(() =>
  Boolean(workbench.activeSheetId.value) && !capabilitiesStale.value && workbench.capabilities.value?.canRead === true,
)
const assistantFollowUpPanel = shallowRef<InstanceType<typeof MetaBusinessAssistantFollowUp> | null>(null)
const assistantFollowUpActive = computed(() =>
  assistantCanReadSheet.value
  && Boolean(workbench.activeViewId.value)
  && workbench.businessAssistantFollowUpViewId?.value === workbench.activeViewId.value
  && currentViewPermission.value?.canAccess !== false,
)
const assistantCanReadView = computed(() =>
  assistantCanReadSheet.value
  && Boolean(workbench.activeViewId.value)
  && currentViewPermission.value?.canAccess !== false
  && activeViewType.value !== 'form'
  && !showDashboardView.value
  && !assistantFollowUpActive.value,
)
const limitedSheetActions = computed(() => {
  const actions: LimitedSheetAction[] = []
  if (!caps.canCreateRecord.value) actions.push('create')
  if (!caps.canEditRecord.value) actions.push('edit')
  if (!caps.canDeleteRecord.value) actions.push('delete')
  if (!caps.canManageFields.value) actions.push('fields')
  if (!caps.canManageSheetAccess.value) actions.push('access')
  if (!caps.canManageViews.value) actions.push('views')
  return actions
})
const capabilityOriginNotice = computed(() => {
  const origin = activeCapabilityOrigin.value
  if (!origin) return null
  const notice = (title: string, message: string) => ({ source: origin.source, title, message })
  if (origin.source === 'admin') return notice(wb('access.adminTitle', isZh.value), wb('access.adminMessage', isZh.value))
  if (origin.source === 'global-rbac') return notice(wb('access.roleTitle', isZh.value), wb('access.roleMessage', isZh.value))
  if (origin.source === 'sheet-grant') return notice(wb('access.sharedTitle', isZh.value), wb('access.sharedMessage', isZh.value))
  return notice(wb('access.limitedTitle', isZh.value), limitedSheetAccessMessage(limitedSheetActions.value, isZh.value))
})
const visibleWorkbenchViews = computed(() =>
  workbench.views.value.filter((view) => effectiveViewPermissions.value[view.id]?.canAccess !== false),
)
const effectiveFieldPermissions = computed<Record<string, MetaFieldPermission>>(() => {
  if (deepLinkedRecord.value?.id === selectedRecordId.value && Object.keys(deepLinkedRecordFieldPermissions.value).length > 0) {
    return deepLinkedRecordFieldPermissions.value
  }
  if (activeViewType.value === 'form' && Object.keys(standaloneFormFieldPermissions.value).length > 0) {
    return standaloneFormFieldPermissions.value
  }
  if (Object.keys(grid.fieldPermissions.value).length > 0) {
    return grid.fieldPermissions.value
  }
  return workbench.fieldPermissions.value
})
const effectiveRowActions = computed<MetaRowActions>(() => {
  if (deepLinkedRecord.value?.id === selectedRecordId.value && deepLinkedRecordRowActions.value) {
    return deepLinkedRecordRowActions.value
  }
  if (activeViewType.value === 'form' && standaloneFormRowActions.value) {
    return standaloneFormRowActions.value
  }
  if (selectedRecordId.value) {
    const selectedRowActions = grid.resolveRowActions(selectedRecordId.value)
    if (selectedRowActions) return selectedRowActions
  }
  return grid.rowActions.value ?? {
    canEdit: caps.canEditRecord.value,
    canDelete: caps.canDeleteRecord.value,
    canComment: caps.canComment.value,
  }
})
const scopedAllFields = computed(() =>
  grid.fields.value.filter((field) => effectiveFieldPermissions.value[field.id]?.visible !== false),
)
// Two-layer-visible field list (History Center + TrashModal): BOTH visibility layers must filter —
// layer-2 property-hidden (property.hidden / property.visible=false) ∩ layer-3 per-subject
// field_permissions (RBAC, already applied by scopedAllFields). Either alone leaks the other layer:
// History Center would leak hidden field NAMES into the filter options / diff labels; TrashModal's
// pickRecordTitle would leak a hidden field's VALUE into a trash-row title (R10 fix — was wired to
// scopedAllFields alone, layer-3-only).
const twoLayerVisibleFields = computed(() => filterPropertyVisibleFields(scopedAllFields.value))
const scopedGridFields = computed(() =>
  grid.visibleFields.value.filter((field) => effectiveFieldPermissions.value[field.id]?.visible !== false),
)
const effectiveDemandDates = useStockPrepDemandDates(() => {
  const sheetId = workbench.activeSheetId.value
  const viewId = workbench.activeViewId.value
  if (!sheetId || !manualRowsFilterAvailable.value || !caps.canRead.value || grid.loading.value || grid.error.value
    || workbench.loading.value || workbench.error.value || grid.viewPermission?.value?.canAccess === false
    || (viewId && effectiveViewPermissions.value[viewId]?.canAccess === false)) return null
  return {
    sheetId,
    viewId,
    sessionEpoch: demandDateSessionEpoch.value,
    capabilities: workbench.capabilities.value,
    lastBatchId: grid.lastBatchId.value,
    visibleFields: scopedGridFields.value.map(field => field.id),
    fieldVisibility: Object.entries(effectiveFieldPermissions.value).map(([id, permission]) => [id, permission.visible]),
    // Updating a parent date or a child's lead time changes other rows without bumping their versions.
    // Refresh the complete displayed set whenever a loaded record's committed version advances.
    versions: grid.rows.value.map(row => row.version),
    recordIds: grid.rows.value.map(row => row.id),
  }
}, captureBaseSession, (sheetId, ids, signal) => workbench.client.getStockPrepDemandDates(sheetId, ids, signal))

// Record inspector v3 (design 2026-09-05, PR-B1 §1.3 "Sections"): the details tab's two-section field
// layout. §1 `ordered` = view order ∩ layer-2 ∩ layer-3 — `scopedGridFields` is `grid.visibleFields`
// (the active view's resolved `fieldOrder`, fail-soft on stale ids, minus the view's hidden ids and
// property-hidden fields, useMultitableGrid.ts `visibleFields`) re-filtered through THIS file's
// `effectiveFieldPermissions` (layer-3 with the deep-link/standalone-form overrides the grid's own
// permission ref does not carry); `filterPropertyVisibleFields` is applied again explicitly so the
// layer-2 conjunct is stated here, not inherited from the grid computed's internals. §2 `hiddenInView`
// = the rest of `twoLayerVisibleFields` (layer-2 ∩ layer-3, sheet order) — fields this viewer may see
// but the active view hides. Disjoint by construction; MetaRecordFieldsPanel re-applies both layers
// anyway (negative golden N3). Applying layer-2 to the details tab is a declared behaviour change
// (design §4 item 4): it previously received `scopedAllFields` (layer-3 only) and rendered
// property-hidden fields.
const inspectorFieldLayout = computed<MetaRecordInspectorFieldLayout>(() => {
  const ordered = filterPropertyVisibleFields(scopedGridFields.value)
  const orderedIds = new Set(ordered.map((field) => field.id))
  const hiddenInView = twoLayerVisibleFields.value.filter((field) => !orderedIds.has(field.id))
  return { ordered, hiddenInView }
})
const conditionalFormattingRules = computed(() =>
  extractRulesFromConfig(workbench.activeView.value?.config),
)
const conditionalFormattingByRecord = computed(() => buildRecordFormattingMap(
  conditionalFormattingRules.value,
  grid.rows.value,
  scopedAllFields.value,
))
const conditionalFormattingScaleRules = computed(() =>
  extractScaleRulesFromConfig(workbench.activeView.value?.config),
)
// A5: full-column scale stats fetched lazily from the server (view-aggregate?statsFields) and keyed per
// (view+filter+search). When present for a field, buildFieldScaleMap uses the FULL-column min/max for that
// field's AUTO-range data-bar/color-scale endpoints; absent (no rule, non-numeric, denied, or fetch
// failed) → it falls back to the page-local min/max. The per-record cell presentation is always local.
const scaleServerStats = ref<FieldScaleServerStats>({})
// A5-1/2/3: data-bar / color-scale / icon-set scale formatting. Per-record presentation over the loaded
// rows; AUTO endpoints relocated to the full filtered column via scaleServerStats (A5) when available.
const conditionalFormattingScaleByField = computed(() => buildFieldScaleMap(
  conditionalFormattingScaleRules.value,
  grid.rows.value,
  scaleServerStats.value,
))
// Numeric fields whose (auto-range) data-bar/color-scale rule needs a full-column min/max. Empty → no fetch.
const autoScaleStatsFieldIds = computed(() => scaleStatsFieldIds(
  conditionalFormattingScaleRules.value,
  Object.fromEntries(scopedAllFields.value.map((f) => [f.id, f.type])),
))
const readOnlyFieldIds = computed(() =>
  Object.entries(effectiveFieldPermissions.value)
    .filter(([, permission]) => permission.readOnly)
    .map(([fieldId]) => fieldId),
)
const gridAllowsAnyDelete = computed(() =>
  effectiveRowActions.value.canDelete || Object.values(grid.rowActionOverrides.value).some((actions) => actions.canDelete),
)
const importSurfaceFields = computed(() =>
  propertyVisibleWorkbenchFields.value.filter((field) => {
    const permission = effectiveFieldPermissions.value[field.id]
    return permission?.visible !== false && permission?.readOnly !== true
  }),
)
/**
 * Names of EVERY field on the sheet, including the ones importSurfaceFields strips (formula /
 * lookup / rollup / readonly / permission-hidden). The modal needs them to tell "this header is
 * missing from the sheet" apart from "this header exists but is not writable" — otherwise a header
 * matching a formula column defaults to "create a new field" and a shadow `X (2)` text column
 * appears. Same source list applyImportCreateFields plans against, so read side and write side can
 * not disagree. Names only; no values leave the sheet through this prop.
 */
const importExistingFieldNames = computed(() => workbench.fields.value.map((field) => field.name))
const importFieldResolvers = computed<Record<string, ImportValueResolver>>(() => {
  const resolvers: Record<string, ImportValueResolver> = {}
  for (const field of importSurfaceFields.value) {
    // Native person (人员) OR link (incl. legacy link-backed person). isLinkField no longer
    // matches native person, so include it explicitly.
    if (!isLinkField(field) && !isNativePersonField(field)) continue
    const resolver: ImportValueResolver = async (rawValue, currentField, context) => {
      // Kind-aware switch: native person → USERIDs (member candidates); legacy person → People-sheet
      // recordIds (getPeopleResolver); plain link → linked recordIds.
      if (isNativePersonField(currentField)) {
        return resolveNativePersonImportValue(rawValue, currentField, context)
      }
      if (isPersonField(currentField)) {
        const peopleResolver = await getPeopleResolver(currentField)
        return peopleResolver ? peopleResolver(rawValue, currentField, context) : null
      }
      return resolveLinkedImportValue(rawValue, currentField)
    }
    // #5809: queue the person lookups of the WHOLE import up front (still one request per unique
    // token, still ≤ 4 in flight), so rows are not resolved one lookup at a time. Plain link fields
    // keep their per-row lookups.
    resolver.prime = (rawValues, currentField, context) => {
      if (isNativePersonField(currentField)) {
        primeNativePersonImport(rawValues, currentField, context)
        return
      }
      if (isPersonField(currentField)) {
        void getPeopleResolver(currentField)
          .then((peopleResolver) => peopleResolver?.prime?.(rawValues, currentField, context))
          .catch(() => undefined)
      }
    }
    resolvers[field.id] = resolver
  }
  return resolvers
})
const formReadOnly = computed(() => {
  return selectedRecordResolved.value ? !effectiveRowActions.value.canEdit : !canSubmitNewFormRecord.value
})
const pageStartIndex = computed(() => grid.page.value.offset)
// A1 infinite-scroll activation. The FLAT (ungrouped) grid path accumulates rows via scroll (loadMore)
// instead of replacing per page — so the windowing in MetaGridTable engages once the set climbs past its
// threshold. The grouped path keeps the classic footer pager (uniform-row windowing doesn't apply there,
// and accumulation isn't wired for grouped subtotals), so it must NOT enable infinite scroll.
// Manual-only mode keeps the pager so every matching page is reachable, even above the scroll accumulation cap.
const gridUsesInfiniteScroll = computed(() => grid.groupFields.value.length === 0 && !manualRowsOnly.value)
// Prop fed to MetaGridTable's load-more trigger: ask for a next page only on the flat path AND while the
// composable says one exists (page.hasMore && !capped). The grid additionally re-checks flat/expanded
// internally before emitting, so this is belt-and-suspenders.
const gridCanLoadMore = computed(() => gridUsesInfiniteScroll.value && grid.canLoadMore.value)
// Rows-per-page select (MetaGridTable footer): store the choice for this user + sheet, then reload page 1 at it.
function onSetGridPageSize(size: number) {
  if (grid.filterInvalid?.value && !toolbarViewSettingsLockedHint.value) return
  const next = clampGridPageSize(size)
  writeGridPageSize(gridPageSizeUserId.value, workbench.activeSheetId.value, next)
  void grid.setPageSize(next)
}
// The user id arrives after the first load (which ran at the default size): apply this sheet's stored size now.
function onGridPageSizeOwnerResolved(userId: string | null) {
  gridPageSizeUserId.value = userId
  const sheetId = workbench.activeSheetId.value
  if (!userId || !sheetId) return
  void grid.setPageSize?.(readGridPageSize(userId, sheetId) ?? DEFAULT_GRID_PAGE_SIZE)
}
const selectedRecordLinkSummaries = computed<Record<string, LinkedRecordSummary[]>>(() => {
  const recordId = selectedRecordId.value
  if (!recordId) return {}
  const fromGrid = grid.linkSummaries.value[recordId]
  if (fromGrid) return fromGrid
  if (deepLinkedRecord.value?.id === recordId) return deepLinkedRecordLinkSummaries.value
  return {}
})

// Native person (人员) display for the drawer/form — grid summaries first, deep-record fallback.
const selectedRecordPersonSummaries = computed<Record<string, PersonSummary[]>>(() => {
  const recordId = selectedRecordId.value
  if (!recordId) return {}
  const fromGrid = grid.personSummaries.value[recordId]
  if (fromGrid) return fromGrid
  if (deepLinkedRecord.value?.id === recordId) return deepLinkedRecordPersonSummaries.value
  return {}
})

const selectedRecordAttachmentSummaries = computed<Record<string, MetaAttachment[]>>(() => {
  const recordId = selectedRecordId.value
  if (!recordId) return {}
  const fromGrid = grid.attachmentSummaries.value[recordId]
  if (fromGrid) return fromGrid
  if (deepLinkedRecord.value?.id === recordId) return deepLinkedRecordAttachmentSummaries.value
  return {}
})
const visibleCommentPresenceRecordIds = computed(() => {
  const nextIds = grid.rows.value.map((row) => row.id)
  if (selectedRecordId.value && !nextIds.includes(selectedRecordId.value)) {
    nextIds.push(selectedRecordId.value)
  }
  return nextIds
})
// The sort and filter the rows on screen were read with; the toolbar's own may be staged, not applied.
const appliedSortRules = computed(() => grid.appliedSortRules?.value ?? grid.sortRules.value)
const structuralRealtimeFieldIds = computed(() => {
  // The toolbar's rules as well: an 应用 whose rows are still on their way is not among the applied ones yet.
  const next = new Set<string>()
  for (const rule of [...appliedSortRules.value, ...grid.sortRules.value]) {
    if (rule.fieldId) next.add(rule.fieldId)
  }
  for (const fieldId of [...grid.appliedFilter?.value?.fieldIds ?? [], ...grid.filterRules.value.map(rule => rule.fieldId)]) {
    if (fieldId) next.add(fieldId)
  }
  for (const fieldId of grid.groupFieldIds.value) next.add(fieldId)
  return [...next]
})

function isCellRealtimeLocallyPatchable(fieldId: string): boolean {
  const field = grid.fields.value.find((candidate) => candidate.id === fieldId)
  if (!field) return false
  return !['link', 'attachment', 'lookup', 'rollup', 'formula'].includes(field.type)
}

function patchDeepLinkedRealtimeRecord(recordId: string, version: number | undefined, patch: Record<string, unknown>): boolean {
  if (deepLinkedRecord.value?.id !== recordId) return false
  deepLinkedRecord.value = {
    ...deepLinkedRecord.value,
    version: typeof version === 'number' ? version : deepLinkedRecord.value.version,
    data: {
      ...deepLinkedRecord.value.data,
      ...patch,
    },
  }
  return true
}

const selectedRecordCommentPresence = computed(() => (
  selectedRecordId.value ? commentPresenceState.presenceByRecordId.value[selectedRecordId.value] ?? null : null
))
const selectedRecordCommentsScope = computed<MetaCommentsScope | null>(() => {
  if (!selectedRecordId.value || !workbench.activeSheetId.value) return null
  if (deepLinkedRecord.value?.id === selectedRecordId.value && deepLinkedRecordCommentsScope.value) {
    return deepLinkedRecordCommentsScope.value
  }
  return {
    targetType: 'meta_record',
    targetId: selectedRecordId.value,
    baseId: workbench.activeBaseId.value || null,
    sheetId: workbench.activeSheetId.value || null,
    viewId: workbench.activeViewId.value || null,
    recordId: selectedRecordId.value,
    containerType: 'meta_sheet',
    containerId: workbench.activeSheetId.value,
  }
})
const activeCommentFieldId = computed(() => selectedCommentFieldId.value ?? selectedRecordCommentsScope.value?.targetFieldId ?? null)
const selectedCommentField = computed<MetaField | null>(() => {
  const fieldId = activeCommentFieldId.value
  if (!fieldId) return null
  return grid.fields.value.find((field) => field.id === fieldId) ?? null
})
const commentsScopeLabel = computed(() => selectedCommentField.value?.name ?? null)
const activeEditingComment = computed(() => (
  selectedEditingCommentId.value
    ? commentsState.comments.value.find((comment) => comment.id === selectedEditingCommentId.value) ?? null
    : null
))
// #5808: the composer's starting mentions are a SNAPSHOT taken when an edit starts (onEditComment).
// Deriving them live re-sent a new array whenever `commentMentionSuggestions` changed (every mention
// search) or the comment list did (realtime), and the composer restarts its selection from each new
// `initialMentions` — dropping whatever the user had picked or removed since the edit began.
const editingMentionSnapshot = shallowRef<{ commentId: string; mentions: MetaCommentMentionSuggestion[] } | null>(null)
const NO_COMPOSER_INITIAL_MENTIONS: MetaCommentMentionSuggestion[] = []
const commentComposerInitialMentions = computed(() => {
  const comment = activeEditingComment.value
  const snapshot = editingMentionSnapshot.value
  return comment && snapshot?.commentId === comment.id ? snapshot.mentions : NO_COMPOSER_INITIAL_MENTIONS
})
const commentInboxBadgeCount = computed(() => commentInboxState.unreadCount.value)
const sheetPresenceLabel = computed(() => (
  fmtPresenceLabel(sheetPresenceState.activeCollaboratorCount.value, isZh.value)
))
const sheetPresenceTitle = computed(() => {
  const ids = sheetPresenceState.activeCollaborators.value.map((user) => user.id)
  return fmtPresenceTitle(ids, isZh.value)
})
const conflictFieldName = computed(() => {
  const fieldId = grid.conflict.value?.fieldId
  if (!fieldId) return wb('conflict.fieldFallback', isZh.value)
  return grid.fields.value.find((field) => field.id === fieldId)?.name ?? fieldId
})
const conflictMessage = computed(() => {
  const current = grid.conflict.value
  if (!current) return ''
  return fmtConflictMessage(conflictFieldName.value, current.serverVersion, isZh.value)
})
const prefilledManualRowSaving = computed(() => !!manualRowDialog.value.preview && manualRowDialog.value.submitting)
const rejectedManualRowDraft = computed(() => !!manualRowDialog.value.preview && manualRowDialog.value.error !== null)
const workbenchSaving = computed(() => (
  formSubmitting.value || importSubmitting.value || prefilledManualRowSaving.value || handoffSubmitting.value
))
const workbenchBusy = computed(() => workbenchSaving.value || yidaTargets.value?.rotationUnresolved === true)
const hasUnsavedWorkbenchDrafts = computed(() => (
  handoffDraft.value ||
  formDirty.value ||
  fieldManagerDirty.value ||
  viewManagerDirty.value ||
  importDirty.value ||
  commentDraft.value.trim().length > 0 ||
  rejectedManualRowDraft.value
))
const hasCommentDraft = computed(() => commentDraft.value.trim().length > 0)
const hasRecordScopedDrafts = computed(() => formDirty.value || hasCommentDraft.value)
const hasBlockingUnloadState = computed(() => hasUnsavedWorkbenchDrafts.value || workbenchBusy.value)
const currentBlockingReason = computed<Extract<ExternalContextSyncReason, 'busy' | 'unsaved-drafts'> | null>(() => {
  if (workbenchBusy.value) return 'busy'
  if (hasUnsavedWorkbenchDrafts.value) return 'unsaved-drafts'
  return null
})

function applyLocalLinkSummaries(recordId: string, fieldId: string, summaries: LinkedRecordSummary[]) {
  grid.linkSummaries.value = {
    ...grid.linkSummaries.value,
    [recordId]: {
      ...(grid.linkSummaries.value[recordId] ?? {}),
      [fieldId]: summaries,
    },
  }
  if (deepLinkedRecord.value?.id === recordId) {
    deepLinkedRecordLinkSummaries.value = {
      ...deepLinkedRecordLinkSummaries.value,
      [fieldId]: summaries,
    }
  }
}

// #5781 follow-up — a raw-id placeholder must never EVICT a display name we already had. `patchCell`
// does not re-hydrate personSummaries, so whatever this writes is what the grid/drawer show until the
// next full refetch: an entry that is still `{ id, display: <the id> }` (the picker's fallback for an
// id it could not resolve) is downgraded to the previously known summary for the same id, if any.
// Belt-and-braces behind the `currentSummaries` prop: that seam stops the placeholder from being
// produced, this one stops any future producer's placeholder from overwriting a good name.
function mergePersonSummaryDisplays(prev: PersonSummary[] | undefined, next: PersonSummary[]): PersonSummary[] {
  if (!prev?.length) return next
  const prevById = new Map(prev.map((entry) => [entry.id, entry] as const))
  return next.map((entry) => {
    if (entry.display && entry.display !== entry.id) return entry
    const known = prevById.get(entry.id)
    return known && known.display && known.display !== entry.id ? known : entry
  })
}

// Native person (人员): mirror applyLocalLinkSummaries so a just-picked person shows its display
// name immediately (grid + drawer) instead of a raw userId until the next refetch.
function applyLocalPersonSummaries(recordId: string, fieldId: string, summaries: PersonSummary[]) {
  const gridNext = mergePersonSummaryDisplays(grid.personSummaries.value[recordId]?.[fieldId], summaries)
  grid.personSummaries.value = {
    ...grid.personSummaries.value,
    [recordId]: {
      ...(grid.personSummaries.value[recordId] ?? {}),
      [fieldId]: gridNext,
    },
  }
  if (deepLinkedRecord.value?.id === recordId) {
    deepLinkedRecordPersonSummaries.value = {
      ...deepLinkedRecordPersonSummaries.value,
      [fieldId]: mergePersonSummaryDisplays(deepLinkedRecordPersonSummaries.value[fieldId], summaries),
    }
  }
}

function pushUniqueIds(target: string[], ids: string[]) {
  for (const id of ids) {
    if (!target.includes(id)) target.push(id)
  }
}

function resetCommentInteractionState() {
  pendingCommentRead = null
  selectedCommentFieldId.value = null
  selectedReplyCommentId.value = null
  selectedEditingCommentId.value = null
  commentDraft.value = ''
  highlightedCommentId.value = null
}

function parseCommentMentionTokens(content: string): MetaCommentMentionSuggestion[] {
  const seen = new Set<string>()
  const mentions: MetaCommentMentionSuggestion[] = []
  for (const match of content.matchAll(/@\[([^\]]+)\]\(([^)]+)\)/g)) {
    const label = match[1]?.trim()
    const id = match[2]?.trim()
    if (!label || !id || seen.has(id)) continue
    seen.add(id)
    mentions.push({ id, label })
  }
  return mentions
}

function formatCommentDraftContent(content: string): string {
  return content.replace(/@\[([^\]]+)\]\(([^)]+)\)/g, (_match, label) => `@${label}`)
}

// #5808: a mention id is any non-empty string the create route accepted, so it can be an
// Object.prototype key ("constructor", "toString", "__proto__"). Only the map's OWN string entries count.
function ownMentionLabel(labels: Record<string, string> | undefined, mentionId: string): string {
  if (!labels || !Object.hasOwn(labels, mentionId)) return ''
  const label: unknown = labels[mentionId]
  return typeof label === 'string' ? label.trim() : ''
}

function buildEditingMentionSuggestions(comment: {
  content: string
  mentions: string[]
  mentionLabels?: Record<string, string>
}): MetaCommentMentionSuggestion[] {
  const byId = new Map<string, MetaCommentMentionSuggestion>()
  for (const token of parseCommentMentionTokens(comment.content)) {
    byId.set(token.id, token)
  }
  // A token's own label is what the draft text shows (formatCommentDraftContent), so it stays the chip
  // label — the composer matches chips against the text by label. A remembered search hit only adds
  // its subtitle; letting it replace the label (e.g. after a rename) unbound the chip from the text.
  for (const suggestion of commentMentionSuggestions.value) {
    const token = byId.get(suggestion.id)
    if (token) {
      byId.set(suggestion.id, { ...suggestion, label: token.label })
    }
  }
  // #5808: a mention that is not a token in the body (e.g. created through the API with an explicit
  // `mentions` array) is named by the list response's own `mentionLabels`, else by a person a search
  // already returned. Nobody to name it: the composer shows a neutral placeholder — never the raw id —
  // and still keeps the id, so saving the edit does not silently remove the mention.
  for (const mentionId of comment.mentions) {
    if (byId.has(mentionId)) continue
    const serverLabel = ownMentionLabel(comment.mentionLabels, mentionId)
    if (serverLabel) {
      byId.set(mentionId, { id: mentionId, label: serverLabel })
      continue
    }
    const suggestion = commentMentionSuggestions.value.find((item) => item.id === mentionId)
    byId.set(mentionId, suggestion ? { ...suggestion } : { id: mentionId, label: '', unresolved: true })
  }
  return [...byId.values()]
}

function normalizeImportLookupKey(value: string): string {
  return value.trim().toLowerCase()
}

async function loadAllRecordSummaries(sheetId: string, displayFieldId: string) {
  const records: LinkedRecordSummary[] = []
  const displayMap: Record<string, string> = {}
  let offset = 0
  const limit = 200

  for (;;) {
    const page = await workbench.client.listRecordSummaries({
      sheetId,
      displayFieldId,
      limit,
      offset,
    })
    records.push(...(page.records ?? []))
    Object.assign(displayMap, page.displayMap ?? {})
    if (!page.page?.hasMore) break
    offset += limit
  }

  return { records, displayMap }
}

// #5809 — what ONE bounded person lookup says about ONE import token.
type ImportPersonTokenOutcome =
  | { kind: 'match'; id: string }
  | { kind: 'none' }
  | { kind: 'ambiguous' }
  | { kind: 'too-broad' }

// #5809 — at most `limit` lookups run at once; the rest wait in FIFO order. A lookup whose `signal`
// is aborted before it starts is dropped (rejected with an AbortError, its task never runs); one that
// has already started runs to completion.
function createBoundedLookupRunner(limit: number) {
  let active = 0
  const waiting: Array<() => void> = []
  const release = () => {
    active -= 1
    waiting.shift()?.()
  }
  return function runLookup<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(createImportAbortError(isZh.value))
        return
      }
      const onAbort = () => {
        const index = waiting.indexOf(start)
        if (index < 0) return
        waiting.splice(index, 1)
        reject(createImportAbortError(isZh.value))
      }
      function start() {
        signal?.removeEventListener('abort', onAbort)
        active += 1
        let pending: Promise<T>
        try {
          pending = Promise.resolve(task())
        } catch (error) {
          pending = Promise.reject(error)
        }
        pending.then(resolve, reject).finally(release)
      }
      if (active < limit) {
        start()
        return
      }
      waiting.push(start)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}

// #5809 — the tokens of one cell that are worth a person lookup: non-blank and no longer than
// IMPORT_PERSON_LOOKUP_MAX_TOKEN_LENGTH.
function importPersonLookupTokens(rawValue: string): string[] {
  return extractImportTokens(rawValue).filter((token) => {
    const trimmed = token.trim()
    return trimmed.length > 0 && trimmed.length <= IMPORT_PERSON_LOOKUP_MAX_TOKEN_LENGTH
  })
}

// #5809 — exact matching only: a row counts when its user id, name or email EQUALS the token after
// trim + case folding; a partial match never resolves. Two or more distinct users ⇒ ambiguous. A
// clamped answer (`hasMore`) cannot prove that nobody past the ceiling also equals the token, so
// there only a user-id match (unique by construction) is trusted, and anything else is reported as
// too broad — never silently as an unknown person.
function classifyPersonLookupAnswer(
  token: string,
  answer: { items: Array<{ userId: string; name: string | null; email: string | null }>; hasMore: boolean },
): ImportPersonTokenOutcome {
  const key = normalizeImportLookupKey(token)
  const exactUserIds = new Set<string>()
  let matchedById = false
  for (const item of answer.items) {
    const byId = normalizeImportLookupKey(item.userId) === key
    const byName = typeof item.name === 'string' && normalizeImportLookupKey(item.name) === key
    const byEmail = typeof item.email === 'string' && normalizeImportLookupKey(item.email) === key
    if (!byId && !byName && !byEmail) continue
    exactUserIds.add(item.userId)
    if (byId) matchedById = true
  }
  if (exactUserIds.size > 1) return { kind: 'ambiguous' }
  const only = [...exactUserIds][0]
  if (only !== undefined && (!answer.hasMore || matchedById)) return { kind: 'match', id: only }
  return answer.hasMore ? { kind: 'too-broad' } : { kind: 'none' }
}

const EMAIL_SHAPED_IMPORT_TOKEN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// #5807 sibling — resolves an email-shaped token the People sheet could not match locally through the
// comment @-mention directory of the sheet being imported into (GET /api/comments/mention-candidates,
// gated on comments:read + reading that sheet). It is a request this caller can already send there —
// term required, at most 50 rows (asked for explicitly) — in the server's `match=exact-email` mode,
// which only NARROWS the substring search the comment composer uses to rows whose email EQUALS the
// term: a substring page could be filled by `wangli@…` / `zhangli@…` before the owner of `li@…`.
// The answer carries no separate email field: a candidate's email is its `subtitle`, or its `label`
// when it has no subtitle — no name, a name equal to the email, or a name with an EMPTY email (then the
// label is the name; a server that honours the mode never returns such a row, an older one might).
// Returns the matched USER id; the caller maps it to a People record through the sheet's own User ID
// column, so only people already on the People sheet resolve. A 403 (no comment access here) is "not
// matched", never a load failure, and is remembered like any other miss.
function lookupLegacyPersonEmail(
  peopleSheetId: string,
  sourceSheetId: string,
  token: string,
  signal?: AbortSignal,
): Promise<ImportPersonTokenOutcome> {
  const cacheKey = JSON.stringify([peopleSheetId, sourceSheetId, normalizeImportLookupKey(token)])
  const cached = legacyPersonEmailCache.get(cacheKey)
  if (cached) return cached
  const promise = runImportPersonLookup(
    () => workbench.client.listCommentMentionSuggestions({
      spreadsheetId: sourceSheetId,
      q: token.trim(),
      limit: IMPORT_PERSON_LOOKUP_PAGE_SIZE,
      match: 'exact-email',
    }),
    signal,
  )
    .then((answer) => classifyPersonLookupAnswer(token, {
      items: answer.items.map((item) => ({ userId: item.id, name: null, email: item.subtitle ?? item.label })),
      hasMore: answer.hasMore,
    }))
    .catch((error: unknown): ImportPersonTokenOutcome => {
      if ((error as { status?: unknown } | null)?.status === 403) return { kind: 'none' }
      legacyPersonEmailCache.delete(cacheKey)
      throw error
    })
  legacyPersonEmailCache.set(cacheKey, promise)
  return promise
}

async function getPeopleResolver(field: MetaField): Promise<ImportValueResolver | null> {
  if (!isPersonField(field)) return null
  const targetSheetId = typeof field.property?.foreignSheetId === 'string' ? field.property.foreignSheetId.trim() : ''
  if (!targetSheetId) return null

  const existing = peopleResolverCache.get(targetSheetId)
  if (existing) return existing

  const promise = (async () => {
    const { fields } = await workbench.client.listFields(targetSheetId)
    const stringFields = fields.filter((targetField) => targetField.type === 'string')
    const emailFieldIds = stringFields.filter((targetField) => inferPeopleLookupKind(targetField.name) === 'email').map((targetField) => targetField.id)
    const nameFieldIds = stringFields.filter((targetField) => inferPeopleLookupKind(targetField.name) === 'name').map((targetField) => targetField.id)
    const aliasFieldIds = stringFields.filter((targetField) => inferPeopleLookupKind(targetField.name) === 'alias').map((targetField) => targetField.id)
    const fallbackAliasFieldId = stringFields.find(
      (targetField) => !emailFieldIds.includes(targetField.id) && !nameFieldIds.includes(targetField.id),
    )?.id
    const aliasHydrateFieldIds = [
      ...aliasFieldIds,
      ...(fallbackAliasFieldId && !aliasFieldIds.includes(fallbackAliasFieldId) ? [fallbackAliasFieldId] : []),
    ]
    // The email fallback maps userId → People record through the sheet's own `User ID` column, and
    // only when that column is one this resolver already reads (the preset sheet's fallback alias) —
    // it adds no read of its own to the People sheet.
    const userIdFieldId = stringFields.find(
      (targetField) => /^user\s*id$/i.test(targetField.name.trim())
        && [...emailFieldIds, ...nameFieldIds, ...aliasHydrateFieldIds].includes(targetField.id),
    )?.id

    const recordIdLookup = new Map<string, string | null>()
    const emailLookup = new Map<string, string | null>()
    const nameLookup = new Map<string, string | null>()
    const aliasLookup = new Map<string, string | null>()
    const userIdLookup = new Map<string, string | null>()

    async function hydrateLookup(fieldIds: string[], targetLookup: Map<string, string | null>) {
      await Promise.all(fieldIds.map(async (displayFieldId) => {
        const summary = await loadAllRecordSummaries(targetSheetId, displayFieldId)
        const isUserIdColumn = displayFieldId === userIdFieldId
        for (const record of summary.records ?? []) {
          addPeopleLookupToken(recordIdLookup, record.id, record.id)
          addPeopleLookupToken(targetLookup, record.display, record.id)
          if (isUserIdColumn) addPeopleLookupToken(userIdLookup, record.display, record.id)
        }
        for (const [recordId, display] of Object.entries(summary.displayMap ?? {})) {
          addPeopleLookupToken(recordIdLookup, recordId, recordId)
          addPeopleLookupToken(targetLookup, display, recordId)
          if (isUserIdColumn) addPeopleLookupToken(userIdLookup, display, recordId)
        }
      }))
    }

    await Promise.all([
      hydrateLookup(emailFieldIds, emailLookup),
      hydrateLookup(nameFieldIds, nameLookup),
      hydrateLookup(aliasHydrateFieldIds, aliasLookup),
    ])

    const matchedLocally = (key: string) =>
      recordIdLookup.has(key) || emailLookup.has(key) || nameLookup.has(key) || aliasLookup.has(key)

    const pendingEmailTokens = (rawValue: string) => importPersonLookupTokens(rawValue).filter((token) =>
      EMAIL_SHAPED_IMPORT_TOKEN.test(token.trim()) && !matchedLocally(normalizeImportLookupKey(token)))

    const resolver: ImportValueResolver = async (rawValue: string, currentField?: MetaField, context?: ImportResolveContext) => {
      // #5807 sibling: the People sheet no longer carries emails, so an email-shaped token nothing
      // local matches is looked up once (per token, bounded) and, on an exact hit, recorded in the
      // email bucket — resolvePeopleImportValue then applies its usual email-first priority to it.
      let tooBroad = false
      if (userIdFieldId) {
        const sourceSheetId = workbench.activeSheetId.value
        const pending = pendingEmailTokens(rawValue)
        const outcomes = await Promise.allSettled(
          pending.map((token) => lookupLegacyPersonEmail(targetSheetId, sourceSheetId, token, context?.signal)),
        )
        for (const [index, outcome] of outcomes.entries()) {
          if (outcome.status === 'rejected') throw outcome.reason
          const key = normalizeImportLookupKey(pending[index])
          const result = outcome.value
          if (result.kind === 'ambiguous') {
            emailLookup.set(key, null)
          } else if (result.kind === 'too-broad') {
            tooBroad = true
          } else if (result.kind === 'match') {
            const recordId = userIdLookup.get(normalizeImportLookupKey(result.id))
            if (recordId !== undefined) emailLookup.set(key, recordId)
          }
        }
      }
      const resolved = resolvePeopleImportValue({
        rawValue,
        currentField,
        lookups: {
          recordId: recordIdLookup,
          email: emailLookup,
          name: nameLookup,
          alias: aliasLookup,
        },
        isZh: isZh.value,
      })
      // A too-broad email is ignored like any other unmatched token when the rest of the cell resolves
      // (what an unmatched token always did here); it becomes the row's error only when nothing did.
      if (resolved === null && tooBroad) {
        throw new Error(fmtImportPersonValueTooBroad(currentField?.name ?? field.name, isZh.value))
      }
      return resolved
    }
    if (userIdFieldId) {
      resolver.prime = (rawValues, _currentField, context) => {
        const sourceSheetId = workbench.activeSheetId.value
        for (const rawValue of rawValues) {
          for (const token of pendingEmailTokens(rawValue)) {
            void lookupLegacyPersonEmail(targetSheetId, sourceSheetId, token, context?.signal).catch(() => undefined)
          }
        }
      }
    }
    return resolver
  })().catch((error) => {
    peopleResolverCache.delete(targetSheetId)
    throw error
  })

  peopleResolverCache.set(targetSheetId, promise)
  return promise
}

function lookupNativePersonToken(
  sheetId: string,
  fieldId: string,
  token: string,
  signal?: AbortSignal,
): Promise<ImportPersonTokenOutcome> {
  const cacheKey = JSON.stringify([sheetId, fieldId, normalizeImportLookupKey(token)])
  const cached = nativePersonTokenCache.get(cacheKey)
  if (cached) return cached
  const promise = runImportPersonLookup(
    () => workbench.client.listPersonFieldDirectory(sheetId, fieldId, { q: token.trim(), match: 'exact' }),
    signal,
  )
    .then((answer) => classifyPersonLookupAnswer(token, answer))
    .catch((error: unknown) => {
      // A failed lookup is not cached (the next row / a retry pass asks again) and propagates as-is,
      // so a 403 reads as the permission refusal it is, not as an unknown person.
      nativePersonTokenCache.delete(cacheKey)
      throw error
    })
  nativePersonTokenCache.set(cacheKey, promise)
  return promise
}

// Native person (人员) import resolver — kind-aware switch (NOT resolvePeopleImportValue, which
// returns People-sheet recordIds). Resolves each token to a member USERID through the field's own
// directory (GET /sheets/:sheetId/person-fields/:fieldId/directory?match=exact): the same
// canEditRecord gate as filling the cell, the same candidate set the write validator accepts, at most
// 50 rows per request, one request per unique token across the import (#5809 — this used to pull the
// canManageSheetAccess-gated /permission-candidates once, which the server clamps to 50 people).
// Member-scoped: an unknown token fails the row (no egress).
async function resolveNativePersonImportValue(
  rawValue: string,
  currentField: MetaField,
  context?: ImportResolveContext,
): Promise<string[] | null> {
  const sheetId = workbench.activeSheetId.value
  const tokens = importPersonLookupTokens(rawValue)
  if (!tokens.length) return null
  const outcomes = await Promise.allSettled(
    tokens.map((token) => lookupNativePersonToken(sheetId, currentField.id, token, context?.signal)),
  )
  const resolved: string[] = []
  // Token order, not completion order, decides which failure a row reports.
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.status === 'rejected') throw outcome.reason
    const token = tokens[index]
    const result = outcome.value
    if (result.kind === 'ambiguous') throw new Error(isZh.value ? `匹配到多个人员："${token}"` : `Multiple people match "${token}"`)
    if (result.kind === 'too-broad') throw new Error(fmtImportPersonValueTooBroad(currentField.name, isZh.value))
    if (result.kind === 'match') pushUniqueIds(resolved, [result.id])
  }
  if (!resolved.length) return null
  if (currentField?.property?.limitSingleRecord !== false && resolved.length > 1) {
    throw new Error(isZh.value ? `人员字段只允许一个人员：${rawValue}` : `Person field only allows one person: ${rawValue}`)
  }
  return resolved
}

// #5809 — look-ahead for a native person column: queue the lookup of every unique token of the import
// (cached, bounded, dropped on cancel). Errors are left to the row that resolves the token.
function primeNativePersonImport(rawValues: string[], field: MetaField, context?: ImportResolveContext) {
  const sheetId = workbench.activeSheetId.value
  for (const rawValue of rawValues) {
    for (const token of importPersonLookupTokens(rawValue)) {
      void lookupNativePersonToken(sheetId, field.id, token, context?.signal).catch(() => undefined)
    }
  }
}

async function resolveLinkToken(field: MetaField, token: string): Promise<string[] | null> {
  const normalizedToken = normalizeImportLookupKey(token)
  if (!normalizedToken) return null
  let cacheForField = linkResolverCache.get(field.id)
  if (!cacheForField) {
    cacheForField = new Map()
    linkResolverCache.set(field.id, cacheForField)
  }
  const existing = cacheForField.get(normalizedToken)
  if (existing) return existing

  const promise = (async () => {
    const data = await workbench.client.listLinkOptions(field.id, {
      search: token,
      limit: 50,
      offset: 0,
    })
    const exact = [...(data.selected ?? []), ...(data.records ?? [])].filter((record) => {
      const recordId = normalizeImportLookupKey(record.id)
      const display = normalizeImportLookupKey(record.display ?? '')
      return recordId === normalizedToken || display === normalizedToken
    })
    const uniqueIds = [...new Set(exact.map((record) => record.id))]
    if (uniqueIds.length > 1) {
      throw new Error(`Multiple linked records match "${token}" for ${field.name}. Use a more specific value or repair it with the picker.`)
    }
    return uniqueIds.length ? uniqueIds : null
  })().catch((error) => {
    cacheForField?.delete(normalizedToken)
    throw error
  })

  cacheForField.set(normalizedToken, promise)
  return promise
}

async function resolveLinkedImportValue(rawValue: string, field: MetaField): Promise<string[] | null> {
  const tokens = extractImportTokens(rawValue)
  if (!tokens.length) return null
  const resolvedIds: string[] = []
  for (const token of tokens) {
    const matches = await resolveLinkToken(field, token)
    if (matches?.length) pushUniqueIds(resolvedIds, matches)
  }
  if (!resolvedIds.length) return null
  if (field.property?.limitSingleRecord === true && resolvedIds.length > 1) {
    throw new Error(`Linked field only allows one record: ${rawValue}`)
  }
  return resolvedIds
}

const propertyVisibleWorkbenchFields = computed(() => filterPropertyVisibleFields(workbench.fields.value))
const hierarchyParentFieldIds = computed(() =>
  workbench.views.value
    .filter((view) => view.type === 'hierarchy' && view.sheetId === workbench.activeSheetId.value)
    .map((view) => typeof view.config?.parentFieldId === 'string' ? view.config.parentFieldId.trim() : '')
    .filter((fieldId): fieldId is string => fieldId.length > 0),
)
const propertyVisibleGridFields = computed(() => filterPropertyVisibleFields(grid.fields.value))

const uploadAttachmentFn: MetaAttachmentUploadFn = async (file: File, context?: MetaAttachmentUploadContext) =>
  holdingHistory(() => workbench.client.uploadAttachment(file, {
    sheetId: workbench.activeSheetId.value || undefined,
    recordId: context?.recordId,
    fieldId: context?.fieldId,
  }))

const deleteAttachmentFn: MetaAttachmentDeleteFn = async (attachmentId: string, context?: MetaAttachmentUploadContext) =>
  holdingHistory(() => deleteAttachment(attachmentId, context))

// The drawer's own upload and delete. One that fails after the drawer moved to another record has nowhere to show
// it: the panel's error line belongs to the record shown, and the panel leaves it alone. The failure is toasted here
// instead, with the generic text (not the server's message, which can carry a file name), and passed on unchanged:
// the panel's own handling stays as it was, and the shown record's field alerts are not touched. While the record
// is still shown the panel shows the failure itself, and nothing is toasted.
async function reportingLateDrawerFailure<T>(
  recordId: string | undefined,
  label: 'cell.uploadFailed' | 'cell.removeFailed',
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write()
  } catch (error) {
    if (recordId && selectedRecordResolved.value?.id !== recordId) showError(metaCoreLabel(label, isZh.value))
    throw error
  }
}

const drawerUploadAttachmentFn: MetaAttachmentUploadFn = (file: File, context?: MetaAttachmentUploadContext) =>
  reportingLateDrawerFailure(context?.recordId, 'cell.uploadFailed', () => uploadAttachmentFn(file, context))

const drawerDeleteAttachmentFn: MetaAttachmentDeleteFn = (attachmentId: string, context?: MetaAttachmentUploadContext) =>
  reportingLateDrawerFailure(context?.recordId, 'cell.removeFailed', () => deleteAttachmentFn(attachmentId, context))

async function deleteAttachment(attachmentId: string, context?: MetaAttachmentUploadContext) {
  await workbench.client.deleteAttachment(attachmentId, context?.recordId)
  // The page's rows are reloaded at once: a save made meanwhile goes from the row the delete left.
  const reload = Promise.resolve(grid.loadViewData(grid.page.value.offset))
  reload.catch(() => undefined)
  // The record's drawer saves still out when the delete is answered (also those made after it was sent) went at the
  // version before it: the copy takes them (at their answers) before it takes the delete, which then moves it one
  // version on from theirs.
  await Promise.allSettled(context?.recordId ? drawerSavesOutOf(context.recordId) : [])
  // The deep-linked copy (the reload refreshes the page's rows only) takes the delete as the server does for the
  // record the delete names (the id out of its list, version + 1), also when the drawer has moved on: a
  // later patch of that record starts from it. The server moves the record only when its stored list holds the
  // attachment; one the copy's list does not hold (uploaded in a form and removed again before Save) leaves the copy
  // as it is, as the server leaves the record.
  const linked = deepLinkedRecord.value
  if (context?.recordId && context.fieldId && linked?.id === context.recordId) {
    const raw = linked.data[context.fieldId]
    const storedIds = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : []
    if (storedIds.includes(attachmentId)) {
      deepLinkedRecord.value = {
        ...linked,
        version: linked.version + 1,
        data: {
          ...linked.data,
          [context.fieldId]: storedIds.filter((id) => id !== attachmentId),
        },
      }
    }
    deepLinkedRecordAttachmentSummaries.value = {
      ...deepLinkedRecordAttachmentSummaries.value,
      [context.fieldId]: (deepLinkedRecordAttachmentSummaries.value[context.fieldId] ?? []).filter((item) => item.id !== attachmentId),
    }
  }
  await reload
}

async function loadCommentsForRecord(recordId: string) {
  if (!workbench.activeSheetId.value) return
  const denial = recordDenials.get(recordId)
  const scope = deepLinkedRecord.value?.id === recordId && deepLinkedRecordCommentsScope.value
    ? deepLinkedRecordCommentsScope.value
    : {
      targetType: 'meta_record',
      targetId: recordId,
      baseId: workbench.activeBaseId.value || null,
      sheetId: workbench.activeSheetId.value || null,
      viewId: workbench.activeViewId.value || null,
      recordId,
      containerType: 'meta_sheet',
      containerId: workbench.activeSheetId.value,
    }
  // #5795: no mention-roster preload here any more — the composer searches as the user types
  // (searchCommentMentions), so opening a thread issues no term-less candidate request.
  await commentsState.loadComments(scope)
  if (!workbenchAlive || denial !== recordDenials.get(recordId) || selectedRecordId.value !== recordId
    || !inspectorOpen.value || scope.containerId !== workbench.activeSheetId.value
    || commentsState.loading.value || commentsState.error.value) return
  if (pendingCommentRead && 'mentions' in pendingCommentRead) {
    const user = currentUserId.value
    const field = activeCommentFieldId.value
    if (commentsVisible.value && user && commentsState.comments.value.some(comment =>
      comment.mentions?.includes(user) && (!field || resolveCommentThreadFieldId(comment.id) === field),
    )) {
      pendingCommentRead = null
      await mentionInboxState.markRead({ spreadsheetId: scope.containerId })
    }
    return
  }
  const target = highlightedCommentId.value
  if (!target || !commentsState.comments.value.some(comment => comment.id === target)) return
  const fieldId = resolveCommentThreadFieldId(target)
  if (activeCommentFieldId.value && activeCommentFieldId.value !== fieldId) return
  if (!selectedCommentFieldId.value) selectedCommentFieldId.value = fieldId
  // The room acknowledgement can supersede the first read. Only consume a visible target once.
  if (pendingCommentRead?.id === target && commentsVisible.value) {
    pendingCommentRead = null
    await workbench.client.markCommentRead(target).catch(() => undefined)
    await commentInboxState.refreshUnreadCount().catch(() => undefined)
  }
}

function resolveCommentThreadFieldId(commentId: string): string | null {
  const commentsById = new Map(commentsState.comments.value.map((comment) => [comment.id, comment]))
  const visited = new Set<string>()
  let currentCommentId: string | null = commentId

  while (currentCommentId && !visited.has(currentCommentId)) {
    visited.add(currentCommentId)
    const comment = commentsById.get(currentCommentId)
    if (!comment) return null

    const fieldId = comment.targetFieldId ?? comment.fieldId ?? null
    if (fieldId) return fieldId

    currentCommentId = comment.parentId ?? null
  }

  return null
}

// #5795 — server-side @-mention search, handed to every mention editor the workbench hosts (comment
// composer via the inspector, rich-longText editors via the grid and the inspector's fields panel).
// The endpoint answers a term-less call with `requiresQuery` (the editors render "type to search")
// and caps every answer; 20 leaves headroom over the 6 rows an editor shows once already-picked
// people are excluded. Errors propagate: the editors treat a failed search as "no remote matches".
const COMMENT_MENTION_SEARCH_LIMIT = 20
const COMMENT_MENTION_REMEMBERED_MAX = 50

function rememberCommentMentionSuggestions(items: MetaCommentMentionSuggestion[]) {
  const seen = new Set<string>()
  commentMentionSuggestions.value = [...items, ...commentMentionSuggestions.value]
    .filter((item) => {
      if (seen.has(item.id)) return false
      seen.add(item.id)
      return true
    })
    .slice(0, COMMENT_MENTION_REMEMBERED_MAX)
}

async function searchCommentMentions(query: string): Promise<MetaCommentMentionSearchResult> {
  const sheetId = workbench.activeSheetId.value
  if (!sheetId) return { items: [], requiresQuery: false, hasMore: false }
  const result = await workbench.client.listCommentMentionSuggestions({
    spreadsheetId: sheetId,
    q: query,
    limit: COMMENT_MENTION_SEARCH_LIMIT,
  })
  // A sheet switch while the request was in flight: the answer belongs to the old sheet's editors.
  if (workbench.activeSheetId.value !== sheetId) return { items: [], requiresQuery: false, hasMore: false }
  if (result.items.length > 0) rememberCommentMentionSuggestions(result.items)
  return { items: result.items, requiresQuery: result.requiresQuery === true, hasMore: result.hasMore === true }
}

// Record inspector v3 (2026-09-05, PR-A §1.1, §3 PR-A file line "every selectRecord(...,
// { openComments: true }) caller"): rather than touching each such call site individually
// (onMentionPopoverSelect, onOpenRecordComments, onOpenGridFieldComments — all named in the
// design's own enumeration), the `openComments: true` transition is detected once, HERE, since
// every one of those callers already threads it through this single function. `select-record` from
// the grid (plain click/arrow navigation, `openComments` absent) is UNCHANGED — it still only moves
// the cursor (see `onSelectRecord` below), never this branch.
async function selectRecord(recordId: string, opts?: { openComments?: boolean; open?: boolean; opener?: HTMLElement | null; highlightCommentId?: string | null; markReadCommentId?: string | null; markMentionsRead?: boolean; targetFieldId?: string | null; discardConfirmed?: boolean; fromNotification?: { sameSheet: boolean } }) {
  if (recordViewDenied.value) return
  // Every move to another record (the drawer's previous / next, a duplicate, a new record, a deep link, the browser's
  // back / forward) commits the drawer's focused control first, and gives it the focus back after the move, or after
  // a declined discard prompt (the control still shows this record).
  const restoreDrawerFocus = recordId !== selectedRecordId.value ? releaseDrawerFocus() : null
  // `discardConfirmed`: the caller has run the discard check for this move already (`resolveDeepLink`, before it
  // replaces the deep-linked copy), so the prompt is not shown a second time.
  if (recordId !== selectedRecordId.value && !opts?.discardConfirmed && !confirmDiscardRecordChanges()) {
    void restoreDrawerFocus?.()
    return
  }
  // A selection that passed the discard prompt supersedes a pending bell lookup.
  if (!opts?.fromNotification) notificationNavigation += 1
  // A reply may have been started while the bell was fetching an off-page record.
  const keepCommentDraft = opts?.fromNotification?.sameSheet && recordId === selectedRecordId.value && hasCommentDraft.value
  selectedRecordId.value = recordId
  void restoreDrawerFocus?.()
  // `open` (from `openRecord`/`resolveDeepLink`) or `openComments` — set ONLY after the discard
  // guard above has already passed (not before calling this function): setting it earlier let a
  // DECLINED discard leave `inspectorOpen=true` with the navigation itself cancelled, opening the
  // panel on the PREVIOUS record instead of the one the user actually navigated away from. See
  // `openRecord`'s own comment for the two callers this fixes.
  if (opts?.open || opts?.openComments) {
    // Round 4 (2026-09-05, refuter P2 — stale opener): this is the ONLY place `inspectorOpen` flips
    // to true, so it is also the one place that can keep `inspectorOpenerEl` honest for every open
    // path. A caller that has an opener (`openRecord`, via `opts.opener` — possibly `null` when it
    // could not resolve one) always writes it, open or already-open alike, exactly as before. A
    // caller with NO opener (`resolveDeepLink`, the `openComments: true` click-through callers) on a
    // FRESH open (panel currently closed) resets it to `null`, so the inspector's own
    // pre-open-activeElement fallback runs instead of restoring focus to whatever element opened
    // some EARLIER, already-closed panel. `onCloseDrawer` clears it on close as well, but two close
    // paths bypass `onCloseDrawer` (the rail-drawer watcher and the `selectedRecordId → null`
    // force-close watcher, both below), so a close-side reset alone is not sufficient — this
    // open-side check covers those too. An opener-less call while the panel is ALREADY open (e.g. a
    // comment click-through on another row from inside an open panel) leaves the current open's
    // opener in place, unchanged from before.
    if (opts.opener !== undefined) inspectorOpenerEl.value = opts.opener
    else if (!inspectorOpen.value) inspectorOpenerEl.value = null
    inspectorOpen.value = true
  }
  if (keepCommentDraft) return loadCommentsForRecord(recordId)
  commentDraft.value = ''
  selectedCommentFieldId.value = opts?.openComments ? opts.targetFieldId ?? null : null
  selectedReplyCommentId.value = null
  selectedEditingCommentId.value = null
  highlightedCommentId.value = opts?.openComments ? opts.highlightCommentId ?? null : null
  pendingCommentRead = opts?.markReadCommentId ? { id: opts.markReadCommentId } : opts?.markMentionsRead ? { mentions: true } : null
  showComments.value = opts?.openComments === true
  // Comment fetch moved out of the general "cursor moved" path (P12, §1.1/§2 graft table): a
  // closed-panel `select-record` (arrowing/clicking through the grid with the inspector closed)
  // must make ZERO comment requests — pre-check (grep `commentsState`/`loadCommentsForRecord`
  // consumers) found the grid's OWN comment indicators read a separate, independent
  // `commentPresenceState` (useMultitableCommentPresence), never `commentsState`/
  // `loadCommentsForRecord`, so there is no closed-panel consumer of this fetch to preserve. Firing
  // it here, gated on the panel actually being open (this call's own `openComments: true` sets
  // `inspectorOpen` above before this check runs; OR `inspectorOpen` is already true from a prior
  // `openRecord`/deep-link open, which every such caller sets synchronously before invoking THIS
  // function), replaces the old unconditional fetch. "Follow while open" (arrowing through an
  // ALREADY-open panel) hits this same branch on every later `select-record`, since `inspectorOpen`
  // stays true until the panel is explicitly closed.
  if (inspectorOpen.value) {
    await loadCommentsForRecord(recordId)
  }
}

function onGridGoToPage(page: number) {
  notificationNavigation += 1
  grid.goToPage(page)
}

function onSelectRecord(recordId: string) {
  void selectRecord(recordId)
}

// Live cell-cursors: broadcast the local user's active cell to other collaborators on this sheet.
function onCellCursorFocus(payload: { recordId: string; fieldId: string }) {
  sheetPresenceState.setLocalCursor(payload.recordId, payload.fieldId)
}

function onMentionChipClick() {
  showMentionPopover.value = !showMentionPopover.value
}

async function onMentionPopoverSelect(payload: { rowId: string; fieldId: string | null; mentionedFieldIds: string[] }) {
  showMentionPopover.value = false
  await selectRecord(payload.rowId, { openComments: true, targetFieldId: payload.fieldId, markMentionsRead: true })
}

function onToggleSort(fieldId: string) {
  if (grid.filterInvalid?.value || toolbarViewSettingsLockedHint.value) return
  // The next step from the arrow the header shows.
  const ex = appliedSortRules.value.find((r) => r.fieldId === fieldId)
  if (!ex) grid.addSortRule({ fieldId, direction: 'asc' })
  else if (ex.direction === 'asc') grid.addSortRule({ fieldId, direction: 'desc' })
  else grid.removeSortRule(fieldId)
  grid.applySortFilter()
}

function onUpdateSort(index: number, rule: SortRule) {
  grid.sortRules.value[index] = rule; grid.sortFilterDirty.value = true
}

function onSearchTextUpdate(text: string) {
  searchText.value = text
  grid.setSearchQuery(text)
}

function onClearFilters() { grid.clearFilters(); grid.applySortFilter() }
function onSetConjunction(c: FilterConjunction) { grid.filterConjunction.value = c; grid.sortFilterDirty.value = true }

// An active realtime editor sends its changes directly, without a grid patch.
function captureRealtimeOwner() {
  const identity = grid.captureWriteIdentity()
  return () => {
    if (grid.isWriteIdentityCurrent(identity)) return true
    showError(metaCoreLabel('grid.errorSessionChanged', isZh.value))
    return false
  }
}

function beginRowEdit() {
  const identity = grid.captureWriteIdentity()
  if (grid.isWriteIdentityCurrent(identity)) return identity
  showError(metaCoreLabel('grid.errorSessionChanged', isZh.value))
  return null
}

async function onPatchCell(recordId: string, fieldId: string, value: unknown, version: number) {
  const writeIdentity = beginRowEdit()
  if (!writeIdentity) return
  if (!ensureCanEditRecord(recordId)) return
  // ADR §12.7 ①: a manual row's 图号 that other manual rows name as their parent asks first (only then is this awaited).
  if (manualRowCodeChangeChecked(recordId, fieldId, value) && !(await confirmManualRowDependents([recordId]))) return
  const failure = await grid.patchCell(recordId, fieldId, value, version, { writeIdentity })
  // A cell save that was not accepted is said to the user: the grid has put the stored value back,
  // and without a word the edit would only seem to have vanished. A version conflict has its banner
  // and needs no second notice; a save replaced by a newer one of the same cell is not a failure.
  if (!failure || failure === CELL_WRITE_SUPERSEDED) return
  if (failure.code !== 'SESSION_CHANGED' && !grid.isRowsIdentity(writeIdentity)) return
  if (resolvePatchFailureRoute(failure) === 'conflict') return
  showError(failure.message || metaCoreLabel('grid.errorPatchCell', isZh.value))
}
function beginRowViewOperation(recordId: string) {
  const writeIdentity = beginRowEdit()
  if (!writeIdentity) return null
  const generation = rowsOwnerGeneration.value
  const sheetId = workbench.activeSheetId.value || undefined
  const viewId = workbench.activeViewId.value || undefined
  const isCurrent = () => workbenchAlive
    && generation === rowsOwnerGeneration.value
    && grid.isWriteIdentityCurrent(writeIdentity)
    && (workbench.activeSheetId.value || undefined) === sheetId
    && (workbench.activeViewId.value || undefined) === viewId
  const isCurrentRefresh = () => isCurrent()
    && selectedRecordId.value === recordId
    && !grid.rows.value.some((row) => row.id === recordId)
  return { sheetId, viewId, isCurrent, isCurrentRefresh }
}

async function onTimelinePatchDates(payload: {
  recordId: string
  version: number
  startFieldId: string
  endFieldId: string
  startValue: string
  endValue: string
}) {
  const edit = beginRowViewOperation(payload.recordId)
  if (!edit) return
  if (!ensureCanEditRecord(payload.recordId)) return
  try {
    await workbench.client.patchRecords({
      sheetId: edit.sheetId,
      viewId: edit.viewId,
      changes: [
        { recordId: payload.recordId, fieldId: payload.startFieldId, value: payload.startValue, expectedVersion: payload.version },
        { recordId: payload.recordId, fieldId: payload.endFieldId, value: payload.endValue, expectedVersion: payload.version },
      ],
    })
    if (!edit.isCurrent()) return
    await grid.loadViewData(grid.page.value.offset)
    if (!edit.isCurrent()) return
    if (selectedRecordId.value === payload.recordId) {
      await resolveDeepLink(payload.recordId, { isCurrentRefresh: edit.isCurrentRefresh })
      if (!edit.isCurrent()) return
    }
    showSuccess(wb('toast.datesUpdated', isZh.value))
  } catch (error: any) {
    if (!edit.isCurrent()) return
    showError(error?.message ?? wb('toast.timelineDatesUpdateFailed', isZh.value))
  }
}
async function onHierarchyReparentRecord(payload: {
  recordId: string
  version: number
  parentFieldId: string
  parentRecordId: string | null
}) {
  const edit = beginRowViewOperation(payload.recordId)
  if (!edit) return
  if (!ensureCanEditRecord(payload.recordId)) return
  try {
    await workbench.client.patchRecords({
      sheetId: edit.sheetId,
      viewId: edit.viewId,
      changes: [
        {
          recordId: payload.recordId,
          fieldId: payload.parentFieldId,
          value: payload.parentRecordId ? [payload.parentRecordId] : [],
          expectedVersion: payload.version,
        },
      ],
    })
    if (!edit.isCurrent()) return
    await grid.loadViewData(grid.page.value.offset)
    if (!edit.isCurrent()) return
    if (selectedRecordId.value === payload.recordId) {
      await resolveDeepLink(payload.recordId, { isCurrentRefresh: edit.isCurrentRefresh })
      if (!edit.isCurrent()) return
    }
    showSuccess(wb('toast.hierarchyUpdated', isZh.value))
  } catch (error: any) {
    if (!edit.isCurrent()) return
    showError(error?.message ?? wb('toast.hierarchyParentUpdateFailed', isZh.value))
  }
}
// Toolbar 「+ 新建记录」 and the grid's inline row / footer entry. 客户反馈 2026-10-27 (R74): the new record used to
// land as an empty last row with the grid back on its first page, so a person scrolled to the bottom to fill it
// in. It now opens in the inspector; resolveDeepLink fetches it when it is not among the loaded rows.
async function onAddRecord() {
  if (!ensureCanCreateRecord()) return
  const generation = rowsOwnerGeneration.value
  const identity = grid.captureWriteIdentity()
  const navigation = rowsNavigation
  const selectedAtCreate = selectedRecordId.value
  const navigationAtCreate = notificationNavigation
  const sheetId = workbench.activeSheetId.value
  const sheetName = workbench.sheets.value.find(sheet => sheet.id === sheetId)?.name ?? sheetId
  const announce = () => showSuccess((sheetId === workbench.activeSheetId.value ? '' : fmtRowsPastedElsewhere(sheetName, isZh.value)) + fmtRowsPasted(1, isZh.value))
  const newRecordId = await grid.createRecord()
  if (generation !== rowsOwnerGeneration.value) {
    // The record exists but the page could not be read again: say so, or the user adds another one.
    if (newRecordId && grid.isWriteIdentityCurrent(identity)) announce()
    return
  }
  if (newRecordId) {
    // A user who has moved on keeps what is open there. When the new row does not open, say that it was added.
    const isCurrentOpen = () => navigation === rowsNavigation && selectedRecordId.value === selectedAtCreate
      && notificationNavigation === navigationAtCreate
    let opened = false
    const stop = watch(selectedRecordId, (id) => { if (id === newRecordId) opened = true }, { flush: 'sync' })
    try {
      await openSavedRow(newRecordId, { isCurrentOpen })
    } finally {
      stop()
    }
    if (!opened && grid.isWriteIdentityCurrent(identity)) announce()
    return
  }
  if (grid.error.value) showError(grid.error.value)
}
async function onKanbanCreateRecord(data: Record<string, unknown>) {
  if (!ensureCanCreateRecord()) return
  await grid.createRecord(data)
}
async function onDeleteRecord() {
  const writeIdentity = beginRowEdit()
  if (!writeIdentity) return
  if (!selectedRecordId.value) return
  if (!ensureCanDeleteRecord(selectedRecordId.value)) return
  const deletingId = selectedRecordId.value
  const seenVersion = drawerRecordById(deletingId)?.version
  // ADR §12.7 ①: deleting a manual row other manual rows name as their parent asks first.
  const manualIds = manualRowIdsForDependentsCheck([deletingId])
  if (manualIds.length > 0 && !(await confirmManualRowDependents(manualIds))) return
  if (!grid.isWriteIdentityCurrent(writeIdentity)) {
    showError(metaCoreLabel('grid.errorSessionChanged', isZh.value))
    return
  }
  if (selectedRecordId.value !== deletingId) return
  const deleted = await grid.deleteRecord(deletingId, seenVersion)
  if (!grid.isWriteIdentityCurrent(writeIdentity)) return
  if (deleted) {
    // Another record opened meanwhile stays, with its comment draft.
    if (selectedRecordId.value === deletingId) {
      selectedRecordId.value = null
      showComments.value = false
      commentDraft.value = ''
    }
    showSuccess(wb('toast.recordDeleted', isZh.value))
    return
  }
  if (grid.error.value) showError(grid.error.value)
  // Left at the version just refused, the record would be refused on every further try.
  // A page the user has asked for meanwhile is not replaced.
  if (pageRowFor(deletingId)) { if (!grid.loading.value) await grid.reloadCurrentPage() }
  else if (deepLinkedRecord.value?.id === deletingId) await refreshSelectedCopy(deletingId)
}

// Customer feedback 2026-10-27: /context sends `recordDuplicateBlocked` on a sheet whose rows the stock-preparation
// plugin maintains (the duplicate route answers 409 there). The drawer shows its 复制 entry disabled with this
// reason, and a stale emit is refused below with the same copy. Same fail-closed read: absent ⇒ unchanged.
const recordDuplicateBlocked = computed(() => capabilitySource.value?.recordDuplicateBlocked === true)
const recordDuplicateBlockedReason = computed(() => (
  recordDuplicateBlocked.value ? wb('notice.recordDuplicateBlocked', isZh.value) : null
))

const rowCopyPending = ref(false)

// Ordinary row duplication always confirms and retains the server's field and creation guards.
async function onDuplicateRecord(recordId?: string | null) {
  const sourceId = recordId ?? selectedRecordId.value
  if (!sourceId || rowCopyPending.value) return
  if (recordDuplicateBlocked.value) {
    showError(wb('notice.recordDuplicateBlocked', isZh.value))
    return
  }
  if (!ensureCanCreateRecord()) return
  const operation = beginRowViewOperation(sourceId)
  if (!operation) return
  if (!window.confirm(wb('confirm.duplicateRecord', isZh.value))) return
  const navigation = rowsNavigation
  const selectedAtCopy = selectedRecordId.value
  const navigationAtCopy = notificationNavigation
  const sheetName = workbench.sheets.value.find(sheet => sheet.id === operation.sheetId)?.name ?? operation.sheetId ?? ''
  rowCopyPending.value = true
  try {
    const generation = rowsOwnerGeneration.value
    const newRecordId = await grid.duplicateRecord(sourceId)
    if (generation !== rowsOwnerGeneration.value) return
    // As after a paste: a user who has moved on is told which sheet got the row, and keeps the record open there.
    const before = operation.sheetId === (workbench.activeSheetId.value || undefined) ? '' : fmtRowsPastedElsewhere(sheetName, isZh.value)
    if (newRecordId) {
      showSuccess(before + wb('toast.recordDuplicated', isZh.value))
      await openSavedRow(newRecordId, {
        isCurrentOpen: () => navigation === rowsNavigation && operation.isCurrent() && selectedRecordId.value === selectedAtCopy
          && notificationNavigation === navigationAtCopy,
      })
      return
    }
    if (grid.error.value) showError(before + grid.error.value)
  } finally {
    rowCopyPending.value = false
  }
}

// ── 人工补充行 B3 (ADR adr-stock-prep-manual-rows-20261030 §3.2–§3.4, §3.7, §8 B3) ─────────────────────────────────
//
// Every gate below reads `manualRowsBlock` (/context), never a row's `manualSupplement` mark alone (#6664 N2): the mark
// says WHICH row is a manual row; only the block says the sheet is P_reg, its state, and that this actor may act. The
// block's id lists are sheet-level and are narrowed by the actor's field permissions here (utils/manual-rows.ts, N5).
// While the active sheet's /context is still on its way (`capabilitiesStale`) no manual-row control is offered.

const manualRowsNotice = computed(() => (manualRowsBlock.value ? manualRowsNoticeOf(manualRowsBlock.value) : null))
// The note above the table (the R68 note's place): only for an actor who could create (a reader lost nothing).
const manualRowsBannerVisible = computed(() => manualRowsBlock.value !== null && caps.canCreateRecord.value && !capabilitiesStale.value)
// 「新增人工补充行」 (toolbar / inline row / footer, in the generic entries' places) and 「复制为新行」: state `allowed`
// only (ADR §3.1).
const manualRowsCreateAvailable = computed(() => (
  caps.canCreateRecord.value && !capabilitiesStale.value && manualRowsCreateEnabled(manualRowsBlock.value)
))

const rowCopyRoute = computed(() => {
  if (capabilitiesStale.value || recordViewDenied.value) return null
  if (manualRowsCreateAvailable.value) return 'manual'
  return canCreateRecordByHand.value && !recordDuplicateBlocked.value ? 'duplicate' : null
})
// While a copy is running no second one is offered; the checkbox column (rowCopyRoute) stays.
const gridCopyRoute = computed(() => rowCopyPending.value ? null : rowCopyRoute.value)

function onCopyAsNewRow(recordId: string) {
  if (manualRowDialog.value.visible) return
  if (gridCopyRoute.value === 'manual') return onManualCopyRecord(recordId, copiedForNewRow(recordId))
  if (gridCopyRoute.value === 'duplicate') return onDuplicateRecord(recordId)
}

// ── Row clipboard: 「复制此行」 / 「粘贴为新行」 ────────────────────────────────────────────────────────────────────
// Holds record ids, not values: a paste asks the server to copy each source row through the same routes as
// 「复制为新行」, so field permissions, the PLM lock and the manual-row whitelist stay the server's decision, and it
// needs no system clipboard read (absent on a plain-HTTP deployment). It belongs to one sheet and one session; it
// survives a view switch. The source rows are read when pasted.
const PASTE_ROWS_LIMIT = 100
type CopiedRows = {
  sheetId: string; identity: ReturnType<typeof grid.captureWriteIdentity>; recordIds: string[]
  /** 备料: each row's parent as it stood when copied; the server refuses the copy if it has changed or cannot come along. */
  parents: Map<string, CopiedParent>
}
const rowClipboard = shallowRef<CopiedRows | null>(null)
watch(rowsOwnerGeneration, () => { rowClipboard.value = null })
const pasteRowCount = computed(() => (
  rowClipboard.value && rowClipboard.value.sheetId === workbench.activeSheetId.value ? rowClipboard.value.recordIds.length : 0
))

type CopiedParent = { expectedVersion: number; expectedParent?: ManualRowDestination | null }
/**
 * What this user sees of the row's parent now. The version tells the server whether the row changed since; the parent
 * (null: both cells are empty) is named where the page shows it, so that a changed row whose parent is still the same
 * can be copied.
 */
function copiedParentOf(recordId: string): CopiedParent | undefined {
  const version = drawerRecordById(recordId)?.version
  if (version === undefined) return undefined
  const { sibling } = manualRowMenuApplicability(recordId)
  if (sibling.applicable) return { expectedVersion: version, expectedParent: sibling.parent }
  const ids = manualRowParentFieldIds.value
  const row = pageRowFor(recordId)
  const none = manualShortcutsAvailable.value && ids && row
    && [ids.code, ids.name].every(id => effectiveFieldPermissions.value[id]?.visible !== false && !String(row.data[id] ?? '').trim())
  return none ? { expectedVersion: version, expectedParent: null } : { expectedVersion: version }
}

/**
 * For 「复制为新行」 and paste. A parent without a 图号 is not named: a restored row keeps its name but no longer its link,
 * and the server refuses a named parent it cannot link. An unchanged row still brings a parent it is linked to.
 */
function copiedForNewRow(recordId: string): CopiedParent | undefined {
  const copied = copiedParentOf(recordId)
  return copied?.expectedParent?.code.trim() === '' ? { expectedVersion: copied.expectedVersion } : copied
}

// Any move to another sheet or view ends a running paste, also when the user has come back since.
let rowsNavigation = 0
watch([() => workbench.activeSheetId.value, () => workbench.activeViewId.value], () => { rowsNavigation++ }, { flush: 'sync' })
// The record open in the drawer belongs to the sheet left: shown on, it could still be deleted from the next one. So
// could one whose read is answered after the move, also when the user has come back since.
let sheetsLeft = 0
let rowsLeft: MetaRecord[] | null = null
watch(() => workbench.activeSheetId.value, (_sheetId, previous) => {
  if (!previous) return
  sheetsLeft++
  rowsLeft = grid.rows.value
  contextMove.value = false
  standaloneFormLoadVersion++
  selectedRecordId.value = null
  clearDeepLinkedRecordState()
  showComments.value = false
  resetCommentInteractionState()
}, { flush: 'sync' })

function takeRows(recordIds: string[]): CopiedRows | null {
  const sheetId = workbench.activeSheetId.value
  if (!sheetId || !recordIds.length) return null
  const parents = new Map(recordIds.flatMap((id) => {
    const parent = copiedForNewRow(id)
    return parent ? [[id, parent] as const] : []
  }))
  return { sheetId, identity: grid.captureWriteIdentity(), recordIds: [...recordIds], parents }
}

function onCopyRows(recordIds: string[]) {
  rowClipboard.value = takeRows(recordIds)
}

/** 「复制为新行（N 行）」 on the checked rows: copy and paste in one step. Rows waiting from an earlier copy stay. */
async function onCopyAsNewRows(recordIds: string[]) {
  const rows = takeRows(recordIds)
  if (rows) await addCopiedRows(rows, true)
}

async function onPasteRows(source: 'menu' | 'keyboard') {
  const clip = rowClipboard.value
  // Copying a row and then choosing 「粘贴为新行（1 行）」 is explicit already. Several rows, or a shortcut, ask first.
  if (clip) await addCopiedRows(clip, clip.recordIds.length > 1 || source === 'keyboard')
}

async function addCopiedRows(clip: CopiedRows, ask: boolean) {
  const route = gridCopyRoute.value
  if (clip.sheetId !== workbench.activeSheetId.value || !route || manualRowDialog.value.visible) return
  if (!grid.isWriteIdentityCurrent(clip.identity)) {
    rowClipboard.value = null
    return showError(metaCoreLabel('grid.errorSessionChanged', isZh.value))
  }
  if (clip.recordIds.length > PASTE_ROWS_LIMIT) return showError(fmtPasteRowsLimit(PASTE_ROWS_LIMIT, isZh.value))
  const operation = beginRowViewOperation(clip.recordIds[0])
  if (!operation) return
  const navigation = rowsNavigation
  const isCurrent = () => navigation === rowsNavigation && operation.isCurrent()
  const selectedAtPaste = selectedRecordId.value
  const navigationAtPaste = notificationNavigation
  const isCurrentOpen = () => isCurrent() && selectedRecordId.value === selectedAtPaste && notificationNavigation === navigationAtPaste
  const isSameUser = () => workbenchAlive && grid.isWriteIdentityCurrent(clip.identity)
  const assertSession = () => {
    if (!grid.isWriteIdentityCurrent(clip.identity)) throw new Error(metaCoreLabel('grid.errorSessionChanged', isZh.value))
  }
  if (ask && !window.confirm(fmtPasteRowsConfirm(clip.recordIds.length, route === 'manual', isZh.value))) return
  rowCopyPending.value = true
  // Read now: after a move to another base its sheets replace this list.
  const sheetName = workbench.sheets.value.find(sheet => sheet.id === clip.sheetId)?.name ?? clip.sheetId
  const params = { sheetId: clip.sheetId }
  const failed: string[] = []
  const created: string[] = []
  let done = 0
  let unknown = 0
  let reason: string | null = null
  let rest = [...clip.recordIds]
  try {
    // In order, one at a time, so the new rows keep the copied order.
    while (rest.length && isCurrent()) {
      const [id, ...later] = rest
      rest = later
      try {
        const { record } = route === 'manual'
          ? await workbench.client.copyAsManualRow(id, { ...params, ...clip.parents.get(id) }, assertSession)
          : await workbench.client.duplicateRecord(id, params, assertSession)
        done++
        if (record?.id) created.push(record.id)
      } catch (error: any) {
        // Such a row must be copied again, so that is said before the reason of any other row.
        if (error?.code === 'STALE_MANUAL_ROW_PARENT') reason = manualRowLabel('parent.changed', isZh.value)
        else reason ??= error?.message ?? wb('toast.pasteRowsFailed', isZh.value)
        // The server refused this row (gone, no permission, invalid): the others are still worth adding.
        if (isWriteRefused(error)) failed.push(id)
        else {
          // No clear answer: the row may have been added. It is not offered again, and the rest waits for the user.
          unknown = 1
          break
        }
      }
    }
  } finally {
    rowCopyPending.value = false
  }
  if (!isSameUser()) return
  // Only rows known not to be added wait for 「粘贴为新行」, so pasting again adds none twice. The one-step command never
  // puts rows there: the system clipboard would hold the text of others.
  const left = [...failed, ...rest]
  if (rowClipboard.value === clip) {
    if (left.length) rowClipboard.value = { ...clip, recordIds: left }
    else if (unknown) rowClipboard.value = null
  }
  const report = left.length || unknown ? fmtRowsPastePartial(done, left.length, unknown, reason, isZh.value) : null
  // The user may be on another sheet by now: name the one that received the rows.
  const before = clip.sheetId === workbench.activeSheetId.value ? '' : fmtRowsPastedElsewhere(sheetName, isZh.value)
  // Said before the refresh, which can wait on a slow page: a user who sees no result may paste again.
  if (report) showError(before + report)
  else showSuccess(before + fmtRowsPasted(done, isZh.value))
  if (done || unknown) await refreshAfterPaste(operation.isCurrent)
  if (report || !isSameUser()) return
  if (created.length === 1 && isCurrentOpen()) await openSavedRow(created[0], { isCurrentOpen })
}

/** Also after leaving and coming back: the page shown may have been read before the rows were added. */
async function refreshAfterPaste(isCurrent: () => boolean) {
  // A page the user has just asked for arrives first; reading the old one now would replace it.
  await gridLoadSettled()
  if (isCurrent()) await grid.loadViewData(grid.page.value.offset)
}

async function gridLoadSettled() {
  if (!grid.loading.value) return
  await new Promise<void>((resolve) => {
    const stop = watch(grid.loading, (loading) => { if (!loading) { stop(); resolve() } }, { flush: 'sync' })
  })
}

async function onDeleteMenuRows(recordIds: string[], selected = recordIds.length) {
  if (!recordIds.length || !window.confirm(fmtDeleteRowsConfirm(recordIds.length, isZh.value, selected))) return
  await onBulkDelete(recordIds)
}
// Editing the six fillable cells of a manual row: allowed / disabled, or an archived project / the deployment switch.
const manualRowsEditGate = computed(() => (
  caps.canEditRecord.value && !capabilitiesStale.value && manualRowsEditEnabled(manualRowsBlock.value)
))
const manualRowEditableFieldIds = computed(() => (
  manualRowsEditGate.value
    ? resolveManualRowEditableFieldIds(manualRowsBlock.value, grid.fields.value, effectiveFieldPermissions.value)
    : []
))
// The page's manual rows whose fillable cells the grid opens as editors (empty unless the block allows editing).
const manualRowRecordIdsInGrid = computed(() => {
  if (!manualRowsEditGate.value || manualRowEditableFieldIds.value.length === 0) return []
  return Object.entries(grid.rowActionOverrides.value ?? {})
    .filter(([, actions]) => isManualSupplementMarked(actions))
    .map(([recordId]) => recordId)
})

function isManualRowRecord(recordId: string): boolean {
  if (isManualSupplementMarked(grid.rowActionOverrides.value?.[recordId])) return true
  return deepLinkedRecord.value?.id === recordId && isManualSupplementMarked(deepLinkedRecordRowActions.value)
}

/** The grid's route choice (patchCell / undo / redo / conflict retry): PATCH …/manual-fields or null for /patch. */
function resolveManualCellWrite(recordId: string, fieldId: string): ManualCellWrite | null {
  const block = manualRowsBlock.value
  if (!block || !manualRowsEditGate.value) return null
  if (!manualRowEditableFieldIds.value.includes(fieldId) || !isManualRowRecord(recordId)) return null
  return { required: block.requiredFieldIds.includes(fieldId) }
}

// The drawer's field permissions: on a manual row the fillable columns this actor may edit lose the lock's read-only
// (and only those; the panel's own canEdit / row-action checks still apply). Its patch then routes like the grid's.
const inspectorFieldPermissions = computed<Record<string, MetaFieldPermission>>(() => {
  const base = effectiveFieldPermissions.value
  const recordId = selectedRecordId.value
  if (!recordId || manualRowEditableFieldIds.value.length === 0 || !isManualRowRecord(recordId)) return base
  const lifted: Record<string, MetaFieldPermission> = { ...base }
  for (const fieldId of manualRowEditableFieldIds.value) lifted[fieldId] = { visible: base[fieldId]?.visible ?? true, readOnly: false }
  return lifted
})

const viewHiddenFieldIds = computed(() => new Set([...(grid.hiddenFieldIds.value ?? []), ...(workbench.activeView.value?.hiddenFieldIds ?? [])]))
// 新增人工补充行 (ADR §8 B3.3): the dialog's columns = the block's dialog / required ids ∩ the actor's field permissions;
// a column the current VIEW hides is still offered (the host folds view-hidden ids into `visible`, utils/manual-rows.ts).
const manualRowDialogPlan = computed(() => resolveManualRowDialogPlan(
  manualRowsBlock.value,
  grid.fields.value.length > 0 ? grid.fields.value : workbench.fields.value,
  effectiveFieldPermissions.value,
  viewHiddenFieldIds.value,
))
type ManualRowPreview = {
  isCurrent: () => boolean
  status: 'loading' | 'ready' | 'empty' | 'failed'
  values?: Record<string, unknown>
}
const manualRowDialog = ref<{
  /** Who opened it: a draft is never saved as the next user. */
  identity?: ReturnType<typeof grid.captureWriteIdentity>
  visible: boolean
  submitting: boolean
  error: string | null
  fieldErrors: Record<string, string>
  /** `destination` is the component's own pair, read again before the save; `shown` is what the dialog names and sends. */
  parent?: { sheetId: string; recordId: string; destination: ManualRowDestination; shown: ManualRowDestination }
  preview?: ManualRowPreview
  canRestorePrefillFocus?: () => boolean
}>({
  visible: false, submitting: false, error: null, fieldErrors: {},
})
const manualRowPrefillAvailable = computed(() => gridCopyRoute.value === 'manual'
  && !manualRowDialog.value.visible && manualRowDialogPlan.value.fields.length > 0
  && manualRowDialogPlan.value.blockedRequiredCount === 0)

watch(() => manualRowDialog.value.preview?.isCurrent(), (current) => {
  if (current === false) resetManualRowDialog()
}, { flush: 'sync' })

function manualRowsUnavailableToast(): void {
  const block = manualRowsBlock.value
  showError(block ? manualRowLabel(manualRowsCreateRefusalKey(block), isZh.value) : wb('toast.recordCreateBlocked', isZh.value))
}

function openManualRowDialog(): void {
  if (prefilledManualRowSaving.value) return
  if (!manualRowsCreateAvailable.value) return manualRowsUnavailableToast()
  const identity = beginRowEdit()
  if (!identity) return
  manualRowDialog.value = { identity, visible: true, submitting: false, error: null, fieldErrors: {} }
}

function resetManualRowDialog(): void {
  manualRowDialog.value = { visible: false, submitting: false, error: null, fieldErrors: {} }
}

function closeManualRowDialog(): void {
  if (manualRowDialog.value.submitting) return
  resetManualRowDialog()
}

async function onPrefillManualRow(recordId: string): Promise<void> {
  if (!manualRowPrefillAvailable.value) return
  const operation = beginRowViewOperation(recordId)
  if (!operation?.sheetId) return
  const isCurrent = () => operation.isCurrent() && manualRowsCreateAvailable.value && !recordViewDenied.value
  const isActive = () => manualRowDialog.value.preview?.isCurrent === isCurrent && isCurrent()
  const selectionAtOpen = selectedRecordId.value
  manualRowDialog.value = {
    identity: grid.captureWriteIdentity(), visible: true, submitting: false, error: null, fieldErrors: {},
    preview: { status: 'loading', isCurrent },
    canRestorePrefillFocus: () => isCurrent() && selectedRecordId.value === selectionAtOpen,
  }
  try {
    const { data } = await workbench.client.getManualRowCopyPreview(operation.sheetId, recordId)
    if (!isActive()) return
    const allowed = new Set(manualRowsBlock.value?.editableFieldIds)
    const values: Record<string, unknown> = {}
    for (const { field } of manualRowDialogPlan.value.fields) {
      if (!allowed.has(field.id) || !Object.hasOwn(data, field.id)) continue
      const value = data[field.id]
      if (!isBlankManualRowValue(value)) values[field.id] = value
    }
    manualRowDialog.value.preview = { isCurrent, values, status: Object.keys(values).length ? 'ready' : 'empty' }
  } catch {
    if (isActive()) manualRowDialog.value.preview = { isCurrent, status: 'failed' }
  }
}

async function onManualRowDialogSubmit(data: Record<string, unknown>, parentRef?: MetaManualParentRef): Promise<void> {
  if (!manualRowDialog.value.visible || manualRowDialog.value.submitting) return
  if (!grid.isWriteIdentityCurrent(manualRowDialog.value.identity ?? null)) {
    resetManualRowDialog()
    return showError(metaCoreLabel('grid.errorSessionChanged', isZh.value))
  }
  const sheetId = workbench.activeSheetId.value
  if (!sheetId || !manualRowsCreateAvailable.value) return manualRowsUnavailableToast()
  const preview = manualRowDialog.value.preview
  if (preview && (preview.status === 'loading' || !preview.isCurrent())) return
  const isActive = () => !preview || (manualRowDialog.value.preview?.isCurrent === preview.isCurrent && preview.isCurrent())
  const parent = manualRowDialog.value.parent
  if (parent) {
    // The dialog names its parent row by id. Re-read that row: a selection moved meanwhile changes nothing.
    const current = manualDestinationOf(parent.recordId, manualRowComponentFieldIds.value)
    if (!current || parent.sheetId !== sheetId
      || current.code !== parent.destination.code || current.name !== parent.destination.name) {
      manualRowDialog.value.error = manualRowLabel('parent.selectComponent', isZh.value)
      return
    }
  }
  manualRowDialog.value = { ...manualRowDialog.value, submitting: true, error: null, fieldErrors: {} }
  const selectionAtSave = selectedRecordId.value
  const navigationAtSave = notificationNavigation
  const selectionUnchanged = () => selectedRecordId.value === selectionAtSave
    && notificationNavigation === navigationAtSave
  let record: MetaRecord
  try {
    const result = parentRef ? await workbench.client.createManualRow(sheetId, data, parentRef) : await workbench.client.createManualRow(sheetId, data)
    record = result.record
  } catch (error: any) {
    if (!isActive()) return
    // No clear refusal: the row may have been added, and saving again would add it twice.
    const uncertain = !isWriteRefused(error)
    manualRowDialog.value = {
      ...manualRowDialog.value,
      submitting: false,
      error: `${uncertain ? `${manualRowLabel('dialog.unconfirmed', isZh.value)} ` : ''}${error?.message ?? manualRowLabel('dialog.failed', isZh.value)}`,
      fieldErrors: error?.fieldErrors && typeof error.fieldErrors === 'object' ? { ...error.fieldErrors } : {},
    }
    if (uncertain) void grid.loadViewData(grid.page.value.offset)
    return
  }
  if (!isActive()) return
  showSuccess(manualRowLabel('toast.created', isZh.value))
  resetManualRowDialog()
  // Refresh even if navigation fails and the user stays here. The grid drops a late page for a different view.
  await grid.loadViewData(grid.page.value.offset)
  if (!record?.id) return
  await openSavedRow(record.id, {
    isCurrentOpen: () => sheetId === workbench.activeSheetId.value && (!preview || preview.isCurrent())
      && !manualRowDialog.value.visible && selectionUnchanged(),
  })
}

// 复制为新行 (ADR §3.3): any row of the sheet is a source; the server picks the columns (whitelist) and stamps the new
// row's own key, 项目号 and 有效. Asks first — like 复制, it adds a row to this sheet.
async function onInspectorManualCopy(): Promise<void> {
  await onManualCopyRecord(selectedRecordId.value, selectedRecordId.value ? copiedForNewRow(selectedRecordId.value) : undefined)
}

async function onManualCopyRecord(recordId?: string | null, copied?: CopiedParent): Promise<void> {
  const sourceId = recordId ?? selectedRecordId.value
  if (!sourceId) return
  if (!manualRowsCreateAvailable.value) return manualRowsUnavailableToast()
  if (rowCopyPending.value) return
  const operation = beginRowViewOperation(sourceId)
  if (!operation) return
  const question = manualRowLabel('confirm.copy', isZh.value)
  if (!window.confirm(copied?.expectedParent ? `${manualRowDestinationText(copied.expectedParent, isZh.value)}\n${question}` : question)) return
  const selectedAtCopy = selectedRecordId.value
  const navigationAtCopy = notificationNavigation
  rowCopyPending.value = true
  try {
    const { record } = await workbench.client.copyAsManualRow(sourceId, {
      sheetId: operation.sheetId,
      ...copied,
    })
    if (!operation.isCurrent()) return
    showSuccess(manualRowLabel('toast.copied', isZh.value))
    await grid.loadViewData(grid.page.value.offset)
    if (record?.id) await openSavedRow(record.id, {
      isCurrentOpen: () => operation.isCurrent() && selectedRecordId.value === selectedAtCopy
        && notificationNavigation === navigationAtCopy,
    })
  } catch (error: any) {
    if (!operation.isCurrent()) return
    showError(error?.code === 'STALE_MANUAL_ROW_PARENT'
      // Only a sibling copy names a parent without a 图号. Refreshing does not bring a lost link back.
      ? manualRowLabel(copied?.expectedParent?.code.trim() === '' ? 'parent.unlinked' : 'parent.changed', isZh.value)
      : `${isWriteRefused(error) ? '' : `${metaCoreLabel('grid.copyUnconfirmed', isZh.value)} `}${error?.message ?? manualRowLabel('toast.copyFailed', isZh.value)}`)
  } finally {
    rowCopyPending.value = false
  }
}

// ── 人工补充行的父组件 (ADR §12.2 / §12.6 / §12.7 ①, slice P2) ────────────────────────────────────────────────────────
//
// /context names the pair (`parentFieldIds`) only where a manual-row route accepts it AND this actor may write both
// columns (rule P7); absent ⇒ no picker in the 新增 dialog and no 「修改父组件」 in the drawer. The pair is never a grid
// cell editor (it is not in `editableFieldIds`; resolveManualRowEditableFieldIds drops it besides). The grid's row
// menu offers 「复制为同级人工行」 / 「在此组件下新增子件」 under the same condition. A row that cannot take one stays in the menu, disabled, with the reason. 复制为新行 needs nothing here: the server carries the pair (OQ-P1).
const manualRowParentFieldIds = computed(() => (capabilitiesStale.value ? null : manualRowsBlock.value?.parentFieldIds ?? null))
// The row's own 图号 column (`componentCodeFieldId`): the manual-rows block names it beside the pair, and only to an
// actor who may READ it. The client-side self-parent check (P5) compares with this column; without it the check is
// skipped in the 新增 dialog (the server still refuses a self-parent, and a new row may still be given a parent) and
// the drawer offers no 「修改父组件」 — PATCH …/manual-fields would refuse that actor's change of the pair (403).
const manualRowCodeFieldId = computed(() =>
  (manualRowParentFieldIds.value ? manualRowsBlock.value?.componentCodeFieldId ?? null : null))
const manualShortcutsAvailable = computed(() => manualRowsCreateAvailable.value && activeViewType.value === 'grid'
  && !!manualRowParentFieldIds.value)
const manualRowComponentFieldIds = computed(() => {
  const code = manualRowCodeFieldId.value
  const name = manualRowsBlock.value?.componentNameFieldId
  return code && name ? { code, name } : null
})

/** Read from the row the menu was opened on, never from the selection: the two can be different rows. */
function manualDestinationOf(recordId: string, ids: MetaManualRowParentFieldIds | null): ManualRowDestination | null {
  const row = pageRowFor(recordId)
  if (!manualShortcutsAvailable.value || !row || !ids) return null
  // A column hidden by the view only is still in the row and still the user's to read (as in `manualRowDialogPlan`).
  if ([ids.name, ids.code].some((id) => effectiveFieldPermissions.value[id]?.visible === false && !viewHiddenFieldIds.value.has(id))) return null
  const existing = manualRowDestination(row.data, ids)
  if (existing) {
    if (ids === manualRowComponentFieldIds.value && isManualRowRecord(row.id) && manualRowsBlock.value?.stableParentOptions && existing.name?.trim()) {
      return { ...existing, recordId: row.id }
    }
    return existing
  }
  if (!isManualRowRecord(row.id) || !manualRowsBlock.value?.stableParentOptions) return null
  const name = row.data[ids.name]
  if (typeof name !== 'string' || !name.trim() || String(row.data[ids.code] ?? '').trim()) return null
  if (ids === manualRowComponentFieldIds.value) return manualRowsBlock.value.allowUnnumberedParents ? { code: '', name, recordId: row.id } : null
  return { code: '', name }
}

type ManualSiblingDecision =
  | { applicable: true; rowId: string; parent: ManualRowDestination }
  | { applicable: false; reason: string }
type ManualChildDecision =
  | { applicable: true; sheetId: string; destination: ManualRowDestination }
  | { applicable: false; reason: string }

/** Whether this row can take the two manual commands, and why not. The menu and the click handlers both call it. */
function manualRowMenuApplicability(recordId: string): { sibling: ManualSiblingDecision; child: ManualChildDecision } {
  const row = pageRowFor(recordId)
  const parent = manualDestinationOf(recordId, manualRowParentFieldIds.value)
  let sibling: ManualSiblingDecision
  if (!row || !parent || (manualRowCodeFieldId.value && isManualRowSelfParent(parent.code, row.data[manualRowCodeFieldId.value]))) {
    sibling = { applicable: false, reason: manualRowLabel('reason.menuSibling', isZh.value) }
  } else {
    sibling = { applicable: true, rowId: row.id, parent }
  }
  const destination = manualDestinationOf(recordId, manualRowComponentFieldIds.value)
  const sheetId = workbench.activeSheetId.value
  const child: ManualChildDecision = !destination || !sheetId
    ? { applicable: false, reason: manualRowLabel('reason.menuChild', isZh.value) }
    : { applicable: true, sheetId, destination }
  return { sibling, child }
}

function onAddManualChild(recordId: string): void {
  if (!manualRowsCreateAvailable.value) return manualRowsUnavailableToast()
  const decision = manualRowMenuApplicability(recordId).child
  if (!decision.applicable) return showError(manualRowLabel('parent.selectComponent', isZh.value))
  openManualRowDialog()
  const { sheetId, destination } = decision
  manualRowDialog.value.parent = { sheetId, recordId, destination, shown: destination }
  // A manual component's name is never split, and the server compares it with a linked parent's.
  if (!isManualRowRecord(recordId)) void showUnsplitParentName(manualRowDialog.value.parent, manualRowDialog.value.identity ?? null)
}

/**
 * Never holds the dialog up. A late answer reaches only the `parent` it was asked for, which a closed dialog has dropped,
 * and only the user it was fetched for.
 */
async function showUnsplitParentName(
  parent: NonNullable<typeof manualRowDialog.value.parent>, identity: ReturnType<typeof grid.captureWriteIdentity> | null,
): Promise<void> {
  const { sheetId, recordId, destination } = parent
  try {
    const options = await workbench.client.listManualRowParentOptions(sheetId, { component: recordId, limit: 1 })
    if (manualRowDialog.value.submitting || workbench.activeSheetId.value !== sheetId || !grid.isWriteIdentityCurrent(identity)) return
    parent.shown = { ...destination, name: manualChildParentName(options, destination) }
  } catch { /* The component's own name stays. */ }
}

async function onManualSiblingCopy(recordId: string): Promise<void> {
  if (!manualRowsCreateAvailable.value) return manualRowsUnavailableToast()
  const decision = manualRowMenuApplicability(recordId).sibling
  if (!decision.applicable) return showError(manualRowLabel('parent.selectChild', isZh.value))
  await onManualCopyRecord(decision.rowId, copiedParentOf(decision.rowId))
}

// The 图号 change warning (ADR §12.7 ①) protects OTHER rows, so it is asked of anyone who edits a manual row's 图号 —
// also an actor who may not write the pair (no `parentFieldIds`, hence no `componentCodeFieldId`). For them the same
// physical column comes from the BOM-relations block of the sheet (sent only to an actor who can read it). Without
// either id no warning is asked; the edit itself is the server's to judge.
const manualRowDependentsCodeFieldId = computed(() =>
  manualRowCodeFieldId.value ?? bomRelationsBlock.value?.componentCodeFieldId ?? null)

async function numberManualParent(parent: ManualRowDestination, code: string): Promise<void> {
  const ids = manualRowParentFieldIds.value
  const sheetId = workbench.activeSheetId.value
  if (!sheetId || !ids || !parent.parentId || !parent.childRecordId || !parent.name || !manualRowsEditGate.value) {
    throw new Error(manualRowLabel('parent.edit.failed', isZh.value))
  }
  await workbench.client.patchManualRowFields(parent.childRecordId, {
    sheetId, numberParentId: parent.parentId,
    data: { [ids.code]: code, [ids.name]: parent.name },
  })
  await grid.loadViewData(grid.page.value.offset)
}

function searchManualRowParentOptions(q: string): Promise<unknown> {
  const sheetId = workbench.activeSheetId.value
  if (!sheetId) return Promise.resolve({ items: [], truncated: false })
  return workbench.client.listManualRowParentOptions(sheetId, q ? { q } : undefined)
}

// The drawer's 「修改父组件」: a manual row, on a sheet whose /context names the pair, for an actor who may edit it.
const inspectorManualParent = computed<{ code: string | null; name: string | null } | null>(() => {
  const ids = manualRowParentFieldIds.value
  const record = selectedRecordResolved.value
  // No `componentCodeFieldId` beside the pair = this actor cannot read the row's own 图号, and the edit route refuses
  // their change of an existing row's parent (rule P5 would compare with that cell): nothing to offer.
  if (!ids || !manualRowCodeFieldId.value || !record || !manualRowsEditGate.value || !isManualRowRecord(record.id)) return null
  return { code: manualRowParentCellText(record.data[ids.code]), name: manualRowParentCellText(record.data[ids.name]) }
})

const manualParentDialog = ref<{
  visible: boolean
  submitting: boolean
  error: string | null
  recordId: string | null
  current: { code: string | null; name: string | null }
  ownCode: unknown
}>({ visible: false, submitting: false, error: null, recordId: null, current: { code: null, name: null }, ownCode: null })

function openManualParentDialog(): void {
  const record = selectedRecordResolved.value
  const current = inspectorManualParent.value
  if (!record || !current || !ensureCanEditRecord(record.id)) return
  const codeFieldId = manualRowCodeFieldId.value
  if (!codeFieldId) return
  manualParentDialog.value = {
    visible: true, submitting: false, error: null, recordId: record.id, current,
    ownCode: record.data[codeFieldId] ?? null,
  }
}

function closeManualParentDialog(): void {
  if (manualParentDialog.value.submitting) return
  manualParentDialog.value = { ...manualParentDialog.value, visible: false, error: null, recordId: null }
}

// Both columns through PATCH …/manual-fields with the row's version, after the drawer's own saves of the row (their
// versions first); then the row is read again. Not in the grid's undo history (ADR §12.7 ④).
async function onManualParentDialogSubmit(values: { code: string | null; name: string | null }, parentRef?: MetaManualParentRef): Promise<void> {
  const writeIdentity = beginRowEdit()
  if (!writeIdentity) return
  const ids = manualRowParentFieldIds.value
  const recordId = manualParentDialog.value.recordId
  if (!ids || !recordId || manualParentDialog.value.submitting) return
  manualParentDialog.value = { ...manualParentDialog.value, submitting: true, error: null }
  try {
    await Promise.allSettled([manualDrawerWriteTails.get(recordId) ?? Promise.resolve(), ...drawerSavesOutOf(recordId)])
    if (!grid.isWriteIdentityCurrent(writeIdentity)) {
      showError(metaCoreLabel('grid.errorSessionChanged', isZh.value))
      if (grid.isRowsIdentity(writeIdentity)) manualParentDialog.value.submitting = false
      return
    }
    const record = drawerRecordById(recordId)
    await workbench.client.patchManualRowFields(recordId, {
      sheetId: workbench.activeSheetId.value || undefined,
      ...(typeof record?.version === 'number' ? { expectedVersion: record.version } : {}),
      data: { [ids.code]: values.code, [ids.name]: values.name },
      ...(parentRef ? { parentRef } : {}),
    })
    if (!grid.isRowsIdentity(writeIdentity)) return
    manualParentDialog.value = { ...manualParentDialog.value, visible: false, submitting: false, error: null, recordId: null }
    if (!grid.isWriteIdentityCurrent(writeIdentity)) return
    showSuccess(manualRowLabel('parent.edit.saved', isZh.value))
    await refreshRecordAfterManualParentSave(recordId)
  } catch (error: any) {
    if (!grid.isRowsIdentity(writeIdentity)) return
    manualParentDialog.value = {
      ...manualParentDialog.value,
      submitting: false,
      error: error?.message ?? manualRowLabel('parent.edit.failed', isZh.value),
    }
  }
}

async function refreshRecordAfterManualParentSave(recordId: string): Promise<void> {
  await grid.loadViewData(grid.page.value.offset)
  if (deepLinkedRecord.value?.id !== recordId) return
  const denialGeneration = inspectorDenialGeneration
  const left = sheetsLeft
  try {
    const ctx = await workbench.client.getRecord(recordId, {
      sheetId: workbench.activeSheetId.value || undefined,
      viewId: workbench.activeViewId.value || undefined,
    })
    if (left !== sheetsLeft || denialGeneration !== inspectorDenialGeneration || recordViewDenied.value) return
    if (deepLinkedRecord.value?.id === recordId && ctx?.record) deepLinkedRecord.value = ctx.record
  } catch {
    // The page reload above already shows the row when it is on the page; a copy stays as it was until reopened.
  }
}

// ADR §12.7 ①: the count of manual rows that name a manual row's 图号 as their parent, asked before that 图号 changes or
// the row is deleted. Wherever the manual-row edit route works (the dependents route shares its gate).
function manualRowDependentsCheckable(): boolean {
  return !capabilitiesStale.value && manualRowsEditEnabled(manualRowsBlock.value)
}

function manualRowIdsForDependentsCheck(recordIds: readonly string[]): string[] {
  if (!manualRowDependentsCheckable()) return []
  return recordIds.filter((recordId) => isManualRowRecord(recordId))
}

/** Synchronous, so every other cell write keeps its timing: is this a manual row's 图号 actually changing? */
function manualRowCodeChangeChecked(recordId: string, fieldId: string, value: unknown): boolean {
  const codeFieldId = manualRowDependentsCodeFieldId.value
  if (!codeFieldId || fieldId !== codeFieldId || !manualRowDependentsCheckable() || !isManualRowRecord(recordId)) return false
  const record = drawerRecordById(recordId)
  return !!record && manualRowCodeChangeNeedsDependentsCheck(record.data[fieldId], value)
}

function confirmManualRowDependents(recordIds: readonly string[]): Promise<boolean> {
  return confirmManualRowParentDependents({
    recordIds,
    count: (recordId) => workbench.client.countManualRowParentDependents(recordId),
    confirm: (message) => window.confirm(message),
    isZh: isZh.value,
  })
}

// A drawer box whose commit was cancelled shows the stored value again: the record it shows is replaced (the page is
// read again for a row on the page; a copy is renewed), and the box takes the value it did not commit.
function redrawDrawerRecord(recordId: string): void {
  if (pageRowFor(recordId)) {
    void grid.reloadCurrentPage()
    return
  }
  if (deepLinkedRecord.value?.id === recordId) deepLinkedRecord.value = { ...deepLinkedRecord.value }
}

async function onToggleRecordLock(payload: { recordId: string; locked: boolean }) {
  try {
    await workbench.client.setRecordLock(payload.recordId, payload.locked, {
      sheetId: workbench.activeSheetId.value || undefined,
      viewId: workbench.activeViewId.value || undefined,
    })
    showSuccess(wb(payload.locked ? 'toast.recordLocked' : 'toast.recordUnlocked', isZh.value))
    await grid.loadViewData(grid.page.value.offset)
  } catch (error) {
    showError((error as Error)?.message ?? wb('toast.recordLockFailed', isZh.value))
  }
}

// Slice 3: restore a record to a prior revision. The drawer emits 'restore'; the workbench owns the
// confirm + API call + refresh (mirrors onToggleRecordLock). The backend error carries `.code`
// (VERSION_CONFLICT / VERSION_EXPIRED / RESTORE_UNSUPPORTED / SNAPSHOT_UNAVAILABLE / SCHEMA_DRIFT /
// RESTORE_FORBIDDEN); we surface error.message (already localized server-side) with a static fallback.
// T6: BOTH full-record and per-field (column-subset) restore go through preview→confirm→execute; the panel shows
// what would change before the actor commits, and a schema-drift conflict blocks it. fieldIds is carried through
// so the preview + identity bind exactly the selected subset (the legacy direct /restore fallback was removed).
const restorePreview = ref<{
  visible: boolean
  loading: boolean
  changes: RestorePreviewChange[]
  schemaDrift: boolean
  executable: boolean
  identity: string | null
  payload: { recordId: string; targetVersion: number; expectedVersion: number; fieldIds?: string[] } | null
}>({ visible: false, loading: false, changes: [], schemaDrift: false, executable: false, identity: null, payload: null })

const restorePreviewFieldName = (fieldId: string): string => scopedAllFields.value.find((f) => f.id === fieldId)?.name ?? fieldId

let restoreRequestId = 0
watch(
  [() => workbench.activeBaseId.value, () => workbench.activeSheetId.value],
  onCancelRestore,
  { flush: 'sync' },
)
onBeforeUnmount(onCancelRestore)

async function onRestoreRecordVersion(payload: { recordId: string; targetVersion: number; expectedVersion: number; fieldIds?: string[] }) {
  const sheetId = workbench.activeSheetId.value
  if (!sheetId) return
  const requestId = ++restoreRequestId
  // Full-record AND per-field (column-subset) both go through preview→confirm→execute now — fieldIds is carried
  // through so the preview shows exactly the selected changes and the identity binds that filtered set.
  restorePreview.value = { visible: true, loading: true, changes: [], schemaDrift: false, executable: false, identity: null, payload: { recordId: payload.recordId, targetVersion: payload.targetVersion, expectedVersion: payload.expectedVersion, fieldIds: payload.fieldIds } }
  try {
    const pv = await workbench.client.restorePreviewRecord(sheetId, payload.recordId, payload.targetVersion, payload.fieldIds)
    if (requestId !== restoreRequestId) return
    restorePreview.value = { ...restorePreview.value, loading: false, changes: pv.changes, schemaDrift: pv.schemaDrift, executable: pv.previewIdentity != null, identity: pv.previewIdentity }
  } catch (error) {
    if (requestId !== restoreRequestId) return
    restorePreview.value = { ...restorePreview.value, visible: false }
    showError((error as Error)?.message ?? recordLabel('record.errorRestore', isZh.value))
  }
}

async function onConfirmRestore() {
  const sheetId = workbench.activeSheetId.value
  const state = restorePreview.value
  if (!sheetId || !state.visible || state.loading || !state.payload || !state.identity) return
  const requestId = ++restoreRequestId
  const { recordId, targetVersion, expectedVersion, fieldIds } = state.payload
  restorePreview.value = { ...state, visible: false }
  try {
    const result = await workbench.client.restoreExecuteRecord(sheetId, recordId, targetVersion, expectedVersion, state.identity, fieldIds)
    if (requestId !== restoreRequestId) return
    showSuccess(recordLabel(result.noop ? 'record.restoreNoop' : 'record.restoreSuccess', isZh.value))
    await grid.loadViewData(grid.page.value.offset)
    if (requestId === restoreRequestId && selectedRecordId.value) await refreshSelectedRecordContext(selectedRecordId.value)
  } catch (error) {
    if (requestId !== restoreRequestId) return
    showError((error as Error)?.message ?? recordLabel('record.errorRestore', isZh.value))
  }
}

function onCancelRestore() {
  restoreRequestId++
  restorePreview.value = { visible: false, loading: false, changes: [], schemaDrift: false, executable: false, identity: null, payload: null }
}

// BS-4: scoped (multi-record) restore. Default entry = revert-to-original (v1); the dialog's Advanced picker
// re-previews at any version. The FE is a faithful client of the BS-2/BS-3 wire — it submits each record's
// previewVersion as expectedVersions over the identity's scope, and surfaces the skip-reason taxonomy verbatim.
const batchRestore = ref<{
  visible: boolean
  phase: 'preview' | 'result'
  loading: boolean
  targetVersion: number
  recordIds: string[]
  records: RestoreBatchPreviewRecord[]
  scope: string[]
  restorableCount: number
  skippedCount: number
  executable: boolean
  identity: string | null
  resultRecords: RestoreBatchExecuteRecord[]
  restoredCount: number
}>({ visible: false, phase: 'preview', loading: false, targetVersion: 1, recordIds: [], records: [], scope: [], restorableCount: 0, skippedCount: 0, executable: false, identity: null, resultRecords: [], restoredCount: 0 })

// Off-page record titles (UX follow-up): a record can only be SELECTED while it is loaded, so its title is in
// grid.rows AT SELECTION TIME. Capture it then (no fetch, no restore-wire touch) so the label survives the row
// later scrolling off / a view reset — the batch dialog then shows a real title instead of the bare recordId.
const gridSelectionLabels = ref<Record<string, string>>({})
function captureSelectionLabels(recordIds: string[]): void {
  // Record inspector v3 (2026-09-05): resolvePrimaryField (utils/recordDisplay.ts) replaces the
  // inline `visibleFields[0]` read — same field (position 0), now the single shared definition.
  const pf = resolvePrimaryField(grid.visibleFields.value)
  gridSelectionLabels.value = resolveSelectionLabels(recordIds, grid.rows.value as ReadonlyArray<{ id: string; data?: Record<string, unknown> }>, pf?.id, gridSelectionLabels.value)
}
const batchRecordLabel = (recordId: string): string => {
  const captured = gridSelectionLabels.value[recordId]
  if (captured) return captured
  // belt-and-suspenders live lookup (dialog opened without a fresh capture); else the bare id
  const row = grid.rows.value.find((r: { id: string }) => r.id === recordId) as { data?: Record<string, unknown> } | undefined
  const pf = resolvePrimaryField(grid.visibleFields.value)
  const val = row && pf ? row.data?.[pf.id] : undefined
  return val != null && val !== '' ? String(val) : recordId
}

// Monotonic token: rapid Advanced version-switching (v3 → v4) can resolve out of order — only the LAST request's
// response may land, or a slow v3 could overwrite v4's preview (wrong diff shown / identity mismatch at confirm).
let batchPreviewSeq = 0
const batchRestoreExecuting = computed(() => batchRestore.value.loading && batchRestore.value.identity !== null)
watch(
  [() => workbench.activeBaseId.value, () => workbench.activeSheetId.value],
  invalidateBatchRestore,
  { flush: 'sync' },
)
onBeforeUnmount(invalidateBatchRestore)
async function runBatchPreview(version: number) {
  const sheetId = workbench.activeSheetId.value
  if (!sheetId) return
  const seq = ++batchPreviewSeq
  batchRestore.value = { ...batchRestore.value, loading: true, targetVersion: version, identity: null, executable: false }
  try {
    const pv = await workbench.client.restoreBatchPreview(sheetId, batchRestore.value.recordIds, version)
    if (seq !== batchPreviewSeq) return // a newer preview superseded this one → drop the stale response
    batchRestore.value = { ...batchRestore.value, loading: false, phase: 'preview', records: pv.records, scope: pv.scope, restorableCount: pv.restorableCount, skippedCount: pv.skippedCount, executable: pv.previewIdentity != null, identity: pv.previewIdentity }
  } catch (error) {
    if (seq !== batchPreviewSeq) return // stale failure too — don't tear down a newer preview
    batchRestore.value = { ...batchRestore.value, visible: false }
    showError((error as Error)?.message ?? recordLabel('record.errorRestore', isZh.value))
  }
}

function onBulkRestoreRequest(recordIds: string[]) {
  if (!workbench.activeSheetId.value || recordIds.length === 0) return
  batchRestore.value = { visible: true, phase: 'preview', loading: true, targetVersion: 1, recordIds, records: [], scope: [], restorableCount: 0, skippedCount: 0, executable: false, identity: null, resultRecords: [], restoredCount: 0 }
  void runBatchPreview(1)
}

function onBatchPreviewVersion(version: number) {
  if (!batchRestore.value.visible || batchRestore.value.phase !== 'preview') return
  if (batchRestore.value.loading && batchRestore.value.identity) return
  void runBatchPreview(version)
}

async function onConfirmBatchRestore() {
  const sheetId = workbench.activeSheetId.value
  const state = batchRestore.value
  if (!sheetId || !state.visible || state.loading || state.phase !== 'preview' || !state.identity || state.scope.length === 0) return
  const expectedVersions = buildBatchExpectedVersions(state.records, state.scope) // wire-drift guard
  // [P3] FE fail-closed: if any scope record lacks a previewVersion, expectedVersions would be incomplete and the
  // server would 400 — block the execute and show a restore error (the user re-opens batch restore to retry) rather
  // than sending incomplete expectedVersions. (Can't happen with current BS-2, which always returns previewVersion
  // for a restorable record; defensive against a future wire change.)
  if (Object.keys(expectedVersions).length !== state.scope.length) {
    batchRestore.value = { ...state, visible: false }
    showError(recordLabel('record.errorRestore', isZh.value))
    return
  }
  batchRestore.value = { ...state, loading: true }
  const seq = ++batchPreviewSeq
  try {
    const result = await workbench.client.restoreBatchExecute(sheetId, state.scope, state.targetVersion, expectedVersions, state.identity)
    if (seq !== batchPreviewSeq) return
    batchRestore.value = { ...batchRestore.value, loading: false, phase: 'result', resultRecords: result.records, restoredCount: result.restoredCount, skippedCount: result.skippedCount }
    await grid.loadViewData(grid.page.value.offset)
    if (seq !== batchPreviewSeq) return
    showSuccess(`${result.restoredCount} ${recordLabel('record.batchRestoreRestored', isZh.value)} · ${result.skippedCount} ${recordLabel('record.batchRestoreSummarySkipped', isZh.value)}`)
  } catch (error) {
    if (seq !== batchPreviewSeq) return
    batchRestore.value = { ...batchRestore.value, loading: false }
    showError((error as Error)?.message ?? recordLabel('record.errorRestore', isZh.value))
  }
}

function onBatchRestoreDone() {
  onBatchRestoreCancel()
}
function onBatchRestoreCancel() {
  if (batchRestoreExecuting.value) return
  invalidateBatchRestore()
}
function invalidateBatchRestore() {
  batchPreviewSeq++
  batchRestore.value = { visible: false, phase: 'preview', loading: false, targetVersion: 1, recordIds: [], records: [], scope: [], restorableCount: 0, skippedCount: 0, executable: false, identity: null, resultRecords: [], restoredCount: 0 }
}

// Invalidate older single-record reads without cancelling a different drawer's request.
const recordDenials = new Map<string, number>()

function discardDeniedRecord(recordId: string) {
  recordDenials.set(recordId, (recordDenials.get(recordId) ?? 0) + 1)
  grid.discardDeniedRecord(recordId)
  if (exportSelectedRecordIds.value.has(recordId)) {
    onGridSelectionChange([...exportSelectedRecordIds.value].filter(id => id !== recordId))
  }
  if (deepLinkedRecord.value?.id === recordId) clearDeepLinkedRecordState()
  if (selectedRecordId.value !== recordId) return
  selectedRecordId.value = null
  inspectorOpen.value = false
  inspectorOpenerEl.value = null
  showComments.value = false
  resetCommentInteractionState()
  commentsState.clearComments()
}

async function onReloadConflict() {
  const pending = grid.conflict.value
  const busyForm = () => activeViewType.value === 'form' && (formDirty.value || formSubmitting.value)
  if (!pending || busyForm()) return
  const { recordId, serverVersion } = pending
  const copyVersion = () => deepLinkedRecord.value?.id === recordId ? deepLinkedRecord.value.version : undefined
  const current = () => workbenchAlive && grid.conflict.value === pending && !busyForm()
  // A different drawer may be open. Only a confirmed denial can retire the old row.
  let denied = false
  const acceptOffPage = async (isCurrent: () => boolean) => {
    if (!current()) return false
    const result = await refreshSelectedCopy(recordId, record => isCurrent() && current()
      && record.id === recordId && record.version >= Math.max(serverVersion ?? 0, selectedRecordResolved.value?.version ?? 0, copyVersion() ?? 0))
    denied = result === 'denied'
    return !!result && isCurrent() && current()
  }
  const pageCurrent = await grid.reloadCurrentPage({ conflict: pending, copyVersion, acceptOffPage })
  if (!pageCurrent?.() || !current()) return
  const row = pageRowFor(recordId)
  if (row && serverVersion !== undefined && row.version < serverVersion) return
  if (activeViewType.value === 'form' && grid.rows.value.some(r => r.id === recordId)
    && (!await acceptOffPage(pageCurrent) || !pageCurrent() || !current())) return
  if (denied) return discardDeniedRecord(recordId)
  grid.dismissConflict()
  showSuccess(wb('toast.loadedLatest', isZh.value))
}

async function onRetryConflict() {
  const identity = grid.captureWriteIdentity()
  const retried = await grid.retryConflict()
  if (!grid.isRowsIdentity(identity)) return
  if (retried === true) {
    if (selectedRecordId.value) {
      await resolveDeepLink(selectedRecordId.value)
    }
    showSuccess(wb('toast.changeReapplied', isZh.value))
    return
  }
  // The retry's own failure, not the grid's shared error (an older save of the record that fails while the retry
  // waits its turn sets that one). Nothing to show when there was no conflict left to retry, or when a newer save of
  // the cell replaced the retry unsent: that save answers for the cell.
  if (retried && typeof retried === 'object') {
    showError(retried.message || metaCoreLabel('grid.errorPatchCell', isZh.value))
  }
}

// PR-B2 (§1.3): immutable per-key writes so MetaRecordFieldsPanel's shallow `fieldErrors` watch sees a
// prev/next pair (it prunes a rejected-value draft exactly when that field's error goes set → unset).
function setInspectorFieldError(fieldId: string, message: string, origin: InspectorFieldErrorOrigin) {
  inspectorFieldErrorEntries.value = { ...inspectorFieldErrorEntries.value, [fieldId]: { message, origin } }
}
/** Drop the entry for `fieldId`; with `onlyOrigin`, drop it only if THAT path wrote it (round 2: the
 *  conflict-clear watch passes 'conflict' so it never wipes a validation alert on the same field). */
function clearInspectorFieldError(fieldId: string, onlyOrigin?: InspectorFieldErrorOrigin) {
  const current = inspectorFieldErrorEntries.value[fieldId]
  if (!current) return
  if (onlyOrigin && current.origin !== onlyOrigin) return
  const next = { ...inspectorFieldErrorEntries.value }
  delete next[fieldId]
  inspectorFieldErrorEntries.value = next
}

async function onDrawerPatch(fieldId: string, value: unknown, recordId?: string, removed?: string[], added?: string[]) {
  const writeIdentity = beginRowEdit()
  if (!writeIdentity) return
  // An attachment write names the record it was made on: it can end after the drawer moved to another record,
  // and its patch belongs to the first one. A record that is no longer in the page (nor deep-linked) has no
  // version to send: the patch is dropped (an upload's file stays on the server, unattached, as when the drawer
  // closes while it runs). Every other edit is the shown record's.
  const record = recordId ? drawerRecordById(recordId) : selectedRecordResolved.value
  if (!record) return
  const shown = record.id === selectedRecordResolved.value?.id
  // A remove or clear-all that ended after the drawer moved on names the ids it took out: they come out of the
  // record's list as it is now (the delete's reload, or its update of a deep-linked copy, refreshed it, and it may
  // hold an attachment added meanwhile), not the list it started from. With none of them left in it, there is
  // nothing to write.
  let patchValue = value
  if (added?.length) {
    // An upload that adds to the list names the ids it added: they go after the record's list as it is now (each id
    // once), not after the list the upload started from, which lacks an attachment added to the field while it ran
    // (from elsewhere, or by an earlier upload of this drawer). Also for the record shown: its list can change
    // during an upload too. An upload that replaces the list names none, and is written as given.
    const raw = record.data[fieldId]
    const next = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : []
    const before = next.length
    pushUniqueIds(next, added)
    // The field's file limit was checked when the files were chosen; a file that reached the field meanwhile can
    // make the merged list exceed it.
    const field = grid.fields.value.find((item) => item.id === fieldId)
    const overLimit = field && next.length > before ? attachmentLimitError(field, next.length, isZh.value) : null
    if (overLimit) {
      showError(overLimit)
      return
    }
    patchValue = next
  } else if (removed && !shown) {
    const raw = record.data[fieldId]
    const current = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : []
    const next = current.filter((id) => !removed.includes(id))
    if (next.length === current.length) return
    patchValue = next
  }
  if (!ensureCanEditRecord(record.id)) return
  // ADR §12.7 ①: a manual row's 图号 that other manual rows name as their parent asks first. Cancelled, nothing is
  // sent and the drawer's box goes back to the stored 图号.
  if (manualRowCodeChangeChecked(record.id, fieldId, patchValue) && !(await confirmManualRowDependents([record.id]))) {
    redrawDrawerRecord(record.id)
    return
  }
  // Once the server accepts the field, its controls' own edit history ends at this commit, so Cmd+Z there
  // is the grid's again (which undoes this very commit). Marked now, settled only on success: a rejected
  // patch keeps the typing undoable. Only for the record shown: the controls show it, not a record left.
  const settleUndo = shown
    ? workbenchUndo.beginCommit(drawerCommitContainers(fieldId, resolvePrimaryField(scopedAllFields.value)?.id))
    : undefined
  // A manual row shown as a copy (off the page) chains its own saves (below); one on the page is the grid's row, whose
  // saves the grid sends one at a time (and a newer save of a cell replaces one still waiting). A step still held when
  // the row came onto the page keeps the ones after it behind it, so they go out in the order made.
  if (manualRowsEditGate.value && isManualRowRecord(record.id) && (!pageRowFor(record.id) || manualDrawerWriteTails.has(record.id))) {
    await runManualDrawerPatch(record.id, fieldId, patchValue, writeIdentity, settleUndo)
    return
  }
  await commitDrawerPatch(record, fieldId, patchValue, writeIdentity, settleUndo)
}

// 人工补充行 B3 (ADR §3.4 「抽屉里一次保存分两步」): on a manual row the drawer's saves run ONE AT A TIME per record — a
// fillable column through PATCH …/manual-fields, every other column through /patch (the grid routes each patch). The two
// routes are not one transaction, so each step waits for the one before it and carries the version THAT step returned;
// a conflict surfaces through the conflict banner like on any row (reload / retry), and a failed step does not stop the
// next one from trying with the version actually stored.
// It is kept for a manual row the drawer shows as a copy (off the page), which the grid's own one-at-a-time sending
// does not chain (it never chains a record off the page). A step is made on the copy (`copyFirstRecordById`), and
// sent at the copy's version as given (`commitDrawerPatch`): a row that came onto the page meanwhile may hold a
// change the step was not made on (another user's, or a grid edit), which it then conflicts with, as on main.
const manualDrawerWriteTails = new Map<string, Promise<void>>()
// The drawer's saves of a record that are not answered yet. A manual row's step made after the row left the page waits
// for them, so that it reads the copy they moved on; so does an attachment delete's update of the copy.
const drawerSavesOut = new Map<string, Set<Promise<unknown>>>()

function drawerSavesOutOf(recordId: string): Array<Promise<unknown>> {
  return [...(drawerSavesOut.get(recordId) ?? [])]
}

function trackDrawerSave(recordId: string, save: Promise<unknown>): void {
  let saves = drawerSavesOut.get(recordId)
  if (!saves) drawerSavesOut.set(recordId, (saves = new Set()))
  saves.add(save)
  const done = () => {
    saves!.delete(save)
    if (saves!.size === 0 && drawerSavesOut.get(recordId) === saves) drawerSavesOut.delete(recordId)
  }
  Promise.resolve(save).then(done, done)
}

// The drawer shows the grid's row of a record that is on the page, also when it holds a copy of it (`deepLinkedRecord`:
// made by a realtime merge, or by a link applied before the page's rows came): the grid sends that row's saves one at a
// time, each with the version the one before returned, and its row shows every save at once. The copy is shown for a
// record off the page, and in a form view (which shows its own record).
function pageRowFor(recordId: string): MetaRecord | null {
  if (activeViewType.value === 'form') return null
  // A notification can resolve before the new page arrives. Its copy must win over rows from the sheet left.
  if (grid.rows.value === rowsLeft && deepLinkedRecord.value?.id === recordId) return null
  return grid.rows.value.find((row) => row.id === recordId) ?? null
}

function drawerRecordById(recordId: string): MetaRecord | null {
  const row = pageRowFor(recordId)
  if (row) return row
  if (deepLinkedRecord.value?.id === recordId) return deepLinkedRecord.value
  return grid.rows.value.find((row) => row.id === recordId) ?? null
}

/** The drawer's own rule's lookup (main's order): the copy, else the row. */
function copyFirstRecordById(recordId: string): MetaRecord | null {
  if (deepLinkedRecord.value?.id === recordId) return deepLinkedRecord.value
  return grid.rows.value.find((row) => row.id === recordId) ?? null
}

async function runManualDrawerPatch(recordId: string, fieldId: string, value: unknown, writeIdentity: ReturnType<typeof grid.captureWriteIdentity>, onCommitted?: () => void): Promise<void> {
  const previous = manualDrawerWriteTails.get(recordId) ?? Promise.resolve()
  const saves = drawerSavesOutOf(recordId)
  const step = previous.then(async () => {
    await Promise.allSettled(saves)
    if (!grid.isWriteIdentityCurrent(writeIdentity)) {
      showError(metaCoreLabel('grid.errorSessionChanged', isZh.value))
      return
    }
    // Re-read AFTER the previous step: its returned version is on the copy by now.
    const current = copyFirstRecordById(recordId)
    if (current) await commitDrawerPatch(current, fieldId, value, writeIdentity, onCommitted)
  })
  const tail = step.then(() => undefined, () => undefined)
  manualDrawerWriteTails.set(recordId, tail)
  try {
    await step
  } finally {
    if (manualDrawerWriteTails.get(recordId) === tail) manualDrawerWriteTails.delete(recordId)
  }
}

// An undo or redo of the record the drawer holds a copy of: the copy takes the stored value, and its version by the rule
// of a drawer save (see the end of `commitDrawerPatch`): only as the step after its own. Behind another change it keeps
// its version, so the next save on it conflicts. A copy already past the step holds it, or more. A form keeps its own
// record (a replaced one drops what was typed).
function copyTakesReplay(recordId: string, fieldId: string, value: unknown, version: number) {
  const copy = deepLinkedRecord.value
  if (copy?.id !== recordId || version <= copy.version || activeViewType.value === 'form') return
  deepLinkedRecord.value = {
    ...copy, version: version === copy.version + 1 ? version : copy.version, data: { ...copy.data, [fieldId]: value },
  }
}

async function commitDrawerPatch(record: MetaRecord, fieldId: string, value: unknown, writeIdentity: ReturnType<typeof grid.captureWriteIdentity>, onCommitted?: () => void) {
  const patchOwner = {}
  // The owners and the field alerts are the shown record's (keyed by field): a patch for a record the drawer no
  // longer shows (an attachment write that ended after a switch) takes neither, so it is never the latest.
  if (record.id === selectedRecordResolved.value?.id) inspectorPatchOwners.set(fieldId, patchOwner)
  // The version the server returned for this save, asked for on every save: a copy of the record made while the save
  // is out takes it too (see the copy's update below; 人工补充行 B3: a manual row's step carries it to the next).
  const committed: { version: number | null } = { version: null }
  // A save made on the copy is sent at the copy's version as given: the grid never chains it past one of the record's
  // own writes the copy does not show (a copy shown with the record on the page: a form view, a held manual step).
  const sentOnCopy = record === deepLinkedRecord.value
  // PR-B2 round 2 (§1.3): `patchCell` returns THIS call's structured rejection (null on success and on
  // its local row-action refusal), so two in-flight drawer patches can never read each other's failure
  // — the round-1 shape (a shared "last failure" ref read after `await`) let the first settled call
  // toast the second's message and lose its own alert when both rejections landed in one flush.
  // The grid sends a record's writes one at a time, each with the version the one before returned (`patchCell`), for
  // a record on the page; a copy keeps the version given, and takes a save only once it is accepted. For a record
  // that is not on the page, the copy's value is what the save is undone to (the grid has no row to read it from).
  const write = grid.patchCell(record.id, fieldId, value, record.version, {
    writeIdentity,
    onCommitted: (version: number) => { committed.version = version },
    ...(sentOnCopy ? { chainVersion: false, previousValue: record.data[fieldId] } : {}),
  })
  trackDrawerSave(record.id, write)
  // The composable's local row-action refusal sets its error before the call returns (an older write of the record
  // that fails while this one waits sets it later, and is not this one's).
  const refusedLocally = grid.error.value
  const failure = await write
  // Replaced before it was sent by a newer save of the same field, whose answer is the field's.
  if (failure === CELL_WRITE_SUPERSEDED) return
  if (failure && failure.code !== 'SESSION_CHANGED' && !grid.isRowsIdentity(writeIdentity)) return
  const latestRequest = inspectorPatchOwners.get(fieldId) === patchOwner
  if (failure) {
    // Route by the failure the composable returned for THIS patch — still guarded on record + field
    // (defensive: the composable builds both from its own arguments, so a mismatch means a foreign
    // object and falls through to today's toast). `resolvePatchFailureRoute` holds the one rule (its
    // doc comment states the matrix: fieldErrors / 422 / VALIDATION_ERROR → field; VERSION_CONFLICT →
    // conflict; everything else — including a plain 400 with any other code — → toast).
    const own = failure.recordId === record.id && failure.fieldId === fieldId
    const route = own ? resolvePatchFailureRoute(failure) : 'toast'
    // Can the inline alert RENDER right now? Only the inspector knows (details tab active, field row
    // rendered, still open on this record). Asked synchronously, before any write — see the doc on
    // `canAnchorFieldError` in MetaRecordInspector.vue. `false`/unmounted → today's toast, no entry.
    const anchorable = own && recordInspectorRef.value?.canAnchorFieldError(record.id, fieldId) === true && latestRequest
    const toastText = (text: string) => text || metaCoreLabel('grid.errorPatchCell', isZh.value)
    if (route === 'field') {
      const message = fieldAnchoredPatchMessage(failure)
      // Inline iff it can render AND the server gave us text to render; an empty message has nothing to
      // anchor (the alert node would be blank) and falls back to the toast with the generic label.
      if (anchorable && message) {
        setInspectorFieldError(fieldId, message, 'field')
        return
      }
      showError(toastText(message))
      return
    }
    if (route === 'conflict') {
      // The conflict banner is already up (root template `v-if="grid.conflict.value"`, set by the
      // composable — unchanged). Add the field marker under the control with the SAME text the banner
      // shows (when it can render), tagged 'conflict' so it clears WITH the conflict — reload / retry /
      // dismiss, see the `grid.conflict` watch beside the record-change watch — and KEEP the toast this
      // path always fired: round 1 suppressed it, round 2 restores it so §4 item 11's "all other codes
      // keep the toast" is true verbatim (banner + marker + toast).
      if (anchorable) setInspectorFieldError(fieldId, conflictMessage.value || failure.message, 'conflict')
      showError(toastText(failure.message))
      return
    }
    showError(toastText(failure.message))
    return
  }
  if (refusedLocally) {
    // The composable's LOCAL row-action refusal (never reaches the server, returns no failure) — today's
    // toast, unchanged. (Normally unreachable from the drawer: `ensureCanEditRecord` above already gates.)
    showError(refusedLocally)
    return
  }
  onCommitted?.()
  // A successful patch of a field clears that field's error, whichever path wrote it (and, via the
  // panel's watch, its draft). Other fields' errors are untouched.
  if (latestRequest) clearInspectorFieldError(fieldId)
  // The copy takes the save only as the step it is: when the version returned is the copy's own plus one (the server
  // moves a record one version per accepted write), the copy was the record the save was made on. Otherwise it keeps
  // what it holds: one behind lacks a change it never showed (its next save conflicts), and one refreshed meanwhile
  // already holds this save, or more.
  const copy = deepLinkedRecord.value
  if (copy?.id === record.id && committed.version !== null && committed.version === copy.version + 1) {
    deepLinkedRecord.value = { ...copy, version: committed.version, data: { ...copy.data, [fieldId]: value } }
  }
  if (!grid.isRowsIdentity(writeIdentity)) return
  showSuccess(wb('toast.recordUpdated', isZh.value), historyLinkAction(grid.lastBatchId.value))
}

// Record inspector v3 (design 2026-09-05, PR-B1 §1.3 "Copy link"): the inspector's copy-link icon only
// EMITS; this is the one clipboard write. `window.location.href` already carries `#recordId=<id>`
// while the panel is open (the PR-A hash watcher), so the copied URL reopens this record. Status goes
// through MetaToast's existing `aria-live="polite"` / `role="status"` region via the reserved
// `record.copyLinkDone` / `record.copyLinkFailed` keys. `copyText` falls back to execCommand('copy')
// when the Clipboard API is missing (plain-HTTP intranet) or refuses, and never throws; only when no
// copy mechanism worked at all does this land on the failed copy.
async function onCopyRecordLink() {
  if (await copyText(window.location.href)) {
    showSuccess(recordLabel('record.copyLinkDone', isZh.value))
  } else {
    showError(recordLabel('record.copyLinkFailed', isZh.value))
  }
}

async function onFormSubmit(data: Record<string, unknown>) {
  const viewId = workbench.activeViewId.value
  const writeIdentity = beginRowEdit()
  if (!writeIdentity) return
  const formGeneration = rowsOwnerGeneration.value
  const current = () => formGeneration === rowsOwnerGeneration.value && grid.isWriteIdentityCurrent(writeIdentity)
  const left = sheetsLeft
  if (viewId && activeViewType.value === 'form') {
    if (!(selectedRecordResolved.value ? ensureCanEditRecord(selectedRecordResolved.value.id) : ensureCanSubmitNewFormRecord())) return
    try {
      formSubmitting.value = true
      formSuccessMessage.value = null
      formErrorMessage.value = null
      formFieldErrors.value = {}
      // A bell refresh can revoke access to fields in a retained draft.
      const selectedRecord = selectedRecordResolved.value
      const submitData = selectedRecord
        ? writableFormSubmission(data, selectedRecord.data, effectiveFieldPermissions.value)
        : data
      if (submitData === null) {
        formErrorMessage.value = wb('toast.formSubmitFailed', isZh.value)
        showError(formErrorMessage.value)
        return
      }
      const result = await workbench.client.submitForm(viewId, {
        recordId: selectedRecord?.id,
        expectedVersion: selectedRecord?.version,
        data: submitData,
      })
      if (!current()) return
      if (left !== sheetsLeft) {
        // Saved, but its record belongs to the sheet left.
        showSuccess(fmtFormSubmitSuccess(result.mode, isZh.value))
        return
      }
      deepLinkedRecord.value = result.record
      deepLinkedRecordAttachmentSummaries.value = result.attachmentSummaries ?? {}
      deepLinkedRecordCommentsScope.value = result.commentsScope
      selectedRecordId.value = result.record.id
      formDirty.value = false
      await grid.loadViewData(grid.page.value.offset)
      if (!current()) return
      formSuccessMessage.value = fmtFormSubmitSuccess(result.mode, isZh.value)
      formFieldErrors.value = {}
      showSuccess(formSuccessMessage.value)
    } catch (e: any) {
      if (!current()) return
      const message = e.message ?? wb('toast.formSubmitFailed', isZh.value)
      showError(message)
      if (left !== sheetsLeft) return
      formErrorMessage.value = message
      formFieldErrors.value = e.fieldErrors ?? {}
    } finally {
      if (rowsOwnerGeneration.value === formGeneration) {
        formSubmitting.value = false
        await nextTick()
        if (current()) await replayPendingExternalContextIfReady()
      }
    }
  } else if (selectedRecordResolved.value) {
    if (!ensureCanEditRecord(selectedRecordResolved.value.id)) return
    const changes = Object.entries(data).filter(([k, v]) => v !== selectedRecordResolved.value!.data[k]).map(([fieldId, value]) => ({ recordId: selectedRecordResolved.value!.id, fieldId, value, expectedVersion: selectedRecordResolved.value!.version }))
    if (changes.length) {
      await workbench.client.patchRecords({ sheetId: workbench.activeSheetId.value || undefined, viewId: viewId || undefined, changes })
      if (!current()) return
      await grid.loadViewData(grid.page.value.offset)
      if (!current()) return
      showSuccess(wb('toast.recordUpdated', isZh.value))
    }
  } else {
    if (!ensureCanCreateRecord()) return
    await grid.createRecord(data)
  }
}

async function onSubmitComment(payload: { content: string; mentions: string[] }) {
  const scope = selectedRecordCommentsScope.value
  if (!scope) return
  const denial = recordDenials.get(scope.targetId)
  const current = () => workbenchAlive && denial === recordDenials.get(scope.targetId)
    && selectedRecordCommentsScope.value?.containerId === scope.containerId
    && selectedRecordCommentsScope.value.targetId === scope.targetId
  const editing = selectedEditingCommentId.value
  try {
    if (editing) {
      await commentsState.updateComment(editing, {
        content: payload.content,
        mentions: payload.mentions,
      })
    } else {
      await commentsState.addComment({
        ...scope,
        content: payload.content,
        mentions: payload.mentions,
        targetFieldId: activeCommentFieldId.value ?? undefined,
        parentId: selectedReplyCommentId.value ?? undefined,
      })
    }
    if (!current()) return
    showSuccess(wb(editing ? 'toast.commentUpdated' : 'toast.commentAdded', isZh.value))
    commentDraft.value = ''
    selectedReplyCommentId.value = null
    selectedEditingCommentId.value = null
  } catch (e: any) {
    if (current()) showError(commentsState.error.value ?? e.message ?? wb(editing ? 'toast.commentUpdateFailed' : 'toast.commentAddFailed', isZh.value))
  }
}

async function onResolveComment(commentId: string) {
  try {
    await commentsState.resolveComment(commentId)
    showSuccess(wb('toast.commentResolved', isZh.value))
  } catch (e: any) {
    showError(commentsState.error.value ?? e.message ?? wb('toast.commentResolveFailed', isZh.value))
  }
}

function onEditComment(commentId: string) {
  const comment = commentsState.comments.value.find((item) => item.id === commentId)
  if (!comment) return
  // #5808: taken once, here — see commentComposerInitialMentions.
  editingMentionSnapshot.value = { commentId: comment.id, mentions: buildEditingMentionSuggestions(comment) }
  selectedEditingCommentId.value = comment.id
  selectedReplyCommentId.value = null
  selectedCommentFieldId.value = comment.targetFieldId ?? comment.fieldId ?? null
  commentDraft.value = formatCommentDraftContent(comment.content)
  showComments.value = true
}

async function onDeleteComment(commentId: string) {
  try {
    await commentsState.deleteComment(commentId)
    if (selectedEditingCommentId.value === commentId) {
      selectedEditingCommentId.value = null
      commentDraft.value = ''
    }
    if (selectedReplyCommentId.value === commentId) {
      selectedReplyCommentId.value = null
    }
    if (highlightedCommentId.value === commentId) {
      highlightedCommentId.value = null
    }
    showSuccess(wb('toast.commentDeleted', isZh.value))
  } catch (e: any) {
    showError(commentsState.error.value ?? e.message ?? wb('toast.commentDeleteFailed', isZh.value))
  }
}

async function onReactToComment(commentId: string, emoji: string) {
  try {
    await commentsState.addReaction(commentId, emoji)
  } catch (e: any) {
    showError(commentsState.error.value ?? e.message ?? wb('toast.commentReactFailed', isZh.value))
  }
}

async function onUnreactToComment(commentId: string, emoji: string) {
  try {
    await commentsState.removeReaction(commentId, emoji)
  } catch (e: any) {
    showError(commentsState.error.value ?? e.message ?? wb('toast.commentReactFailed', isZh.value))
  }
}

// A form picker saves on the displayed copy. Its reply can arrive after navigation or a refresh.
async function saveSelectedPickerField(
  owner: PickerOwner, recordId: string, fieldId: string, value: string[], applySummaries: (result: PatchResult) => void,
) {
  const record = selectedRecordResolved.value
  if (record?.id !== recordId) return
  const expectedVersion = record.version
  const sheetId = workbench.activeSheetId.value
  const viewId = workbench.activeViewId.value
  const viewType = activeViewType.value
  const session = owner === 'grid' ? pickerSessions.capture() : owner
  if (!session) return
  const acceptsReply = () => {
    if (!workbenchAlive || workbench.activeSheetId.value !== sheetId
      || workbench.activeViewId.value !== viewId || activeViewType.value !== viewType) return false
    if (pickerSessions.holds(session)) return true
    if (owner !== 'grid' && selectedRecordResolved.value?.id === recordId && (viewType === 'form' || inspectorOpen.value)) {
      toastRef.value?.show(wb('toast.pickerSaveSessionChanged', isZh.value), 'info', 5000)
    }
    return false
  }
  try {
    const result = await workbench.client.patchRecords({
      sheetId: sheetId || undefined,
      viewId: viewId || undefined,
      changes: [{ recordId, fieldId, value, expectedVersion }],
    })
    if (!acceptsReply()) return
    const current = selectedRecordResolved.value
    if (current?.id !== recordId) {
      // Names are cached by record. Keep the saved record's names unless a newer copy is already known.
      const saved = drawerRecordById(recordId)
      if (!saved || saved.version <= expectedVersion) applySummaries(result)
      return
    }
    if (current.version !== expectedVersion) return
    deepLinkedRecord.value = {
      ...current,
      version: result.updated?.find((item) => item.recordId === recordId)?.version ?? expectedVersion + 1,
      data: { ...current.data, [fieldId]: value },
    }
    applySummaries(result)
    showSuccess(wb('toast.linkedRecordsUpdated', isZh.value))
  } catch (error) {
    if (!acceptsReply()) return
    showError(error instanceof Error ? error.message : wb('toast.linkedRecordsUpdateFailed', isZh.value))
  }
}

function openLinkPicker(field: MetaField) {
  if (!pickerSessions.openForm('link')) return
  linkPickerField.value = field
  linkPickerRecordId.value = selectedRecordId.value
  linkPickerCurrentValue.value = selectedRecordResolved.value?.data[field.id] ?? null
  linkPickerVisible.value = true
}
function onGridLinkPicker(ctx: { recordId: string; field: MetaField }) {
  if (!pickerSessions.openGrid('link')) return
  const row = grid.rows.value.find((r) => r.id === ctx.recordId)
  linkPickerField.value = ctx.field
  linkPickerRecordId.value = ctx.recordId
  linkPickerCurrentValue.value = row?.data[ctx.field.id] ?? null
  linkPickerVisible.value = true
}
async function onLinkPickerConfirm(payload: { recordIds: string[]; summaries: LinkedRecordSummary[] }) {
  const owner = pickerSessions.confirm('link')
  if (!owner || !linkPickerRecordId.value || !linkPickerField.value) return
  const recordId = linkPickerRecordId.value
  if (!ensureCanEditRecord(recordId)) return
  const fieldId = linkPickerField.value.id
  const previousSummaries = selectedRecordLinkSummaries.value[fieldId] ?? grid.linkSummaries.value[recordId]?.[fieldId]
  // In a form view the record shown is the form's own (its copy, or one made from the grid's row), so the save is made on it.
  const row = (manualRowsEditGate.value && isManualRowRecord(recordId)) ? grid.rows.value.find((r) => r.id === recordId) : pageRowFor(recordId)
  if (row) {
    // This save's own result, as in `commitDrawerPatch`: the grid's shared error read after the await may be an
    // older save's (one of the same record that fails while this one waits its turn).
    const writeIdentity = grid.captureWriteIdentity()
    const write = grid.patchCell(row.id, fieldId, payload.recordIds, row.version, {
      previousLinkSummaries: previousSummaries,
      nextLinkSummaries: payload.summaries,
    })
    // The composable's local row-action refusal sets its error before the call returns.
    const refusedLocally = grid.error.value
    const failure = await write
    if (!pickerSessions.holds(owner)) return
    // Replaced before it was sent by a newer save of the same cell, whose answer is the cell's.
    if (failure === CELL_WRITE_SUPERSEDED) return
    if (failure) {
      if (failure.code !== 'SESSION_CHANGED' && !grid.isRowsIdentity(writeIdentity)) return
      showError(failure.message || metaCoreLabel('grid.errorPatchCell', isZh.value))
      return
    }
    if (refusedLocally) {
      showError(refusedLocally)
      return
    }
    if (!grid.isRowsIdentity(writeIdentity)) return
  } else {
    return saveSelectedPickerField(owner, recordId, fieldId, payload.recordIds, (result) => {
      applyLocalLinkSummaries(recordId, fieldId, result.linkSummaries?.[recordId]?.[fieldId] ?? payload.summaries)
    })
  }
  showSuccess(wb('toast.linkedRecordsUpdated', isZh.value))
}

// --- Native person (人员) picker ---
function openPersonPicker(field: MetaField) {
  if (!pickerSessions.openForm('person')) return
  personPickerField.value = field
  personPickerRecordId.value = selectedRecordId.value
  personPickerCurrentValue.value = selectedRecordResolved.value?.data[field.id] ?? null
  // Drawer/form open: same summaries the drawer itself renders from (grid first, deep-record fallback).
  personPickerCurrentSummaries.value = selectedRecordPersonSummaries.value[field.id] ?? []
  personPickerVisible.value = true
}
function onGridPersonPicker(ctx: { recordId: string; field: MetaField }) {
  if (!pickerSessions.openGrid('person')) return
  const row = grid.rows.value.find((r) => r.id === ctx.recordId)
  personPickerField.value = ctx.field
  personPickerRecordId.value = ctx.recordId
  personPickerCurrentValue.value = row?.data[ctx.field.id] ?? null
  // Grid open: same summaries MetaCellRenderer is displaying for this cell right now.
  personPickerCurrentSummaries.value = grid.personSummaries.value[ctx.recordId]?.[ctx.field.id] ?? []
  personPickerVisible.value = true
}
async function onPersonPickerConfirm(payload: { userIds: string[]; summaries: PersonSummary[] }) {
  const owner = pickerSessions.confirm('person')
  if (!owner || !personPickerRecordId.value || !personPickerField.value) return
  const recordId = personPickerRecordId.value
  if (!ensureCanEditRecord(recordId)) return
  const fieldId = personPickerField.value.id
  // In a form view the record shown is the form's own (its copy, or one made from the grid's row), so the save is made on it.
  const row = (manualRowsEditGate.value && isManualRowRecord(recordId)) ? grid.rows.value.find((r) => r.id === recordId) : pageRowFor(recordId)
  if (row) {
    // This save's own result (see `onLinkPickerConfirm`).
    const writeIdentity = grid.captureWriteIdentity()
    const write = grid.patchCell(row.id, fieldId, payload.userIds, row.version)
    const refusedLocally = grid.error.value
    const failure = await write
    if (!pickerSessions.holds(owner)) return
    // Replaced unsent by a newer save of the cell: that save's summaries are the cell's, not these.
    if (failure === CELL_WRITE_SUPERSEDED) return
    if (failure) {
      if (failure.code !== 'SESSION_CHANGED' && !grid.isRowsIdentity(writeIdentity)) return
      showError(failure.message || metaCoreLabel('grid.errorPatchCell', isZh.value))
      return
    }
    if (refusedLocally) {
      showError(refusedLocally)
      return
    }
    if (!grid.isRowsIdentity(writeIdentity)) return
    applyLocalPersonSummaries(recordId, fieldId, payload.summaries)
  } else {
    return saveSelectedPickerField(owner, recordId, fieldId, payload.userIds, () => {
      applyLocalPersonSummaries(recordId, fieldId, payload.summaries)
    })
  }
  showSuccess(wb('toast.linkedRecordsUpdated', isZh.value))
}

// --- Field management ---
async function onCreateField(input: { sheetId: string; name: string; type: MetaFieldCreateType | string; property?: Record<string, unknown> }) {
  try {
    // Native person (人员, design 2026-06-16): NEWLY-created person fields are now first-class
    // native `type:'person'` (value = userId[]) — sent straight through `createField`, NOT rewritten
    // to a `link`+refKind:user against the system People sheet. COEXISTENCE: this changes only the
    // NEW-field default; `preparePersonField`/the People-sheet preset stay intact for existing legacy
    // link-backed person fields + direct API callers (now vestigial on this create path).
    await workbench.client.createField({
      sheetId: input.sheetId,
      name: input.name,
      type: input.type as MetaFieldType,
      property: input.property,
    })
    await workbench.loadSheetMeta(workbench.activeSheetId.value)
    await grid.loadViewData(grid.page.value.offset)
  } catch (e: any) { showError(e.message ?? wb('toast.fieldCreateFailed', isZh.value)) }
}

async function onUpdateField(fieldId: string, input: { name?: string; takePlaceOf?: string; type?: string; property?: Record<string, unknown> }) {
  if (input.takePlaceOf) {
    await moveSharedField(workbench.fields.value, fieldId, input.takePlaceOf)
    // Also overtakes a refresh of the open dialog that read the order before the move.
    if (!openFieldMoves) await workbench.loadSheetMeta(workbench.activeSheetId.value)
    return
  }
  try {
    await workbench.client.updateField(fieldId, input)
    await workbench.loadSheetMeta(workbench.activeSheetId.value)
    await grid.loadViewData(grid.page.value.offset)
  } catch (e: any) { showError(e.message ?? wb('toast.fieldUpdateFailed', isZh.value)) }
}

// #5707 follow-up: the server refuses a field delete on a plugin-managed sheet with a coded 409
// (MANAGED_FIELD_DELETE_REFUSED) whose message is English. Pick the copy by CODE -- same shape as
// onDeleteSheet -- so zh-CN users get a Chinese sentence; every other failure still surfaces the
// server's own message (and the generic toast when it sent none).
async function onDeleteField(fieldId: string) {
  try {
    await workbench.client.deleteField(fieldId)
    await workbench.loadSheetMeta(workbench.activeSheetId.value)
    await grid.loadViewData(grid.page.value.offset)
  } catch (e: any) { showError(fmtFieldDeleteErrorMessage(e, isZh.value)) }
}

// --- View management ---
async function onCreateView(input: {
  sheetId: string
  name: string
  type: string
  config?: Record<string, unknown>
  filterInfo?: Record<string, unknown>
  sortInfo?: Record<string, unknown>
  groupInfo?: Record<string, unknown>
}) {
  if (!canLeaveHandoff()) return
  try {
    const res = await workbench.client.createView({
      sheetId: input.sheetId,
      name: input.name,
      type: input.type,
      config: input.config,
      filterInfo: input.filterInfo,
      sortInfo: input.sortInfo,
      groupInfo: input.groupInfo,
    })
    await workbench.loadSheetMeta(workbench.activeSheetId.value)
    workbench.selectView(res.view.id)
    exitDashboard()
    await grid.loadViewData(grid.page.value.offset)
  } catch (e: any) { showError(e.message ?? wb('toast.viewCreateFailed', isZh.value)) }
}

async function onUpdateView(viewId: string, input: {
  name?: string
  config?: Record<string, unknown>
  filterInfo?: Record<string, unknown>
  sortInfo?: Record<string, unknown>
  groupInfo?: Record<string, unknown>
}) {
  // A 视图管理 save of the CURRENT view's sort/filter wins over the toolbar's staged, unapplied edits (#6075 round 2) —
  // and only that save (round 3, N4): a rename, a config-only save or a save of another view leaves the staged edits
  // alone. (An omitted facet is kept by the server; `undefined` is dropped by JSON, so it does not count either.)
  const rewritesToolbarRules = viewId === workbench.activeViewId.value
    && (input.sortInfo !== undefined || input.filterInfo !== undefined)
  await updateViewInternal(viewId, input, true, { discardToolbarEdits: rewritesToolbarRules })
}

async function onPersistActiveViewConfig(input: {
  config?: Record<string, unknown>
  filterInfo?: Record<string, unknown>
  sortInfo?: Record<string, unknown>
  groupInfo?: Record<string, unknown>
}) {
  const viewId = workbench.activeViewId.value
  if (!viewId) return
  const edits = viewConfigEdits.get(viewId) ?? { newest: 0, open: 0, refused: false, accepted: 0, read: 0 }
  viewConfigEdits.set(viewId, edits)
  const edit = ++edits.newest
  edits.open++
  edits.refused = false
  const saved = await updateViewInternal(viewId, input, false)
  edits.open--
  if (saved) edits.accepted = Math.max(edits.accepted, edit)
  else if (edit === edits.newest) edits.refused = true
  if (saved === 'read') edits.read = Math.max(edits.read, edit)
  if (!edits.refused || edits.open > 0 || edits.accepted > edits.read || viewId !== workbench.activeViewId.value) return
  edits.refused = false
  viewConfigRefusals.value += 1
}
// Counts the active view's settings writes that were refused or failed: the view components (gallery, kanban, …) show
// the stored settings again instead of the value that was not saved (useViewConfigDraftGuard). Only a view's NEWEST
// write counts, only while that view is shown, and only once its older writes are answered: every edit sends the whole
// draft, so dropping it earlier would lose an edit still on its way. If the last accepted write could not
// be read back, the stored settings are not known here and the draft stays, as it always did.
const viewConfigRefusals = ref(0)
const viewConfigEdits = new Map<string, { newest: number; open: number; refused: boolean; accepted: number; read: number }>()

// frozen columns (left-prefix) — read via narrow helper; persist merges into view.config
const activeFrozenLeftColumnIds = computed(() => parseFrozenIds(workbench.activeView.value?.config))
function onSetFrozen(frozenLeftColumnIds: string[]) {
  void onPersistActiveViewConfig({
    config: { ...(workbench.activeView.value?.config ?? {}), frozenLeftColumnIds },
  })
}

// frozen top rows (#5863c) — same opaque-config pattern as frozen columns above; view.config is
// freeform JSON, so no backend key allowlist to update (see frozen-rows.ts narrowing).
const activeFrozenTopRowCount = computed(() => parseFrozenTopRowCount(workbench.activeView.value?.config))
function onSetFrozenRows(frozenTopRowCount: number) {
  void onPersistActiveViewConfig({
    config: { ...(workbench.activeView.value?.config ?? {}), frozenTopRowCount },
  })
}

// --- Display prefs persistence (column width / row density / group collapse) ---
// Lighter-weight persist path than updateViewInternal: width/density/collapse never change the row
// SET, so we updateView + loadSheetMeta (refresh activeView.config so the NEXT frozen/agg/pref merge
// sees this write) but NOT loadViewData (no flicker / no wasted page query). Best-effort + silent:
// a non-canManageViews viewer's PATCH is rejected server-side; the optimistic local ref already gave
// instant feedback, and a toast on every failed resize-drag would be noise (owner-deferred decision).
// A member who has canManageViews is refused only when this view's grant was lowered while it was open: they are told,
// the stored values come back, and both reads below fetch the grant again, so the view is locked from then on.
const displayPrefRollbacks = new Map<string, number>()
async function persistDisplayPref(config: Record<string, unknown>) {
  const viewId = workbench.activeViewId.value
  if (!viewId) return
  // A locked view (see isSharedViewSettingsLocked): width / density / collapse stay local, the PATCH is not sent.
  if (isSharedViewSettingsLocked(viewId)) return
  const rollbacks = displayPrefRollbacks.get(viewId) ?? 0
  try {
    await workbench.client.updateView(viewId, { config })
    await workbench.loadSheetMeta(workbench.activeSheetId.value)
  } catch (e: any) {
    if (e?.code !== 'FORBIDDEN' || !caps.canManageViews.value || viewId !== workbench.activeViewId.value) return
    // Sent before a refusal that has already put the stored values back: what is on screen now is newer.
    if ((displayPrefRollbacks.get(viewId) ?? 0) !== rollbacks) return
    displayPrefRollbacks.set(viewId, rollbacks + 1)
    // A form or a record opened earlier left its own copy of the grant, which would win over the one read below.
    for (const held of [standaloneFormViewPermissions, deepLinkedRecordViewPermissions]) {
      held.value = Object.fromEntries(Object.entries(held.value).filter(([id]) => id !== viewId))
    }
    showError(metaCoreLabel('view.settingsLocked', isZh.value))
    columnWidthOverrides.value = {}
    seededDisplayPrefs = null
    seedDisplayPrefs()
    await workbench.loadSheetMeta(workbench.activeSheetId.value)
    await grid.loadViewData(grid.page.value.offset)
  }
}

// Column widths: persisted set merged with the live in-drag overrides (overrides win so a column
// doesn't snap back to the persisted width before the debounced PATCH round-trips).
const activeColumnWidths = computed<Record<string, number>>(() => ({
  ...parseColumnWidths(workbench.activeView.value?.config),
  ...columnWidthOverrides.value,
}))
let columnWidthPersistTimer: ReturnType<typeof setTimeout> | null = null
function onSetColumnWidth(fieldId: string, width: number) {
  // Instant local feedback (fires per-mousemove during a drag — MetaFieldHeader has no resize-end).
  columnWidthOverrides.value = { ...columnWidthOverrides.value, [fieldId]: width }
  // Debounced trailing persist: one drag = one server write. Build the merge from the AUTHORITATIVE
  // local widths (persisted ∪ overrides) so rapid writes are immune to a stale activeView.config.
  if (columnWidthPersistTimer) clearTimeout(columnWidthPersistTimer)
  // Capture the view the drag belongs to: if the user switches views before the debounce elapses,
  // the reseed watch has already cleared the overrides for the OLD view — firing now would both drop
  // the old view's resize AND wrongly PATCH the NEW view with its own widths. Bail on a view change.
  const viewIdAtArm = workbench.activeViewId.value
  columnWidthPersistTimer = setTimeout(() => {
    columnWidthPersistTimer = null
    if (workbench.activeViewId.value !== viewIdAtArm) return
    void persistDisplayPref(mergeColumnWidths(workbench.activeView.value?.config, activeColumnWidths.value))
  }, COLUMN_WIDTH_PERSIST_DEBOUNCE_MS)
}

// Row density: optimistic local ref (set instantly), persist in the background.
function onSetRowDensity(next: RowDensity) {
  rowDensity.value = next
  void persistDisplayPref(mergeRowDensity(workbench.activeView.value?.config, next))
}

// Group collapse: collapsedGroupKeys is controlled child state; flipping a COMPOSITE path key persists
// the scoped {fieldId, fieldIds, collapsedKeys}. Scoped to the ORDERED group field ids (nested grouping)
// so a saved set never collapses unrelated groups after a regroup OR a reorder; `fieldId` = level-1 is
// also written so a legacy single-field reader keeps working.
const activeCollapsedGroupKeys = computed<string[]>(() => collapsedGroupKeys.value)
function onToggleGroup(key: string) {
  const set = new Set(collapsedGroupKeys.value)
  if (set.has(key)) set.delete(key)
  else set.add(key)
  const nextKeys = [...set]
  collapsedGroupKeys.value = nextKeys
  const fieldIds = grid.groupFieldIds.value
  void persistDisplayPref(
    mergeGroupCollapse(workbench.activeView.value?.config, {
      fieldId: fieldIds[0] ?? undefined,
      fieldIds: fieldIds.length ? [...fieldIds] : undefined,
      collapsedKeys: nextKeys,
    }),
  )
}

// Seed + re-seed local display-pref state from the active view's config. Watches config (not just
// the view id) because config arrives async after loadSheetMeta — watching the id alone with
// `immediate` would read an empty config on first mount and never re-seed. Re-seeding is a no-op
// after our own round-trip (persisted === local). Density + collapse re-resolve whenever config or
// the active groupField changes (collapse is scoped to the grouped field).
// A choice that was not saved (a locked view, a viewer without view management) is local: it stays for the same view
// while what the view STORES is unchanged. So the grouping is compared by value (every reload hands a fresh array) and
// each pref is re-seeded only when its stored value moved or the view did.
let seededDisplayPrefs: { viewId: string; density: RowDensity; collapsed: string } | null = null
function seedDisplayPrefs() {
  const viewId = workbench.activeViewId.value
  const density = parseRowDensity(workbench.activeView.value?.config)
  const collapsedKeys = resolveActiveCollapsedKeysForFields(workbench.activeView.value?.config, grid.groupFieldIds.value)
  const collapsed = JSON.stringify([grid.groupFieldIds.value, collapsedKeys])
  const sameView = seededDisplayPrefs?.viewId === viewId
  if (!sameView || seededDisplayPrefs?.density !== density) rowDensity.value = density
  if (!sameView || seededDisplayPrefs?.collapsed !== collapsed) collapsedGroupKeys.value = collapsedKeys
  seededDisplayPrefs = { viewId, density, collapsed }
}
watch(
  [() => workbench.activeViewId.value, () => workbench.activeView.value?.config, () => JSON.stringify(grid.groupFieldIds.value)],
  seedDisplayPrefs,
  { immediate: true },
)
// Clear in-drag width overrides ONLY on a view switch (so view A's widths can't bleed into view B).
// Deliberately NOT keyed on groupFieldId: a regroup mid-drag must not snap the column back — the
// persisted widths still apply through `parseColumnWidths`, and the override stays live until release.
watch(() => workbench.activeViewId.value, () => { columnWidthOverrides.value = {} })

// aggregation footer (#4-3b-1): SERVER-RESPONSE ONLY — never compute aggregates from local rows
const aggregateValues = ref<Record<string, { fn: string; value: number }>>({})
const aggregateTooLarge = ref(false)
const aggregateGroups = ref<import('../api/client').ViewAggregateGroup[]>([]) // #4-3b-2a server per-group subtotals
// #5b: formula dry-run passthrough to the API client (MetaFieldManager is emit-based, so it takes a fn prop)
const dryRunFormulaFn = (params: { sheetId: string; expression: string; sampleValues: Record<string, unknown>; recordId?: string }) =>
  workbench.client.dryRunFormula(params)
// Cross-base link picker (design 2026-06-14). Both fns hit the BARE client —
// NEVER workbench.switchBase / loadBaseContext, which run syncContextState and
// would yank the user's active base/sheet out from under the field config.
// Both endpoints are backend base-read-gated (the FE never recomputes
// readability): listBases returns only bases with a readable sheet;
// loadContext({baseId}).sheets is read-gated and resolves nothing about the
// user's active base.
const listBasesForFieldFn = async () => (await workbench.client.listBases()).bases
const listForeignSheetsForFieldFn = async (baseId: string) =>
  (await workbench.client.loadContext({ baseId })).sheets
// 3c foreign-field picker: read-gated source for the lookup/rollup target + filter field pickers.
const listForeignFieldsForFieldFn = async (sheetId: string) =>
  (await workbench.client.listFields(sheetId)).fields
// 客户反馈 2026-09-24 #4c follow-up: a lookup of a dateTime field shows / exports the target column's wall clock.
// The target's TYPE is not on the lookup field, so resolve it through the same read-gated field listing the
// lookup target picker uses — once per change of the lookup wiring, not per render (lookup-target-fields.ts).
watch(
  () => lookupTargetSignature(grid.fields.value),
  (signature) => {
    if (signature) void loadLookupTargetFields(grid.fields.value, listForeignFieldsForFieldFn)
  },
  { immediate: true },
)
const activeAggregationConfig = computed<Record<string, string>>(() => {
  const raw = workbench.activeView.value?.config?.aggregations
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof k === 'string' && typeof v === 'string') out[k] = v
  return out
})
let aggregateReqSeq = 0
async function loadAggregates() {
  const sheetId = workbench.activeSheetId.value
  const viewId = workbench.activeViewId.value
  const seq = ++aggregateReqSeq // monotonic: a slow stale response must not overwrite a newer one
  if (!sheetId || Object.keys(activeAggregationConfig.value).length === 0) {
    aggregateValues.value = {}
    aggregateTooLarge.value = false
    aggregateGroups.value = []
    return
  }
  try {
    const r = await workbench.client.aggregateView({
      sheetId,
      viewId: viewId || undefined,
      search: searchText.value || undefined,
      viewerFilter: grid.viewerFilterParam?.value,
      manualRowsOnly: manualRowsOnly.value || undefined,
      batchRows: batchRows.value,
    })
    if (seq !== aggregateReqSeq) return // a newer request superseded this one
    aggregateValues.value = r.aggregates ?? {}
    aggregateGroups.value = r.groups ?? []
    aggregateTooLarge.value = false
  } catch (e) {
    if (seq !== aggregateReqSeq) return
    aggregateValues.value = {} // NO local fallback — keeps the "filtered set, not page rows" contract
    aggregateGroups.value = []
    aggregateTooLarge.value = (e as { code?: string })?.code === 'AGGREGATE_TOO_LARGE'
  }
}
watch(
  [rowScopeKey, () => workbench.activeViewId.value, () => workbench.activeSheetId.value, () => JSON.stringify(activeAggregationConfig.value), () => searchText.value, () => grid.viewerFilterParam?.value],
  ([rowScope], [previousRowScope]) => {
    if (rowScope !== previousRowScope) {
      aggregateValues.value = {}
      aggregateGroups.value = []
      aggregateTooLarge.value = false
    }
    void loadAggregates()
  },
  { immediate: true },
)
// A newly applied filter (or someone else's, once read) changes the totals too. Entering a view already loads them
// (above); its first read does so again only if the filter is not the one the view had when last seen.
const seenFilterKeys = new Map<string, string>()
watch(() => grid.appliedFilter?.value?.key ?? null, (key) => {
  if (key === null) return
  const viewId = workbench.activeViewId.value
  const seen = seenFilterKeys.get(viewId)
  seenFilterKeys.set(viewId, key)
  if (seen !== undefined && seen !== key) void loadAggregates()
})

// A5: full-column scale stats. Fetch min/max/count over the WHOLE filtered + permission-masked column for
// every auto-range numeric data-bar/color-scale field, so the gradient/bar denominator is correct across
// pages. Lazy (only fields with such a rule), cached per view+filter+search, server enforces the leak gate
// (a denied/tainted/non-numeric column returns no stats → we keep the page-local fallback for it).
let scaleStatsReqSeq = 0
async function loadScaleStats() {
  const sheetId = workbench.activeSheetId.value
  const viewId = workbench.activeViewId.value
  const statsFields = autoScaleStatsFieldIds.value
  const seq = ++scaleStatsReqSeq // monotonic: a slow stale response must not overwrite a newer one
  if (!sheetId || statsFields.length === 0) {
    scaleServerStats.value = {} // no scale rules need a full-column min/max → drop to page-local
    return
  }
  try {
    const r = await workbench.client.aggregateView({
      sheetId,
      viewId: viewId || undefined,
      search: searchText.value || undefined,
      viewerFilter: grid.viewerFilterParam?.value,
      manualRowsOnly: manualRowsOnly.value || undefined,
      batchRows: batchRows.value,
      statsFields,
    })
    if (seq !== scaleStatsReqSeq) return // a newer request superseded this one
    scaleServerStats.value = r.stats ?? {}
  } catch {
    if (seq !== scaleStatsReqSeq) return
    // 413 (too large) / 422 (computed-filter view) / network → clear so buildFieldScaleMap falls back to
    // the page-local min/max for these fields (the existing, correct degradation — never an error surface).
    scaleServerStats.value = {}
  }
}
// Idle-gated trigger (race-free): the server reads the PERSISTED view filterInfo. A filter APPLY routes
// through grid.applySortFilter → loadViewData, which sets grid.loading=true BEFORE it awaits
// persistSortFilter, so the loading true→false edge fires AFTER the filter is persisted and the grid
// filter refs agree with it. View-switch / search / pagination / scale-rule edits all flow through here.
//
// The key holds the filter the rows were READ with (grid.appliedFilter), never the toolbar's: a staged edit is not on
// the server yet, so keying on it would file the old filter's bounds under the new one and skip the fetch after 应用.
const scaleStatsKey = () => JSON.stringify([
  workbench.activeSheetId.value,
  workbench.activeViewId.value,
  grid.appliedFilter?.value?.key ?? null,
  searchText.value,
  grid.viewerFilterParam?.value ?? null,
  rowScopeKey.value,
  autoScaleStatsFieldIds.value,
])
let lastScaleStatsKey = ''
watch(
  // Triggers = idle-safe signals only. Filter APPLY is captured by the grid.loading edge (every apply goes
  // through loadViewData); draft filter mutations are deliberately absent so they cannot trigger/dedup-advance.
  [
    rowScopeKey,
    () => grid.loading.value,
    () => workbench.activeSheetId.value,
    () => workbench.activeViewId.value,
    () => searchText.value,
    () => autoScaleStatsFieldIds.value.join(','),
  ],
  ([rowScope], [previousRowScope]) => {
    if (rowScope !== previousRowScope) {
      scaleStatsReqSeq++
      scaleServerStats.value = {}
      lastScaleStatsKey = ''
    }
    // Pure decision (unit-tested in multitable-cf-scale): skip while loading, skip on unchanged key,
    // otherwise fetch + adopt the new key. The key holds the applied filter, so a staged edit can
    // neither fetch nor advance lastScaleStatsKey.
    const decision = decideScaleStatsRefetch({ loading: grid.loading.value, key: scaleStatsKey(), lastKey: lastScaleStatsKey })
    if (!decision.fetch) return
    lastScaleStatsKey = decision.key
    void loadScaleStats()
  },
  { immediate: true },
)

// Nested grouping: setGroupFields PERSISTS groupInfo (server reads it to compute per-level subtotals),
// so re-aggregate only AFTER the persist resolves — otherwise the request would read the stale
// groupInfo and the new level's subtotals would never appear. Local display-grouping updates instantly
// from grid.groupFields (reactive) regardless.
async function onSetGroupFields(fieldIds: string[]) {
  await grid.setGroupFields(fieldIds)
  await loadAggregates()
}
function onSetAggregation(payload: { fieldId: string; fn: string | null }) {
  const next = { ...activeAggregationConfig.value }
  if (payload.fn) next[payload.fieldId] = payload.fn
  else delete next[payload.fieldId]
  void onPersistActiveViewConfig({
    config: { ...(workbench.activeView.value?.config ?? {}), aggregations: next },
  })
  // the watch on activeAggregationConfig re-fires loadAggregates once the persisted view reloads
}

async function updateViewInternal(
  viewId: string,
  input: {
    name?: string
    config?: Record<string, unknown>
    filterInfo?: Record<string, unknown>
    sortInfo?: Record<string, unknown>
    groupInfo?: Record<string, unknown>
  },
  notify: boolean,
  options: { discardToolbarEdits?: boolean } = {},
): Promise<false | 'read' | 'unread'> {
  // A locked view (see isSharedViewSettingsLocked): say why instead of sending a PATCH the server refuses.
  if (isSharedViewSettingsLocked(viewId)) {
    showError(metaCoreLabel('view.settingsLocked', isZh.value))
    return false
  }
  // 客户反馈 2026-09-24 #5 / #6075 round 2: a 视图管理 save of the current view's sort/filter rewrites them behind the
  // toolbar. Staged, unapplied toolbar edits were made against the old rules — drop them, so the reload below
  // re-syncs the toolbar from the saved view instead of PATCHing them over it. Dropped BEFORE the PATCH is sent
  // (round 3, S3): a realtime reload or a pending search reload that runs while it is in flight would otherwise still
  // PATCH the staged edits over the dialog's save. If the save fails, they are put back (restore no-ops when a load
  // re-synced the toolbar meantime).
  const restoreToolbarEdits = options.discardToolbarEdits ? grid.discardUnappliedSortFilterEdits() : null
  try {
    await workbench.client.updateView(viewId, input)
  } catch (e: any) {
    restoreToolbarEdits?.()
    showError(e.code === 'FORBIDDEN' ? wb('toast.viewSettingSaveFailed', isZh.value) : e.message ?? wb('toast.viewUpdateFailed', isZh.value))
    return false
  }
  // …and again once it succeeded: an edit staged WHILE the PATCH was in flight (a realtime reload may have re-synced the
  // toolbar to the pre-save rules meanwhile) was made against those rules too — as onConfigReverted does for a revert.
  if (options.discardToolbarEdits) grid.discardUnappliedSortFilterEdits()
  let read = false
  try {
    read = await workbench.loadSheetMeta(workbench.activeSheetId.value) !== false
    await grid.loadViewData(grid.page.value.offset)
    if (notify) showSuccess(wb('toast.viewSettingsSaved', isZh.value))
  } catch (e: any) { showError(e.message ?? wb('toast.viewUpdateFailed', isZh.value)) }
  return read ? 'read' : 'unread'
}

async function onDeleteView(viewId: string) {
  // S3 (2026-09-25 review): loadSheetMeta below re-syncs the view list AND resets activeViewId (it
  // falls back to views[0] once the deleted view is gone), so checking `activeViewId.value ===
  // viewId` AFTER the reload never matches — the exit (and the fallback selectView) silently never
  // ran. Capture whether the deleted view was active BEFORE the reload.
  if (isSharedViewSettingsLocked(viewId)) return showError(metaCoreLabel('view.settingsLocked', isZh.value))
  const wasActive = workbench.activeViewId.value === viewId
  if (wasActive && !canLeaveHandoff()) return
  try {
    await workbench.client.deleteView(viewId)
    await workbench.loadSheetMeta(workbench.activeSheetId.value)
    if (wasActive) {
      workbench.selectView(workbench.views.value[0]?.id ?? '')
      exitDashboard()
    }
  } catch (e: any) { showError(e.message ?? wb('toast.viewDeleteFailed', isZh.value)) }
}

async function onSheetPermissionsUpdated() {
  try {
    await workbench.loadSheetMeta(workbench.activeSheetId.value)
    await grid.loadViewData(grid.page.value.offset)
    if (selectedRecordId.value) {
      await refreshSelectedRecordContext(selectedRecordId.value)
    }
  } catch (e: any) {
    showError(e.message ?? wb('toast.sheetAccessRefreshFailed', isZh.value))
  }
}

async function loadPermissionEntries() {
  const sheetId = workbench.activeSheetId.value
  if (!sheetId) return
  try {
    const [fpResult, vpResults] = await Promise.all([
      workbench.client.listFieldPermissions(sheetId).catch(() => ({ items: [] })),
      Promise.all(
        workbench.views.value.map((v) =>
          workbench.client.listViewPermissions(v.id).catch(() => ({ items: [] })),
        ),
      ),
    ])
    fieldPermissionEntries.value = fpResult.items ?? []
    viewPermissionEntries.value = vpResults.flatMap((r) => r.items ?? [])
  } catch {
    fieldPermissionEntries.value = []
    viewPermissionEntries.value = []
  }
}

async function onFieldPermissionUpdated() {
  await loadPermissionEntries()
  await grid.loadViewData(grid.page.value.offset)
}

async function onViewPermissionUpdated() {
  await loadPermissionEntries()
  await workbench.loadSheetMeta(workbench.activeSheetId.value)
}

// --- Sheet management ---
async function onOpenAssistantTable({ baseId, sheetId, viewId }: AssistantTableResult): Promise<void> {
  const result = await requestExternalContextSync({ baseId, sheetId, viewId }, { confirmIfBlocked: true })
  if (result.status === 'failed') throw new Error('Unable to open assistant table')
}

async function onRefreshAssistantSummaryFields(sheetId: string, viewId: string): Promise<boolean> {
  const isCurrentSession = captureBaseSession()
  const isCurrent = () => isCurrentSession()
    && workbench.activeSheetId.value === sheetId
    && workbench.activeViewId.value === viewId
  if (!isCurrent() || !await workbench.loadSheetMeta(sheetId, { viewId }) || !isCurrent()) return false
  await grid.reloadCurrentPage()
  return isCurrent()
}

async function onOpenAssistantFollowUpSource(source: FollowUpSource): Promise<void> {
  const isCurrentSession = captureBaseSession()
  if (!isCurrentSession() || workbenchBusy.value) throw new Error('Source access unavailable')
  if (!confirmDiscardContextChanges()) return
  if (hasUnsavedWorkbenchDrafts.value) discardWorkbenchDraftsForExternalContextChange()
  const applied = await moveContext(() => workbench.syncExternalContext(source))
  if (!isCurrentSession()) return
  const isCurrentSource = () => isCurrentSession() && externalContextMatchesWorkbench(source)
  if (!applied || !isCurrentSource()) throw new Error('Source access unavailable')
  exitDashboard()
  recordWorkbenchShellRecentBase()
  await resolveDeepLink(source.recordId, { isCurrentEvidence: isCurrentSource })
}

async function onCreateSheet(name: string) {
  if (!canCreateBasesAndSheets.value) {
    showError(wb('toast.sheetCreateBlocked', isZh.value))
    return
  }
  if (!confirmDiscardContextChanges()) return
  try {
    const res = await sheetOperation(() => workbench.client.createSheet({ name, baseId: workbench.activeBaseId.value || undefined, seed: true }))
    const ok = await moveContext(() => workbench.syncExternalContext({
      baseId: (res.sheet.baseId ?? workbench.activeBaseId.value) || undefined,
      sheetId: res.sheet.id,
    }))
    if (!ok) {
      showError(workbench.error.value ?? wb('toast.sheetRefreshFailed', isZh.value))
      return
    }
    exitDashboard() // S4 (2026-09-25 review)
  } catch (e: any) { showError(e.message ?? wb('toast.sheetCreateFailed', isZh.value)) }
}

// Rename gates server-side on canManageFields — the affordance is hidden client-side for that
// same reason (MetaSheetViewRail's canManageFields prop), but a 403 here (stale capability, a
// role change mid-session) still surfaces through the same showError path as every other mutation
// on this file, never a silent no-op. Refreshed the same way onUpdateField refreshes field
// changes: workbench.loadSheetMeta re-pulls the base's full sheet list (renamed sheet included)
// regardless of whether sheetId is the currently active sheet.
async function onRenameSheet(sheetId: string, name: string) {
  try {
    await workbench.client.renameSheet(sheetId, name)
    await workbench.loadSheetMeta(workbench.activeSheetId.value)
  } catch (e: any) { showError(e.message ?? wb('toast.sheetRenameFailed', isZh.value)) }
}

// Whole-sheet soft delete (DELETE /api/multitable/sheets/:id). The rail only shows the trash button
// for the SELECTED sheet when the server-derived `canDeleteSheet` bit is true, and this handler
// re-checks that bit so a stale rail can never issue the request. Confirm first — the same
// window.confirm idiom every other destructive prompt in this file uses — with copy that names the
// sheet and states the consequence (records hidden with it; lifecycle-authorized recycle-bin restore).
// Refusals are coded (409 SHEET_PLUGIN_MANAGED / SHEET_SYSTEM_MANAGED, 404 SHEET_DELETED) and get
// plain-language toasts by CODE; anything else surfaces the server message or the generic toast.
//
// Refresh: if the deleted sheet is the ACTIVE one, re-pull the base with `loadBaseContext(baseId)`
// — NOT `switchBase`, which short-circuits to `return true` for the same base with no sheetId
// (useMultitableWorkbench.ts) and would leave the workbench pointing at a sheet that no longer
// exists. /context with only baseId selects the first remaining readable sheet server-side, and
// syncContextState falls back to the first listed sheet (or '' when the base is now empty — the
// existing no-sheet state). If another sheet was deleted, `loadSheetMeta` re-pulls the list the way
// onRenameSheet does.
async function onDeleteSheet(sheetId: string) {
  if (!canDeleteSheet.value) return
  const target = workbench.sheets.value.find((s) => s.id === sheetId)
  if (!window.confirm(fmtSheetDeleteConfirm(target?.name ?? sheetId, isZh.value))) return
  try {
    await sheetOperation(() => workbench.client.deleteSheet(sheetId))
  } catch (e: any) {
    showError(fmtSheetDeleteErrorMessage(e, isZh.value))
    if (e?.code === 'SHEET_DELETED') await workbench.loadSheetMeta(workbench.activeSheetId.value)
    return
  }
  showSuccess(wb('toast.sheetDeleted', isZh.value))
  if (sheetId === workbench.activeSheetId.value) {
    const ok = await moveContext(() => workbench.loadBaseContext(workbench.activeBaseId.value))
    if (!ok) showError(workbench.error.value ?? wb('toast.sheetRefreshFailed', isZh.value))
    exitDashboard() // S4 (2026-09-25 review)
  } else {
    await workbench.loadSheetMeta(workbench.activeSheetId.value)
  }
}

// --- 复制数据表（含数据）S1 (ADR docs/development/multitable-copy-sheet-with-data-adr-20260926.md) ---
// Entry ① = the rail's copy button (selected sheet only); entry ② = the 「存为模板」 dialog's hand-off
// link. Both are gated on the server-derived `canCopySheet` bit, read straight off the /context
// capabilities object exactly like canDeleteSheet (`=== true`): an old backend without the key, a legacy
// role-string source, or a stale object all fail CLOSED (no entry anywhere). Hiding is UX only — the
// copy route re-runs the full-table-read and Base-writable gates. Entry ③ (template center) is S4.
const canCopySheet = computed(() => capabilitySource.value?.canCopySheet === true)
const showCopySheetDialog = ref(false)
// Pinned when the dialog opens, so a sheet switch underneath can never retarget an open dialog.
const copySheetSourceId = ref('')
const copySheetSourceName = computed(() => workbench.sheets.value.find((s) => s.id === copySheetSourceId.value)?.name ?? '')
// S1 target = the source sheet's Base (the active one); shown disabled in the dialog.
const copySheetBaseName = computed(() => bases.value.find((b) => b.id === activeBaseId.value)?.name ?? '')
const copySheetFieldChoices = computed(() => workbench.fields.value.map((f) => ({ id: f.id, name: f.name })))
const copySheetViewChoices = computed(() => workbench.views.value.map((v) => ({ id: v.id, name: v.name })))

function onOpenCopySheet(sheetId?: string): void {
  const target = sheetId || workbench.activeSheetId.value
  // The bit describes the ACTIVE sheet only; a request for any other sheet (stale rail) is refused.
  if (!canCopySheet.value || !target || target !== workbench.activeSheetId.value) return
  // Success navigates to the copy, so ask about unsaved edits up front — same order as onCreateSheet.
  if (!confirmDiscardContextChanges()) return
  copySheetSourceId.value = target
  showCopySheetDialog.value = true
}

function openCopySheetFromSaveTemplate(): void {
  closeSaveSheetAsTemplate()
  onOpenCopySheet()
}

function closeCopySheetDialog(): void {
  showCopySheetDialog.value = false
}

async function onCopySheetCopied(result: CopySheetResult): Promise<void> {
  showCopySheetDialog.value = false
  // Same refresh + select path as onCreateSheet: /context for the new sheet re-pulls the Base's sheet
  // list (the copy included, with its copiedFrom badge) and makes it the active sheet.
  const ok = await moveContext(() => workbench.syncExternalContext({
    baseId: (result.sheet.baseId ?? activeBaseId.value) || undefined,
    sheetId: result.sheet.id,
  }))
  if (!ok) {
    showError(workbench.error.value ?? wb('toast.sheetRefreshFailed', isZh.value))
    return
  }
  exitDashboard()
  showSuccess(copySheetSuccessToast(result.sheet.name, result.summary, result.replayed, isZh.value))
  if (result.formulaRecompute?.failed) showError(copySheetLabel('copySheet.formulaRecomputeFailed', isZh.value))
}

// --- Base management ---
async function loadBases(opts?: { force: boolean }) {
  const isCurrent = captureBaseSession()
  try {
    const data = opts ? await workbench.client.listBases(opts) : await workbench.client.listBases()
    if (!isCurrent()) return
    bases.value = data.bases ?? []
    // When the URL anchors on a sheetId, defer base selection — the sheet
    // may belong to a base that is NOT the user's first one. Auto-picking
    // bases[0] caused /api/multitable/context to return 403 because the
    // requested sheet does not live under that base, which silently broke
    // the workbench composable's views.value (and any view-config such
    // as Gantt's dependencyFieldId that has no resolver fallback).
    // The downstream onMounted flow uses loadSheetMeta(sheetId) which
    // hits /context with the sheetId only and lets the backend resolve
    // the correct base.
    if (!workbench.activeBaseId.value && !props.sheetId && bases.value.length) {
      workbench.selectBase(bases.value[0].id)
    }
  } catch { /* silent */ }
}

// A2 (2026-09-25, 客户反馈 2026-09-24 #6, 裁定见 PR #6074): once the dashboard is open, none of the
// sidebar navigation paths reset `showDashboardView` — there was no way back to the grid short of
// re-clicking the toggle button itself. This one-line helper is called from every path below
// (including the early-return "already active" branches, so re-clicking the current sheet/view
// while the dashboard is open also returns to the grid instead of doing nothing).
function exitDashboard() {
  showDashboardView.value = false
}

function toggleDashboard() {
  if (!showDashboardView.value && !canLeaveHandoff()) return
  showDashboardView.value = !showDashboardView.value
}

let baseSelection = 0

async function onSelectBase(baseId: string) {
  const isCurrent = captureBaseSession()
  if (!isCurrent()) return
  const alreadyActive = baseId === workbench.activeBaseId.value
  // A declined switch leaves the dashboard open. Reselecting its current base
  // closes it and lets the workbench invalidate any pending switch.
  if (!alreadyActive && !confirmDiscardContextChanges()) return
  const selection = ++baseSelection
  exitDashboard()
  const ok = await moveContext(() => workbench.switchBase(baseId))
  if (!isCurrent() || selection !== baseSelection || alreadyActive) return
  if (!ok) {
    showError(workbench.error.value ?? wb('toast.baseLoadFailed', isZh.value))
    return
  }
  rememberWorkbenchBaseOpen(baseId)
}

function onToggleFavoriteBase(baseId: string) {
  favoriteBaseIds.value = toggleFavoriteBaseId(baseId)
}

function rememberWorkbenchBaseOpen(baseId: string) {
  rememberRecentBase(baseId)
  // 最近 / Recent (top bar): a base open is recorded here, by the workbench, not from the route: a
  // sheet link does not always name its base, and a base picked inside the workbench does not
  // change the route. Reached when an open's context loaded and when a switch succeeded (a context
  // applied after mount is recorded in applyExternalContext). Per user
  // and ids only (utils/shellRecentOpens.ts). (The base picker's list above is per user as well:
  // multitable/utils/base-local-state.ts.)
  recordWorkbenchShellRecentBase()
}

// Callers reach this only after a successful open or switch; a base without a resolved sheet and
// view is not recorded (its row could not be opened again).
function recordWorkbenchShellRecentBase() {
  const baseId = workbench.activeBaseId.value ?? ''
  const sheetId = workbench.activeSheetId.value ?? ''
  const viewId = workbench.activeViewId.value ?? ''
  if (!baseId || !sheetId || !viewId) return
  recordShellRecentBaseOpen(baseId, sheetId, viewId)
}

// Returns whether the active sheet is now `sheetId`: true if already there or switched, false if the
// user cancelled the discard-unsaved-changes confirm. Callers that depend on the switch (e.g. the
// notification bell's click-to-locate) MUST honor a false return.
function onSelectSheet(sheetId: string): boolean {
  // N1 (2026-09-25 review): same reasoning as onSelectBase — do not exit until the switch is
  // actually going to happen, so a cancelled discard-changes confirm leaves the dashboard open.
  if (sheetId === workbench.activeSheetId.value) {
    exitDashboard()
    return true
  }
  if (!confirmDiscardContextChanges()) return false
  exitDashboard()
  workbench.selectSheet(sheetId)
  return true
}

let notificationNavigation = 0
watch(
  [workbench.activeBaseId, workbench.activeSheetId, workbench.activeViewId],
  ([, sheet], [, previousSheet, previousView]) => {
    // A sheet switch resolves its base and initial view after the bell has started the lookup.
    if (sheet !== previousSheet || previousView) notificationNavigation += 1
  },
  { flush: 'sync' },
)

// Notification Center S1 — click-to-locate from the bell. Switch to the notification's sheet first
// (resolveDeepLink resolves against the active sheet); a same-sheet target skips the switch. If the
// switch is cancelled (unsaved-changes discard declined), do NOT locate — that would look the record
// up in the wrong sheet and report not-found.
async function onNotificationNavigate(payload: { sheetId: string; recordId: string }) {
  const sameSheet = payload.sheetId === workbench.activeSheetId.value
  if (payload.sheetId && !sameSheet) {
    // The different-sheet case delegates entirely to onSelectSheet, which (N1, 2026-09-25 review)
    // only exits the dashboard once the switch actually happens — a cancelled discard-changes
    // confirm here must leave the dashboard open, not close it and then abort the navigate.
    if (!onSelectSheet(payload.sheetId)) return
  } else {
    // A2: a same-sheet locate skips onSelectSheet (and its own exitDashboard call) entirely, so this
    // path needs its own reset — otherwise locating a record while the dashboard is open would leave
    // the dashboard showing instead of surfacing the record. No confirm gates this branch (nothing is
    // switching), so exiting unconditionally here is safe.
    exitDashboard()
  }
  // Supersede a route even when its sheet change is still finishing and the record read has not started.
  routeRecordGeneration++
  const navigation = ++notificationNavigation
  const isCurrentSession = captureBaseSession()
  await resolveDeepLink(payload.recordId, {
    notification: { sameSheet, isCurrent: () => navigation === notificationNavigation && isCurrentSession() },
  })
}

function onSelectView(viewId: string) {
  // N1 (2026-09-25 review): same reasoning as onSelectBase/onSelectSheet.
  if (viewId === workbench.activeViewId.value) {
    exitDashboard()
    return
  }
  if (!confirmDiscardContextChanges()) return
  exitDashboard()
  // An explicit choice supersedes a bell lookup even before the initial view has loaded.
  notificationNavigation += 1
  workbench.selectView(viewId)
}

function onOpenImportModal() {
  importCreateFieldsError.value = null
  importCreatedFieldColumns.value = null
  showImportModal.value = true
}

function flushActiveFieldEdit() {
  // Drawer text/longText (and other text-like) fields commit on the input's
  // native `change`, which only fires on blur. Closing the drawer or reloading
  // without blurring drops the edit (#1672) — unlike select/checkbox, which
  // commit on selection. Force-blur the focused control so its change event
  // fires -> emit('patch') -> onDrawerPatch -> patchCell, same path as the grid.
  const el = document.activeElement as HTMLElement | null
  if (el && typeof el.blur === 'function') el.blur()
}

// Record inspector v3 (2026-09-05, PR-A §1.1, W2 lock §3.1 erratum W2-E2 / §4 item 2): close
// (× or Esc, routed through `onInspectorKeydown` → this same `close` emit) now sets
// `inspectorOpen=false` and RETAINS `selectedRecordId` — a graft from P2/P3 (row highlight/collab
// cursor survive; Shift+Space reopens instantly). The `flushActiveFieldEdit` → discard-guard →
// `showComments=false` → `resetCommentInteractionState` order is unchanged. Round 4 (2026-09-05,
// refuter P2): the opener is consumed by this close — the inspector restores focus from the target it
// captured on ITS open edge, not from the prop at close time — so it is cleared here, last, and can
// no longer be inherited by a later open that did not come from that element (see `selectRecord`'s
// open branch for the open-side half of the same fix).
function onCloseDrawer() {
  const restoreDrawerFocus = releaseDrawerFocus('close')
  if (!restoreDrawerFocus) flushActiveFieldEdit()
  if (!confirmDiscardRecordChanges()) {
    void restoreDrawerFocus?.()
    return
  }
  inspectorOpen.value = false
  showComments.value = false
  resetCommentInteractionState()
  inspectorOpenerEl.value = null
}

// W2 S4 (OD-W2-7=b, lock "收编 showComments 分支"): comments is now a tab inside the single
// inspector, not a second drawer with its own open/close state — there is no "close JUST comments"
// affordance anymore (MetaCommentsPanel has no header/close chrome of its own, lock §2). So this
// simplifies to an OPEN-only action: request the comments tab (via the `openComments` prop →
// MetaRecordInspector's watch, see that component's file-header comment) and reset the scoped
// comment-field/reply/edit context back to "new top-level comment" — the SAME reset this function
// already did on its own open branch. Clicking the header comment-toggle button while ALREADY on
// the comments tab now just re-runs that reset (a mild behavior change from the old toggle-closes
// semantics; there is no other way to "close comments only" left in the UI — closing the whole
// inspector via its own × already discards a comment draft the same way, `hasRecordScopedDrafts`
// already includes `hasCommentDraft`, see `confirmDiscardRecordChanges`).
function onToggleComments() {
  // This button also resets an edit from the Details tab. Ask before dropping its draft.
  if (!confirmDiscardCommentEdit()) return
  showComments.value = true
  highlightedCommentId.value = null
  pendingCommentRead = null
  selectedCommentFieldId.value = null
  selectedReplyCommentId.value = null
  // #5813 follow-up: ending an active EDIT here must also drop the edited text, as
  // `onCancelCommentEdit` does — otherwise the composer keeps the body but loses the edit's mention
  // snapshot, and Send posts it as a NEW comment with `mentions: []`. A new-comment draft is kept.
  if (selectedEditingCommentId.value) commentDraft.value = ''
  selectedEditingCommentId.value = null
  void commentInboxState.refreshUnreadCount().catch(() => undefined)
}

function onToggleFieldComments(field: MetaField) {
  if (!selectedRecordId.value) return
  highlightedCommentId.value = null
  pendingCommentRead = null
  selectedCommentFieldId.value = field.id
  selectedReplyCommentId.value = null
  selectedEditingCommentId.value = null
  showComments.value = true
  commentDraft.value = ''
  void loadCommentsForRecord(selectedRecordId.value)
}

function onOpenRecordComments(recordId: string) {
  void selectRecord(recordId, { openComments: true })
}

function onOpenGridFieldComments(payload: { recordId: string; fieldId: string }) {
  void selectRecord(payload.recordId, { openComments: true, targetFieldId: payload.fieldId })
}

function onReplyToComment(commentId: string) {
  selectedReplyCommentId.value = commentId
  selectedEditingCommentId.value = null
  showComments.value = true
}

function onCancelCommentReply() {
  selectedReplyCommentId.value = null
}

function onCancelCommentEdit() {
  selectedEditingCommentId.value = null
  commentDraft.value = ''
}

function canLeaveHandoff() {
  if (handoffSubmitting.value) {
    showError(isZh.value ? '交接正在提交，请等待结果后再切换。' : 'Wait for the handoff submission before switching.')
    return false
  }
  return !handoffDraft.value || window.confirm(isZh.value
    ? '当前交接尚未提交。切换后将丢弃本次编辑，是否继续？'
    : 'This handoff is not submitted. Switch and discard your changes?')
}

// The composer is closed while a move to another sheet is under way: a comment begun then would be dropped unasked.
// `sheetOperations`: requests after which the workbench moves by itself, each until it is answered.
// `contextMove`: the move itself, over once the workbench loads nothing any more. An unanswered one that was cancelled
// or replaced closes nothing, and one answered at once does not end another that is still loading.
const sheetOperations = ref(0)
const contextMove = ref(false)
const commentComposerClosed = computed(() => sheetOperations.value > 0 || contextMove.value)
watch(() => workbench.loading.value, (loading) => { if (!loading) contextMove.value = false }, { flush: 'sync' })
async function sheetOperation<T>(operation: () => Promise<T>): Promise<T> {
  sheetOperations.value++
  try {
    return await operation()
  } finally {
    sheetOperations.value--
  }
}
async function openSavedRow(recordId: string, options: { isCurrentOpen: () => boolean }) {
  if (pendingExternalContext.value || !options.isCurrentOpen()) return
  const generation = contextMoveGeneration
  const move = replayingExternalContext?.generation === generation ? replayingExternalContext.result : activeMove
  // Only a failed switch leaves the saved row to open on the source sheet.
  if (move && (await move.catch(() => undefined)) !== false) return
  const isCurrentOpen = () => generation === contextMoveGeneration && !activeMove
    && !pendingExternalContext.value && !replayingExternalContext && options.isCurrentOpen()
  if (isCurrentOpen()) await resolveDeepLink(recordId, { isCurrentOpen })
}

async function moveContext(move: () => Promise<boolean>): Promise<boolean> {
  const generation = ++contextMoveGeneration
  contextMove.value = true
  try {
    activeMove = move()
    return await activeMove
  } finally {
    if (generation === contextMoveGeneration) activeMove = null
    if (!workbench.loading.value) contextMove.value = false
  }
}

function confirmDiscardContextChanges() {
  if (prefilledManualRowSaving.value || yidaTargets.value?.rotationUnresolved) return false
  if (handoffSubmitting.value) return canLeaveHandoff()
  if (!hasUnsavedWorkbenchDrafts.value) return true
  return window.confirm(wb('confirm.discardContextChanges', isZh.value))
}

function confirmDiscardRecordChanges() {
  if (!hasRecordScopedDrafts.value) return true
  return window.confirm(wb('confirm.discardRecordChanges', isZh.value))
}

// #5813: only an in-progress EDIT with text is at stake (a new-comment draft is kept by
// `onToggleComments`); `hasRecordScopedDrafts` is not reused because a dirty form alone must not prompt.
function confirmDiscardCommentEdit() {
  if (!selectedEditingCommentId.value || !hasCommentDraft.value) return true
  return window.confirm(wb('confirm.discardCommentEdit', isZh.value))
}

function discardWorkbenchDraftsForExternalContextChange() {
  if (rejectedManualRowDraft.value) closeManualRowDialog()
  handoffPanel.value?.discardDraft()
  formDirty.value = false
  fieldManagerDirty.value = false
  viewManagerDirty.value = false
  importDirty.value = false
  commentDraft.value = ''
  formSuccessMessage.value = null
  formErrorMessage.value = null
  formFieldErrors.value = {}
  showComments.value = false
  resetCommentInteractionState()
  selectedRecordId.value = null
  deepLinkedRecord.value = null
  deepLinkedRecordLinkSummaries.value = {}
  deepLinkedRecordPersonSummaries.value = {}
  deepLinkedRecordAttachmentSummaries.value = {}
  deepLinkedRecordCommentsScope.value = null
  showImportModal.value = false
  importResult.value = null
  importAbortController.value = null
}

// Cell writes the grid has not had an answer for yet (waiting for their record's turn, or out): leaving the page now
// may lose them. Asked by the leave-page prompts only, and not part of `hasBlockingUnloadState`, which also defers an
// external context sync. A grid without the count reads as none.
function pendingCellWrites(): number {
  return grid.pendingCellWriteCount?.value ?? 0
}

function confirmPageLeave() {
  if (yidaTargets.value?.rotationUnresolved && !yidaTargets.value.mayLeave()) return false
  if (workbenchSaving.value || pendingCellWrites() > 0) {
    return window.confirm(wb('confirm.pageLeaveBusy', isZh.value))
  }
  if (!hasUnsavedWorkbenchDrafts.value) return true
  return window.confirm(wb('confirm.pageLeaveDirty', isZh.value))
}

function normalizeExternalContext(input: { baseId?: string; sheetId?: string; viewId?: string }) {
  return {
    baseId: input.baseId ?? '',
    sheetId: input.sheetId ?? '',
    viewId: input.viewId ?? '',
  }
}

function serializeExternalContext(input: { baseId: string; sheetId: string; viewId: string }) {
  return `${input.baseId}::${input.sheetId}::${input.viewId}`
}

// #5750: the incoming baseId is what the embedding host / URL says, while activeBaseId is what the
// LOADED CONTEXT said (useMultitableWorkbench.syncContextState overwrites it with ctx.base.id /
// ctx.sheet.baseId). Comparing the two verbatim makes this fast path miss forever whenever they
// spell the same base differently, and a host that re-sends the same context on a timer then
// re-enters applyExternalContext -- plus the busy / unsaved-draft defer toasts -- every tick.
// A sheet belongs to exactly one base, so once the ACTIVE sheet is known (from the loaded sheet
// list) to live in the active base, the requested base id carries nothing the sheet id does not
// already carry. It is only ignored, never trusted: the caller still requires the sheet id (and the
// view id) to equal the active one, so a foreign base can never select a sheet through this path,
// and an unknown active sheet (empty/not-yet-loaded sheet list) keeps the strict comparison.
function externalContextBaseMatchesWorkbench(inputBaseId: string) {
  const activeBaseId = workbench.activeBaseId.value ?? ''
  if (inputBaseId === activeBaseId || !inputBaseId) return true
  if (!activeBaseId) return false
  // A base id this workbench KNOWS (it is in the loaded base list) is never a different spelling of
  // the active base -- it is a real base switch request. Ignoring it would answer 'applied' to a
  // host that posted only { baseId } (handleNavigateMessage fills sheetId/viewId in from the
  // current ones) while nothing switched; that request has to go down the normal path and fail
  // loudly, as it did before this fast path existed.
  if (bases.value.some((base) => base.id === inputBaseId)) return false
  const activeSheet = workbench.sheets.value.find((sheet) => sheet.id === (workbench.activeSheetId.value ?? ''))
  return !!activeSheet && activeSheet.baseId === activeBaseId
}

function externalContextMatchesWorkbench(input: { baseId: string; sheetId: string; viewId: string }) {
  return externalContextBaseMatchesWorkbench(input.baseId) &&
    input.sheetId === (workbench.activeSheetId.value ?? '') &&
    input.viewId === (workbench.activeViewId.value ?? '')
}

function getCurrentExternalContext() {
  return {
    baseId: workbench.activeBaseId.value ?? '',
    sheetId: workbench.activeSheetId.value ?? '',
    viewId: workbench.activeViewId.value ?? '',
  }
}

// #5750 follow-up (review round 2): which triple an 'applied' result echoes. getCurrentExternalContext()
// reads the LIVE refs, and every caller below reads them AFTER an await -- loadBaseContext applies the
// context and only THEN awaits /fields, so a rail click (selectSheet/selectView) or a second overlapping
// sync can move the active triple inside that window. useMultitableWorkbench documents exactly this hazard
// and keeps per-sync `inFlightExternalSyncs` so its memo never records another writer's result as this
// request's; tests/multitable-external-context-sync.spec.ts pins the window as reachable (a sync for
// sheet_orders resolves true while the rail click's sheet_deals is on screen).
// So: echo the live triple only when it is still a RESOLUTION OF THIS REQUEST --
//   - the base the request named is the one in effect (or a spelling of it: the fast-path matcher),
//   - the sheet the request named is the one in effect,
//   - the view the request named is in effect, or is not a view this sheet HAS (the dead/renamed view
//     the loaded context legitimately falls back to views[0] for -- the case this echo change is for).
// Otherwise this request lost a race: echo the REQUEST, which is what shipped before, so the embed host
// pins the requested triple and the props watcher carries the frame back to it.
function resolveAppliedExternalContextEcho(request: { baseId: string; sheetId: string; viewId: string }) {
  const current = getCurrentExternalContext()
  if (!externalContextBaseMatchesWorkbench(request.baseId)) return request
  if (request.sheetId && request.sheetId !== current.sheetId) return request
  if (
    request.viewId
    && request.viewId !== current.viewId
    && workbench.views.value.some((view) => view.id === request.viewId)
  ) {
    return request
  }
  return current
}

async function applyExternalContext(input: { baseId: string; sheetId: string; viewId: string }) {
  const isCurrent = captureBaseSession()
  if (!isCurrent()) return false
  pendingExternalContext.value = null
  pendingExternalContextReason.value = null
  pendingExternalContextNoticeKey.value = ''
  const ok = await moveContext(() => workbench.syncExternalContext(input))
  if (!isCurrent()) return false
  if (!ok) showError(workbench.error.value ?? wb('toast.contextSyncFailed', isZh.value))
  // 最近 / Recent: a link to another sheet while the workbench stays mounted (the route reuses
  // it) lands here, not in the mount path, so it is recorded here too.
  else recordWorkbenchShellRecentBase()
  return ok
}

async function replayPendingExternalContextIfReady() {
  const pending = pendingExternalContext.value
  if (!workbenchReady.value || hasBlockingUnloadState.value || !pending) return false
  if (externalContextMatchesWorkbench(pending.context)) {
    pendingExternalContext.value = null
    pendingExternalContextReason.value = null
    pendingExternalContextNoticeKey.value = ''
    emit('external-context-result', {
      status: 'applied',
      context: getCurrentExternalContext(),
      requestId: pending.requestId,
    })
    pending.openRouteRecord?.(getCurrentExternalContext())
    return true
  }
  const replay = pending
  pendingExternalContext.value = null
  pendingExternalContextReason.value = null
  pendingExternalContextNoticeKey.value = ''
  const result = applyExternalContext(replay.context)
  const application = { request: replay, result, generation: contextMoveGeneration }
  replayingExternalContext = application
  let ok: boolean
  try {
    ok = await result
  } finally {
    if (replayingExternalContext === application) replayingExternalContext = null
  }
  const applied = ok ? resolveAppliedExternalContextEcho(replay.context) : null
  emit('external-context-result', applied
    ? {
      // #5750 follow-up: echo what is ACTUALLY on screen, not what was asked for. The loaded
      // context decides the active triple (syncContextState overwrites activeBaseId with
      // ctx.base.id / ctx.sheet.baseId and falls activeViewId back to views[0] when the requested
      // view is not in ctx.views), so a request naming a dead view applies successfully while the
      // workbench lands on another view. Echoing the request made the embed host pin that dead
      // triple into the URL and re-send it forever; the resolved triple round-trips -- but only
      // when it IS this request's resolution (see resolveAppliedExternalContextEcho). FAILURES keep
      // echoing the request -- there is no applied context to report for them.
      status: 'applied',
      context: applied,
      requestId: replay.requestId,
    }
    : {
      status: 'failed',
      context: replay.context,
      reason: 'sync-failed',
      requestId: replay.requestId,
    })
  if (applied) replay.openRouteRecord?.(applied)
  return ok
}

function deferExternalContextSync(
  input: { baseId: string; sheetId: string; viewId: string },
  reason: Extract<ExternalContextSyncReason, 'busy' | 'unsaved-drafts'>,
  requestId?: string | number,
): ExternalContextSyncResult {
  const previousPending = pendingExternalContext.value
  const previousReason = pendingExternalContextReason.value
  const sameRequest = previousPending !== null && previousPending.requestId === requestId
    && serializeExternalContext(previousPending.context) === serializeExternalContext(input)
  if (previousPending && !sameRequest) {
    emit('external-context-result', {
      status: 'superseded',
      context: previousPending.context,
      reason: 'superseded',
      requestId: previousPending.requestId,
    })
    if (previousReason === reason) {
      pendingExternalContextNoticeKey.value = ''
    }
  }
  if (!sameRequest) pendingExternalContext.value = { context: input, requestId }
  pendingExternalContextReason.value = reason
  const noticeKey = `${reason}::${requestId ?? ''}::${serializeExternalContext(input)}`
  if (pendingExternalContextNoticeKey.value !== noticeKey) {
    pendingExternalContextNoticeKey.value = noticeKey
    if (reason === 'busy') {
      showError(wb('toast.externalContextBusy', isZh.value))
    } else {
      showError(wb('toast.externalContextUnsaved', isZh.value))
    }
  }
  return { status: 'deferred', context: input, reason, requestId }
}

function getEmbedHostState() {
  return {
    currentContext: getCurrentExternalContext(),
    hasBlockingState: hasBlockingUnloadState.value,
    blockingReason: currentBlockingReason.value,
    hasUnsavedDrafts: hasUnsavedWorkbenchDrafts.value,
    busy: workbenchBusy.value,
    pendingContext: pendingExternalContext.value
      ? {
        ...pendingExternalContext.value.context,
        requestId: pendingExternalContext.value.requestId,
        reason: pendingExternalContextReason.value ?? undefined,
      }
      : null,
  }
}

async function requestExternalContextSync(
  input: { baseId?: string; sheetId?: string; viewId?: string },
  options?: { confirmIfBlocked?: boolean; requestId?: string | number },
): Promise<ExternalContextSyncResult> {
  const nextContext = normalizeExternalContext(input)
  if (externalContextMatchesWorkbench(nextContext)) {
    pendingExternalContext.value = null
    pendingExternalContextReason.value = null
    pendingExternalContextNoticeKey.value = ''
    return { status: 'applied', context: getCurrentExternalContext(), requestId: options?.requestId }
  }
  if (workbenchBusy.value) {
    return deferExternalContextSync(nextContext, 'busy', options?.requestId)
  }
  if (hasUnsavedWorkbenchDrafts.value) {
    if (!options?.confirmIfBlocked) {
      return deferExternalContextSync(nextContext, 'unsaved-drafts', options?.requestId)
    }
    if (!confirmDiscardContextChanges()) {
      return { status: 'blocked', context: nextContext, reason: 'user-cancelled', requestId: options?.requestId }
    }
    discardWorkbenchDraftsForExternalContextChange()
  }
  const ok = await applyExternalContext(nextContext)
  if (!ok) {
    return { status: 'failed', context: nextContext, reason: 'sync-failed', requestId: options?.requestId }
  }
  // S4 (2026-09-25 review): a real context switch just landed (from the props watcher or the embed's
  // postMessage handler) — same "you actually navigated" trigger as onSelectSheet/onSelectView, so the
  // dashboard should not still be covering the grid. NOT called on the fast 'applied' path above (the
  // requested context already matched — nothing moved) nor on 'blocked'/'deferred'/'failed' — those
  // never navigated, and 'blocked' in particular is the user cancelling the discard-changes confirm.
  exitDashboard()
  // #5750 follow-up: same as the replay echo above -- report the RESOLVED triple, never the requested
  // one, whenever what is on screen is this request's own resolution. The fast-path 'applied' return
  // at the top of this function already reports the live triple (it has just proved the refs equal the
  // request, synchronously), so a caller could otherwise get two different shapes of 'applied' for the
  // same context.
  return { status: 'applied', context: resolveAppliedExternalContextEcho(nextContext), requestId: options?.requestId }
}

async function onCreateBase(name: string) {
  const isCurrent = captureBaseSession()
  if (!isCurrent()) return
  if (!canCreateBasesAndSheets.value) {
    showError(wb('toast.baseCreateBlocked', isZh.value))
    return
  }
  try {
    const res = await workbench.client.createBase({ name })
    if (!isCurrent()) return
    bases.value.push(res.base)
    await onSelectBase(res.base.id)
  } catch (e: any) { if (isCurrent()) showError(e.message ?? wb('toast.baseCreateFailed', isZh.value)) }
}

// Rename gates server-side on canManageFields — the affordance is hidden client-side for that
// same reason (MetaBasePicker's canManageFields prop), but a 403 here still surfaces through
// showError, never a silent no-op. Local array update mirrors onCreateBase's push above (bases
// pass through client.renameBase's own invalidateBasesCache, so a later force-refresh will not
// see a stale cached name either).
async function onRenameBase(baseId: string, name: string) {
  const isCurrent = captureBaseSession()
  if (!isCurrent()) return
  try {
    const res = await workbench.client.renameBase(baseId, name)
    if (!isCurrent()) return
    const idx = bases.value.findIndex((base) => base.id === baseId)
    if (idx >= 0) bases.value[idx] = { ...bases.value[idx], ...res.base }
  } catch (e: any) { if (isCurrent()) showError(e.message ?? wb('toast.baseRenameFailed', isZh.value)) }
}

async function loadTemplateLibrary() {
  // N4 (adversarial review of #6091, 2026-09-26): loadTemplateLibrary is now called from more than
  // one path in quick succession (save-while-panel-open below, and openTemplateLibrary's own
  // auto-reload gate) — without this guard two concurrent calls would both flip
  // templateLibraryLoading and race on templates.value, and whichever network response lands LAST
  // wins regardless of which call was actually launched last. Skipping while one is already in
  // flight does not lose the refresh: whoever tried to trigger it already called
  // markTemplateLibraryStale() beforehand (see onSaveSheetAsTemplate), and the in-flight load
  // notices that mark when it settles and runs one follow-up load (N-1, the tail of this function).
  if (templateLibraryLoading.value) return
  // S3/N4: snapshot the dirty mark BEFORE awaiting the network call. If something calls
  // markTemplateLibraryStale() again WHILE this request is in flight, templateLibraryDirtyMark
  // moves past this snapshot — on success below we only advance templateLibraryLoadedMark up to
  // what we captured here, so a same-or-newer dirty mark keeps the panel "needs refresh" instead
  // of a stale (pre-save) response silently marking it fresh.
  const requestedMark = templateLibraryDirtyMark
  templateLibraryLoading.value = true
  templateLibraryError.value = null
  try {
    const data = await workbench.client.listTemplates()
    templates.value = data.templates ?? []
    // Only a SUCCESSFUL load advances the loaded mark — a failed reload (network blip / 5xx) must
    // leave the panel retryable, see the throw-site comment in onSaveSheetAsTemplate and the gate
    // in openTemplateLibrary below.
    if (requestedMark > templateLibraryLoadedMark) templateLibraryLoadedMark = requestedMark
  } catch (e: any) {
    templateLibraryError.value = e.message ?? wb('tpl.errorLoad', isZh.value)
  } finally {
    templateLibraryLoading.value = false
  }
  // N-1 (second adversarial review of #6091): a save that succeeded WHILE this request was in flight
  // bumped the dirty mark past what this request captured, and its own reload call was skipped by
  // the single-flight guard above — so this response predates the new template. With the panel
  // still open, run exactly one follow-up load now instead of leaving the stale list up until the
  // user closes and reopens the panel. Loop guard: the trigger is "the dirty mark moved DURING this
  // request", never "the panel is still stale" — a follow-up that fails does not schedule another
  // one (only a further save during it would), so a persistently failing endpoint is not hammered.
  // Panel closed meanwhile: nothing is fetched behind the user's back; the stale mark makes the
  // next openTemplateLibrary() reload.
  if (templateLibraryDirtyMark > requestedMark && showTemplateLibrary.value) {
    await loadTemplateLibrary()
  }
}

const saveTemplateFieldChoices = computed(() =>
  workbench.fields.value.map((field) => ({ id: field.id, name: field.name, type: field.type })),
)
const saveTemplateBatchFieldError = computed(() => {
  const probe = saveTemplateBatchProbe.value
  if (!saveTemplateIncludeBatch.value || saveTemplateBatchState.value !== 'ready' || !probe?.templateId) return ''
  const gap = classifyMissingBatchBindings(probe.fieldIds, saveTemplateFieldIds.value, saveTemplateFieldChoices.value)
  if (!gap.labels.length && !gap.unavailableCount) return ''
  return fmtSaveTplBatchFields(gap.labels, isZh.value, gap.unavailableCount)
})
// A10 phase 1(客户反馈 2026-09-24 #8):只读展示将被保存的视图——workbench.views 是**未经
// 视图权限过滤**的清单(与 visibleWorkbenchViews 不同),必须用这个才和服务端实际保存的范围
// (custom-template-store.ts:整张 sheet 的全部 meta_views,不按视图权限收窄)对得上。
const saveTemplateViewChoices = computed(() =>
  workbench.views.value.map((view) => ({ id: view.id, name: view.name, type: view.type })),
)
const activeSheetName = computed(() => {
  const sheetId = workbench.activeSheetId.value
  if (!sheetId) return ''
  return workbench.sheets.value.find((sheet) => sheet.id === sheetId)?.name ?? ''
})
// A10 phase 1:对话框头部「来源：<工作区名> / <数据表名>」用的工作区名。`bases` 是本组件自己
// 维护的 Base 列表(loadBases 从 client.listBases() 填),不是 workbench composable 的字段。
const activeBaseName = computed(() => {
  const baseId = activeBaseId.value
  if (!baseId) return ''
  return bases.value.find((base) => base.id === baseId)?.name ?? ''
})

function openSaveSheetAsTemplate(): void {
  // 与工具栏的 v-if 同档再判一次:显隐是 UX,这里是本地的第二道;真正的门在服务端。
  if (!caps.canManageFields.value || !workbench.activeSheetId.value) return
  saveTemplateResult.value = null
  saveTemplateError.value = null
  saveTemplateSubmitting.value = false
  // 默认不勾「共享给本租户」——模板带着表名与全部字段名,默认全租户可见等于绕过表级权限
  // 的元数据读面(和服务端 normalizeCustomTemplateVisibility 的默认同向)。
  saveTemplateShare.value = false
  resetSaveTemplateBatchProbe()
  // 模板名默认取**当前数据表名**(不是工作区名)——入口在工作台,心智是「存这张表」。
  saveTemplateName.value = activeSheetName.value
  saveTemplateFieldIds.value = saveTemplateFieldChoices.value.map((field) => field.id)
  showSaveSheetAsTemplate.value = true
}

function closeSaveSheetAsTemplate(): void {
  showSaveSheetAsTemplate.value = false
}

function toggleSaveTemplateField(fieldId: string): void {
  const next = new Set(saveTemplateFieldIds.value)
  if (next.has(fieldId)) next.delete(fieldId)
  else next.add(fieldId)
  // 保持与字段清单同序,提交出去的 fieldIds 顺序稳定(便于用例逐字比对 payload)。
  saveTemplateFieldIds.value = saveTemplateFieldChoices.value
    .map((field) => field.id)
    .filter((id) => next.has(id))
}

function setAllSaveTemplateFields(selected: boolean): void {
  saveTemplateFieldIds.value = selected ? saveTemplateFieldChoices.value.map((field) => field.id) : []
}

async function onSaveSheetAsTemplate(): Promise<void> {
  const baseId = activeBaseId.value
  const sheetId = workbench.activeSheetId.value
  if (!baseId || !sheetId) return
  const name = saveTemplateName.value.trim()
  if (!name) {
    saveTemplateError.value = wb('saveTpl.errorNoName', isZh.value)
    return
  }
  if (saveTemplateFieldIds.value.length === 0) {
    // 零字段服务端也会 400,这里只是不白跑一趟(不是把服务端那道校验搬到前端)。
    saveTemplateError.value = wb('saveTpl.errorNoFields', isZh.value)
    return
  }
  if (saveTemplateIncludeBatch.value) {
    if (saveTemplateBatchState.value === 'loading') {
      saveTemplateError.value = wb('saveTpl.batchLoading', isZh.value)
      return
    }
    if (saveTemplateBatchState.value !== 'ready' || !saveTemplateBatchProbe.value?.templateId) {
      saveTemplateError.value = saveTemplateBatchError.value || wb('saveTpl.errorBatchUnread', isZh.value)
      return
    }
    const gap = classifyMissingBatchBindings(
      saveTemplateBatchProbe.value.fieldIds,
      saveTemplateFieldIds.value,
      saveTemplateFieldChoices.value,
    )
    if (gap.labels.length > 0 || gap.unavailableCount > 0) {
      saveTemplateError.value = saveTemplateBatchFieldError.value
        || fmtSaveTplBatchFields(gap.labels, isZh.value, gap.unavailableCount)
      return
    }
  }
  saveTemplateSubmitting.value = true
  saveTemplateError.value = null
  try {
    saveTemplateResult.value = await workbench.client.createTemplateFromBase(withIncludeBatchWorkflow({
      baseId,
      name,
      sheetIds: [sheetId],
      fieldIds: [...saveTemplateFieldIds.value],
      visibility: saveTemplateShare.value ? 'tenant' : 'private',
    }, saveTemplateIncludeBatch.value))
    // A10 phase 1(客户反馈 2026-09-24 #8):存成功了,模板面板的列表要能看见它——
    // 面板此刻正开着就立刻重拉;没开着就打一个"需要刷新"的标记,下次 openTemplateLibrary 会重拉
    // (旧逻辑只在 templates.value.length === 0 时才拉,面板加载过一次之后就再也不会重拉了)。
    // S3(2026-09-26 对抗评审):先打标记再重拉,不是反过来——loadTemplateLibrary 只有在这次重拉
    // 结束时"赶上"了发起时的标记才会消掉待刷新状态,所以哪怕这次重拉失败(网络抖动/服务端 5xx),
    // 待刷新状态仍然成立,下次开面板(openTemplateLibrary 的门)或再存一次模板都会重试,不会卡死
    // 在一条失败的错误提示上、也不会让面板看起来"刷新过了"但其实还是旧列表。
    markTemplateLibraryStale()
    if (showTemplateLibrary.value) {
      await loadTemplateLibrary()
    }
  } catch (e: any) {
    saveTemplateError.value = e?.message ?? wb('saveTpl.failed', isZh.value)
  } finally {
    saveTemplateSubmitting.value = false
  }
}

async function openTemplateLibrary() {
  if (!canCreateBasesAndSheets.value) {
    showError(wb('toast.templateInstallBlocked', isZh.value))
    return
  }
  showTemplateLibrary.value = true
  // N4: loadTemplateLibrary itself now no-ops while a load is already in flight (e.g. the
  // save-while-open path just kicked one off), so calling it here is always safe — it either runs
  // or is a harmless skip, never a second race. S3: also retry when the LAST load errored
  // (templateLibraryError set) — a failed load never advances templateLibraryLoadedMark, but
  // checking the error flag explicitly here too means a caller that ever sets error without going
  // through the mark bookkeeping still gets retried on next open, not stuck on a dead error state.
  if (templates.value.length === 0 || templateLibraryLoadedMark < templateLibraryDirtyMark || templateLibraryError.value) {
    await loadTemplateLibrary()
  }
}

async function onInstallTemplate(template: MetaTemplate) {
  const isCurrent = captureBaseSession()
  if (!isCurrent()) return
  if (!canCreateBasesAndSheets.value) {
    showError(wb('toast.templateInstallBlocked', isZh.value))
    return
  }
  if (!confirmDiscardContextChanges()) return
  installingTemplateId.value = template.id
  try {
    const result = await sheetOperation(() => workbench.client.installTemplate(template.id))
    if (!isCurrent()) return
    if (!bases.value.some((base) => base.id === result.base.id)) {
      bases.value.push(result.base)
    }
    const ok = await moveContext(() => workbench.syncExternalContext({
      baseId: result.base.id,
      sheetId: result.sheets[0]?.id,
      viewId: result.views[0]?.id,
    }))
    if (!isCurrent()) return
    if (!ok) {
      showError(workbench.error.value ?? wb('toast.templateRefreshFailed', isZh.value))
      return
    }
    exitDashboard() // S4 (2026-09-25 review)
    rememberWorkbenchBaseOpen(result.base.id)
    showTemplateLibrary.value = false
    showSuccess(fmtTemplateInstalled(result.template.name, isZh.value))
    const openedSheet = result.sheets[0]
    if (openedSheet?.batchWorkflowPending === true) requestImportedBatchSetup(openedSheet.id)
  } catch (e: any) {
    if (isCurrent()) showError(e.message ?? wb('toast.templateInstallFailed', isZh.value))
  } finally {
    if (isCurrent()) installingTemplateId.value = null
  }
}

// --- Print ---
function onPrint() { window.print() }

// --- Column auto-fit ---
// Auto-fit computes every visible column's width, then persists ONE merged config write (not N) —
// so a single button press is one PATCH, not one-per-column. Overrides update instantly for feedback.
function onAutoFitColumns() {
  const fields = grid.visibleFields.value
  const rows = grid.rows.value
  const fitted: Record<string, number> = {}
  for (const f of fields) {
    let maxLen = f.name.length
    for (const r of rows) {
      const v = r.data[f.id]
      if (v != null) maxLen = Math.max(maxLen, String(v).length)
    }
    fitted[f.id] = Math.max(80, Math.min(400, maxLen * 8 + 24))
  }
  // Cancel any pending per-drag debounce: this batch supersedes it.
  if (columnWidthPersistTimer) { clearTimeout(columnWidthPersistTimer); columnWidthPersistTimer = null }
  columnWidthOverrides.value = { ...columnWidthOverrides.value, ...fitted }
  void persistDisplayPref(mergeColumnWidths(workbench.activeView.value?.config, activeColumnWidths.value))
}

// --- Field reorder ---
// Slice 3c: route by personal-vs-shared. Personal mode ON → write ONLY personal-config.fieldOrder (never the
// shared field.order); OFF → the shared path. Logic + goldens live in utils/reorder-view-fields.ts.
function onReorderField(fromId: string, toId: string) {
  const viewId = workbench.activeViewId.value
  const inPersonalMode = () => personalViewsEnabled.value && personalView.isPersonalMode(viewId)
  if (inPersonalMode()) void reorderPersonalFields(viewId, fromId, toId)
  else void moveSharedField(grid.fields.value, fromId, toId, () => !inPersonalMode())
}

function reportFieldOrderFailure(error: unknown) {
  showError(wb(isWriteRefused(error) ? 'toast.fieldOrderSaveFailed' : 'toast.fieldOrderUnconfirmed', isZh.value))
}

// A personal order that failed to save → the one shown before it.
const failedPersonalOrders = new WeakMap<string[], string[]>()
async function reorderPersonalFields(viewId: string, fromId: string, toId: string) {
  // 客户反馈 2026-09-24 #5 / #6075 round 2: a personal order is the WHOLE visible-column list, derived from the grid's
  // hidden / order state. While the view's load is in flight or has failed that state is not the view's own (it
  // was reset on the switch), so writing it would replace the view's stored personal order — drop the drag.
  if (!grid.isViewStateLoadedFor(viewId)) return
  let before = grid.fieldOrder.value
  let shown = before
  try {
    await reorderViewFields({
      fromId,
      toId,
      isPersonal: true,
      viewId,
      sharedFields: grid.fields.value,
      visibleFieldIds: grid.visibleFields.value.map((f) => f.id),
      client: workbench.client,
      onSharedOrder: () => {},
      onPersonalOrder: (ids) => {
        grid.fieldOrder.value = ids
        shown = grid.fieldOrder.value
      },
    })
  } catch (error) {
    reportFieldOrderFailure(error)
    failedPersonalOrders.set(shown, before)
    if (grid.fieldOrder.value !== shown) return // a newer drag or a reload
    while (failedPersonalOrders.has(before)) before = failedPersonalOrders.get(before)!
    grid.fieldOrder.value = before
  }
}

// The shared order. Every move is shown at once and sent after the ones before it; after the last one the stored order
// is read and shown, since another member may have moved a field too.
let newestFieldMove = 0
let openFieldMoves = 0
let sentFieldMoves: Promise<void> = Promise.resolve()
let fieldsBeforeMoves: MetaField[] = []
let fieldMoveFailed = false
async function moveSharedField(fields: MetaField[], fromId: string, toId: string, isWanted = () => true) {
  // Text dropped on a header is no move; it must not let the next drag overtake one that is still being sent.
  if (![fromId, toId].every((id) => fields.some((field) => field.id === id))) return
  const identity = beginRowEdit()
  if (!identity) return
  const sheetId = workbench.activeSheetId.value
  const isCurrent = () => sheetId === workbench.activeSheetId.value && grid.isWriteIdentityCurrent(identity)
  if (!openFieldMoves) {
    fieldsBeforeMoves = fields
    fieldMoveFailed = false
  }
  const move = ++newestFieldMove
  openFieldMoves += 1
  const previous = sentFieldMoves
  sentFieldMoves = reorderViewFields({
    fromId,
    toId,
    isPersonal: false,
    viewId: workbench.activeViewId.value,
    sharedFields: fields,
    visibleFieldIds: [],
    client: {
      getPersonalViewConfig: (id) => workbench.client.getPersonalViewConfig(id),
      putPersonalViewConfig: (id, overlay) => workbench.client.putPersonalViewConfig(id, overlay),
      updateField: async (id, input) => {
        await previous
        if (isCurrent() && isWanted()) await workbench.client.updateField(id, input)
      },
    },
    onSharedOrder: showFieldOrder,
    onPersonalOrder: () => {},
  }).catch((error) => {
    fieldMoveFailed = true
    reportFieldOrderFailure(error)
  }).then(() => { openFieldMoves -= 1 })
  await sentFieldMoves

  // Not "none is open": a newer move may be sent and stored while this one still waits for its list.
  const isLast = () => move === newestFieldMove && isCurrent()
  if (!isLast()) return
  await gridLoadSettled() // it may have read the order before the move
  if (!isLast()) return
  let stored: MetaField[] | null = null
  try {
    stored = (await workbench.client.listFields(sheetId)).fields
  } catch {
    if (fieldMoveFailed) stored = fieldsBeforeMoves
  }
  if (stored && isLast()) showFieldOrder(stored)
}

/** The grid and the field manager hold a list each. Only the order is taken over; a field `ordered` lacks goes last. */
function showFieldOrder(ordered: readonly MetaField[]) {
  const places = new Map(ordered.map((field, index) => [field.id, index]))
  const arrange = (fields: MetaField[]) => fields
    .map((field) => ({ ...field, order: places.get(field.id) ?? places.size }))
    .sort((a, b) => a.order - b.order)
  grid.fields.value = arrange(grid.fields.value)
  workbench.fields.value = arrange(workbench.fields.value)
}

// --- Bulk import ---
/**
 * Create the fields the import modal asked for, then rewrite the placeholder keys the modal used for
 * those columns to the new field ids. Fail-closed: any refusal or backend error aborts BEFORE a
 * single record is written (records are only rewritten after every create succeeded).
 *
 * Returns false when the caller must abort the import.
 */
async function applyImportCreateFields(payload: ImportSubmitPayload): Promise<boolean> {
  const requests = payload.createFields ?? []
  if (!requests.length) return true
  // WRITE-SIDE GATE. The modal's `canCreateFields` prop only controls what it OFFERS; a stale prop,
  // a revoked role, or a hand-built payload must not reach `createField` from here.
  if (!caps.canManageFields.value) {
    importCreateFieldsError.value = importLabel('import.createFieldsForbidden', isZh.value)
    return false
  }
  const sheetId = workbench.activeSheetId.value
  if (!sheetId) {
    importCreateFieldsError.value = wb('toast.fieldCreateFailed', isZh.value)
    return false
  }
  const existingFields = workbench.fields.value
  const plan = planCreateFieldNames({
    requests,
    existingNames: existingFields.map((field) => field.name),
    existingFieldCount: existingFields.length,
  })
  if (!plan.ok) {
    importCreateFieldsError.value = plan.reason === 'field-limit'
      ? fmtCreateFieldLimitReached(MAX_SHEET_FIELDS, isZh.value)
      : plan.reason === 'name-too-long'
        ? fmtCreateFieldNameTooLong(plan.header, MAX_FIELD_NAME_LENGTH, isZh.value)
        : fmtCreateFieldNameInvalid(plan.header, isZh.value)
    return false
  }

  const createdColumns: Record<number, string> = {}
  for (const [index, request] of requests.entries()) {
    try {
      const created = await workbench.client.createField({
        sheetId,
        name: plan.names[index],
        type: 'string' as MetaFieldType,
      })
      createdColumns[request.columnIndex] = created.field.id
    } catch (e: any) {
      importCreateFieldsError.value = fmtCreateFieldFailed(
        request.header,
        e?.message ?? wb('toast.fieldCreateFailed', isZh.value),
        isZh.value,
      )
      // A create can not be rolled back (there is no transaction across these calls), so the fields
      // built before the failure are already on the sheet. Publish them: the modal rebinds those
      // columns from the sentinel to their real ids, so the retry the user is about to make asks
      // only for the column that actually failed. Dropping createdColumns here (the previous
      // behaviour) left orphans behind AND made the retry create a SECOND field with the same name
      // — meta_fields has no (sheet_id, name) unique index to stop it.
      try {
        await publishCreatedImportFields(payload, sheetId, createdColumns)
      } catch {
        // A failed sheet-meta refresh must NOT mask the create error the user has to act on; the
        // column → id map is published regardless (see the finally inside), which is what stops the
        // retry from duplicating.
      }
      return false
    }
  }

  await publishCreatedImportFields(payload, sheetId, createdColumns)
  return true
}

/**
 * Adopt the fields that were actually created: rewrite the modal's placeholder keys to the real
 * field ids, refresh the sheet meta (so a retry plans names against the CURRENT field list instead
 * of a stale one), and hand the column → id map to the modal. Used on both the success path and the
 * partial-failure path; on the failure path it must not clobber importCreateFieldsError.
 */
async function publishCreatedImportFields(
  payload: ImportSubmitPayload,
  sheetId: string,
  createdColumns: Record<number, string>,
): Promise<void> {
  if (!Object.keys(createdColumns).length) return
  // Rewrite IN PLACE: the modal keeps these same record objects for "retry failed rows", so the
  // placeholder key must disappear everywhere, not just in this attempt's copy.
  for (const record of payload.records) {
    for (const [columnIndex, fieldId] of Object.entries(createdColumns)) {
      const placeholder = createFieldPlaceholderId(Number(columnIndex))
      if (!(placeholder in record)) continue
      record[fieldId] = record[placeholder]
      delete record[placeholder]
    }
  }
  try {
    await workbench.loadSheetMeta(sheetId)
  } finally {
    // Published even when the refresh threw: the modal must learn which columns now exist, or the
    // retry asks for them again and a second same-named field appears. The throw still propagates
    // on the success path, where a stale grid was already treated as a reason to abort.
    importCreatedFieldColumns.value = { ...createdColumns }
  }
}

async function onBulkImport(payload: ImportSubmitPayload) {
  const controller = new AbortController()
  importAbortController.value = controller
  importSubmitting.value = true
  importResult.value = null
  importCreateFieldsError.value = null
  try {
    if (!(await applyImportCreateFields(payload))) {
      showError(importCreateFieldsError.value ?? wb('toast.fieldCreateFailed', isZh.value))
      return
    }
    const recordsToImport = payload.records
    const rowIndexesToImport = payload.rowIndexes
    const skippedRows: ImportFailure[] = []

    const importRowsResult = recordsToImport.length > 0
      ? await bulkImportRecords({
        client: workbench.client,
        sheetId: workbench.activeSheetId.value || undefined,
        viewId: workbench.activeViewId.value || undefined,
        records: recordsToImport,
        signal: controller.signal,
        isZh: isZh.value,
      })
      : { attempted: 0, succeeded: 0, failed: 0, firstError: null, failures: [] }

    const actualFailures = [
      ...payload.failures.map((failure) => ({ ...failure, retryable: false })),
      ...importRowsResult.failures.map((failure) => ({
        ...failure,
        rowIndex: rowIndexesToImport[failure.index] ?? failure.index,
        retryable: failure.retryable,
      })),
    ].sort((a, b) => a.rowIndex - b.rowIndex)
    const failures = [...actualFailures, ...skippedRows].sort((a, b) => a.rowIndex - b.rowIndex)

    const result = {
      attempted: payload.records.length + payload.failures.length,
      succeeded: importRowsResult.succeeded,
      failed: actualFailures.length,
      skipped: skippedRows.length,
      firstError: actualFailures[0]?.message ?? importRowsResult.firstError,
      failures,
    }

    importResult.value = result
    if (result.succeeded > 0) {
      await grid.loadViewData(grid.page.value.offset)
    }
    if (result.failed === 0 && result.skipped === 0) {
      closeImportModal()
      showSuccess(fmtRecordsImported(result.succeeded, isZh.value))
      return
    }
    if (result.succeeded > 0) {
      // rowIndex is 0-based in import failures; +2 converts to 1-based UI row plus the header row.
      const failedRowNumbers = actualFailures.slice(0, 3).map((failure) => failure.rowIndex + 2)
      if (result.failed > 0) {
        showError(fmtRecordsFailedToImport(result.failed, failedRowNumbers, result.firstError ?? '', isZh.value))
      } else if (result.skipped > 0) {
        showError(fmtDuplicateRowsSkipped(result.skipped, isZh.value))
      }
      showSuccess(fmtRecordsImported(result.succeeded, isZh.value))
      return
    }
    if (result.skipped > 0) {
      showError(fmtDuplicateRowsSkipped(result.skipped, isZh.value))
      return
    }
    showError(result.firstError ?? wb('toast.importFailed', isZh.value))
  } catch (e: any) {
    if (e?.name === 'AbortError') {
      closeImportModal()
      await grid.loadViewData(grid.page.value.offset)
      showError(wb('toast.importCancelled', isZh.value))
      return
    }
    const fallbackMessage = e?.message ?? wb('toast.importFailed', isZh.value)
    const failures = [
      ...payload.failures.map((failure) => ({ ...failure, retryable: false })),
      ...payload.rowIndexes.map((rowIndex, index) => ({
        index,
        rowIndex,
        message: fallbackMessage,
        retryable: true,
      })),
    ].sort((a, b) => a.rowIndex - b.rowIndex)

    importResult.value = {
      attempted: payload.records.length + payload.failures.length,
      succeeded: 0,
      failed: failures.length,
      skipped: 0,
      firstError: fallbackMessage,
      failures,
    }
    showError(fallbackMessage)
  } finally {
    if (importAbortController.value === controller) {
      importAbortController.value = null
    }
    importSubmitting.value = false
    await nextTick()
    await replayPendingExternalContextIfReady()
  }
}

function cancelImport() {
  importAbortController.value?.abort()
}

function closeImportModal() {
  showImportModal.value = false
  importSubmitting.value = false
  importResult.value = null
  importAbortController.value = null
  importCreateFieldsError.value = null
  importCreatedFieldColumns.value = null
}

// --- CSV export ---
// --- Export dialog state (A2) ---
const exportDialogVisible = ref(false)
const exportInitialFormat = ref<'csv' | 'xlsx'>('xlsx')
// Selected row ids surfaced from the grid's existing multi-select (selection-change).
const exportSelectedRecordIds = ref<Set<string>>(new Set())
const handoffSelection = ref<string[]>([])
watch([workbench.activeSheetId, workbench.activeViewId, gridPageSizeUserId, canConfigureWorkflowLinks], () => { showWorkflowLinks.value = false })
// Use only loaded, displayed records and fresh visible labels for both projections.
// The off-page title cache used by batch restore can outlive the current permission scope.
const visiblePageFields = computed(() => filterPropertyVisibleFields(scopedGridFields.value)
  .filter(field => workbench.fieldPermissions.value[field.id]?.visible !== false
    && grid.fieldPermissions.value[field.id]?.visible !== false))
// A dashboard round trip remounts the handoff panel but can reuse the original grid.
// Verify the grid's row owner as well as workspace hints that are independent of login.
const fillWorkspace = readStockPrepBrowserScope()
const fillHistorySession = shallowRef<FillHistorySession | null>(null)
// null means the current page cannot establish permissions yet. Keep undo/redo
// retryable even though the menu must be hidden in both this case and a denial.
const fillHistoryAccess = computed<MetaField[] | null>(() => {
  const capabilities = workbench.capabilities.value
  const history = capabilities?.stockPreparationFillHistory
  const sheet = workbench.activeSheetId.value
  const view = workbench.activeViewId.value
  if (!sheet || !view || workbench.capabilitiesSheetId?.value !== sheet || activeViewType.value !== 'grid'
    || showDashboardView.value || assistantFollowUpActive.value || !grid.rowsMatchQuery?.value
    || grid.error.value || workbench.loading.value || workbench.error.value
    || fillWorkspace === null || readStockPrepBrowserScope() !== fillWorkspace) return null
  if (!history || !Array.isArray(history.fieldIds) || !history.fieldIds.length
    || capabilities?.canRead !== true || capabilities.canEditRecord !== true
    || history.readOnlyViewIds?.includes(view) || isSharedViewSettingsLocked(view)
    || grid.viewPermission.value?.canAccess === false || workbench.viewPermissions.value[view]?.canAccess === false
    || currentViewPermission.value?.canAccess === false) return []
  if (currentViewPermission.value?.canAccess !== true) return null
  // Hiding a column in this view changes the menu, not the permission to replay a previous fill.
  return twoLayerVisibleFields.value.filter(field => history.fieldIds.includes(field.id) && ['select', 'string', 'number'].includes(field.type)
    && workbench.fieldPermissions.value[field.id]?.visible !== false && grid.fieldPermissions.value[field.id]?.visible !== false
    && !workbench.fieldPermissions.value[field.id]?.readOnly
    && !isFieldAlwaysReadOnly(field) && isFieldBulkEditable({
      field, canEdit: true, fieldPermission: effectiveFieldPermissions.value[field.id],
    }))
})
// The menu needs an editable row on this page. A previous batch can belong to another page.
const fillHistoryFields = computed<MetaField[]>(() => {
  const fields = fillHistoryAccess.value
  if (!fields?.length) return []
  if (grid.rowActions.value?.canEdit !== true && !Object.values(grid.rowActionOverrides.value).some(row => row.canEdit)) return []
  // Replay checks the same grants in patchRange, where missing grants can be retried.
  const allowed = new Set(fields.map(field => field.id))
  return visiblePageFields.value.filter(field => allowed.has(field.id) && grid.fieldPermissions.value[field.id]?.readOnly === false)
})
// Invalidate synchronously, even for a switch away and back in the same tick.
watch([workbench.activeSheetId, workbench.activeViewId, rowsOwnerGeneration, demandDateSessionEpoch, currentUserId,
  () => JSON.stringify(fillHistoryFields.value), () => fillHistoryFields.value.length ? visiblePageFields.value : null,
], () => { fillHistorySession.value = null }, { flush: 'sync' })
watch(() => grid.rows.value, rows => {
  if (!fillHistorySession.value) return
  const present = new Set(rows.map(row => row.id))
  if (fillHistorySession.value.targets.some(({ row }) => !present.has(row.id))) fillHistorySession.value = null
}, { flush: 'sync' })

function openFillHistory(recordIds: string[]) {
  const fields = fillHistoryFields.value
  if (fillHistorySession.value || !fields.length || !recordIds.length || new Set(recordIds).size !== recordIds.length) return
  if (recordIds.length > 200) return showError(fillHistoryLabel('limit', isZh.value))
  const sheetId = workbench.activeSheetId.value
  const viewId = workbench.activeViewId.value
  const identity = grid.captureWriteIdentity()
  const sameSession = captureBaseSession()
  const visible = new Set(visiblePageFields.value.map(field => field.id))
  const codeId = manualRowDependentsCodeFieldId.value
  const displayed: readonly Pick<MetaRecord, 'id' | 'version'>[] | undefined = gridTableRef.value?.displayedRecords
  const positions = new Map<string, number>(displayed?.map(({ id }, i) => [id, pageStartIndex.value + i + 1]))
  const currentRows = new Map(grid.rows.value.map(row => [row.id, row]))
  const targets: FillHistorySession['targets'] = []
  for (const id of recordIds) {
    const row = currentRows.get(id)
    if (!row) return showError(fillHistoryLabel('changed', isZh.value))
    const locked = row.locked || grid.resolveRowActions(id)?.canEdit !== true
    const code = codeId && visible.has(codeId) ? row.data[codeId] : null
    const label = [positions.get(id), typeof code === 'string' && code.trim()].filter(Boolean).join(' · ')
    const data = Object.fromEntries(fields.map(field => [field.id, row.data[field.id]]))
    targets.push({ label: label || `#${targets.length + 1}`, row: { id, version: row.version, data, locked } })
  }
  if (!targets.some(target => !target.row.locked)) return
  const current = (): boolean => workbenchAlive && fillHistorySession.value === session && sameSession()
    && fillWorkspace !== null && readStockPrepBrowserScope() === fillWorkspace && grid.isWriteIdentityCurrent(identity)
  const session: FillHistorySession = {
    fields, targets, current,
    async read(signal) {
      const { rows } = await workbench.client.readStockPrepFillHistory(sheetId, recordIds, viewId, signal)
      return rows
    },
    commit: changes => grid.patchRange(changes, { current, mode: 'fill' }),
  }
  fillHistorySession.value = session
}

function onFillHistorySaved() {
  fillHistorySession.value = null
  showSuccess(fillHistoryLabel('saved', isZh.value), historyLinkAction(grid.lastBatchId.value))
}

const stockPrepFillPage = computed<StockPrepFillPage | null>(() => {
  if (!canReadRowHandoffs.value || !canShowRowHandoffs.value || activeViewType.value !== 'grid'
    || !grid.rowsMatchQuery?.value || grid.loading.value || grid.error.value || viewLoadError.value
    || workbench.loading.value || workbench.error.value || capabilitiesStale.value
    || fillWorkspace === null || readStockPrepBrowserScope() !== fillWorkspace
    || !grid.isWriteIdentityCurrent(grid.captureWriteIdentity())) return null
  const displayed: readonly Pick<MetaRecord, 'id' | 'version'>[] | undefined = gridTableRef.value?.displayedRecords
  if (!displayed?.length) return null
  const selection = new Set(handoffSelection.value)
  const visible = selection.size ? displayed.filter(row => selection.has(row.id)) : displayed
  if (!visible.length || (selection.size && selection.size !== visible.length)) return null
  if (visible.length > 200) return { selected: !!selection.size, overLimit: true, rows: [], fields: [] }
  const fields = visiblePageFields.value
  const primary = resolvePrimaryField(fields)
  // The template's first visible field is often the same project number on every line.
  // Never fetch an off-page label or read a hidden code to disambiguate two occurrences.
  const visibleIds = new Set(fields.map(field => field.id))
  const materialFields = [
    manualRowDependentsCodeFieldId.value,
    manualRowsBlock.value?.componentNameFieldId ?? bomRelationsBlock.value?.componentNameFieldId,
  ].filter((id): id is string => !!id && visibleIds.has(id))
  const { componentSpecFieldId, totalQuantityFieldId } = bomRelationsBlock.value ?? {}
  const specField = componentSpecFieldId && visibleIds.has(componentSpecFieldId) ? componentSpecFieldId : undefined
  const quantityField = totalQuantityFieldId && visibleIds.has(totalQuantityFieldId) ? totalQuantityFieldId : undefined
  const current = new Map(grid.rows.value.map(row => [row.id, row]))
  const rows = []
  const materialRows = new Set<string>()
  const counts = new Map<string, number>()
  for (const { id, version } of visible) {
    const record = current.get(id)
    if (!record || version !== record.version) return null
    const readText = (field: string) => {
      const value = record.data[field]
      return typeof value === 'string' ? value.trim() : ''
    }
    const material = materialFields.map(readText).filter(Boolean).join(' · ')
    if (material) materialRows.add(id)
    const label = material || (primary ? readText(primary.id) : '')
    counts.set(label, (counts.get(label) ?? 0) + 1)
    rows.push({ id, version, label })
  }
  const duplicateCaptions = new Map<string, boolean>()
  const enrichedCounts = new Map<string, number>()
  for (const row of rows) {
    if (!row.label || counts.get(row.label) !== 1) {
      const record = materialRows.has(row.id) ? current.get(row.id) : undefined
      const spec = specField ? record?.data[specField] : undefined
      const quantity = quantityField ? record?.data[quantityField] : undefined
      const details = [
        typeof spec === 'string' && spec.trim() ? (isZh.value ? `规格 ${spec.trim()}` : `Spec ${spec.trim()}`) : '',
        typeof quantity === 'number' && Number.isFinite(quantity) && quantity >= 0
          ? (isZh.value ? `数量 ${quantity}` : `Quantity ${quantity}`) : '',
      ].filter(Boolean)
      duplicateCaptions.set(row.id, details.length > 0)
      if (details.length) row.label = [row.label, ...details].join(' · ')
    }
    enrichedCounts.set(row.label, (enrichedCounts.get(row.label) ?? 0) + 1)
  }
  const positions = new Map(displayed.map((row, i) => [row.id, i + 1]))
  for (const row of rows) {
    const hasDetails = duplicateCaptions.get(row.id)
    if (hasDetails === undefined || (hasDetails && enrichedCounts.get(row.label) === 1)) continue
    const pos = positions.get(row.id)
    row.label = [row.label, isZh.value ? `本页第 ${pos} 行` : `Row ${pos}`].filter(Boolean).join(' · ')
  }
  return { selected: !!selection.size, rows, fields: fields.map(({ id, name }) => ({ id, name })) }
})
const yidaPageRecords = computed(() => new Map(grid.rows.value.map(row => [row.id, row])))
const yidaAvailableRows = computed(() => {
  const viewId = workbench.activeViewId.value
  if (!canOpenYidaTargets.value || !grid.rowsMatchQuery.value || workbench.loading.value || workbench.error.value
    || grid.viewPermission.value?.canAccess === false || currentViewPermission.value?.canAccess === false
    || (viewId && workbench.viewPermissions.value[viewId]?.canAccess === false)) return []
  const displayed: readonly Pick<MetaRecord, 'id' | 'version'>[] | undefined = gridTableRef.value?.displayedRecords
  if (!displayed?.length) return []
  const primary = resolvePrimaryField(visiblePageFields.value)
  const records = yidaPageRecords.value
  // Replacing the page or committing a non-title edit must also invalidate a preview.
  return displayed.flatMap(({ id, version }) => {
    const row = records.get(id)
    if (!row || row.version !== version) return []
    const value = primary && row.data[primary.id]
    return [{ id, label: typeof value === 'string' && value.trim() ? value.trim() : id }]
  })
})
const yidaRowLabels = computed(() => Object.fromEntries(yidaAvailableRows.value.map(row => [row.id, row.label])))
const yidaGridSelection = computed(() => handoffSelection.value.filter(id => Object.hasOwn(yidaRowLabels.value, id)))
function readYidaCell(recordId: string, fieldId: string) {
  const row = Object.hasOwn(yidaRowLabels.value, recordId) ? yidaPageRecords.value.get(recordId) : undefined
  if (!row) return
  // A column hidden by this view still arrives with its row. One without a value stays unknown: it may be a column this account cannot read.
  const known = Object.hasOwn(row.data, fieldId)
  const hidden = known && viewHiddenFieldIds.value.has(fieldId)
  const field = (hidden ? propertyVisibleGridFields : visiblePageFields).value.find(field => field.id === fieldId)
  if (!field) return
  const dates = effectiveDemandDates.value
  const calculated = dates?.fieldId === fieldId && dates.byRecord.get(recordId)?.status === 'calculated'
  return { name: field.name, value: known ? row.data[fieldId] : undefined,
    note: hidden && !scopedGridFields.value.some(field => field.id === fieldId) ? '当前视图已隐藏' : calculated ? '表里显示的是自动计算的日期' : undefined }
}
// A new handoff must reflect the current page's checkboxes.
watch(() => grid.rows.value, () => { handoffSelection.value = [] })
// Follow-up replaces the grid without necessarily changing the loaded page.
// Clear all selection consumers, including export and bulk fill, on entry.
watch(assistantFollowUpActive, (active) => {
  if (active) onGridSelectionChange([])
})
function onGridSelectionChange(recordIds: string[]) {
  handoffSelection.value = [...recordIds]
  exportSelectedRecordIds.value = new Set(recordIds)
  captureSelectionLabels(recordIds) // capture batch-restore titles while the rows are still loaded (off-page resolution)
}

// --- Export (A2: column/row selection via MetaExportDialog) ---
// The toolbar's CSV/XLSX buttons open the export-options dialog (column checklist
// + row scope + format). Two scopes, two paths:
//   - "all rows"  → the MASK-PRESERVING BACKEND ROUTE (client.exportSheet). The
//     client grid is page-replaced at DEFAULT_PAGE_SIZE (50), so a client-side
//     "all rows" could only ever serialize the loaded page — a data-loss bug.
//     The route cursor-paginates the FULL sheet and re-applies the SAME
//     field_permissions + view-hidden + §2a.3 formula-taint mask AFTER the
//     fieldIds selection (selection narrows within the permitted set, never
//     widens). NOTE: "all rows" exports the view's FULL set respecting the view's
//     row filter + sort + hidden-fields (#3010) — the entire (filtered) view, not
//     just the loaded page; a view with no filter exports the full sheet. The
//     toolbar's search box (searchText) is NOT part of that filter: exportSheet's
//     params are sheetId/viewId/fieldIds/format only, and export-xlsx accepts no
//     search param — a search-narrowed grid still exports the view's UNsearched
//     rows (S2, adversarial review of #6091; export.allRows's label says so).
//   - "selected rows" → stays CLIENT-SIDE over grid.rows. Those rows are the
//     /view response, already field-permission AND §2a.3-taint masked at read
//     time (univer-meta.ts GET /view: filterRecordDataByFieldIds over the
//     taint-masked allowedFieldIds), so serializing the chosen subset adds no
//     egress surface. The selected ids are necessarily within the loaded page,
//     so completeness is not at stake here.
type GridExportField = (typeof scopedGridFields)['value'][number]
type GridExportRow = (typeof grid.rows)['value'][number]

// G-10 follow-up (owner ruling 2026-07-15): exports are a normal-user surface — the download
// filename and the xlsx tab use the active sheet's display NAME (already in workbench.sheets
// scope), never the bare sheetId. When no name resolves, the generic 'export' fallback is used
// rather than the raw id (HI-1: zero new data paths). The server route path still wins when it
// supplies a Content-Disposition filename (itself sheet-name based).
const activeSheetExportName = computed(() => {
  const id = workbench.activeSheetId.value
  const name = id ? workbench.sheets.value.find((sheet) => sheet.id === id)?.name : undefined
  return typeof name === 'string' && name.trim().length > 0 ? name.trim() : ''
})

function onExportCsv() { openExportDialog('csv') }
async function onExportXlsx() { openExportDialog('xlsx') }

// 备料分批拉取第一期 step 3: the ONE client-side gate of generic grid export, run where a file can be started —
// when the dialog opens AND again at confirm (the only caller of doExportCsv / doExportXlsx / exportAllRowsViaRoute),
// because the sheet may be closed while the dialog is open. "Selected rows" are built in the browser from rows
// already loaded, so the server's 403 cannot stop them — this re-check does, driven by the server-set
// `gridExportClosure` marker. Refusing toasts the reason instead of failing silently. On an ordinary sheet it is
// always true, so nothing there changes.
function canRunGridExport(): boolean {
  // Capabilities of another sheet (mid-switch): nothing is known about the active sheet yet — refuse quietly.
  if (capabilitiesStale.value) return false
  if (!gridExportClosed.value) return true
  showError(wb('notice.gridExportClosed', isZh.value))
  return false
}

function openExportDialog(initialFormat: 'csv' | 'xlsx') {
  if (!canRunGridExport()) return
  if (!scopedGridFields.value.length) return
  exportInitialFormat.value = initialFormat
  exportDialogVisible.value = true
}

function onExportDialogConfirm(payload: ExportConfirmPayload) {
  exportDialogVisible.value = false
  // Re-checked at confirm time: the sheet may have been closed (context reloaded) while the dialog was open.
  if (!canRunGridExport()) return
  const selectedFieldIds = new Set(payload.fieldIds)
  // Preserve the on-screen column order; ignore unknown ids defensively.
  const fields = scopedGridFields.value.filter((f) => selectedFieldIds.has(f.id))
  if (!fields.length) return
  if (payload.rowScope === 'selected') {
    // Client-side: the loaded+masked rows, narrowed to the selection.
    const rows = grid.rows.value.filter((r) => exportSelectedRecordIds.value.has(r.id))
    if (payload.format === 'csv') doExportCsv(fields, rows)
    else void doExportXlsx(fields, rows)
    return
  }
  // All rows → full-sheet masked backend route.
  void exportAllRowsViaRoute(fields.map((f) => f.id), payload.format)
}

async function exportAllRowsViaRoute(fieldIds: string[], format: 'csv' | 'xlsx') {
  const sheetId = workbench.activeSheetId.value
  if (!sheetId) return
  try {
    const { blob, filename } = await workbench.client.exportSheet({
      sheetId,
      viewId: workbench.activeViewId.value || undefined,
      fieldIds,
      format,
    })
    triggerDownloadNamed(blob, filename || `${activeSheetExportName.value || 'export'}.${format}`)
  } catch (err: any) {
    showError(err?.message ?? wb(format === 'csv' ? 'toast.csvExportFailed' : 'toast.excelExportFailed', isZh.value))
  }
}

function triggerDownload(blob: Blob, extension: string) {
  triggerDownloadNamed(blob, `${activeSheetExportName.value || 'export'}.${extension}`)
}

// Download a blob under an exact filename (the server's Content-Disposition for the route path).
function triggerDownloadNamed(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

// 客户反馈 2026-09-24 #4c (B1): the "selected rows" client export writes date-times as the SAME
// `YYYY-MM-DD HH:mm` business wall clock the grid shows (dateTime: explicit non-UTC field zone, else the
// business zone; createdTime/modifiedTime: business zone) — matching the server's "all rows" route, so
// both files re-import to the same instants. A non-date-time value keeps its raw projection.
function doExportCsv(fields: GridExportField[], rowList: GridExportRow[]) {
  const header = fields.map((f) => csvEscape(f.name)).join(',')
  const rows = rowList.map((row) =>
    fields.map((f) => {
      const v = row.data[f.id]
      if (v === null || v === undefined) return ''
      const wallClock = dateTimeExportText(f, v)
      if (wallClock !== null) return csvEscape(wallClock)
      if (typeof v === 'boolean') return v ? 'true' : 'false'
      if (Array.isArray(v)) return csvEscape(v.map(String).join('; '))
      return csvEscape(String(v))
    }).join(','),
  )
  const csv = [header, ...rows].join('\n')
  triggerDownload(new Blob([csv], { type: 'text/csv;charset=utf-8;' }), 'csv')
}

function csvEscape(val: string): string {
  if (val.includes(',') || val.includes('"') || val.includes('\n')) return `"${val.replace(/"/g, '""')}"`
  return val
}

async function doExportXlsx(fields: GridExportField[], rowList: GridExportRow[]) {
  try {
    const xlsxModule = (await import('xlsx')) as unknown as Parameters<typeof buildXlsxBuffer>[0]
    const headers = fields.map((f) => f.name)
    const rows = rowList.map((row) =>
      fields.map((f) => {
        const v = row.data[f.id]
        if (v === null || v === undefined) return ''
        const wallClock = dateTimeExportText(f, v)
        if (wallClock !== null) return wallClock
        if (typeof v === 'boolean') return v
        if (typeof v === 'number') return v
        if (Array.isArray(v)) return v.map((item) => (typeof item === 'object' ? JSON.stringify(item) : String(item))).join('; ')
        if (typeof v === 'object') return JSON.stringify(v)
        return String(v)
      }),
    )
    // Sheet display name for the xlsx tab (G-10 follow-up, same ruling as the filename above).
    // buildXlsxBuffer's safeXlsxSheetName owns ALL SheetJS tab-name rules (forbidden chars,
    // 31-char cap, edge apostrophes, reserved 'History') — a hostile display name can't throw.
    const buffer = buildXlsxBuffer(xlsxModule, { sheetName: activeSheetExportName.value || 'export', headers, rows })
    triggerDownload(new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'xlsx')
  } catch (err: any) {
    showError(err?.message ?? wb('toast.excelExportFailed', isZh.value))
  }
}

const drawerRecordIds = computed(() => grid.rows.value.map((r) => r.id))

function onDrawerNavigate(recordId: string) {
  // The drawer's previous / next, and its chord, which works with the caret still in a field: selectRecord commits
  // that field first and gives it the focus back after the move (releaseDrawerFocus).
  void selectRecord(recordId)
}

/** Before the drawer moves to another record: blur its focused control, so the control commits while its own record
 *  is still the one shown (the drawer's fields commit on blur, and the rich text editor keeps its draft while
 *  focused), as closing the drawer does (see flushActiveFieldEdit). Returns what gives the focus back once the drawer
 *  shows the next record: to that control (the drawer reuses it), with the caret at the end of a rich text editor, or
 *  to the drawer's open tab when the control is gone (a field hidden there), so the chord, Esc and typing go on
 *  working, unless something else has the focus by then. Null when the focus is not in the drawer. */
function releaseDrawerFocus(reason: 'navigate' | 'close' = 'navigate'): (() => Promise<void>) | null {
  const active = document.activeElement
  const drawer = active instanceof HTMLElement ? active.closest<HTMLElement>('.meta-record-drawer') : null
  if (!drawer) return null
  const focused = active as HTMLElement
  const selection = reason === 'close' && focused.isContentEditable ? document.getSelection() : null
  const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null
  focused.blur()
  return async () => {
    await nextTick()
    const now = document.activeElement
    if (now && now !== document.body) return
    if (focused.isConnected) focused.focus({ preventScroll: true })
    if (document.activeElement === focused) {
      if (reason === 'close') focused.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
      // Cancelling a close keeps the same record. Only reuse a selection still inside this editor.
      if (range && focused.contains(range.commonAncestorContainer)) {
        selection?.removeAllRanges()
        selection?.addRange(range)
      } else if (focused.isContentEditable) {
        const selection = document.getSelection()
        selection?.selectAllChildren(focused)
        selection?.collapseToEnd()
      }
    } else if (drawer.isConnected && document.activeElement === document.body) {
      drawer.querySelector<HTMLElement>('[role="tabpanel"]')?.focus({ preventScroll: true })
    }
  }
}

// --- Beforeunload: warn on unsaved changes ---
function onBeforeUnload(e: BeforeUnloadEvent) {
  // Best-effort: blur the focused field so an in-progress edit is dispatched
  // before the page unloads (#1672). The async PATCH may not finish before a
  // hard reload, but the optimistic update + request are at least issued.
  flushActiveFieldEdit()
  // Read after the flush: the edit it dispatched is a cell write still out.
  if (!hasBlockingUnloadState.value && pendingCellWrites() === 0) return
  e.preventDefault()
  e.returnValue = ''
}

// mod+z / mod+y / mod+shift+z belong to the workbench while it is mounted (utils/workbench-undo.ts,
// installed on the document in onMounted): the browser's own undo never runs on the page, since it is
// page-wide and can revert another field. A text control's chord is its own step or nothing; the grid's
// undo/redo runs from a non-text target in the workbench, or from the page itself after a press on the
// grid's cells or the drawer's title or fields (their edits are cell patches; a button or file input
// there, the grid's footer, the drawer's comments, or a rail or manager rename is not:
// `isWorkbenchGridSurface`).
const workbenchRootRef = ref<HTMLElement | null>(null)
const workbenchUndo = createWorkbenchUndo({
  isInsideWorkbench: (node) => !!workbenchRootRef.value?.contains(node),
  isGridSurface: isWorkbenchGridSurface,
  isGridTarget: isWorkbenchGridTarget,
})
let removeWorkbenchUndo: (() => void) | null = null
let removeYjsClientOutdatedNotice: (() => void) | null = null
let removeYjsInvalidChangeNotice: (() => void) | null = null
let removeYjsRecordLockedNotice: (() => void) | null = null
// The drawer's controls are reused when it shows another record (and the sheet's and view's controls
// when those change), so a control's history must not outlive what it was typed for: with equal content
// in both (commonly empty), an undo would bring record A's typing into record B and save it there.
watch([selectedRecordId, () => workbench.activeSheetId.value, () => workbench.activeViewId.value], () => workbenchUndo.reset())

function onGlobalKeydown(e: KeyboardEvent) {
  // '?' toggles the shortcuts overlay, except while typing: in a form control or in an editable surface
  // (the rich-text editor is a contenteditable div, not an input).
  if (e.key === '?' && !(e.target as HTMLElement)?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) { showShortcuts.value = !showShortcuts.value }
  // UI-P2-2c: Escape closes the narrow-width drawer — scoped to events that originate FROM WITHIN the
  // rail (the toggle button, a tree node, the base picker) so it never steals Escape from an unrelated
  // in-progress interaction elsewhere in the workbench (e.g. a cell editor) that isn't inside the rail
  // and may rely on its own Escape semantics. No focus trap / no scrim in this slice (documented gap,
  // design MD §5) — this is a non-modal overlay, so background content stays reachable throughout.
  else if (e.key === 'Escape' && isRailDrawerOpen.value && (e.target as HTMLElement)?.closest('.mt-workbench__rail')) {
    railCollapsed.value = true
    void nextTick(() => railToggleRef.value?.focus())
  }
}

// --- Record deep-link (read recordId from URL hash) ---
function parseDeepLink(): string | null {
  try {
    const hash = window.location.hash // e.g. #recordId=rec_abc123
    const m = hash.match(/recordId=([^&]+)/)
    return m ? decodeURIComponent(m[1]) : null
  } catch { return null }
}

async function applyCommentDeepLink(recordId: string, options?: {
  commentId?: string | null
  fieldId?: string | null
  openComments?: boolean
  isCurrentOpen?: () => boolean
}) {
  await resolveDeepLink(recordId, {
    openComments: options?.openComments === true || Boolean(options?.commentId),
    highlightCommentId: options?.commentId ?? null,
    markReadCommentId: options?.commentId ?? null,
    targetFieldId: options?.fieldId ?? null,
    isCurrentOpen: options?.isCurrentOpen,
  })
}

// Update URL hash — record inspector v3 (2026-09-05, PR-A §1.1, W2 lock §3.1 erratum W2-E2): the
// hash means "this record is EXPANDED", so it is written only while `inspectorOpen &&
// selectedRecordId` (both, not `selectedRecordId` alone) and stripped the moment either goes
// false — a reload must not resurrect a panel the user explicitly closed (`selectedRecordId` alone
// now survives close, per `onCloseDrawer` above, so it can no longer be the sole hash trigger).
watch([selectedRecordId, inspectorOpen], ([rid, open]) => {
  try {
    if (rid && open) window.history.replaceState(window.history.state, '', `#recordId=${encodeURIComponent(rid)}`)
    else if (window.location.hash.includes('recordId=')) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
  } catch { /* */ }
})

// Record inspector v3 (2026-09-05, PR-A §1.1): several PRE-EXISTING paths clear `selectedRecordId`
// outright (record deleted, bulk-delete removed it, an external-context switch, a merge finding it
// gone) — every one of them relied, pre-PR-A, on `selectedRecordId` alone gating the panel's
// visibility, so clearing it was sufficient to close the panel too. Now that visibility is
// `inspectorOpen && selectedRecordId`, a stale `inspectorOpen=true` left behind by any of those
// paths would silently reopen the panel the moment `selectedRecordId` is set again by an ordinary
// cursor move (e.g. a plain grid click) — a real, not merely stale-state, bug. One watcher here
// closes that loop for every current AND future such call site, rather than patching each one.
watch(selectedRecordId, (rid) => {
  if (!rid) inspectorOpen.value = false
})

watch([selectedRecordId, () => workbench.activeViewId.value], () => {
  formSuccessMessage.value = null
  formErrorMessage.value = null
  formFieldErrors.value = {}
})

// PR-B2 (§1.3): field-anchored errors belong to the record they were raised on — the same
// record/view edge that resets the form-field errors above discards them (MetaRecordFieldsPanel drops
// its rejected-value drafts on the record-id edge on its side, so control and alert reset together).
watch([selectedRecordId, () => workbench.activeViewId.value], () => {
  // Invalidates older requests even when navigation returns to the same record and field.
  inspectorPatchOwners.clear()
  inspectorFieldErrorEntries.value = {}
}, { flush: 'sync' })
// PR-B2 (§1.3): the VERSION_CONFLICT field marker lives exactly as long as the conflict it mirrors —
// reload / retry / dismiss (and any later patchCell, which resets `conflict` first) all clear
// `grid.conflict` in the composable (unchanged); the marker for that field follows. Round 2: ONLY the
// marker — an entry the conflict path wrote. A validation alert on the same field (origin 'field')
// survives a conflict on that field being raised and cleared, e.g. by a grid-path edit.
watch(() => grid.conflict.value, (current, previous) => {
  if (!current && previous) clearInspectorFieldError(previous.fieldId, 'conflict')
})

async function refreshDialogMeta() {
  // A background poll must not supersede a pending base-context switch.
  if (workbench.loading.value) return
  const activeSheetId = workbench.activeSheetId.value
  if (!activeSheetId) return
  if (dialogMetaRefreshInFlight) {
    dialogMetaRefreshQueued = true
    return
  }
  dialogMetaRefreshInFlight = true
  try {
    dialogMetaRefreshQueued = false
    const refreshed = await workbench.loadSheetMeta(activeSheetId)
    // workbenchAlive: this write lands AFTER an await, so a refresh still in flight when the
    // workbench unmounted must not write into a torn-down grid.
    if (refreshed && workbenchAlive && workbench.activeSheetId.value === activeSheetId) {
      // #5743: an unchanged poll no longer replaces workbench.fields, so the computed hands back the
      // very same field objects — reseating grid.fields anyway would invalidate every grid computed
      // and re-render the table on each keep-alive tick for nothing.
      const nextFields = propertyVisibleWorkbenchFields.value
      const currentFields = grid.fields.value
      const sameFields = currentFields.length === nextFields.length
        && currentFields.every((field, index) => field === nextFields[index])
      if (!sameFields) grid.fields.value = [...nextFields]
    }
  } catch {
    // Keep dialog refresh silent; explicit save paths still surface errors.
  } finally {
    dialogMetaRefreshInFlight = false
    // workbenchAlive: the dialog refs dialogMetaRefreshWanted() reads survive unmount and the
    // "sheet changed mid-flight" clause below is true by construction after a teardown that
    // switched sheets, so without this a refresh in flight during teardown would issue one more
    // GET /fields + GET /context into a dead component.
    const shouldRefresh = workbenchAlive && dialogMetaRefreshWanted()
    if (shouldRefresh && (dialogMetaRefreshQueued || workbench.activeSheetId.value !== activeSheetId)) {
      dialogMetaRefreshQueued = false
      void refreshDialogMeta()
    }
  }
}

// Same predicate the watch below uses to arm/disarm the keep-alive — the visibility listener has to
// re-check it because a dialog can close between a tab being hidden and it coming back.
function dialogMetaRefreshWanted(): boolean {
  return Boolean(
    (showFieldManager.value || showPermissionManager.value || showViewManager.value || showImportModal.value)
    && workbench.activeSheetId.value,
  )
}

function stopDialogMetaRefresh() {
  if (dialogMetaRefreshTimer != null) {
    window.clearInterval(dialogMetaRefreshTimer)
    dialogMetaRefreshTimer = null
  }
  if (dialogMetaVisibilityListener) {
    document.removeEventListener('visibilitychange', dialogMetaVisibilityListener)
    dialogMetaVisibilityListener = null
  }
  dialogMetaRefreshQueued = false
}

// #5743 follow-up: a refresh that is NOT an interval tick (dialog open, visibility catch-up) also
// RESTARTS the cadence. Without the re-arm the interval kept the phase it had before the tab went
// hidden, so "hidden 20 s -> visible" fired the catch-up and then let the pre-existing tick land a
// few seconds later: two refreshes inside one 15 s window. The re-arm lives in this helper instead
// of inline in the listener body so the listener closure identity never changes (the very function
// object that was added is what stopDialogMetaRefresh must hand removeEventListener), and so at
// most one interval is ever alive: the previous id is cleared before the new one lands in the same
// slot stopDialogMetaRefresh reads.
function armDialogMetaRefreshTimer() {
  if (dialogMetaRefreshTimer != null) window.clearInterval(dialogMetaRefreshTimer)
  dialogMetaRefreshTimer = window.setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    void refreshDialogMeta()
  }, DIALOG_META_REFRESH_INTERVAL_MS)
}

// #5743: open → refresh once, then a SLOW keep-alive (15 s), skipped entirely while the tab is
// hidden and re-fired once the moment it comes back. The old 1200 ms cadence pinned an idle admin
// tab at ~1 req/s per open dialog forever; the composable's fingerprint check now also keeps an
// unchanged answer from re-seating sheets/views/fields identities on every tick.
function startDialogMetaRefresh() {
  stopDialogMetaRefresh()
  void refreshDialogMeta()
  armDialogMetaRefreshTimer()
  if (typeof document !== 'undefined') {
    dialogMetaVisibilityListener = () => {
      if (document.visibilityState === 'hidden') return
      if (!dialogMetaRefreshWanted()) return
      void refreshDialogMeta()
      armDialogMetaRefreshTimer()
    }
    document.addEventListener('visibilitychange', dialogMetaVisibilityListener)
  }
}

// --- Bulk delete ---
async function onBulkDelete(recordIds: string[]) {
  const writeIdentity = beginRowEdit()
  if (!writeIdentity) return
  if (recordIds.some((recordId) => !ensureCanDeleteRecord(recordId))) return
  const seenVersions = recordIds.map((recordId) => drawerRecordById(recordId)?.version)
  // ADR §12.7 ①: one question for the whole selection, with the manual rows' dependents summed.
  const manualIds = manualRowIdsForDependentsCheck(recordIds)
  if (manualIds.length > 0 && !(await confirmManualRowDependents(manualIds))) return
  if (!grid.isWriteIdentityCurrent(writeIdentity)) {
    showError(metaCoreLabel('grid.errorSessionChanged', isZh.value))
    return
  }
  const results = await Promise.all(recordIds.map((rid, i) => grid.deleteRecord(rid, seenVersions[i])))
  if (!grid.isWriteIdentityCurrent(writeIdentity)) return
  const deletedIds = recordIds.filter((_, i) => results[i])
  const failedIds = recordIds.filter((_, i) => !results[i])
  if (selectedRecordId.value && deletedIds.includes(selectedRecordId.value)) selectedRecordId.value = null
  if (deletedIds.length > 0) showSuccess(fmtRecordsDeleted(deletedIds.length, isZh.value))
  if (failedIds.length > 0) {
    showError(grid.error.value || wb('toast.bulkDeleteFailed', isZh.value))
    if (!grid.loading.value) await grid.reloadCurrentPage()
  }
}

const bulkEditDialog = reactive<{
  visible: boolean
  mode: 'set' | 'clear'
  recordIds: string[]
  busy: boolean
  error: string | null
  resultMessage: string | null
}>({ visible: false, mode: 'set', recordIds: [], busy: false, error: null, resultMessage: null })

const bulkFill = reactive<{
  rows: MetaRecord[]; labels: Record<string, string>; sheetId: string | null; viewId: string | null
  people: Record<string, Record<string, PersonSummary[]>>; completedIds: string[]
  result: { updated: string[]; failed: Array<{ recordId: string; reason: string }> } | null
  refreshToken: number; generation: number
}>({ rows: [], labels: {}, people: {}, completedIds: [], sheetId: null, viewId: null, result: null, refreshToken: 0, generation: 0 })

watch([() => workbench.activeSheetId.value, () => workbench.activeViewId.value, currentUserId], resetBulkEdit)
function resetBulkEdit() {
  bulkFill.generation++
  bulkEditDialog.visible = false
  bulkEditDialog.recordIds = []
  bulkFill.rows = []
  bulkFill.labels = {}
  bulkFill.people = {}
  bulkFill.completedIds = []
  bulkFill.result = null
}

function onBulkEditRequest(payload: { mode: 'set' | 'clear'; recordIds: string[] }) {
  if (!effectiveRowActions.value.canEdit || bulkEditDialog.busy) return
  bulkFill.generation++
  bulkFill.sheetId = workbench.activeSheetId.value
  bulkFill.viewId = workbench.activeViewId.value
  bulkFill.rows = JSON.parse(JSON.stringify(grid.rows.value.filter(row => payload.recordIds.includes(row.id))))
  captureSelectionLabels(payload.recordIds)
  bulkFill.labels = { ...gridSelectionLabels.value }
  bulkFill.people = JSON.parse(JSON.stringify(grid.personSummaries.value))
  bulkFill.completedIds = []
  bulkFill.result = null
  bulkEditDialog.visible = true
  bulkEditDialog.mode = payload.mode
  bulkEditDialog.recordIds = [...new Set(payload.recordIds)]
  bulkEditDialog.busy = false
  bulkEditDialog.error = null
  bulkEditDialog.resultMessage = null
}

function onBulkEditCancel() {
  if (bulkEditDialog.busy) return
  bulkEditDialog.visible = false
  bulkEditDialog.busy = false
  bulkEditDialog.error = null
  bulkEditDialog.resultMessage = null
}

async function onBulkFillApply(changes: CellChange[]) {
  if (bulkEditDialog.busy || !bulkEditDialog.visible || !effectiveRowActions.value.canEdit) return
  if (bulkFill.sheetId !== workbench.activeSheetId.value || bulkFill.viewId !== workbench.activeViewId.value) return
  const allowed = new Set(bulkFill.result ? bulkFill.result.failed.map(item => item.recordId) : bulkEditDialog.recordIds)
  if (!changes.length || changes.some(change => !allowed.has(change.recordId))) return
  const generation = bulkFill.generation
  bulkEditDialog.busy = true
  bulkEditDialog.error = null
  try {
    const result = await grid.patchBulkChanges(changes)
    if (generation !== bulkFill.generation) return
    bulkFill.completedIds = [...new Set([...bulkFill.completedIds, ...result.updated])]
    bulkFill.result = { updated: bulkFill.completedIds, failed: result.failed }
    if (result.refreshRequired) bulkEditDialog.error = isZh.value ? '修改已保存，部分人员名称未刷新，请重新加载表格。' : 'Changes saved. Reload the table to refresh member names.'
  } catch (error) {
    if (generation !== bulkFill.generation) return
    bulkEditDialog.error = error instanceof Error ? error.message : bulkEditLabel('bulk.errorFailed', isZh.value)
  } finally { bulkEditDialog.busy = false }
}

async function onBulkFillRefreshFailed(recordIds: string[]) {
  if (bulkEditDialog.busy || !bulkFill.sheetId || !bulkFill.result) return
  const failedIds = new Set(bulkFill.result.failed.map(item => item.recordId))
  if (!recordIds.length || recordIds.some(id => !failedIds.has(id))) return
  const generation = bulkFill.generation
  const sheetId = bulkFill.sheetId
  const viewId = bulkFill.viewId || undefined
  bulkEditDialog.busy = true
  bulkEditDialog.error = null
  try {
    const refreshed: MetaRecord[] = []
    // Bound concurrency and retain every failed id, including records that became inaccessible.
    for (let offset = 0; offset < recordIds.length; offset += 10) {
      const results = await Promise.allSettled(recordIds.slice(offset, offset + 10).map(id => workbench.client.getRecord(id, { sheetId, viewId })))
      if (generation !== bulkFill.generation) return
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason
        const context = result.value
        refreshed.push({ ...context.record, locked: context.record.locked || context.rowActions?.canEdit === false })
      }
    }
    bulkFill.rows = refreshed
    bulkEditDialog.recordIds = [...recordIds]
    bulkFill.result = null
    bulkFill.refreshToken++
  } catch (error) {
    if (generation === bulkFill.generation) bulkEditDialog.error = error instanceof Error ? error.message : bulkEditLabel('bulk.errorFailed', isZh.value)
  } finally { bulkEditDialog.busy = false }
}

async function onBulkEditApply(payload: { mode: 'set' | 'clear'; fieldId: string; value: unknown; recordIds: string[] }) {
  bulkEditDialog.busy = true
  bulkEditDialog.error = null
  bulkEditDialog.resultMessage = null
  try {
    const writeIdentity = grid.captureWriteIdentity()
    const result = await grid.bulkPatch({
      fieldId: payload.fieldId,
      value: payload.mode === 'clear' ? null : payload.value,
      recordIds: payload.recordIds,
    })
    if (!grid.isRowsIdentity(writeIdentity)) {
      bulkEditDialog.visible = false
      return
    }
    const updatedCount = result.updated.length
    const requestedCount = payload.recordIds.length
    if (result.failed.length > 0) {
      // G-10 follow-up (owner ruling 2026-07-15): normal-user surface — each sampled failure leads
      // with the record's display name (bulkFillRecordName over the already-loaded rows; its own
      // fallback keeps the raw id only when the row is no longer loaded). Zero new fetches.
      const sampleFailures = fmtBulkFailureSamples(result.failed, bulkFillRecordName)
      bulkEditDialog.error = fmtBulkFailure(result.failed.length, requestedCount, sampleFailures, isZh.value)
      if (updatedCount > 0) {
        bulkEditDialog.resultMessage = fmtBulkPartialSuccess(updatedCount, requestedCount, payload.mode, isZh.value)
      }
    } else if (updatedCount < requestedCount) {
      bulkEditDialog.resultMessage = fmtBulkPartialSuccess(updatedCount, requestedCount, payload.mode, isZh.value)
    } else {
      bulkEditDialog.resultMessage = fmtBulkSuccess(updatedCount, payload.mode, isZh.value)
    }
    if (updatedCount > 0 && bulkEditDialog.resultMessage) showSuccess(bulkEditDialog.resultMessage)
    if (result.failed.length > 0 && bulkEditDialog.error) showError(bulkEditDialog.error)
    if (result.failed.length === 0 && updatedCount === requestedCount) {
      bulkEditDialog.visible = false
    }
  } catch (e: any) {
    const message = e?.message ?? bulkEditLabel('bulk.errorFailed', isZh.value)
    const errorMessage = e?.code === 'VERSION_CONFLICT'
      ? fmtBulkVersionConflict(message, isZh.value)
      : message
    bulkEditDialog.error = errorMessage
    showError(errorMessage)
  } finally {
    bulkEditDialog.busy = false
  }
}

// --- Deep-link record fetch (when record not in current page) ---

// Resolving a deep link opens the inspector. A same-record data-only refresh leaves its open and comment state alone.
async function resolveDeepLink(recordId: string, options?: {
  openComments?: boolean
  highlightCommentId?: string | null
  markReadCommentId?: string | null
  targetFieldId?: string | null
  isCurrentOpen?: () => boolean
  isCurrentEvidence?: () => boolean
  notification?: { sameSheet: boolean; isCurrent: () => boolean }
  isCurrentRefresh?: () => boolean
}) {
  if (recordViewDenied.value) return
  const denialGeneration = inspectorDenialGeneration
  const denial = recordDenials.get(recordId)
  // `open: true` is merged into whatever `selectRecord` opts this call already builds — NOT set on
  // `inspectorOpen` directly here — so a declined discard-changes prompt inside `selectRecord`'s own
  // guard cancels the open too (see that function's own comment; same fix as `openRecord`).
  const { isCurrentOpen, isCurrentEvidence, notification, isCurrentRefresh, ...recordOptions } = options ?? {}
  const isCurrent = () => isCurrentOpen?.() !== false && isCurrentEvidence?.() !== false && notification?.isCurrent() !== false
  if (!isCurrent()) return
  const selectOpts = { ...recordOptions, open: true, fromNotification: notification }
  // First check if it's in the current rows. The grid keeps the rows of the sheet left until the next page is in.
  const inPage = !isCurrentEvidence && grid.rows.value !== rowsLeft && grid.rows.value.find((r) => r.id === recordId)
  if (inPage) {
    if (!isCurrentRefresh) await selectRecord(recordId, selectOpts)
    return
  }
  // Fetch from server. A user who moves to another sheet meanwhile has left the record.
  const left = sheetsLeft
  try {
    if (isCurrentRefresh?.() === false) return
    const ctx = await workbench.client.getRecord(recordId, {
      sheetId: workbench.activeSheetId.value || undefined,
      viewId: workbench.activeViewId.value || undefined,
    })
    if (left !== sheetsLeft || (ctx.sheet?.id && workbench.activeSheetId.value && ctx.sheet.id !== workbench.activeSheetId.value)) return
    if (!isCurrent() || isCurrentRefresh?.() === false) return
    if (denialGeneration !== inspectorDenialGeneration || recordViewDenied.value) return
    if (denial !== recordDenials.get(recordId)) return
    if (isCurrentRefresh && deepLinkedRecord.value?.id === recordId && deepLinkedRecord.value.version > ctx.record.version) return
    // When the record shown is itself deep-linked, the drawer shows another record from here on: commit its focused
    // control first (selectRecord then finds none in the drawer, so the focus comes back from here).
    const moves = recordId !== selectedRecordId.value
    const restoreDrawerFocus = moves ? releaseDrawerFocus() : null
    // The copy below is the record the drawer shows when that one is deep-linked too: it is replaced only once the
    // move is accepted. A declined discard prompt keeps the record shown, with its copy (replaced first, the drawer
    // was left empty), and the focus goes back to its control. selectRecord is told not to ask again.
    if (moves && !confirmDiscardRecordChanges()) {
      void restoreDrawerFocus?.()
      return
    }
    if (isCurrentEvidence) {
      grid.mergeRemoteRecord(ctx.record, {
        linkSummaries: ctx.linkSummaries,
        personSummaries: ctx.personSummaries,
        attachmentSummaries: ctx.attachmentSummaries,
      })
    }
    // A new record object resets every form control. A save may also finish during the bell lookup.
    const keepFormRecord = notification?.sameSheet && !moves && activeViewType.value === 'form'
      && deepLinkedRecord.value?.id === recordId
      && (formDirty.value || formSubmitting.value || deepLinkedRecord.value.version > ctx.record.version)
    if (!keepFormRecord) deepLinkedRecord.value = ctx.record
    deepLinkedRecordLinkSummaries.value = ctx.linkSummaries ?? {}
    deepLinkedRecordPersonSummaries.value = ctx.personSummaries ?? {}
    deepLinkedRecordAttachmentSummaries.value = ctx.attachmentSummaries ?? {}
    deepLinkedRecordCommentsScope.value = ctx.commentsScope
    deepLinkedRecordFieldPermissions.value = ctx.fieldPermissions ?? {}
    deepLinkedRecordViewPermissions.value = ctx.viewPermissions ?? {}
    deepLinkedRecordRowActions.value = ctx.rowActions ?? null
    if (isCurrentRefresh) return
    // The focus comes back as soon as the drawer shows the record, not after its comments load.
    // The pending lookup can disable or remove the form control the inspector would restore.
    const opener = keepFormRecord && !inspectorOpen.value
      ? notificationFormOpener(workbenchRootRef.value, effectiveFieldPermissions.value, effectiveRowActions.value.canEdit)
      : undefined
    const selected = selectRecord(recordId, { ...selectOpts, opener, discardConfirmed: true })
    void restoreDrawerFocus?.()
    await selected
  } catch (error) {
    if (left !== sheetsLeft) return
    if (!isCurrent() || isCurrentRefresh?.() === false) return
    if (denialGeneration !== inspectorDenialGeneration || recordViewDenied.value) return
    if (denial !== recordDenials.get(recordId)) return
    if (isCurrentEvidence) {
      showError(isZh.value ? '当前无法访问来源记录。' : 'The source record is unavailable.')
      return
    }
    // A read that failed says nothing about the record: it may just have been added.
    const failure = error as { status?: number; message?: string } | null
    // Status 0: no answer at all. A TypeError: the answer broke off.
    const unread = failure?.status === 0 || (failure?.status ?? 0) > 404
    if (error instanceof TypeError) showError(linkPickerLabel('linkPicker.errorLoad', isZh.value))
    else showError(unread && failure?.message ? failure.message : fmtRecordNotFound(recordId, isZh.value))
  }
}

function clearDeepLinkedRecordState() {
  deepLinkedRecord.value = null
  deepLinkedRecordLinkSummaries.value = {}
  deepLinkedRecordPersonSummaries.value = {}
  deepLinkedRecordAttachmentSummaries.value = {}
  deepLinkedRecordCommentsScope.value = null
  deepLinkedRecordFieldPermissions.value = {}
  deepLinkedRecordViewPermissions.value = {}
  deepLinkedRecordRowActions.value = null
}

async function mergeRemoteRecordContext(recordId: string): Promise<boolean> {
  const denial = recordDenials.get(recordId)
  if (!recordId) return false
  const inPage = grid.rows.value.some((row) => row.id === recordId)
  const isSelected = selectedRecordId.value === recordId
  if (!inPage && !isSelected) return false
  if (activeViewType.value === 'form' && isSelected) {
    await loadStandaloneForm()
    return true
  }

  const denialGeneration = inspectorDenialGeneration
  const readIdentity = grid.captureWriteIdentity()
  if (!grid.isRowsIdentity(readIdentity)) return true
  const left = sheetsLeft
  try {
    const ctx = await workbench.client.getRecord(recordId, {
      sheetId: workbench.activeSheetId.value || undefined,
      viewId: workbench.activeViewId.value || undefined,
    })
    // An obsolete event is handled so it cannot trigger a fallback reload over the denial or retry.
    if (denialGeneration !== inspectorDenialGeneration || recordViewDenied.value) return true
    // A retired realtime read is handled. Returning false would reload the whole view.
    if (denial !== recordDenials.get(recordId)) return true
    if (left !== sheetsLeft || !grid.isWriteIdentityCurrent(readIdentity)) return true
    const mergedInPage = grid.mergeRemoteRecord(ctx.record, {
      linkSummaries: ctx.linkSummaries,
      personSummaries: ctx.personSummaries,
      attachmentSummaries: ctx.attachmentSummaries,
    })
    if (selectedRecordId.value === recordId) {
      deepLinkedRecord.value = ctx.record
      deepLinkedRecordLinkSummaries.value = ctx.linkSummaries ?? {}
      deepLinkedRecordPersonSummaries.value = ctx.personSummaries ?? {}
      deepLinkedRecordAttachmentSummaries.value = ctx.attachmentSummaries ?? {}
      deepLinkedRecordCommentsScope.value = ctx.commentsScope
      deepLinkedRecordFieldPermissions.value = ctx.fieldPermissions ?? {}
      deepLinkedRecordViewPermissions.value = ctx.viewPermissions ?? {}
      deepLinkedRecordRowActions.value = ctx.rowActions ?? null
    }
    return mergedInPage || selectedRecordId.value === recordId
  } catch {
    return denialGeneration !== inspectorDenialGeneration || recordViewDenied.value || denial !== recordDenials.get(recordId)
      || left !== sheetsLeft || !grid.isWriteIdentityCurrent(readIdentity)
  }
}

// As a change by someone else, in place: with a page reload a row the view no longer shows would close the drawer, and
// the dialog in it, before the person has read the answer.
async function onRowFilled(recordId: string): Promise<void> {
  const shown = selectedRecordId.value === recordId || grid.rows.value.some((row) => row.id === recordId)
  if (shown && !await mergeRemoteRecordContext(recordId)) await grid.reloadCurrentPage()
}

async function applyRemoteRecordPatchContext(payload: {
  recordId: string
  version?: number
  fieldIds: string[]
  patch: Record<string, unknown>
}): Promise<boolean> {
  const fieldIds = payload.fieldIds.length > 0 ? payload.fieldIds : Object.keys(payload.patch)
  if (!payload.recordId || fieldIds.length === 0) return false
  if (fieldIds.some((fieldId) => !isCellRealtimeLocallyPatchable(fieldId))) return false

  let handled = grid.applyRemoteRecordPatch(payload.recordId, {
    version: payload.version,
    patch: payload.patch,
  })

  if (patchDeepLinkedRealtimeRecord(payload.recordId, payload.version, payload.patch)) {
    handled = true
  }

  return handled
}

function removeLocalRealtimeRecord(recordId: string): boolean {
  let handled = grid.removeRemoteRecord(recordId)
  if (selectedRecordId.value === recordId) {
    selectedRecordId.value = null
    showComments.value = false
    resetCommentInteractionState()
    clearDeepLinkedRecordState()
    handled = true
  } else if (deepLinkedRecord.value?.id === recordId) {
    clearDeepLinkedRecordState()
    handled = true
  }
  return handled
}

async function refreshSelectedRecordContext(recordId: string) {
  if (!recordId || selectedRecordId.value !== recordId) return
  if (activeViewType.value === 'form') {
    await loadStandaloneForm()
    return
  }
  const inPage = grid.rows.value.some((row) => row.id === recordId)
  if (inPage) return
  await refreshSelectedCopy(recordId)
}

async function refreshSelectedCopy(recordId: string, accept?: (record: MetaRecord) => boolean) {
  const denialGeneration = inspectorDenialGeneration
  const denial = recordDenials.get(recordId)
  const identity = grid.captureWriteIdentity()
  if (!grid.isRowsIdentity(identity)) return false
  const left = sheetsLeft
  try {
    const ctx = await workbench.client.getRecord(recordId, {
      sheetId: workbench.activeSheetId.value || undefined,
      viewId: workbench.activeViewId.value || undefined,
    })
    if (left !== sheetsLeft || denialGeneration !== inspectorDenialGeneration || recordViewDenied.value
      || !grid.isWriteIdentityCurrent(identity) || denial !== recordDenials.get(recordId) || selectedRecordId.value !== recordId || (accept && !accept(ctx.record))) return false
    deepLinkedRecord.value = ctx.record
    deepLinkedRecordLinkSummaries.value = ctx.linkSummaries ?? {}
    deepLinkedRecordPersonSummaries.value = ctx.personSummaries ?? {}
    deepLinkedRecordAttachmentSummaries.value = ctx.attachmentSummaries ?? {}
    deepLinkedRecordCommentsScope.value = ctx.commentsScope
    deepLinkedRecordFieldPermissions.value = ctx.fieldPermissions ?? {}
    deepLinkedRecordViewPermissions.value = ctx.viewPermissions ?? {}
    deepLinkedRecordRowActions.value = ctx.rowActions ?? null
    return true
  } catch (error) {
    const failure = error as { status?: number; code?: string } | null
    return left === sheetsLeft && denialGeneration === inspectorDenialGeneration && grid.isWriteIdentityCurrent(identity)
      && failure?.status === 403 && failure.code === 'FORBIDDEN' ? 'denied' : false
  }
}

// Override selectedRecord to also consider deep-linked record (the grid's row first for a record on the page: see
// `pageRowFor`)
const selectedRecordResolved = computed<MetaRecord | null>(() => {
  if (selectedRecordId.value) {
    const row = pageRowFor(selectedRecordId.value)
    if (row) return row
    if (deepLinkedRecord.value?.id === selectedRecordId.value) return deepLinkedRecord.value
    const inPage = grid.rows.value.find((r) => r.id === selectedRecordId.value)
    if (inPage) return inPage
  }
  return null
})

// 备料 「查看子件」 / 「查看所有使用位置」 (owner question 2026-11-07; utils/bom-relations.ts). The buttons exist only when
// /context sends the stockPreparationBomRelations block for the ACTIVE sheet (never from stale capabilities of the
// previous sheet). Pressing one sets the grid's VIEWER filter (useMultitableGrid setViewerFilter): GET /view narrows
// this viewer's rows; nothing is written to the shared view or the personal overlay. 查看子件 closes the drawer first
// (the open row is the parent and is not among its own children); 查看所有使用位置 keeps it open (the row is one of
// the positions). Both answer for the view, not for one pushed batch: they end the batch scope first.
const bomRelationsBlock = computed(() => (capabilitiesStale.value ? null : readBomRelationsBlock(capabilitySource.value)))
const inspectorBomRelations = computed<{ disabledReason: string | null } | null>(() => {
  const block = bomRelationsBlock.value
  const record = selectedRecordResolved.value
  if (!block || !record) return null
  return { disabledReason: bomRelationsSourceValue(block, record) === null ? bomRelationsLabel('action.noSource', isZh.value) : null }
})
const viewerFilterState = computed(() => grid.viewerFilter?.value ?? null)
async function onBomRelations(kind: BomRelationKind) {
  const block = bomRelationsBlock.value
  const record = selectedRecordResolved.value
  if (!block || !record) return
  const state = buildBomRelationsViewerFilter(kind, block, record, isZh.value)
  if (!state) return
  if (kind === 'children') {
    onCloseDrawer()
    // A pending edit the user chose to keep (confirmDiscardRecordChanges declined) keeps the drawer — and the grid as it is.
    if (inspectorOpen.value) return
  }
  if (batchRows.value !== undefined) {
    // Leaving the batch empties the grid at once. A drawer that stays open first takes its own copy of the record, so a
    // running upload or a refused value in it is not lost.
    if (inspectorOpen.value) {
      if (await refreshSelectedCopy(record.id) !== true) {
        if (selectedRecordId.value === record.id) {
          showError(isZh.value ? '暂时无法读取这条记录，请重试。' : 'This record cannot be read right now. Try again.')
        }
        return
      }
    }
    if (batchRows.value !== undefined) onShowWholeTable()
  }
  await grid.setViewerFilter(state)
}
async function onClearViewerFilter() {
  await grid.clearViewerFilter()
}

watch(
  [() => workbench.activeSheetId.value, visibleCommentPresenceRecordIds, () => effectiveRowActions.value.canComment],
  ([sheetId, recordIds, canComment]) => {
    if (!sheetId || !canComment || !recordIds.length) {
      commentPresenceState.clearPresence()
      return
    }
    void commentPresenceState.loadPresence({
      containerId: sheetId,
      targetIds: recordIds,
    })
  },
  { immediate: true },
)

// --- Standalone form bootstrap ---
async function loadStandaloneForm() {
  if (activeViewType.value !== 'form' || !workbench.activeViewId.value) return
  const loadVersion = ++standaloneFormLoadVersion
  try {
    const ctx = await workbench.client.loadFormContext({
      sheetId: workbench.activeSheetId.value || undefined,
      viewId: workbench.activeViewId.value || undefined,
      recordId: selectedRecordId.value || undefined,
    })
    if (loadVersion !== standaloneFormLoadVersion) return
    if (ctx.fields?.length) grid.fields.value = ctx.fields
    standaloneFormFieldPermissions.value = ctx.fieldPermissions ?? {}
    standaloneFormViewPermissions.value = ctx.viewPermissions ?? {}
    standaloneFormRowActions.value = ctx.rowActions ?? null
    if (ctx.record) {
      deepLinkedRecord.value = ctx.record
      deepLinkedRecordAttachmentSummaries.value = ctx.attachmentSummaries ?? {}
      deepLinkedRecordCommentsScope.value = ctx.commentsScope ?? null
      deepLinkedRecordFieldPermissions.value = ctx.fieldPermissions ?? {}
      deepLinkedRecordViewPermissions.value = ctx.viewPermissions ?? {}
      deepLinkedRecordRowActions.value = ctx.rowActions ?? null
      selectedRecordId.value = ctx.record.id
    }
  } catch { /* silent — grid loadViewData will handle */ }
}

function openWorkflowDesigner(recordId?: string) {
  // Defensive: the workflow-designer route is gated by the `workflow` product
  // feature; navigating without it makes the router guard redirect to
  // resolveHomePath() (#1673). Entries are already hidden via
  // canOpenWorkflowDesigner; this guards any remaining/programmatic caller.
  if (!featureFlags.hasFeature('workflow')) return
  void router.push({
    name: 'workflow-designer',
    query: {
      baseId: workbench.activeBaseId.value || undefined,
      sheetId: workbench.activeSheetId.value || undefined,
      viewId: workbench.activeViewId.value || undefined,
      recordId: recordId || undefined,
    },
  })
}

function openCommentInbox() {
  void router.push({
    name: 'multitable-comment-inbox',
  })
}

// F5 "More templates ->": close the template library ONLY when the navigation actually happened.
// Leaving this route runs MultitableEmbedHost's onBeforeRouteLeave -> confirmPageLeave(), which
// returns false whenever the user keeps unsaved drafts (form / field manager / view manager /
// import wizard / comment draft) and declines the confirm. vue-router then resolves push() with a
// NavigationFailure instead of throwing, so the old inline `@click="showTemplateLibrary = false"`
// swallowed the block: panel gone, page unchanged. A rejected push (guard error) is treated the
// same way -- navigation did not happen, so the panel stays open and the user gets a toast.
//
// NOT every NavigationFailure means "the guard blocked you": vue-router also resolves push() with
// `cancelled` (a later navigation superseded this one -- e.g. the user double-clicks this entry and
// the lazy template-center chunk is still loading, or MultitableEmbedHost's applyHostOverrides
// router.replace() lands mid-flight) and with `duplicated` (already on the target route). Those are
// not user-facing errors: the succeeding navigation owns the outcome, so we stay silent and leave
// the panel untouched instead of flashing a bogus "unsaved changes" toast.
function navigationWasSuperseded(failure: unknown): boolean {
  return (
    isNavigationFailure(failure, NavigationFailureType.cancelled) ||
    isNavigationFailure(failure, NavigationFailureType.duplicated)
  )
}

async function onGoToTemplateCenter(event?: MouseEvent | KeyboardEvent) {
  if (event) {
    // Mirror <router-link>'s guardEvent: leave modified / non-primary clicks to the browser so
    // Ctrl/Cmd/middle click still opens the template center in a new tab via the real href.
    if (event.defaultPrevented) return
    if (event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return
    if ('button' in event && typeof event.button === 'number' && event.button !== 0) return
    event.preventDefault()
  }
  const failure = await router
    .push({ name: TemplateCenterRouteName })
    .catch((error: unknown) => error ?? new Error('navigation failed'))
  if (!failure) {
    showTemplateLibrary.value = false
    return
  }
  if (navigationWasSuperseded(failure)) return
  showError(wb('toast.templateCenterBlocked', isZh.value))
}

async function loadCalendarHolidays(range: CalendarVisibleRange) {
  const from = String(range.from || '').trim()
  const to = String(range.to || '').trim()
  if (!from || !to) return
  // Record the latest emitted range BEFORE the auth-readiness gate so the
  // currentUserId watcher can replay it (Step 4 Codex constraint #3: visible
  // range can fire before currentUserId resolves; we must not silently skip).
  lastCalendarVisibleRange.value = range
  const userId = currentUserId.value
  if (!userId) {
    calendarHolidayFetchState.value = 'waiting-for-user'
    return
  }
  const cacheKey = `${from}|${to}|${userId}`
  if (calendarEffectiveCacheKey === cacheKey) return
  calendarEffectiveCacheKey = cacheKey
  const loadVersion = ++calendarHolidayLoadVersion
  calendarHolidayFetchState.value = 'loading'
  try {
    const result = await fetchEffectiveCalendar({
      from,
      to,
      userId,
      suppressUnauthorizedRedirect: true,
    })
    if (loadVersion !== calendarHolidayLoadVersion) return
    const items = Array.isArray(result?.items) ? result.items : []
    calendarHolidays.value = items
      .filter(isCalendarEffectiveItemNoteworthy)
      .map(effectiveCalendarItemToChip)
    calendarHolidayFetchState.value = calendarHolidays.value.length ? 'ready' : 'empty'
  } catch (error) {
    // Failure (network, 401/403 suppressed, server) must not block calendar
    // rendering — clear chips but leave the cell grid intact. Bust the cache
    // key so a later auth/retry can succeed.
    if (loadVersion === calendarHolidayLoadVersion) {
      calendarHolidays.value = []
      calendarHolidayFetchState.value = 'error'
      calendarEffectiveCacheKey = null
    }
    if (error instanceof EffectiveCalendarFetchError) {
      // Non-fatal; surface to console for debugging, no user-facing toast.
      console.debug('[MultitableWorkbench] effective-calendar load failed', error.status, error.message)
    }
  }
}

function onCalendarVisibleRangeChange(range: CalendarVisibleRange) {
  void loadCalendarHolidays(range)
}

// When currentUserId resolves AFTER MetaCalendarView has already emitted its
// first visible-range (the typical race on mount), replay the cached range so
// the calendar chips populate without waiting for the next user-driven nav.
watch(currentUserId, (next) => {
  if (next && lastCalendarVisibleRange.value) {
    void loadCalendarHolidays(lastCalendarVisibleRange.value)
  }
})

watch(
  [activeViewType, () => workbench.activeViewId.value, selectedRecordId],
  ([type, viewId]) => {
    if (type === 'form' && viewId) void loadStandaloneForm()
  },
)

watch(
  () => workbench.activeSheetId.value,
  (sheetId) => {
    showMentionPopover.value = false
    unsubscribeMentionRealtime?.()
    unsubscribeMentionRealtime = null
    commentMentionSuggestions.value = []

    if (!sheetId) {
      mentionInboxState.clearSummary()
      return
    }

    void mentionInboxState.loadSummary({ spreadsheetId: sheetId })
    // Mention candidates are never loaded as a list (#5795): the endpoint is search-required, and the
    // mention editors query it through searchCommentMentions as the user types.
    unsubscribeMentionRealtime = subscribeToMultitableCommentSheetRealtime(sheetId, {
      onCommentCreated: mentionInboxState.onRealtimeCommentCreated,
      onCommentUpdated: mentionInboxState.onRealtimeCommentUpdated,
      onCommentResolved: mentionInboxState.onRealtimeCommentResolved,
      onCommentDeleted: mentionInboxState.onRealtimeCommentDeleted,
    })
  },
  { immediate: true },
)

watch(
  [() => workbench.activeSheetId.value, () => workbench.activeViewId.value],
  () => {
    standaloneFormFieldPermissions.value = {}
    standaloneFormViewPermissions.value = {}
    standaloneFormRowActions.value = null
    if (deepLinkedRecord.value && deepLinkedRecord.value.id !== selectedRecordId.value) {
      deepLinkedRecordFieldPermissions.value = {}
      deepLinkedRecordViewPermissions.value = {}
      deepLinkedRecordRowActions.value = null
    }
  },
)

watch(
  [showFieldManager, showPermissionManager, showViewManager, showImportModal, () => workbench.activeSheetId.value],
  ([fieldManagerVisible, permissionManagerVisible, viewManagerVisible, importVisible, activeSheetId], [_prevFieldVisible, _prevPermissionVisible, _prevViewVisible, _prevImportVisible, prevSheetId]) => {
    const shouldRefresh = Boolean((fieldManagerVisible || permissionManagerVisible || viewManagerVisible || importVisible) && activeSheetId)
    if (!shouldRefresh) {
      stopDialogMetaRefresh()
      return
    }
    if (dialogMetaRefreshTimer == null || activeSheetId !== prevSheetId) {
      startDialogMetaRefresh()
    }
  },
)

// The move to the route's sheet that is under way, for the record the same route names.
let routeContextSync: Promise<ExternalContextSyncResult> | null = null
// What the route changed while the first sheet was loading; followed once that is done.
const routeWhileLoading = { context: false, record: false }
async function syncRouteContext(): Promise<ExternalContextSyncResult> {
  const sync = requestExternalContextSync({ baseId: props.baseId, sheetId: props.sheetId, viewId: props.viewId })
  routeContextSync = sync
  try {
    return await sync
  } finally {
    if (routeContextSync === sync) routeContextSync = null
  }
}
watch(
  () => [props.baseId ?? '', props.sheetId ?? '', props.viewId ?? '',
    handoffLink.value.kind === 'notification' ? handoffLink.value.batchId : ''] as const,
  async ([baseId, sheetId, viewId, batchId], [prevBaseId, prevSheetId, prevViewId, prevBatchId]) => {
    if (!workbenchReady.value) {
      if (baseId !== prevBaseId || sheetId !== prevSheetId || viewId !== prevViewId) routeWhileLoading.context = true
      return
    }
    if (baseId === prevBaseId && sheetId === prevSheetId && viewId === prevViewId) {
      if (!batchId || batchId === prevBatchId) return
      // Query-only navigation can arrive while the dashboard covers the grid, or after
      // the sidebar switched tables without changing the URL. Never follow an old query
      // just because the active table changed.
      if (linkedHandoffId.value) { exitDashboard(); return }
      const link = handoffLink.value
      if (link.kind !== 'notification' || link.sheetId !== sheetId || link.viewId !== viewId) return
    }
    await syncRouteContext()
  },
)

let routeRecordGeneration = 0
async function openRouteRecord(recordId = props.recordId) {
  const generation = ++routeRecordGeneration
  const isCurrent = () => generation === routeRecordGeneration
  if (!recordId) return
  const anchor = {
    commentId: props.commentId || null,
    fieldId: props.fieldId || null,
    openComments: props.openComments === true,
  }
  const routeDeferral = () => {
    const deferred = pendingExternalContext.value ?? replayingExternalContext?.request
    return deferred && deferred.requestId == null
      && serializeExternalContext(deferred.context) === serializeExternalContext(normalizeExternalContext(props)) ? deferred : null
  }
  // The rail changes the sheet without the route: the route's next record is still on the route's sheet.
  if (!routeDeferral() && !routeContextSync && props.sheetId && props.sheetId !== workbench.activeSheetId.value) void syncRouteContext()
  const deferred = routeDeferral()
  if (deferred) {
    // The route's record belongs to its destination, even when the anchor changes again during replay.
    const isCurrentSession = captureBaseSession()
    deferred.openRouteRecord = (applied) => {
      const navigation = notificationNavigation
      const isCurrentOpen = () => isCurrent() && navigation === notificationNavigation && isCurrentSession()
        && externalContextMatchesWorkbench(applied)
        && serializeExternalContext(deferred.context) === serializeExternalContext(normalizeExternalContext(props))
      if (isCurrentOpen()) void applyCommentDeepLink(recordId, { ...anchor, isCurrentOpen })
    }
    return
  }
  if (routeContextSync && (await routeContextSync.catch(() => null))?.status !== 'applied') return
  await applyCommentDeepLink(recordId, { ...anchor, isCurrentOpen: isCurrent })
}

watch(
  () => [props.recordId ?? '', props.commentId ?? '', props.fieldId ?? '', props.openComments === true ? '1' : '0'] as const,
  async (next, previous) => {
    if (next.every((value, index) => value === previous[index])) return
    if (workbenchReady.value) await openRouteRecord()
    else routeWhileLoading.record = true
  },
)

watch(
  [hasBlockingUnloadState, pendingExternalContext],
  ([blocked, pending]) => {
    if (!workbenchReady.value || blocked || !pending) return
    void replayPendingExternalContextIfReady()
  },
)

onMounted(async () => {
  removeWorkbenchUndo = installWorkbenchUndo(workbenchUndo, { undo: () => grid.undo(), redo: () => grid.redo() })
  // Realtime record editing was refused because this page is older than the server: said once per page load.
  removeYjsClientOutdatedNotice = onYjsClientOutdated(() => showError(metaCoreLabel('yjs.clientOutdated', isZh.value)))
  removeYjsInvalidChangeNotice = onYjsInvalidChange(() => showError(metaCoreLabel('yjs.invalidChange', isZh.value)))
  removeYjsRecordLockedNotice = onYjsRecordLocked(() => showError(metaCoreLabel('yjs.recordLocked', isZh.value)))
  window.addEventListener('beforeunload', onBeforeUnload)
  syncRailViewportState() // UI-P2-2c: establish narrow/wide state at mount. Runs in onMounted (AFTER the
  // first paint), so a narrow viewport may show the expanded rail for one frame before auto-collapse;
  // desktop is unaffected (the wide branch never writes state). Pre-paint sync would need SSR/layout-
  // effect machinery not used in this app — accepted as a known cosmetic limit (P2-2c gate NIT-2).
  window.addEventListener('resize', syncRailViewportState)
  void auth.getCurrentUserId().then((userId) => {
    currentUserId.value = userId
    onGridPageSizeOwnerResolved(userId)
  }).catch(() => undefined)
  // A11: one values-free availability read per mount (one retry on network/5xx), off the critical
  // path (never awaited). Any throw — including a client without the method — settles on 'unknown'.
  void resolveAiAvailability(() => workbench.client.aiAvailability()).then((state) => {
    aiAvailabilityState.value = state
  })
  try {
    // Perf: the bases rail must NOT gate the sheet's own context load — it only
    // determines base *selection* when the URL anchors nothing (loadBases picks
    // bases[0] via selectBase, and its guard already skips that when a sheetId
    // is anchored or a base is active). Anchored opens run it in parallel so an
    // uncached, sheet-irrelevant list stops serializing ahead of the grid.
    const isCurrent = captureBaseSession()
    const basesLoaded = loadBases()
    let contextLoaded = false
    if (workbench.activeBaseId.value) {
      contextLoaded = await workbench.loadBaseContext(workbench.activeBaseId.value, {
        sheetId: props.sheetId,
        viewId: props.viewId,
      })
    } else if (props.sheetId) {
      // Sheet-anchored URL with no baseId: let /context derive the
      // owning base from the sheet itself. syncContextState then sets
      // activeBaseId from ctx.sheet.baseId.
      contextLoaded = await workbench.loadSheetMeta(props.sheetId, { viewId: props.viewId })
    } else {
      // Nothing anchored: base selection depends on the bases list, so this
      // branch (and only this branch) waits for it before loading context.
      await basesLoaded
      if (!isCurrent()) return
      if (workbench.activeBaseId.value) {
        contextLoaded = await workbench.loadBaseContext(workbench.activeBaseId.value, {
          sheetId: props.sheetId,
          viewId: props.viewId,
        })
      } else {
        await workbench.loadSheets()
        contextLoaded = !workbench.error.value
      }
    }
    await basesLoaded
    if (!isCurrent()) return
    if (contextLoaded && workbench.activeBaseId.value) {
      rememberWorkbenchBaseOpen(workbench.activeBaseId.value)
    }
    // Ambient unread badge — deferred off the critical path (see finally).
    const routeUnchanged = () => !routeWhileLoading.context && !routeWhileLoading.record
    const deepRecordId = props.recordId ?? parseDeepLink()
    if (deepRecordId && routeUnchanged()) {
      await applyCommentDeepLink(deepRecordId, {
        commentId: props.commentId ?? null,
        fieldId: props.fieldId ?? null,
        openComments: props.openComments === true,
        isCurrentOpen: routeUnchanged,
      })
    }
    if (activeViewType.value === 'form') {
      await loadStandaloneForm()
    }
  } catch (e: any) {
    showError(e.message ?? wb('toast.workbenchInitFailed', isZh.value))
  } finally {
    workbenchReady.value = true
    emit('ready', {
      baseId: workbench.activeBaseId.value ?? '',
      sheetId: workbench.activeSheetId.value ?? '',
      viewId: workbench.activeViewId.value ?? '',
    })
    if (workbenchAlive && (routeWhileLoading.context || routeWhileLoading.record)) {
      if (routeWhileLoading.context) void syncRouteContext()
      void openRouteRecord(props.recordId ?? parseDeepLink() ?? undefined)
    }
    // Ambient comment unread badge: idle-deferred so it never adds a round
    // trip to the sheet-open critical path. Defensive: this runs OUTSIDE the
    // mount try/catch (idle callback), so a mocked/non-promise return must not
    // become an unhandled error.
    scheduleIdle(() => {
      if (!workbenchAlive) return
      try {
        void Promise.resolve(commentInboxState.refreshUnreadCount()).catch(() => undefined)
      } catch { /* ambient badge is best-effort */ }
    })
  }
})

onBeforeUnmount(() => {
  removeWorkbenchUndo?.()
  removeWorkbenchUndo = null
  removeYjsClientOutdatedNotice?.()
  removeYjsClientOutdatedNotice = null
  removeYjsInvalidChangeNotice?.()
  removeYjsInvalidChangeNotice = null
  removeYjsRecordLockedNotice?.()
  removeYjsRecordLockedNotice = null
  workbenchAlive = false
  closeConfigHistory()
  window.removeEventListener('beforeunload', onBeforeUnload)
  window.removeEventListener('resize', syncRailViewportState)
  stopDialogMetaRefresh()
  unsubscribeMentionRealtime?.()
  // Cancel a pending column-width persist so a late write can't fire after teardown.
  if (columnWidthPersistTimer) { clearTimeout(columnWidthPersistTimer); columnWidthPersistTimer = null }
})

useMultitableCommentRealtime({
  sheetId: computed(() => workbench.activeSheetId.value || undefined),
  selectedRecordId,
  commentsVisible: computed(() => inspectorOpen.value && commentsVisible.value),
  reloadSelectedRecordComments: async () => {
    if (!selectedRecordId.value) return
    await loadCommentsForRecord(selectedRecordId.value)
  },
  refreshUnreadCount: async () => {
    await commentInboxState.refreshUnreadCount()
  },
})

useMultitableSheetRealtime({
  sheetId: computed(() => workbench.activeSheetId.value || undefined),
  selectedRecordId,
  visibleRecordIds: visibleCommentPresenceRecordIds,
  structuralFieldIds: structuralRealtimeFieldIds,
  reloadCurrentSheetPage: async () => {
    await grid.reloadCurrentPage()
  },
  reloadSelectedRecordContext: refreshSelectedRecordContext,
  applyRemoteRecordPatch: applyRemoteRecordPatchContext,
  mergeRemoteRecord: mergeRemoteRecordContext,
  removeLocalRecord: removeLocalRealtimeRecord,
})

defineExpose({
  confirmPageLeave,
  getEmbedHostState,
  requestExternalContextSync,
})
</script>

<style scoped>
.mt-workbench { display: flex; flex-direction: column; height: 100%; background: #fff; }
/* position:relative establishes the positioning context .mt-workbench__rail--drawer (UI-P2-2c) anchors
   against — inert for every other child, which all stay in normal flow. */
.mt-workbench__content { display: flex; flex: 1; min-height: 0; position: relative; }
/* The grid can shrink below the inspector header when tools wrap. Only the open
   overlay anchors to the full workbench, below the global navigation. */
.mt-workbench:has(> .mt-workbench__content > .meta-record-drawer--overlay) { position: relative; }
.mt-workbench:has(> .mt-workbench__content > .meta-record-drawer--overlay) > .mt-workbench__content { position: static; }
.mt-workbench__main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
.mt-workbench__batch-push { display: inline-flex; align-items: center; }
.mt-workbench__batch-push :deep(.batch-push-bar) { padding: 0; gap: 2px; align-items: center; }
.mt-workbench__viewer-filter {
  margin: 8px 16px 0;
  padding: 8px 12px;
  border: 1px solid #b3d8ff;
  border-radius: 10px;
  background: #ecf5ff;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.mt-workbench__viewer-filter-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.mt-workbench__viewer-filter-note { font-size: 12px; line-height: 1.4; color: #606266; }
.mt-workbench__conflict {
  margin: 8px 16px 0;
  padding: 10px 12px;
  border: 1px solid #f3d08a;
  border-radius: 10px;
  background: #fff7e6;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.mt-workbench__conflict-copy { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #8a5a00; }
.mt-workbench__conflict-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
/* .mt-workbench__conflict-btn: all three sharers (reload / retry / dismiss in the conflict banner)
   are now <MtButton> (token-styled; reload/dismiss = default ghost, sanctioned border drop as in
   batch-1). The bespoke base CSS was removed to avoid double-styling the MtButton root; the class is
   kept on the elements only for selector stability (the existing workbench spec queries it). The
   `--primary` amber variant below is deliberately KEPT as an additive class — MtButton has no
   warning/amber variant, so it preserves the banner's attention fill on the retry action. */
.mt-workbench__conflict-btn--primary { background: #f59e0b; border-color: #f59e0b; color: #fff; }
.mt-workbench__actions { display: flex; flex-wrap: wrap; gap: 6px; padding: 4px 16px 0; }
.mt-workbench__capability-banner {
  margin: 8px 16px 0;
  padding: 3px 10px;
  border: 1px solid var(--ms-border-light, #e7e8ec);
  border-radius: 999px;
  background: var(--ms-bg-page, #f5f6f8);
  display: inline-flex;
  align-self: flex-start;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--ms-text-2, #646a73);
  max-width: calc(100% - 32px);
}
.mt-workbench__capability-banner::before {
  content: '\1F512';
  font-size: 10px;
  line-height: 1;
  opacity: 0.7;
}
.mt-workbench__capability-banner strong {
  font-weight: 600;
  color: var(--ms-text-1, #1f2329);
}
.mt-workbench__capability-banner span {
  color: var(--ms-text-2, #646a73);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mt-workbench__capability-banner--admin,
.mt-workbench__capability-banner--global-rbac {
  border-color: var(--ms-border-light, #e7e8ec);
  background: var(--ms-bg-page, #f5f6f8);
  color: var(--ms-text-2, #646a73);
}
.mt-workbench__capability-banner--sheet-grant {
  border-color: var(--el-color-primary-light-9, #eef3ff);
  background: var(--el-color-primary-light-9, #eef3ff);
  color: var(--el-color-primary-dark-2, #1e4fc0);
}
.mt-workbench__capability-banner--sheet-scope {
  border-color: var(--ms-border-light, #e7e8ec);
  background: var(--ms-bg-page, #f5f6f8);
  color: var(--ms-text-2, #646a73);
}
.mt-workbench__presence-chip { display: inline-flex; align-items: center; gap: 4px; padding: 3px 10px; border: 1px solid #91caff; border-radius: 12px; background: #e6f4ff; color: #0958d9; font-size: 12px; }
.mt-workbench__presence-chip strong { font-weight: 600; color: #003eb3; }
.mt-workbench__mention-chip { display: inline-flex; align-items: center; gap: 4px; padding: 3px 10px; border: 1px solid #e6a23c; border-radius: 12px; background: #fdf6ec; font-size: 12px; cursor: pointer; color: #e6a23c; }
.mt-workbench__mention-chip:hover { background: #faecd8; border-color: #d48806; }
.mt-workbench__mention-chip strong { font-weight: 600; color: #d48806; }
.mt-workbench__mention-chip--unread { border-color: #d48806; background: #faecd8; }
.mt-workbench__mention-chip-unread { color: #d48806; font-size: 11px; font-weight: 600; }
.mt-workbench__mention-chip-records { color: #999; font-size: 11px; }
.mt-workbench__mgr-btn { display: inline-flex; align-items: center; gap: 4px; padding: 3px 10px; border: 1px solid #ddd; border-radius: 4px; background: #fff; font-size: 12px; cursor: pointer; color: #666; }
.mt-workbench__mgr-btn:hover { background: #f5f7fa; color: #409eff; border-color: #c0d8f0; }
.mt-workbench__mgr-btn--attention { border-color: #f59e0b; color: #92400e; background: #fffbeb; }
/* A2 (2026-09-25): the toggle-dashboard button had a `--active` class bound but no matching rule —
   it visually looked identical whether the dashboard was open or not. */
.mt-workbench__mgr-btn--active { background: #ecf5ff; color: #409eff; border-color: #409eff; }
.mt-workbench__mgr-btn-icon { font-size: 15px; color: currentColor; }
.mt-workbench__mgr-badge { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; margin-left: 6px; padding: 0 6px; border-radius: 999px; background: #f59e0b; color: #fff; font-size: 11px; font-weight: 600; }
.mt-workbench__base-bar { padding: 8px 16px 0; border-bottom: 1px solid #f0f0f0; }
/* UI-P2-2b (design docs/development/multitable-ui-p2-2b-vertical-tree-design-20260713.md §2.1/§3.1):
   persistent, collapsible left rail housing the base-bar (workspace picker) + the sheet/view tree
   (MetaSheetViewRail). Width values (240px / 36px) are layout sizing, not color — the token vocabulary
   has no width family, so these stay raw px per the design's "allowed non-token numbers" carve-out. */
.mt-workbench__rail {
  width: 240px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--ms-border-light);
  overflow: hidden;
}
.mt-workbench__rail--collapsed { width: 36px; }
/* UI-P2-2c (design docs/development/multitable-ui-p2-2c-responsive-design-20260714.md §3): narrow
   viewport (<= RAIL_NARROW_BREAKPOINT, JS-only threshold — see script) + user-expanded rail = a floating
   overlay instead of an in-flow flex column, so it no longer steals width from .mt-workbench__main.
   Taking the rail out of flow (position:absolute) is what frees that width — no change to __main itself.
   `--ms-shadow-pop` + an opaque `--ms-bg-card` background are both existing UF tokens (no new hex).
   width uses the same min(px, calc(100vw - Npx)) idiom as this file's other overlay surfaces (e.g.
   .mt-workbench__shortcuts) so it never overflows a very narrow viewport. */
.mt-workbench__rail--drawer {
  position: absolute;
  inset: 0 auto 0 0;
  z-index: 5;
  width: min(240px, calc(100vw - 32px));
  background: var(--ms-bg-card);
  box-shadow: var(--ms-shadow-pop);
  border-radius: 0 var(--ms-radius-lg) var(--ms-radius-lg) 0;
}
.mt-workbench__rail-head { display: flex; align-items: center; justify-content: space-between; }
.mt-workbench__rail-toggle {
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  margin: 6px;
  border: none;
  border-radius: var(--ms-radius-sm);
  background: transparent;
  color: var(--ms-text-2);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}
.mt-workbench__rail-toggle:hover { background: var(--ms-bg-card); }
.mt-workbench__rail-toggle:focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: -2px; }
.mt-template-library {
  margin: 8px 16px 0;
  padding: 14px;
  border: 1px solid #dbeafe;
  border-radius: 14px;
  background: linear-gradient(135deg, #f8fbff 0%, #eef6ff 100%);
  box-shadow: 0 10px 24px rgba(37, 99, 235, .08);
}
.mt-template-library__header { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; margin-bottom: 12px; }
.mt-template-library__header div { display: flex; flex-direction: column; gap: 3px; }
.mt-template-library__header strong { font-size: 14px; color: #0f172a; }
.mt-template-library__header span { font-size: 12px; color: #64748b; }
.mt-template-library__close { border: none; background: transparent; color: #64748b; font-size: 20px; line-height: 1; cursor: pointer; }
.mt-template-library__state { padding: 12px; border-radius: 10px; background: #fff; color: #475569; font-size: 12px; }
.mt-template-library__state--error { color: #b91c1c; background: #fef2f2; }
.mt-template-library__grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
.mt-template-library__footer { margin-top: 12px; display: flex; justify-content: flex-end; }
/* F5: the href can be absent when the router cannot resolve it, so pin the link affordance. */
.mt-template-library__more { font-size: 12px; color: #2563eb; text-decoration: none; cursor: pointer; }
.mt-template-library__more:hover { text-decoration: underline; }
.mt-save-tpl__overlay { position: fixed; inset: 0; z-index: 100; background: rgba(0,0,0,.3); display: flex; align-items: center; justify-content: center; }
.mt-save-tpl { background: #fff; border-radius: 12px; padding: 18px 20px; width: min(520px, 92vw); max-height: 82vh; overflow: auto; box-shadow: 0 12px 32px rgba(15,23,42,.18); display: flex; flex-direction: column; gap: 10px; }
.mt-save-tpl__header { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
.mt-save-tpl__header strong { font-size: 15px; color: #0f172a; }
.mt-save-tpl__close { border: none; background: transparent; color: #64748b; font-size: 20px; line-height: 1; cursor: pointer; }
/* A10 phase 1(客户反馈 2026-09-24 #8):来源行——比 __hint 稍重一点,先看清「存的是哪张表」。 */
.mt-save-tpl__source { margin: 0; font-size: 12px; color: #334155; font-weight: 600; }
.mt-save-tpl__hint { margin: 0; font-size: 12px; color: #64748b; }
.mt-save-tpl__label { font-size: 12px; color: #334155; font-weight: 600; }
.mt-save-tpl__row { display: flex; flex-direction: column; gap: 4px; }
.mt-save-tpl__input { border: 1px solid #cbd5e1; border-radius: 8px; padding: 6px 10px; font-size: 13px; }
.mt-save-tpl__fields { display: flex; flex-direction: column; gap: 6px; }
.mt-save-tpl__fields-head { display: flex; align-items: center; gap: 10px; }
.mt-save-tpl__count { font-size: 12px; color: #64748b; margin-right: auto; }
.mt-save-tpl__link { border: none; background: transparent; color: #2563eb; font-size: 12px; cursor: pointer; text-decoration: none; padding: 0; }
.mt-save-tpl__link:hover { text-decoration: underline; }
.mt-save-tpl__list { list-style: none; margin: 0; padding: 6px 8px; max-height: 240px; overflow: auto; border: 1px solid #e2e8f0; border-radius: 8px; display: flex; flex-direction: column; gap: 2px; }
.mt-save-tpl__item label { display: flex; align-items: center; gap: 8px; font-size: 13px; color: #0f172a; cursor: pointer; }
.mt-save-tpl__item-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mt-save-tpl__item-type { font-size: 11px; color: #94a3b8; font-style: normal; }
/* A10 phase 1:视图清单没有勾选框,item 本身就要 flex(字段清单的 flex 挂在内层 label 上)。 */
.mt-save-tpl__views .mt-save-tpl__item { display: flex; align-items: center; gap: 8px; font-size: 13px; color: #0f172a; }
.mt-save-tpl__share { display: flex; align-items: center; gap: 8px; font-size: 13px; color: #0f172a; }
.mt-save-tpl__error { margin: 0; font-size: 12px; color: #b91c1c; }
.mt-save-tpl__footer { display: flex; justify-content: flex-end; align-items: center; gap: 10px; margin-top: 4px; }
.mt-save-tpl__result { display: flex; flex-direction: column; gap: 8px; }
.mt-save-tpl__result-name { font-size: 13px; color: #0f172a; }
.mt-save-tpl__warnings { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #92400e; }
.mt-workbench__shortcuts-overlay { position: fixed; inset: 0; z-index: 100; background: rgba(0,0,0,.3); display: flex; align-items: center; justify-content: center; }
.mt-workbench__shortcuts { background: #fff; border-radius: 8px; padding: 20px 24px; min-width: 320px; box-shadow: 0 8px 24px rgba(0,0,0,.15); }
.mt-workbench__shortcuts-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; font-size: 15px; }
.mt-workbench__shortcuts-close { border: none; background: none; font-size: 20px; cursor: pointer; color: #999; }
.mt-workbench__shortcuts-grid { display: flex; flex-direction: column; gap: 8px; }
.mt-workbench__shortcut { display: flex; align-items: center; gap: 12px; font-size: 13px; }
.mt-workbench__shortcut kbd { background: #f0f0f0; border: 1px solid #ddd; border-radius: 3px; padding: 2px 8px; font-family: monospace; font-size: 12px; min-width: 80px; text-align: center; }
.mt-workbench__sheet-actions { display: contents; }
@media screen and (orientation: landscape) and (max-width: 1024px) and (max-height: 480px) {
  .mt-workbench__actions { padding-top: 2px; }
  /* Keep the bell and its popup outside the scrollable action group. */
  .mt-workbench__sheet-actions {
    display: flex;
    flex: 1 1 10rem;
    min-width: min(100%, 10rem);
    gap: 6px;
    overflow-x: auto;
    overscroll-behavior-x: contain;
  }
  .mt-workbench__sheet-actions > * { flex-shrink: 0; white-space: nowrap; }
  /* WebKit's overlay scrollbar can intercept taps on the buttons just after scrolling. */
  @media (pointer: coarse) {
    .mt-workbench__sheet-actions { scrollbar-width: none; }
  }
}
@media print {
  .mt-workbench__base-bar, .mt-workbench__actions, .mt-workbench__shortcuts-overlay, .mt-save-tpl__overlay, .mt-template-library, .mt-workbench__rail { display: none !important; }
  .mt-workbench__content { overflow: visible !important; }
  .mt-workbench__main { overflow: visible !important; }
}
</style>
