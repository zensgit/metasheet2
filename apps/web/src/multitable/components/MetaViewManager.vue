<template>
  <div v-if="visible" class="meta-view-mgr__overlay" @click.self="requestClose">
    <div class="meta-view-mgr">
      <div class="meta-view-mgr__header">
        <h4 class="meta-view-mgr__title">{{ ml('view.title') }}</h4>
        <MtIconButton class="meta-view-mgr__close" @click="requestClose">&times;</MtIconButton>
      </div>

      <div class="meta-view-mgr__body">
        <div
          v-for="view in views"
          :key="view.id"
          class="meta-view-mgr__row"
          :class="{ 'meta-view-mgr__row--active': view.id === activeViewId }"
        >
          <span class="meta-view-mgr__icon">{{ VIEW_ICONS[view.type] ?? '?' }}</span>

          <template v-if="editingId === view.id">
            <input
              class="meta-view-mgr__rename"
              :value="editingName"
              @input="editingName = ($event.target as HTMLInputElement).value"
              @keydown.enter="confirmRename(view.id)"
              @keydown.escape="cancelRename"
            />
            <button class="meta-view-mgr__action meta-view-mgr__action--ok" @click="confirmRename(view.id)">&#x2713;</button>
            <button class="meta-view-mgr__action" @click="cancelRename">&#x2717;</button>
          </template>
          <template v-else>
            <span class="meta-view-mgr__name" :title="view.name">{{ view.name }}</span>
            <span class="meta-view-mgr__type">{{ viewTypeLabel(view.type, isZh) }}</span>
            <!-- Owner decision 2026-12-24: a view this member may not configure keeps its row, with every action disabled. -->
            <span v-if="isViewLocked(view.id)" class="meta-view-mgr__type" data-view-locked="true" :title="viewLockedHint">{{ isZh ? '只读' : 'Read only' }}</span>
            <button class="meta-view-mgr__action" :title="ml('action.configure')" :disabled="isViewLocked(view.id)" @click="openConfig(view)">&#x2699;</button>
            <button class="meta-view-mgr__action" :title="ml('action.conditionalFormatting')" :disabled="isViewLocked(view.id)" @click="openConditionalFormatting(view)">&#x1F3A8;</button>
            <button class="meta-view-mgr__action" :title="ml('formatting.scaleAction')" :disabled="isViewLocked(view.id)" @click="openScaleFormatting(view)">&#x1F4CA;</button>
            <button class="meta-view-mgr__action" :title="ml('action.rename')" :disabled="isViewLocked(view.id)" @click="startRename(view)">&#x270E;</button>
            <button
              class="meta-view-mgr__action meta-view-mgr__action--danger"
              :title="ml('action.delete')"
              :disabled="views.length <= 1 || isViewLocked(view.id)"
              @click="onDeleteView(view)"
            >&#x1F5D1;</button>
          </template>
        </div>

        <div v-if="!views.length" class="meta-view-mgr__empty">{{ ml('view.empty') }}</div>
        <div v-if="views.some((view) => isViewLocked(view.id))" class="meta-view-mgr__warning" data-testid="view-mgr-locked-note">{{ viewLockedHint }}</div>
      </div>

      <div v-if="configTarget" class="meta-view-mgr__config">
        <div class="meta-view-mgr__config-header">
          <strong>{{ configureView(configTarget.name, isZh) }}</strong>
          <span>{{ viewTypeLabel(configTarget.type, isZh) }}</span>
        </div>
        <div v-if="viewConfigOutdated" class="meta-view-mgr__warning">
          <span>{{ viewConfigWarningText }}</span>
          <button class="meta-view-mgr__btn-inline" @click="reloadLatestConfig">{{ ml('action.reloadLatest') }}</button>
        </div>
        <div v-else-if="viewConfigBlockingReason" class="meta-view-mgr__warning">
          <span>{{ viewConfigBlockingReason }}</span>
        </div>
        <div v-else-if="viewConfigLiveRefreshText" class="meta-view-mgr__refresh">
          <span>{{ viewConfigLiveRefreshText }}</span>
          <button class="meta-view-mgr__btn-inline" @click="dismissLiveRefreshNotice">{{ ml('action.dismiss') }}</button>
        </div>

        <template v-if="configTarget.type === 'gallery'">
          <label class="meta-view-mgr__field">
            <span>{{ ml('view.titleField') }}</span>
            <select v-model="galleryDraft.titleFieldId" class="meta-view-mgr__select">
              <option value="">{{ autoLabel(isZh) }}</option>
              <option v-for="field in stringFields" :key="field.id" :value="field.id">{{ field.name }}</option>
            </select>
          </label>
          <label class="meta-view-mgr__field">
            <span>{{ ml('view.coverField') }}</span>
            <select v-model="galleryDraft.coverFieldId" class="meta-view-mgr__select">
              <option value="">{{ groupNoneLabel(isZh) }}</option>
              <option v-for="field in attachmentFields" :key="field.id" :value="field.id">{{ field.name }}</option>
            </select>
          </label>
          <div class="meta-view-mgr__field">
            <span>{{ ml('view.cardFields') }}</span>
            <div class="meta-view-mgr__checks">
              <label v-for="field in configTargetFields" :key="field.id" class="meta-view-mgr__check">
                <input
                  type="checkbox"
                  :checked="galleryDraft.fieldIds.includes(field.id)"
                  @change="toggleFieldSelection(galleryDraft.fieldIds, field.id)"
                />
                <span>{{ field.name }}</span>
              </label>
            </div>
          </div>
          <div class="meta-view-mgr__grid">
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.columns') }}</span>
              <input v-model.number="galleryDraft.columns" class="meta-view-mgr__input" type="number" min="1" max="4" />
            </label>
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.cardSize') }}</span>
              <select v-model="galleryDraft.cardSize" class="meta-view-mgr__select">
                <option value="small">{{ sizeLabel('small', isZh) }}</option>
                <option value="medium">{{ sizeLabel('medium', isZh) }}</option>
                <option value="large">{{ sizeLabel('large', isZh) }}</option>
              </select>
            </label>
          </div>
        </template>

        <template v-else-if="configTarget.type === 'calendar'">
          <div class="meta-view-mgr__grid">
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.dateField') }}</span>
              <select v-model="calendarDraft.dateFieldId" class="meta-view-mgr__select">
                <option value="">{{ autoLabel(isZh) }}</option>
                <option v-for="field in dateLikeFields" :key="field.id" :value="field.id">{{ field.name }}</option>
              </select>
            </label>
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.endDateField') }}</span>
              <select v-model="calendarDraft.endDateFieldId" class="meta-view-mgr__select">
                <option value="">{{ groupNoneLabel(isZh) }}</option>
                <option v-for="field in dateLikeFields" :key="field.id" :value="field.id">{{ field.name }}</option>
              </select>
            </label>
          </div>
          <div class="meta-view-mgr__grid">
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.titleField') }}</span>
              <select v-model="calendarDraft.titleFieldId" class="meta-view-mgr__select">
                <option value="">{{ autoLabel(isZh) }}</option>
                <option v-for="field in configTargetFields" :key="field.id" :value="field.id">{{ field.name }}</option>
              </select>
            </label>
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.weekStartsOn') }}</span>
              <select v-model.number="calendarDraft.weekStartsOn" class="meta-view-mgr__select">
                <option :value="0">{{ weekdayLabel(0, isZh) }}</option>
                <option :value="1">{{ weekdayLabel(1, isZh) }}</option>
              </select>
            </label>
          </div>
        </template>

        <template v-else-if="configTarget.type === 'timeline'">
          <div class="meta-view-mgr__grid">
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.startField') }}</span>
              <select v-model="timelineDraft.startFieldId" class="meta-view-mgr__select">
                <option value="">{{ autoLabel(isZh) }}</option>
                <option v-for="field in dateFields" :key="field.id" :value="field.id">{{ field.name }}</option>
              </select>
            </label>
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.endField') }}</span>
              <select v-model="timelineDraft.endFieldId" class="meta-view-mgr__select">
                <option value="">{{ autoLabel(isZh) }}</option>
                <option v-for="field in dateFields" :key="field.id" :value="field.id">{{ field.name }}</option>
              </select>
            </label>
          </div>
          <div class="meta-view-mgr__grid">
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.labelField') }}</span>
              <select v-model="timelineDraft.labelFieldId" class="meta-view-mgr__select">
                <option value="">{{ autoLabel(isZh) }}</option>
                <option v-for="field in configTargetFields" :key="field.id" :value="field.id">{{ field.name }}</option>
              </select>
            </label>
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.zoom') }}</span>
              <select v-model="timelineDraft.zoom" class="meta-view-mgr__select">
                <option value="day">{{ zoomLabel('day', isZh) }}</option>
                <option value="week">{{ zoomLabel('week', isZh) }}</option>
                <option value="month">{{ zoomLabel('month', isZh) }}</option>
              </select>
            </label>
          </div>
        </template>

        <template v-else-if="configTarget.type === 'gantt'">
          <div class="meta-view-mgr__grid">
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.startField') }}</span>
              <select v-model="ganttDraft.startFieldId" class="meta-view-mgr__select">
                <option value="">{{ autoLabel(isZh) }}</option>
                <option v-for="field in dateFields" :key="field.id" :value="field.id">{{ field.name }}</option>
              </select>
            </label>
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.endField') }}</span>
              <select v-model="ganttDraft.endFieldId" class="meta-view-mgr__select">
                <option value="">{{ autoLabel(isZh) }}</option>
                <option v-for="field in dateFields" :key="field.id" :value="field.id">{{ field.name }}</option>
              </select>
            </label>
          </div>
          <div class="meta-view-mgr__grid">
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.titleField') }}</span>
              <select v-model="ganttDraft.titleFieldId" class="meta-view-mgr__select">
                <option value="">{{ autoLabel(isZh) }}</option>
                <option v-for="field in configTargetFields" :key="field.id" :value="field.id">{{ field.name }}</option>
              </select>
            </label>
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.progressField') }}</span>
              <select v-model="ganttDraft.progressFieldId" class="meta-view-mgr__select">
                <option value="">{{ groupNoneLabel(isZh) }}</option>
                <option v-for="field in numericFields" :key="field.id" :value="field.id">{{ field.name }}</option>
              </select>
            </label>
          </div>
          <div class="meta-view-mgr__grid">
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.ganttGroupField') }}</span>
              <select v-model="ganttDraft.groupFieldId" class="meta-view-mgr__select">
                <option value="">{{ groupNoneLabel(isZh) }}</option>
                <option v-for="field in groupableFields" :key="field.id" :value="field.id">{{ field.name }}</option>
              </select>
            </label>
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.dependencyField') }}</span>
              <select v-model="ganttDraft.dependencyFieldId" class="meta-view-mgr__select">
                <option value="">{{ groupNoneLabel(isZh) }}</option>
                <option v-for="field in dependencyFields" :key="field.id" :value="field.id">{{ field.name }}</option>
              </select>
            </label>
          </div>
          <div class="meta-view-mgr__grid">
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.zoom') }}</span>
              <select v-model="ganttDraft.zoom" class="meta-view-mgr__select">
                <option value="day">{{ zoomLabel('day', isZh) }}</option>
                <option value="week">{{ zoomLabel('week', isZh) }}</option>
                <option value="month">{{ zoomLabel('month', isZh) }}</option>
              </select>
            </label>
          </div>
        </template>

        <template v-else-if="configTarget.type === 'kanban'">
          <label class="meta-view-mgr__field">
            <span>{{ ml('view.groupField') }}</span>
            <select v-model="kanbanDraft.groupFieldId" class="meta-view-mgr__select">
              <option value="">{{ groupNoneLabel(isZh) }}</option>
              <option v-for="field in selectFields" :key="field.id" :value="field.id">{{ field.name }}</option>
            </select>
          </label>
          <div class="meta-view-mgr__field">
            <span>{{ ml('view.cardFields') }}</span>
            <div class="meta-view-mgr__checks">
              <label v-for="field in configTargetFields" :key="field.id" class="meta-view-mgr__check">
                <input
                  type="checkbox"
                  :checked="kanbanDraft.cardFieldIds.includes(field.id)"
                  @change="toggleFieldSelection(kanbanDraft.cardFieldIds, field.id)"
                />
                <span>{{ field.name }}</span>
              </label>
            </div>
          </div>
        </template>

        <template v-else-if="configTarget.type === 'hierarchy'">
          <div class="meta-view-mgr__grid">
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.parentField') }}</span>
              <select v-model="hierarchyDraft.parentFieldId" class="meta-view-mgr__select">
                <option value="">{{ autoLinkFieldLabel(isZh) }}</option>
                <option v-for="field in linkFields" :key="field.id" :value="field.id">{{ field.name }}</option>
              </select>
            </label>
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.titleField') }}</span>
              <select v-model="hierarchyDraft.titleFieldId" class="meta-view-mgr__select">
                <option value="">{{ autoLabel(isZh) }}</option>
                <option v-for="field in configTargetFields" :key="field.id" :value="field.id">{{ field.name }}</option>
              </select>
            </label>
          </div>
          <div class="meta-view-mgr__grid">
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.defaultExpandDepth') }}</span>
              <input v-model.number="hierarchyDraft.defaultExpandDepth" class="meta-view-mgr__input" type="number" min="0" max="8" />
            </label>
            <label class="meta-view-mgr__field">
              <span>{{ ml('view.orphanRecords') }}</span>
              <select v-model="hierarchyDraft.orphanMode" class="meta-view-mgr__select">
                <option value="root">{{ orphanModeLabel('root', isZh) }}</option>
                <option value="hidden">{{ orphanModeLabel('hidden', isZh) }}</option>
              </select>
            </label>
          </div>
        </template>

        <div v-else class="meta-view-mgr__config-note">
          {{ ml('view.noAdditionalConfig') }}
        </div>

        <div class="meta-view-mgr__common">
          <div class="meta-view-mgr__common-header">
            <strong>{{ ml('view.filterSortGroup') }}</strong>
            <span>{{ ml('view.sharedByViews') }}</span>
          </div>

          <div class="meta-view-mgr__field">
            <div class="meta-view-mgr__subheader">
              <span>{{ ml('view.filters') }}</span>
              <select
                v-if="(filterDraft.conditions.length + filterDraft.groups.length) > 1"
                v-model="filterDraft.conjunction"
                class="meta-view-mgr__select meta-view-mgr__select--compact"
              >
                <option value="and">{{ ml('view.allConditions') }}</option>
                <option value="or">{{ ml('view.anyCondition') }}</option>
              </select>
            </div>
            <div v-if="filterDraft.conditions.length" class="meta-view-mgr__rules">
              <div
                v-for="(rule, idx) in filterDraft.conditions"
                :key="filterRuleKey(rule)"
                class="meta-view-mgr__rule-row meta-view-mgr__rule-row--filter"
                :class="{ 'meta-view-mgr__rule-row--shared': useSharedFilterRow(rule) }"
              >
                <MetaFilterConditionRow
                  v-if="useSharedFilterRow(rule)"
                  :rule="setFilterDrafts[idx]?.rule ?? rule"
                  :fields="configTargetFields"
                  @update="updateSharedFilterRule(idx, $event)"
                  @invalid="onFilterRuleInvalid(rule, $event)"
                  @remove="removeFilterRule(idx)"
                />
                <template v-else>
                  <select
                    :value="rule.fieldId"
                    class="meta-view-mgr__select"
                    @change="updateFilterField(idx, ($event.target as HTMLSelectElement).value)"
                  >
                    <option v-for="field in configTargetFields" :key="field.id" :value="field.id">{{ field.name }}</option>
                  </select>
                  <select
                    :value="rule.operator"
                    class="meta-view-mgr__select"
                    @change="updateFilterOperator(idx, ($event.target as HTMLSelectElement).value)"
                  >
                    <option v-for="operator in operatorsForField(rule.fieldId)" :key="operator.value" :value="operator.value">{{ filterOperatorLabel(operator.value, operator.label, isZh) }}</option>
                  </select>
                  <span
                    v-if="isPermissionHiddenFilterValue(rule)"
                    class="meta-view-mgr__rule-empty meta-view-mgr__rule-hidden"
                    :title="ml('view.valueHiddenByPermission')"
                    data-test="filter-value-hidden"
                  >&#x1F512; {{ ml('view.valueHiddenByPermission') }}</span>
                  <input
                    v-else-if="!isUnaryFilterOperator(rule.operator)"
                    class="meta-view-mgr__input"
                    :type="inputTypeForField(rule.fieldId)"
                    :value="rule.value ?? ''"
                    @change="updateFilterValue(idx, ($event.target as HTMLInputElement).value)"
                  />
                  <span v-else class="meta-view-mgr__rule-empty">{{ ml('view.noValue') }}</span>
                  <button class="meta-view-mgr__action meta-view-mgr__action--danger" @click="removeFilterRule(idx)">&times;</button>
                </template>
                <p v-if="setFilterDrafts[idx]?.unmatched" class="meta-view-mgr__warning" role="alert">
                  {{ isZh
                    ? '部分已保存的筛选值无法匹配当前选项。未重新选择时，保存将保留原值。'
                    : 'Some saved filter options are unavailable. Saving keeps the original value unless you change the selection.' }}
                </p>
              </div>
            </div>
            <MtButton variant="plain" v-if="configTargetFields.length" data-filter-add="true" @click="addFilterRule">{{ ml('view.addFilter') }}</MtButton>
            <p v-if="filterDraft.groups.length" class="meta-view-mgr__nested-note" data-nested-groups-note="true">
              &#x1F512; {{ filterDraft.groups.length }} {{ ml('view.nestedGroupsReadOnly') }}
            </p>
          </div>

          <div class="meta-view-mgr__field">
            <div class="meta-view-mgr__subheader">
              <span>{{ ml('view.sorts') }}</span>
            </div>
            <div v-if="sortDraft.rules.length" class="meta-view-mgr__rules">
              <div
                v-for="(rule, idx) in sortDraft.rules"
                :key="idx"
                class="meta-view-mgr__rule-row"
              >
                <select
                  :value="rule.fieldId"
                  class="meta-view-mgr__select"
                  @change="updateSortField(idx, ($event.target as HTMLSelectElement).value)"
                >
                  <option v-for="field in configTargetFields" :key="field.id" :value="field.id" :disabled="field.id !== rule.fieldId && isSorted(field.id)">{{ field.name }}</option>
                </select>
                <select
                  :value="rule.direction"
                  class="meta-view-mgr__select"
                  @change="updateSortDirection(idx, ($event.target as HTMLSelectElement).value as 'asc' | 'desc')"
                >
                  <option value="asc">{{ ml('view.sortAsc') }}</option>
                  <option value="desc">{{ ml('view.sortDesc') }}</option>
                </select>
                <button class="meta-view-mgr__action meta-view-mgr__action--danger" @click="removeSortRule(idx)">&times;</button>
              </div>
            </div>
            <MtButton variant="plain" v-if="configTargetFields.length" :disabled="!nextSortField" data-sort-add="true" @click="addSortRule">{{ ml('view.addSort') }}</MtButton>
          </div>

          <label v-if="configTarget.type !== 'kanban' && configTarget.type !== 'gantt' && configTarget.type !== 'hierarchy'" class="meta-view-mgr__field">
            <span>{{ ml('view.groupField') }}</span>
            <select v-model="groupDraft.fieldId" class="meta-view-mgr__select">
              <option value="">{{ groupNoneLabel(isZh) }}</option>
              <option v-for="field in groupableFields" :key="field.id" :value="field.id">{{ field.name }}</option>
            </select>
          </label>
        </div>

        <div class="meta-view-mgr__config-actions">
          <MtButton class="meta-view-mgr__btn-cancel" @click="closeConfig">{{ ml('action.cancel') }}</MtButton>
          <MtButton variant="primary" class="meta-view-mgr__btn-add" :disabled="Boolean(viewConfigBlockingReason)" @click="saveConfig">{{ ml('view.saveSettings') }}</MtButton>
        </div>
      </div>

      <div class="meta-view-mgr__add-section">
        <div class="meta-view-mgr__add-row">
          <input
            v-model="newViewName"
            class="meta-view-mgr__input"
            :placeholder="ml('view.namePlaceholder')"
            @keydown.enter="onAddView"
          />
          <select v-model="newViewType" class="meta-view-mgr__select">
            <option v-for="t in VIEW_TYPES" :key="t" :value="t">{{ viewTypeLabel(t, isZh) }}</option>
          </select>
          <MtButton variant="primary" class="meta-view-mgr__btn-add" :disabled="!newViewName.trim()" @click="onAddView">{{ ml('view.addButton') }}</MtButton>
        </div>
        <p class="meta-view-mgr__add-hint" data-new-view-blank-hint="true">{{ ml('view.newViewBlankHint') }}</p>
      </div>

      <div v-if="deleteTarget" class="meta-view-mgr__confirm">
        <p>{{ deleteViewConfirm(deleteTarget.name, isZh) }}</p>
        <div class="meta-view-mgr__confirm-actions">
          <MtButton class="meta-view-mgr__btn-cancel" @click="deleteTargetId = null">{{ ml('action.cancel') }}</MtButton>
          <MtButton variant="danger" class="meta-view-mgr__btn-delete" @click="confirmDelete">{{ ml('action.delete') }}</MtButton>
        </div>
      </div>
    </div>
    <ConditionalFormattingDialog
      :visible="conditionalFormattingTargetId !== null"
      :fields="fields"
      :view-config="conditionalFormattingTargetView?.config"
      @update:dirty="conditionalFormattingDirty = $event"
      @close="closeConditionalFormatting"
      @save="onSaveConditionalFormatting"
    />
    <ScaleFormattingDialog
      :visible="scaleFormattingTargetId !== null"
      :fields="fields"
      :view-config="scaleFormattingTargetView?.config"
      @update:dirty="scaleFormattingDirty = $event"
      @close="closeScaleFormatting"
      @save="onSaveScaleFormatting"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, shallowRef, toRaw, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import type {
  ConditionalFormattingRule,
  ConditionalFormattingScaleRule,
  MetaCalendarViewConfig,
  MetaField,
  MetaFieldPermission,
  MetaGanttViewConfig,
  MetaGalleryViewConfig,
  MetaHierarchyViewConfig,
  MetaKanbanViewConfig,
  MetaTimelineViewConfig,
  MetaView,
  MetaViewPermission,
} from '../types'
import {
  FILTER_OPERATORS_BY_TYPE,
  effectiveFilterTypeKey,
  isFilterGroup,
  parseFilterTree,
  buildFilterInfoFromNodes,
  type FilterConjunction,
  type FilterRule,
  type FilterGroup,
  type SortRule,
} from '../composables/useMultitableGrid'
import {
  isSelfTableLinkField,
  isSingleValueLinkField,
  resolveCalendarViewConfig,
  resolveGanttViewConfig,
  resolveGalleryViewConfig,
  resolveHierarchyViewConfig,
  resolveKanbanViewConfig,
  resolveTimelineViewConfig,
} from '../utils/view-config'
import {
  autoLabel,
  autoLinkFieldLabel,
  configureView,
  deleteViewConfirm,
  filterOperatorLabel,
  groupNoneLabel,
  managerLabel,
  orphanModeLabel,
  sizeLabel,
  viewTypeLabel,
  weekdayLabel,
  zoomLabel,
} from '../utils/meta-manager-labels'
import { metaCoreLabel } from '../utils/meta-core-labels'
import { filterSelectOptions, isSetFilterOperator } from '../utils/filter-condition-seed'
import ConditionalFormattingDialog from './ConditionalFormattingDialog.vue'
import MetaFilterConditionRow from './MetaFilterConditionRow.vue'
import ScaleFormattingDialog from './ScaleFormattingDialog.vue'
import { MtButton, MtIconButton } from '../ui'

