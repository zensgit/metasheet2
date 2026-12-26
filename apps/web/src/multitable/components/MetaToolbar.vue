<template>
  <div class="meta-toolbar" role="toolbar" @focusin="revealFocusedControl" :aria-label="l('toolbar.aria')">
    <div class="meta-toolbar__left">
      <!--
        View settings locked (owner decision 2026-12-24): with `viewSettingsLockedHint` set, each of the four panels
        below (fields / sort / filter / group) still opens and shows the stored settings, but as a disabled
        <fieldset> (every control inside is natively disabled, child components included) under the hint.
        Without it the panels are the same <div>s as before.
      -->
      <!--
        Hide Fields (UI-P2-1c slice-3: migrated to shared MtPopover, NOT MtMenu — this is a
        multi-toggle field list, so toggling one field must NOT close the panel, unlike MtMenu's
        select-and-close row semantics). Open/close + click-outside/Escape now come from MtPopover;
        the toggle rows stay native <label>/<input type="checkbox"> (not MtMenuItem).
      -->
      <MtPopover v-model:open="showFieldPicker">
        <template #trigger>
          <MtButton :title="l('toolbar.fields')" :aria-label="l('toolbar.fields')">
            <template #icon><el-icon><component :is="ICON.fields" /></el-icon></template>
            {{ l('toolbar.fields') }}
            <span v-if="hiddenCount" class="meta-toolbar__badge">{{ hiddenCount }}</span>
          </MtButton>
        </template>
        <component :is="lockablePanelTag" class="meta-toolbar__field-panel" :disabled="lockablePanelDisabled">
          <p v-if="viewSettingsLockedHint" class="meta-toolbar__locked-hint" data-testid="meta-toolbar-view-locked">{{ viewSettingsLockedHint }}</p>
          <label v-for="field in fields" :key="field.id" class="meta-toolbar__field-toggle">
            <input type="checkbox" :checked="!hiddenFieldIds.includes(field.id)" @change="emit('toggle-field', field.id)" />
            <span>{{ field.name }}</span>
          </label>
        </component>
      </MtPopover>

      <!--
        Sort (UI-P2-1c slice-4: migrated to shared MtPopover — this is a COMPLEX BUILDER (add/remove/
        update sort-rule rows + apply), not a simple toggle/menu, so the panel content is preserved
        verbatim (native <select>s + add/remove/apply <button>s, NOT MtMenuItem rows); only the
        open/close mechanics move from a hand-rolled `showSortPanel` ref + `.meta-toolbar__panel` to
        MtPopover's `v-model:open` + built-in click-outside/Escape. The panel's own `@keydown.escape`
        handler is dropped — MtPopover's document-level Escape listener now covers it.
      -->
      <MtPopover v-model:open="showSortPanel">
        <template #trigger>
          <MtButton :title="l('toolbar.sort')" :aria-label="l('toolbar.sort')">
            <template #icon><el-icon><component :is="ICON.sort" /></el-icon></template>
            {{ l('toolbar.sort') }}
            <span v-if="sortRules.length" class="meta-toolbar__badge">{{ sortRules.length }}</span>
          </MtButton>
        </template>
        <component :is="lockablePanelTag" class="meta-toolbar__sort-panel" :disabled="lockablePanelDisabled">
          <p v-if="viewSettingsLockedHint" class="meta-toolbar__locked-hint" data-testid="meta-toolbar-view-locked">{{ viewSettingsLockedHint }}</p>
          <div v-for="(rule, idx) in sortRules" :key="idx" class="meta-toolbar__sort-rule">
            <select :value="rule.fieldId" @change="onSortFieldChange(idx, ($event.target as HTMLSelectElement).value)">
              <option v-for="f in fields" :key="f.id" :value="f.id" :disabled="f.id !== rule.fieldId && isSorted(f.id)">{{ f.name }}</option>
            </select>
            <select :value="rule.direction" @change="onSortDirChange(idx, ($event.target as HTMLSelectElement).value as 'asc'|'desc')">
              <option value="asc">{{ l('toolbar.sortAsc') }}</option>
              <option value="desc">{{ l('toolbar.sortDesc') }}</option>
            </select>
            <button class="meta-toolbar__remove" @click="emit('remove-sort', rule.fieldId, idx)">&times;</button>
          </div>
          <button v-if="nextSortField" class="meta-toolbar__add" @click="emit('add-sort', { fieldId: nextSortField.id, direction: 'asc' })">{{ l('toolbar.addSort') }}</button>
          <!-- `|| sortFilterDirty`: after removing the LAST sort rule the button must stay, or the removal can never be applied/saved (客户反馈 2026-09-24 #5). -->
          <button v-if="sortRules.length || sortFilterDirty" class="meta-toolbar__apply" :disabled="filterHasInvalid" @click="applySortFilter">{{ l('toolbar.apply') }}</button>
        </component>
      </MtPopover>

      <!--
        Filter (UI-P2-1c slice-5: migrated to shared MtPopover — the MOST COMPLEX builder here
        (nested field/operator/value controls, recursive AND/OR condition groups via
        MetaFilterConditionRow/MetaFilterGroup), so the panel content is preserved verbatim (same
        sub-components + same props/events, NOT MtMenuItem rows); only the open/close mechanics
        move from a hand-rolled `showFilterPanel` ref + `.meta-toolbar__panel` to MtPopover's
        `v-model:open` + built-in click-outside/Escape. The panel's own `@keydown.escape` handler is
        dropped — MtPopover's document-level Escape listener now covers it.
        NESTED-OVERLAY note: D1 date calendars stay inside MtPopover's panel. The date-time cell picker
        Teleports its own panel and stops panel mousedown propagation, so the outer outside-click listener
        does not treat calendar editing as an outside click (covered by meta-toolbar-filter-builder specs).
      -->
      <MtPopover v-model:open="showFilterPanel">
        <template #trigger>
          <MtButton :title="l('toolbar.filter')" :aria-label="l('toolbar.filter')">
            <template #icon><el-icon><component :is="ICON.filter" /></el-icon></template>
            {{ l('toolbar.filter') }}
            <span v-if="filterRules.length + filterGroups.length" class="meta-toolbar__badge">{{ filterRules.length + filterGroups.length }}</span>
          </MtButton>
        </template>
        <component :is="lockablePanelTag" class="meta-toolbar__filter-panel meta-toolbar__panel--filter" :disabled="lockablePanelDisabled">
          <p v-if="viewSettingsLockedHint" class="meta-toolbar__locked-hint" data-testid="meta-toolbar-view-locked">{{ viewSettingsLockedHint }}</p>
          <div v-if="(filterRules.length + filterGroups.length) > 1" class="meta-toolbar__conjunction">
            <span>{{ l('toolbar.where') }}</span>
            <select :value="filterConjunction" @change="emit('set-conjunction', ($event.target as HTMLSelectElement).value as 'and'|'or')">
              <option value="and">{{ l('toolbar.all') }}</option>
              <option value="or">{{ l('toolbar.any') }}</option>
            </select>
            <span>{{ l('toolbar.conditionsMatch') }}</span>
          </div>
          <MetaFilterConditionRow
            v-for="(rule, idx) in filterRules"
            :key="filterNodeKey(rule)"
            :rule="rule"
            :fields="fields"
            :draft="getFilterDraft(rule)"
            @update="(r) => onFilterUpdate(idx, r)"
            @invalid="onNodeInvalid(rule, $event)"
            @draft="onFilterDraft"
            @remove="onFilterRemove(idx)"
          />
          <MetaFilterGroup
            v-for="(group, gidx) in filterGroups"
            :key="filterNodeKey(group)"
            :model-value="group"
            :fields="fields"
            :depth="1"
            :get-draft="getFilterDraft"
            removable
            @update:model-value="(g) => onFilterGroupUpdate(gidx, g)"
            @invalid="onNodeInvalid(group, $event)"
            @draft="onFilterDraft"
            @remove="onFilterGroupRemove(gidx)"
          />
          <div class="meta-toolbar__filter-actions">
            <button v-if="fields.length" class="meta-toolbar__add" @click="onAddFilter">{{ l('toolbar.addFilter') }}</button>
            <button v-if="fields.length" class="meta-toolbar__add" data-add-filter-group="true" @click="onAddFilterGroup">{{ l('toolbar.addGroup') }}</button>
            <button v-if="filterRules.length || filterGroups.length" class="meta-toolbar__add meta-toolbar__add--danger" @click="clearFilters">{{ l('toolbar.clearAll') }}</button>
          </div>
          <p v-if="filterHasInvalid" :id="filterErrorId" class="meta-toolbar__filter-invalid" role="alert">
            {{ isZh ? '请先修正无效日期或时间，再应用筛选。' : 'Correct the invalid date or time before applying filters.' }}
          </p>
          <!-- `|| sortFilterDirty`: same as the sort panel — removing the LAST condition (×) must still be appliable. -->
          <button
            v-if="filterRules.length || filterGroups.length || sortFilterDirty"
            class="meta-toolbar__apply"
            :disabled="filterHasInvalid"
            :aria-describedby="filterHasInvalid ? filterErrorId : undefined"
            @click="applySortFilter"
          >{{ applyButtonLabel }}</button>
          <p v-if="filterRules.length && sortFilterDirty" class="meta-toolbar__apply-hint">{{ l('toolbar.stagedHint') }}</p>
        </component>
      </MtPopover>

      <!-- Group By (nested / multi-level: ordered 1-3 levels) — UI-P2-1c slice-6: migrated to shared
           MtPopover (the LAST MetaToolbar dropdown). Inner controls are native <select>/<button> (no
           Teleport), so MtPopover's `panelRef.contains(target)` treats edits as inside → the panel
           stays open during multi-level editing. The panel's own `@keydown.escape` is dropped;
           MtPopover's document-level Escape + click-outside now cover it. -->
      <MtPopover v-model:open="showGroupPanel">
        <template #trigger>
          <MtButton :title="l('toolbar.group')" :aria-label="l('toolbar.group')">
            <template #icon><el-icon><component :is="ICON.group" /></el-icon></template>
            {{ l('toolbar.group') }}
            <span v-if="activeGroupFieldIds.length" class="meta-toolbar__badge">{{ activeGroupFieldIds.length }}</span>
          </MtButton>
        </template>
        <component :is="lockablePanelTag" class="meta-toolbar__group-panel meta-toolbar__panel--group" :disabled="lockablePanelDisabled">
          <p v-if="viewSettingsLockedHint" class="meta-toolbar__locked-hint" data-testid="meta-toolbar-view-locked">{{ viewSettingsLockedHint }}</p>
          <div v-for="(levelId, levelIndex) in groupLevels" :key="levelIndex" class="meta-toolbar__group-level">
            <span class="meta-toolbar__group-level-prefix">{{ levelIndex === 0 ? l('toolbar.group') : l('toolbar.groupThenBy') }}</span>
            <select
              class="meta-toolbar__group-select"
              :aria-label="levelIndex === 0 ? l('toolbar.group') : l('toolbar.groupThenBy')"
              :value="levelId ?? ''"
              @change="onSetGroupLevel(levelIndex, ($event.target as HTMLSelectElement).value)"
            >
              <option value="">{{ l('toolbar.none') }}</option>
              <option v-for="f in groupOptionsForLevel(levelIndex)" :key="f.id" :value="f.id">{{ f.name }}</option>
            </select>
            <button
              v-if="levelId"
              type="button"
              class="meta-toolbar__group-remove"
              :aria-label="l('toolbar.groupRemoveLevel')"
              :title="l('toolbar.groupRemoveLevel')"
              @click="onRemoveGroupLevel(levelIndex)"
            >&times;</button>
          </div>
          <button
            v-if="canAddGroupLevel"
            type="button"
            class="meta-toolbar__group-add"
            @click="onAddGroupLevel"
          >{{ l('toolbar.groupAddLevel') }}</button>
        </component>
      </MtPopover>

      <slot name="view-actions" />

      <!-- Undo/Redo (UI-P2-1c: migrated to shared MtIconButton — ghost, icon-only) -->
      <span class="meta-toolbar__divider" aria-hidden="true"></span>
      <MtIconButton :icon="ICON.undo" :disabled="!canUndo" :title="l('toolbar.undoTitle')" :aria-label="l('toolbar.undo')" @click="emit('undo')" />
      <MtIconButton :icon="ICON.redo" :disabled="!canRedo" :title="l('toolbar.redoTitle')" :aria-label="l('toolbar.redo')" @click="emit('redo')" />
      <!--
        Slice 3 personal-views "reset to shared" (design-lock multitable-personal-views-slice3-fe-toggle-
        design-lock-20260706.md §3 P1 + G-FE-3 / G-FE-4): rendered ONLY while the personal toggle is ON for
        the active view (implies the session capability is on too — the caller only ever passes true when
        both hold). Deletes the actor's own personal-config row, never the shared view (§1-B parent lock).
      -->
      <button
        v-if="canResetToShared"
        class="meta-toolbar__btn meta-toolbar__btn--reset-personal"
        data-testid="reset-to-shared"
        :title="resetToSharedLabel"
        @click="emit('reset-to-shared')"
      >{{ resetToSharedLabel }}</button>
    </div>
    <div class="meta-toolbar__right">
      <div class="meta-toolbar__search" :class="{ 'meta-toolbar__search--active': !!searchText }" role="search">
        <el-icon class="meta-toolbar__search-icon" aria-hidden="true"><component :is="ICON.search" /></el-icon>
        <input class="meta-toolbar__search-input" type="search" :placeholder="l('toolbar.searchPlaceholder')" :aria-label="l('toolbar.searchAria')" :value="searchText" @input="emit('update:search-text', ($event.target as HTMLInputElement).value)" />
        <button v-if="searchText" class="meta-toolbar__search-clear" :aria-label="l('toolbar.clearSearch')" @click="emit('update:search-text', '')">&times;</button>
      </div>
      <span v-if="totalRows !== undefined" class="meta-toolbar__row-count">{{ rowCount(totalRows, isZh) }}</span>
      <span class="meta-toolbar__divider" aria-hidden="true"></span>
      <!-- Row density (UI-P2-1c slice-2: migrated to shared MtMenu/MtMenuItem, built on MtPopover) -->
      <MtMenu>
        <template #trigger>
          <MtButton :title="l('toolbar.rowHeight')" :aria-label="l('toolbar.rowHeight')">
            <template #icon><el-icon><component :is="ICON.rowHeight" /></el-icon></template>
            {{ l('toolbar.rows') }}
          </MtButton>
        </template>
        <MtMenuItem
          v-for="d in DENSITIES"
          :key="d.value"
          class="meta-toolbar__density-item"
          :class="{ 'meta-toolbar__density-item--active': rowDensity === d.value }"
          :aria-current="rowDensity === d.value ? 'true' : undefined"
          @select="emit('set-row-density', d.value)"
        >
          <template #icon><el-icon v-if="rowDensity === d.value"><component :is="ICON.check" /></el-icon></template>
          {{ l(d.labelKey) }}
        </MtMenuItem>
      </MtMenu>
      <!-- UI-P2-1c: standalone action buttons (icon+label) migrated to shared MtButton (ghost). -->
      <MtButton :title="l('toolbar.autoFitColumns')" :aria-label="l('toolbar.autoFitColumns')" @click="emit('auto-fit-columns')">
        <template #icon><el-icon><component :is="ICON.fit" /></el-icon></template>
        {{ l('toolbar.fit') }}
      </MtButton>
      <MtButton :title="l('toolbar.print')" :aria-label="l('toolbar.printGrid')" @click="emit('print')">
        <template #icon><el-icon><component :is="ICON.print" /></el-icon></template>
        {{ l('toolbar.print') }}
      </MtButton>
      <MtButton v-if="canCreateRecord" :title="l('toolbar.importRecords')" :aria-label="l('toolbar.importRecords')" @click="emit('import')">
        <template #icon><el-icon><component :is="ICON.import" /></el-icon></template>
        {{ l('toolbar.import') }}
      </MtButton>
      <!-- Review round 2: in the sheet-switch stale window (`exportPending`) the pair stays MOUNTED but disabled, so an
           ordinary-to-ordinary switch does not unmount and remount it; it is enabled again once the new sheet's own
           capabilities arrive. -->
      <MtButton v-if="canExport && !exportClosedReason" :disabled="exportPending" :title="l('toolbar.exportCsv')" :aria-label="l('toolbar.exportCsv')" @click="emit('export-csv')">
        <template #icon><el-icon><component :is="ICON.export" /></el-icon></template>
        {{ l('toolbar.exportCsv') }}
      </MtButton>
      <MtButton v-if="canExport && !exportClosedReason" :disabled="exportPending" :title="l('toolbar.exportExcelXlsx')" :aria-label="l('toolbar.exportExcel')" @click="emit('export-xlsx')">
        <template #icon><el-icon><component :is="ICON.export" /></el-icon></template>
        {{ l('toolbar.exportXlsx') }}
      </MtButton>
      <!-- 备料分批拉取第一期 step 3: on a sheet the host closed for generic grid export the two export buttons stay
           visible but DISABLED, and the wrapper carries the reason (a disabled <button> shows no tooltip in every
           browser, so the title sits on the span). Native `disabled` means a click emits nothing. -->
      <span
        v-if="exportClosedReason"
        class="meta-toolbar__export-closed"
        data-testid="meta-toolbar-export-closed"
        :title="exportClosedReason"
      >
        <MtButton disabled :title="exportClosedReason" :aria-label="l('toolbar.exportCsv')" data-export-closed="csv" @click="emit('export-csv')">
          <template #icon><el-icon><component :is="ICON.export" /></el-icon></template>
          {{ l('toolbar.exportCsv') }}
        </MtButton>
        <MtButton disabled :title="exportClosedReason" :aria-label="l('toolbar.exportExcel')" data-export-closed="xlsx" @click="emit('export-xlsx')">
          <template #icon><el-icon><component :is="ICON.export" /></el-icon></template>
          {{ l('toolbar.exportXlsx') }}
        </MtButton>
      </span>
      <!-- UI-P2-1c: primary CTA migrated to shared MtButton variant="primary". -->
      <MtButton v-if="canCreateRecord && !createInFooter" variant="primary" @click="emit('add-record')">{{ l('toolbar.newRecord') }}</MtButton>
      <!-- 人工补充行 B3 (ADR §8 B3.3): on a registered project sheet in state `allowed` the same place holds
           「+ 新增人工补充行」 (`canCreateRecord` is off there, so never both). Focused by hand, since Safari does not
           focus a clicked button: the dialog gives the focus back to its opener. -->
      <MtButton v-if="manualRowCreate && !canCreateRecord && !createInFooter" variant="primary" data-testid="toolbar-add-manual-row" @click="($event.currentTarget as HTMLElement).focus(); emit('add-manual-row')">+ {{ manualRowLabel('entry.create', isZh) }}</MtButton>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, shallowRef, toRaw, useId, watch } from 'vue'
import { revealFocusedControl } from '../utils/reveal-focused-control'
import type { MetaField, RowDensity } from '../types'
import type { SortRule, FilterRule, FilterGroup, FilterConjunction } from '../composables/useMultitableGrid'
import { useLocale } from '../../composables/useLocale'
import MetaFilterConditionRow from './MetaFilterConditionRow.vue'
import MetaFilterGroup from './MetaFilterGroup.vue'
// UI-P2-1c: migrate standalone action buttons (undo/redo/fit/print/import/export/new-record) onto
// the shared UI primitives (multitable-ui-p2-structure-designlock-20260706.md §2 P2-1). Slice-2
// additionally migrates the row-density dropdown onto MtMenu/MtMenuItem (built on MtPopover), so
// its open/close + click-outside/Escape no longer need a hand-rolled `showDensityPanel` ref.
// Slice-3 migrates the hide-fields dropdown onto MtPopover directly (NOT MtMenu — it's a
// multi-toggle list, so selecting a row must not auto-close it). Slice-4 migrates the sort dropdown
// onto MtPopover the same way (NOT MtMenu — it's a complex add/remove/update/apply builder, so its
// panel content is preserved verbatim). Slice-5 migrates the filter dropdown the same way — the
// most complex builder (nested field/operator/value controls + recursive AND/OR condition groups
// via MetaFilterConditionRow/MetaFilterGroup), content preserved verbatim. The remaining dropdown
// trigger that opens a `.meta-toolbar__panel` (group) is NOT touched in this slice — deferred to a
// later slice.
import { MtButton, MtIconButton, MtMenu, MtMenuItem, MtPopover } from '../ui'
import { seedFilterCondition } from '../utils/filter-condition-seed'
import {
  metaCoreLabel,
  rowCount,
  type MetaCoreLabelKey,
} from '../utils/meta-core-labels'
import { manualRowLabel } from '../utils/manual-row-labels'
import { ElIcon } from 'element-plus'
import {
  Menu as IconFields,
  Sort as IconSort,
  Filter as IconFilter,
  Operation as IconGroup,
  RefreshLeft as IconUndo,
  RefreshRight as IconRedo,
  Search as IconSearch,
  Rank as IconRowHeight,
  ScaleToOriginal as IconFit,
  Printer as IconPrint,
  Upload as IconImport,
  Download as IconExport,
  Check as IconCheck,
} from '@element-plus/icons-vue'

// Reusable monochrome icon map for toolbar buttons (UI-P1 slice-1). Keyed by toolbar action so the
// template can reference `ICON.sort` etc. instead of scattering per-icon imports around the markup.
const ICON = {
  fields: IconFields,
  sort: IconSort,
  filter: IconFilter,
  group: IconGroup,
  undo: IconUndo,
  redo: IconRedo,
  search: IconSearch,
  rowHeight: IconRowHeight,
  fit: IconFit,
  print: IconPrint,
  import: IconImport,
  export: IconExport,
  check: IconCheck,
} as const

const props = withDefaults(defineProps<{
  fields: MetaField[]
  hiddenFieldIds: string[]
  sortRules: SortRule[]
  filterRules: FilterRule[]
  filterGroups?: FilterGroup[]
  filterConjunction: FilterConjunction
  canCreateRecord: boolean
  // 人工补充行 B3: true ⇒ the 「+ 新建记录」 place reads 「+ 新增人工补充行」 and emits `add-manual-row` (the workbench
  // passes it only in state `allowed` of a registered project sheet). Absent / false ⇒ unchanged.
  manualRowCreate?: boolean
  /** The grid's own footer carries the create entry, so the toolbar shows none (import keeps `canCreateRecord`). */
  createInFooter?: boolean
  canExport?: boolean
  // 备料分批拉取第一期 step 3: non-empty ⇒ the sheet's generic grid export is closed; the export buttons render
  // disabled with this reason. Absent / empty ⇒ unchanged (`canExport` alone decides, as before).
  exportClosedReason?: string | null
  // Review round 2: true while the capabilities shown belong to ANOTHER sheet (the workbench's sheet-switch window):
  // the export pair renders disabled, without any reason, until the active sheet's capabilities land.
  exportPending?: boolean
  canUndo: boolean
  canRedo: boolean
  // Nested / multi-level grouping: ordered group field ids (level 0 = outermost), 1..MAX_GROUP_LEVELS.
  groupFieldIds?: string[]
  searchText?: string
  totalRows?: number
  rowDensity?: RowDensity
  sortFilterDirty?: boolean
  // Slice 3: true only when personal views are enabled for the session AND the personal toggle is ON for
  // the active view — absent/false hides the action entirely (no request can ever originate from it).
  canResetToShared?: boolean
  // Owner decision 2026-12-24: non-empty ⇒ this member may not change the view's shared settings; the fields / sort /
  // filter / group panels render read-only under this text. Absent / empty ⇒ unchanged.
  viewSettingsLockedHint?: string | null
}>(), { filterGroups: () => [] })

const emit = defineEmits<{
  (e: 'toggle-field', fieldId: string): void
  (e: 'add-sort', rule: SortRule): void
  (e: 'remove-sort', fieldId: string, index: number): void
  (e: 'update-sort', index: number, rule: SortRule): void
  (e: 'add-filter', rule: FilterRule): void
  (e: 'update-filter', index: number, rule: FilterRule): void
  (e: 'remove-filter', index: number): void
  (e: 'add-filter-group', group: FilterGroup): void
  (e: 'update-filter-group', index: number, group: FilterGroup): void
  (e: 'remove-filter-group', index: number): void
  (e: 'clear-filters'): void
  (e: 'set-conjunction', conj: FilterConjunction): void
  (e: 'apply-sort-filter'): void
  (e: 'filterInvalid', value: boolean): void
  (e: 'add-record'): void
  (e: 'add-manual-row'): void
  (e: 'undo'): void
  (e: 'redo'): void
  (e: 'set-group-fields', fieldIds: string[]): void
  (e: 'export-csv'): void
  (e: 'export-xlsx'): void
  (e: 'import'): void
  (e: 'update:search-text', text: string): void
  (e: 'print'): void
  (e: 'set-row-density', density: RowDensity): void
  (e: 'auto-fit-columns'): void
  (e: 'reset-to-shared'): void
}>()

const { isZh } = useLocale()
const l = (key: MetaCoreLabelKey) => metaCoreLabel(key, isZh.value)
const resetToSharedLabel = computed(() => (isZh.value ? '恢复为共享视图' : 'Reset to shared'))
const lockablePanelTag = computed(() => (props.viewSettingsLockedHint ? 'fieldset' : 'div'))
const lockablePanelDisabled = computed(() => (props.viewSettingsLockedHint ? true : undefined))

const showFieldPicker = ref(false)
const showSortPanel = ref(false)
const showFilterPanel = ref(false)
const showGroupPanel = ref(false)
const DENSITIES: Array<{ value: RowDensity; labelKey: MetaCoreLabelKey }> = [
  { value: 'compact', labelKey: 'density.compact' },
  { value: 'normal', labelKey: 'density.normal' },
  { value: 'expanded', labelKey: 'density.expanded' },
]
const GROUPABLE_TYPES = new Set(['select', 'string', 'boolean', 'number', 'date'])
const MAX_GROUP_LEVELS = 3
const groupableFields = computed(() => props.fields.filter((f) => GROUPABLE_TYPES.has(f.type)))

// Active (resolved, in-order) group field ids — drops any id that no longer maps to a groupable field
// (e.g. field deleted/type-changed). This is the source the badge + level rows read.
const activeGroupFieldIds = computed(() =>
  (props.groupFieldIds ?? []).filter((id) => groupableFields.value.some((f) => f.id === id)),
)
// Level rows to render: every active level. When NOTHING is grouped yet, render ONE empty slot (value
// '') so the picker is usable from a blank state; deeper levels are added via the explicit "Add level"
// button. A level slot holds either a fieldId or '' (the empty/None level-0 starter).
const groupLevels = computed<string[]>(() =>
  activeGroupFieldIds.value.length > 0 ? activeGroupFieldIds.value : [''],
)
// A new level can be added when ≥1 level is filled, there's room, and an unused groupable field exists.
const canAddGroupLevel = computed(() =>
  activeGroupFieldIds.value.length > 0
  && activeGroupFieldIds.value.length < MAX_GROUP_LEVELS
  && activeGroupFieldIds.value.length < groupableFields.value.length,
)
// Options for a given level: groupable fields NOT already chosen at another level (so a field can't be
// used twice), but always include the field currently selected at THIS level.
function groupOptionsForLevel(levelIndex: number): MetaField[] {
  const usedElsewhere = new Set(activeGroupFieldIds.value.filter((_, i) => i !== levelIndex))
  return groupableFields.value.filter((f) => !usedElsewhere.has(f.id))
}
// Set/clear the field at a level. Empty value removes this level AND every deeper level (a parent can't
// be undefined while a child remains). Emits the full ordered, deduped array.
function onSetGroupLevel(levelIndex: number, fieldId: string) {
  const next = activeGroupFieldIds.value.slice()
  if (!fieldId) {
    next.splice(levelIndex) // drop this level and all below it
  } else {
    next[levelIndex] = fieldId
    // de-dup: if this field was used at a deeper level, that deeper slot is now invalid → truncate there
    for (let i = levelIndex + 1; i < next.length; i += 1) {
      if (next[i] === fieldId) { next.splice(i); break }
    }
  }
  emit('set-group-fields', dedupeGroupIds(next))
}
function onRemoveGroupLevel(levelIndex: number) {
  const next = activeGroupFieldIds.value.slice()
  next.splice(levelIndex, 1) // remove just this level; deeper levels shift up
  emit('set-group-fields', dedupeGroupIds(next))
}
function onAddGroupLevel() {
  const next = groupOptionsForLevel(activeGroupFieldIds.value.length)
  const first = next[0]
  if (first) emit('set-group-fields', dedupeGroupIds([...activeGroupFieldIds.value, first.id]))
}
function dedupeGroupIds(ids: string[]): string[] {
  const out: string[] = []
  for (const id of ids) {
    if (id && !out.includes(id)) out.push(id)
    if (out.length >= MAX_GROUP_LEVELS) break
  }
  return out
}
const hiddenCount = computed(() => props.hiddenFieldIds.length)
const applyButtonLabel = computed(() => props.sortFilterDirty
  ? metaCoreLabel('toolbar.applyFilterChanges', isZh.value)
  : metaCoreLabel('toolbar.applyFilters', isZh.value))
type ToolbarFilterNode = FilterRule | FilterGroup
type FilterDraftSnapshot = {
  kind: 'date' | 'range' | 'dateTime'
  value: string
  endValue?: string
  invalid: true
}
let filterDrafts = new WeakMap<FilterRule, FilterDraftSnapshot>()
function getFilterDraft(rule: FilterRule): FilterDraftSnapshot | undefined {
  return filterDrafts.get(toRaw(rule))
}
function onFilterDraft(rule: FilterRule, draft: FilterDraftSnapshot | undefined): void {
  if (draft) filterDrafts.set(toRaw(rule), draft)
  else filterDrafts.delete(toRaw(rule))
}

const filterNodeKeys = new WeakMap<ToolbarFilterNode, number>()
let nextFilterNodeKey = 0
function filterNodeKey(node: ToolbarFilterNode): number {
  const raw = toRaw(node)
  let key = filterNodeKeys.get(raw)
  if (key === undefined) {
    key = ++nextFilterNodeKey
    filterNodeKeys.set(raw, key)
  }
  return key
}
function transferFilterNodeKey(previous: ToolbarFilterNode, node: ToolbarFilterNode): void {
  filterNodeKeys.set(toRaw(node), filterNodeKey(previous))
}

const filterErrorId = `${useId()}-filter-invalid`
const invalidFilterNodes = shallowRef(new Map<FilterRule | FilterGroup, boolean>())
const filterHasInvalid = computed(() => [...props.filterRules, ...props.filterGroups]
  .some((node) => invalidFilterNodes.value.get(toRaw(node)) === true))
watch(filterHasInvalid, (value) => emit('filterInvalid', value), { immediate: true, flush: 'sync' })

function onNodeInvalid(node: FilterRule | FilterGroup, value: boolean): void {
  const raw = toRaw(node)
  const next = new Map(invalidFilterNodes.value)
  if (value) next.set(raw, true)
  else next.delete(raw)
  if (!value && 'fieldId' in node) filterDrafts.delete(toRaw(node))
  invalidFilterNodes.value = next
}
function transferInvalid(previous: FilterRule | FilterGroup, node: FilterRule | FilterGroup): void {
  const wasInvalid = invalidFilterNodes.value.get(toRaw(previous)) === true
  onNodeInvalid(previous, false)
  if (wasInvalid) onNodeInvalid(node, true)
}
function onFilterUpdate(index: number, rule: FilterRule): void {
  transferFilterNodeKey(props.filterRules[index], rule)
  transferInvalid(props.filterRules[index], rule)
  filterDrafts.delete(toRaw(rule))
  emit('update-filter', index, rule)
}
function onFilterGroupUpdate(index: number, group: FilterGroup): void {
  transferFilterNodeKey(props.filterGroups[index], group)
  transferInvalid(props.filterGroups[index], group)
  emit('update-filter-group', index, group)
}
function onFilterRemove(index: number): void {
  filterDrafts.delete(toRaw(props.filterRules[index]))
  onNodeInvalid(props.filterRules[index], false)
  emit('remove-filter', index)
}
function onFilterGroupRemove(index: number): void {
  onNodeInvalid(props.filterGroups[index], false)
  emit('remove-filter-group', index)
}
function clearFilters(): void {
  filterDrafts = new WeakMap()
  invalidFilterNodes.value = new Map()
  emit('clear-filters')
}
function applySortFilter(): void {
  if (filterHasInvalid.value) return
  emit('apply-sort-filter')
}

const isSorted = (fieldId: string) => props.sortRules.some((rule) => rule.fieldId === fieldId)
const nextSortField = computed(() => props.fields.find((field) => !isSorted(field.id)))
function onSortFieldChange(idx: number, fieldId: string) { emit('update-sort', idx, { ...props.sortRules[idx], fieldId }) }
function onSortDirChange(idx: number, direction: 'asc'|'desc') { emit('update-sort', idx, { ...props.sortRules[idx], direction }) }
function onAddFilter() {
  if (!props.fields.length) return
  emit('add-filter', seedFilterCondition(props.fields[0]))
}
function onAddFilterGroup() {
  if (!props.fields.length) return
  // A new root condition group seeded with one condition (and its own AND conjunction).
  emit('add-filter-group', { conjunction: 'and', conditions: [seedFilterCondition(props.fields[0])] })
}
</script>

<style scoped>
.meta-toolbar { display: flex; flex-wrap: wrap; gap: 6px; justify-content: space-between; align-items: center; padding: 6px 12px; border-bottom: 1px solid var(--ms-border-light, #e7e8ec); background: var(--ms-bg-card, #fff); }
.meta-toolbar__left { display: flex; flex-wrap: wrap; min-width: 0; max-width: 100%; gap: 2px; align-items: center; }
/* Only compact the four view controls when a visible action also needs room. */
@media (max-width: 440px) {
  .meta-toolbar__left:has(> .meta-toolbar__view-action) > :deep(.mt-popover__trigger > .mt-button) {
    padding-inline: clamp(3px, 5vw - 12px, 10px);
  }
}
.meta-toolbar__right { display: flex; flex-wrap: wrap; min-width: 0; max-width: 100%; gap: 4px; align-items: center; }
.meta-toolbar__export-closed { display: inline-flex; gap: 4px; align-items: center; cursor: not-allowed; }
.meta-toolbar__divider { display: inline-block; width: 1px; align-self: stretch; margin: 4px 6px; background: var(--ms-border-light, #e7e8ec); flex-shrink: 0; }
.meta-toolbar__btn {
  display: inline-flex; align-items: center; gap: 4px; height: var(--ms-control-height, 32px); box-sizing: border-box;
  padding: 0 10px; font-size: 13px; border: 1px solid transparent; border-radius: var(--ms-radius-sm, 6px);
  background: transparent; cursor: pointer; color: var(--ms-text-2, #646a73);
}
.meta-toolbar__btn:hover:not(:disabled) { background: var(--ms-bg-page, #f5f6f8); color: var(--ms-text-1, #1f2329); }
.meta-toolbar__btn:disabled { opacity: 0.35; cursor: not-allowed; }
.meta-toolbar__btn--primary { background: var(--ms-color-primary, #245bdb); color: #fff; border-color: var(--ms-color-primary, #245bdb); }
.meta-toolbar__btn--primary:hover:not(:disabled) { background: var(--el-color-primary-dark-2, #1e4fc0); color: #fff; }
.meta-toolbar__btn--reset-personal { color: #067647; border-color: #6ce9a6; background: #ecfdf3; }
.meta-toolbar__btn--reset-personal:hover { background: #d1fadf; }
.meta-toolbar__btn-icon { font-size: 15px; color: currentColor; }
.meta-toolbar__badge { font-size: 10px; background: var(--ms-color-primary, #245bdb); color: #fff; padding: 0 5px; border-radius: 8px; min-width: 16px; text-align: center; }
.meta-toolbar__dropdown { position: relative; }
.meta-toolbar__panel { position: absolute; top: 100%; left: 0; z-index: 20; min-width: 200px; background: var(--ms-bg-card, #fff); border: 1px solid var(--ms-border-light, #e7e8ec); border-radius: var(--ms-radius-sm, 6px); box-shadow: var(--ms-shadow-pop, 0 4px 12px rgba(0,0,0,.1)); padding: 8px; margin-top: 4px; }
.meta-toolbar__panel--filter { min-width: 420px; }
/* Hide-fields panel (UI-P2-1c slice-3): hosted inside MtPopover's own `.mt-popover` surface (which
   only pads top/bottom), so this class supplies the horizontal breathing room the old
   `.meta-toolbar__panel { padding: 8px }` gave the toggle rows — same 8px, all sides.
   Viewport cap: computePosition clamps the teleported border box with an 8px inset. Popover chrome
   is padding 4+4 and border 1+1 vertical, border 1+1 horizontal, so this inner box stays within
   100vh-18px / 100vw-10px. Both axes scroll; each name stays one line (no wrap, no ellipsis). */
.meta-toolbar__field-panel { padding: var(--ms-space-2); min-width: 200px; max-width: calc(100vw - 10px); max-height: calc(100vh - 18px); box-sizing: border-box; overflow: auto; }
.meta-toolbar__field-toggle { display: flex; align-items: center; gap: 8px; padding: 4px 0; font-size: 13px; cursor: pointer; width: max-content; min-width: 100%; white-space: nowrap; }
/* Sort builder panel (UI-P2-1c slice-4): same rationale as the hide-fields panel above — hosted
   inside MtPopover's own `.mt-popover` surface (which only pads top/bottom), so this class supplies
   the horizontal breathing room the old `.meta-toolbar__panel { padding: 8px }` gave the rows. */
.meta-toolbar__sort-panel { padding: var(--ms-space-2); min-width: 200px; box-sizing: border-box; }
/* Filter builder panel (UI-P2-1c slice-5): same rationale as the hide-fields/sort panels above —
   hosted inside MtPopover's own `.mt-popover` surface (which only pads top/bottom), so this class
   supplies the horizontal breathing room the old `.meta-toolbar__panel { padding: 8px }` gave the
   builder rows. Combined with the pre-existing `.meta-toolbar__panel--filter` class (kept for its
   `min-width: 420px`, and so it stays a stable selector for the filter-builder tests). */
.meta-toolbar__filter-panel { padding: var(--ms-space-2); box-sizing: border-box; }
.meta-toolbar__group-panel { padding: var(--ms-space-2); box-sizing: border-box; }
.meta-toolbar__sort-rule, .meta-toolbar__filter-rule { display: flex; gap: 4px; margin-bottom: 4px; align-items: center; }
.meta-toolbar__sort-rule select, .meta-toolbar__filter-rule select { padding: 2px 6px; font-size: 12px; border: 1px solid #ddd; border-radius: 3px; }
.meta-toolbar__filter-value { flex: 1; min-width: 80px; padding: 2px 6px; font-size: 12px; border: 1px solid #ddd; border-radius: 3px; }
.meta-toolbar__filter-empty-hint { flex: 1; min-width: 80px; color: #999; font-size: 12px; }
.meta-toolbar__conjunction { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #666; margin-bottom: 6px; }
.meta-toolbar__conjunction select { padding: 2px 6px; font-size: 12px; border: 1px solid #ddd; border-radius: 3px; }
.meta-toolbar__filter-actions { display: flex; gap: 12px; margin-top: 4px; }
.meta-toolbar__remove { border: none; background: none; color: #999; cursor: pointer; font-size: 16px; }
.meta-toolbar__remove:hover { color: #f56c6c; }
.meta-toolbar__add { border: none; background: none; color: #409eff; cursor: pointer; font-size: 12px; padding: 4px 0; }
.meta-toolbar__add:hover { text-decoration: underline; }
.meta-toolbar__add--danger { color: #f56c6c; }
.meta-toolbar__apply { display: block; width: 100%; margin-top: 8px; padding: 5px 0; background: var(--ms-color-primary, #245bdb); color: #fff; border: none; border-radius: var(--ms-radius-sm, 6px); font-size: 12px; cursor: pointer; }
.meta-toolbar__apply:hover { background: var(--el-color-primary-dark-2, #1e4fc0); }
.meta-toolbar__apply:disabled { cursor: not-allowed; opacity: 0.55; }
.meta-toolbar__filter-invalid { margin: 8px 0 0; color: var(--ms-color-danger, #d92d20); font-size: 12px; }
.meta-toolbar__apply-hint { margin: 6px 0 0; color: #777; font-size: 11px; }
/* A locked panel is a <fieldset>: drop the element's own frame, the panel classes keep padding and width. */
fieldset.meta-toolbar__field-panel, fieldset.meta-toolbar__sort-panel, fieldset.meta-toolbar__filter-panel, fieldset.meta-toolbar__group-panel { border: 0; margin: 0; }
/* Without pointer events a disabled button also keeps its hover colours off; the cursor then comes from the panel. */
fieldset:disabled, fieldset:disabled .meta-toolbar__field-toggle { cursor: not-allowed; }
fieldset:disabled :deep(button) { opacity: 0.45; pointer-events: none; }
.meta-toolbar__locked-hint { margin: 0 0 6px; max-width: 320px; color: #8a5a00; font-size: 12px; line-height: 1.4; white-space: normal; }
.meta-toolbar__group-none { color: #999; }
.meta-toolbar__field-type { font-size: 10px; color: #aaa; margin-left: auto; }
.meta-toolbar__panel--group { min-width: 260px; }
.meta-toolbar__group-level { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
.meta-toolbar__group-level-prefix { font-size: 12px; color: #666; min-width: 56px; }
.meta-toolbar__group-select { flex: 1; padding: 2px 6px; font-size: 12px; border: 1px solid #ddd; border-radius: 3px; }
.meta-toolbar__group-remove { border: none; background: none; color: #999; cursor: pointer; font-size: 16px; line-height: 1; }
.meta-toolbar__group-remove:hover { color: #f56c6c; }
.meta-toolbar__group-add { border: none; background: none; color: #409eff; cursor: pointer; font-size: 12px; padding: 4px 0; }
.meta-toolbar__group-add:hover { text-decoration: underline; }
.meta-toolbar__search { display: flex; align-items: center; gap: 4px; height: var(--ms-control-height, 32px); box-sizing: border-box; border: 1px solid var(--ms-border-light, #e7e8ec); border-radius: var(--ms-radius-sm, 6px); padding: 0 8px; background: var(--ms-bg-page, #f5f6f8); transition: border-color 0.2s, background 0.2s; }
.meta-toolbar__search:focus-within { border-color: var(--ms-color-primary, #245bdb); background: var(--ms-bg-card, #fff); }
.meta-toolbar__search--active { border-color: var(--ms-color-primary, #245bdb); background: var(--el-color-primary-light-9, #eef3ff); }
.meta-toolbar__search-icon { font-size: 12px; opacity: 0.5; }
.meta-toolbar__search-input { border: none; outline: none; font-size: 12px; width: 140px; background: transparent; color: #333; }
.meta-toolbar__search-input::placeholder { color: #bbb; }
.meta-toolbar__search-clear { border: none; background: none; color: #999; cursor: pointer; font-size: 14px; padding: 0 2px; line-height: 1; }
.meta-toolbar__search-clear:hover { color: #f56c6c; }
.meta-toolbar__row-count { font-size: 11px; color: #999; white-space: nowrap; }
/* Row-density menu (UI-P2-1c slice-2): current selection indicator, replaces the old radio `checked`. */
.meta-toolbar__density-item--active { color: var(--ms-color-primary); font-weight: 600; }
@media screen and (orientation: landscape) and (max-width: 1024px) and (max-height: 480px) {
  .meta-toolbar {
    padding-block: 2px;
    flex-wrap: nowrap;
    overflow-x: auto;
  }

  .meta-toolbar__left,
  .meta-toolbar__right {
    flex: none;
    flex-wrap: nowrap;
    max-width: none;
  }
}
@media print { .meta-toolbar { display: none !important; } }
</style>
