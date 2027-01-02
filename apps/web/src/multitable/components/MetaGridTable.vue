<template>
  <div ref="gridRoot" class="meta-grid" :class="[rowDensity ? `meta-grid--${rowDensity}` : '']" tabindex="0" role="grid" :aria-label="l('grid.aria')" @keydown="onKeydown" @paste="onGridPaste" @focusout="onGridFocusOut">
    <MetaGridRangeToolbar v-if="range.enabled.value" v-model:mode="range.mode.value" :busy="range.busy.value" :selected="!!range.selection.value && !editCell" :status="range.status.value" :zh="isZh" :has-demand-dates="!!effectiveDemandDates" @copy="range.copy" @paste="onRangePaste" />
    <div v-if="enableMultiSelect && selectedIds.size > 0" class="meta-grid__bulk-bar">
      <span class="meta-grid__bulk-count">{{ selectedCount(selectedIds.size, isZh) }}</span>
      <button v-if="canBulkEdit" class="meta-grid__bulk-btn" :aria-label="l('grid.setFieldAria')" @click="onBulkEdit('set')">{{ l('grid.setField') }}</button>
      <button v-if="canBulkEdit" class="meta-grid__bulk-btn" :aria-label="l('grid.clearFieldAria')" @click="onBulkEdit('clear')">{{ l('grid.clearField') }}</button>
      <button v-if="canBulkRestore" class="meta-grid__bulk-btn" :aria-label="l('grid.batchRestoreAria')" data-test="grid-bulk-restore" @click="onBulkRestore">{{ l('grid.batchRestore') }}</button>
      <button v-if="canDelete && !bulkDeleteOnlyPlmRows" class="meta-grid__bulk-btn meta-grid__bulk-btn--danger" :aria-label="l('grid.deleteSelectedAria')" @click="onBulkDelete">{{ l('grid.deleteSelected') }}</button>
      <!-- R-66: selected PLM rows (rowActions.deleteBlockedReason) are skipped by the bulk delete; say why. When the
           selection holds ONLY such rows (no deletable row) the delete button is hidden. Other selections unchanged. -->
      <span v-if="canDelete && selectedPlmBlockedCount > 0" class="meta-grid__bulk-reason" data-testid="grid-bulk-delete-plm-skipped" role="status">{{ plmRowDeleteBlockedReason }}</span>
      <button class="meta-grid__bulk-btn" :aria-label="l('grid.clearSelection')" @click="selectedIds = new Set(); emit('selection-change', [])">{{ l('grid.clear') }}</button>
    </div>
    <div ref="tableWrap" class="meta-grid__table-wrap">
      <table class="meta-grid__table">
        <thead>
          <tr>
            <th v-if="enableMultiSelect" class="meta-grid__check-col">
              <input type="checkbox" :checked="allSelected" @change="toggleSelectAll" />
            </th>
            <th class="meta-grid__row-num" :style="{ left: `${rowNumLeft}px` }">#</th>
            <MetaFieldHeader
              v-for="(field, fi) in visibleFields"
              :key="field.id"
              :field="field"
              :sort-direction="getSortDir(field.id)"
              :sortable="isSortable(field) && !sortLocked"
              :freeze-locked-hint="viewSettingsLockedHint"
              :analysis-only="analysisOnly"
              :width="columnWidths?.[field.id]"
              :frozen="isFrozen(fi)"
              :frozen-left="isFrozen(fi) ? frozenLeft(fi) : null"
              @toggle-sort="emit('toggle-sort', field.id)"
              @resize="(fid, w) => emit('resize-column', fid, w)"
              @reorder="(from, to) => emit('reorder-field', from, to)"
              @toggle-freeze="onToggleFreeze(fi)"
            />
          </tr>
        </thead>
        <tbody v-if="groupedRows">
          <tr v-if="topSpacerHeight > 0" class="meta-grid__spacer" aria-hidden="true" data-test="grid-top-spacer">
            <td :colspan="colSpan" :style="{ height: `${topSpacerHeight}px`, padding: '0', border: 'none' }"></td>
          </tr>
          <template v-for="item in windowedGroupRenderItems" :key="item.kind + ':' + (item.kind === 'data' ? item.row.id : item.path + ':' + item.kind)">
            <!-- Nested group header: one per level, indented by depth, per-level collapse toggle -->
            <tr v-if="item.kind === 'header'" class="meta-grid__group-header" :class="`meta-grid__group-header--l${item.level}`" data-test="group-header" :data-group-path="item.path" :data-group-level="item.level" @click="toggleGroup(item.path)">
              <td :colspan="colSpan">
                <span class="meta-grid__group-indent" :style="{ paddingLeft: `${item.level * 18}px` }">
                  <span class="meta-grid__group-toggle">{{ item.collapsed ? '&#x25B6;' : '&#x25BC;' }}</span>
                  <span class="meta-grid__group-label">{{ item.label }}</span>
                  <span class="meta-grid__group-count">({{ item.count }})</span>
                </span>
              </td>
            </tr>
            <!-- Leaf-level data row -->
            <tr
              v-else-if="item.kind === 'data'"
              :key="item.row.id"
              role="row"
              :aria-selected="item.row.id === selectedRecordId || undefined"
              class="meta-grid__row"
              :class="{ 'meta-grid__row--selected': item.row.id === selectedRecordId, 'meta-grid__row--menu': contextMenu?.recordId === item.row.id && contextMenu.fieldId === undefined, 'meta-grid__row--focused': focusRow === item.navIndex }"
              :style="rowStyle(item.row.id)"
              @click="emit('select-record', item.row.id)"
            >
              <td v-if="enableMultiSelect" class="meta-grid__check-col" @click.stop @contextmenu="onRowContext($event, item.row.id)">
                <input type="checkbox" :checked="selectedIds.has(item.row.id)" :disabled="!rowAllowsAnyBulkAction(item.row.id)" @auxclick.prevent @change="toggleSelectRow(item.row.id)" />
              </td>
              <td
                class="meta-grid__row-num"
                :style="{ left: `${rowNumLeft}px` }"
                @click="onRowNumberClick"
                @contextmenu="onRowContext($event, item.row.id)"
              >
                <span>{{ startIndex + item.navIndex + 1 }}</span>
                <span
                  v-if="isManualSupplementRow(item.row.id)"
                  class="meta-grid__manual-row-tag"
                  data-test="row-manual-supplement-tag"
                  :title="manualRowLabel('tag.manualTitle', isZh)"
                >{{ manualRowLabel('tag.manual', isZh) }}</span>
                <button
                  v-if="!analysisOnly"
                  type="button"
                  class="meta-grid__open-record-btn"
                  data-test="grid-open-record"
                  :aria-label="l('grid.openRecord')"
                  :title="l('grid.openRecord')"
                  @click.stop="emit('expand-record', item.row.id)"
                >&#x2197;</button>
                <button
                  v-if="resolveRowActions(item.row.id).canComment"
                  type="button"
                  class="meta-grid__comment-action"
                  :class="rowCommentActionClass(item.row.id)"
                  :aria-label="commentForRow(startIndex + item.navIndex + 1, isZh)"
                  @click.stop="emit('open-comments', item.row.id)"
                  @keydown="onRowCommentKeydown($event, item.row.id)"
                >
                  <MetaCommentAffordance :state="rowCommentAffordance(item.row.id)" />
                </button>
              </td>
              <td
                v-for="(field, ci) in visibleFields"
                :key="field.id"
                role="gridcell"
                :data-ri="item.navIndex"
                :data-ci="ci"
                :aria-label="field.name"
                class="meta-grid__cell"
                :class="{ 'meta-grid__cell--range': range.selected(item.navIndex, ci), 'meta-grid__cell--range-preview': range.previewed(item.navIndex, ci), 'meta-grid__cell--editing': isEditing(item.row.id, field.id), 'meta-grid__cell--readonly': !isEditable(item.row.id, field), 'meta-grid__cell--focused': focusRow === item.navIndex && focusCol === ci, 'meta-grid__cell--scale-fill': cellHasScaleFill(item.row.id, field.id), 'meta-grid__cell--remote-cursor': hasRemoteCursor(item.row.id, field.id) }"
                :data-range-row="range.enabled.value ? item.navIndex : undefined"
                :data-range-col="range.enabled.value ? ci : undefined"
                :aria-selected="range.enabled.value ? range.selected(item.navIndex, ci) : undefined"
                :style="cellStyle(item.row.id, field.id, ci)"
                @mousedown="range.pointerDown($event, item.navIndex, ci)"
                @contextmenu="onCellContext($event, item.row.id, field.id)"
                @mouseenter="range.pointerEnter(item.navIndex, ci)"
                @dblclick="startEdit(item.row, field)"
                @click.stop="onCellClick(item.navIndex, ci, item.row.id)"
              >
                <button v-if="range.handleAt(item.navIndex, ci)" class="meta-grid__fill-handle" data-test="range-fill-handle" :aria-label="isZh ? '拖动填充选区' : 'Drag to fill range'" @mousedown.stop="range.startFill" @click.stop @dblclick.stop />
                <span
                  v-if="!isEditing(item.row.id, field.id) && cellScaleIcon(item.row.id, field.id)"
                  class="meta-grid__cell-scale-icon"
                  data-test="cell-scale-icon"
                  :style="{ color: cellScaleIcon(item.row.id, field.id)!.color }"
                >{{ cellScaleIcon(item.row.id, field.id)!.glyph }}</span>
                <MetaCellEditor
                  v-if="isEditing(item.row.id, field.id)"
                  :field="field"
                  :model-value="editCell!.value"
                  :upload-fn="props.uploadFn"
                  :delete-attachment-fn="props.deleteAttachmentFn"
                  :attachment-summaries="props.attachmentSummaries?.[item.row.id]?.[field.id]"
                  :upload-context="{ recordId: item.row.id, fieldId: field.id }"
                  :ai-run-state="aiRunState"
                  :mention-suggestions="props.mentionSuggestions"
                  :mention-search="props.mentionSearch"
                  :host-commit-policy="'grid'"
                  @update:model-value="editCell!.value = $event"
                  @confirm="onEditorConfirm"
                  @blur-commit="onEditorBlurCommit"
                  @tab-commit="onEditorTabCommit"
                  @update:invalid-draft="editorInvalidDraft = $event"
                  @cancel="cancelEdit"
                  @open-link-picker="openLinkPickerFromCell(item.row.id, field)"
                  @open-person-picker="openPersonPickerFromCell(item.row.id, field)"
                  @ai-run="onAiRunFromCell(item.row.id, field)"
                />
                <MetaCellRenderer
                  v-else
                  :field="field"
                  :value="cellDisplayValue(item.row, field.id)"
                  :link-summaries="props.linkSummaries?.[item.row.id]?.[field.id]"
                  :person-summaries="props.personSummaries?.[item.row.id]?.[field.id]"
                  :attachment-summaries="props.attachmentSummaries?.[item.row.id]?.[field.id]"
                  :button-pending="isButtonPending(item.row.id, field.id)"
                  :fetch-record="props.fetchRecord"
                  @run="emit('run-button', { recordId: item.row.id, field })"
                />
                <small
                  v-if="!isEditing(item.row.id, field.id) && demandDateFor(item.row.id, field.id)"
                  class="meta-grid__demand-date-source"
                >{{ demandDateSource(item.row.id, field.id) }}</small>
                <button
                  v-if="resolveRowActions(item.row.id).canComment && focusRow === item.navIndex && focusCol === ci"
                  type="button"
                  class="meta-grid__field-comment-action"
                  :class="fieldCommentActionClass(item.row.id, field.id)"
                  :aria-label="commentForField(field.name, isZh)"
                  @click.stop="emit('open-field-comments', { recordId: item.row.id, fieldId: field.id })"
                  @keydown="onFieldCommentKeydown($event, item.row.id, field.id)"
                >
                  <MetaCommentAffordance :state="fieldCommentAffordance(item.row.id, field.id)" />
                </button>
              </td>
            </tr>
            <!-- Per-level subtotal row (leaf + each ancestor); value from server tree by composite path -->
            <tr v-else-if="item.kind === 'subtotal' && hasGroupSubtotals" class="meta-grid__group-subtotal" :class="`meta-grid__group-subtotal--l${item.level}`" data-test="group-subtotal" :data-group-path="item.path" :data-group-level="item.level">
              <td v-if="enableMultiSelect" class="meta-grid__check-col" :style="{ left: '0px' }"></td>
              <td class="meta-grid__row-num" :style="{ left: `${rowNumLeft}px` }">Σ</td>
              <td
                v-for="(field, fi) in visibleFields"
                :key="field.id"
                class="meta-grid__foot-cell meta-grid__group-subtotal-cell"
                :style="isFrozen(fi) ? { position: 'sticky', left: `${frozenLeft(fi)}px`, zIndex: '1', background: '#fcfcfd' } : undefined"
              >
                <span class="meta-grid__foot-value">{{ groupAggValueDisplay(item.path, field.id) }}</span>
              </td>
            </tr>
          </template>
          <tr v-if="bottomSpacerHeight > 0" class="meta-grid__spacer" aria-hidden="true" data-test="grid-bottom-spacer">
            <td :colspan="colSpan" :style="{ height: `${bottomSpacerHeight}px`, padding: '0', border: 'none' }"></td>
          </tr>
          <tr v-if="!rows.length && !loading">
            <td :colspan="colSpan" class="meta-grid__empty">
              <div v-if="manualRowsOnly" class="meta-grid__empty-title" role="status" data-testid="grid-manual-rows-empty">
                {{ manualRowLabel(manualRowFilterError ? 'filter.failed' : 'filter.empty', isZh) }}
              </div>
              <template v-else>
                <div class="meta-grid__empty-icon">&#x1F4CB;</div>
                <div class="meta-grid__empty-title">{{ l('grid.noRecordsTitle') }}</div>
                <div v-if="showFooterAdd || mayAddManualRow" class="meta-grid__empty-hint">{{ l('grid.noRecordsHintPrefix') }} <strong>{{ mayAddManualRow ? `+ ${manualRowLabel('entry.create', isZh)}` : l('grid.noRecordsHintAction') }}</strong> {{ l('grid.noRecordsHintSuffix') }}</div>
              </template>
            </td>
          </tr>
        </tbody>
        <tbody v-else>
          <!-- #5863c: frozen rows (always mounted) + the A1 virtualization top spacer are both items in
               flatRenderItems, IN ORDER, so the spacer's flow position always comes AFTER the frozen
               prefix (never pushes it down) — see flatRenderItems' own comment. -->
          <template v-for="item in flatRenderItems" :key="item.kind === 'spacer' ? `spacer:${item.position}` : item.row.id">
          <!-- A1 virtualization top spacer: reserves the height of rows scrolled above the window so the
               scrollbar + row positions match a fully-rendered table. -->
          <tr v-if="item.kind === 'spacer'" class="meta-grid__spacer" aria-hidden="true" :data-test="`grid-${item.position}-spacer`">
            <td :colspan="colSpan" :style="{ height: `${item.height}px`, padding: '0', border: 'none' }"></td>
          </tr>
          <!-- Alias-destructure `item` back to `row`/`ri` (single-element v-for) so the row markup below
               is untouched from before the flatRenderItems refactor. Two independent v-if (not v-if/
               v-else) since v-else can't safely combine with a v-for on the same template element. -->
          <template v-if="item.kind === 'row'" v-for="{ row, index: ri } in [item]" :key="row.id">
            <tr
              role="row"
              :aria-selected="row.id === selectedRecordId || undefined"
              class="meta-grid__row"
              :class="{ 'meta-grid__row--selected': row.id === selectedRecordId, 'meta-grid__row--menu': contextMenu?.recordId === row.id && contextMenu.fieldId === undefined, 'meta-grid__row--focused': focusRow === ri, 'meta-grid__row--frozen-top': isFrozenRow(ri) }"
              :style="rowStyle(row.id)"
              @click="emit('select-record', row.id)"
            >
              <td v-if="enableMultiSelect" class="meta-grid__check-col" :style="isFrozenRow(ri) ? { position: 'sticky', top: `${frozenRowTop(ri)}px`, zIndex: '3' } : undefined" @click.stop @contextmenu="onRowContext($event, row.id)">
                <input type="checkbox" :checked="selectedIds.has(row.id)" :disabled="!rowAllowsAnyBulkAction(row.id)" @auxclick.prevent @change="toggleSelectRow(row.id)" />
              </td>
              <td
                class="meta-grid__row-num"
                :style="isFrozenRow(ri) ? { left: `${rowNumLeft}px`, position: 'sticky', top: `${frozenRowTop(ri)}px`, zIndex: '3' } : { left: `${rowNumLeft}px` }"
                @click="onRowNumberClick"
                @contextmenu="onRowContext($event, row.id)"
              >
                <button class="meta-grid__expand-btn" :class="{ 'meta-grid__expand-btn--open': expandedRowIds.has(row.id) }" :aria-label="expandedRowIds.has(row.id) ? l('grid.collapseRow') : l('grid.expandRow')" @click.stop="toggleRowExpand(row.id)">&#x25B6;</button>
                <button
                  v-if="!analysisOnly"
                  type="button"
                  class="meta-grid__open-record-btn"
                  data-test="grid-open-record"
                  :aria-label="l('grid.openRecord')"
                  :title="l('grid.openRecord')"
                  @click.stop="emit('expand-record', row.id)"
                >&#x2197;</button>
                <span>{{ startIndex + ri + 1 }}</span>
                <span
                  v-if="isManualSupplementRow(row.id)"
                  class="meta-grid__manual-row-tag"
                  data-test="row-manual-supplement-tag"
                  :title="manualRowLabel('tag.manualTitle', isZh)"
                >{{ manualRowLabel('tag.manual', isZh) }}</span>
                <span
                  v-if="isRowLocked(row.id)"
                  class="meta-grid__lock-indicator"
                  :title="l('grid.lockedIndicator')"
                  :aria-label="l('grid.lockedIndicator')"
                  data-test="row-lock-indicator"
                >&#x1F512;</span>
                <button
                  v-if="canShowLockAction(row.id)"
                  type="button"
                  class="meta-grid__lock-action"
                  :aria-label="isRowLocked(row.id) ? l('grid.unlockRow') : l('grid.lockRow')"
                  :title="isRowLocked(row.id) ? l('grid.unlockRow') : l('grid.lockRow')"
                  data-test="row-lock-action"
                  @click.stop="emit('toggle-lock', { recordId: row.id, locked: !isRowLocked(row.id) })"
                >{{ isRowLocked(row.id) ? '🔓' : '🔒' }}</button>
                <button
                  v-if="resolveRowActions(row.id).canComment"
                  type="button"
                  class="meta-grid__comment-action"
                  :class="rowCommentActionClass(row.id)"
                  :aria-label="commentForRow(startIndex + ri + 1, isZh)"
                  @click.stop="emit('open-comments', row.id)"
                  @keydown="onRowCommentKeydown($event, row.id)"
                >
                  <MetaCommentAffordance :state="rowCommentAffordance(row.id)" />
                </button>
                <!-- #5863c: row-freeze pin, mirrors MetaFieldHeader's column-freeze pin. Toggling on row k
                     sets frozenTopRowCount = k+1 (capped); toggling the current boundary row unfreezes. -->
                <button
                  type="button"
                  class="meta-grid__row-pin"
                  :class="{ 'meta-grid__row-pin--on': isFrozenRow(ri) }"
                  data-test="grid-freeze-row"
                  :aria-label="frozenTopRowsCountEffective === ri + 1 ? l('grid.unfreezeRows') : l('grid.freezeUpToRow')"
                  :title="viewSettingsLockedHint || (frozenTopRowsCountEffective === ri + 1 ? l('grid.unfreezeRows') : l('grid.freezeUpToRow'))"
                  :disabled="!!viewSettingsLockedHint"
                  @click.stop="onToggleFreezeRows(ri)"
                  @mousedown.stop
                >&#x1F4CC;</button>
              </td>
              <td
                v-for="(field, ci) in visibleFields"
                :key="field.id"
                role="gridcell"
                :data-ri="ri"
                :data-ci="ci"
                :aria-label="field.name"
                class="meta-grid__cell"
                :class="{ 'meta-grid__cell--range': range.selected(ri, ci), 'meta-grid__cell--range-preview': range.previewed(ri, ci), 'meta-grid__cell--editing': isEditing(row.id, field.id), 'meta-grid__cell--readonly': !isEditable(row.id, field), 'meta-grid__cell--focused': focusRow === ri && focusCol === ci, 'meta-grid__cell--scale-fill': cellHasScaleFill(row.id, field.id), 'meta-grid__cell--remote-cursor': hasRemoteCursor(row.id, field.id) }"
                :data-range-row="range.enabled.value ? ri : undefined"
                :data-range-col="range.enabled.value ? ci : undefined"
                :aria-selected="range.enabled.value ? range.selected(ri, ci) : undefined"
                :style="cellStyle(row.id, field.id, ci, ri)"
                @mousedown="range.pointerDown($event, ri, ci)"
                @contextmenu="onCellContext($event, row.id, field.id)"
                @mouseenter="range.pointerEnter(ri, ci)"
                @dblclick="startEdit(row, field)"
                @click.stop="onCellClick(ri, ci, row.id)"
              >
                <button v-if="range.handleAt(ri, ci)" class="meta-grid__fill-handle" data-test="range-fill-handle" :aria-label="isZh ? '拖动填充选区' : 'Drag to fill range'" @mousedown.stop="range.startFill" @click.stop @dblclick.stop />
                <span
                  v-if="!isEditing(row.id, field.id) && cellScaleIcon(row.id, field.id)"
                  class="meta-grid__cell-scale-icon"
                  data-test="cell-scale-icon"
                  :style="{ color: cellScaleIcon(row.id, field.id)!.color }"
                >{{ cellScaleIcon(row.id, field.id)!.glyph }}</span>
                <MetaCellEditor
                  v-if="isEditing(row.id, field.id)"
                  :field="field"
                  :model-value="editCell!.value"
                  :record-id="disableCollaboration || isManualFillableCell(row.id, field.id) ? null : row.id"
                  :capture-realtime-owner="isYjsCollabEnabled() ? props.captureRealtimeOwner : undefined"
                  :upload-fn="props.uploadFn"
                  :delete-attachment-fn="props.deleteAttachmentFn"
                  :attachment-summaries="props.attachmentSummaries?.[row.id]?.[field.id]"
                  :upload-context="{ recordId: row.id, fieldId: field.id }"
                  :ai-run-state="aiRunState"
                  :mention-suggestions="props.mentionSuggestions"
                  :mention-search="props.mentionSearch"
                  :host-commit-policy="'grid'"
                  @update:model-value="editCell!.value = $event"
                  @confirm="onEditorConfirm"
                  @blur-commit="onEditorBlurCommit"
                  @tab-commit="onEditorTabCommit"
                  @update:invalid-draft="editorInvalidDraft = $event"
                  @yjs-commit="markYjsHandled(row.id, field.id)"
                  @cancel="cancelEdit"
                  @open-link-picker="openLinkPickerFromCell(row.id, field)"
                  @open-person-picker="openPersonPickerFromCell(row.id, field)"
                  @ai-run="onAiRunFromCell(row.id, field)"
                />
                <MetaCellRenderer
                  v-else
                  :field="field"
                  :value="cellDisplayValue(row, field.id)"
                  :link-summaries="props.linkSummaries?.[row.id]?.[field.id]"
                  :person-summaries="props.personSummaries?.[row.id]?.[field.id]"
                  :attachment-summaries="props.attachmentSummaries?.[row.id]?.[field.id]"
                  :button-pending="isButtonPending(row.id, field.id)"
                  :fetch-record="props.fetchRecord"
                  @run="emit('run-button', { recordId: row.id, field })"
                />
                <small
                  v-if="!isEditing(row.id, field.id) && demandDateFor(row.id, field.id)"
                  class="meta-grid__demand-date-source"
                >{{ demandDateSource(row.id, field.id) }}</small>
                <button
                  v-if="resolveRowActions(row.id).canComment && focusRow === ri && focusCol === ci"
                  type="button"
                  class="meta-grid__field-comment-action"
                  :class="fieldCommentActionClass(row.id, field.id)"
                  :aria-label="commentForField(field.name, isZh)"
                  @click.stop="emit('open-field-comments', { recordId: row.id, fieldId: field.id })"
                  @keydown="onFieldCommentKeydown($event, row.id, field.id)"
                >
                  <MetaCommentAffordance :state="fieldCommentAffordance(row.id, field.id)" />
                </button>
              </td>
            </tr>
            <tr v-if="expandedRowIds.has(row.id)" class="meta-grid__expand-row">
              <td :colspan="colSpan" class="meta-grid__expand-detail">
                <div class="meta-grid__expand-fields">
                  <div v-for="field in visibleFields" :key="field.id" class="meta-grid__expand-field">
                    <span class="meta-grid__expand-label">{{ field.name }}</span>
                    <span class="meta-grid__expand-value">
                      <MetaCellRenderer
                        :field="field"
                        :value="row.data[field.id]"
                        :link-summaries="props.linkSummaries?.[row.id]?.[field.id]"
                        :person-summaries="props.personSummaries?.[row.id]?.[field.id]"
                        :attachment-summaries="props.attachmentSummaries?.[row.id]?.[field.id]"
                        :button-pending="isButtonPending(row.id, field.id)"
                        @run="emit('run-button', { recordId: row.id, field })"
                      />
                    </span>
                  </div>
                </div>
              </td>
            </tr>
          </template>
          </template>
          <!-- A1 virtualization bottom spacer: reserves the height of rows scrolled below the window. -->
          <tr v-if="bottomSpacerHeight > 0" class="meta-grid__spacer" aria-hidden="true" data-test="grid-bottom-spacer">
            <td :colspan="colSpan" :style="{ height: `${bottomSpacerHeight}px`, padding: '0', border: 'none' }"></td>
          </tr>
          <tr v-if="!filteredRows.length && !loading">
            <td :colspan="colSpan" class="meta-grid__empty">
              <div v-if="manualRowsOnly" class="meta-grid__empty-title" role="status" data-testid="grid-manual-rows-empty">
                {{ manualRowLabel(manualRowFilterError ? 'filter.failed' : 'filter.empty', isZh) }}
              </div>
              <template v-else-if="searchText">
                <div class="meta-grid__empty-icon">&#x1F50D;</div>
                <div class="meta-grid__empty-title">{{ l('grid.noMatchingTitle') }}</div>
                <div class="meta-grid__empty-hint">{{ l('grid.noMatchingHint') }}</div>
              </template>
              <template v-else>
                <div class="meta-grid__empty-icon">&#x1F4CB;</div>
                <div class="meta-grid__empty-title">{{ l('grid.noRecordsTitle') }}</div>
                <div v-if="showFooterAdd || mayAddManualRow" class="meta-grid__empty-hint">{{ l('grid.noRecordsHintPrefix') }} <strong>{{ mayAddManualRow ? `+ ${manualRowLabel('entry.create', isZh)}` : l('grid.noRecordsHintAction') }}</strong> {{ l('grid.noRecordsHintSuffix') }}</div>
              </template>
            </td>
          </tr>
        </tbody>
        <tfoot v-if="hasAnyAggregation" class="meta-grid__foot">
          <tr>
            <td v-if="enableMultiSelect" class="meta-grid__check-col" :style="{ left: '0px' }"></td>
            <td class="meta-grid__row-num" :style="{ left: `${rowNumLeft}px` }">{{ aggregateTooLarge ? '!' : 'Σ' }}</td>
            <td
              v-for="(field, fi) in visibleFields"
              :key="field.id"
              class="meta-grid__foot-cell"
              :style="isFrozen(fi) ? { position: 'sticky', left: `${frozenLeft(fi)}px`, zIndex: '2', background: '#f9fafb' } : undefined"
            >
              <span class="meta-grid__foot-value" :title="aggregates?.[field.id] ? `${aggregates[field.id].fn}` : ''">{{ aggValueDisplay(field.id) }}</span>
              <select
                class="meta-grid__foot-fn"
                :value="aggregationConfig?.[field.id] ?? ''"
                :aria-label="`aggregation for ${field.name}`"
                :title="viewSettingsLockedHint || undefined"
                :disabled="!!viewSettingsLockedHint"
                @change="onAggChange(field.id, $event)"
              >
                <option value="">{{ '—' }}</option>
                <option v-for="fn in aggFnOptions(field)" :key="fn" :value="fn">{{ fn }}</option>
              </select>
            </td>
          </tr>
          <tr v-if="aggregateTooLarge" class="meta-grid__foot-toolarge">
            <td :colspan="colSpan">{{ l('grid.aggregateTooLarge') }}</td>
          </tr>
        </tfoot>
      </table>
    </div>
    <!-- A1: classic offset pager — hidden on the infinite-scroll (flat/accumulating) path; kept for the
         grouped path which doesn't accumulate. The two paging models are mutually exclusive — except that a
         flat grid holding a page past the first cannot scroll-append (the composable only appends from row 0),
         so it keeps the pager rather than strand the viewer on that page (客户反馈 2026-10-21). The rows-per-page
         select sits in the same footer whenever there is more than one page or a non-default size to undo.
         客户反馈 2026-10-27 (R74): the footer also carries 「跳转到第 [ ] 行」 (whenever there is more than one row, NOT
         tied to showPager, which is off on the flat page 1) and a 「+ 新建记录」 that needs no scrolling.
         人工补充行 B3: on a registered project sheet in state `allowed` that place holds 「+ 新增人工补充行」 instead. -->
    <div v-if="showPager || showPageSizeSelect || showRowJump || showFooterAdd || mayAddManualRow || manualRowFilterAvailable" class="meta-grid__pagination" @focusin="revealFocusedControl">
      <div v-if="showFooterAdd || mayAddManualRow || manualRowFilterAvailable" class="meta-grid__footer-actions">
        <button
          v-if="showFooterAdd"
          type="button"
          class="meta-grid__page-btn meta-grid__footer-add-btn"
          data-testid="grid-footer-add-record"
          @click="emit('create-record')"
        >
          <span class="meta-grid__add-row-plus" aria-hidden="true">+</span> {{ l('grid.addRecordInline') }}
        </button>
        <!-- Focused by hand, since Safari does not focus a clicked button: the dialog gives the focus back to its opener. -->
        <button
          v-if="mayAddManualRow"
          type="button"
          class="meta-grid__page-btn meta-grid__footer-add-btn"
          data-testid="grid-footer-add-manual-row"
          @click="($event.currentTarget as HTMLElement).focus(); emit('create-manual-row')"
        >
          <span class="meta-grid__add-row-plus" aria-hidden="true">+</span> {{ manualRowLabel('entry.create', isZh) }}
        </button>
        <button
          v-if="manualRowFilterAvailable"
          type="button"
          class="meta-grid__page-btn"
          data-testid="grid-manual-row-filter"
          @click="emit('toggle-manual-row-filter')"
        >{{ manualRowLabel(manualRowsOnly ? 'filter.showAll' : 'filter.onlyManual', isZh) }}</button>
      </div>
      <template v-if="showPager">
        <button class="meta-grid__page-btn" :disabled="currentPage <= 1" @click="emit('go-to-page', currentPage - 1)">&lsaquo; {{ l('grid.prev') }}</button>
        <span class="meta-grid__page-info">{{ currentPage }} / {{ totalPages }}</span>
        <button class="meta-grid__page-btn" :disabled="currentPage >= totalPages" @click="emit('go-to-page', currentPage + 1)">{{ l('grid.next') }} &rsaquo;</button>
      </template>
      <label v-if="showPageSizeSelect" class="meta-grid__page-size">
        <span class="meta-grid__page-size-label">{{ l('grid.pageSize') }}</span>
        <select
          class="meta-grid__page-size-select"
          data-testid="grid-page-size-select"
          :aria-label="l('grid.pageSizeAria')"
          :value="String(pageSize)"
          @change="onPageSizeChange"
        >
          <option v-for="n in pageSizeOptions" :key="n" :value="String(n)">{{ n }}</option>
        </select>
      </label>
      <span v-if="showRowJump" class="meta-grid__row-jump">
        <label class="meta-grid__row-jump-field">
          <span class="meta-grid__row-jump-label">{{ l('grid.jumpToRow') }}</span>
          <input
            v-model="rowJumpInput"
            type="number"
            min="1"
            :max="totalRows"
            step="1"
            inputmode="numeric"
            class="meta-grid__row-jump-input"
            data-testid="grid-row-jump-input"
            :aria-label="l('grid.jumpToRowAria')"
            @input="rowJumpHint = null"
            @keydown.enter.prevent="onRowJumpSubmit"
          />
          <span v-if="jumpToRowSuffix(isZh)" class="meta-grid__row-jump-suffix">{{ jumpToRowSuffix(isZh) }}</span>
        </label>
        <button type="button" class="meta-grid__page-btn" data-testid="grid-row-jump-go" @click="onRowJumpSubmit">{{ l('grid.jumpToRowGo') }}</button>
        <button
          type="button" class="meta-grid__page-btn" data-testid="grid-row-jump-last"
          :disabled="loading" :title="l('grid.jumpToLastRowTitle')" @click="jumpToLastRow"
        >{{ l('grid.jumpToLastRow') }}</button>
        <span v-if="rowJumpHint !== null" class="meta-grid__row-jump-hint" data-testid="grid-row-jump-hint" role="status">
          {{ rowJumpHint === 'collapsed' ? l('grid.lastPageCollapsed') : jumpToRowTotal(rowJumpHint, isZh) }}
        </span>
      </span>
    </div>
    <div v-if="loading" class="meta-grid__loading" aria-live="polite" :aria-label="l('grid.loading')">
      <div class="meta-grid__skeleton">
        <div v-for="i in 5" :key="i" class="meta-grid__skeleton-row">
          <div v-for="j in Math.min(visibleFields.length || 4, 6)" :key="j" class="meta-grid__skeleton-cell"></div>
        </div>
      </div>
    </div>
    <p v-if="contextClipboardStatus" class="meta-grid__clipboard-status" role="status">
      {{ l(contextClipboardStatus) }}
    </p>
    <ContextMenu
      :key="contextMenuSequence"
      :model-value="contextMenu !== null"
      :x="contextMenu?.x ?? 0"
      :y="contextMenu?.y ?? 0"
      :items="contextItems"
      @update:model-value="closeContextMenu"
      @select="onContextSelect"
    />
  </div>