const VIEW_TYPES = ['grid', 'form', 'kanban', 'gallery', 'calendar', 'timeline', 'gantt', 'hierarchy'] as const
const VIEW_ICONS: Record<string, string> = {
  grid: '\u2637',
  form: '\u2263',
  kanban: '\u2630',
  gallery: '\u25A6',
  calendar: '\u2339',
  timeline: '\u2500',
  gantt: '\u25AC',
  hierarchy: '\u251C',
}

const props = defineProps<{
  visible: boolean
  views: MetaView[]
  fields: MetaField[]
  sheetId: string
  activeViewId: string
  // #UX-redacted-filter: the viewer's field-read permissions, so a filter value on a field they can't read
  // renders as "value hidden by permissions" (non-editable) instead of a misleading empty input.
  fieldPermissions?: Record<string, MetaFieldPermission>
  // Per-view annotation from the server. `canConfigure === false` ⇒ that view's row is read-only here (the manager
  // lists every view of the sheet, not only the one it was opened from). Absent ⇒ unchanged.
  viewPermissions?: Record<string, MetaViewPermission>
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'create-view', input: { sheetId: string; name: string; type: string }): void
  (e: 'update-view', viewId: string, input: {
    name?: string
    config?: Record<string, unknown>
    filterInfo?: Record<string, unknown>
    sortInfo?: Record<string, unknown>
    groupInfo?: Record<string, unknown>
  }): void
  (e: 'delete-view', viewId: string): void
  (e: 'update:dirty', dirty: boolean): void
}>()

const { isZh } = useLocale()
const ml = (key: Parameters<typeof managerLabel>[0]) => managerLabel(key, isZh.value)
const isViewLocked = (viewId: string) => props.viewPermissions?.[viewId]?.canConfigure === false
const viewLockedHint = computed(() => metaCoreLabel('view.settingsLocked', isZh.value))

const newViewName = ref('')
const newViewType = ref<string>('grid')
const editingId = ref<string | null>(null)
const editingName = ref('')
const deleteTargetId = ref<string | null>(null)
const configTargetId = ref<string | null>(null)

const galleryDraft = reactive<Required<MetaGalleryViewConfig>>({
  titleFieldId: null,
  coverFieldId: null,
  fieldIds: [],
  columns: 3,
  cardSize: 'medium',
})
const calendarDraft = reactive<Required<MetaCalendarViewConfig>>({
  dateFieldId: null,
  endDateFieldId: null,
  titleFieldId: null,
  defaultView: 'month',
  weekStartsOn: 0,
})
const kanbanDraft = reactive<Required<MetaKanbanViewConfig>>({
  groupFieldId: null,
  swimlaneFieldId: null,
  cardFieldIds: [],
})
const timelineDraft = reactive<Required<MetaTimelineViewConfig>>({
  startFieldId: null,
  endFieldId: null,
  labelFieldId: null,
  zoom: 'week',
})
const ganttDraft = reactive<Required<MetaGanttViewConfig>>({
  startFieldId: null,
  endFieldId: null,
  titleFieldId: null,
  progressFieldId: null,
  groupFieldId: null,
  dependencyFieldId: null,
  zoom: 'week',
})
const hierarchyDraft = reactive<Required<MetaHierarchyViewConfig>>({
  parentFieldId: null,
  titleFieldId: null,
  defaultExpandDepth: 2,
  orphanMode: 'root',
})
// `conditions` are the root LEAF conditions (editable in this bespoke, permission-aware row UI). `groups`
// are the root nested condition groups — preserved verbatim across hydrate→save so editing a view here never
// silently flattens groups authored in the grid toolbar. They are shown read-only here (the toolbar is the
// nested-group authoring surface; rendering group leaves with the toolbar row would bypass this manager's
// permission-hidden value masking).
const filterDraft = reactive<{ conjunction: FilterConjunction; conditions: FilterRule[]; groups: FilterGroup[] }>({
  conjunction: 'and',
  conditions: [],
  groups: [],
})
const sortDraft = reactive<{ rules: SortRule[] }>({
  rules: [],
})
const groupDraft = reactive<{ fieldId: string }>({
  fieldId: '',
})
const filterRuleKeys = new WeakMap<FilterRule, number>()
let nextFilterRuleKey = 0
const invalidFilterRules = shallowRef(new Map<FilterRule, boolean>())
const filterHasInvalidValue = computed(() => filterDraft.conditions.some((rule) =>
  invalidFilterRules.value.get(toRaw(rule)) === true || hasIncompleteDateBetween(rule),
))
const viewConfigBaseline = ref('')
const viewConfigOutdated = ref(false)
const viewConfigLiveRefreshText = ref('')
const viewConfigSourceSignature = ref('')
const conditionalFormattingTargetId = ref<string | null>(null)
const conditionalFormattingDirty = ref(false)
const scaleFormattingTargetId = ref<string | null>(null)
const scaleFormattingDirty = ref(false)