</template>

<script lang="ts">
import { reactive } from 'vue'

// Switching views remounts the grid, but an outstanding OS clipboard write can still finish.
// Share only its ordering and trust state. Clipboard text and paste targets stay local.
const gridClipboard = reactive({ sequence: 0, pending: false, uncertain: false })
// What the last successful row copy put on the system clipboard, kept over a remount so that text is never pasted into
// a cell. `waiting`: the rows the workbench holds are the rows of this text. Compared only, never shown.
const rowsOnClipboard: { text: string | null; waiting: boolean } = { text: null, waiting: false }
</script>

<script setup lang="ts">
import { revealFocusedControl } from '../utils/reveal-focused-control'
import { canReadClipboardText, copyText, isClipboardCopySource, pasteEventText, readClipboardText } from '../../utils/clipboard'
import ContextMenu, { type MenuItem } from '../../components/ContextMenu.vue'
import { fillHistoryLabel } from '../utils/meta-bulk-edit-labels'
import { ref, shallowRef, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import type {
  MetaAttachment,
  MetaAttachmentDeleteFn,
  MetaAttachmentUploadFn,
  MetaCommentMentionSearch,
  MetaCommentMentionSuggestion,
  MetaField,
  MetaRecordContext,
  MetaRowActions,
  MetaRecord,
  MultitableCommentPresenceSummary,
  RowDensity,
} from '../types'
import type { SortRule } from '../composables/useMultitableGrid'
import { composeStyleObject, type EvaluatedFormatting, type FieldScaleMap } from '../utils/conditional-formatting'
import { glyphForIconKey, type ScaleIconGlyph } from '../utils/scale-icons'
import MetaCellRenderer from './cells/MetaCellRenderer.vue'
import MetaCellEditor from './cells/MetaCellEditor.vue'
import { dateTimeExportText, formatFieldDisplay } from '../utils/field-display'
import { isRichLongTextField, richLongTextToPlainTextFE } from '../utils/rich-longtext'
import { parseDateTimeTextToUtcMs, resolveDateTimeTimezone } from '../utils/business-timezone'
import MetaFieldHeader from './MetaFieldHeader.vue'
import MetaGridRangeToolbar from './MetaGridRangeToolbar.vue'
import { useGridRangeSelection } from '../composables/useGridRangeSelection'
import { isGridRangeFillEnabled } from '../utils/grid-range-fill-flags'
import { clipboardValue, parseClipboardMatrix, serializeClipboardMatrix, type RangeChange } from '../utils/grid-range-fill'
import MetaCommentAffordance from './MetaCommentAffordance.vue'
import {
  handleCommentAffordanceKeydown,
  resolveCommentAffordanceStateClass,
  resolveFieldCommentAffordance,
  resolveRecordCommentAffordance,
} from '../utils/comment-affordance'
import { isSystemField } from '../utils/system-fields'
import { workbenchLabel } from '../utils/workbench-labels'
import type { GridDemandDates } from '../composables/useStockPrepDemandDates'
import { manualRowLabel } from '../utils/manual-row-labels'
import { isManualSupplementMarked } from '../utils/manual-rows'
import { isFieldAlwaysReadOnly, isFieldHumanWriteLocked } from '../utils/field-permissions'
import { isDateLikeStringField, isYjsTextEligible } from '../utils/yjs-text-eligibility'
import { isYjsCollabEnabled } from '../composables/useYjsCellBinding'
import { useLocale } from '../../composables/useLocale'
import { frozenPrefixCount } from '../utils/frozen-columns'
import { MAX_FROZEN_TOP_ROWS } from '../utils/frozen-rows'
import {
  metaCoreLabel,
  selectedCount,
  copyAsNewRowsLabel, copyRowsLabel,
  pasteRowsLabel,
  deleteRowsLabel,
  commentForRow,
  commentForField,
  groupNoValue,
  jumpToRowSuffix,
  jumpToRowTotal,
  type MetaCoreLabelKey,
} from '../utils/meta-core-labels'

interface ConditionalFormattingByRecord {
  byRecordId: Map<string, EvaluatedFormatting>
}

const EDITABLE = new Set(['string', 'number', 'boolean', 'date', 'select', 'link', 'attachment', 'person', 'multiSelect', 'dateTime'])

// `opened`: the value the editor was opened with (startEdit). An attachment editor's value is another one only after a
// remove or Clear all, which it patches into the cell when a click on another cell closes it; Escape closes it without
// patching (an upload patches the cell and closes it at once).
interface EditingCell { recordId: string; fieldId: string; value: unknown; opened?: unknown }

// Server per-group subtotal node (mirrors api/client ViewAggregateGroup). Recursive for nested grouping.
interface ServerAggregateGroup {
  key: string | number | boolean | null
  count: number
  aggregates: Record<string, { fn: string; value: number }>
  children?: ServerAggregateGroup[]
}

const props = defineProps<{
  rows: MetaRecord[]
  visibleFields: MetaField[]
  sortRules: SortRule[]
  loading: boolean
  currentPage: number
  totalPages: number
  startIndex: number
  selectedRecordId?: string | null
  canEdit: boolean
  canDelete?: boolean
  canBulkEdit?: boolean
  canBulkRestore?: boolean
  canCreate?: boolean
  analysisOnly?: boolean
  // Owner decision 2026-12-24 — the view's shared settings are read-only for this member. `sortLocked`: a header
  // click would write the shared sort, so headers are not sortable. `viewSettingsLockedHint` (non-empty): the column
  // pin, the row pin and the footer aggregation picker are disabled with this reason. Absent ⇒ unchanged.
  sortLocked?: boolean
  viewSettingsLockedHint?: string | null
  frozenLeftColumnIds?: string[]
  // #5863c: first N rows (flat/ungrouped path only — see isFrozenRow) pinned under the sticky
  // header, same opaque-config narrowing pattern as frozenLeftColumnIds (see utils/frozen-rows.ts).
  frozenTopRowCount?: number
  rowActionOverrides?: Record<string, MetaRowActions>
  fieldReadOnlyIds?: string[]
  /** Private grids save through their own endpoint and never bind a shared Yjs document. */
  disableCollaboration?: boolean
  /** 人工补充行 B3 (ADR adr-stock-prep-manual-rows-20261030 §3.4): the manual rows (record ids) whose fillable
   *  columns (`manualRowFieldIds`) open as SINGLE-cell editors although the columns are PLM-locked for every other row —
   *  the workbench routes their patch to PATCH /records/:recordId/manual-fields. Both lists come from the workbench,
   *  gated on /context's `stockPreparationManualRows` block (never on the row mark alone; empty ⇒ no override). Range
   *  fill, paste and Yjs keep treating these cells as read-only. */
  manualRowRecordIds?: string[]
  manualRowFieldIds?: string[]
  /** 人工补充行 B3 (ADR §8 B3.3): true ⇒ the inline add row and the footer entry (R74) keep their places and read
   *  「新增人工补充行」, emitting `create-manual-row` — never `create-record`. The workbench passes it only in state
   *  `allowed` of a registered project sheet, where `canCreate` is off; absent / false ⇒ unchanged. */
  manualRowCreate?: boolean
  contextMenuEnabled?: boolean
  /** Row menu: each command acts on the row the menu was opened on (or the checked rows that include it). */
  canCopyAsNewRow?: boolean
  canUseFillHistory?: boolean
  canPrefillManualRow?: boolean
  canCopyManualSibling?: boolean
  canAddManualChild?: boolean
  /** Asked only while building the open row's menu. Same decision the click handlers use. Absent ⇒ both stay enabled. */
  manualRowMenuApplicability?: (recordId: string) => {
    sibling: { applicable: boolean; reason?: string | null }
    child: { applicable: boolean; reason?: string | null }
  }
  /** Rows waiting in the workbench's row clipboard for this sheet; 0 / absent hides 「粘贴为新行」. */
  pasteRowCount?: number
  manualRowFilterAvailable?: boolean
  effectiveDemandDates?: GridDemandDates | null
  manualRowsOnly?: boolean
  manualRowFilterError?: boolean
  rangeContextKey?: string
  commitRange?: (changes: RangeChange[]) => Promise<unknown>
  columnWidths?: Record<string, number>
  linkSummaries?: Record<string, Record<string, { id: string; display: string }[]>>
  // Native person (人员) display source (userId → {id,display}), parallel to linkSummaries.
  personSummaries?: Record<string, Record<string, { id: string; display: string }[]>>
  attachmentSummaries?: Record<string, Record<string, MetaAttachment[]>>
  enableMultiSelect?: boolean
  // Nested / multi-level grouping: ordered 1..3 group fields (level 0 = outermost). Empty/undefined →
  // no grouping. `groupField` (singular) is the legacy single-field prop, kept as a BACKWARD-COMPAT
  // alias: when `groupFields` is empty/absent, a present `groupField` renders as `[groupField]` (one
  // header + one subtotal level, byte-identical to today). `groupFields` takes precedence when both set.
  groupField?: MetaField | null
  groupFields?: MetaField[]
  // Group-collapse is CONTROLLED by the parent (persist-display-prefs arc): the set of collapsed group
  // keys comes in as a prop and the component only emits `toggle-group`. Keys are COMPOSITE path keys
  // (per-level values joined by the NUL separator) for nested grouping; a single-level group's path is
  // just its own key (unchanged). Single source of truth = persisted `view.config.groupCollapse`.
  collapsedGroupKeys?: string[]
  searchText?: string
  rowDensity?: RowDensity
  // A1 infinite-scroll: the composable's "is there a next page" signal (page.hasMore && !capped). When
  // true and the user scrolls near the bottom of the FLAT body, the grid emits `load-more` so the parent
  // appends the next page (which then lets the windowing engage as the set climbs past its threshold).
  // Absent/false → the grid never emits load-more (small dataset / grouped / end-of-data); the classic
  // footer pager remains the only paging affordance for those.
  canLoadMore?: boolean
  // A1: this grid uses infinite scroll (the parent accumulates rows) → hide the classic offset footer
  // pager (the two are different paging models; showing both is confusing). Set on the flat/ungrouped
  // path; the grouped path leaves it false so its footer pager stays. Independent of transient expand
  // state so the pager doesn't flash back when a row is expanded.
  infiniteScroll?: boolean
  // Rows-per-page select (客户反馈 2026-10-21): the current size and the offered sizes. No options => no select
  // (mounts that do not page through the composable stay exactly as they were).
  pageSize?: number
  pageSizeOptions?: readonly number[]
  // Footer 「跳转到第 [ ] 行」 (客户反馈 2026-10-27): the server's row count for the current filter/search. Absent →
  // no jump box (mounts that do not page through the composable stay exactly as they were).
  totalRows?: number
  captureRealtimeOwner?: () => () => boolean
  uploadFn?: MetaAttachmentUploadFn
  deleteAttachmentFn?: MetaAttachmentDeleteFn
  canComment?: boolean
  commentPresence?: Record<string, MultitableCommentPresenceSummary | undefined>
  conditionalFormatting?: ConditionalFormattingByRecord
  conditionalFormattingScale?: FieldScaleMap
  aggregationConfig?: Record<string, string>
  aggregates?: Record<string, { fn: string; value: number }>
  aggregateTooLarge?: boolean
  // #4-3b-2a + nested grouping: server-computed per-group subtotals (full filtered set, NOT page).
  // Matched to the client's rendered groups by a per-level composite key. Value rendered from this prop
  // only — no local group aggregation. `children` carries deeper-level subtotals (nested grouping).
  aggregateGroups?: ServerAggregateGroup[]
  // A3: AI shortcut run opt-in for the cell editor. `aiRunEnabled` gates the
  // button; `aiRunPending` is the UNIFIED in-flight state from useAiShortcut;
  // `aiRunBusy` (review F3) additionally covers the RATE_LIMITED countdown —
  // the button disables on it so a click can never be silently refused.
  aiRunEnabled?: boolean
  aiRunPending?: boolean
  aiRunBusy?: boolean
  // B1-b: per-cell in-flight keys `${recordId}:${fieldId}` for button runs
  // (keyed so one running button doesn't disable the others).
  buttonRunPending?: string[]
  // A3: cross-sheet record fetcher (getRecord with NO sheetId) threaded down to
  // the grid-cell renderer so a non-person link chip can peek the foreign
  // record in a popover. Default undefined → chips stay non-clickable.
  fetchRecord?: (recordId: string) => Promise<MetaRecordContext>
  // B5: people-mention candidates for rich-`longText` in-cell editing. Forwarded to
  // MetaCellEditor; the workbench feeds its already-loaded commentMentionSuggestions.
  mentionSuggestions?: MetaCommentMentionSuggestion[]
  /** #5795: server-side mention search (host-bound); forwarded untouched to the mention editors. */
  mentionSearch?: MetaCommentMentionSearch | null
  // Live cell-cursors: cellKey (`${recordId}:${fieldId}`) → remote collaborator userIds on that cell.
  // Presentational highlight only; absent/empty → no cursors rendered.
  remoteCursorsByCell?: Map<string, string[]>
}>()

const emit = defineEmits<{
  (e: 'select-record', recordId: string): void
  (e: 'open-comments', recordId: string): void
  (e: 'toggle-lock', payload: { recordId: string; locked: boolean }): void
  (e: 'open-field-comments', payload: { recordId: string; fieldId: string }): void
  (e: 'toggle-sort', fieldId: string): void
  (e: 'patch-cell', recordId: string, fieldId: string, value: unknown, version: number): void
  (e: 'go-to-page', page: number): void
  // A1 infinite-scroll: user scrolled near the bottom of the flat body and a next page is available.
  // The parent (workbench) calls grid.loadMore(), which dedups + appends. Emitting with no listener is
  // harmless (the windowing tests dispatch scroll without one).
  (e: 'load-more'): void
  // The viewer picked a rows-per-page option; the parent stores it and reloads page 1.
  (e: 'set-page-size', size: number): void
  (e: 'open-link-picker', ctx: { recordId: string; field: MetaField }): void
  (e: 'open-person-picker', ctx: { recordId: string; field: MetaField }): void
  (e: 'resize-column', fieldId: string, width: number): void
  (e: 'selection-change', recordIds: string[]): void
  (e: 'bulk-delete', recordIds: string[]): void
  (e: 'bulk-edit', payload: { mode: 'set' | 'clear'; recordIds: string[] }): void
  (e: 'bulk-restore', recordIds: string[]): void
  (e: 'duplicate-record', recordId: string): void
  (e: 'copy-as-new-row', recordId: string): void
  (e: 'copy-as-new-rows', recordIds: string[]): void
  (e: 'use-fill-history', recordIds: string[]): void
  (e: 'copy-rows', recordIds: string[]): void
  (e: 'paste-rows', source: 'menu' | 'keyboard'): void
  (e: 'copy-manual-sibling', recordId: string): void
  (e: 'delete-rows', recordIds: string[], selected: number): void
  (e: 'add-manual-child', recordId: string): void
  (e: 'prefill-manual-row', recordId: string): void
  (e: 'reorder-field', fromFieldId: string, toFieldId: string): void
  (e: 'create-record'): void
  // 人工补充行 B3: the inline add row / footer entry in their 「新增人工补充行」 form (see `manualRowCreate`).
  (e: 'create-manual-row'): void
  (e: 'toggle-manual-row-filter'): void
  (e: 'set-frozen', frozenLeftColumnIds: string[]): void
  (e: 'set-frozen-rows', frozenTopRowCount: number): void
  (e: 'set-aggregation', payload: { fieldId: string; fn: string | null }): void
  // Group-collapse toggle request (controlled-from-parent): parent flips the key in the persisted set.
  (e: 'toggle-group', key: string): void
  // A3: AI shortcut run requested from a cell editor.
  (e: 'ai-run', recordId: string, field: MetaField): void
  // B1-b: a button-field cell was clicked (run its configured action).
  (e: 'run-button', payload: { recordId: string; field: MetaField }): void
  // Live cell-cursors: the local user focused a cell → parent broadcasts it as the active cursor.
  (e: 'cursor-focus', payload: { recordId: string; fieldId: string }): void
  // Record inspector v3 (2026-09-05, PR-A §1.1 explicit-open): row-number expand icon / Shift+Space
  // both route here — the workbench's `openRecord(id, opener)` is the single handler for all
  // explicit-open triggers (see MultitableWorkbench.vue's own comment). Distinct from the
  // pre-existing `toggle-group`/row-detail `expand`/`collapse` glyph (`meta-grid__expand-btn`,
  // `toggleRowExpand`), which is unrelated to the inspector panel.
  (e: 'expand-record', recordId: string): void
}>()

const { isZh } = useLocale()
const l = (key: MetaCoreLabelKey) => metaCoreLabel(key, isZh.value)

const editCell = ref<EditingCell | null>(null)
// D2/D3: the grid root DOM element, so a commit-and-close (Enter, Tab, or a
// click-away that closed a dangling editor) can hand DOM focus back to it —
// the editor's <input> just unmounted, and without an explicit refocus the
// next keystroke would go nowhere (focus falls to document.body).
const gridRoot = ref<HTMLElement | null>(null)
const focusRow = ref(-1)
const focusCol = ref(-1)
const selectedIds = ref<Set<string>>(new Set())
const expandedRowIds = ref<Set<string>>(new Set())

/**
 * Set when MetaCellEditor emits `yjs-commit`, meaning the active edit was
 * carried over Yjs and the server-side bridge will persist it. We then
 * suppress the REST `patch-cell` emit in `confirmEdit` to avoid a
 * redundant write — the backend Yjs bridge writes to `meta_records` via
 * `RecordWriteService.patchRecords`. Cleared on every new edit start.
 */
const yjsHandledCellKey = ref<string | null>(null)
const cellKey = (recordId: string, fieldId: string) => `${recordId}::${fieldId}`
function markYjsHandled(recordId: string, fieldId: string): void {
  yjsHandledCellKey.value = cellKey(recordId, fieldId)
}

function toggleRowExpand(rowId: string) {
  const s = new Set(expandedRowIds.value)
  if (s.has(rowId)) s.delete(rowId)
  else s.add(rowId)
  expandedRowIds.value = s
}

function rowAllowsAnyBulkAction(recordId: string): boolean {
  const actions = resolveRowActions(recordId)
  // A row that can only be copied (e.g. a PLM row under a write-own policy) can be ticked too; each bulk action filters.
  return actions.canEdit === true || actions.canDelete === true || props.canCopyAsNewRow === true
}

const selectableRowIds = computed(() =>
  filteredRows.value
    .filter((row) => rowAllowsAnyBulkAction(row.id))
    .map((row) => row.id),
)
const allSelected = computed(() =>
  selectableRowIds.value.length > 0
  && selectableRowIds.value.every((recordId) => selectedIds.value.has(recordId)),
)

// Server-side search replaces client-side filtering.
// filteredRows now passes through rows directly (search is handled by the API).
const filteredRows = computed(() => props.rows)

// ── A1: row virtualization (windowing) for the FLAT body path ──────────────────────────────
// RENDER-ONLY: we still receive the exact same (already masked/paged) `props.rows`; we just mount a
// visible window of <tr>s plus two spacer rows so the DOM node count stays bounded as the row set
// grows past current paging. No data-loading / masking / permission path is touched.
//
// Scope (v1): only the flat (ungrouped, no-expanded-row) path is windowed. The grouped path renders
// interleaved header/subtotal rows of non-uniform height (see groupRenderItems) so uniform spacer math
// doesn't apply; and an open expand-row is taller than a data row. In both cases we fall back to
// full render — preserving exact current behavior — and document it as an intentional v1 limitation.
//
// jsdom note: clientHeight/scrollTop are 0 under test (no layout). We default the viewport to a sane
// height so the INITIAL render is already windowed, and read scrollTop off the wrap ref on scroll.
const tableWrap = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewportHeight = ref(0)
const measuredFootHeight = ref(0)
const measuredRowHeight = ref(0)
const measuredGroupHeaderHeight = ref(0)
const measuredGroupSubtotalHeight = ref(0)
// Overscan rows above/below the viewport so fast scroll / keyboard nav never reveals a blank gap.
const OVERSCAN_ROWS = 8
// Below this many rows the common case renders identically (no spacer rows) — small datasets are
// untouched, matching the "no regression for the common case" requirement.
const VIRTUALIZE_MIN_ROWS = 60
const DEFAULT_VIEWPORT_HEIGHT = 600

// Fallback row height by density, matching the CSS contain-intrinsic-size (28 / 36 / 52). An onMounted
// first-row measure overrides this with the real rendered height when layout is available.
function densityRowHeight(): number {
  if (props.rowDensity === 'compact') return 28
  if (props.rowDensity === 'expanded') return 52
  return 36
}
const rowHeightPx = computed(() => (measuredRowHeight.value > 0 ? measuredRowHeight.value : densityRowHeight()))
const groupHeaderHeightPx = computed(() => (measuredGroupHeaderHeight.value > 0 ? measuredGroupHeaderHeight.value : rowHeightPx.value))
const groupSubtotalHeightPx = computed(() => (measuredGroupSubtotalHeight.value > 0 ? measuredGroupSubtotalHeight.value : rowHeightPx.value))

// While printing we render EVERY row (a windowed table would print only ~20 rows). beforeprint flips
// this and afterprint restores it (the print itself reads the synchronously-rendered DOM).
const printing = ref(false)

// Windowing is active only on the flat path, with no expanded rows, and once the set is large enough to
// matter. Otherwise the template renders every row exactly as before.
const flatWindowEnabled = computed(() =>
  !printing.value
  && !groupedRows.value
  && expandedRowIds.value.size === 0
  && filteredRows.value.length > VIRTUALIZE_MIN_ROWS,
)

const effectiveViewportHeight = computed(() => (viewportHeight.value > 0 ? viewportHeight.value : DEFAULT_VIEWPORT_HEIGHT))

// First row index to render (clamped, minus overscan). Also clamped against the row count so a stale
// scrollTop after the set shrinks (search/filter, short last page) can't push the window past the end
// and blank the grid behind a giant top spacer.
const windowStart = computed(() => {
  if (!flatWindowEnabled.value) return 0
  const total = filteredRows.value.length
  const visibleCount = Math.ceil(effectiveViewportHeight.value / rowHeightPx.value)
  const maxStart = Math.max(0, total - visibleCount - OVERSCAN_ROWS)
  const raw = Math.floor(scrollTop.value / rowHeightPx.value) - OVERSCAN_ROWS
  return Math.min(maxStart, Math.max(0, raw))
})
// One-past-last row index to render (clamped, plus overscan).
const windowEnd = computed(() => {
  const total = filteredRows.value.length
  if (!flatWindowEnabled.value) return total
  const visibleCount = Math.ceil(effectiveViewportHeight.value / rowHeightPx.value)
  return Math.min(total, windowStart.value + visibleCount + OVERSCAN_ROWS * 2)
})
// The rows actually mounted. Carries each row's ABSOLUTE index so row-number / focus / selection /
// keyboard-nav all keep using the real index (window-local `ri` would desync them — the keystone bug).
// #5863c: rows < frozenTopRowsCountEffective are ALWAYS mounted (never virtualized away — a frozen
// row's own sticky positioning depends on it staying in the DOM) via a separate template loop
// (see the template's own v-for over the first N rows), so this window is clamped to start no
// earlier than the frozen-row count to avoid rendering those rows TWICE.
const windowRows = computed<Array<{ row: MetaRecord; index: number }>>(() => {
  const rowsArr = filteredRows.value
  const frozenN = frozenTopRowsCountEffective.value
  if (!flatWindowEnabled.value) return rowsArr.map((row, index) => ({ row, index })).filter((x) => x.index >= frozenN)
  const out: Array<{ row: MetaRecord; index: number }> = []
  const start = Math.max(windowStart.value, frozenN)
  for (let i = start; i < windowEnd.value; i++) out.push({ row: rowsArr[i], index: i })
  return out
})
// The frozen prefix, ALWAYS rendered outside the virtualized window (see windowRows above).
const frozenTopRows = computed<Array<{ row: MetaRecord; index: number }>>(() => {
  const n = frozenTopRowsCountEffective.value
  if (n <= 0) return []
  return filteredRows.value.slice(0, n).map((row, index) => ({ row, index }))
})
// Render order: frozen prefix first (always mounted, in-flow at the top of tbody, pinned by each
// cell's own `position: sticky; top: ...`) so their natural flow position is never pushed down by
// the spacer, THEN the top spacer (as an item, not a template-level sibling — its natural flow
// position must come AFTER the frozen prefix), THEN the (possibly virtualized) rest.
type FlatRenderItem =
  | { kind: 'row'; row: MetaRecord; index: number }
  | { kind: 'spacer'; position: 'top' | 'bottom'; height: number }
const flatRenderItems = computed<FlatRenderItem[]>(() => {
  const out: FlatRenderItem[] = frozenTopRows.value.map((r) => ({ kind: 'row', ...r }))
  if (topSpacerHeight.value > 0) out.push({ kind: 'spacer', position: 'top', height: topSpacerHeight.value })
  for (const r of windowRows.value) out.push({ kind: 'row', ...r })
  return out
})
// Spacer heights reserve the off-screen rows' vertical space so the scrollbar + scroll position match a
// fully-rendered table. zero when windowing is off (no spacer rows are emitted then).
// #5863c: the frozen prefix is rendered separately (frozenTopRows, always mounted — see windowRows),
// so the spacer only needs to cover the SKIPPED-but-not-frozen rows between the frozen prefix and
// the virtualized window's start (never negative — windowStart is always >= 0, and >= frozenN once
// scrolled past the frozen rows).
const topSpacerHeight = computed(() =>
  flatWindowEnabled.value
    ? Math.max(0, windowStart.value - frozenTopRowsCountEffective.value) * rowHeightPx.value
    : groupedWindowEnabled.value
      ? groupedItemOffsets.value[groupWindowStart.value]
      : 0,
)
const bottomSpacerHeight = computed(() =>
  flatWindowEnabled.value
    ? (filteredRows.value.length - windowEnd.value) * rowHeightPx.value
    : groupedWindowEnabled.value
      ? groupedTotalHeight.value - groupedItemOffsets.value[groupWindowEnd.value]
      : 0,
)

// ── A1: infinite-scroll trigger (the ACTIVATION of the windowing above) ─────────────────────────────
// Windowing is dormant until the grid actually HOLDS more than VIRTUALIZE_MIN_ROWS rows. Default paging
// replaces at 50/page (< 60), so without accumulation the threshold is never crossed. This trigger asks
// the parent to APPEND the next page when the user scrolls near the bottom, so the set climbs 50→100→…
// and the windowing engages on its own.
//
// FLOORLESS gate (the keystone): we DO NOT reuse `flatWindowEnabled` — that requires >60 rows, which is
// exactly the deadlock (never >60 → never fetch → never >60). We gate only on the flat path (not grouped
// / not expanded / not printing); those non-flat modes keep the classic footer pager. Dedup against
// double-fire is owned by the composable (loadMore's loadingMore flag), so emitting freely is safe.
const LOAD_MORE_THRESHOLD_PX = 400

// Footer pager: the grouped path always; the flat (scrolling) path only past page 1, where it cannot append.
const showPager = computed(() => props.totalPages > 1 && (!props.infiniteScroll || props.currentPage > 1))
const showPageSizeSelect = computed(() => {
  const options = props.pageSizeOptions ?? []
  if (options.length === 0 || typeof props.pageSize !== 'number') return false
  return props.totalPages > 1 || props.pageSize !== options[0]
})
function onPageSizeChange(event: Event) {
  const value = Number((event.target as HTMLSelectElement | null)?.value)
  if (Number.isFinite(value) && value !== props.pageSize) emit('set-page-size', value)
}

// ── Footer 「+ 新建记录」 and 「跳转到第 [ ] 行」 (客户反馈 2026-10-27, R74) ─────────────────────────────────────────
// 「如有1000行，我一定要拉到1000行后才可以新增」: the footer is outside the scroll area, always in reach. Since
// 2026-12-22 it is the grid's ONLY create entry (the toolbar's and the last-row ones duplicated it), so it also stays
// on an empty sheet and on a filter without matches. The workbench turns canCreate off for a PLM-locked sheet (R68).
const showFooterAdd = computed(() => props.canCreate === true)
const mayAddManualRow = computed(() => props.manualRowCreate === true && props.canCreate !== true)

// Row N is the number in the row-number column: startIndex + index + 1, where the index is into displayRows (the
// server order on the flat path; the visible order on the grouped path, where row numbers are nav indices).
const showRowJump = computed(() => typeof props.totalRows === 'number' && props.totalRows > 1)
const rowJumpInput = ref<string | number>('')
const rowJumpHint = ref<number | 'collapsed' | null>(null)
// Keep the last-row intent until the final page lands. Its visible length can depend on collapsed groups.
type RowJump = number | 'last'
const pendingRowJump = ref<RowJump | null>(null)

function jumpToLastRow() {
  if (props.loading || !showRowJump.value) return
  rowJumpHint.value = null
  requestRowJump('last')
}

function onRowJumpSubmit() {
  const total = props.totalRows ?? 0
  if (total < 1) return
  const raw = String(rowJumpInput.value).trim()
  const typed = raw === '' ? Number.NaN : Math.trunc(Number(raw))
  if (!Number.isFinite(typed)) {
    rowJumpHint.value = null
    return
  }
  const target = Math.min(Math.max(typed, 1), total)
  rowJumpHint.value = target === typed ? null : total
  // The box shows the row that is actually focused (12.7 -> 12, 2001 -> 2000 next to the 共 M 行 hint).
  requestRowJump(target)
}

function requestRowJump(target: RowJump) {
  const rowNumber = target === 'last' ? props.totalRows : target
  if (!rowNumber) return
  rowJumpInput.value = rowNumber
  pendingRowJump.value = null
  if (focusLoadedRow(target)) return
  // Not loaded: ask for its page. The flat grid then holds that page and shows the pager until page 1 (the
  // 2026-10-21 rule above). The same page cannot hold it either (a collapsed group): nothing to load.
  const size = typeof props.pageSize === 'number' && props.pageSize > 0 ? props.pageSize : 0
  if (size === 0) return
  const page = Math.ceil(rowNumber / size)
  if (page === props.currentPage) return
  pendingRowJump.value = target
  emit('go-to-page', page)
}

// Focus + select the requested row if it is loaded (as a cell click does: it selects, it does not open the
// inspector), then bring it on screen. Returns false when it is not among the loaded rows.
function focusLoadedRow(target: RowJump): boolean {
  if (target === 'last') {
    // An accumulating grid can already hold the entire result while currentPage is still 1.
    // Don't mistake the last loaded row for the last result or change saved group visibility.
    if (!props.totalRows || props.startIndex + props.rows.length !== props.totalRows) return false
    if (!displayRows.value.length) {
      rowJumpInput.value = ''
      rowJumpHint.value = 'collapsed'
      return false
    }
    rowJumpInput.value = props.startIndex + displayRows.value.length
  }
  const navIndex = target === 'last' ? displayRows.value.length - 1 : target - 1 - props.startIndex
  const row = navIndex >= 0 ? displayRows.value[navIndex] : undefined
  if (!row) return false
  focusRow.value = navIndex
  focusCol.value = 0
  emit('select-record', row.id)
  scrollJumpedRowIntoView()
  return true
}

// The jump has to leave row N on screen, not merely mounted. The sticky header cells (and frozen top rows) cover
// the top of the scrollport and the sticky aggregation footer covers its bottom, so "on screen" is the band between
// them. Windowed, a pre-scroll by row arithmetic (header and footer included) makes the row mount; with windowing
// off, the mounted row is scrolled to the nearest edge. Then the real geometry corrects the rest: the band edges,
// and rows that are taller than the uniform window height (a 4-digit row number wraps its cell). A correction can
// mount other rows or let content-visibility rows take their real height, so it is re-checked for a few frames.
let rowJumpSettleToken = 0
const ROW_JUMP_SETTLE_FRAMES = 3

function scrollJumpedRowIntoView() {
  const windowed = flatWindowEnabled.value || groupedWindowEnabled.value
  if (windowed) scrollFocusedRowIntoWindow({ stickyBands: true })
  const token = ++rowJumpSettleToken
  const target = focusRow.value
  nextTick(() => {
    if (token !== rowJumpSettleToken || focusRow.value !== target) return
    if (!windowed) {
      // Windowing off (60 rows or fewer, an expanded row, printing): every row is mounted, so scroll the row itself.
      const el = tableWrap.value?.querySelector<HTMLElement>('tbody tr.meta-grid__row--focused')
      if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' })
    }
    correctJumpedRowIntoBand()
    settleJumpedRow(token, target, ROW_JUMP_SETTLE_FRAMES)
  })
}

function settleJumpedRow(token: number, target: number, framesLeft: number) {
  if (framesLeft <= 0) return
  const nextFrame = typeof window.requestAnimationFrame === 'function'
    ? (cb: () => void) => window.requestAnimationFrame(() => cb())
    : (cb: () => void) => window.setTimeout(cb, 16)
  nextFrame(() => {
    if (token !== rowJumpSettleToken || focusRow.value !== target) return
    correctJumpedRowIntoBand()
    settleJumpedRow(token, target, framesLeft - 1)
  })
}

// Viewport y-range not covered by sticky bands: below the last header row's cells and the frozen top rows, above
// the aggregation footer.
function visibleRowBand(wrap: HTMLElement): { top: number; bottom: number } {
  const wr = wrap.getBoundingClientRect()
  let top = wr.top + wrap.clientTop
  let bottom = top + wrap.clientHeight
  const headerRows = wrap.querySelectorAll<HTMLElement>('thead tr')
  const headerCell = headerRows.length > 0 ? headerRows[headerRows.length - 1].querySelector<HTMLElement>('th') : null
  if (headerCell) top = Math.max(top, headerCell.getBoundingClientRect().bottom)
  const frozenRows = wrap.querySelectorAll<HTMLElement>('tbody tr.meta-grid__row--frozen-top')
  const frozenCell = frozenRows.length > 0 ? frozenRows[frozenRows.length - 1].querySelector<HTMLElement>('td.meta-grid__row-num') : null
  if (frozenCell) top = Math.max(top, frozenCell.getBoundingClientRect().bottom)
  wrap.querySelectorAll<HTMLElement>('tfoot.meta-grid__foot tr > td:first-child').forEach((cell) => {
    bottom = Math.min(bottom, cell.getBoundingClientRect().top)
  })
  return { top, bottom }
}

// Scrolls the wrap so the focused row lies inside visibleRowBand. Returns whether it scrolled. No-op without layout
// (jsdom) and for a frozen row (it is pinned on screen by its own sticky cells).
function correctJumpedRowIntoBand(): boolean {
  const wrap = tableWrap.value
  if (!wrap || focusRow.value < 0) return false
  const el = wrap.querySelector<HTMLElement>('tbody tr.meta-grid__row--focused')
  if (!el || el.classList.contains('meta-grid__row--frozen-top')) return false
  const rect = el.getBoundingClientRect()
  if (rect.height <= 0) return false
  const band = visibleRowBand(wrap)
  let delta = 0
  if (rect.top < band.top - 0.5) delta = Math.floor(rect.top - band.top)
  else if (rect.bottom > band.bottom + 0.5) delta = Math.ceil(Math.min(rect.bottom - band.bottom, rect.top - band.top))
  if (delta === 0) return false
  const before = wrap.scrollTop
  wrap.scrollTop = Math.max(0, before + delta)
  scrollTop.value = wrap.scrollTop
  return wrap.scrollTop !== before
}

const infiniteScrollEnabled = computed(() =>
  !printing.value && !groupedRows.value && expandedRowIds.value.size === 0,
)

// Emit `load-more` when the scroll position is within the threshold of the bottom AND a next page exists.
// Safe to call on every scroll tick: the composable dedups overlapping fetches and ignores it past
// end-of-data, and an emit with no listener is a no-op (windowing specs mount without one).
function maybeLoadMore() {
  if (!infiniteScrollEnabled.value || !props.canLoadMore || !tableWrap.value) return
  const el = tableWrap.value
  const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
  if (distanceFromBottom <= LOAD_MORE_THRESHOLD_PX) emit('load-more')
}

function onTableScroll() {
  closeContextMenu()
  if (!tableWrap.value) return
  scrollTop.value = tableWrap.value.scrollTop
  maybeLoadMore()
}
function measureViewport() {
  if (!tableWrap.value) return
  const h = tableWrap.value.clientHeight
  if (h > 0) viewportHeight.value = h
  // First data row height (real layout) overrides the density fallback when available.
  const firstRow = tableWrap.value.querySelector<HTMLElement>('tbody tr.meta-grid__row')
  const rh = firstRow?.offsetHeight ?? 0
  if (rh > 0) measuredRowHeight.value = rh
  const firstGroupHeader = tableWrap.value.querySelector<HTMLElement>('tbody tr.meta-grid__group-header')
  const gh = firstGroupHeader?.offsetHeight ?? 0
  if (gh > 0) measuredGroupHeaderHeight.value = gh
  const firstGroupSubtotal = tableWrap.value.querySelector<HTMLElement>('tbody tr.meta-grid__group-subtotal')
  const gs = firstGroupSubtotal?.offsetHeight ?? 0
  if (gs > 0) measuredGroupSubtotalHeight.value = gs
  // #5863c: frozen-row `top` offsets stack under the real header height (its sticky-top position),
  // not the density-based row height fallback used for body rows.
  const headerRow = tableWrap.value.querySelector<HTMLElement>('thead tr')
  const hh = headerRow?.offsetHeight ?? 0
  if (hh > 0) measuredHeaderHeight.value = hh
  // The sticky aggregation footer covers the bottom of the scrollport (0 without one). Used by the row jump.
  measuredFootHeight.value = tableWrap.value.querySelector<HTMLElement>('tfoot.meta-grid__foot')?.offsetHeight ?? 0
  maybeKickWhenNotScrollable()
}

// A1: if the loaded rows don't fill the viewport (no scrollbar) yet a next page exists, a scroll event
// will never fire and accumulation would stall at one page. Kick one more fetch so the set grows until it
// either fills the viewport (then scroll takes over) or reaches end-of-data. Composable dedups + stops.
function maybeKickWhenNotScrollable() {
  if (!infiniteScrollEnabled.value || !props.canLoadMore || !tableWrap.value) return
  const el = tableWrap.value
  // Only when the wrap has REAL layout — clientHeight 0 means it isn't laid out yet (or jsdom with no
  // geometry); kicking then would fire spuriously before we know whether the content fills the viewport.
  if (el.clientHeight <= 0) return
  // Not scrollable: full content height fits within the visible viewport (allow a small slack).
  if (el.scrollHeight <= el.clientHeight + 1) emit('load-more')
}
// Keep the focused row inside the mounted window during keyboard navigation so arrow-keys never land on
// an un-rendered row. No-op when windowing is off or no row is focused.
// stickyBands (the footer row jump): row offsets start below the in-flow header, and the sticky aggregation footer
// covers the bottom, so a row below the view is scrolled until its bottom clears both. A keyboard move that changes
// the focused row goes through scrollJumpedRowIntoView too; a move within the row keeps the plain arithmetic.
function scrollFocusedRowIntoWindow(opts: { stickyBands?: boolean } = {}) {
  if (!tableWrap.value || focusRow.value < 0) return
  let rowTop = 0
  let rowBottom = 0
  if (groupedWindowEnabled.value) {
    const itemIndex = groupedDataItemIndexForNavIndex(focusRow.value)
    if (itemIndex < 0) return
    const offsets = groupedItemOffsets.value
    rowTop = offsets[itemIndex]
    rowBottom = offsets[itemIndex + 1]
  } else if (flatWindowEnabled.value) {
    rowTop = focusRow.value * rowHeightPx.value
    rowBottom = rowTop + rowHeightPx.value
  } else {
    return
  }
  const viewTop = tableWrap.value.scrollTop
  const viewBottom = viewTop + effectiveViewportHeight.value
  const bottomPad = opts.stickyBands ? headerHeightPx.value + measuredFootHeight.value : 0
  let next = viewTop
  if (rowTop < viewTop) next = rowTop
  else if (rowBottom + bottomPad > viewBottom) next = rowBottom + bottomPad - effectiveViewportHeight.value
  if (next !== viewTop) {
    tableWrap.value.scrollTop = next
    scrollTop.value = next
  }
}

function onBeforePrint() { printing.value = true }
function onAfterPrint() { printing.value = false }

onMounted(() => {
  const wrap = tableWrap.value
  // WebKit can mount before grid CSS loads. The unstyled wrap measures the entire table.
  if (document.readyState !== 'complete' && wrap && getComputedStyle(wrap).overflowY === 'visible') {
    window.addEventListener('load', measureViewport, { once: true })
  } else {
    measureViewport()
  }
  wrap?.addEventListener('scroll', onTableScroll, { passive: true })
  window.addEventListener('resize', measureViewport)
  window.addEventListener('beforeprint', onBeforePrint)
  window.addEventListener('afterprint', onAfterPrint)
})
onBeforeUnmount(() => {
  tableWrap.value?.removeEventListener('scroll', onTableScroll)
  window.removeEventListener('resize', measureViewport)
  window.removeEventListener('beforeprint', onBeforePrint)
  window.removeEventListener('afterprint', onAfterPrint)
  window.removeEventListener('load', measureViewport)
})
// Re-measure when the row set or density changes (e.g. page load swaps the rows / new first-row height).
watch([() => props.rows, () => props.rowDensity], () => {
  nextTick(measureViewport)
})

// --- GroupBy (nested / multi-level) ---
// Collapse state is CONTROLLED by the parent (persisted in view.config). collapsedGroups derives a Set
// from the prop for O(1) lookups; flipping a key is delegated upward via `toggle-group`. The keys are
// COMPOSITE path keys (per-level keys joined by GROUP_KEY_SEP) so a level-2 "A" can't collide with a
// level-1 "A"; collapsing a parent path hides every descendant.
// GROUP_KEY_SEP is U+001F (ASCII Unit Separator) — a non-printable control char that satisfies TWO
// constraints at once: (1) collision-safe — real group values (select/string/number/date display text)
// never contain it, so paths ["a b","c"] and ["a","b c"] stay DISTINCT where a printable separator (a
// space) would silently MERGE them, corrupting subtotal lookup and parent/child collapse; (2) PERSISTABLE
// — the composite path is stored in the view.config.groupCollapse.collapsedKeys jsonb column, and
// Postgres jsonb REJECTS U+0000 (NUL cannot be converted to text), so NUL — though impossible in PG text
// — cannot be the separator. U+001F stores fine in jsonb and is realistically never typed by users.
const collapsedGroups = computed<Set<string>>(() => new Set(props.collapsedGroupKeys ?? []))
const GROUP_KEY_SEP = '\u001f'
const GROUP_UNGROUPED = '__ungrouped__'

// ONE per-level normalizer used on BOTH the client page-row bucketing side AND the server-tree lookup
// side, so per-level key agreement holds by construction (the highest-risk silent-wrong bug otherwise).
// Empty cell / server null → the synthetic ungrouped key; everything else → String(val). Valid only
// because GROUPABLE_TYPES keeps group fields primitive (select/string/boolean/number/date).
function levelKey(val: unknown): string {
  return val == null || val === '' ? GROUP_UNGROUPED : String(val)
}
// The KEY stays the raw String(val) (server-tree agreement, above); only the LABEL is humanised. 客户反馈
// 2026-09-24 #4c (N5): a date-time group header shows the business wall clock the cells show, not the raw
// stored `…T01:00:00.000Z`; an unparseable key keeps its raw text.
function groupLabel(key: string, field?: MetaField): string {
  if (key === GROUP_UNGROUPED) return groupNoValue(isZh.value)
  if (field) return dateTimeExportText(field, key) ?? key
  return key
}

// Nested group node over the current page rows. `path` is the composite key (ancestor keys + own key).
interface RowGroup { key: string; path: string; label: string; level: number; rows: MetaRecord[]; count: number; children: RowGroup[] }

// Resolve the ordered group fields. `groupFields` (array) takes precedence; a present singular
// `groupField` is the BACKWARD-COMPAT one-level alias when the array is empty/absent.
const effectiveGroupFields = computed<MetaField[]>(() => {
  if (props.groupFields && props.groupFields.length > 0) return props.groupFields
  return props.groupField ? [props.groupField] : []
})

// Build the nested group tree by recursively bucketing `rows` over groupFields[level..].
function buildGroupTree(rows: MetaRecord[], level: number, parentPath: string): RowGroup[] {
  const field = effectiveGroupFields.value[level]
  if (!field) return []
  const map = new Map<string, MetaRecord[]>()
  for (const row of rows) {
    const key = levelKey(row.data[field.id])
    if (!map.has(key)) map.set(key, [])
    map.get(key)!.push(row)
  }
  // Insertion order = first-seen on this page (mirrors the prior single-level client behavior).
  const groups: RowGroup[] = []
  for (const [key, groupRows] of map) {
    const path = parentPath ? parentPath + GROUP_KEY_SEP + key : key
    groups.push({
      key,
      path,
      label: groupLabel(key, field),
      level,
      rows: groupRows,
      count: groupRows.length,
      children: buildGroupTree(groupRows, level + 1, path),
    })
  }
  return groups
}

const groupedRows = computed<RowGroup[] | null>(() => {
  if (effectiveGroupFields.value.length === 0) return null
  return buildGroupTree(filteredRows.value, 0, '')
})

// Controlled: flipping a collapse key is delegated upward — the parent owns + persists the Set.
function toggleGroup(path: string) {
  emit('toggle-group', path)
}

// Flat, ordered render-list driving the template (you cannot nest <tr>). Each item is tagged. Leaf-level
// data rows + a per-level subtotal item at every node boundary (deepest first). Collapsed subtrees are
// omitted entirely. `navIndex` is the data-only index (into displayRows) for keyboard-focus matching.
type GroupRenderItem =
  | { kind: 'header'; path: string; label: string; level: number; count: number; collapsed: boolean }
  | { kind: 'data'; row: MetaRecord; navIndex: number }
  | { kind: 'subtotal'; path: string; level: number }

const groupRenderItems = computed<GroupRenderItem[]>(() => {
  if (!groupedRows.value) return []
  const items: GroupRenderItem[] = []
  let navIndex = 0
  const walk = (nodes: RowGroup[]) => {
    for (const node of nodes) {
      const collapsed = collapsedGroups.value.has(node.path)
      items.push({ kind: 'header', path: node.path, label: node.label, level: node.level, count: node.count, collapsed })
      if (collapsed) continue
      if (node.children.length > 0) {
        walk(node.children)
      } else {
        for (const row of node.rows) {
          items.push({ kind: 'data', row, navIndex })
          navIndex += 1
        }
      }
      // subtotal AFTER the node's body (leaf rows or nested children) — one per level, ancestors last.
      items.push({ kind: 'subtotal', path: node.path, level: node.level })
    }
  }
  walk(groupedRows.value)
  return items
})

const renderableGroupItems = computed(() =>
  hasGroupSubtotals.value ? groupRenderItems.value : groupRenderItems.value.filter((item) => item.kind !== 'subtotal'),
)

const groupedWindowEnabled = computed(() =>
  !printing.value
  && !!groupedRows.value
  && renderableGroupItems.value.length > VIRTUALIZE_MIN_ROWS,
)

function groupRenderItemHeight(item: GroupRenderItem): number {
  if (item.kind === 'header') return groupHeaderHeightPx.value
  if (item.kind === 'subtotal') return groupSubtotalHeightPx.value
  return rowHeightPx.value
}

const groupedItemOffsets = computed(() => {
  const offsets: number[] = [0]
  let next = 0
  for (const item of renderableGroupItems.value) {
    next += groupRenderItemHeight(item)
    offsets.push(next)
  }
  return offsets
})

const groupedTotalHeight = computed(() => groupedItemOffsets.value[groupedItemOffsets.value.length - 1] ?? 0)

function groupedItemIndexAtOffset(pixelTop: number): number {
  const items = renderableGroupItems.value
  if (items.length === 0) return 0
  const offsets = groupedItemOffsets.value
  const clamped = Math.max(0, Math.min(pixelTop, groupedTotalHeight.value - 1))
  let lo = 0
  let hi = items.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2)
    if (offsets[mid] <= clamped) lo = mid
    else hi = mid - 1
  }
  return Math.min(items.length - 1, lo)
}