const configTarget = computed(() => props.views.find((view) => view.id === configTargetId.value) ?? null)
const conditionalFormattingTargetView = computed(() =>
  props.views.find((view) => view.id === conditionalFormattingTargetId.value) ?? null,
)
const scaleFormattingTargetView = computed(() =>
  props.views.find((view) => view.id === scaleFormattingTargetId.value) ?? null,
)
const deleteTarget = computed(() => props.views.find((view) => view.id === deleteTargetId.value) ?? null)
const configTargetFields = computed(() => props.fields)
const attachmentFields = computed(() => props.fields.filter((field) => field.type === 'attachment'))
const dateFields = computed(() => props.fields.filter((field) => field.type === 'date' || field.type === 'dateTime'))
const dateLikeFields = computed(() => props.fields.filter((field) => field.type === 'date' || field.type === 'dateTime' || field.type === 'string' || field.type === 'number'))
const numericFields = computed(() => props.fields.filter((field) => ['number', 'currency', 'percent', 'rating', 'duration'].includes(field.type)))
const selectFields = computed(() => props.fields.filter((field) => field.type === 'select'))
// S4 — hierarchy parent candidates only: reparent writes `[parentRecordId]` over this field,
// so multi-value links are excluded here (and from validLinkFieldIds below, which makes a
// legacy multi-value parent surface `view.error.parentInvalid` instead of silently nulling).
const linkFields = computed(() => props.fields.filter((field) => isSingleValueLinkField(field)))
const dependencyFields = computed(() => props.fields.filter((field) => isSelfTableLinkField(field, props.sheetId)))
const stringFields = computed(() => props.fields.filter((field) => ['string', 'formula', 'lookup'].includes(field.type)))
const groupableFields = computed(() => props.fields.filter((field) => ['select', 'string', 'boolean', 'number', 'date', 'dateTime'].includes(field.type)))
const validFieldIds = computed(() => new Set(props.fields.map((field) => field.id)))
const validStringFieldIds = computed(() => new Set(stringFields.value.map((field) => field.id)))
const validAttachmentFieldIds = computed(() => new Set(attachmentFields.value.map((field) => field.id)))
const validDateFieldIds = computed(() => new Set(dateFields.value.map((field) => field.id)))
const validDateLikeFieldIds = computed(() => new Set(dateLikeFields.value.map((field) => field.id)))
const validSelectFieldIds = computed(() => new Set(selectFields.value.map((field) => field.id)))
const validLinkFieldIds = computed(() => new Set(linkFields.value.map((field) => field.id)))
const validDependencyFieldIds = computed(() => new Set(dependencyFields.value.map((field) => field.id)))
const validGroupableFieldIds = computed(() => new Set(groupableFields.value.map((field) => field.id)))

const viewConfigBlockingReason = computed(() => {
  const target = configTarget.value
  if (!target) return ''
  // S4 — checked even when the draft is not outdated: a LEGACY hierarchy config may point at a
  // multi-value link (hydrated as-is by resolveHierarchyViewConfig, which stays type-only), and
  // without this block the saveConfig sanitization would silently null the parent field.
  if (target.type === 'hierarchy' && hierarchyDraft.parentFieldId && !validLinkFieldIds.value.has(hierarchyDraft.parentFieldId)) {
    return ml('view.error.parentInvalid')
  }
  if (filterHasInvalidValue.value) {
    return isZh.value
      ? '请先修正无效日期或时间，再保存视图设置。'
      : 'Correct the invalid date or time before saving view settings.'
  }
  if (!viewConfigOutdated.value) return ''

  if (target.type === 'gallery') {
    if (galleryDraft.titleFieldId && !validStringFieldIds.value.has(galleryDraft.titleFieldId)) {
      return ml('view.error.galleryTitleInvalid')
    }
    if (galleryDraft.coverFieldId && !validAttachmentFieldIds.value.has(galleryDraft.coverFieldId)) {
      return ml('view.error.galleryCoverInvalid')
    }
    if (galleryDraft.fieldIds.some((fieldId) => !validFieldIds.value.has(fieldId))) {
      return ml('view.error.cardFieldsMissing')
    }
  }

  if (target.type === 'calendar') {
    if (calendarDraft.dateFieldId && !validDateLikeFieldIds.value.has(calendarDraft.dateFieldId)) {
      return ml('view.error.dateInvalid')
    }
    if (calendarDraft.endDateFieldId && !validDateLikeFieldIds.value.has(calendarDraft.endDateFieldId)) {
      return ml('view.error.endDateInvalid')
    }
    if (calendarDraft.titleFieldId && !validFieldIds.value.has(calendarDraft.titleFieldId)) {
      return ml('view.error.titleMissing')
    }
  }

  if (target.type === 'timeline') {
    if (timelineDraft.startFieldId && !validDateFieldIds.value.has(timelineDraft.startFieldId)) {
      return ml('view.error.startInvalid')
    }
    if (timelineDraft.endFieldId && !validDateFieldIds.value.has(timelineDraft.endFieldId)) {
      return ml('view.error.endInvalid')
    }
    if (timelineDraft.labelFieldId && !validFieldIds.value.has(timelineDraft.labelFieldId)) {
      return ml('view.error.labelMissing')
    }
  }

  if (target.type === 'gantt') {
    if (ganttDraft.startFieldId && !validDateFieldIds.value.has(ganttDraft.startFieldId)) {
      return ml('view.error.startInvalid')
    }
    if (ganttDraft.endFieldId && !validDateFieldIds.value.has(ganttDraft.endFieldId)) {
      return ml('view.error.endInvalid')
    }
    if (ganttDraft.titleFieldId && !validFieldIds.value.has(ganttDraft.titleFieldId)) {
      return ml('view.error.titleMissing')
    }
    if (ganttDraft.progressFieldId && !numericFields.value.some((field) => field.id === ganttDraft.progressFieldId)) {
      return ml('view.error.progressInvalid')
    }
    if (ganttDraft.groupFieldId && !validGroupableFieldIds.value.has(ganttDraft.groupFieldId)) {
      return ml('view.error.ganttGroupInvalid')
    }
    if (ganttDraft.dependencyFieldId && !validDependencyFieldIds.value.has(ganttDraft.dependencyFieldId)) {
      return ml('view.error.dependencyInvalid')
    }
  }

  if (target.type === 'kanban') {
    if (kanbanDraft.groupFieldId && !validSelectFieldIds.value.has(kanbanDraft.groupFieldId)) {
      return ml('view.error.kanbanGroupInvalid')
    }
    if (kanbanDraft.cardFieldIds.some((fieldId) => !validFieldIds.value.has(fieldId))) {
      return ml('view.error.cardFieldsMissing')
    }
  }

  if (target.type === 'hierarchy') {
    // parentFieldId is covered by the unconditional S4 check above.
    if (hierarchyDraft.titleFieldId && !validFieldIds.value.has(hierarchyDraft.titleFieldId)) {
      return ml('view.error.titleMissing')
    }
  }

  if (filterDraft.conditions.some((condition) => condition.fieldId && !validFieldIds.value.has(condition.fieldId))) {
    return ml('view.error.filterMissing')
  }
  if (sortDraft.rules.some((rule) => rule.fieldId && !validFieldIds.value.has(rule.fieldId))) {
    return ml('view.error.sortMissing')
  }
  if (target.type !== 'kanban' && target.type !== 'gantt' && target.type !== 'hierarchy' && groupDraft.fieldId && !validGroupableFieldIds.value.has(groupDraft.fieldId)) {
    return ml('view.error.groupInvalid')
  }

  return ''
})

const viewConfigWarningText = computed(() => {
  return viewConfigBlockingReason.value || ml('view.changedWarning')
})

function resetConfigDrafts() {
  Object.assign(galleryDraft, {
    titleFieldId: null,
    coverFieldId: null,
    fieldIds: [],
    columns: 3,
    cardSize: 'medium',
  } satisfies Required<MetaGalleryViewConfig>)
  Object.assign(calendarDraft, {
    dateFieldId: null,
    endDateFieldId: null,
    titleFieldId: null,
    defaultView: 'month',
    weekStartsOn: 0,
  } satisfies Required<MetaCalendarViewConfig>)
  Object.assign(kanbanDraft, {
    groupFieldId: null,
    swimlaneFieldId: null,
    cardFieldIds: [],
  } satisfies Required<MetaKanbanViewConfig>)
  Object.assign(timelineDraft, {
    startFieldId: null,
    endFieldId: null,
    labelFieldId: null,
    zoom: 'week',
  } satisfies Required<MetaTimelineViewConfig>)
  Object.assign(ganttDraft, {
    startFieldId: null,
    endFieldId: null,
    titleFieldId: null,
    progressFieldId: null,
    groupFieldId: null,
    dependencyFieldId: null,
    zoom: 'week',
  } satisfies Required<MetaGanttViewConfig>)
  Object.assign(hierarchyDraft, {
    parentFieldId: null,
    titleFieldId: null,
    defaultExpandDepth: 2,
    orphanMode: 'root',
  } satisfies Required<MetaHierarchyViewConfig>)
  filterDraft.conjunction = 'and'
  invalidFilterRules.value = new Map()
  filterDraft.conditions.splice(0)
  filterDraft.groups.splice(0)
  sortDraft.rules.splice(0)
  groupDraft.fieldId = ''
}

function resetTransientState() {
  newViewName.value = ''
  newViewType.value = 'grid'
  editingId.value = null
  editingName.value = ''
  deleteTargetId.value = null
  configTargetId.value = null
  viewConfigBaseline.value = ''
  viewConfigOutdated.value = false
  viewConfigLiveRefreshText.value = ''
  viewConfigSourceSignature.value = ''
  conditionalFormattingTargetId.value = null
  conditionalFormattingDirty.value = false
  scaleFormattingTargetId.value = null
  scaleFormattingDirty.value = false
  resetConfigDrafts()
}

function requestClose() {
  if (!confirmDiscardViewManagerChanges()) return
  resetTransientState()
  emit('close')
}

function onAddView() {
  const name = newViewName.value.trim()
  if (!name) return
  emit('create-view', { sheetId: props.sheetId, name, type: newViewType.value })
  // Customer field report 2026-10-21 (#8): the add commits immediately (the view appears in the rail),
  // so the whole new-view draft is consumed — reset the type too. Leaving a non-grid type selected kept
  // newViewDraftDirty true and closing the dialog asked to discard "unsaved" changes that did not exist.
  newViewName.value = ''
  newViewType.value = 'grid'
}

function startRename(view: MetaView) {
  if (editingId.value !== view.id && !confirmDiscardViewManagerChanges()) return
  editingId.value = view.id
  editingName.value = view.name
}

function confirmRename(viewId: string) {
  const name = editingName.value.trim()
  if (name && name !== props.views.find((view) => view.id === viewId)?.name) {
    emit('update-view', viewId, { name })
  }
  cancelRename()
}

function cancelRename() {
  editingId.value = null
  editingName.value = ''
}

function onDeleteView(view: MetaView) {
  deleteTargetId.value = view.id
}

function confirmDelete() {
  if (deleteTarget.value) {
    emit('delete-view', deleteTarget.value.id)
    deleteTargetId.value = null
  }
}

function openConfig(view: MetaView) {
  if (configTargetId.value && configTargetId.value !== view.id && !confirmDiscardViewManagerChanges()) return
  hydrateExistingViewConfig(view)
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function hasPayload(value: Record<string, unknown> | null | undefined): boolean {
  return Boolean(value && Object.keys(value).length > 0)
}

function hydrateCommonViewRules(view: MetaView) {
  // Nesting-aware: split a stored filter into root leaf conditions (editable below) and root nested groups
  // (preserved read-only). The old flat parse mapped a group node to a garbage { fieldId: '' } row that the
  // .filter then dropped — silently losing the group on the next save. parseFilterTree keeps the full tree.
  const tree = parseFilterTree(view.filterInfo)
  filterDraft.conjunction = tree?.conjunction ?? 'and'
  filterDraft.conditions.splice(0, filterDraft.conditions.length,
    ...(tree ? tree.nodes.filter((n): n is FilterRule => !isFilterGroup(n)) : []))
  filterDraft.groups.splice(0, filterDraft.groups.length,
    ...(tree ? tree.nodes.filter((n): n is FilterGroup => isFilterGroup(n)) : []))

  const sortInfo = asRecord(view.sortInfo)
  const sortRules = Array.isArray(sortInfo.rules) ? sortInfo.rules : []
  sortDraft.rules.splice(0, sortDraft.rules.length, ...sortRules
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item))
    .map((item) => ({
      fieldId: String(item.fieldId ?? ''),
      direction: item.desc === true ? 'desc' as const : 'asc' as const,
    }))
    .filter((item) => item.fieldId))

  const groupInfo = asRecord(view.groupInfo)
  groupDraft.fieldId = typeof groupInfo.fieldId === 'string' ? groupInfo.fieldId : ''
}

function serializeCommonViewDraft(type: MetaView['type'] | null): Record<string, unknown> {
  return {
    // Root leaf conditions (edited here) + preserved nested groups, serialized faithfully (leaves then
    // groups) so groups authored in the toolbar survive a save from this manager.
    filterInfo: buildFilterInfoFromNodes([...filterDraft.conditions, ...filterDraft.groups], filterDraft.conjunction)?.conditions ?? [],
    filterConjunction: filterDraft.conjunction,
    sortInfo: sortDraft.rules.map((rule) => ({
      fieldId: rule.fieldId,
      direction: rule.direction,
    })),
    groupInfo: type === 'kanban'
      ? kanbanDraft.groupFieldId
      : type === 'gantt'
        ? ganttDraft.groupFieldId
        : type === 'hierarchy'
          ? ''
        : groupDraft.fieldId,
  }
}

function serializeViewDraft(type: MetaView['type'] | null): string {
  if (type === 'gallery') {
    return JSON.stringify({
      titleFieldId: galleryDraft.titleFieldId,
      coverFieldId: galleryDraft.coverFieldId,
      fieldIds: [...galleryDraft.fieldIds],
      columns: galleryDraft.columns,
      cardSize: galleryDraft.cardSize,
      ...serializeCommonViewDraft(type),
    })
  }
  if (type === 'calendar') {
    return JSON.stringify({
      dateFieldId: calendarDraft.dateFieldId,
      endDateFieldId: calendarDraft.endDateFieldId,
      titleFieldId: calendarDraft.titleFieldId,
      defaultView: calendarDraft.defaultView,
      weekStartsOn: calendarDraft.weekStartsOn,
      ...serializeCommonViewDraft(type),
    })
  }
  if (type === 'timeline') {
    return JSON.stringify({
      startFieldId: timelineDraft.startFieldId,
      endFieldId: timelineDraft.endFieldId,
      labelFieldId: timelineDraft.labelFieldId,
      zoom: timelineDraft.zoom,
      ...serializeCommonViewDraft(type),
    })
  }
  if (type === 'gantt') {
    return JSON.stringify({
      startFieldId: ganttDraft.startFieldId,
      endFieldId: ganttDraft.endFieldId,
      titleFieldId: ganttDraft.titleFieldId,
      progressFieldId: ganttDraft.progressFieldId,
      groupFieldId: ganttDraft.groupFieldId,
      dependencyFieldId: ganttDraft.dependencyFieldId,
      zoom: ganttDraft.zoom,
      ...serializeCommonViewDraft(type),
    })
  }
  if (type === 'kanban') {
    const kanbanConfig: Record<string, unknown> = {
      groupFieldId: kanbanDraft.groupFieldId,
      cardFieldIds: [...kanbanDraft.cardFieldIds],
      ...serializeCommonViewDraft(type),
    }
    // Preserve the swimlane (row) dimension set on the board — the manager has no swimlane picker, so
    // omitting it would silently strip a configured swimlane when other kanban settings are saved. Only
    // when set, for byte-identical wire on legacy no-swimlane views.
    if (kanbanDraft.swimlaneFieldId) kanbanConfig.swimlaneFieldId = kanbanDraft.swimlaneFieldId
    return JSON.stringify(kanbanConfig)
  }
  if (type === 'hierarchy') {
    return JSON.stringify({
      parentFieldId: hierarchyDraft.parentFieldId,
      titleFieldId: hierarchyDraft.titleFieldId,
      defaultExpandDepth: hierarchyDraft.defaultExpandDepth,
      orphanMode: hierarchyDraft.orphanMode,
      ...serializeCommonViewDraft(type),
    })
  }
  return JSON.stringify(serializeCommonViewDraft(type))
}

function serializeViewSourceSignature(view: MetaView | null): string {
  if (!view) return ''
  return JSON.stringify({
    id: view.id,
    name: view.name,
    type: view.type,
    config: view.config ?? null,
    filterInfo: view.filterInfo ?? null,
    sortInfo: view.sortInfo ?? null,
    groupInfo: view.groupInfo ?? null,
    fields: props.fields.map((field) => ({
      id: field.id,
      name: field.name,
      type: field.type,
    })),
  })
}

function hydrateExistingViewConfig(view: MetaView, options?: { liveRefreshText?: string }) {
  configTargetId.value = view.id
  viewConfigOutdated.value = false
  viewConfigLiveRefreshText.value = options?.liveRefreshText ?? ''
  hydrateCommonViewRules(view)
  if (view.type === 'gallery') {
    Object.assign(galleryDraft, resolveGalleryViewConfig(props.fields, view.config))
  } else if (view.type === 'calendar') {
    Object.assign(calendarDraft, resolveCalendarViewConfig(props.fields, view.config))
  } else if (view.type === 'timeline') {
    Object.assign(timelineDraft, resolveTimelineViewConfig(props.fields, view.config))
  } else if (view.type === 'gantt') {
    Object.assign(ganttDraft, resolveGanttViewConfig(props.fields, view.config, view.groupInfo, props.sheetId))
  } else if (view.type === 'kanban') {
    Object.assign(kanbanDraft, resolveKanbanViewConfig(props.fields, view.config, view.groupInfo))
  } else if (view.type === 'hierarchy') {
    Object.assign(hierarchyDraft, resolveHierarchyViewConfig(props.fields, view.config))
  }
  viewConfigBaseline.value = serializeViewDraft(view.type)
  viewConfigSourceSignature.value = serializeViewSourceSignature(view)
}

function closeConfig() {
  configTargetId.value = null
  viewConfigBaseline.value = ''
  viewConfigOutdated.value = false
  viewConfigLiveRefreshText.value = ''
  viewConfigSourceSignature.value = ''
  resetConfigDrafts()
}