function groupedEndIndexAtOffset(pixelBottom: number): number {
  const items = renderableGroupItems.value
  if (items.length === 0) return 0
  const offsets = groupedItemOffsets.value
  const clamped = Math.max(0, Math.min(pixelBottom, groupedTotalHeight.value))
  let lo = 0
  let hi = items.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (offsets[mid] < clamped) lo = mid + 1
    else hi = mid
  }
  return Math.max(1, Math.min(items.length, lo))
}

const groupWindowStart = computed(() => {
  if (!groupedWindowEnabled.value) return 0
  return Math.max(0, groupedItemIndexAtOffset(scrollTop.value) - OVERSCAN_ROWS)
})

const groupWindowEnd = computed(() => {
  const items = renderableGroupItems.value
  if (!groupedWindowEnabled.value) return items.length
  const visibleEnd = groupedEndIndexAtOffset(scrollTop.value + effectiveViewportHeight.value)
  return Math.max(groupWindowStart.value + 1, Math.min(items.length, visibleEnd + OVERSCAN_ROWS))
})

const windowedGroupRenderItems = computed(() => {
  const items = renderableGroupItems.value
  if (!groupedWindowEnabled.value) return items
  return items.slice(groupWindowStart.value, groupWindowEnd.value)
})

function groupedDataItemIndexForNavIndex(navIndex: number): number {
  return renderableGroupItems.value.findIndex((item) => item.kind === 'data' && item.navIndex === navIndex)
}

// Flat list for keyboard nav (data rows only, respecting collapsed groups). Built from the same tree so
// it matches groupRenderItems' navIndex ordering exactly.
const displayRows = computed(() => orderedRows(false))

function orderedRows(includeCollapsed: boolean): MetaRecord[] {
  if (!groupedRows.value) return filteredRows.value
  const result: MetaRecord[] = []
  const walk = (nodes: RowGroup[]) => {
    for (const node of nodes) {
      if (!includeCollapsed && collapsedGroups.value.has(node.path)) continue
      if (node.children.length > 0) walk(node.children)
      else result.push(...node.rows)
    }
  }
  walk(groupedRows.value)
  return result
}

// Footer row jump watchers (see onRowJumpSubmit). Declared after displayRows / effectiveGroupFields, which they read.
// The requested page landed (or the load ended): focus the row if it is there now, otherwise drop the jump so a
// later, unrelated reload does not move the focus.
watch(
  [() => props.rows, () => props.startIndex, () => props.loading],
  () => {
    if (pendingRowJump.value === null || props.loading) return
    const target = pendingRowJump.value
    pendingRowJump.value = null
    focusLoadedRow(target)
  },
  { flush: 'post' },
)
// A change of view, search, page size or grouping invalidates the pending destination.
watch(
  [() => props.rangeContextKey, () => props.searchText, () => props.pageSize,
    () => JSON.stringify(effectiveGroupFields.value.map((f) => f.id))],
  () => {
    pendingRowJump.value = null
    rowJumpHint.value = null
  },
)

watch(collapsedGroups, () => {
  if (rowJumpHint.value === 'collapsed') rowJumpHint.value = null
})

function toggleSelectAll() {
  if (allSelected.value) selectedIds.value = new Set()
  else selectedIds.value = new Set(selectableRowIds.value)
  emit('selection-change', [...selectedIds.value])
}

function toggleSelectRow(recordId: string) {
  if (!rowAllowsAnyBulkAction(recordId)) return
  const s = new Set(selectedIds.value)
  if (s.has(recordId)) s.delete(recordId)
  else s.add(recordId)
  selectedIds.value = s
  emit('selection-change', [...s])
}

// Bulk actions filter the selection to rows that actually permit the
// requested action — so canEdit-only users selecting from a mixed grid
// can still bulk-edit, and canDelete-only buttons silently skip
// edit-only rows. This matches the per-action gating pattern in
// MultitableWorkbench.onBulkDelete which calls ensureCanDeleteRecord
// per row before issuing deletes.
function onBulkDelete() {
  const deletable = [...selectedIds.value].filter((id) => resolveRowActions(id).canDelete)
  if (deletable.length > 0) emit('bulk-delete', deletable)
}

// R-66: PLM rows in the selection (server-derived `deleteBlockedReason`) — never deletable, by anyone.
const selectedPlmBlockedCount = computed(() =>
  [...selectedIds.value].filter((id) => resolveRowActions(id).deleteBlockedReason === 'plm_row').length,
)
const bulkDeleteOnlyPlmRows = computed(() =>
  selectedPlmBlockedCount.value > 0 && ![...selectedIds.value].some((id) => resolveRowActions(id).canDelete),
)
const plmRowDeleteBlockedReason = computed(() => workbenchLabel('notice.plmRowDeleteBlocked', isZh.value))

// Batch restore (BS-4): emit the selected records the actor can edit (restore is a write). The server re-checks
// per record (row-deny / write-gate / version) in the preview + execute, so this is a coarse pre-filter only.
function onBulkRestore() {
  const restorable = [...selectedIds.value].filter((id) => resolveRowActions(id).canEdit)
  if (restorable.length > 0) emit('bulk-restore', restorable)
}

function onBulkEdit(mode: 'set' | 'clear') {
  const editable = [...selectedIds.value].filter((id) => resolveRowActions(id).canEdit)
  if (editable.length > 0) emit('bulk-edit', { mode, recordIds: editable })
}

watch(() => props.rows, (rows, previous) => {
  // Scrolling further only appends rows: what was ticked stays ticked. Any other replacement starts over.
  const appended = rows.length > previous.length && previous.every((row, index) => row.id === rows[index].id)
  if (!appended) selectedIds.value = new Set()
  // The workbench drops its copy of the selection on every change of the rows.
  else if (selectedIds.value.size) emit('selection-change', [...selectedIds.value])
})

const colSpan = computed(() => props.visibleFields.length + 1 + (props.enableMultiSelect ? 1 : 0))

const getSortDir = (fid: string) => props.sortRules.find((r) => r.fieldId === fid)?.direction ?? null
const isSortable = (f: MetaField) => !['link', 'lookup', 'rollup'].includes(f.type)
function resolveRowActions(recordId: string): MetaRowActions {
  return props.rowActionOverrides?.[recordId] ?? {
    canEdit: props.canEdit,
    canDelete: props.canDelete !== false,
    canComment: props.canComment !== false,
  }
}

// Record-locking (design #2278 follow-up): index rows so the lock indicator + lock/unlock action +
// read-only-while-locked visual can resolve a row's lock state by id without scanning.
const recordById = computed(() => {
  const map = new Map<string, MetaRecord>()
  for (const row of props.rows) map.set(row.id, row)
  return map
})
const isRowLocked = (recordId: string): boolean => recordById.value.get(recordId)?.locked === true
const canUnlockRow = (recordId: string): boolean => recordById.value.get(recordId)?.canUnlock === true
// Show the lock/unlock affordance per `canUnlock` (decision b): a LOCKED row shows "unlock" only to an
// actor the server says can unlock it; an UNLOCKED row shows "lock" to anyone who can edit the row.
function canShowLockAction(recordId: string): boolean {
  return isRowLocked(recordId) ? canUnlockRow(recordId) : resolveRowActions(recordId).canEdit
}

// B4: `!isFieldAlwaysReadOnly(f)` is ADDITIVE to `!fieldReadOnlyIds?.includes(f.id)` (the server-supplied,
// ID-threaded flag that already carries mirror/system/formula/lookup/rollup readOnly via
// deriveFieldPermissions) — a client-side mirror of the same predicate the server write paths reject on,
// so a mirror-link cell (or any field.property.mirrorOf/readOnly) is never editable even if the
// per-field permission map is stale, not yet loaded, or a future call site forgets to thread it.
// `!isFieldHumanWriteLocked(f)` is the same defense for a PLM-system column on a 备料 project sheet
// (`property.humanWriteLock`): no editor ever opens on it; copying it is unaffected.
const isPlainEditable = (recordId: string, f: MetaField) =>
  !isRowLocked(recordId) &&
  resolveRowActions(recordId).canEdit && EDITABLE.has(f.type) && !isSystemField(f) &&
  !isFieldAlwaysReadOnly(f) && !isFieldHumanWriteLocked(f) && !props.fieldReadOnlyIds?.includes(f.id)