function dismissLiveRefreshNotice() {
  viewConfigLiveRefreshText.value = ''
}

function toggleFieldSelection(values: string[], fieldId: string) {
  const next = values.includes(fieldId)
    ? values.filter((value) => value !== fieldId)
    : [...values, fieldId]
  values.splice(0, values.length, ...next)
}

// The per-type config builders below pass a FRESH config object (no spread of the
// existing config), so any config key the builder doesn't know about would be
// dropped on save. Re-inject BOTH conditional-formatting families. NOTE: each key
// is checked independently — a view that has scale rules but NO operator rules
// (or vice-versa) must not lose the family it does have. (Bug A5: the prior
// early-return on the operator key alone silently dropped scale rules.)
function preserveConditionalFormattingRules(target: MetaView, config: Record<string, unknown>): Record<string, unknown> {
  const existingConfig = target.config ?? {}
  const next = { ...config }
  if (Object.prototype.hasOwnProperty.call(existingConfig, 'conditionalFormattingRules')) {
    next.conditionalFormattingRules = existingConfig.conditionalFormattingRules
  }
  if (Object.prototype.hasOwnProperty.call(existingConfig, 'conditionalFormattingScaleRules')) {
    next.conditionalFormattingScaleRules = existingConfig.conditionalFormattingScaleRules
  }
  return next
}

const UNARY_FILTER_OPERATORS = new Set(['isEmpty', 'isNotEmpty'])

function isUnaryFilterOperator(operator: string): boolean {
  return UNARY_FILTER_OPERATORS.has(operator)
}

// #UX-redacted-filter: a value-taking condition on a field the viewer can't read (layer-3) — its literal
// was redacted on read (#2059), so the value input is meaningless/misleading. Show a hidden hint instead.
function isPermissionHiddenFilterValue(rule: FilterRule): boolean {
  return !isUnaryFilterOperator(rule.operator) && props.fieldPermissions?.[rule.fieldId]?.visible === false
}

function useSharedFilterRow(rule: FilterRule): boolean {
  if (props.fieldPermissions?.[rule.fieldId]?.visible === false) return false
  const type = props.fields.find((field) => field.id === rule.fieldId)?.type
  return type === 'date' || type === 'dateTime'
    || (type === 'select' && isSetFilterOperator(rule.operator))
}

// Keep the stored rule intact until save. An unrecognized legacy string was inactive on the
// server, so applying just its recognized subset would silently change an unrelated edit.
const setFilterDrafts = computed(() => filterDraft.conditions.map((rule) => {
  if (!isSetFilterOperator(rule.operator) || isPermissionHiddenFilterValue(rule)) return
  const field = props.fields.find((item) => item.id === rule.fieldId)
  if (field?.type !== 'select') return
  const options = filterSelectOptions(field).map((option) => option.value)
  if (Array.isArray(rule.value)) {
    return { rule, unmatched: rule.value.some((value) => !options.includes(value)) }
  }
  const text = rule.value ?? ''
  if (typeof text !== 'string') return { rule, unmatched: true }
  if (!text.trim()) return { rule: { ...rule, value: [] }, unmatched: false }
  const match = (token: string) => {
    const key = token.trim().toLowerCase()
    return options.includes(token) ? token : options.find((value) => value.trim().toLowerCase() === key)
  }
  // An option itself may contain a separator. Only split if the entire text fails to match.
  const whole = match(text)
  if (whole !== undefined) return { rule: { ...rule, value: [whole] }, unmatched: false }
  const tokens = text.split(/[,，;；、\n]/).filter((token) => token.trim())
  const selected = tokens.map(match).filter((value): value is string => value !== undefined)
  const unmatched = !tokens.length || selected.length !== tokens.length
  return { rule: { ...rule, value: [...new Set(selected)] }, unmatched }
}))

function updateSharedFilterRule(index: number, rule: FilterRule) {
  const previous = filterDraft.conditions[index]
  if (!previous) return
  if (setFilterDrafts.value[index]) {
    if (rule.fieldId !== previous.fieldId) return updateFilterField(index, rule.fieldId)
    if (rule.operator !== previous.operator) return updateFilterOperator(index, rule.operator)
  }
  replaceFilterRule(index, rule)
}

function hasIncompleteDateBetween(rule: FilterRule): boolean {
  if (rule.operator !== 'between' || !useSharedFilterRow(rule)) return false
  return !Array.isArray(rule.value)
    || rule.value.length !== 2
    || rule.value.some((value) => typeof value !== 'string' || value.trim() === '')
}

function filterRuleKey(rule: FilterRule): number {
  const raw = toRaw(rule)
  let key = filterRuleKeys.get(raw)
  if (key === undefined) {
    key = ++nextFilterRuleKey
    filterRuleKeys.set(raw, key)
  }
  return key
}

function onFilterRuleInvalid(rule: FilterRule, invalid: boolean): void {
  const next = new Map(invalidFilterRules.value)
  if (invalid) next.set(toRaw(rule), true)
  else next.delete(toRaw(rule))
  invalidFilterRules.value = next
}

function replaceFilterRule(index: number, rule: FilterRule): void {
  const previous = filterDraft.conditions[index]
  if (!previous) return
  filterRuleKeys.set(toRaw(rule), filterRuleKey(previous))
  const wasInvalid = invalidFilterRules.value.get(toRaw(previous)) === true
  onFilterRuleInvalid(previous, false)
  if (wasInvalid) onFilterRuleInvalid(rule, true)
  filterDraft.conditions[index] = rule
}

function operatorsForField(fieldId: string) {
  // Slice 2b: a rollup field's operators follow its aggregation result kind, not a blanket numeric set.
  const field = props.fields.find((f) => f.id === fieldId)
  return FILTER_OPERATORS_BY_TYPE[effectiveFilterTypeKey(field)] ?? FILTER_OPERATORS_BY_TYPE.string
}

function inputTypeForField(fieldId: string): string {
  const fieldType = props.fields.find((field) => field.id === fieldId)?.type ?? 'string'
  // duration filters on raw seconds (v1) → a numeric input, like percent/rating.
  if (fieldType === 'number' || fieldType === 'currency' || fieldType === 'percent' || fieldType === 'rating' || fieldType === 'duration') return 'number'
  if (fieldType === 'date') return 'date'
  return 'text'
}

function addFilterRule() {
  const firstField = configTargetFields.value[0]
  if (!firstField) return
  const operator = operatorsForField(firstField.id)[0]?.value ?? 'is'
  filterDraft.conditions.push({ fieldId: firstField.id, operator, value: isUnaryFilterOperator(operator) ? undefined : '' })
}

function updateFilterField(index: number, fieldId: string) {
  const rule = filterDraft.conditions[index]
  if (!rule) return
  const operator = operatorsForField(fieldId)[0]?.value ?? 'is'
  onFilterRuleInvalid(rule, false)
  replaceFilterRule(index, {
    fieldId,
    operator,
    value: isUnaryFilterOperator(operator) ? undefined : '',
  })
}

function updateFilterOperator(index: number, operator: string) {
  const rule = filterDraft.conditions[index]
  if (!rule) return
  onFilterRuleInvalid(rule, false)
  let value: unknown = rule.value ?? ''
  if (isUnaryFilterOperator(operator)) value = undefined
  else if (isSetFilterOperator(operator)) {
    if (!isSetFilterOperator(rule.operator) && props.fieldPermissions?.[rule.fieldId]?.visible !== false) value = []
  } else if (setFilterDrafts.value[index] && Array.isArray(value)) {
    value = value[0] ?? ''
  }
  replaceFilterRule(index, { ...rule, operator, value })
}

function updateFilterValue(index: number, value: string) {
  const rule = filterDraft.conditions[index]
  if (!rule) return
  const fieldType = props.fields.find((field) => field.id === rule.fieldId)?.type ?? 'string'
  replaceFilterRule(index, {
    ...rule,
    value: ['number', 'currency', 'percent', 'rating', 'duration'].includes(fieldType) && value !== '' ? Number(value) : value,
  })
}

function removeFilterRule(index: number) {
  const rule = filterDraft.conditions[index]
  if (rule) onFilterRuleInvalid(rule, false)
  filterDraft.conditions.splice(index, 1)
}

const isSorted = (fieldId: string) => sortDraft.rules.some((rule) => rule.fieldId === fieldId)
const nextSortField = computed(() => configTargetFields.value.find((field) => !isSorted(field.id)))
function addSortRule() {
  if (!nextSortField.value) return
  sortDraft.rules.push({ fieldId: nextSortField.value.id, direction: 'asc' })
}

function updateSortField(index: number, fieldId: string) {
  const rule = sortDraft.rules[index]
  if (!rule) return
  sortDraft.rules[index] = { ...rule, fieldId }
}

function updateSortDirection(index: number, direction: 'asc' | 'desc') {
  const rule = sortDraft.rules[index]
  if (!rule) return
  sortDraft.rules[index] = { ...rule, direction }
}

function removeSortRule(index: number) {
  sortDraft.rules.splice(index, 1)
}