// 人工补充行 B3 (ADR §3.4): a fillable column of a manual row — named by the workbench from /context's block — opens a
// single-cell editor although the PLM lock (and with it `fieldReadOnlyIds`) keeps the column read-only for every other
// row. Every other condition stays: the row's own lock, the row's canEdit, an editable type, never a system or
// always-read-only field. Only single-cell editing reads this (dblclick / Enter / type-to-edit); paste of the focused
// cell, range fill / paste and Yjs keep the plain rule — the editor of such a cell gets NO record id, so it never binds
// a Yjs document and its commit is the REST patch the workbench routes to PATCH …/manual-fields.
const manualRowRecordIdSet = computed(() => new Set(props.manualRowRecordIds ?? []))
const manualRowFieldIdSet = computed(() => new Set(props.manualRowFieldIds ?? []))
const isManualFillableCell = (recordId: string, fieldId: string) =>
  manualRowRecordIdSet.value.has(recordId) && manualRowFieldIdSet.value.has(fieldId)
const isEditable = (recordId: string, f: MetaField) =>
  isPlainEditable(recordId, f) || (
    isManualFillableCell(recordId, f.id) && !isRowLocked(recordId) &&
    resolveRowActions(recordId).canEdit && EDITABLE.has(f.type) && !isSystemField(f) && !isFieldAlwaysReadOnly(f)
  )
// 人工补充行 (OQ3): the row-head label — a display mark from the server's per-row actions, shown to every reader.
const isManualSupplementRow = (recordId: string) => isManualSupplementMarked(props.rowActionOverrides?.[recordId])
const isEditing = (rid: string, fid: string) => editCell.value?.recordId === rid && editCell.value?.fieldId === fid

function demandDateFor(recordId: string, fieldId: string) {
  const projection = props.effectiveDemandDates
  return projection?.fieldId === fieldId ? projection.byRecord.get(recordId) : undefined
}

function cellDisplayValue(row: MetaRecord, fieldId: string) {
  const date = demandDateFor(row.id, fieldId)
  return date ? date.effectiveDemandDate : row.data[fieldId]
}

function demandDateSource(recordId: string, fieldId: string) {
  const date = demandDateFor(recordId, fieldId)
  if (!date || !date.valid || date.status === 'needs_review') return manualRowLabel('date.needsReview', isZh.value)
  return manualRowLabel(date.status === 'manual' ? 'date.manual' : 'date.calculated', isZh.value)
}

function cellStyle(rid: string, fid: string, ci?: number, ri?: number) {
  const frozen = typeof ci === 'number' && isFrozen(ci)
  const frozenRow = typeof ri === 'number' && isFrozenRow(ri)
  // frozen cells need a definite width so the sticky-offset math is exact
  const w = frozen ? colWidth(fid) : props.columnWidths?.[fid]
  const widthStyle: Record<string, string> | undefined = w
    ? { width: `${w}px`, minWidth: `${w}px`, maxWidth: `${w}px` }
    : undefined
  const formatting = props.conditionalFormatting?.byRecordId.get(rid)
  const formatStyle = formatting
    ? composeStyleObject(undefined, formatting.cellStyles[fid])
    : undefined
  // Data bar (A5-1): render the bar as a left-anchored gradient on the cell.
  // Per design-lock §2.3 the bar takes the cell background; the operator rule's
  // textColor still applies, but its backgroundColor is dropped so the two
  // don't fight. Covers both the grouped and flat render paths (both call this).
  const scaleEntry = props.conditionalFormattingScale?.byField[fid]?.byRecordId[rid]
  // Each scale kind renders its own way: dataBar (A5-1) = left-anchored gradient;
  // colorScale (A5-2) = solid cell background; iconSet (A5-3) = a glyph rendered
  // in the cell template (see cellScaleIcon), no cell-style change. The barPct
  // guard keeps colorScale/iconSet out of the gradient path (no `undefined%`).
  const barEntry = scaleEntry && typeof scaleEntry.barPct === 'number' ? scaleEntry : undefined
  const colorScaleFill = scaleEntry && typeof scaleEntry.scaleColor === 'string' ? scaleEntry.scaleColor : undefined
  const scaleStyle: Record<string, string> | undefined = barEntry
    ? { backgroundImage: `linear-gradient(to right, ${barEntry.barColor} ${barEntry.barPct}%, transparent ${barEntry.barPct}%)` }
    : colorScaleFill
      ? { backgroundColor: colorScaleFill }
      : undefined
  // dataBar + colorScale take the cell background, so drop the operator rule's
  // backgroundColor (keep its textColor) to avoid two fills fighting.
  const effectiveFormat: Record<string, string> | undefined = (barEntry || colorScaleFill)
    ? (formatStyle?.color ? { color: formatStyle.color } : undefined)
    : formatStyle
  // frozen body cell: sticky-left and/or sticky-top + an OPAQUE bg (occludes scrolled-under
  // content). Preserve any conditional-formatting backgroundColor — only fall back to #fff when
  // formatting set none. (Row hover/selection tint is still not shown on frozen cells — accepted
  // MVP limitation; conditional formatting is NOT lost.) With a data bar present, the opaque base
  // is #fff so the gradient shows.
  // #5863c: a cell frozen on BOTH axes (frozen column ∩ frozen row) needs a HIGHER zIndex (3) than
  // either single-axis frozen cell (2) so it paints over a frozen-row-only or frozen-column-only
  // neighbor cell scrolling past it — see multitable-frozen-columns-grid.spec.ts.
  const frozenStyle: Record<string, string> | undefined = (frozen || frozenRow)
    ? {
        position: 'sticky',
        ...(frozen ? { left: `${frozenLeft(ci!)}px` } : {}),
        ...(frozenRow ? { top: `${frozenRowTop(ri!)}px` } : {}),
        zIndex: frozen && frozenRow ? '3' : '2',
        backgroundColor: colorScaleFill ?? effectiveFormat?.backgroundColor ?? '#fff',
      }
    : undefined
  // Over a scale fill, force a readable text color via a CSS var the cell-renderer
  // sign-colors inherit (see the `.meta-grid__cell--scale-fill` :deep rule). A
  // single neutral color can't be readable on every fill (color-scale spans
  // black→white), so pick dark/white by the fill's luminance. dataBar uses a
  // default dark (the bar is left-anchored; over-engineering per-bar isn't worth it).
  const scaleTextColor = colorScaleFill
    ? readableTextOn(colorScaleFill)
    : barEntry
      ? '#111827'
      : undefined
  const scaleTextVar: Record<string, string> | undefined = scaleTextColor
    ? { '--meta-grid-scale-text-color': scaleTextColor }
    : undefined
  if (!widthStyle && !effectiveFormat && !scaleStyle && !frozenStyle && !scaleTextVar) return undefined
  return { ...(widthStyle ?? {}), ...(effectiveFormat ?? {}), ...(scaleStyle ?? {}), ...(frozenStyle ?? {}), ...(scaleTextVar ?? {}) }
}

// Pick a readable text color (#111827 dark / #ffffff white) for a given fill hex,
// by perceived luminance (YIQ). Used so cell-renderer sign-colors don't go
// low-contrast over a color-scale fill (which can be any color incl. black/white).
function readableTextOn(hex: string): string {
  const h = hex.trim().replace(/^#/, '')
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.slice(0, 6)
  const n = parseInt(full, 16)
  if (!Number.isFinite(n)) return '#111827'
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255
  const yiq = (r * 299 + g * 587 + b * 114) / 1000
  return yiq >= 140 ? '#111827' : '#ffffff'
}

/** True when a cell carries a data-bar or color-scale fill (drives the scale-fill class). */
function cellHasScaleFill(rid: string, fid: string): boolean {
  const e = props.conditionalFormattingScale?.byField[fid]?.byRecordId[rid]
  return !!e && (typeof e.barPct === 'number' || typeof e.scaleColor === 'string')
}

/** B1-b: is this button cell's run in flight? (disables the button, prevents double-fire) */
function isButtonPending(rid: string, fid: string): boolean {
  return (props.buttonRunPending ?? []).includes(`${rid}:${fid}`)
}

// A5-3 icon set render: map an `iconKey` (`${set}:${index}`) to a glyph + color.
// The glyph table is shared with the authoring dialog (utils/scale-icons) so the
// in-dialog preview matches the grid render exactly.
function cellScaleIcon(rid: string, fid: string): ScaleIconGlyph | null {
  const entry = props.conditionalFormattingScale?.byField[fid]?.byRecordId[rid]
  if (!entry || typeof entry.iconKey !== 'string') return null
  return glyphForIconKey(entry.iconKey)
}

// ── frozen columns (left-prefix) ──────────────────────────────────────────
const FROZEN_DEFAULT_WIDTH = 160
const CHECK_COL_W = 36
const ROW_NUM_W = 56
const frozenCount = computed(() => frozenPrefixCount(props.visibleFields.map((f) => f.id), props.frozenLeftColumnIds ?? []))
function isFrozen(i: number) { return i < frozenCount.value }
function colWidth(fid: string) { return props.columnWidths?.[fid] ?? FROZEN_DEFAULT_WIDTH }
const stickyBaseLeft = computed(() => (props.enableMultiSelect ? CHECK_COL_W : 0) + ROW_NUM_W)
function frozenLeft(i: number) {
  let left = stickyBaseLeft.value
  for (let j = 0; j < i; j++) left += colWidth(props.visibleFields[j].id)
  return left
}
// base-fix (global): row-num sits AFTER check-col, not overlapping at left:0
const rowNumLeft = computed(() => (props.enableMultiSelect ? CHECK_COL_W : 0))
function onToggleFreeze(i: number) {
  if (i === frozenCount.value - 1) emit('set-frozen', [])
  else emit('set-frozen', props.visibleFields.slice(0, i + 1).map((f) => f.id))
}

// ── frozen top rows (#5863c) ────────────────────────────────────────────────
// FLAT/UNGROUPED PATH ONLY — the grouped-rows render path (server-side nested groups, subtotals,
// collapse) has no stable "first N rendered data rows" concept independent of collapse state, so
// row-freezing is intentionally a no-op there (isFrozenRow always false when groupedRows is truthy).
// The row-number context menu disables the freeze-rows action while grouping is active for the
// same reason (see the freeze-rows menu entry below).
const frozenTopRowsCountEffective = computed(() => {
  if (groupedRows.value) return 0
  return Math.max(0, Math.min(props.frozenTopRowCount ?? 0, filteredRows.value.length))
})
function isFrozenRow(ri: number) { return ri < frozenTopRowsCountEffective.value }
// Real layout override (measureViewport), falling back to the header's own padding/font math so the
// very first paint (before layout is measured) still offsets frozen rows below the header.
const HEADER_ROW_DEFAULT_HEIGHT = 37
const measuredHeaderHeight = ref(0)
const headerHeightPx = computed(() => (measuredHeaderHeight.value > 0 ? measuredHeaderHeight.value : HEADER_ROW_DEFAULT_HEIGHT))
function frozenRowTop(ri: number) { return headerHeightPx.value + ri * rowHeightPx.value }
function onToggleFreezeRows(ri: number) {
  if (frozenTopRowsCountEffective.value === ri + 1) emit('set-frozen-rows', 0)
  else emit('set-frozen-rows', Math.min(ri + 1, MAX_FROZEN_TOP_ROWS))
}

// ── aggregation footer (#4-3b-1): SERVER-RESPONSE ONLY, no local fallback ──
const AGG_NUMERIC_TYPES = new Set(['number', 'currency', 'percent', 'rating', 'duration', 'autoNumber'])
const AGG_FNS_NUMERIC = ['sum', 'avg', 'min', 'max', 'count', 'countNonEmpty', 'countDistinct']
const AGG_FNS_OTHER = ['count', 'countNonEmpty', 'countDistinct']
function aggFnOptions(field: MetaField): string[] {
  return AGG_NUMERIC_TYPES.has(field.type) ? AGG_FNS_NUMERIC : AGG_FNS_OTHER
}
const hasAnyAggregation = computed(() => Object.keys(props.aggregationConfig ?? {}).length > 0 || !!props.aggregateTooLarge)
function formatAggValue(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100)
}
// value comes ONLY from the server response (props.aggregates) — never computed from local rows
function aggValueDisplay(fieldId: string): string {
  const a = props.aggregates?.[fieldId]
  return a ? formatAggValue(a.value) : ''
}
// #4-3b-2a + nested grouping: server per-group subtotals, keyed by the COMPOSITE path key. The server
// tree is flattened with the SAME per-level normalizer (levelKey) + separator the client render tree
// uses, so a level-N subtotal looks up by the exact composite path of its render node — agreement holds
// by construction (the null-key group maps to GROUP_UNGROUPED on both sides).
const serverGroupAggByKey = computed(() => {
  const m = new Map<string, Record<string, { fn: string; value: number }>>()
  const walk = (nodes: ServerAggregateGroup[], parentPath: string) => {
    for (const node of nodes) {
      const key = levelKey(node.key)
      const path = parentPath ? parentPath + GROUP_KEY_SEP + key : key
      m.set(path, node.aggregates)
      if (node.children?.length) walk(node.children, path)
    }
  }
  walk(props.aggregateGroups ?? [], '')
  return m
})
// Has subtotals at all (at least the level-1 groups arrived from the server).
const hasGroupSubtotals = computed(() => hasAnyAggregation.value && !props.aggregateTooLarge && (props.aggregateGroups?.length ?? 0) > 0)
function groupAggValueDisplay(groupPath: string, fieldId: string): string {
  const a = serverGroupAggByKey.value.get(groupPath)?.[fieldId]
  return a ? formatAggValue(a.value) : ''
}
function onAggChange(fieldId: string, e: Event) {
  const v = (e.target as HTMLSelectElement).value
  emit('set-aggregation', { fieldId, fn: v || null })
}

function rowStyle(rid: string): Record<string, string> | undefined {
  const formatting = props.conditionalFormatting?.byRecordId.get(rid)
  if (!formatting?.rowStyle) return undefined
  return composeStyleObject(formatting.rowStyle, undefined)
}

function rowCommentAffordance(recordId: string) {
  return resolveRecordCommentAffordance(props.commentPresence?.[recordId])
}

function fieldCommentAffordance(recordId: string, fieldId: string) {
  return resolveFieldCommentAffordance(props.commentPresence?.[recordId], fieldId)
}

function rowCommentActionClass(recordId: string): string {
  return resolveCommentAffordanceStateClass('meta-grid__comment-action', rowCommentAffordance(recordId))
}

function fieldCommentActionClass(recordId: string, fieldId: string): string {
  return resolveCommentAffordanceStateClass('meta-grid__field-comment-action', fieldCommentAffordance(recordId, fieldId))
}

function onRowCommentKeydown(event: KeyboardEvent, recordId: string) {
  handleCommentAffordanceKeydown(event, () => emit('open-comments', recordId))
}

function onFieldCommentKeydown(event: KeyboardEvent, recordId: string, fieldId: string) {
  handleCommentAffordanceKeydown(event, () => emit('open-field-comments', { recordId, fieldId }))
}

const range = useGridRangeSelection({
  root: gridRoot,
  enabled: () => isGridRangeFillEnabled() && !!props.commitRange,
  editing: () => !!editCell.value,
  rows: () => displayRows.value,
  fields: () => props.visibleFields,
  contextKey: () => props.rangeContextKey ?? '',
  policyKey: () => JSON.stringify([props.canEdit, props.fieldReadOnlyIds, props.rowActionOverrides]),
  projectedDate: (recordId, fieldId) => {
    const date = demandDateFor(recordId, fieldId)
    if (!date) return undefined
    // A previous date retained for review is display-only. A filled date becomes a manual override.
    return date.valid === true && (date.status === 'calculated' || date.status === 'manual')
      ? date.effectiveDemandDate ?? null : null
  },
  // Range copies do not require an inline editor; the planner checks field types and structural locks.
  copyValue: (row, field) => {
    const value = cellDisplayValue(row, field.id)
    return isEmptyCellValue(value) ? '' : value
  },
  copyMatrix: async matrix => {
    const turn = rowCopyTurn
    const copied = await copyGridText(matrix)
    if (copied) retireCopiedRows(turn)
    return copied
  },
  canWrite: (recordId, field) => !isRowLocked(recordId) && resolveRowActions(recordId).canEdit
    && !props.fieldReadOnlyIds?.includes(field.id),
  commit: changes => props.commitRange!(changes),
  focus: point => {
    const row = displayRows.value[point.row]
    if (row) onCellClick(point.row, point.col, row.id)
    scrollFocusedRowIntoWindow()
  },
})

type ContextTarget = { recordId: string; fieldId?: string }
type CellPasteTarget = {
  recordId: string; fieldId: string; fieldDefinition: string; version: number; ri: number; ci: number
}
type CellPasteIntent = { target: CellPasteTarget; phase: 'reading' | 'shortcut' | 'stale' }
const contextMenu = ref<(ContextTarget & { x: number; y: number }) | null>(null)
const contextMenuSequence = ref(0)
const contextClipboardStatus = ref<MetaCoreLabelKey | null>(null)
const cellPasteIntent = shallowRef<CellPasteIntent | null>(null)
let recopy: { copied: boolean; target?: CellPasteTarget | (() => boolean) } | null = null
let clipboardSequence = 0
let rowCopyTurn = 0
const NATIVE_CONTEXT_TARGET = 'input, textarea, button, a, select, [contenteditable]:not([contenteditable="false"])'
// The row's own controls (checkbox, lock, expand, comments) have no useful browser menu: a right-click there means the row.
const NATIVE_ROW_CONTEXT_TARGET = 'input:not([type="checkbox"]), textarea, a, select, [contenteditable]:not([contenteditable="false"])'
const FOCUSED_CONTEXT_EDITOR = 'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]), textarea, select, [contenteditable]:not([contenteditable="false"])'
const TEXT_PASTE_TYPES = new Set(['string', 'number', 'boolean', 'date', 'dateTime', 'select'])

const contextAvailable = computed(() => !props.analysisOnly && !props.loading && !editCell.value)

/** The rows a row command covers: every checked row when the menu row is one of them, else that row alone. */
function contextRowIds(recordId: string): string[] {
  if (selectedIds.value.size < 2 || !selectedIds.value.has(recordId)) return [recordId]
  // Rows of a collapsed group stay ticked and count in the bar, so they are covered too.
  return orderedRows(true).filter(row => selectedIds.value.has(row.id)).map(row => row.id)
}

function manualCommandItem(
  id: string,
  labelKey: 'entry.copySibling' | 'entry.addChild',
  decision: { applicable: boolean; reason?: string | null } | undefined,
): MenuItem {
  const blocked = decision?.applicable === false
  return {
    id,
    label: manualRowLabel(labelKey, isZh.value),
    ...(blocked ? { disabled: true, hint: decision?.reason || undefined } : {}),
  }
}

function rowContextItems(recordId: string): MenuItem[] {
  const ids = contextRowIds(recordId)
  // With several checked rows only the commands that cover them all are offered; the rest would act on one of them.
  const single = ids.length === 1
  const open: MenuItem[] = [], clipboard: MenuItem[] = [], create: MenuItem[] = [], remove: MenuItem[] = []
  if (props.contextMenuEnabled) {
    if (single) open.push({ id: 'open-record', label: l('grid.openRecord') })
    if (single && resolveRowActions(recordId).canComment) open.push({ id: 'row-comments', label: l('grid.contextComments') })
    clipboard.push({ id: 'copy-rows', label: copyRowsLabel(ids.length, isZh.value) })
    if (props.canCopyAsNewRow && props.pasteRowCount) {
      clipboard.push({ id: 'paste-rows', label: pasteRowsLabel(props.pasteRowCount, isZh.value) })
    }
    if (props.canUseFillHistory && ids.some(id => resolveRowActions(id).canEdit && !isRowLocked(id))) {
      clipboard.push({
        id: 'use-fill-history',
        label: fillHistoryLabel('title', isZh.value),
        ...(ids.length > 200 ? { disabled: true, hint: fillHistoryLabel('limit', isZh.value) } : {}),
      })
    }
    const deletable = ids.filter(id => resolveRowActions(id).canDelete)
    if (deletable.length) remove.push({ id: 'delete-rows', label: deleteRowsLabel(deletable.length, isZh.value, ids.length) })
  }
  if (single) {
    if (props.canCopyAsNewRow) create.push({ id: 'copy-as-new-row', label: manualRowLabel('entry.copy', isZh.value) })
    const manualMenu = (props.canCopyManualSibling || props.canAddManualChild)
      ? props.manualRowMenuApplicability?.(recordId)
      : undefined
    if (props.canCopyManualSibling) create.push(manualCommandItem('manual-sibling', 'entry.copySibling', manualMenu?.sibling))
    if (props.canAddManualChild) create.push(manualCommandItem('manual-child', 'entry.addChild', manualMenu?.child))
    if (props.canPrefillManualRow) create.push({ id: 'prefill', label: manualRowLabel('entry.prefill', isZh.value) })
  } else if (props.canCopyAsNewRow) {
    create.push({ id: 'copy-as-new-rows', label: copyAsNewRowsLabel(ids.length, isZh.value) })
  }
  return [open, clipboard, create, remove].filter(group => group.length)
    .flatMap((group, index) => index ? [{ separator: true }, ...group] : group)
}

function locateContextCell(target: ContextTarget) {
  const ri = displayRows.value.findIndex(row => row.id === target.recordId)
  const ci = props.visibleFields.findIndex(field => field.id === target.fieldId)
  if (ri < 0 || ci < 0) return null
  return { row: displayRows.value[ri], field: props.visibleFields[ci], ri, ci }
}

function isSelectedRange(ri: number, ci: number): boolean {
  const selected = range.selection.value
  return !!selected && (selected.top !== selected.bottom || selected.left !== selected.right)
    && range.selected(ri, ci)
}

function canPasteContextCell(recordId: string, field: MetaField): boolean {
  return TEXT_PASTE_TYPES.has(field.type) && isPlainEditable(recordId, field)
}

function pasteTarget(row: MetaRecord, field: MetaField, ri: number, ci: number): CellPasteTarget {
  return { recordId: row.id, fieldId: field.id, fieldDefinition: JSON.stringify(field), version: row.version, ri, ci }
}

function currentPasteCell({ recordId, fieldId, fieldDefinition, version, ri, ci }: CellPasteTarget) {
  if (!contextAvailable.value || !props.contextMenuEnabled || range.enabled.value
    || focusRow.value !== ri || focusCol.value !== ci) return null
  const row = displayRows.value[ri]
  const field = props.visibleFields[ci]
  if (row?.id !== recordId || row.version !== version || field?.id !== fieldId
    || JSON.stringify(field) !== fieldDefinition
    || !canPasteContextCell(recordId, field)) return null
  return { row, field }
}

function contextItemsFor(target: ContextTarget): MenuItem[] {
  if (!contextAvailable.value) return []
  if (target.fieldId !== undefined) {
    const cell = props.contextMenuEnabled ? locateContextCell(target) : null
    if (!cell) return []
    const { row, field, ri, ci } = cell
    const selectedRange = isSelectedRange(ri, ci)
    const busy = range.busy.value || cellPasteIntent.value?.phase === 'reading'
    const items: MenuItem[] = [
      { id: 'copy-cell', label: l(selectedRange ? 'grid.contextCopyRange' : 'grid.contextCopyCell'), disabled: busy },
    ]
    if (canPasteContextCell(row.id, field)) {
      items.push({ id: 'paste-cell', label: l(selectedRange ? 'grid.contextPasteRange' : 'grid.contextPaste'), disabled: busy })
    }
    if (isEditable(row.id, field)) items.push({ id: 'edit-cell', label: l('grid.contextEditCell'), disabled: busy })
    // A cell offers cell commands only; the row commands are on its checkbox and number.
    return items
  }

  if (!displayRows.value.some(row => row.id === target.recordId)) return []
  return rowContextItems(target.recordId)
}