function buildFilterInfoPayload(): Record<string, unknown> {
  const leaves = filterDraft.conditions
    .map((condition, index) => {
      const draft = setFilterDrafts.value[index]
      return draft && !draft.unmatched ? draft.rule : condition
    })
    .filter((condition) => validFieldIds.value.has(condition.fieldId))
    .map((condition) => ({
      fieldId: condition.fieldId,
      operator: condition.operator,
      value: condition.value,
    }))
  // Preserve toolbar-authored nested groups verbatim (serialized faithfully) so a save from this manager
  // never silently drops them — the old payload only emitted flat leaves. Groups are appended after leaves.
  const groupNodes = buildFilterInfoFromNodes(filterDraft.groups, filterDraft.conjunction)?.conditions ?? []
  const conditions = [...leaves, ...groupNodes]
  return conditions.length > 0 ? { conjunction: filterDraft.conjunction, conditions } : {}
}

function buildSortInfoPayload(): Record<string, unknown> {
  const rules = sortDraft.rules
    .filter((rule) => validFieldIds.value.has(rule.fieldId))
    .map((rule) => ({ fieldId: rule.fieldId, desc: rule.direction === 'desc' }))
  return rules.length > 0 ? { rules } : {}
}

function buildCommonViewPayload(target: MetaView): {
  filterInfo?: Record<string, unknown>
  sortInfo?: Record<string, unknown>
  groupInfo?: Record<string, unknown>
} {
  const filterInfo = buildFilterInfoPayload()
  const sortInfo = buildSortInfoPayload()
  const groupInfo = target.type === 'kanban'
    ? undefined
    : target.type === 'gantt'
      ? ganttDraft.groupFieldId && validGroupableFieldIds.value.has(ganttDraft.groupFieldId)
        ? { fieldId: ganttDraft.groupFieldId }
        : {}
      : target.type === 'hierarchy'
        ? undefined
        : groupDraft.fieldId && validGroupableFieldIds.value.has(groupDraft.fieldId)
          ? { fieldId: groupDraft.fieldId }
          : {}
  return {
    ...(hasPayload(filterInfo) || hasPayload(target.filterInfo) ? { filterInfo } : {}),
    ...(hasPayload(sortInfo) || hasPayload(target.sortInfo) ? { sortInfo } : {}),
    ...(groupInfo && (hasPayload(groupInfo) || hasPayload(target.groupInfo)) ? { groupInfo } : {}),
  }
}

function saveConfig() {
  const target = configTarget.value
  if (!target || viewConfigBlockingReason.value) return
  const commonPayload = buildCommonViewPayload(target)

  if (target.type === 'gallery') {
    const fieldIds = galleryDraft.fieldIds.filter((fieldId) => validFieldIds.value.has(fieldId))
    emit('update-view', target.id, {
      ...commonPayload,
      config: preserveConditionalFormattingRules(target, {
        titleFieldId: galleryDraft.titleFieldId && validStringFieldIds.value.has(galleryDraft.titleFieldId) ? galleryDraft.titleFieldId : null,
        coverFieldId: galleryDraft.coverFieldId && validAttachmentFieldIds.value.has(galleryDraft.coverFieldId) ? galleryDraft.coverFieldId : null,
        fieldIds,
        columns: galleryDraft.columns,
        cardSize: galleryDraft.cardSize,
      }),
    })
  } else if (target.type === 'calendar') {
    emit('update-view', target.id, {
      ...commonPayload,
      config: preserveConditionalFormattingRules(target, {
        dateFieldId: calendarDraft.dateFieldId && validDateLikeFieldIds.value.has(calendarDraft.dateFieldId) ? calendarDraft.dateFieldId : null,
        endDateFieldId: calendarDraft.endDateFieldId && validDateLikeFieldIds.value.has(calendarDraft.endDateFieldId) ? calendarDraft.endDateFieldId : null,
        titleFieldId: calendarDraft.titleFieldId && validFieldIds.value.has(calendarDraft.titleFieldId) ? calendarDraft.titleFieldId : null,
        defaultView: calendarDraft.defaultView,
        weekStartsOn: calendarDraft.weekStartsOn,
      }),
    })
  } else if (target.type === 'timeline') {
    emit('update-view', target.id, {
      ...commonPayload,
      config: preserveConditionalFormattingRules(target, {
        startFieldId: timelineDraft.startFieldId && validDateFieldIds.value.has(timelineDraft.startFieldId) ? timelineDraft.startFieldId : null,
        endFieldId: timelineDraft.endFieldId && validDateFieldIds.value.has(timelineDraft.endFieldId) ? timelineDraft.endFieldId : null,
        labelFieldId: timelineDraft.labelFieldId && validFieldIds.value.has(timelineDraft.labelFieldId) ? timelineDraft.labelFieldId : null,
        zoom: timelineDraft.zoom,
      }),
    })
  } else if (target.type === 'gantt') {
    emit('update-view', target.id, {
      ...commonPayload,
      config: preserveConditionalFormattingRules(target, {
        startFieldId: ganttDraft.startFieldId && validDateFieldIds.value.has(ganttDraft.startFieldId) ? ganttDraft.startFieldId : null,
        endFieldId: ganttDraft.endFieldId && validDateFieldIds.value.has(ganttDraft.endFieldId) ? ganttDraft.endFieldId : null,
        titleFieldId: ganttDraft.titleFieldId && validFieldIds.value.has(ganttDraft.titleFieldId) ? ganttDraft.titleFieldId : null,
        progressFieldId: ganttDraft.progressFieldId && numericFields.value.some((field) => field.id === ganttDraft.progressFieldId) ? ganttDraft.progressFieldId : null,
        groupFieldId: ganttDraft.groupFieldId && validGroupableFieldIds.value.has(ganttDraft.groupFieldId) ? ganttDraft.groupFieldId : null,
        dependencyFieldId: ganttDraft.dependencyFieldId && validDependencyFieldIds.value.has(ganttDraft.dependencyFieldId) ? ganttDraft.dependencyFieldId : null,
        zoom: ganttDraft.zoom,
      }),
    })
  } else if (target.type === 'kanban') {
    const groupFieldId = kanbanDraft.groupFieldId && validSelectFieldIds.value.has(kanbanDraft.groupFieldId)
      ? kanbanDraft.groupFieldId
      : null
    const cardFieldIds = kanbanDraft.cardFieldIds.filter((fieldId) => validFieldIds.value.has(fieldId))
    emit('update-view', target.id, {
      ...commonPayload,
      config: preserveConditionalFormattingRules(target, {
        groupFieldId,
        cardFieldIds,
      }),
      groupInfo: groupFieldId ? { fieldId: groupFieldId } : {},
    })
  } else if (target.type === 'hierarchy') {
    const defaultExpandDepth = Math.max(0, Math.min(8, Math.round(Number(hierarchyDraft.defaultExpandDepth) || 0)))
    emit('update-view', target.id, {
      ...commonPayload,
      config: preserveConditionalFormattingRules(target, {
        parentFieldId: hierarchyDraft.parentFieldId && validLinkFieldIds.value.has(hierarchyDraft.parentFieldId) ? hierarchyDraft.parentFieldId : null,
        titleFieldId: hierarchyDraft.titleFieldId && validFieldIds.value.has(hierarchyDraft.titleFieldId) ? hierarchyDraft.titleFieldId : null,
        defaultExpandDepth,
        orphanMode: hierarchyDraft.orphanMode === 'hidden' ? 'hidden' : 'root',
      }),
    })
  } else {
    emit('update-view', target.id, commonPayload)
  }

  closeConfig()
}

const viewConfigDirty = computed(() => {
  if (!configTarget.value) return false
  return invalidFilterRules.value.size > 0 || serializeViewDraft(configTarget.value.type) !== viewConfigBaseline.value
})

const newViewDraftDirty = computed(() => newViewName.value.trim().length > 0 || newViewType.value !== 'grid')

const renameDirty = computed(() => {
  if (!editingId.value) return false
  return editingName.value.trim() !== (props.views.find((view) => view.id === editingId.value)?.name ?? '')
})

const hasPendingDrafts = computed(() => viewConfigDirty.value || newViewDraftDirty.value || renameDirty.value || conditionalFormattingDirty.value || scaleFormattingDirty.value)
const managerDirty = computed(() => props.visible && hasPendingDrafts.value)

function confirmDiscardViewManagerChanges() {
  if (!hasPendingDrafts.value) return true
  return window.confirm(ml('view.discardManagerConfirm'))
}

function reloadLatestConfig() {
  if (configTarget.value) hydrateExistingViewConfig(configTarget.value)
}

function openConditionalFormatting(view: MetaView) {
  if (conditionalFormattingTargetId.value && conditionalFormattingTargetId.value !== view.id) {
    if (conditionalFormattingDirty.value && !window.confirm(ml('view.discardFormattingConfirm'))) return
  }
  conditionalFormattingTargetId.value = view.id
}

function closeConditionalFormatting() {
  conditionalFormattingTargetId.value = null
  conditionalFormattingDirty.value = false
}

function onSaveConditionalFormatting(rules: ConditionalFormattingRule[]) {
  const target = conditionalFormattingTargetView.value
  if (!target) return
  const nextConfig: Record<string, unknown> = { ...(target.config ?? {}) }
  nextConfig.conditionalFormattingRules = rules
  emit('update-view', target.id, { config: nextConfig })
  closeConditionalFormatting()
}

function openScaleFormatting(view: MetaView) {
  if (scaleFormattingTargetId.value && scaleFormattingTargetId.value !== view.id) {
    if (scaleFormattingDirty.value && !window.confirm(ml('view.discardFormattingConfirm'))) return
  }
  scaleFormattingTargetId.value = view.id
}

function closeScaleFormatting() {
  scaleFormattingTargetId.value = null
  scaleFormattingDirty.value = false
}