const contextItems = computed(() => contextMenu.value ? contextItemsFor(contextMenu.value) : [])

function closeContextMenu() {
  contextMenu.value = null
}

function cancelContextClipboard() {
  clipboardSequence++
  const intent = cellPasteIntent.value
  if (!intent) {
    contextClipboardStatus.value = null
    return
  }
  // Keep the canceled intent until the next native paste, which would otherwise use the new focused cell.
  if (intent.phase !== 'stale') cellPasteIntent.value = { ...intent, phase: 'stale' }
  contextClipboardStatus.value = recopy?.copied && recopy.target ? null : 'grid.contextTargetChanged'
}

// Notify the mounted grid even when the late completion belongs to a destroyed instance.
watch(() => !gridClipboard.pending && gridClipboard.uncertain, uncertain => {
  if (!uncertain) {
    if (contextClipboardStatus.value === 'grid.contextCopyUncertain') contextClipboardStatus.value = null
    return
  }
  cancelContextClipboard()
  range.invalidatePaste()
  if (gridRoot.value?.contains(document.activeElement)) contextClipboardStatus.value = 'grid.contextCopyUncertain'
}, { flush: 'sync' })

// A stale shortcut can be superseded by a successful grid copy AND an explicit new destination.
// A copy alone must never turn the old focus coordinates into a write after a sort or refresh.
async function copyGridText(matrix: unknown[][], limit?: number) {
  // Start before serialization: an invalid/oversized copy also supersedes an earlier success.
  const sequence = ++gridClipboard.sequence
  const overlapping = gridClipboard.pending
  gridClipboard.pending = true
  contextClipboardStatus.value = null
  const needsTarget = recopy || gridClipboard.uncertain || cellPasteIntent.value || range.hasPendingPaste()
  const attempt = needsTarget ? { copied: false } : null
  recopy = attempt
  let copied = false
  try {
    copied = await copyText(serializeClipboardMatrix(matrix, limit))
  } finally {
    if (sequence === gridClipboard.sequence) {
      gridClipboard.uncertain = !copied && (overlapping || gridClipboard.uncertain)
      gridClipboard.pending = false
    } else if (copied) {
      // Remember the overwrite even if a third copy is pending. Only its success restores trust.
      gridClipboard.uncertain = true
    }
  }
  if (sequence !== gridClipboard.sequence) return false
  if (contextClipboardStatus.value === 'grid.contextCopyPending') contextClipboardStatus.value = null
  if (attempt && recopy === attempt) {
    recopy.copied = copied
    if (copied && recopy.target) contextClipboardStatus.value = null
  }
  return copied
}

function canStartPaste(source: 'native' | 'menu') {
  if (gridClipboard.pending && source === 'native') {
    if (range.enabled.value && range.busy.value) range.status.value = 'PASTE_BUSY'
    else contextClipboardStatus.value = 'grid.contextCopyPending'
  } else if (gridClipboard.uncertain) contextClipboardStatus.value = 'grid.contextCopyUncertain'
  else return true
  return false
}

// A menu command may still establish a keyboard fallback while a copy is in flight.
// Never use a read that raced a write, even if the write resolved before the read.
async function readMenuClipboard() {
  const { sequence, pending } = gridClipboard
  const text = await readClipboardText()
  if (pending || sequence !== gridClipboard.sequence || gridClipboard.uncertain) throw new Error('Clipboard changed during read')
  return text
}

function selectRecopyTarget(ri: number, ci: number) {
  if (!recopy || !contextAvailable.value) return
  if (range.enabled.value) recopy.target = range.bindSelection(ri, ci)
  else {
    const row = displayRows.value[ri]
    const field = props.visibleFields[ci]
    recopy.target = row && field ? pasteTarget(row, field, ri, ci) : undefined
  }
  if (recopy.copied && recopy.target) contextClipboardStatus.value = null
}

const clipboardContext = computed(() => [props.rangeContextKey, props.currentPage, props.startIndex, props.pageSize,
  props.searchText, props.contextMenuEnabled, props.analysisOnly, props.loading])
watch(
  [clipboardContext, () => !!editCell.value, () => props.selectedRecordId, focusRow, focusCol],
  ([context, editing], [previous, wasEditing]) => {
    if (recopy && (context !== previous || editing !== wasEditing)) {
      // Keep the copy attempt, including a pending completion. A reload can put another
      // record under the old focus, so it must not become the anchor of a Shift selection.
      recopy.target = undefined
      if (context !== previous) clearCellFocus()
    }
    closeContextMenu()
    cancelContextClipboard()
    range.invalidatePaste()
  },
  { flush: 'sync' },
)

watch(() => {
  const intent = cellPasteIntent.value
  return !intent || intent.phase === 'stale' || !!currentPasteCell(intent.target)
}, valid => { if (!valid) cancelContextClipboard() }, { flush: 'sync' })

watch(contextItems, items => {
  if (!items.length) closeContextMenu()
}, { flush: 'sync' })
onBeforeUnmount(cancelContextClipboard)

function openContextMenu(target: ContextTarget, x: number, y: number): boolean {
  if (!contextItemsFor(target).some(item => !item.separator && !item.disabled)) {
    closeContextMenu()
    return false
  }
  cancelContextClipboard()
  gridRoot.value?.focus({ preventScroll: true })
  contextMenuSequence.value++
  contextMenu.value = { ...target, x, y }
  return true
}

function openPointerContext(event: MouseEvent, target: ContextTarget) {
  const hit = event.target
  const selection = window.getSelection()
  const selectedTextInGrid = selection && !selection.isCollapsed
    && gridRoot.value?.contains(selection.anchorNode) && gridRoot.value?.contains(selection.focusNode)
  if (event.defaultPrevented || event.shiftKey || (hit instanceof Element
    && hit.closest(target.fieldId === undefined ? NATIVE_ROW_CONTEXT_TARGET : NATIVE_CONTEXT_TARGET))
    || document.activeElement?.matches(FOCUSED_CONTEXT_EDITOR)
    || (target.fieldId !== undefined && selectedTextInGrid)) {
    closeContextMenu()
    return
  }
  if (!openContextMenu(target, event.clientX, event.clientY)) return
  event.preventDefault()
  event.stopPropagation()
}

function clearCellFocus() {
  focusRow.value = -1
  focusCol.value = -1
  range.clear()
}

function onRowNumberClick() {
  if (!props.contextMenuEnabled || editCell.value) return
  // The click still bubbles to the row's select-record handler. Retire the old cell and paste target.
  clearCellFocus()
  gridRoot.value?.focus({ preventScroll: true })
}

function onRowContext(event: MouseEvent, recordId: string) {
  openPointerContext(event, { recordId })
}

function onCellContext(event: MouseEvent, recordId: string, fieldId: string) {
  if (props.contextMenuEnabled) openPointerContext(event, { recordId, fieldId })
}

function onRangePaste() {
  if (!canStartPaste('menu')) return
  recopy = null
  cellPasteIntent.value = null
  cancelContextClipboard()
  gridRoot.value?.focus({ preventScroll: true })
  void range.paste(readMenuClipboard)
}

function onContextSelect(item: MenuItem) {
  const target = contextMenu.value
  if (!target) return
  const enabled = contextItems.value.some(action => action.id === item.id && !action.disabled)
  closeContextMenu()
  if (!enabled) return
  gridRoot.value?.focus({ preventScroll: true })

  if (item.id === 'open-record') emit('expand-record', target.recordId)
  if (item.id === 'row-comments') emit('open-comments', target.recordId)
  if (item.id === 'copy-rows') void copyContextRows(contextRowIds(target.recordId))
  if (item.id === 'paste-rows') emit('paste-rows', 'menu')
  if (item.id === 'copy-as-new-row') emit('copy-as-new-row', target.recordId)
  if (item.id === 'copy-as-new-rows') emit('copy-as-new-rows', contextRowIds(target.recordId))
  if (item.id === 'use-fill-history') emit('use-fill-history', contextRowIds(target.recordId))
  if (item.id === 'manual-sibling') emit('copy-manual-sibling', target.recordId)
  if (item.id === 'manual-child') emit('add-manual-child', target.recordId)
  if (item.id === 'delete-rows') {
    const ids = contextRowIds(target.recordId)
    emit('delete-rows', ids.filter(id => resolveRowActions(id).canDelete), ids.length)
  }
  if (item.id === 'prefill') emit('prefill-manual-row', target.recordId)

  const cell = target.fieldId !== undefined ? locateContextCell(target) : null
  if (!cell) return
  const { row, field, ri, ci } = cell
  const selectedRange = isSelectedRange(ri, ci)
  if (item.id === 'copy-cell') {
    if (selectedRange) void range.copy()
    else void copyContextCell(row, field)
  }
  if (item.id === 'paste-cell') {
    if (range.enabled.value) {
      if (!selectedRange) {
        focusRow.value = ri
        focusCol.value = ci
        range.select({ row: ri, col: ci })
      }
      onRangePaste()
    } else {
      void pasteContextCell(pasteTarget(row, field, ri, ci))
    }
  }
  if (item.id === 'edit-cell') {
    focusRow.value = ri
    focusCol.value = ci
    startEdit(row, field)
  }
}

/** Keep the plain value usable for a round trip; render structured fields as their user-visible text. */
function clipboardCellValue(row: MetaRecord, field: MetaField): unknown {
  const value = cellDisplayValue(row, field.id)
  // The formatter would write an empty cell, such as a link with nothing in it, as a dash.
  if (isEmptyCellValue(value)) return ''
  return typeof value === 'object' || field.type === 'createdBy' || field.type === 'modifiedBy' ? clipboardDisplayText(row, field, value) : value
}

function isEmptyCellValue(value: unknown): boolean {
  const blank = (item: unknown) => item === null || item === undefined || item === ''
  return Array.isArray(value) ? value.every(blank) : blank(value)
}

function clipboardDisplayText(row: MetaRecord, field: MetaField, value: unknown): string {
  return formatFieldDisplay({
    field, value, isZh: isZh.value,
    linkSummaries: props.linkSummaries?.[row.id]?.[field.id],
    personSummaries: props.personSummaries?.[row.id]?.[field.id],
    attachmentSummaries: props.attachmentSummaries?.[row.id]?.[field.id],
  })
}

/** A copied row is read in a spreadsheet: date-times, numbered codes and rich text as the grid shows them. Plain numbers stay numbers. */
function clipboardRowText(row: MetaRecord, field: MetaField): unknown {
  const value = cellDisplayValue(row, field.id)
  if (isRichLongTextField(field)) return richLongTextToPlainTextFE(value)
  return !isEmptyCellValue(value) && (field.type === 'autoNumber' || dateTimeExportText(field, value) !== null)
    ? clipboardDisplayText(row, field, value) : clipboardCellValue(row, field)
}

/** Text of the last row copy. It only says what the clipboard holds: the rows to add are kept by id. */
function isCopiedRowsText(text: string): boolean {
  const plain = (value: string) => value.replace(/\r\n?/g, '\n').replace(/\n$/, '')
  return rowsOnClipboard.text !== null && plain(text) === plain(rowsOnClipboard.text)
}

/** The rows go to the row clipboard by id and, as the visible columns' text, to the system clipboard. */
async function copyContextRows(recordIds: string[]) {
  const rows = recordIds.flatMap(id => filteredRows.value.find(row => row.id === id) ?? [])
  if (!rows.length) return
  const matrix = rows.map(row => props.visibleFields.map(field => clipboardRowText(row, field)))
  const [earlierCell, earlierRange] = [cellPasteIntent.value?.target, range.pasteTurn()]
  emit('copy-rows', rows.map(row => row.id))
  const sequence = ++clipboardSequence
  // Whole rows are never pasted back over cells, so the range limit (1000 cells: 25 rows of 40 columns) is not theirs.
  // With every column hidden there is no text to copy; the rows still wait.
  rowsOnClipboard.waiting = false
  const turn = ++rowCopyTurn
  const copied = props.visibleFields.length > 0 && await copyGridText(matrix, Infinity)
  // After a failed copy the system clipboard may still hold the rows of an earlier one: keep recognizing that text.
  if (copied) {
    Object.assign(rowsOnClipboard, { text: serializeClipboardMatrix(matrix, Infinity), waiting: turn === rowCopyTurn })
    // A cell chosen with 「粘贴」 before this copy was meant for the earlier clipboard, not for these rows.
    if (cellPasteIntent.value?.target === earlierCell) cellPasteIntent.value = null
    if (range.pasteTurn() === earlierRange) range.clearPendingPaste()
  }
  if (sequence !== clipboardSequence) return
  if (props.canCopyAsNewRow) contextClipboardStatus.value = copied ? 'grid.contextRowsCopied' : 'grid.contextRowsCopiedInApp'
  else contextClipboardStatus.value = copied ? 'grid.contextRowsCopiedText' : 'grid.contextClipboardError'
}

/** A later cell or range copy is what the user means to paste next: the waiting rows go, unless they were copied after it (`turn`). */
function retireCopiedRows(turn: number) {
  Object.assign(rowsOnClipboard, { text: null, waiting: false })
  if (turn !== rowCopyTurn) return
  if (props.pasteRowCount) emit('copy-rows', [])
}

async function copyContextCell(row: MetaRecord, field: MetaField) {
  const sequence = ++clipboardSequence
  const turn = rowCopyTurn
  const copied = await copyGridText([[clipboardCellValue(row, field)]])
  if (copied) retireCopiedRows(turn)
  if (sequence === clipboardSequence) contextClipboardStatus.value = copied ? 'grid.contextCopied' : 'grid.contextClipboardError'
}

function rejectContextPaste() {
  clearCellFocus()
  contextClipboardStatus.value = 'grid.contextTargetChanged'
}

function applyContextPaste(target: CellPasteTarget, text: string) {
  const cell = currentPasteCell(target)
  if (!cell) {
    rejectContextPaste()
  } else if (text === '') {
    contextClipboardStatus.value = 'grid.contextClipboardEmpty'
  } else if (!pasteCellText(cell.row, cell.field, text)) {
    contextClipboardStatus.value = 'grid.contextPasteInvalid'
  }
}

async function pasteContextCell(target: CellPasteTarget) {
  if (!canStartPaste('menu')) return
  recopy = null
  focusRow.value = target.ri
  focusCol.value = target.ci
  range.clearPendingPaste()
  const readable = canReadClipboardText()
  const intent: CellPasteIntent = { target, phase: readable ? 'reading' : 'shortcut' }
  contextClipboardStatus.value = null
  cellPasteIntent.value = intent
  if (!readable) {
    contextClipboardStatus.value = 'grid.contextPasteShortcut'
    return
  }

  let text: string
  try {
    text = await readMenuClipboard()
  } catch {
    if (cellPasteIntent.value === intent) {
      cellPasteIntent.value = { target, phase: 'shortcut' }
      contextClipboardStatus.value = 'grid.contextPasteShortcut'
    }
    return
  }
  if (cellPasteIntent.value === intent) {
    cellPasteIntent.value = null
    applyContextPaste(target, text)
  }
}

// D2 (grid-commit-reliability): a plain click on a DIFFERENT cell while an
// editor is open must not leave the old editor mounted holding a draft (the
// "dangling editor" bug — see confirmEdit/startEdit's matching guard below).
// This click doesn't open a new editor itself (single click never has),
// it only needs to close/commit whatever was open before moving focus.
function onCellClick(ri: number, ci: number, rid: string) {
  const fieldId = props.visibleFields[ci]?.id
  if (editCell.value && (editCell.value.recordId !== rid || editCell.value.fieldId !== fieldId)) {
    // B2 (客户反馈 2026-09-24 #4c, PR #6083 review item 3): the open editor holds a dateTime draft the
    // parser rejected. Closing it here would drop that text silently (confirmEdit commits the stale
    // staged value). Keep the editor — and its inline error — where it is and hand focus back to it;
    // the person fixes the text or presses Escape.
    if (invalidDateTimeDraftIsOnScreen()) {
      refocusEditorInput()
      return
    }
    confirmEdit()
    // The old editor's <input> just unmounted (its own DOM focus goes to
    // `document.body` per spec); return focus to the grid root so keyboard
    // nav (Enter/Arrows) keeps working without an extra click.
    refocusGridRoot()
  }
  focusRow.value = ri; focusCol.value = ci; emit('select-record', rid)
  selectRecopyTarget(ri, ci)
  if (fieldId) emit('cursor-focus', { recordId: rid, fieldId })
}

// B2: set by MetaCellEditor's `update:invalidDraft` while its dateTime draft is unparseable-and-flagged.
// Cleared whenever the editor closes (confirm / cancel / a new edit starts) and by the editor itself on
// unmount.
const editorInvalidDraft = ref(false)
/** Date or date-time text input while that editor is on screen — null once its row/field left the rendered set. */
function mountedDateTimeEditorInput(): HTMLInputElement | null {
  return gridRoot.value?.querySelector<HTMLInputElement>(
    '.meta-cell-editor input[data-meta-datetime-input], .meta-cell-editor [data-ms-date] input',
  ) ?? null
}
/**
 * Re-judge of PR #6083 (must-fix): block a cell switch ONLY while the editor that flagged the draft is
 * still on screen. A page change / filter / sort under virtualization / row delete / hide-field / view
 * switch can unmount the editor after it flagged the draft; trusting the flag alone would then send every
 * click to a `focus()` on nothing and lock the grid out of edit mode until a remount. When the editor is
 * gone the flag is stale: clear it and fall through to the pre-existing `confirmEdit()` path (which also
 * clears the stale `editCell`). The editor additionally reports `false` on unmount — two independent guards.
 */
function invalidDateTimeDraftIsOnScreen(): boolean {
  if (!editorInvalidDraft.value) return false
  if (mountedDateTimeEditorInput()) return true
  editorInvalidDraft.value = false
  return false
}
function refocusEditorInput() {
  nextTick(() => {
    mountedDateTimeEditorInput()?.focus()
  })
}

// Live cell-cursors: remote collaborators currently occupying a given cell (presentational highlight).
function hasRemoteCursor(recordId: string, fieldId: string): boolean {
  return (props.remoteCursorsByCell?.get(`${recordId}:${fieldId}`)?.length ?? 0) > 0
}

function startEdit(row: MetaRecord, field: MetaField) {
  if (!isEditable(row.id, field)) return
  if (isEditing(row.id, field.id) && (field.type === 'date' || field.type === 'dateTime')) return
  // D2: switching the edit target (dblclick a DIFFERENT cell than the one
  // currently open) must commit-or-close the previous editor first — never
  // let two drafts exist at once. A no-op when the previous draft's value is
  // unchanged (confirmEdit's own `value !== row.data[fieldId]` guard).
  if (editCell.value && (editCell.value.recordId !== row.id || editCell.value.fieldId !== field.id)) {
    // B2: never swap out an editor that is SHOWING an invalid dateTime draft (see onCellClick); a stale
    // flag from an editor that was torn down is cleared inside the check and the old path runs.
    if (invalidDateTimeDraftIsOnScreen()) {
      refocusEditorInput()
      return
    }
    confirmEdit()
  }
  yjsHandledCellKey.value = null
  editorInvalidDraft.value = false
  const opened = row.data[field.id] ?? null
  editCell.value = { recordId: row.id, fieldId: field.id, value: opened, opened }
}

// Commits the CURRENTLY open edit (if any) and closes it — the single
// canonical "close this editor" path reused by @confirm (Enter / native
// change), @blur-commit (click-away on the text/number/date branches),
// @tab-commit, and the cross-cell guards in startEdit/onCellClick above. Takes
// no row argument (unlike the pre-D2 signature) so every caller — including
// blur/Tab, which have no `row` in scope — can share it; the row is looked up
// by id via `recordById` (already built from `props.rows` for lock-state).
function confirmEdit() {
  if (!editCell.value) return
  const { recordId, fieldId, value } = editCell.value
  const row = recordById.value.get(recordId)
  // Row can be missing if it was paged/filtered away mid-edit — close
  // without emitting rather than dereferencing `row.data`.
  if (row) {
    // Skip the REST patch only when the editor signalled that Yjs carried
    // the edit for this exact cell. If the Yjs path was not active (flag
    // off, timeout, error) we stay on REST unchanged.
    const handledViaYjs = yjsHandledCellKey.value === cellKey(recordId, fieldId)
    // P3-2 (round 5): normalize ONLY the null/undefined distinction before
    // comparing — not '' or any other falsy value. `startEdit` stages a
    // never-before-set cell as `row.data[field.id] ?? null` (line above,
    // `?? null`), so an untouched edit session on a field that is `undefined`
    // in `row.data` (never written, vs. explicitly written `null`) staged
    // `null` while `row.data[fieldId]` itself stays `undefined` — the strict
    // `!==` below used to read that as a genuine change and emit
    // `patch-cell(..., null, ...)` on a plain type-to-edit-then-close-with-
    // no-typing, for a cell nothing about the user's session actually
    // touched. `''` must stay distinct from both (an explicit empty string is
    // a real, different value from "never set") — so this normalizes ONLY
    // `undefined -> null` on each side, not a general nullish/falsy
    // collapse.
    const normalize = (v: unknown): unknown => (v === undefined ? null : v)
    if (!handledViaYjs && normalize(value) !== normalize(row.data[fieldId])) {
      emit('patch-cell', recordId, fieldId, value, row.version)
    }
  }
  editCell.value = null
  yjsHandledCellKey.value = null
  editorInvalidDraft.value = false
}

function cancelEdit() { editCell.value = null; yjsHandledCellKey.value = null; editorInvalidDraft.value = false }

// Whether the open editor is an attachment cell's holding a remove or Clear all that its cell is not patched with yet:
// the deletes were answered, and the editor patches the cell when a click on another cell closes it (Escape closes it
// without patching). The workbench asks this before the grid's
// undo or redo, because until then the history's last step is an earlier, unrelated edit. Not once the editor's row
// has left the rows: closing the editor then patches nothing.
function attachmentEditPending(): boolean {
  const cell = editCell.value
  if (!cell || cell.value === cell.opened || !recordById.value.has(cell.recordId)) return false
  return props.visibleFields.some((field) => field.id === cell.fieldId && field.type === 'attachment')
}

// Share navigation order and collapsed-group visibility without enabling bulk actions.
const displayedRecords = computed(() => displayRows.value.map(({ id, version }) => ({ id, version })))
defineExpose({ attachmentEditPending, displayedRecords })