function onSaveScaleFormatting(rules: ConditionalFormattingScaleRule[]) {
  const target = scaleFormattingTargetView.value
  if (!target) return
  // Start from the existing config so a scale save preserves operator rules
  // (conditionalFormattingRules) and any other config keys.
  const nextConfig: Record<string, unknown> = { ...(target.config ?? {}) }
  nextConfig.conditionalFormattingScaleRules = rules
  emit('update-view', target.id, { config: nextConfig })
  closeScaleFormatting()
}

watch(
  () => props.visible,
  (visible) => {
    if (!visible) resetTransientState()
  },
)

watch(
  [() => props.views, () => configTargetId.value, () => deleteTargetId.value, () => editingId.value],
  () => {
    if (configTargetId.value && !configTarget.value) {
      closeConfig()
    } else if (configTarget.value) {
      const latestSignature = serializeViewSourceSignature(configTarget.value)
      if (latestSignature !== viewConfigSourceSignature.value) {
        if (viewConfigDirty.value) {
          viewConfigOutdated.value = true
          viewConfigLiveRefreshText.value = ''
        } else {
          hydrateExistingViewConfig(configTarget.value, {
            liveRefreshText: ml('view.latestMetadataLoaded'),
          })
        }
      }
    }
    if (deleteTargetId.value && !deleteTarget.value) deleteTargetId.value = null
    if (editingId.value && !props.views.some((view) => view.id === editingId.value)) cancelRename()
  },
)

watch(
  () => props.fields,
  () => {
    if (!configTarget.value) return
    const latestSignature = serializeViewSourceSignature(configTarget.value)
    if (latestSignature === viewConfigSourceSignature.value) return
    if (viewConfigDirty.value) {
      viewConfigOutdated.value = true
      viewConfigLiveRefreshText.value = ''
    } else {
      hydrateExistingViewConfig(configTarget.value, {
        liveRefreshText: ml('view.latestFieldMetadataLoaded'),
      })
    }
  },
)

watch(
  viewConfigDirty,
  (dirty) => {
    if (dirty) viewConfigLiveRefreshText.value = ''
  },
)

watch(
  managerDirty,
  (dirty) => {
    emit('update:dirty', dirty)
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  emit('update:dirty', false)
})
</script>

<style scoped>
.meta-view-mgr__overlay { position: fixed; inset: 0; background: rgba(0,0,0,.3); z-index: 100; display: flex; align-items: center; justify-content: center; }
.meta-view-mgr { width: 620px; max-height: 80vh; background: #fff; border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,.15); display: flex; flex-direction: column; }
.meta-view-mgr__header { display: flex; justify-content: space-between; align-items: center; padding: 12px 16px; border-bottom: 1px solid #eee; }
.meta-view-mgr__title { font-size: 15px; font-weight: 600; margin: 0; }
/* .meta-view-mgr__close: now <MtIconButton> (ghost, token-styled; the &times; glyph char passes through
   its default-slot icon fallback (size token-normalized to the icon control)). Bespoke hardcoded CSS removed
   (UI-P2-1c T1 batch-7). Class kept on the element only for selector stability (multitable-view-manager.spec.ts,
   scripts/verify-multitable-live-smoke.mjs). */
.meta-view-mgr__body { flex: 1; overflow-y: auto; padding: 8px 16px; }
.meta-view-mgr__row { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid #f5f5f5; }
.meta-view-mgr__row--active { background: #f0f7ff; border-radius: 4px; margin: 0 -4px; padding: 6px 4px; }
.meta-view-mgr__icon { width: 24px; text-align: center; color: #999; font-size: 13px; }
.meta-view-mgr__name { flex: 1; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta-view-mgr__type { font-size: 11px; color: #999; background: #f5f5f5; padding: 1px 6px; border-radius: 3px; }
.meta-view-mgr__rename { flex: 1; padding: 2px 6px; border: 1px solid #409eff; border-radius: 3px; font-size: 13px; }
.meta-view-mgr__action { border: none; background: none; color: #999; cursor: pointer; font-size: 13px; padding: 2px 4px; }
.meta-view-mgr__action:hover { color: #333; }
.meta-view-mgr__action:disabled { opacity: 0.3; cursor: not-allowed; }
.meta-view-mgr__action--ok { color: #67c23a; }
.meta-view-mgr__action--danger:hover { color: #f56c6c; }
.meta-view-mgr__empty { text-align: center; padding: 20px; color: #999; font-size: 13px; }
.meta-view-mgr__config { padding: 14px 16px; border-top: 1px solid #eee; background: #fbfdff; display: flex; flex-direction: column; gap: 12px; }
.meta-view-mgr__config-header { display: flex; justify-content: space-between; align-items: center; font-size: 13px; color: #666; }
.meta-view-mgr__config-note { font-size: 12px; color: #999; }
.meta-view-mgr__warning { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 10px; border: 1px solid #f3d19e; border-radius: 6px; background: #fff7e6; color: #8a5a00; font-size: 12px; }
.meta-view-mgr__refresh { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 10px; border: 1px solid #bfd6ff; border-radius: 6px; background: #eef5ff; color: #1d4ed8; font-size: 12px; }
.meta-view-mgr__field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #666; }
.meta-view-mgr__common { display: flex; flex-direction: column; gap: 12px; padding: 12px; border: 1px solid #e2e8f0; border-radius: 8px; background: #fff; }
.meta-view-mgr__common-header { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; color: #64748b; }
.meta-view-mgr__common-header strong { color: #334155; }
.meta-view-mgr__subheader { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.meta-view-mgr__rules { display: flex; flex-direction: column; gap: 6px; }
.meta-view-mgr__rule-row { display: grid; grid-template-columns: 1fr 120px auto; gap: 8px; align-items: center; }
.meta-view-mgr__rule-row--filter { grid-template-columns: 1fr 130px minmax(80px, 1fr) auto; }
.meta-view-mgr__rule-row--shared { display: block; }
.meta-view-mgr__rule-empty { padding: 5px 10px; border: 1px dashed #cbd5e1; border-radius: 4px; color: #94a3b8; background: #f8fafc; }
.meta-view-mgr__grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.meta-view-mgr__checks { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 12px; max-height: 180px; overflow: auto; padding: 8px; border: 1px solid #e5e7eb; border-radius: 6px; background: #fff; }
.meta-view-mgr__check { display: flex; gap: 8px; align-items: center; font-size: 12px; color: #444; }
.meta-view-mgr__add-section { padding: 10px 16px; border-top: 1px solid #eee; }
.meta-view-mgr__add-row { display: flex; gap: 8px; }
.meta-view-mgr__add-hint { margin: 6px 0 0; font-size: 12px; color: var(--ms-text-3); }
.meta-view-mgr__input, .meta-view-mgr__select { width: 100%; padding: 5px 10px; border: 1px solid #ddd; border-radius: 4px; font-size: 13px; background: #fff; }
.meta-view-mgr__select--compact { width: auto; min-width: 130px; }
/* .meta-view-mgr__btn-add: both uses (add-section addView + config-panel saveConfig) are now <MtButton
   variant="primary">; the bespoke #409eff fill is normalized to --ms-color-primary (intended UF-1 token
   convergence). Bespoke CSS removed to avoid double-styling the MtButton root; class kept for selector
   stability (existing spec queries .meta-view-mgr__btn-add). UI-P2-1c batch-3: .meta-view-mgr__btn-cancel
   (both sharers: config-panel + delete-confirm) and .meta-view-mgr__btn-delete (its only sharer) are now
   <MtButton> (default ghost / variant="danger"); both classes' FULL sharer sets were migrated at once, so
   their bespoke CSS below is removed (no double-styling); classes kept as additive for selector stability
   (existing specs query them).
   UI-P2-1c T3 (multitable-ui-p2-1c-tail-resolution-designlock-20260707.md §2-T3, RATIFIED) + errata
   fix-forward (2026-07-12): only TWO of this class's four sharers are in the T3-ratified range —
   addFilterRule ("+ Add filter") and addSortRule ("+ Add sort"). #4131 first migrated them to <MtLink>
   on the premise that this class was "link-styled" — that premise was factually wrong: this class was
   always the padding:4px 10px; border:1px dashed #cbd5e1; background:#fff; color:#475569 gray
   dashed-box "action button" look below, not a text link. Once #4131 exposed the same class with two
   looks (MtLink for these two, still-dashed-box for the other two), owner corrected course: this
   fix-forward re-migrates these two from <MtLink> to <MtButton variant="plain"> (T2's soft-tinted
   primitive, #4156) instead — a deliberate visual change (gray dashed box → plain soft-primary fill),
   not a zero-visual-change normalization. Neither MtLink nor MtButton apply this bespoke class (both
   variants own their full look), so no double-styling either way. reloadLatestConfig ("Reload latest")
   and dismissLiveRefreshNotice ("Dismiss") were NEVER in T3's scope and stay on this bespoke class
   unchanged — so the rule below is kept (partial-sharer migration: CSS removal is gated on ALL sharers
   migrating, per design-lock §4). */
.meta-view-mgr__btn-inline { align-self: flex-start; padding: 4px 10px; border: 1px dashed #cbd5e1; border-radius: 4px; background: #fff; color: #475569; cursor: pointer; font-size: 12px; }
.meta-view-mgr__confirm { padding: 12px 16px; border-top: 1px solid #eee; background: #fef0f0; }
.meta-view-mgr__confirm p { margin: 0 0 8px; font-size: 13px; color: #333; }
.meta-view-mgr__confirm-actions, .meta-view-mgr__config-actions { display: flex; gap: 8px; justify-content: flex-end; }
</style>