// D3: Enter commits via the same confirmEdit() as blur/Tab, then explicitly
// returns DOM focus to the grid root — the editor's <input> just unmounted,
// and without this "commit + close + keep focus on the same cell" (the
// chosen Enter semantics — Airtable-style, no auto-move-down) would only be
// a visual outline: the NEXT keystroke would go nowhere (focus fell to
// `document.body`). Reused by every @confirm source (Enter, and native
// change on select/boolean/rating/etc.), not just literal Enter presses —
// none of those other sources hand focus to anything else, so reclaiming it
// is safe/consistent for all of them.
function onEditorConfirm() {
  confirmEdit()
  refocusGridRoot()
}

// D2: click-away commit for the editor's blur-commit signal (see
// MetaCellEditor's `blur-commit` doc comment for which branches emit it).
// Deliberately does NOT refocus the grid — a blur means focus already moved
// somewhere else (another cell, the record panel, ...); stealing it back
// would fight the user.
function onEditorBlurCommit() {
  confirmEdit()
}

// D2: Tab / Shift+Tab inside the open editor = commit + move focus to the
// adjacent cell, opening nothing (matches the Enter semantics above — no
// auto-open). "Adjacent cell" rather than "next *editable* cell" (the
// literal task wording) to match the EXISTING arrow-key nav, which also does
// not skip read-only columns — introducing a different traversal rule for
// Tab-out-of-an-editor alone would be a bigger, less coherent behavior change
// than reusing the nav the grid already has everywhere else.
function onEditorTabCommit(shiftKey: boolean) {
  confirmEdit()
  moveFocusAfterEditorTab(!shiftKey)
  refocusGridRoot()
}

// Mirrors the ArrowRight/ArrowLeft wrap-to-next/prev-row logic in onKeydown
// below, but is intentionally a SEPARATE function rather than a shared
// extraction: onKeydown's non-editing Tab case has its own (pre-existing,
// out-of-scope) Shift+Tab quirk — see the comment on that switch-case — and
// reusing one function for both would risk carrying this new, correct
// direction handling into that unrelated path.
function moveFocusAfterEditorTab(forward: boolean) {
  const navRows = displayRows.value
  const maxC = props.visibleFields.length - 1
  const maxR = navRows.length - 1
  if (forward) {
    if (focusCol.value < maxC) focusCol.value++
    else if (focusRow.value < maxR) { focusRow.value++; focusCol.value = 0; emit('select-record', navRows[focusRow.value].id) }
  } else {
    if (focusCol.value > 0) focusCol.value--
    else if (focusRow.value > 0) { focusRow.value--; focusCol.value = maxC; emit('select-record', navRows[focusRow.value].id) }
  }
  scrollFocusedRowIntoWindow()
}

// Guarded by `!editCell.value` at fire time (not just at schedule time): if a
// NEW edit session opened in between (e.g. this callback was scheduled by an
// Enter-commit, and something reopened an editor before the microtask ran),
// stealing DOM focus back to the grid root would yank focus out of that
// freshly-opened, freshly-self-focused editor. Without this guard a stale
// refocus can even mask an unrelated bug: it blurs the reopened editor,
// and — because blur on the text/number/date branches now commits (D2) —
// that blur-triggered close can look indistinguishable from the reopen
// never having happened at all.
function refocusGridRoot() {
  nextTick(() => { if (!editCell.value) gridRoot.value?.focus() })
}

function openLinkPickerFromCell(recordId: string, field: MetaField) {
  cancelEdit()
  emit('open-link-picker', { recordId, field })
}

function openPersonPickerFromCell(recordId: string, field: MetaField) {
  cancelEdit()
  emit('open-person-picker', { recordId, field })
}

// A3: cell-editor opt-in payload (null = host did not enable → no button).
// `busy` (review F3) folds in the rate-limit countdown so the run button
// disables exactly like the drawer's aiBusy — never an enabled click that
// would only be refused by the composable guard.
const aiRunState = computed(() => (props.aiRunEnabled
  ? { pending: Boolean(props.aiRunPending), busy: Boolean(props.aiRunPending) || Boolean(props.aiRunBusy) }
  : null))

// A3: an AI run replaces the cell value server-side — close the edit session
// first so a stale editor draft can never overwrite the AI output on confirm.
// Review F3 guard: while the unified AI state is busy (in-flight elsewhere or
// rate-limit countdown) the composable would refuse the run anyway, so do NOT
// destroy the user's edit session — keep the editor open and no-op here.
function onAiRunFromCell(recordId: string, field: MetaField) {
  if (props.aiRunPending || props.aiRunBusy) return
  cancelEdit()
  emit('ai-run', recordId, field)
}

function copyFocusedCell() {
  if (focusRow.value < 0 || focusCol.value < 0) return
  const row = displayRows.value[focusRow.value]
  const field = props.visibleFields[focusCol.value]
  if (!row || !field) return
  void copyContextCell(row, field)
}

// The single cell's text, read with the same grammar as the range paste: a spreadsheet copies one cell as
// "abc\r\n" (and quotes cells holding tabs / line breaks), so the trailing line break goes and quoting is
// undone; a multi-cell copy contributes its top-left cell. Text that grammar rejects (e.g. a stray quote
// inside the value) is kept as typed, minus one trailing line break.
function singleCellClipboardText(text: string): string {
  try {
    return parseClipboardMatrix(text, Infinity)[0]?.[0] ?? ''
  } catch {
    return text.replace(/\r?\n$/, '')
  }
}

function pasteFocusedCell(text: string) {
  const row = displayRows.value[focusRow.value]
  const field = props.visibleFields[focusCol.value]
  if (!row || !field || text === '') return
  if (!pasteCellText(row, field, text)) contextClipboardStatus.value = 'grid.contextPasteInvalid'
}

function pasteCellText(row: MetaRecord, field: MetaField, text: string): boolean {
  // An empty clipboard (including image-only clipboard content) never clears a cell.
  if (text === '') return false
  // 人工补充行 B3: the PLAIN rule — a paste keeps treating a manual row's fillable cells as read-only (ADR §3.4).
  if (!isPlainEditable(row.id, field)) return false
  // person/multiSelect store array values server-side; pasting raw clipboard
  // text would be rejected by record-write-service's field validation (400).
  if (field.type === 'person' || field.type === 'multiSelect') return false
  try {
    const cellText = singleCellClipboardText(text)
    // A number cell pasted empty (e.g. a copied empty spreadsheet cell, "\n") is cleared, never 0.
    let value: unknown = field.type === 'number' ? (cellText.trim() === '' ? null : Number(cellText)) : cellText
    // NaN or Infinity would be serialized as null, clearing an existing number.
    if (typeof value === 'number' && !Number.isFinite(value)) return false
    if (field.type === 'boolean') value = clipboardValue(cellText, field)
    // 客户反馈 2026-09-24 #4c (S1): pasted date-time text is a BUSINESS wall clock (zone rule: explicit
    // non-UTC field zone, else the business zone), converted here to the UTC instant — never read in the
    // browser's zone. Text the parser rejects is sent as-is: the server applies the same grammar and
    // answers 400, which the grid surfaces as an error toast — not a silent drop.
    if (field.type === 'dateTime' && cellText.trim() !== '') {
      const ms = parseDateTimeTextToUtcMs(cellText, resolveDateTimeTimezone(field.property))
      if (ms !== null) value = new Date(ms).toISOString()
    }
    emit('patch-cell', row.id, field.id, value, row.version)
    return true
  } catch {
    return false
  }
}

// D4: isComposing (Chrome/Firefox) / keyCode 229 (older Safari/IME shims) /
// key === 'Process' (some IME shims report this literal key value during
// composition) all mean this keydown is part of an IME composition, not a
// real keystroke from the user. Guards the WHOLE grid-root handler (not just
// Enter/Escape) — harmless for other keys (arrow/copy/paste are not
// meaningful mid-composition either) and, combined with the length===1 check
// on the D1 type-to-edit branch below, means a composition keystroke can
// never seed a new edit nor reach the Enter/Escape switch cases.
function isGridComposingEvent(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229 || e.key === 'Process'
}

// P1 (grid-commit-reliability, round 2): D1's type-to-edit branch below must
// NOT seed/preventDefault a keydown whose real origin is a descendant
// interactive control (row-select checkbox, header select-all, expand
// button, bulk bar/pager buttons, footer aggregation <select>, ...) that
// merely happens to sit inside `.meta-grid` and so has this handler bubble
// to it. Without this check, pressing a printable key (Space included — the
// keyboard-activation key for a checkbox/button) while one of those controls
// has real DOM focus both suppresses its native activation (preventDefault)
// AND opens the editor on whatever cell focusRow/focusCol last pointed at,
// seeded with that character — silently overwriting that cell's value on
// the next click-away now that blur-commit (D2) is wired.
//
// Cells (`<td role="gridcell">`) are never independently focusable (no
// tabindex) — real DOM focus is either on `gridRoot` itself (the normal
// case; tabindex="0" on `.meta-grid`) or on one of those descendant
// controls once a click/Tab has focused it. So the allowlist is EXACT-
// ELEMENT: the event target IS the grid root, OR the target ITSELF is the
// specific gridcell `<td>` that currently matches focusRow/focusCol
// (defensive — cells aren't focusable today, so this arm is normally
// unreachable, but a future change that adds per-cell tabindex should not
// silently regress this guard). Anything else — including a descendant
// INSIDE that same focused `<td>` (an <input>/<button>/<select>/<textarea>/
// [contenteditable]/[role=checkbox], e.g. the per-cell field-comment button
// that renders precisely when its `<td>` is the focused one) — is rejected.
//
// P3-4 (round 3): this used to walk up via `target.closest('[role="gridcell"]')`
// before comparing dataset.ri/ci, which finds the ANCESTOR gridcell of a
// descendant too — so a focusable descendant of the CURRENTLY-focused `<td>`
// (the field-comment-action button is the one that actually renders there)
// passed this check even though the doc comment already claimed descendants
// were rejected. Reading `target.getAttribute('role')` directly instead of
// `closest()` means only an element that IS itself `role="gridcell"` can
// match — a descendant button has no such attribute of its own.
//
// P3-5 (round 3): also the single target gate for the REST of onKeydown's
// switch (Arrow/Tab/Enter/Escape) below — see that call site. Renamed from
// `isValidTypeToEditTarget` since it now guards more than just D1 seeding.
function isValidGridKeydownTarget(e: Event): boolean {
  return isGridOwnFocusElement(e.target as HTMLElement | null)
}
function isGridOwnFocusElement(el: HTMLElement | null): boolean {
  if (!el) return false
  if (el === gridRoot.value) return true
  if (el.getAttribute('role') !== 'gridcell') return false
  return Number(el.dataset.ri) === focusRow.value && Number(el.dataset.ci) === focusCol.value
}

function onGridFocusOut(e: FocusEvent) {
  // Without the async Clipboard API (plain HTTP by IP) a copy borrows the focus for a moment; nobody left the grid.
  if (isClipboardCopySource(e.relatedTarget)) return
  if (!(e.relatedTarget instanceof HTMLElement) || !isGridOwnFocusElement(e.relatedTarget)) {
    // Copy may focus a temporary textarea and restore grid focus in the same turn.
    const attempt = recopy
    if (attempt?.copied) attempt.target = undefined
    else if (attempt) queueMicrotask(() => {
      if (!isGridOwnFocusElement(document.activeElement as HTMLElement | null)) attempt.target = undefined
    })
    cancelContextClipboard()
    range.invalidatePaste()
  }
}

// Grid paste (Ctrl/Cmd+V, Shift+Insert, the browser's Paste command) — the ONE read path for keyboard
// paste. `paste` is a user gesture, so `event.clipboardData` is readable even in a non-secure context
// (plain-HTTP deployment by IP), where the async Clipboard API does not exist.
//
// The gate is by FOCUS, not by event target. A keydown is dispatched at the focused element, but a
// paste is dispatched at the element holding the caret: after a click on a cell's text, real Chrome
// fires it at the text span inside that cell while DOM focus is on the grid root (verified with
// Playwright, verification/cell-text-keyboard-paste.spec.ts). So: the focused element must be the grid
// root (or the focused gridcell itself), exactly what onKeydown's gate accepts; a focused descendant
// control (checkbox, button, the cell editor's input) keeps its native paste. Two more rules: never
// while a cell editor is open, and never when the caret sits inside an editable element.
// One exception: a right-click in the row's checkbox column leaves the caret on the checkbox, so the paste
// after 「复制此行」 is dispatched there. While copied rows wait to be pasted, their own text is taken from
// it, and only that: any other text there names no cell the user chose.
const PASTE_NATIVE_EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'
function isGridPasteEvent(e: ClipboardEvent): boolean {
  if (typeof document === 'undefined') return false
  if (!isGridOwnFocusElement(document.activeElement as HTMLElement | null)) return false
  const target = e.target
  if (!(target instanceof Element) || target === gridRoot.value) return true
  if (target.matches('input[type="checkbox"]')) return rowsOnClipboard.waiting && isCopiedRowsText(pasteEventText(e) ?? '')
  return !target.closest(PASTE_NATIVE_EDITABLE)
}
function onGridPaste(e: ClipboardEvent) {
  if (editCell.value || !isGridPasteEvent(e)) return
  const text = pasteEventText(e)
  if (text === null) return
  e.preventDefault()
  if (!canStartPaste('native')) return
  // Copied rows never spill their first column into the focused cell; the workbench asks before it adds them.
  // This holds in range mode too, where the text would otherwise overwrite the rows below the focused cell.
  // A cell or range chosen with the menu's 「粘贴」 keeps its own meaning.
  // Also while this sheet's permissions are still loading and the row menu is off.
  if (!cellPasteIntent.value && !range.hasPendingPaste() && isCopiedRowsText(text)) {
    recopy = null
    cancelContextClipboard()
    if (props.canCopyAsNewRow && props.pasteRowCount && rowsOnClipboard.waiting) emit('paste-rows', 'keyboard')
    else if (props.canCopyAsNewRow && !rowsOnClipboard.waiting) contextClipboardStatus.value = 'grid.contextCopyUncertain'
    else contextClipboardStatus.value = 'grid.contextRowsNotPasted'
    return
  }
  const retry = recopy
  const target = retry?.copied && retry.target
  recopy = null
  if (target && (typeof target === 'function' ? target() : currentPasteCell(target))) {
    cellPasteIntent.value = null
    range.clearPendingPaste()
  } else if (retry && !cellPasteIntent.value && !range.hasPendingPaste()) {
    // A remounted grid has no old shortcut to consume. Never reuse its stale focus.
    rejectContextPaste()
    return
  }
  const pendingRange = range.pastePendingText(text)
  if (pendingRange) {
    if (pendingRange === 'stale') {
      clearCellFocus()
      if (!range.enabled.value) contextClipboardStatus.value = 'grid.contextTargetChanged'
    }
    return
  }
  const intent = cellPasteIntent.value
  cellPasteIntent.value = null
  cancelContextClipboard()
  if (intent) {
    if (intent.phase === 'stale') rejectContextPaste()
    else applyContextPaste(intent.target, text)
    return
  }
  if (range.pasteText(text, { row: focusRow.value, col: focusCol.value })) return
  pasteFocusedCell(text)
}

function openKeyboardContext(e: KeyboardEvent): boolean {
  if (e.altKey || e.ctrlKey || e.metaKey || (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10'))) return false
  const row = displayRows.value[focusRow.value]
  const field = props.visibleFields[focusCol.value]
  const cell = props.contextMenuEnabled && row && field
    ? gridRoot.value?.querySelector<HTMLElement>('.meta-grid__cell--focused') : null
  const recordId = props.selectedRecordId
  const anchor = cell ?? gridRoot.value?.querySelector<HTMLElement>('.meta-grid__row--selected > .meta-grid__row-num')
  const target = cell ? { recordId: row.id, fieldId: field.id } : recordId ? { recordId } : null
  if (!anchor || !target) return false
  const { left, bottom } = anchor.getBoundingClientRect()
  if (e.repeat || openContextMenu(target, left, bottom)) {
    e.preventDefault()
    e.stopPropagation()
    return true
  }
  return false
}

function onKeydown(e: KeyboardEvent) {
  if (isGridComposingEvent(e)) return
  // P3-3 (round 4): the SINGLE target gate for this ENTIRE handler — mod+c/v copy/paste, D1's
  // type-to-edit seed, AND the Enter/Tab/Arrow/Escape switch below all now sit behind this one
  // call, folded in from what used to be three separate call sites (D1 carried its own inline
  // `&& isValidGridKeydownTarget(e)`, the switch had a second copy just above it, and mod+c/v had
  // NONE at all). That third gap meant a descendant control's own Ctrl+C/Ctrl+V — e.g. copying text
  // selected inside a focusable descendant with its own clipboard semantics — fired
  // copyFocusedCell()/pasteFocusedCell() against whatever cell focusRow/focusCol last pointed at,
  // instead of leaving the descendant's own default alone (same "hijacked by name, not by real
  // target" defect the D1/P3-5 fixes already closed for typing and Enter/Tab/Arrow/Escape). Keeping
  // ONE gate (rather than three copies that could drift) means removing it reds every one of those
  // paths at once — see isValidGridKeydownTarget's doc comment above for the allowlist itself.
  if (!isValidGridKeydownTarget(e)) return
  if (openKeyboardContext(e)) return
  if (range.keydown(e, { row: focusRow.value, col: focusCol.value })) return
  const mod = e.metaKey || e.ctrlKey
  if (mod && e.key === 'c' && !editCell.value) { e.preventDefault(); copyFocusedCell(); return }
  // Ctrl/Cmd+V: deliberately NOT preventDefault-ed — the browser's native paste event must fire, and
  // onGridPaste reads it (the async Clipboard API is absent on a plain-HTTP deployment).
  if (mod && e.key === 'v' && !editCell.value) return
  if (editCell.value) return
  const navRows = displayRows.value
  const maxR = navRows.length - 1, maxC = props.visibleFields.length - 1
  // Record inspector v3 (2026-09-05, PR-A §1.1/§1.5): Shift+Space on a focused row opens the
  // inspector. Dispatched HERE, strictly BEFORE the D1 type-to-edit printable-key branch below —
  // `e.key === ' '` has `.length === 1`, so without this branch running first, Shift+Space on an
  // editable string cell would fall into D1 and seed the editor with a literal space character
  // (verified against this exact head: #5481's D1 branch is gated only on `!mod && !e.altKey`,
  // which Shift does not set). Bare Space (no Shift) is UNCHANGED — it still reaches D1 below and
  // types, per #5481 (the design's own grounding-facts note: Proposal 1's bare-Space open was stale
  // against this head and is replaced by Shift+Space for exactly this reason). Gated on
  // `focusRow`/`focusCol` (a real focused row), not `editCell` a second time (already returned above).
  if (!props.analysisOnly && e.shiftKey && !mod && !e.altKey && e.key === ' ' && focusRow.value >= 0) {
    const r = navRows[focusRow.value]
    if (r) {
      e.preventDefault()
      emit('expand-record', r.id)
    }
    return
  }
  // D1: type-to-edit. A printable single character on a focused, editable
  // string/number cell opens the editor with the draft SEEDED (replace, not
  // appended) to that character, consuming the keystroke (preventDefault) so
  // it isn't ALSO typed once the editor mounts — and, for a plain <div>
  // holding focus, preventDefault also stops incidental browser defaults
  // (e.g. Space triggering a page-scroll).
  //   - string: any printable single character seeds the draft as-is.
  //   - number: seeding is restricted to DIGITS 0-9 only (not '.'/'-') so the
  //     seeded draft is always a clean, finite Number — never a string typed
  //     into a numeric column, and never NaN from a lone '-' or '.'. This is
  //     a deliberate narrowing versus the string case: decimals/negatives
  //     remain fully editable via dblclick, or by continuing to type after
  //     the digit seed (onNumberInput re-parses the whole field each
  //     keystroke, same as always).
  //   - boolean/date/select/link/attachment/person/multiSelect/dateTime (the rest of EDITABLE): NOT
  //     seeded — a checkbox/date/dropdown/picker has no meaningful "replace
  //     with one printable character" semantics.
  //
  //   P2 (round 5): a `string` field that renders as the date-like
  //     `<input type="date">` branch (`isDateLikeStringField` — by field-name
  //     convention, e.g. "Due Date", or because the current value already
  //     looks like an ISO date; the SAME predicate MetaCellEditor's own
  //     `isDateLike` uses to choose that branch) is excluded from the string
  //     seed above and falls through to `undefined`/not-seeded — treated
  //     exactly like the real `date` field type just above: a date picker has
  //     no meaningful "replace with one printable character" semantics
  //     either, seeded or not. Before this exclusion, seeding a bare
  //     character (e.g. '5') into `modelValue` opened a `type="date"` input
  //     whose `:value` binding can't parse a single digit — it rendered
  //     EMPTY — while blur-commit (D2) would still commit that raw character
  //     verbatim over the cell's real value on click-away: a picker showing
  //     nothing, committing something. Checked against `r.data[f.id]`
  //     (matching `isDateLike`'s own `props.modelValue` read at render time),
  //     not the yet-to-be-typed seed character.
  //
  //   P1 (round 4, superseding P3-1/round 3): a Yjs-eligible `string` cell
  //   (`isYjsTextEligible` — the SAME condition MetaCellEditor uses to decide
  //   whether to CONSTRUCT a live binding at all) is a carve-out from the
  //   seed-with-e.key rule above ONLY when `isYjsCollabEnabled()` — the SAME
  //   build-flag helper `useYjsCellBinding` itself gates on — is also true.
  //   Round 3's version of this carve-out checked eligibility alone, so with
  //   the flag off (the default: `VITE_ENABLE_YJS_COLLAB` unset) it fired for
  //   every populated, recordId-wired string cell even though no live binding
  //   was ever going to be constructed to catch the keystroke — the editor
  //   opened EMPTY on a printable key (the keystroke silently discarded) and
  //   a plain click-away then blur-committed that empty draft, erasing the
  //   cell. Consulting the flag here fixes that: flag OFF (default) falls
  //   straight through to the normal string-seed branch below, byte-
  //   identical to a non-eligible string cell.
  //
  //   Flag ON + eligible: still preventDefault AND stopPropagation (P3-1,
  //   round 5 — preventDefault alone stops the browser's OWN default action
  //   for the key, e.g. Space-scroll or Firefox quick-find on '/', but does
  //   NOT stop the keydown from continuing to bubble; an ancestor listener
  //   that never reads `defaultPrevented` — e.g. the workbench's own
  //   shortcuts-overlay '?' handler — still observes it. A round-4 version of
  //   this comment claimed preventDefault alone was sufficient; it was not:
  //   without stopPropagation, seeding '?' both opened this editor AND
  //   toggled the workbench's shortcuts overlay from the same keydown) and
  //   still open the editor immediately — but stage the ROW'S CURRENT VALUE, never the
  //   typed character and never ''. This is exactly `startEdit`'s own seed
  //   (`row.data[field.id] ?? null`, see that function) minus the keystroke:
  //   type-to-edit on a Yjs-eligible cell degrades to "open the editor as if
  //   Enter had been pressed". The pressed character itself is not applied —
  //   forwarding a pre-activation draft into Y.Text once the async binding
  //   connects is the same unsafe "nobody synced yet" vs. "a collaborator
  //   just synced empty" ambiguity documented in the removed P3-B watcher
  //   (round 2, MetaCellEditor git history); flag-ON collaborative editing is
  //   a follow-up owner decision, not attempted here.
  //   `groupedRows.value ? null : r.id` mirrors exactly what the template
  //   wires as `:record-id` on MetaCellEditor for each render path (the
  //   grouped-rows branch passes no `record-id` at all) — grouped-mode
  //   string cells are therefore never Yjs-eligible (regardless of the flag)
  //   and keep seeding normally.
  if (!mod && !e.altKey && e.key.length === 1 && focusRow.value >= 0 && focusCol.value >= 0) {
    const r = navRows[focusRow.value]
    const f = props.visibleFields[focusCol.value]
    if (r && f && isEditable(r.id, f)) {
      if (isYjsCollabEnabled() && isYjsTextEligible(f, props.disableCollaboration || groupedRows.value ? null : r.id, r.data[f.id])) {
        e.preventDefault()
        e.stopPropagation()
        yjsHandledCellKey.value = null
        editCell.value = { recordId: r.id, fieldId: f.id, value: r.data[f.id] ?? null }
        return
      }
      const seedValue: unknown =
        f.type === 'string' && !isDateLikeStringField(f, r.data[f.id]) ? e.key
        : f.type === 'number' && /^[0-9]$/.test(e.key) ? Number(e.key)
        : undefined
      if (seedValue !== undefined) {
        e.preventDefault()
        e.stopPropagation()
        yjsHandledCellKey.value = null
        editCell.value = { recordId: r.id, fieldId: f.id, value: seedValue }
        return
      }
    }
  }
  // P3-5 (round 3, same target-rejection rule as D1 above, pre-existing
  // defect fixed under the same rule): without the single gate at the top of
  // this handler, Enter/Tab/Arrows/Escape fired on a DESCENDANT interactive
  // control (the row-expand button, the lock-toggle button, the row-select
  // checkbox, a pager/bulk-bar button, ...) would be hijacked by this switch
  // purely because the keydown bubbled up into `.meta-grid` — e.g. Enter on
  // the expand button preventDefault'd AND opened the cell editor on
  // whatever focusRow/focusCol last pointed at; Tab from the row checkbox
  // preventDefault'd and moved the grid's OWN focus cursor instead of
  // letting native Tab order continue past the checkbox. The top-of-handler
  // `isValidGridKeydownTarget` gate (see its call site and doc comment
  // above) covers this switch too — descendant controls keep their native
  // keyboard behaviour untouched. (Round 4: this used to be a SECOND call to
  // the same check, right here; collapsed into the single top-of-handler
  // gate — see that call site's doc comment for why a second copy would
  // have made some P3-4/P3-5 mutations non-discriminating.)
  const rowBefore = focusRow.value
  const colBefore = focusCol.value
  switch (e.key) {
    case 'ArrowDown': e.preventDefault(); if (focusRow.value < maxR) { focusRow.value++; if (focusCol.value < 0) focusCol.value = 0; emit('select-record', navRows[focusRow.value].id) } break
    case 'ArrowUp': e.preventDefault(); if (focusRow.value > 0) { focusRow.value--; emit('select-record', navRows[focusRow.value].id) } break
    // Pre-existing, out-of-scope quirk (left untouched): this case matches
    // 'Tab' regardless of e.shiftKey, so a non-editing Shift+Tab moves focus
    // FORWARD here (same as plain Tab) instead of backward — unrelated to
    // the grid-commit-reliability work, which only touches Tab INSIDE an
    // open editor (see onEditorTabCommit / moveFocusAfterEditorTab above).
    case 'ArrowRight': case 'Tab':
      if (e.key === 'Tab' && !e.shiftKey) e.preventDefault()
      if (e.key === 'ArrowRight') e.preventDefault()
      if (focusCol.value < maxC) focusCol.value++
      else if (focusRow.value < maxR) { focusRow.value++; focusCol.value = 0; emit('select-record', navRows[focusRow.value].id) }
      break
    case 'ArrowLeft': e.preventDefault();
      if (focusCol.value > 0) focusCol.value--
      else if (focusRow.value > 0) { focusRow.value--; focusCol.value = maxC; emit('select-record', navRows[focusRow.value].id) }
      break
    case 'Enter': e.preventDefault();
      if (focusRow.value >= 0 && focusCol.value >= 0) { const r = navRows[focusRow.value]; const f = props.visibleFields[focusCol.value]; if (r && f) startEdit(r, f) }
      break
    case 'Escape': e.preventDefault(); focusRow.value = -1; focusCol.value = -1; break
  }
  // A1: after a vertical move, keep the focused row inside the rendered window so arrow-keys never land
  // on an un-mounted row (no-op when windowing is off / no focus).
  // R78 known limitation e: a move that changes the focused row (Up/Down, and Left/Right/Tab wrapping to another row)
  // scrolls exactly like the footer row jump, so the row ends fully inside the band between the sticky header (or
  // frozen top rows) and the aggregation footer, windowed or not. A move within the row keeps the plain arithmetic.
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Tab') {
    if (focusRow.value !== rowBefore || focusCol.value !== colBefore) {
      range.select({ row: focusRow.value, col: focusCol.value })
      selectRecopyTarget(focusRow.value, focusCol.value)
    }
    if (focusRow.value !== rowBefore && focusRow.value >= 0) scrollJumpedRowIntoView()
    else scrollFocusedRowIntoWindow()
  }
}
</script>

<style scoped>
.meta-grid__cell--range { box-shadow: inset 0 0 0 1px #4b76d9; background-image: linear-gradient(#3975f014, #3975f014); user-select: none; }
.meta-grid__cell--range-preview { outline: 2px dashed #4b76d9; outline-offset: -2px; }
.meta-grid__fill-handle { position: absolute; right: 0; bottom: 0; width: 9px; height: 9px; padding: 0; border: 1px solid white; background: #3567c9; cursor: crosshair; z-index: 3; }
.meta-grid {
  position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; outline: none;
  /* The grid is its own stacking context, so its sticky z-index tiers (header corner 5, frozen header 4,
     ... see `thead .meta-grid__check-col` below) stay LOCAL: without this they compete with the host page
     (e.g. MultitableWorkbench's narrow-width rail drawer, z-index 5 in the same parent context, which the
     later-in-DOM grid corner would tie and paint over). */
  isolation: isolate;
  border: 1px solid var(--ms-border-light, #e7e8ec);
  border-radius: var(--ms-radius-lg, 12px);
  background: var(--ms-bg-card, #fff);
  box-shadow: var(--ms-shadow-card, 0 1px 2px rgba(31,35,41,.04), 0 8px 24px rgba(31,35,41,.06));
  overflow: hidden;
}
.meta-grid__table-wrap { flex: 1; overflow: auto; }
/* Header-only refinements: target thead specifically so the shared
   row-num/check-col classes (also used on body td) keep their existing
   body-row appearance — only the header cells adopt the panel/token look.
   #5863: these corner cells sit at the intersection of the left-sticky row-num/
   check-col stack and the sticky-top header row, so they need BOTH `top: 0`
   and a zIndex above everything that can scroll underneath them.
   Customer field report 2026-10-21 (#5): the corner used to share tier 3 with
   the plain (scrolling) `.meta-field-header` cells, and on a z-index tie the
   later DOM sibling paints on top — so once the grid was scrolled right far
   enough, a scrolled-away header cell slid over the corner and hid the
   select-all checkbox. Stacking tiers (top to bottom):
     5  header corner (this rule)
     4  frozen header cell (MetaFieldHeader.vue, frozenLeft set)
     3  plain header cell (MetaFieldHeader.vue); frozen-row check/row-num and
        frozen-row x frozen-column body cells (cellStyle)
     2  frozen body cell (cellStyle)
     1  body check-col / row-num
   The corner must stay strictly above 4 and 3, never tie with them. These tiers
   are local to `.meta-grid` (isolation: isolate), never compared with the
   host page's overlays. */
thead .meta-grid__row-num,
thead .meta-grid__check-col {
  background: var(--ms-bg-card, #fff);
  border-bottom: 1px solid var(--ms-border-light, #e7e8ec);
  position: sticky;
  top: 0;
  z-index: 5;
}
.meta-grid__table { width: 100%; border-collapse: collapse; font-size: 13px; }
.meta-grid__row-num { width: 56px; min-width: 56px; text-align: center; color: #999; font-size: 12px; background: #f9fafb; border-bottom: 1px solid #eee; border-right: 1px solid #eee; padding: 6px 4px; position: sticky; left: 0; z-index: 1; }
.meta-grid__row-num > span { display: inline-flex; align-items: center; justify-content: center; }
/* 人工补充行 (OQ3): the row-head label — a block under the row number, so the fixed 56px column (ROW_NUM_W, the
   frozen-column offsets) keeps its width. */
.meta-grid__row-num > span.meta-grid__manual-row-tag { display: block; width: fit-content; margin: 2px auto 0; padding: 0 3px; font-size: 10px; line-height: 14px; color: #8a5a00; background: #fdf6ec; border: 1px solid #f5dab1; border-radius: 3px; white-space: nowrap; }
.meta-grid__check-col { position: sticky; z-index: 1; }
.meta-grid__row { transition: background 0.1s; content-visibility: auto; contain-intrinsic-size: auto 36px; }
/* #5863c: a frozen-top row is always rendered (never virtualized away, see windowRows/isFrozenRow)
   and pinned by its own cells' `position: sticky; top: ...` (see cellStyle) — `content-visibility:
   auto` would otherwise let the browser skip its layout/paint once scrolled "off" its ORIGINAL flow
   position, which fights the sticky offset. */
.meta-grid__row--frozen-top { content-visibility: visible; }
.meta-grid__row-pin { border: none; background: none; cursor: pointer; padding: 0 2px; margin-left: 4px; font-size: 11px; line-height: 1; opacity: 0; transition: opacity 0.12s; vertical-align: middle; }
.meta-grid__row-num:hover .meta-grid__row-pin { opacity: 0.4; }
.meta-grid__row-pin:hover { opacity: 0.85; }
.meta-grid__row-pin--on { opacity: 0.9; }
.meta-grid__row-pin:disabled, .meta-grid__foot-fn:disabled { cursor: not-allowed; }
.meta-grid__row:hover { background: var(--ms-bg-page, #f5f6f8); }
.meta-grid__row--selected, .meta-grid__row--focused { background: #ecf5ff; }
.meta-grid__demand-date-source { margin-inline-start: 4px; color: var(--text-secondary, #555); }
.meta-grid__cell { position: relative; padding: 6px 12px; border-bottom: 1px solid #eee; overflow: hidden; text-overflow: ellipsis; cursor: default; }
.meta-grid__cell--editing { padding: 2px 4px; background: #fff; }
.meta-grid__cell--readonly { color: #666; }
.meta-grid__cell--focused { outline: 2px solid #409eff; outline-offset: -2px; }
/* The row an open menu acts on; opening it does not move the selection. */
.meta-grid__row--menu > td { box-shadow: inset 0 1px 0 var(--ms-color-primary, #245bdb), inset 0 -1px 0 var(--ms-color-primary, #245bdb); }
/* Floats above the footer. In the flow, its removal by the next right click grew the table's scroll area, and the
   scroll that caused closed the menu just opened (at the last rows, right after a copy). */
.meta-grid__clipboard-status {
  position: absolute; left: 50%; bottom: 52px; z-index: 6; transform: translateX(-50%); pointer-events: none;
  box-sizing: border-box; width: max-content; max-width: calc(100% - 24px); margin: 0; padding: 6px 12px; font-size: 12px;
  color: var(--ms-text-1, #1f2329); background: var(--ms-bg-card, #fff);
  border: 1px solid var(--ms-border, #dcdfe6); border-radius: 6px; box-shadow: 0 4px 12px rgba(0, 0, 0, 0.12);
}
/* Live cell-cursor: a remote collaborator is on this cell (presentational, no interaction change). */
.meta-grid__cell--remote-cursor { outline: 2px dashed #e6a23c; outline-offset: -2px; position: relative; }
.meta-grid__cell-scale-icon { display: inline-block; margin-right: 4px; font-weight: 700; vertical-align: middle; }
/* Over a data-bar / color-scale fill, force the cell-renderer's number sign-colors
   (green/red, set on an inner span that out-specifies the cell) to a luminance-
   picked readable color so values stay legible on saturated fills. */
.meta-grid__cell--scale-fill :deep(.meta-cell-renderer--positive),
.meta-grid__cell--scale-fill :deep(.meta-cell-renderer--negative) {
  color: var(--meta-grid-scale-text-color, inherit) !important;
}
.meta-grid__comment-action,
.meta-grid__field-comment-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  padding: 0;
  cursor: pointer;
}
.meta-grid__comment-action {
  margin-left: 4px;
  vertical-align: middle;
}
.meta-grid__field-comment-action {
  position: absolute;
  top: 4px;
  right: 6px;
}
.meta-grid__comment-action--active,
.meta-grid__field-comment-action--active {
  /* OD-CA-2 = A (RATIFIED): this was blue #1d4ed8 — the one comment-affordance consumer that
   * drifted from the amber majority convention. Converged to the shared comment-active token;
   * this is an owner-approved VISIBLE change (grid active turns amber like every other view). */
  color: var(--ms-color-comment-active-text);
}
.meta-grid__comment-action--idle,
.meta-grid__field-comment-action--idle {
  color: #94a3b8;
}
.meta-grid__foot td { position: sticky; bottom: 0; background: #f9fafb; border-top: 2px solid #e5e7eb; font-size: 12px; padding: 4px 8px; z-index: 1; }
.meta-grid__foot-value { font-weight: 600; color: #333; margin-right: 6px; }
.meta-grid__foot-fn { font-size: 11px; color: #999; border: none; background: transparent; cursor: pointer; opacity: 0.5; }
.meta-grid__foot-fn:hover { opacity: 1; }
.meta-grid__foot-toolarge td { color: #c0392b; font-weight: 500; }
.meta-grid__group-subtotal { background: #fcfcfd; }
.meta-grid__group-subtotal-cell { border-top: 1px solid #ececec; }
.meta-grid__group-subtotal .meta-grid__foot-value { font-weight: 600; color: #555; }
.meta-grid__add-row-btn {
  display: flex; align-items: center; gap: 6px; width: 100%;
  padding: 8px 12px; background: transparent; border: none; cursor: pointer;
  font-size: 13px; color: #4a5568; text-align: left; position: sticky; left: 0;
}
.meta-grid__add-row-btn:hover { background: #f5f7fa; color: #2563eb; }
.meta-grid__add-row-plus { font-weight: 700; font-size: 15px; line-height: 1; }
.meta-grid__empty { text-align: center; padding: 48px 32px; color: #999; }
.meta-grid__empty-icon { font-size: 36px; margin-bottom: 8px; opacity: 0.5; }
.meta-grid__empty-title { font-size: 15px; font-weight: 600; color: #666; margin-bottom: 4px; }
.meta-grid__empty-hint { font-size: 13px; color: #aaa; }
.meta-grid__pagination { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 12px; padding: 8px; border-top: 1px solid #e5e7eb; }
.meta-grid__page-btn { padding: 4px 12px; border: 1px solid #ddd; border-radius: 3px; background: #fff; cursor: pointer; font-size: 12px; }
.meta-grid__page-btn:hover:not(:disabled) { background: #f5f5f5; }
.meta-grid__page-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.meta-grid__page-info { font-size: 12px; color: #666; }
.meta-grid__page-size { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: #666; }
.meta-grid__page-size-select { padding: 2px 6px; border: 1px solid #ddd; border-radius: 3px; background: #fff; font-size: 12px; }
.meta-grid__row-jump { display: inline-flex; flex-wrap: wrap; justify-content: center; align-items: center; gap: 6px; font-size: 12px; color: #666; }
.meta-grid__row-jump-field { display: inline-flex; align-items: center; gap: 4px; }
.meta-grid__row-jump-input { width: 72px; padding: 2px 6px; border: 1px solid #ddd; border-radius: 3px; background: #fff; font-size: 12px; }
.meta-grid__row-jump-hint { color: #999; }
.meta-grid__footer-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-inline-end: auto; }
.meta-grid__footer-add-btn { display: inline-flex; align-items: center; gap: 4px; color: #4a5568; }
.meta-grid__footer-add-btn:hover { color: #2563eb; }
.meta-grid__loading { position: absolute; inset: 0; display: flex; align-items: flex-start; justify-content: stretch; background: rgba(255,255,255,.85); z-index: 10; padding-top: 40px; }
.meta-grid__skeleton { width: 100%; padding: 0 12px; }
.meta-grid__skeleton-row { display: flex; gap: 12px; margin-bottom: 12px; }
.meta-grid__skeleton-cell { flex: 1; height: 20px; background: linear-gradient(90deg, #eee 25%, #e0e0e0 50%, #eee 75%); background-size: 200% 100%; border-radius: 4px; animation: meta-skeleton-pulse 1.5s ease-in-out infinite; }
@keyframes meta-skeleton-pulse { 0% { background-position: 200% 0; } 100% { background-position: -200% 0; } }
.meta-grid__check-col { width: 36px; min-width: 36px; text-align: center; padding: 4px; border-bottom: 1px solid #eee; border-right: 1px solid #eee; background: #f9fafb; position: sticky; left: 0; z-index: 1; }
.meta-grid__expand-btn { border: none; background: none; cursor: pointer; font-size: 8px; color: #bbb; padding: 0 2px; transition: transform 0.15s; display: inline-block; }
.meta-grid__expand-btn:hover { color: #666; }
.meta-grid__expand-btn--open { transform: rotate(90deg); color: #409eff; }
/* Record inspector v3 (2026-09-05, PR-A §1.1): the row-number "open record" icon. `opacity: 0`
   (not `display: none`/`visibility: hidden`) so it stays keyboard-focusable and IN the a11y tree at
   all times (design's own requirement) while only being visually revealed on row hover or when a
   descendant of the row has focus (`:focus-within` covers Tabbing to the icon itself, so it never
   disappears out from under the focus it just received). */
.meta-grid__open-record-btn {
  border: none; background: none; cursor: pointer; font-size: 11px; color: #999; padding: 0 2px;
  opacity: 0; transition: opacity 0.1s;
}
.meta-grid__row:hover .meta-grid__open-record-btn,
.meta-grid__row:focus-within .meta-grid__open-record-btn,
.meta-grid__open-record-btn:focus-visible {
  opacity: 1;
}
.meta-grid__open-record-btn:hover { color: var(--ms-color-primary, #409eff); }
.meta-grid__open-record-btn:focus-visible { outline: 2px solid var(--ms-color-primary, #409eff); outline-offset: 1px; }
.meta-grid__expand-row td { padding: 0; background: #fafbfc; border-bottom: 1px solid #eee; }
.meta-grid__expand-detail { padding: 8px 16px 12px !important; }
.meta-grid__expand-fields { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 6px 16px; }
.meta-grid__expand-field { display: flex; gap: 8px; font-size: 12px; padding: 3px 0; }
.meta-grid__expand-label { color: #999; font-weight: 500; min-width: 80px; flex-shrink: 0; }
.meta-grid__expand-value { color: #333; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.meta-grid__bulk-bar { display: flex; align-items: center; gap: 10px; padding: 6px 16px; background: #ecf5ff; border-bottom: 1px solid #c0d8f0; font-size: 12px; }
.meta-grid__bulk-count { color: #409eff; font-weight: 500; }
.meta-grid__bulk-btn { padding: 3px 10px; border: 1px solid #ddd; border-radius: 3px; background: #fff; cursor: pointer; font-size: 11px; }
.meta-grid__bulk-btn--danger { color: #f56c6c; border-color: #f56c6c; }
.meta-grid__bulk-btn--danger:hover { background: #fef0f0; }
.meta-grid__bulk-reason { color: #909399; font-size: 11px; }
.meta-grid__group-header { cursor: pointer; }
.meta-grid__group-header td { padding: 6px 12px; background: #f0f4f8; font-size: 13px; font-weight: 600; color: #333; border-bottom: 1px solid #dde3ea; }
.meta-grid__group-header:hover td { background: #e6ecf2; }
/* Nested levels: lighter background + thinner text as depth increases (visual hierarchy). */
.meta-grid__group-header--l1 td { background: #f5f8fb; font-weight: 500; }
.meta-grid__group-header--l2 td { background: #fafcfe; font-weight: 500; }
.meta-grid__group-indent { display: inline-flex; align-items: center; }
.meta-grid__group-toggle { display: inline-block; width: 16px; font-size: 10px; color: #999; }
.meta-grid__group-label { margin-right: 6px; }
.meta-grid__group-count { font-weight: 400; color: #999; font-size: 12px; }
.meta-grid--compact .meta-grid__cell { padding: 3px 8px; font-size: 12px; }
.meta-grid--compact .meta-grid__row { contain-intrinsic-size: auto 28px; }
.meta-grid--compact .meta-grid__row-num { padding: 3px 4px; font-size: 11px; }
.meta-grid--expanded .meta-grid__cell { padding: 10px 12px; }
.meta-grid--expanded .meta-grid__row { contain-intrinsic-size: auto 52px; }
@media screen and (orientation: landscape) and (max-width: 1024px) and (max-height: 480px) {
  .meta-grid__pagination {
    flex-wrap: nowrap;
    justify-content: flex-start;
    overflow-x: auto;
    gap: 6px;
    padding-block: 4px;
  }
  .meta-grid__page-btn { padding-inline: 6px; }
  .meta-grid__pagination :focus-visible {
    outline: 2px solid var(--ms-color-primary, #2563eb);
    outline-offset: -2px;
  }
  .meta-grid__pagination > * { flex-shrink: 0; }
  .meta-grid__row-jump, .meta-grid__footer-actions { flex-wrap: nowrap; }
}
@media print {
  .meta-grid { overflow: visible !important; height: auto !important; }
  .meta-grid__table-wrap { overflow: visible !important; }
  .meta-grid__table { font-size: 11px; }
  .meta-grid__row { content-visibility: visible !important; break-inside: avoid; }
  .meta-grid__cell--focused { outline: none !important; }
  .meta-grid__row--selected, .meta-grid__row--focused { background: none !important; }
  .meta-grid__bulk-bar, .meta-grid__pagination, .meta-grid__loading, .meta-grid__expand-btn { display: none !important; }
  .meta-grid__cell { border: 1px solid #ccc !important; padding: 4px 8px !important; }
  .meta-grid__row-num { border: 1px solid #ccc !important; }
  .meta-grid__check-col { display: none !important; }
}
</style>
