<template>
  <div v-if="visible" class="meta-field-mgr__overlay" @click.self="requestClose">
    <!-- r8-B (2026-09-11): the dialog's two halves (field list / field config) used to share one
         84vh box with no user control, so a tall config panel squeezed the list to nothing. The
         config pane's height ceiling now rides on this inline custom property (same idiom as
         MetaRecordInspector.vue's `--meta-record-drawer-width`), driven by the splitter below.
         keydown/keyup are bound HERE, on the root, and dispatched by target -- the same
         single-root-listener discipline MetaRecordInspector.vue settled on (a second @keydown bound
         on the splitter itself was reproducibly flaky under this vitest/jsdom harness; see that
         file's `onInspectorKeydown` comment). Only the four splitter resize keys are consumed, and
         only when the event originates inside `[role="separator"]`, so the rename input's own
         Enter/Escape handling above is untouched.
         客户反馈 2026-09-24 #7a: the header, splitter, add-field row and delete confirmation carry
         template refs so their MEASURED heights bound the config pane (see `measureFixedRows`), and
         the list's floor rides on a second custom property so a very short window can shrink it
         instead of pushing those rows out of the dialog. -->
    <div
      class="meta-field-mgr"
      :style="{
        '--meta-field-mgr-config-height': configPaneHeight + 'px',
        '--meta-field-mgr-list-min-height': fieldListFloor + 'px',
      }"
      @keydown="onManagerKeydown"
      @keyup="onManagerKeyup"
    >
      <div ref="headerRef" class="meta-field-mgr__header">
        <h4 class="meta-field-mgr__title">{{ ml('field.title') }}</h4>
        <MtIconButton class="meta-field-mgr__close" @click="requestClose">&times;</MtIconButton>
      </div>

      <div class="meta-field-mgr__body">
        <!-- #7a round 3 (SF2): a plain wrapper whose height is the list's CONTENT height, so the
             untouched split can give the list exactly what it needs (see `measureListContent`). -->
        <div ref="listContentRef" class="meta-field-mgr__list">
          <div
            v-for="(field, idx) in fields"
            :key="field.id"
            class="meta-field-mgr__row"
            :class="{
              'meta-field-mgr__row--dragging': dragFieldId === field.id,
              'meta-field-mgr__row--drop-before': dropIndicatorFor(field.id) === 'before',
              'meta-field-mgr__row--drop-after': dropIndicatorFor(field.id) === 'after',
            }"
            :draggable="editingId !== field.id"
            @dragstart="onRowDragStart($event, field.id)"
            @dragover.prevent="onRowDragOver(field.id)"
            @dragleave="onRowDragLeave($event, field.id)"
            @drop.prevent="onRowDrop(idx)"
            @dragend="onRowDragEnd"
          >
            <span class="meta-field-mgr__grip" aria-hidden="true" :title="ml('action.dragToReorder')">&#x283F;</span>
            <span class="meta-field-mgr__icon">{{ FIELD_ICONS[displayFieldType(field)] ?? '?' }}</span>

            <template v-if="editingId === field.id">
              <div class="meta-field-mgr__rename-wrap">
                <input
                  class="meta-field-mgr__rename"
                  :class="{ 'meta-field-mgr__rename--invalid': renameNameConflict }"
                  :value="editingName"
                  :aria-invalid="renameNameConflict"
                  :aria-describedby="renameNameConflict ? 'meta-field-mgr-rename-error' : undefined"
                  @input="editingName = ($event.target as HTMLInputElement).value"
                  @keydown.enter="confirmRename(field.id)"
                  @keydown.escape="cancelRename"
                />
                <span
                  v-if="renameNameConflict"
                  id="meta-field-mgr-rename-error"
                  class="meta-field-mgr__inline-error"
                  data-test="rename-conflict-error"
                  role="alert"
                >{{ duplicateFieldName(editingName.trim(), isZh) }}</span>
              </div>
              <button
                class="meta-field-mgr__action meta-field-mgr__action--ok"
                :disabled="renameNameConflict"
                :title="renameNameConflict ? duplicateRenameTitle : ml('action.confirmRename')"
                @click="confirmRename(field.id)"
              >&#x2713;</button>
              <button class="meta-field-mgr__action" :title="ml('action.cancelRename')" @click="cancelRename">&#x2717;</button>
            </template>
            <template v-else>
              <span class="meta-field-mgr__name" :title="field.name">{{ field.name }}</span>
              <span class="meta-field-mgr__type">{{ fieldTypeName(field) }}</span>
              <button
                v-if="conversionEnabled && field.type === 'string'"
                type="button" class="meta-field-mgr__btn-inline" data-test="convert-text"
                :disabled="managerDirty || formDirty" :title="formDirty ? conversionDraftHint : undefined"
                @click="openConversion(field)"
              >{{ isZh ? '转为单选或多选' : 'Convert to select' }}</button>
              <button class="meta-field-mgr__action" :title="ml('action.configure')" @click="openConfig(field)">&#x2699;</button>
              <button class="meta-field-mgr__action" :title="ml('action.rename')" @click="startRename(field)">&#x270E;</button>
              <button class="meta-field-mgr__action" :disabled="idx === 0" :title="ml('action.moveUp')" @click="moveField(field.id, idx - 1)">&#x25B2;</button>
              <button class="meta-field-mgr__action" :disabled="idx === fields.length - 1" :title="ml('action.moveDown')" @click="moveField(field.id, idx + 1)">&#x25BC;</button>
              <button class="meta-field-mgr__action meta-field-mgr__action--danger" :title="ml('action.delete')" @click="onDeleteField(field)">&#x1F5D1;</button>
            </template>
          </div>

          <div v-if="conversionEnabled && formDirty && fields.some(field => field.type === 'string')" class="meta-field-mgr__hint">{{ conversionDraftHint }}</div>
          <div v-if="!fields.length" class="meta-field-mgr__empty">{{ ml('field.empty') }}</div>
        </div>
      </div>

      <!-- r8-B: horizontal splitter, mounted only while a config pane exists (there is nothing to
           split otherwise). Drag or Arrow/Home/End to move the boundary; see `onSplitterPointerDown`
           / `onSplitterKeydown`. -->
      <div
        v-if="configTargetType"
        ref="splitterRef"
        class="meta-field-mgr__splitter"
        role="separator"
        aria-orientation="horizontal"
        :aria-valuenow="Math.round(configPaneHeight)"
        :aria-valuemin="Math.round(minConfigPaneHeight)"
        :aria-valuemax="Math.round(maxConfigPaneHeight)"
        :aria-label="ml('field.configPaneResizeHandle')"
        tabindex="0"
        data-test="field-mgr-splitter"
        @pointerdown="onSplitterPointerDown"
      ></div>

      <div
        v-if="configTargetType"
        ref="configPaneRef"
        class="meta-field-mgr__config meta-field-mgr__config--scrollable"
        :class="{ 'meta-field-mgr__config--squeezed': isConfigPaneSqueezed }"
      >
        <div class="meta-field-mgr__config-header">
          <strong>{{ configTarget ? configureField(configTarget.name, isZh) : configureNewField(newFieldType, isZh) }}</strong>
          <!-- #9: the type is a DROPDOWN only for the lossless directions in
               utils/field-retype.ts (everything else stays a read-only span). -->
          <select
            v-if="configRetypeOptions.length"
            v-model="configDraftType"
            class="meta-field-mgr__select meta-field-mgr__type-select"
            data-test="config-type-select"
          >
            <option v-for="t in configRetypeOptions" :key="t" :value="t">{{ fieldTypeLabel(t, isZh) }}</option>
          </select>
          <span v-else>{{ fieldTypeLabel(configTargetType, isZh) }}</span>
          <!-- r8-B: 放大/缩小 -- a pressed-state toggle that jumps the config pane to its current
               maximum and back to the last MANUALLY chosen height (drag or keyboard), or to the
               live default split when there never was one -- never to a hardcoded px. -->
          <button
            type="button"
            class="meta-field-mgr__expand"
            :class="{ 'meta-field-mgr__expand--active': isConfigPaneExpanded }"
            :aria-pressed="isConfigPaneExpanded"
            :aria-label="ml(isConfigPaneExpanded ? 'field.configPaneCollapse' : 'field.configPaneExpand')"
            :title="ml(isConfigPaneExpanded ? 'field.configPaneCollapse' : 'field.configPaneExpand')"
            data-test="field-mgr-config-expand"
            @click="toggleConfigPaneExpand"
          >{{ isConfigPaneExpanded ? '⤡' : '⤢' }}</button>
        </div>
        <div
          v-if="retypeNoticeText"
          class="meta-field-mgr__hint meta-field-mgr__hint--retype"
          data-test="retype-notice"
        >{{ retypeNoticeText }}</div>
        <div v-if="fieldConfigOutdated" class="meta-field-mgr__warning">
          <span>{{ fieldConfigWarningText }}</span>
          <button class="meta-field-mgr__btn-inline" @click="reloadLatestConfig">{{ ml('action.reloadLatest') }}</button>
        </div>
        <div v-else-if="fieldConfigLiveRefreshText" class="meta-field-mgr__refresh">
          <span>{{ fieldConfigLiveRefreshText }}</span>
          <button class="meta-field-mgr__btn-inline" @click="dismissLiveRefreshNotice">{{ ml('action.dismiss') }}</button>
        </div>

        <template v-if="configTargetType === 'select' || configTargetType === 'multiSelect'">
          <div class="meta-field-mgr__field">
            <span>{{ ml('field.options') }}</span>
            <div class="meta-field-mgr__stack">
              <div v-for="(option, idx) in selectDraft.options" :key="idx" class="meta-field-mgr__option-row meta-field-mgr__option-row--select">
                <input v-model="option.value" class="meta-field-mgr__input" :placeholder="ml('field.optionValue')" />
                <!-- #6: preset swatches + native picker + the (kept) hex text box.
                     The preview block is what makes "unset" visually distinct from
                     "#409eff", which used to be the placeholder of the text box. -->
                <span class="meta-field-mgr__swatches">
                  <button
                    v-for="preset in SELECT_OPTION_PALETTE"
                    :key="preset"
                    type="button"
                    class="meta-field-mgr__swatch"
                    :class="{ 'meta-field-mgr__swatch--active': expandHex(option.color) === preset }"
                    :style="{ backgroundColor: preset }"
                    :aria-label="preset"
                    :title="preset"
                    :data-test="`option-swatch-${idx}-${preset}`"
                    @click="option.color = preset"
                  />
                </span>
                <input
                  type="color"
                  class="meta-field-mgr__color-input"
                  :data-test="`option-color-picker-${idx}`"
                  :value="expandHex(option.color) || '#409eff'"
                  @input="option.color = ($event.target as HTMLInputElement).value"
                />
                <span
                  class="meta-field-mgr__color-preview"
                  :class="{ 'meta-field-mgr__color-preview--empty': !isHexColor(option.color) }"
                  :style="isHexColor(option.color) ? { backgroundColor: expandHex(option.color) } : undefined"
                  :title="isHexColor(option.color) ? option.color.trim() : ml('field.optionColorEmpty')"
                  :data-test="`option-color-preview-${idx}`"
                />
                <input v-model="option.color" class="meta-field-mgr__input" placeholder="#409eff" />
                <button class="meta-field-mgr__action meta-field-mgr__action--danger" @click="removeSelectOption(idx)">&times;</button>
              </div>
              <button class="meta-field-mgr__btn-inline" @click="addSelectOption">{{ ml('action.addOption') }}</button>
            </div>
          </div>
        </template>

        <template v-else-if="configTargetType === 'link'">
          <!-- Cross-base opt-in (design 2026-06-14). OFF (default) = unchanged
               same-base path, no extra click. Disabled in edit mode because
               foreignBaseId is immutable. -->
          <label v-if="listBasesFn" class="meta-field-mgr__toggle">
            <input
              v-model="linkDraft.crossBase"
              type="checkbox"
              :disabled="linkCrossBaseToggleLocked"
              data-test="link-cross-base-toggle"
              @change="onCrossBaseToggle"
            />
            <span>{{ ml('field.linkToAnotherBase') }}</span>
          </label>

          <template v-if="linkDraft.crossBase">
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.targetBase') }}</span>
              <!-- Edit mode: base axis is locked → a single disabled option
                   showing the stored base name (raw id fallback). -->
              <select
                v-if="linkBaseAxisLocked"
                class="meta-field-mgr__select"
                disabled
                data-test="link-cross-base-select"
              >
                <option :value="linkDraft.foreignBaseId">{{ lockedForeignBaseLabel }}</option>
              </select>
              <select
                v-else
                v-model="linkDraft.foreignBaseId"
                class="meta-field-mgr__select"
                data-test="link-cross-base-select"
                @change="onCrossBaseBasePick"
              >
                <option value="">{{ ml('field.selectBase') }}</option>
                <option v-for="base in crossBaseBases" :key="base.id" :value="base.id">{{ base.name }}</option>
              </select>
            </label>
            <div v-if="linkBaseAxisLocked" class="meta-field-mgr__hint" data-test="link-cross-base-locked">
              {{ ml('field.crossBaseBaseLocked') }}
            </div>

            <!-- Foreign-sheet axis: loading / 403-gated / empty / list. The
                 403-gated state fails closed (save blocked via the guard). -->
            <div v-if="crossBaseSheetsLoading" class="meta-field-mgr__hint" data-test="link-cross-base-loading">
              {{ ml('field.crossBaseLoadingSheets') }}
            </div>
            <div v-else-if="crossBaseSheetsError" class="meta-field-mgr__hint meta-field-mgr__hint--error" data-test="link-cross-base-unreadable">
              {{ ml('field.crossBaseUnreadable') }}
            </div>
            <template v-else-if="linkDraft.foreignBaseId">
              <label v-if="crossBaseSheetOptions.length" class="meta-field-mgr__field">
                <span>{{ ml('field.targetSheet') }}</span>
                <select v-model="linkDraft.foreignSheetId" class="meta-field-mgr__select" data-test="link-cross-base-sheet-select">
                  <option value="">{{ ml('field.selectSheet') }}</option>
                  <option v-for="sheet in crossBaseSheetOptions" :key="sheet.id" :value="sheet.id">{{ sheet.name }}</option>
                </select>
              </label>
              <div v-else class="meta-field-mgr__hint" data-test="link-cross-base-empty">
                {{ ml('field.crossBaseNoSheets') }}
              </div>
            </template>
          </template>

          <label v-else class="meta-field-mgr__field">
            <span>{{ ml('field.targetSheet') }}</span>
            <select v-model="linkDraft.foreignSheetId" class="meta-field-mgr__select">
              <option value="">{{ ml('field.selectSheet') }}</option>
              <option v-for="sheet in targetSheets" :key="sheet.id" :value="sheet.id">{{ sheet.name }}</option>
            </select>
          </label>
          <!-- 目标表缺失时的常驻提示 + 保存禁用（2026-09-10）。编辑一个"历史坏字段"（property 里没有
               foreignSheetId）时它立刻可见，选好目标表保存即完成自愈；后端也已 fail-closed。
               空态先判：同 base 路径下这个 base 只有当前这一张表时，上面的下拉是空的（targetSheets 排除
               自己），编辑既有字段时跨 base 开关又是锁的 —— 只说"请选目标表"等于让用户对着空下拉干瞪眼。
               这一支直接说清下一步：先去建第二张表。 -->
          <div
            v-if="linkTargetMissing && linkNoTargetSheetsAvailable"
            class="meta-field-mgr__hint meta-field-mgr__hint--error"
            data-test="link-target-no-sheets"
          >
            {{ ml('field.linkNoOtherSheetsHint') }}
          </div>
          <div
            v-else-if="linkTargetMissing"
            class="meta-field-mgr__hint meta-field-mgr__hint--error"
            data-test="link-target-required"
          >
            {{ ml('field.linkTargetRequiredHint') }}
          </div>
          <label class="meta-field-mgr__toggle">
            <input
              v-model="linkDraft.limitSingleRecord"
              type="checkbox"
              :disabled="linkSingleRecordLockedByHierarchy"
              data-test="link-single-record-toggle"
            />
            <span>{{ ml('field.limitSingleLinkedRecord') }}</span>
          </label>
          <div v-if="linkSingleRecordLockedByHierarchy" class="meta-field-mgr__hint" data-test="hierarchy-parent-link-lock">
            {{ ml('field.hierarchyParentLinkLocked') }}
          </div>
        </template>

        <template v-else-if="configTargetType === 'person'">
          <div class="meta-field-mgr__hint">
            {{ ml('field.personHint') }}
          </div>
          <label class="meta-field-mgr__toggle">
            <input
              v-model="personDraft.limitSingleRecord"
              type="checkbox"
              :disabled="linkSingleRecordLockedByHierarchy"
              data-test="person-single-record-toggle"
            />
            <span>{{ ml('field.limitSinglePerson') }}</span>
          </label>
          <div v-if="linkSingleRecordLockedByHierarchy" class="meta-field-mgr__hint" data-test="hierarchy-parent-link-lock">
            {{ ml('field.hierarchyParentLinkLocked') }}
          </div>
        </template>

        <template v-else-if="configTargetType === 'lookup'">
          <label class="meta-field-mgr__field">
            <span>{{ ml('field.linkField') }}</span>
            <select v-model="lookupDraft.linkFieldId" class="meta-field-mgr__select">
              <option value="">{{ ml('field.selectLinkField') }}</option>
              <option v-for="field in linkSourceFields" :key="field.id" :value="field.id">{{ field.name }}</option>
            </select>
          </label>
          <div class="meta-field-mgr__grid">
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.foreignSheetId') }}</span>
              <input v-model="lookupDraft.foreignSheetId" class="meta-field-mgr__input" :placeholder="ml('field.optionalOverride')" />
            </label>
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.targetFieldId') }}</span>
              <select v-if="foreignFieldsAvailable" v-model="lookupDraft.targetFieldId" class="meta-field-mgr__select">
                <option value="">{{ ml('field.selectTargetField') }}</option>
                <option v-if="lookupDraft.targetFieldId && !isForeignFieldKnown(lookupDraft.targetFieldId)" :value="lookupDraft.targetFieldId">{{ lookupDraft.targetFieldId }}</option>
                <option v-for="f in foreignFields" :key="f.id" :value="f.id">{{ f.name }}</option>
              </select>
              <input v-else v-model="lookupDraft.targetFieldId" class="meta-field-mgr__input" placeholder="fld_target" />
            </label>
          </div>
        </template>

        <template v-else-if="configTargetType === 'rollup'">
          <label class="meta-field-mgr__field">
            <span>{{ ml('field.linkField') }}</span>
            <select v-model="rollupDraft.linkFieldId" class="meta-field-mgr__select">
              <option value="">{{ ml('field.selectLinkField') }}</option>
              <option v-for="field in linkSourceFields" :key="field.id" :value="field.id">{{ field.name }}</option>
            </select>
          </label>
          <div class="meta-field-mgr__grid">
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.foreignSheetId') }}</span>
              <input v-model="rollupDraft.foreignSheetId" class="meta-field-mgr__input" :placeholder="ml('field.optionalOverride')" />
            </label>
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.targetFieldId') }}</span>
              <select v-if="foreignFieldsAvailable" v-model="rollupDraft.targetFieldId" class="meta-field-mgr__select">
                <option value="">{{ ml('field.selectTargetField') }}</option>
                <option v-if="rollupDraft.targetFieldId && !isForeignFieldKnown(rollupDraft.targetFieldId)" :value="rollupDraft.targetFieldId">{{ rollupDraft.targetFieldId }}</option>
                <option v-for="f in foreignFields" :key="f.id" :value="f.id">{{ f.name }}</option>
              </select>
              <input v-else v-model="rollupDraft.targetFieldId" class="meta-field-mgr__input" placeholder="fld_target" />
            </label>
          </div>
          <label class="meta-field-mgr__field">
            <span>{{ ml('field.aggregation') }}</span>
            <select v-model="rollupDraft.aggregation" class="meta-field-mgr__select">
              <option value="count">{{ aggregationLabel('count', isZh) }}</option>
              <option value="countall">{{ aggregationLabel('countall', isZh) }}</option>
              <option value="unique">{{ aggregationLabel('unique', isZh) }}</option>
              <option value="sum">{{ aggregationLabel('sum', isZh) }}</option>
              <option value="avg">{{ aggregationLabel('avg', isZh) }}</option>
              <option value="min">{{ aggregationLabel('min', isZh) }}</option>
              <option value="max">{{ aggregationLabel('max', isZh) }}</option>
              <option value="concatenate">{{ aggregationLabel('concatenate', isZh) }}</option>
              <option value="and">{{ aggregationLabel('and', isZh) }}</option>
              <option value="or">{{ aggregationLabel('or', isZh) }}</option>
              <option value="xor">{{ aggregationLabel('xor', isZh) }}</option>
            </select>
          </label>

          <!-- Slice 3b — rollup filter conditions builder. Conditions read FOREIGN-sheet fields; the
               field id is typed (consistent with the target-field input above); operators are validated
               per the resolved foreign-field type by the backend at save. -->
          <div class="meta-field-mgr__field meta-field-mgr__rollup-filters">
            <span>{{ ml('field.rollupFilters') }}</span>
            <div v-if="rollupDraft.filters.length > 1" class="meta-field-mgr__rollup-conj">
              <label><input type="radio" value="and" v-model="rollupDraft.filterConjunction" /> {{ ml('field.rollupFilterAll') }}</label>
              <label><input type="radio" value="or" v-model="rollupDraft.filterConjunction" /> {{ ml('field.rollupFilterAny') }}</label>
            </div>
            <div v-for="(cond, i) in rollupDraft.filters" :key="i" class="meta-field-mgr__rollup-cond">
              <select v-if="foreignFieldsAvailable" v-model="cond.fieldId" class="meta-field-mgr__select">
                <option value="">{{ ml('field.selectTargetField') }}</option>
                <option v-if="cond.fieldId && !isForeignFieldKnown(cond.fieldId)" :value="cond.fieldId">{{ cond.fieldId }}</option>
                <option v-for="f in foreignFields" :key="f.id" :value="f.id">{{ f.name }}</option>
              </select>
              <input v-else v-model="cond.fieldId" class="meta-field-mgr__input" :placeholder="ml('field.rollupFilterFieldPlaceholder')" />
              <select v-model="cond.operator" class="meta-field-mgr__select">
                <option v-for="op in operatorOptionsFor(cond.fieldId)" :key="op.value" :value="op.value">{{ op.label }}</option>
              </select>
              <input
                v-if="!ROLLUP_FILTER_OPS_NO_VALUE.has(cond.operator)"
                v-model="cond.value"
                class="meta-field-mgr__input"
                :placeholder="ml('field.rollupFilterValuePlaceholder')"
              />
              <button type="button" class="meta-field-mgr__icon-btn" :aria-label="ml('action.remove')" @click="removeRollupFilter(i)">×</button>
            </div>
            <MtButton class="meta-field-mgr__add-btn" @click="addRollupFilter">{{ ml('field.rollupFilterAdd') }}</MtButton>
          </div>
        </template>

        <template v-else-if="configTargetType === 'formula'">
          <label class="meta-field-mgr__field">
            <span>{{ ml('field.expression') }}</span>
            <textarea v-model="formulaDraft.expression" class="meta-field-mgr__textarea" placeholder="=SUM({fld_price}, {fld_tax})"></textarea>
          </label>
          <div v-if="formulaDiagnostics.length" class="meta-field-mgr__formula-diagnostics">
            <div
              v-for="diagnostic in formulaDiagnostics"
              :key="diagnostic.message"
              class="meta-field-mgr__formula-diagnostic"
              :class="`meta-field-mgr__formula-diagnostic--${diagnostic.severity}`"
            >
              {{ diagnostic.message }}
            </div>
          </div>
          <!-- M4 / Lane B2: NL→formula suggest. Describe → generate ONE candidate →
               accept (copies into the expression textarea) → Test validates. -->
          <div v-if="formulaSuggestFn && aiSurfacesAvailable" class="meta-field-mgr__field meta-field-mgr__formula-suggest" data-test="formula-suggest">
            <span>{{ ml('field.formulaSuggest.heading') }}</span>
            <textarea
              v-model="formulaSuggestInstruction"
              class="meta-field-mgr__textarea"
              :maxlength="FORMULA_SUGGEST_MAX_INSTRUCTION_LENGTH"
              :placeholder="ml('field.formulaSuggest.placeholder')"
              data-test="formula-suggest-instruction"
            ></textarea>
            <span class="meta-field-mgr__hint">{{ ml('field.formulaSuggest.hint') }}</span>
            <button
              type="button"
              class="meta-field-mgr__dryrun-btn"
              :disabled="!formulaSuggestCanRun"
              data-test="formula-suggest-generate"
              @click="runFormulaSuggest"
            >
              {{ formulaSuggestRunning ? ml('field.formulaSuggest.generating') : ml('field.formulaSuggest.generate') }}
            </button>
            <div v-if="formulaSuggestError" class="meta-field-mgr__formula-diagnostic meta-field-mgr__formula-diagnostic--error" data-test="formula-suggest-error">{{ formulaSuggestError }}</div>
            <div v-else-if="formulaSuggestCandidate" class="meta-field-mgr__dryrun-result" data-test="formula-suggest-candidate">
              <div class="meta-field-mgr__dryrun-result-head">
                <strong>{{ ml('field.formulaSuggest.candidateHeading') }}</strong>
              </div>
              <code class="meta-field-mgr__dryrun-value meta-field-mgr__formula-suggest-code" data-test="formula-suggest-candidate-code">{{ formulaSuggestCandidate }}</code>
              <div class="meta-field-mgr__formula-suggest-actions">
                <button type="button" class="meta-field-mgr__dryrun-btn" data-test="formula-suggest-accept" @click="acceptFormulaSuggest">
                  {{ ml('field.formulaSuggest.accept') }}
                </button>
                <button type="button" class="meta-field-mgr__dryrun-btn" data-test="formula-suggest-reject" @click="rejectFormulaSuggest">
                  {{ ml('field.formulaSuggest.reject') }}
                </button>
                <button type="button" class="meta-field-mgr__dryrun-btn" :disabled="!formulaSuggestCanRun" data-test="formula-suggest-regenerate" @click="runFormulaSuggest">
                  {{ ml('field.formulaSuggest.regenerate') }}
                </button>
              </div>
            </div>
            <div v-if="formulaSuggestAccepted" class="meta-field-mgr__hint" data-test="formula-suggest-accepted">{{ ml('field.formulaSuggest.acceptedHint') }}</div>
          </div>
          <!-- #5b dry-run: evaluate the UNSAVED expression against sample data (server response only) -->
          <div v-if="dryRunFn" class="meta-field-mgr__field meta-field-mgr__dryrun">
            <div v-if="dryRunReferencedFields.length" class="meta-field-mgr__dryrun-samples">
              <span>{{ ml('field.formulaDryRun.sampleHeading') }}</span>
              <label v-for="f in dryRunReferencedFields" :key="f.id" class="meta-field-mgr__dryrun-sample">
                <span class="meta-field-mgr__dryrun-sample-name">{{ f.name }}</span>
                <input v-model="dryRunSamples[f.id]" :type="f.numeric ? 'number' : 'text'" class="meta-field-mgr__input" :placeholder="f.type" />
              </label>
              <div v-if="dryRunInvalidNumeric" class="meta-field-mgr__formula-diagnostic meta-field-mgr__formula-diagnostic--error">
                {{ ml('field.formulaDryRun.invalidNumber') }}
              </div>
            </div>
            <MtButton class="meta-field-mgr__dryrun-btn" :disabled="!dryRunCanEvaluate" @click="runDryRun">
              {{ dryRunRunning ? ml('field.formulaDryRun.evaluating') : ml('field.formulaDryRun.test') }}
            </MtButton>
            <MtButton
              v-if="dryRunHasRecord"
              class="meta-field-mgr__dryrun-btn meta-field-mgr__dryrun-btn--record"
              :disabled="!dryRunCanEvaluate"
              :title="ml('field.formulaDryRun.recordHint')"
              @click="runDryRunWithRecord"
            >
              {{ dryRunRunning ? ml('field.formulaDryRun.evaluating') : ml('field.formulaDryRun.testWithRecord') }}
            </MtButton>
            <div v-if="dryRunTransportError" class="meta-field-mgr__dryrun-result meta-field-mgr__dryrun-result--error">{{ dryRunTransportError }}</div>
            <div v-else-if="dryRunResult" class="meta-field-mgr__dryrun-result">
              <div class="meta-field-mgr__dryrun-result-head">
                <strong>{{ dryRunResult.success ? ml('field.formulaDryRun.resultHeading') : ml('field.formulaDryRun.errorHeading') }}</strong>
                <code v-if="dryRunResult.success" class="meta-field-mgr__dryrun-value">{{ dryRunResultText }}</code>
              </div>
              <div
                v-for="(d, i) in dryRunSortedDiagnostics"
                :key="`${d.kind}-${d.code ?? ''}-${i}`"
                class="meta-field-mgr__formula-diagnostic"
                :class="`meta-field-mgr__formula-diagnostic--${d.severity}`"
              >
                <code v-if="d.code" class="meta-field-mgr__dryrun-tag">{{ d.code }}</code>{{ localizeDryRunDiag(d) }}
              </div>
            </div>
          </div>
          <div class="meta-field-mgr__field">
            <span>{{ ml('field.insertFieldToken') }}</span>
            <div class="meta-field-mgr__chips">
              <button
                v-for="field in formulaSourceFields"
                :key="field.id"
                type="button"
                class="meta-field-mgr__chip"
                :title="insertFieldTokenTitle(field.id, isZh)"
                @click="insertFormulaField(field.id)"
              >{{ field.name }}</button>
            </div>
          </div>
          <div class="meta-field-mgr__field">
            <span>{{ ml('field.formulaReference') }}</span>
            <div class="meta-field-mgr__formula-toolbar">
              <input
                v-model="formulaFunctionSearch"
                class="meta-field-mgr__input"
                :placeholder="ml('field.formulaSearchPlaceholder')"
              />
              <select v-model="formulaFunctionCategory" class="meta-field-mgr__select">
                <option value="all">{{ ml('field.allCategories') }}</option>
                <option
                  v-for="category in formulaFunctionCategories"
                  :key="category.id"
                  :value="category.id"
                >{{ category.label }}</option>
              </select>
            </div>
            <div v-if="formulaCatalogSections.length" class="meta-field-mgr__formula-docs">
              <section
                v-for="section in formulaCatalogSections"
                :key="section.category"
                class="meta-field-mgr__formula-section"
              >
                <div class="meta-field-mgr__formula-section-title">
                  <strong>{{ section.label }}</strong>
                  <span>{{ section.description }}</span>
                </div>
                <button
                  v-for="doc in section.functions"
                  :key="doc.name"
                  type="button"
                  class="meta-field-mgr__formula-doc"
                  @click="insertFormulaFunction(doc)"
                >
                  <strong>{{ doc.signature }}</strong>
                  <span>{{ doc.description }}</span>
                  <code>{{ doc.example }}</code>
                </button>
              </section>
            </div>
            <div v-else class="meta-field-mgr__formula-empty">{{ ml('field.noMatchingFunctions') }}</div>
          </div>
        </template>

        <template v-else-if="configTargetType === 'attachment'">
          <div class="meta-field-mgr__grid">
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.maxFiles') }}</span>
              <input v-model.number="attachmentDraft.maxFiles" class="meta-field-mgr__input" type="number" min="1" />
            </label>
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.acceptedMimeTypes') }}</span>
              <input v-model="attachmentDraft.acceptedMimeTypesText" class="meta-field-mgr__input" placeholder="image/png,application/pdf" />
            </label>
          </div>
        </template>

        <template v-else-if="configTargetType === 'number'">
          <div class="meta-field-mgr__grid">
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.decimals') }}</span>
              <input
                class="meta-field-mgr__input"
                type="number"
                min="0"
                max="6"
                :placeholder="ml('field.preserve')"
                :value="numberDraft.decimals ?? ''"
                @input="onNumberDecimalsInput"
              />
            </label>
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.unit') }}</span>
              <input v-model="numberDraft.unit" class="meta-field-mgr__input" maxlength="24" placeholder="kg, hours, pcs..." />
            </label>
          </div>
          <label class="meta-field-mgr__toggle">
            <input v-model="numberDraft.thousands" type="checkbox" />
            <span>{{ ml('field.useThousandsSeparators') }}</span>
          </label>
        </template>

        <template v-else-if="configTargetType === 'currency'">
          <div class="meta-field-mgr__grid">
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.currencyCode') }}</span>
              <select v-model="currencyDraft.code" class="meta-field-mgr__select">
                <option value="CNY">CNY (¥)</option>
                <option value="USD">USD ($)</option>
                <option value="EUR">EUR (€)</option>
                <option value="GBP">GBP (£)</option>
                <option value="JPY">JPY (¥)</option>
                <option value="HKD">HKD (HK$)</option>
                <option value="TWD">TWD (NT$)</option>
                <option value="KRW">KRW (₩)</option>
                <option value="AUD">AUD (A$)</option>
                <option value="CAD">CAD (CA$)</option>
                <option value="SGD">SGD (S$)</option>
              </select>
            </label>
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.decimals') }}</span>
              <input v-model.number="currencyDraft.decimals" class="meta-field-mgr__input" type="number" min="0" max="6" />
            </label>
          </div>
        </template>

        <template v-else-if="configTargetType === 'percent'">
          <label class="meta-field-mgr__field">
            <span>{{ ml('field.decimals') }}</span>
            <input v-model.number="percentDraft.decimals" class="meta-field-mgr__input" type="number" min="0" max="6" />
          </label>
        </template>

        <template v-else-if="configTargetType === 'rating'">
          <label class="meta-field-mgr__field">
            <span>{{ ml('field.maxRating') }}</span>
            <input v-model.number="ratingDraft.max" class="meta-field-mgr__input" type="number" min="1" max="10" />
          </label>
        </template>

        <template v-else-if="configTargetType === 'duration'">
          <label class="meta-field-mgr__field">
            <span>{{ ml('field.durationFormat') }}</span>
            <select v-model="durationDraft.durationFormat" class="meta-field-mgr__select">
              <option value="h:mm">{{ ml('field.durationFormatHmm') }}</option>
              <option value="mm:ss">{{ ml('field.durationFormatMmss') }}</option>
            </select>
          </label>
        </template>

        <template v-else-if="configTargetType === 'button'">
          <label class="meta-field-mgr__field">
            <span>{{ ml('field.buttonLabelText') }}</span>
            <input v-model="buttonDraft.label" class="meta-field-mgr__input" type="text" :placeholder="configTarget?.name ?? newFieldName" />
          </label>
          <label class="meta-field-mgr__field">
            <span>{{ ml('field.buttonVariant') }}</span>
            <select v-model="buttonDraft.variant" class="meta-field-mgr__input">
              <option value="primary">{{ ml('field.buttonVariantPrimary') }}</option>
              <option value="secondary">{{ ml('field.buttonVariantSecondary') }}</option>
              <option value="danger">{{ ml('field.buttonVariantDanger') }}</option>
            </select>
          </label>
          <label class="meta-field-mgr__field">
            <span>{{ ml('field.buttonActionType') }}</span>
            <select v-model="buttonDraft.actionType" class="meta-field-mgr__input" data-test="button-action-type">
              <option v-for="t in BUTTON_ACTION_TYPES" :key="t" :value="t">{{ buttonActionTypeLabel(t) }}</option>
            </select>
          </label>
          <!-- B1-S1 D0-A: send_notification authoring (message + member-scoped recipients). -->
          <template v-if="buttonDraft.actionType === 'send_notification'">
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.buttonNotifyMessage') }}</span>
              <textarea
                v-model="buttonNotifyDraft.message"
                class="meta-field-mgr__input"
                rows="2"
                data-test="button-notify-message"
              ></textarea>
              <span class="meta-field-mgr__hint">{{ ml('field.buttonNotifyMessageHint') }}</span>
            </label>
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.buttonNotifyRecipients') }}</span>
              <input
                v-model="buttonNotifyDraft.userIds"
                class="meta-field-mgr__input"
                type="text"
                data-test="button-notify-recipients"
              />
              <span class="meta-field-mgr__hint">{{ ml('field.buttonNotifyRecipientsHint') }}</span>
            </label>
          </template>
          <label class="meta-field-mgr__toggle">
            <input v-model="buttonDraft.confirm.enabled" type="checkbox" />
            <span>{{ ml('field.buttonConfirmEnable') }}</span>
          </label>
          <label v-if="buttonDraft.confirm.enabled" class="meta-field-mgr__field">
            <span>{{ ml('field.buttonConfirmMessage') }}</span>
            <input v-model="buttonDraft.confirm.message" class="meta-field-mgr__input" type="text" />
          </label>
          <p class="meta-field-mgr__hint">{{ ml('field.buttonConfirmHint') }}</p>
        </template>

        <template v-else-if="configTargetType === 'autoNumber'">
          <div class="meta-field-mgr__grid">
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.prefix') }}</span>
              <input v-model="autoNumberDraft.prefix" class="meta-field-mgr__input" maxlength="32" placeholder="INV-" />
            </label>
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.digits') }}</span>
              <input v-model.number="autoNumberDraft.digits" class="meta-field-mgr__input" type="number" min="0" max="12" />
            </label>
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.startAt') }}</span>
              <input v-model.number="autoNumberDraft.start" class="meta-field-mgr__input" type="number" min="1" />
            </label>
          </div>
          <div class="meta-field-mgr__hint">
            {{ ml('field.autoNumberHint') }}
          </div>
        </template>

        <!-- r4 item 4: types with no branch above AND no AI-shortcut section below (that
             section covers string/longText) previously left this space blank between the
             header and the save/cancel buttons — indistinguishable from a broken render. -->
        <template v-else-if="!aiShortcutSectionVisible">
          <p class="meta-field-mgr__no-config" data-test="field-config-no-options">
            {{ ml('field.noConfigurableOptions') }}
          </p>
        </template>

        <!-- A3 §2.1: AI shortcut config section (string/longText targets only) -->
        <div v-if="aiShortcutSectionVisible" class="meta-field-mgr__ai" data-test="ai-shortcut-section">
          <!-- A11 (customer feedback 2026-09-24 #7c): AI is not available on this deployment → the
               section collapses to ONE line + a 了解更多 expander. This is a RENDER-ONLY gate
               (`aiSurfacesAvailable`), deliberately NOT `aiShortcutSectionVisible`: that computed also
               decides the no-config fallback above, the dirty leg and the bulk-fill leg. The draft is
               still hydrated, serialized and re-emitted on save, so a saved config is kept — in the
               same canonical form every save already writes (resolveAiShortcutDraft drops deleted
               sources and inert params), never removed. -->
          <div v-if="aiSurfacesAvailable" class="meta-field-mgr__ai-header">
            <strong>{{ ml('field.ai.title') }}</strong>
          </div>
          <template v-else>
            <div class="meta-field-mgr__ai-unavailable" data-test="ai-shortcut-unavailable">
              <span>{{ ml(aiUnavailableConfirmed === true ? 'field.ai.unavailable' : 'field.ai.unconfirmed') }}</span>
              <button
                type="button"
                class="meta-field-mgr__btn-inline"
                :aria-expanded="aiHelpOpen ? 'true' : 'false'"
                data-test="ai-shortcut-learn-more"
                @click="aiHelpOpen = !aiHelpOpen"
              >{{ aiHelpOpen ? ml('field.ai.hideHelp') : ml('field.ai.learnMore') }}</button>
            </div>
            <ul v-if="aiHelpOpen" class="meta-field-mgr__ai-help" data-test="ai-shortcut-help">
              <li>{{ ml('field.ai.help.kinds') }}</li>
              <li>{{ ml('field.ai.help.sources') }}</li>
              <li>{{ ml('field.ai.help.preview') }}</li>
              <li>{{ ml('field.ai.help.manual') }}</li>
              <li>{{ ml('field.ai.help.local') }}</li>
            </ul>
            <p v-if="aiSavedConfigPresent" class="meta-field-mgr__hint" data-test="ai-shortcut-saved-kept">
              {{ ml('field.ai.savedConfigKept') }}
            </p>
          </template>
          <!-- The toggle stays reachable while collapsed WHEN a saved config exists: a saved config whose
               source fields were all deleted blocks every save of this field (resolveAiShortcutDraft),
               and turning the shortcut off is then the only way out. -->
          <label v-if="aiSurfacesAvailable || aiSavedConfigPresent" class="meta-field-mgr__toggle">
            <input v-model="aiDraft.enabled" type="checkbox" data-test="ai-shortcut-enable" />
            <span>{{ ml('field.ai.enable') }}</span>
          </label>
          <p
            v-if="!aiSurfacesAvailable && aiSourceAllDeletedBlocked"
            class="meta-field-mgr__ai-source-deleted-warning"
            data-test="ai-source-deleted-warning"
            role="alert"
          >{{ ml('field.error.aiSourceAllDeleted') }}</p>
          <template v-if="aiSurfacesAvailable && aiDraft.enabled">
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.ai.kind') }}</span>
              <select v-model="aiDraft.kind" class="meta-field-mgr__select" data-test="ai-shortcut-kind">
                <option v-for="kind in AI_SHORTCUT_KINDS" :key="kind" :value="kind">{{ aiShortcutKindLabel(kind, isZh) }}</option>
              </select>
            </label>
            <div class="meta-field-mgr__field">
              <span>{{ ml('field.ai.sourceFields') }}</span>
              <div class="meta-field-mgr__ai-sources">
                <label v-for="sourceField in aiSourceFieldCandidates" :key="sourceField.id" class="meta-field-mgr__ai-source">
                  <input
                    type="checkbox"
                    :checked="aiDraft.sourceFieldIds.includes(sourceField.id)"
                    :disabled="!aiDraft.sourceFieldIds.includes(sourceField.id) && aiDraft.sourceFieldIds.length >= AI_SHORTCUT_MAX_SOURCE_FIELDS"
                    :data-test="`ai-shortcut-source-${sourceField.id}`"
                    @change="toggleAiSourceField(sourceField.id, $event)"
                  />
                  <span>{{ sourceField.name }}</span>
                </label>
              </div>
              <span class="meta-field-mgr__hint">{{ ml('field.ai.sourceHint') }}</span>
              <!-- r2 item 6: distinct AI-section warning when every persisted source field was deleted.
                   It is rendered ON the source-fields control so the user sees the AI section is the
                   blocker (not their unrelated edit). The save stays blocked; no silent auto-disable. -->
              <p
                v-if="aiSourceAllDeletedBlocked"
                class="meta-field-mgr__ai-source-deleted-warning"
                data-test="ai-source-deleted-warning"
                role="alert"
              >{{ ml('field.error.aiSourceAllDeleted') }}</p>
            </div>
            <div v-if="aiDraft.kind === 'classify'" class="meta-field-mgr__field">
              <span>{{ ml('field.ai.options') }}</span>
              <div class="meta-field-mgr__stack">
                <div v-for="(option, idx) in aiDraft.options" :key="idx" class="meta-field-mgr__option-row">
                  <input
                    class="meta-field-mgr__input"
                    :maxlength="AI_SHORTCUT_MAX_OPTION_LENGTH"
                    :placeholder="ml('field.ai.optionPlaceholder')"
                    :value="option"
                    data-test="ai-shortcut-option-input"
                    @input="onAiOptionInput(idx, $event)"
                  />
                  <button class="meta-field-mgr__action meta-field-mgr__action--danger" type="button" @click="removeAiOption(idx)">&times;</button>
                </div>
                <button
                  class="meta-field-mgr__btn-inline"
                  type="button"
                  :disabled="aiDraft.options.length >= AI_SHORTCUT_MAX_OPTIONS"
                  data-test="ai-shortcut-add-option"
                  @click="addAiOption"
                >{{ ml('action.addOption') }}</button>
              </div>
            </div>
            <label v-if="aiDraft.kind === 'translate'" class="meta-field-mgr__field">
              <span>{{ ml('field.ai.targetLang') }}</span>
              <input
                v-model="aiDraft.targetLang"
                class="meta-field-mgr__input"
                :maxlength="AI_SHORTCUT_MAX_TARGET_LANG_LENGTH"
                data-test="ai-shortcut-target-lang"
              />
            </label>
            <label class="meta-field-mgr__field">
              <span>{{ ml('field.ai.instruction') }} ({{ aiDraft.instruction.length }}/{{ AI_SHORTCUT_MAX_INSTRUCTION_LENGTH }})</span>
              <textarea
                v-model="aiDraft.instruction"
                class="meta-field-mgr__textarea"
                :maxlength="AI_SHORTCUT_MAX_INSTRUCTION_LENGTH"
                data-test="ai-shortcut-instruction"
              ></textarea>
            </label>
            <!-- §2.1 LOCKED copy: REAL call consuming quota; validates the DRAFT. -->
            <div class="meta-field-mgr__ai-preview">
              <div class="meta-field-mgr__hint">
                {{ ml('field.ai.previewRealCallHint') }} {{ ml('field.ai.previewDraftHint') }}
              </div>
              <MtButton
                class="meta-field-mgr__dryrun-btn"
                :disabled="!aiPreviewCanRun"
                data-test="ai-shortcut-preview-btn"
                @click="runAiPreview"
              >
                {{ aiPreviewRunning ? ml('field.ai.previewing') : ml('field.ai.previewWithRecord') }}
              </MtButton>
              <div v-if="!currentRecordId" class="meta-field-mgr__hint">{{ ml('field.ai.previewNeedsRecord') }}</div>
              <div v-if="aiPreviewError" class="meta-field-mgr__formula-diagnostic meta-field-mgr__formula-diagnostic--error" data-test="ai-shortcut-preview-error">{{ aiPreviewError }}</div>
              <div v-else-if="aiPreviewData" class="meta-field-mgr__dryrun-result" data-test="ai-shortcut-preview-result">
                <div class="meta-field-mgr__dryrun-result-head">
                  <strong>{{ ml('field.ai.previewResult') }}</strong>
                </div>
                <div class="meta-field-mgr__ai-preview-output">{{ aiPreviewData.output }}</div>
                <div v-if="aiPreviewTokensText" class="meta-field-mgr__hint">{{ aiPreviewTokensText }}</div>
              </div>
            </div>
            <!-- B-3: AI bulk-fill (whole-column) trigger — runs the PERSISTED config across the view. -->
            <div v-if="aiBulkFillVisible" class="meta-field-mgr__ai-bulk" data-test="ai-bulk-fill-trigger-row">
              <MtButton
                class="meta-field-mgr__dryrun-btn"
                :disabled="!aiBulkFillEnabled"
                :title="aiBulkFillDisabledHint || aiBulkFillTriggerTitle"
                data-test="ai-bulk-fill-trigger"
                @click="onBulkFill"
              >
                {{ aiBulkFillTriggerLabel }}
              </MtButton>
              <div v-if="aiBulkFillDisabledHint" class="meta-field-mgr__hint" data-test="ai-bulk-fill-disabled-hint">{{ aiBulkFillDisabledHint }}</div>
            </div>
          </template>
          <!-- §2.4 admin usage card (automation stats-card styling family; hidden after a cached 403 probe).
               A11: never loaded — so never shown — while AI is unavailable (see the usage watch below). -->
          <div v-if="aiUsageSummary" class="meta-field-mgr__ai-usage" data-test="ai-usage-card">
            <strong>{{ ml('field.aiUsage.title') }}</strong>
            <div class="meta-field-mgr__ai-usage-stats">
              <span class="meta-field-mgr__ai-stat meta-field-mgr__ai-stat--day">{{ ml('field.aiUsage.today') }}: {{ aiUsageSummary.callerDayTokens }} / {{ aiUsageSummary.caps.tenantDailyTokenCap }}</span>
              <span class="meta-field-mgr__ai-stat meta-field-mgr__ai-stat--week">{{ ml('field.aiUsage.week') }}: {{ aiUsageSummary.callerWeekTokens }} / {{ aiUsageSummary.caps.tenantWeeklyTokenCap }}</span>
              <span class="meta-field-mgr__ai-stat meta-field-mgr__ai-stat--usd">{{ ml('field.aiUsage.instance') }}: {{ aiUsageSummary.instanceDayUsd }} / {{ aiUsageSummary.caps.accountDailyUsdCap }}</span>
            </div>
          </div>
        </div>

        <MetaFieldValidationPanel
          v-if="configTarget && validationPanelVisible"
          class="meta-field-mgr__validation"
          :field-id="configTarget.id"
          :field-type="validationPanelFieldType"
          :rules="validationDraft"
          :options="validationPanelOptions"
          @update:rules="onValidationRulesChange"
        />
        <div v-if="fieldConfigError" class="meta-field-mgr__error">{{ fieldConfigError }}</div>
        <div class="meta-field-mgr__config-actions">
          <MtButton class="meta-field-mgr__btn-cancel" @click="closeConfig">{{ ml('action.cancel') }}</MtButton>
          <MtButton variant="primary" class="meta-field-mgr__btn-add" :disabled="Boolean(fieldConfigBlockingReason) || linkTargetMissing" data-test="field-config-save" @click="saveConfig">{{ configTarget ? ml('field.saveSettings') : ml('field.applyDefaults') }}</MtButton>
        </div>
      </div>

      <div ref="addSectionRef" class="meta-field-mgr__add-section">
        <div class="meta-field-mgr__add-row">
          <input
            v-model="newFieldName"
            class="meta-field-mgr__input"
            :class="{ 'meta-field-mgr__input--invalid': addNameConflict }"
            :placeholder="ml('field.namePlaceholder')"
            :aria-invalid="addNameConflict"
            :aria-describedby="addNameConflict ? 'meta-field-mgr-add-error' : (addNameMissing ? 'meta-field-mgr-add-name-required' : undefined)"
            @keydown.enter="onAddField"
          />
          <select v-model="newFieldType" class="meta-field-mgr__select" @change="openNewFieldConfigIfNeeded">
            <option v-for="t in FIELD_TYPES" :key="t" :value="t">{{ fieldTypeLabel(t, isZh) }}</option>
          </select>
          <MtButton
            variant="primary"
            class="meta-field-mgr__btn-add"
            :disabled="!newFieldName.trim() || addNameConflict"
            :title="addDisabledHint || undefined"
            data-test="add-field-submit"
            @click="onAddField"
          >{{ ml('field.addButton') }}</MtButton>
        </div>
        <div
          v-if="addNameConflict"
          id="meta-field-mgr-add-error"
          class="meta-field-mgr__inline-error"
          data-test="add-conflict-error"
          role="alert"
        >{{ duplicateFieldName(newFieldName.trim(), isZh) }}</div>
        <!-- #3: the empty-name leg of the disabled predicate had NO visible
             reason. Quiet muted line (not the boxed __hint), no role=alert. -->
        <div
          v-if="addNameMissing"
          id="meta-field-mgr-add-name-required"
          class="meta-field-mgr__inline-hint"
          data-test="add-name-required-hint"
        >{{ ml('field.nameRequiredHint') }}</div>
        <div v-if="newFieldTypeIsSystem" class="meta-field-mgr__hint meta-field-mgr__hint--system">
          {{ systemFieldHint(newFieldType) }}
        </div>
      </div>

      <div v-if="deleteTarget" ref="confirmRef" class="meta-field-mgr__confirm">
        <p>{{ deleteFieldConfirm(deleteTarget.name, isZh) }}</p>
        <div class="meta-field-mgr__confirm-actions">
          <MtButton class="meta-field-mgr__btn-cancel" @click="deleteTargetId = null">{{ ml('action.cancel') }}</MtButton>
          <MtButton variant="danger" class="meta-field-mgr__btn-delete" @click="confirmDelete">{{ ml('action.delete') }}</MtButton>
        </div>
      </div>
    </div>
  </div>
  <MetaFieldRetypeConvertDialog
    v-if="conversion" :field="conversion.field" :is-zh="isZh"
    :session="conversion.session" :source-type="conversionSourceType"
    @close="conversion = null" @open-record="openRejectedRecord"
  />
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch, watchEffect } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { useFeatureFlags } from '../../stores/featureFlags'
import MetaFieldRetypeConvertDialog from './MetaFieldRetypeConvertDialog.vue'
import type { ConversionSession } from '../utils/field-retype-convert'
import type { FieldValidationRule, MetaBase, MetaField, MetaFieldCreateType, MetaSheet } from '../types'
import {
  buildFormulaFieldTokenInsertion,
  buildFormulaFunctionInsertion,
  getFormulaFunctionCategories,
  getFormulaFunctionCatalog,
  validateFormulaExpression,
  extractFormulaFieldRefs,
  type FormulaFunctionCategory,
  type FormulaFunctionDoc,
  type FormulaDiagnostic,
} from '../utils/formula-docs'
import { localizeDryRunDiagnostic } from '../utils/meta-formula-labels'
import type { DryRunResult, DryRunDiagnostic } from '../api/client'
import type { ButtonFieldVariant, DurationFormat } from '../utils/field-config'
import {
  normalizeStringArray,
  resolveAutoNumberFieldProperty,
  resolveAttachmentFieldProperty,
  resolveButtonFieldProperty,
  resolveCurrencyFieldProperty,
  resolveDurationFieldProperty,
  resolveFormulaFieldProperty,
  resolveLinkFieldProperty,
  resolveLookupFieldProperty,
  resolveNumberFieldProperty,
  resolvePercentFieldProperty,
  resolveRatingFieldProperty,
  resolveRollupFieldProperty,
  resolveSelectFieldOptions,
  type RollupAggregation,
  type RollupFilterCondition,
} from '../utils/field-config'
import {
  SYSTEM_FIELD_TYPES,
  isSystemFieldCreateType,
  systemFieldHint,
} from '../utils/system-fields'
import {
  aiShortcutKindLabel,
  configureField,
  configureNewField,
  deleteFieldConfirm,
  duplicateFieldName,
  aggregationLabel,
  fieldOptionRequired,
  fieldRetypeNotice,
  insertFieldTokenTitle,
  managerLabel,
} from '../utils/meta-manager-labels'
import { SELECT_OPTION_PALETTE, expandHex, isHexColor, nextPaletteColor } from '../utils/select-option-palette'
import { losslessRetypeTargets, retainedRetypeValidationRules, validationPanelTypeFor } from '../utils/field-retype'
import { aiTokensConsumed, fieldTypeLabel } from '../utils/meta-core-labels'
import { aiShortcutErrorMessage } from '../utils/meta-api-error-labels'
import { aiBulkLabel } from '../utils/meta-ai-bulk-labels'
import {
  AI_SHORTCUT_COMPUTED_SOURCE_TYPES,
  AI_SHORTCUT_KINDS,
  AI_SHORTCUT_MAX_INSTRUCTION_LENGTH,
  AI_SHORTCUT_MAX_OPTIONS,
  AI_SHORTCUT_MAX_OPTION_LENGTH,
  AI_SHORTCUT_MAX_SOURCE_FIELDS,
  AI_SHORTCUT_MAX_TARGET_LANG_LENGTH,
  fetchAiUsageSummaryWithProbeCache,
  type AiFormulaSuggestOutcome,
  type AiShortcutPreviewOutcome,
} from '../composables/useAiShortcut'
import type { AiShortcutConfigInput, AiShortcutKind, AiShortcutPreviewData, AiUsageSummary } from '../api/client'
import MetaFieldValidationPanel from './MetaFieldValidationPanel.vue'
import { MtButton, MtIconButton } from '../ui'

/** Field types where the validation panel is configurable. */
const VALIDATION_PANEL_TYPES: ReadonlySet<string> = new Set(['string', 'longText', 'number', 'select', 'multiSelect'])

// Single source of truth with the retype rule filter (utils/field-retype.ts): the panel
// that authors a rule is the panel that decides whether the rule may survive a retype.
// The `?? 'select'` only ever fires for types the panel is not rendered for at all
// (validationPanelVisible gates on VALIDATION_PANEL_TYPES) — kept for the old behaviour.
function mapTypeForValidationPanel(fieldType: string): 'text' | 'number' | 'select' {
  return validationPanelTypeFor(fieldType) ?? 'select'
}

/**
 * Translate the engine-shape validation array stored on `field.property`
 * (`{ type, params, message }`) into the flat UI shape the panel expects
 * (`{ type, value, message }`).
 */
function rulesFromProperty(property: Record<string, unknown> | null | undefined): FieldValidationRule[] {
  const raw = property?.validation
  if (!Array.isArray(raw)) return []
  const out: FieldValidationRule[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const obj = entry as Record<string, unknown>
    const type = typeof obj.type === 'string' ? obj.type : ''
    if (!type) continue
    const message = typeof obj.message === 'string' ? obj.message : undefined
    const params = obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params)
      ? (obj.params as Record<string, unknown>)
      : undefined
    let value: FieldValidationRule['value']
    if (type === 'min' || type === 'max' || type === 'minLength' || type === 'maxLength') {
      const raw = params?.value ?? (obj as { value?: unknown }).value
      const num = typeof raw === 'number' ? raw : Number(raw)
      if (Number.isFinite(num)) value = num
    } else if (type === 'pattern') {
      const raw = params?.regex ?? (obj as { value?: unknown }).value
      if (typeof raw === 'string') value = raw
    } else if (type === 'enum') {
      const raw = params?.values ?? (obj as { value?: unknown }).value
      if (Array.isArray(raw)) {
        value = raw.filter((v): v is string => typeof v === 'string')
      }
    }
    out.push({ type: type as FieldValidationRule['type'], ...(value !== undefined ? { value } : {}), ...(message ? { message } : {}) })
  }
  return out
}

/**
 * Translate UI-shape rules back into the engine contract for persistence
 * in `field.property.validation`. Drops entries the engine cannot
 * enforce (missing required numeric/regex/enum value).
 */
function rulesToProperty(rules: FieldValidationRule[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const rule of rules) {
    const base: Record<string, unknown> = { type: rule.type }
    if (rule.message) base.message = rule.message
    switch (rule.type) {
      case 'required':
        out.push(base)
        break
      case 'min':
      case 'max':
      case 'minLength':
      case 'maxLength': {
        const num = typeof rule.value === 'number' ? rule.value : Number(rule.value)
        if (!Number.isFinite(num)) continue
        base.params = { value: num }
        out.push(base)
        break
      }
      case 'pattern': {
        if (typeof rule.value !== 'string' || rule.value.length === 0) continue
        base.params = { regex: rule.value }
        out.push(base)
        break
      }
      case 'enum': {
        if (!Array.isArray(rule.value)) continue
        const values = rule.value.filter((v): v is string => typeof v === 'string')
        base.params = { values }
        out.push(base)
        break
      }
    }
  }
  return out
}

const FIELD_TYPES: MetaFieldCreateType[] = [
  'string', 'longText', 'number', 'boolean', 'date', 'dateTime', 'select', 'multiSelect', 'link', 'person',
  'formula', 'lookup', 'rollup', 'attachment',
  'currency', 'percent', 'rating', 'duration', 'url', 'email', 'phone', 'barcode', 'qrcode', 'location', 'button',
  ...SYSTEM_FIELD_TYPES,
]
const FIELD_ICONS: Record<string, string> = {
  string: 'Aa', longText: '\u00B6', number: '#', boolean: '\u2611', date: '\u{1F4C5}', dateTime: '\u{1F552}', select: '\u25CF', multiSelect: '\u25C9',
  link: '\u21C4', person: '\u{1F464}', lookup: '\u2197', rollup: '\u03A3', formula: 'fx', attachment: '\uD83D\uDCCE',
  currency: '\u00A4', percent: '%', rating: '\u2605', duration: '\u23F1', url: '\u{1F517}', email: '\u2709', phone: '\u260E', barcode: '\u25A5', qrcode: '\u25A6', location: '\u{1F4CD}',
  autoNumber: '#+', createdTime: 'CT', modifiedTime: 'MT', createdBy: 'CB', modifiedBy: 'MB', button: '\u{1F518}',
}

const props = defineProps<{
  visible: boolean
  canManageFields?: boolean
  formDirty?: boolean
  captureConversionSession?: (sheetId: string) => ConversionSession
  fields: MetaField[]
  sheets: MetaSheet[]
  sheetId: string
  // S4 companion guard: hierarchy reparent writes a single `[parentRecordId]`
  // into the configured parent link field, so the field manager must not offer
  // a downgrade path from single-value link to multi-value link for those IDs.
  hierarchyParentFieldIds?: string[]
  // #5b: formula dry-run callback (the workbench wires it to client.dryRunFormula). Optional so the
  // panel degrades gracefully (button hidden) where no fn is provided.
  dryRunFn?: (params: { sheetId: string; expression: string; sampleValues: Record<string, unknown>; recordId?: string }) => Promise<DryRunResult>
  // #5c: the currently-selected record, if any. When present, a "preview with current record" button
  // appears that samples this record's real values server-side (manual samples still override).
  currentRecordId?: string | null
  // A3 §2.1: config-time AI shortcut preview over the inline DRAFT config.
  // The workbench wires this to useAiShortcut.previewWithConfig so the
  // unified in-flight guard covers this entry point too. null outcome =
  // guarded no-op (another AI request is in flight / countdown active).
  aiPreviewFn?: (params: { recordId: string; config: AiShortcutConfigInput }) => Promise<AiShortcutPreviewOutcome | null>
  // Review F3: unified AI busy state (request in flight on ANY surface, or a
  // RATE_LIMITED countdown). The preview button disables on it — same as the
  // drawer's aiBusy — instead of offering a click the guard silently refuses.
  aiPreviewBusy?: boolean
  // A3 §2.4: admin usage summary (403 probe is session-cached by the helper).
  aiUsageSummaryFn?: () => Promise<AiUsageSummary>
  // M4 / Lane B2: NL→formula suggest over the inline instruction. The
  // workbench wires this to useAiShortcut.suggestFormula so the unified
  // in-flight guard + countdown cover this entry point too. null outcome =
  // guarded no-op (another AI request is in flight / countdown active).
  formulaSuggestFn?: (params: { instruction: string }) => Promise<AiFormulaSuggestOutcome | null>
  // A11 (customer feedback 2026-09-24 #7c): the server reports the AI surfaces available
  // (GET /api/multitable/ai/availability, resolved fail-closed by the workbench). Absent/false ⇒
  // the AI section collapses to a one-line "not enabled" notice + help, and the usage card, the
  // config-time preview, the bulk-fill trigger and the formula AI-suggest panel are not rendered.
  // RENDER-ONLY: a saved `property.aiShortcut` still hydrates, serializes and is re-emitted on save.
  aiAvailable?: boolean
  // A11: WORDING ONLY (never the gate). True only when the server EXPLICITLY answered
  // `{ available: false }` → the collapsed line says 「未开通」. Absent/false (the availability read
  // failed, or has not answered yet) → neutral 「AI 状态暂时无法确认」: an error is not "not enabled".
  aiUnavailableConfirmed?: boolean
  // Cross-base link picker (design 2026-06-14). The base-read gate is the FE's
  // source of truth: these fns are the ONLY way the picker learns what bases /
  // foreign sheets exist, and both are backend base-read-gated (listBases returns
  // only bases with a readable sheet; loadContext({baseId}).sheets is read-gated).
  // The picker NEVER computes its own readability. Optional so the panel degrades
  // to same-base-only where no fn is wired. The workbench MUST resolve
  // listForeignSheetsFn from the BARE client.loadContext, never the workbench's
  // switchBase/loadBaseContext mutators (those would yank the user's active base).
  listBasesFn?: () => Promise<MetaBase[]>
  listForeignSheetsFn?: (baseId: string) => Promise<MetaSheet[]>
  // 3c foreign-field picker: enumerate a sheet's fields so the lookup/rollup TARGET field and the
  // rollup FILTER condition fields are PICKED (not hand-typed). The workbench wires this to
  // client.listFields. Optional — absent / unresolvable foreign sheet / load failure → the inputs fall
  // back to typed-id (cross-base + not-yet-loaded still work). NEVER computes its own readability; the
  // callback (client.listFields) is the read-gated source of truth, mirroring listForeignSheetsFn.
  listForeignFieldsFn?: (sheetId: string) => Promise<MetaField[]>
}>()

const emit = defineEmits<{
  (e: 'open-record', recordId: string): void
  (e: 'close'): void
  (e: 'create-field', input: { sheetId: string; name: string; type: string; property?: Record<string, unknown> }): void
  (e: 'update-field', fieldId: string, input: { name?: string; takePlaceOf?: string; type?: string; property?: Record<string, unknown> }): void
  (e: 'delete-field', fieldId: string): void
  (e: 'update:dirty', dirty: boolean): void
  // B-3: open the AI bulk-fill (whole-column) review-before-write dialog for a
  // field that has a PERSISTED aiShortcut. The Workbench owns the dialog +
  // scope (it knows the active view + grid selection).
  (e: 'bulk-fill', payload: { fieldId: string }): void
}>()

const { isZh } = useLocale()
const { hasFeature } = useFeatureFlags()
const conversionEnabled = computed(() => props.canManageFields && !!props.captureConversionSession && hasFeature('fieldRetypeConvert'))
const conversionDraftHint = computed(() => isZh.value ? '请先保存或放弃表单修改。' : 'Save or discard form edits first.')
// A poll may replace or remove the source field before the write returns.
const conversion = shallowRef<{ field: MetaField; session: ConversionSession } | null>(null)
const conversionSourceType = computed(() => props.visible
  ? props.fields.find(field => field.id === conversion.value?.field.id)?.type
  : undefined)

function openConversion(field: MetaField) {
  if (conversion.value || !conversionEnabled.value || managerDirty.value || props.formDirty) return
  const session = props.captureConversionSession?.(props.sheetId)
  if (session?.isCurrent()) conversion.value = { field, session }
}

watchEffect(() => {
  const session = conversion.value?.session
  if (session && (!conversionEnabled.value || !session.isCurrent())) conversion.value = null
})

function openRejectedRecord(recordId: string) {
  requestClose()
  emit('open-record', recordId)
}

const ml = (key: Parameters<typeof managerLabel>[0]) => managerLabel(key, isZh.value)
const duplicateRenameTitle = computed(() => isZh.value ? '请先解决重复名称再确认' : 'Resolve the duplicate name to confirm')

const newFieldName = ref('')
const newFieldType = ref<MetaFieldCreateType>('string')
const newFieldConfigVisible = ref(false)
const editingId = ref<string | null>(null)
const editingName = ref('')
const deleteTargetId = ref<string | null>(null)
// Feedback B (2026-09-14): the field list could only be reordered one slot at a time with the
// ▲▼ buttons. These two refs back a press-and-drag reorder of the same rows. HTML5 drag
// (`draggable` + dragstart/dragover/drop), mirroring MetaFieldHeader.vue's column reorder in this
// same package -- the browser then supplies the drag image, the auto-scroll inside the scrolling
// `.meta-field-mgr__body`, and the Escape-cancels-the-drag behaviour for free, none of which a
// hand-rolled pointer drag would get. The dragged id lives in a REF (the MetaHierarchyView.vue
// variant) instead of being read back out of `event.dataTransfer`, so the drop knows its source
// even where the platform DataTransfer is unavailable; `setData` is still called on dragstart
// because Firefox refuses to start a drag without it.
const dragFieldId = ref<string | null>(null)
const dragOverFieldId = ref<string | null>(null)
const configTargetId = ref<string | null>(null)
const configDraftType = ref<string | null>(null)
// #9: the type the panel was HYDRATED with. Splits the two signals that used to be
// conflated by `fieldConfigSchemaChanged`: `configDraftType !== baseline` is the USER
// picking a new type in the dropdown (allowed), `stored type !== baseline` is the
// field being re-typed in the BACKGROUND (still blocks the save).
const configTypeBaseline = ref<string | null>(null)
const fieldConfigError = ref('')
// r2 item 6: distinct field-level state for "every persisted AI source field was deleted" — drives a
// warning banner ON the AI config section so the user sees the AI section is the blocker (not their
// unrelated edit). We still BLOCK the save (no silent auto-disable); this only makes it legible.
const aiSourceAllDeletedBlocked = ref(false)

const selectDraft = reactive<{ options: Array<{ value: string; color: string }> }>({
  options: [{ value: '', color: '' }],
})
// `foreignBaseId`/`crossBase` are the cross-base opt-in (design 2026-06-14).
// crossBase OFF = today's same-base path (foreignSheetId over same-base
// targetSheets); ON = foreignBaseId + foreignSheetId picked from the gated
// listBasesFn / listForeignSheetsFn. The two modes keep separate state so a
// stale id never leaks across a toggle.
const linkDraft = reactive<{ foreignSheetId: string; crossBase: boolean; foreignBaseId: string; limitSingleRecord: boolean }>({
  foreignSheetId: '',
  crossBase: false,
  foreignBaseId: '',
  limitSingleRecord: false,
})
// Cross-base picker fetched state. The base list + foreign-sheet list come ONLY
// from the gated fns — never recomputed locally. `crossBaseSheetsError` true =>
// the foreign-base read failed (403 or transport); fail-closed (the save is
// blocked and a gated notice renders), never a silent same-base save.
const crossBaseBases = ref<MetaBase[]>([])
const crossBaseSheets = ref<MetaSheet[]>([])
const crossBaseSheetsLoading = ref(false)
const crossBaseSheetsError = ref(false)
// Monotonic guard: a slow stale foreign-sheet response must not overwrite a
// newer base pick (mirrors the dryRun/aggregate seq precedent).
let crossBaseFetchSeq = 0
const personDraft = reactive<{ limitSingleRecord: boolean }>({
  limitSingleRecord: true,
})
const lookupDraft = reactive<{ linkFieldId: string; targetFieldId: string; foreignSheetId: string }>({
  linkFieldId: '',
  targetFieldId: '',
  foreignSheetId: '',
})
// Slice 3b — filter conditions are edited as string-valued rows in the builder; mapped to/from the
// typed RollupFilterCondition (value: unknown) on hydrate/save so the UI never binds v-model to unknown.
type RollupFilterDraftRow = { fieldId: string; operator: string; value: string }
const rollupDraft = reactive<{ linkFieldId: string; targetFieldId: string; foreignSheetId: string; aggregation: RollupAggregation; filters: RollupFilterDraftRow[]; filterConjunction: 'and' | 'or' }>({
  linkFieldId: '',
  targetFieldId: '',
  foreignSheetId: '',
  aggregation: 'count',
  filters: [],
  filterConjunction: 'and',
})
// Operators offered in the builder. The backend (isRollupFilterOperatorCompatible) validates per the
// resolved target-field type at SAVE and returns a clear error for an incompatible op — so the builder
// offers the full set rather than constraining (constraining needs foreign-field type enumeration, a
// follow-up data flow). Values lower-case to the backend's accepted operators.
const ROLLUP_FILTER_OPERATOR_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'is', label: '=' }, { value: 'isNot', label: '≠' },
  { value: 'contains', label: 'contains' }, { value: 'doesNotContain', label: 'does not contain' },
  { value: 'greater', label: '>' }, { value: 'greaterequal', label: '≥' },
  { value: 'less', label: '<' }, { value: 'lessequal', label: '≤' },
  { value: 'isEmpty', label: 'is empty' }, { value: 'isNotEmpty', label: 'is not empty' },
]
const ROLLUP_FILTER_OPS_NO_VALUE = new Set(['isEmpty', 'isNotEmpty', 'isempty', 'isnotempty'])
function addRollupFilter(): void {
  rollupDraft.filters.push({ fieldId: '', operator: 'is', value: '' })
}
function removeRollupFilter(index: number): void {
  rollupDraft.filters.splice(index, 1)
}
// Builder rows → typed conditions for save: drop incomplete rows (need fieldId+operator), omit `value`
// for the no-value operators (isEmpty/isNotEmpty).
function rollupFilterPayload(): RollupFilterCondition[] {
  return rollupDraft.filters
    .filter((c) => c.fieldId.trim() !== '' && c.operator.trim() !== '')
    .map((c) => (ROLLUP_FILTER_OPS_NO_VALUE.has(c.operator.trim().toLowerCase())
      ? { fieldId: c.fieldId.trim(), operator: c.operator }
      : { fieldId: c.fieldId.trim(), operator: c.operator, value: c.value }))
}
const formulaDraft = reactive<{ expression: string }>({
  expression: '',
})
const formulaFunctionSearch = ref('')
const formulaFunctionCategory = ref<FormulaFunctionCategory | 'all'>('all')
const formulaFunctionCategories = computed(() => getFormulaFunctionCategories(isZh.value))
const attachmentDraft = reactive<{ maxFiles: number; acceptedMimeTypesText: string }>({
  maxFiles: 1,
  acceptedMimeTypesText: '',
})
const currencyDraft = reactive<{ code: string; decimals: number }>({
  code: 'CNY',
  decimals: 2,
})
const numberDraft = reactive<{ decimals: number | null; thousands: boolean; unit: string }>({
  decimals: null,
  thousands: false,
  unit: '',
})
const percentDraft = reactive<{ decimals: number }>({
  decimals: 1,
})
const ratingDraft = reactive<{ max: number }>({
  max: 5,
})
const durationDraft = reactive<{ durationFormat: DurationFormat }>({
  durationFormat: 'h:mm',
})
// B1-c button field config draft. `actionConfig` is carried OPAQUELY (the form
// doesn't edit it) so a label/variant edit re-emits it intact — update-field
// replaces property wholesale, so dropping it here would clobber a server-
// authored action config (the design-lock §3.4 "edit label keeps actionConfig").
const buttonDraft = reactive<{
  label: string
  variant: ButtonFieldVariant
  actionType: string
  confirm: { enabled: boolean; message: string }
  actionConfig: Record<string, unknown> | null
}>({
  label: '',
  variant: 'secondary',
  actionType: 'record_click',
  confirm: { enabled: false, message: '' },
  actionConfig: null,
})
// B1-S1 D0-A: record_click (inert) + send_notification (first side-effecting
// action) are runnable from a button. The picker offers exactly the run route's
// enabled set so an authored button can't 400 on run.
const BUTTON_ACTION_TYPES = ['record_click', 'send_notification'] as const

function buttonActionTypeLabel(type: (typeof BUTTON_ACTION_TYPES)[number]): string {
  return type === 'send_notification'
    ? ml('field.buttonActionSendNotification')
    : ml('field.buttonActionRecordClick')
}

// B1-S1 D0-A: send_notification authoring fields. Held in a SEPARATE draft (the
// editable form view of buttonDraft.actionConfig) so the opaque-actionConfig
// clobber guard still holds for OTHER action types — we only re-serialize the
// notify shape into actionConfig when actionType === 'send_notification'.
const buttonNotifyDraft = reactive<{ message: string; userIds: string }>({
  message: '',
  userIds: '',
})

function parseRecipientUserIds(raw: string): string[] {
  return Array.from(new Set(
    raw.split(',').map((id) => id.trim()).filter((id) => id.length > 0),
  ))
}
const autoNumberDraft = reactive<{ prefix: string; digits: number; start: number }>({
  prefix: '',
  digits: 0,
  start: 1,
})
// --- A3 §2.1: aiShortcut config draft (string/longText targets) ---
const aiDraft = reactive<{
  enabled: boolean
  kind: AiShortcutKind
  sourceFieldIds: string[]
  options: string[]
  targetLang: string
  instruction: string
}>({
  enabled: false,
  kind: 'summarize',
  sourceFieldIds: [],
  options: [],
  targetLang: '',
  instruction: '',
})
const validationDraft = ref<FieldValidationRule[]>([])
// True when the field had explicit validation rules stored OR the user
// touched the panel. Keeps us from overwriting the engine's defaults
// (e.g. default `enum` on select, default `maxLength: 10000` on string)
// when the user opened the config section but never edited rules.
const validationDraftTouched = ref(false)
const fieldConfigBaseline = ref('')
const fieldConfigOutdated = ref(false)
const fieldConfigLiveRefreshText = ref('')
const fieldConfigSourceSignature = ref('')

const configTarget = computed(() => props.fields.find((field) => field.id === configTargetId.value) ?? null)
const deleteTarget = computed(() => props.fields.find((field) => field.id === deleteTargetId.value) ?? null)
const linkSourceFields = computed(() => props.fields.filter((field) => field.type === 'link'))
const targetSheets = computed(() => props.sheets.filter((sheet) => sheet.id !== props.sheetId))
const hierarchyParentFieldIdSet = computed(() => new Set(props.hierarchyParentFieldIds ?? []))
const linkSingleRecordLockedByHierarchy = computed(() => {
  const target = configTarget.value
  return target?.type === 'link'
    && target.property?.limitSingleRecord === true
    && hierarchyParentFieldIdSet.value.has(target.id)
})
// --- Cross-base link picker (design 2026-06-14) ---
// True when editing an EXISTING field that already stores a foreignBaseId:
// foreignBaseId is immutable, so the base <select> is read-only (only the
// foreign sheet within the locked base may change).
const linkBaseAxisLocked = computed(() =>
  Boolean(configTarget.value) && resolveLinkFieldProperty(configTarget.value?.property).foreignBaseId !== null,
)
// The cross-base TOGGLE is locked for ANY existing field — not just one that is
// already cross-base. Same-base↔cross-base re-targeting after create is a
// DEFERRED capability (design §7) AND unsafe: an existing same-base link's
// values are record IDs in the CURRENT base, so flipping it to a foreign base
// would silently break every linked value. So toggling is a create-only
// affordance; existing fields keep their stored cross-base-ness, read-only.
const linkCrossBaseToggleLocked = computed(() => Boolean(configTarget.value))
// The active base id, inferred from the current sheet (props carries no baseId).
// Used only to exclude the current sheet from the foreign-sheet list when the
// picked foreign base IS the active base (you can't link a sheet to itself).
const activeBaseId = computed(() =>
  props.sheets.find((sheet) => sheet.id === props.sheetId)?.baseId ?? null,
)
const crossBaseSheetOptions = computed(() => {
  const sameAsActive = !!linkDraft.foreignBaseId && linkDraft.foreignBaseId === activeBaseId.value
  return sameAsActive
    ? crossBaseSheets.value.filter((sheet) => sheet.id !== props.sheetId)
    : crossBaseSheets.value
})
// Resolve the stored foreign-base display name in edit mode (single locked
// option). Falls back to the raw id if listBasesFn hasn't resolved it — the
// locked select never depends on the full base list loading.
const lockedForeignBaseLabel = computed(() => {
  const id = linkDraft.foreignBaseId
  if (!id) return ''
  return crossBaseBases.value.find((base) => base.id === id)?.name ?? id
})

async function loadCrossBaseBases() {
  const fn = props.listBasesFn
  if (!fn) return
  try {
    crossBaseBases.value = await fn()
  } catch {
    // Read failure on the base list is non-fatal: the user simply has no bases
    // to pick (the gated save still blocks). Never throw out of config load.
    crossBaseBases.value = []
  }
}

// Fetch the foreign base's readable sheets via the gated fn. Fail-closed: any
// rejection (403 / transport) sets crossBaseSheetsError so the UI renders the
// gated notice and the save is blocked — it must NEVER fall through to a
// same-base property.
async function fetchCrossBaseSheets(baseId: string) {
  const fn = props.listForeignSheetsFn
  const seq = ++crossBaseFetchSeq
  crossBaseSheetsError.value = false
  if (!fn || !baseId) {
    crossBaseSheets.value = []
    crossBaseSheetsLoading.value = false
    return
  }
  crossBaseSheetsLoading.value = true
  try {
    const sheets = await fn(baseId)
    if (seq !== crossBaseFetchSeq) return
    crossBaseSheets.value = sheets
  } catch {
    if (seq !== crossBaseFetchSeq) return
    crossBaseSheets.value = []
    crossBaseSheetsError.value = true
  } finally {
    if (seq === crossBaseFetchSeq) crossBaseSheetsLoading.value = false
  }
}

function resetCrossBaseState() {
  crossBaseFetchSeq++
  crossBaseBases.value = []
  crossBaseSheets.value = []
  crossBaseSheetsLoading.value = false
  crossBaseSheetsError.value = false
}

// Toggle handler — clears the OTHER mode's selection so a stale sheet id can
// never leak into an emit. Off->on loads the base list; on->off restores the
// same-base path. The handler guard (not just `:disabled`) is the real
// enforcement: jsdom can dispatch `change` on a disabled checkbox, so a
// synthetic event must not be able to flip an existing field's cross-base-ness
// (mirrors the hierarchy single-record lock's defense-in-depth).
function onCrossBaseToggle() {
  if (configTarget.value) {
    // Existing field: re-targeting is forbidden. Snap the toggle back to the
    // stored cross-base-ness regardless of the synthetic event.
    linkDraft.crossBase = resolveLinkFieldProperty(configTarget.value.property).foreignBaseId !== null
    return
  }
  linkDraft.foreignSheetId = ''
  linkDraft.foreignBaseId = ''
  resetCrossBaseState()
  if (linkDraft.crossBase) void loadCrossBaseBases()
}

// Base pick — clears the prior foreign sheet (it belonged to the old base) and
// fetches the new base's sheets. Disabled in edit mode.
function onCrossBaseBasePick() {
  if (linkBaseAxisLocked.value) return
  linkDraft.foreignSheetId = ''
  void fetchCrossBaseSheets(linkDraft.foreignBaseId)
}

const formulaSourceFields = computed(() =>
  props.fields.filter((field) => field.id !== configTarget.value?.id && field.type !== 'formula'),
)
const formulaCatalogSections = computed(() =>
  getFormulaFunctionCatalog(formulaFunctionSearch.value, formulaFunctionCategory.value, isZh.value)
    .map((section) => ({ ...section, functions: section.functions.slice(0, 6) })),
)
const formulaDiagnostics = computed<FormulaDiagnostic[]>(() =>
  configTargetType.value === 'formula'
    ? validateFormulaExpression(formulaDraft.expression, formulaSourceFields.value, isZh.value)
    : [],
)
const configTargetType = computed(() => {
  if (configTarget.value) return configDraftType.value
  return newFieldConfigVisible.value && requiresConfig(newFieldType.value) ? newFieldType.value : null
})

/**
 * 关联字段草稿缺目标表（2026-09-10）。true ⇒ 面板给常驻提示 + 保存按钮禁用。
 *
 * 为什么要有这条：后端过去允许没有 foreignSheetId 的 link 字段落库（univer-meta.ts 的 §2a.2 墙在
 * `parseLinkFieldConfig` 返回 null 时直接放行），这样的字段一点「选择关联记录」就 400。现在后端已
 * fail-closed，这里是同一条规则的前置提示，也是"已有坏字段"在字段管理里的自愈入口：编辑它就会看到
 * 提示，选好目标表保存即修复。跨 base 与同 base 两条路径共用 `linkDraft.foreignSheetId`，所以一条判断
 * 覆盖两个 select。
 */
const linkTargetMissing = computed(() =>
  configTargetType.value === 'link' && !linkDraft.foreignSheetId.trim(),
)

/**
 * 同 base 路径下"一张可选的表都没有"（2026-09-10 反驳意见）。
 *
 * `targetSheets` 会排掉当前表（不能关联自己），所以一个只有一张表的 base 里这个下拉是空的；而编辑既有
 * 字段时跨 base 开关被 `linkCrossBaseToggleLocked` 锁死（同 base↔跨 base 改向会毁掉已存的记录 id 值，
 * 那条锁保持不动）。这两条一叠，用户看到的就是"提示要选目标表 + 空下拉 + 灰掉的保存"。这个计算量只用来
 * 把提示换成一句能执行的下一步，不解锁任何东西、也不放宽保存条件。
 * 跨 base 打开时不适用：那条路径自己有 loading / 403 / 空表三个提示（data-test="link-cross-base-*"）。
 */
const linkNoTargetSheetsAvailable = computed(() =>
  !linkDraft.crossBase && targetSheets.value.length === 0,
)

// 3c foreign-field picker (defined AFTER configTargetType — activeForeignSheetId reads it, and watch
// evaluates its source at registration). Foreign sheet = the active config's foreignSheetId override,
// else the chosen link field's foreignSheetId (link fields live in props.fields). Loaded via
// listForeignFieldsFn (workbench → client.listFields); empty when unavailable → target/filter inputs
// fall back to typed-id (cross-base / not-yet-loaded still work).
const foreignFields = ref<MetaField[]>([])
function linkFieldForeignSheetId(linkFieldId: string): string {
  const lf = props.fields.find((f) => f.id === linkFieldId)
  const fsid = (lf?.property as Record<string, unknown> | undefined)?.foreignSheetId
  return typeof fsid === 'string' ? fsid : ''
}
const activeForeignSheetId = computed<string>(() => {
  if (configTargetType.value === 'lookup') return lookupDraft.foreignSheetId.trim() || linkFieldForeignSheetId(lookupDraft.linkFieldId)
  if (configTargetType.value === 'rollup') return rollupDraft.foreignSheetId.trim() || linkFieldForeignSheetId(rollupDraft.linkFieldId)
  return ''
})
watch(activeForeignSheetId, async (sheetId) => {
  foreignFields.value = []
  const fn = props.listForeignFieldsFn
  if (!sheetId || !fn) return
  try {
    foreignFields.value = await fn(sheetId)
  } catch {
    foreignFields.value = [] // graceful: typed-id fallback
  }
}, { immediate: true })
const foreignFieldsAvailable = computed(() => foreignFields.value.length > 0)
function isForeignFieldKnown(fieldId: string): boolean {
  return foreignFields.value.some((f) => f.id === fieldId)
}
// Operator options constrained by the picked field's type, mirroring backend isRollupFilterOperatorCompatible:
// string → equality + contains; numeric/date → equality + comparison; boolean → equality only (+ universal
// empty ops). Unknown / not-yet-loaded field → the full set (the backend still validates at save).
const FOREIGN_NUMERIC_TYPES = new Set(['number', 'currency', 'percent', 'rating', 'duration', 'date'])
const FILTER_OPS_STRING = new Set(['is', 'isNot', 'contains', 'doesNotContain', 'isEmpty', 'isNotEmpty'])
const FILTER_OPS_NUMERIC = new Set(['is', 'isNot', 'greater', 'greaterequal', 'less', 'lessequal', 'isEmpty', 'isNotEmpty'])
const FILTER_OPS_BOOLEAN = new Set(['is', 'isNot', 'isEmpty', 'isNotEmpty'])
function operatorOptionsFor(fieldId: string): Array<{ value: string; label: string }> {
  const t = foreignFields.value.find((f) => f.id === fieldId)?.type
  if (!t) return ROLLUP_FILTER_OPERATOR_OPTIONS
  const allow = FOREIGN_NUMERIC_TYPES.has(t) ? FILTER_OPS_NUMERIC : t === 'boolean' ? FILTER_OPS_BOOLEAN : FILTER_OPS_STRING
  return ROLLUP_FILTER_OPERATOR_OPTIONS.filter((o) => allow.has(o.value))
}

// ---- #5b formula dry-run (C1–C4 per design #1869) ----
const DRY_RUN_NUMERIC_TYPES = new Set(['number', 'currency', 'percent', 'rating', 'duration', 'autoNumber'])
const dryRunSamples = reactive<Record<string, string>>({})
const dryRunResult = ref<DryRunResult | null>(null)
const dryRunRunning = ref(false)
const dryRunTransportError = ref<string | null>(null)
let dryRunSeq = 0
// C1: dry-run state is EPHEMERAL — cleared whenever the field config resets (close/reopen), so a
// reopened formula field never pre-fills last time's sample values (and missing_sample still fires).
function resetDryRunState() {
  for (const key of Object.keys(dryRunSamples)) delete dryRunSamples[key]
  dryRunResult.value = null
  dryRunTransportError.value = null
  dryRunRunning.value = false
  dryRunSeq++
}
// C1: referenced fields come from the EXISTING extractFormulaFieldRefs (no mirror helper → no drift)
const dryRunReferencedFields = computed(() => {
  if (configTargetType.value !== 'formula') return []
  // INTERSECT with formulaSourceFields — unknown {fld} refs are owned by the static diagnostics
  // (which error and disable Evaluate), so they don't get confusing sample rows here.
  return extractFormulaFieldRefs(formulaDraft.expression)
    .map((id) => formulaSourceFields.value.find((f) => f.id === id))
    .filter((field): field is NonNullable<typeof field> => Boolean(field))
    .map((field) => ({ id: field.id, name: field.name, type: field.type, numeric: DRY_RUN_NUMERIC_TYPES.has(field.type) }))
})
const dryRunInvalidNumeric = computed(() =>
  dryRunReferencedFields.value.some((f) => {
    const raw = dryRunSamples[f.id]
    const s = raw == null ? '' : String(raw) // type="number" v-model can yield a number, not a string
    return f.numeric && s.trim() !== '' && Number.isNaN(Number(s))
  }),
)
const dryRunHasStaticError = computed(() => formulaDiagnostics.value.some((d) => d.severity === 'error'))
// C2: Evaluate enabled iff non-empty + no static error + no invalid numeric input + not running + fn wired
const dryRunCanEvaluate = computed(() =>
  Boolean(props.dryRunFn) &&
  formulaDraft.expression.trim().length > 0 &&
  !dryRunHasStaticError.value &&
  !dryRunInvalidNumeric.value &&
  !dryRunRunning.value,
)
// C3: diagnostics sorted error > warning > info
const dryRunSortedDiagnostics = computed<DryRunDiagnostic[]>(() => {
  const order: Record<string, number> = { error: 0, warning: 1, info: 2 }
  return [...(dryRunResult.value?.diagnostics ?? [])].sort((a, b) => order[a.severity] - order[b.severity])
})
const dryRunResultText = computed(() => {
  const r = dryRunResult.value
  if (!r || !r.success || r.result === null || r.result === undefined) return ''
  return String(r.result)
})
function localizeDryRunDiag(diagnostic: DryRunDiagnostic): string {
  return localizeDryRunDiagnostic(diagnostic, isZh.value) // NEVER renders diagnostic.message
}
// C1 serialization: omit empty (→ server missing_sample), Number() for numeric, boolean for checkbox, else string
function buildDryRunSampleValues(): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const f of dryRunReferencedFields.value) {
    const raw = dryRunSamples[f.id]
    const s = raw == null ? '' : String(raw)
    if (s.trim() === '') continue // omit empty → server missing_sample
    if (f.numeric) out[f.id] = Number(s)
    else if (f.type === 'boolean') out[f.id] = s === 'true'
    else out[f.id] = s
  }
  return out
}
// #5c: a record is available to sample from → show the "preview with current record" button.
const dryRunHasRecord = computed(() => Boolean(props.currentRecordId))
// Shared core. recordId omitted → manual-sample path (#5b); recordId present → server samples that
// record's RAW values (#5c) with manual samples as per-field overrides. Same seq/stale/error handling.
async function executeDryRun(recordId?: string) {
  if (!props.dryRunFn || !dryRunCanEvaluate.value) return
  const seq = ++dryRunSeq
  dryRunRunning.value = true
  dryRunTransportError.value = null
  try {
    const res = await props.dryRunFn({
      sheetId: props.sheetId,
      expression: formulaDraft.expression,
      sampleValues: buildDryRunSampleValues(),
      ...(recordId ? { recordId } : {}),
    })
    if (seq !== dryRunSeq) return // stale response superseded
    dryRunResult.value = res
  } catch (err) {
    if (seq !== dryRunSeq) return
    dryRunResult.value = null
    const status = (err as { status?: number }).status
    if (status === 403) dryRunTransportError.value = ml('field.formulaDryRun.forbidden')
    else if (status === 413 || status === 422) dryRunTransportError.value = ml('field.formulaDryRun.tooLarge')
    else dryRunTransportError.value = ml('field.formulaDryRun.requestFailed')
  } finally {
    if (seq === dryRunSeq) dryRunRunning.value = false
  }
}
function runDryRun() { void executeDryRun() }
function runDryRunWithRecord() { void executeDryRun(props.currentRecordId ?? undefined) }
// C2: result describes the current expression; any edit clears it + invalidates an in-flight response.
// Also clear `running` — otherwise a superseded request's `finally` skips the reset (seq !== dryRunSeq)
// and the Evaluate button would stay disabled for the new expression.
watch(() => formulaDraft.expression, () => {
  dryRunResult.value = null
  dryRunTransportError.value = null
  dryRunRunning.value = false
  dryRunSeq++
})

// ---- M4 / Lane B2: NL→formula suggest (describe → candidate → accept) ----
const FORMULA_SUGGEST_MAX_INSTRUCTION_LENGTH = 500
const formulaSuggestInstruction = ref('')
const formulaSuggestCandidate = ref('')
const formulaSuggestError = ref('')
const formulaSuggestRunning = ref(false)
// The expression value we last copied via Accept. The "accepted, run Test" hint
// shows only while the textarea still holds exactly that — a manual edit (or a
// reset) makes it stale automatically (no watcher-ordering hazard).
const formulaSuggestAcceptedExpression = ref<string | null>(null)
const formulaSuggestAccepted = computed(
  () => formulaSuggestAcceptedExpression.value !== null && formulaDraft.expression === formulaSuggestAcceptedExpression.value,
)
let formulaSuggestSeq = 0

const formulaSuggestCanRun = computed(() =>
  Boolean(props.formulaSuggestFn) &&
  formulaSuggestInstruction.value.trim().length > 0 &&
  !formulaSuggestRunning.value &&
  // Review F3: countdown / cross-surface in-flight → disable, like the AI preview.
  !props.aiPreviewBusy,
)

async function runFormulaSuggest() {
  if (!props.formulaSuggestFn || !formulaSuggestCanRun.value) return
  const seq = ++formulaSuggestSeq
  formulaSuggestRunning.value = true
  formulaSuggestError.value = ''
  formulaSuggestCandidate.value = ''
  formulaSuggestAcceptedExpression.value = null
  try {
    const outcome = await props.formulaSuggestFn({ instruction: formulaSuggestInstruction.value.trim() })
    if (seq !== formulaSuggestSeq) return
    if (!outcome) return // unified in-flight guard refused (another AI request active)
    if ('error' in outcome) {
      // AI-state errors use the §2.3 copy (fall back to the raw message for unknown codes).
      formulaSuggestError.value = aiShortcutErrorMessage(outcome.error.code, isZh.value) ?? outcome.error.message
      return
    }
    formulaSuggestCandidate.value = outcome.data.candidate
  } finally {
    if (seq === formulaSuggestSeq) formulaSuggestRunning.value = false
  }
}

// Accept = copy the candidate into the expression textarea (no auto-persist —
// the user still runs Test/dry-run + Save). The expression watch clears the
// candidate, so re-show the "accepted" hint explicitly.
function acceptFormulaSuggest() {
  if (!formulaSuggestCandidate.value) return
  const accepted = formulaSuggestCandidate.value
  formulaDraft.expression = accepted
  formulaSuggestCandidate.value = ''
  formulaSuggestError.value = ''
  formulaSuggestAcceptedExpression.value = accepted
}

function rejectFormulaSuggest() {
  formulaSuggestCandidate.value = ''
  formulaSuggestError.value = ''
  formulaSuggestAcceptedExpression.value = null
}

function resetFormulaSuggestState() {
  formulaSuggestInstruction.value = ''
  formulaSuggestCandidate.value = ''
  formulaSuggestError.value = ''
  formulaSuggestRunning.value = false
  formulaSuggestAcceptedExpression.value = null
  formulaSuggestSeq++
}

/** User picked a different type in the edit panel's type dropdown. NEVER blocks. */
const userRetypeRequested = computed(() =>
  Boolean(
    configTarget.value &&
    configTypeBaseline.value &&
    configDraftType.value &&
    configDraftType.value !== configTypeBaseline.value,
  ),
)
/**
 * The STORED type moved under us since hydration (someone else re-typed the field).
 * This is the only leg that blocks the save — the drafts on screen were built for the
 * old type. Falls back to the pre-split comparison when no baseline was recorded.
 */
const backendTypeDrift = computed(() => {
  const target = configTarget.value
  if (!target) return false
  const baseline = configTypeBaseline.value ?? configDraftType.value
  return Boolean(baseline) && displayFieldType(target) !== baseline
})
const fieldConfigBlockingReason = computed(() => {
  if (!configTarget.value || !fieldConfigOutdated.value || !backendTypeDrift.value) return ''
  return ml('field.changedTypeBlocking')
})
/**
 * Type dropdown contents: the hydrated type + its lossless targets. Keyed off the
 * BASELINE (not the live stored type) so a background retype can't empty the list out
 * from under the current selection — that case is handled by `backendTypeDrift`.
 */
const configRetypeOptions = computed<string[]>(() => {
  const baseline = configTypeBaseline.value
  if (!configTarget.value || !baseline) return []
  // F8A: the source field's stored `property` decides the longText row — a RICH longText
  // offers nothing (its HTML would show as bare markup in a text field). The server
  // re-checks the same rule against the DB row, so this is the dropdown, not the wall.
  const targets = losslessRetypeTargets(baseline, configTarget.value.property)
  return targets.length ? [baseline, ...targets] : []
})
const retypeNoticeText = computed(() =>
  userRetypeRequested.value
    ? fieldRetypeNotice(
        fieldTypeLabel(configDraftType.value ?? '', isZh.value),
        isZh.value,
        { from: configTypeBaseline.value ?? '', to: configDraftType.value ?? '' },
      )
    : '',
)
const fieldConfigWarningText = computed(() => {
  return fieldConfigBlockingReason.value || ml('field.changedWarning')
})
const newFieldTypeIsSystem = computed(() => isSystemFieldCreateType(newFieldType.value))

/**
 * Compare field names case-insensitively after trimming. Field-name UIs
 * across the app treat names as user-facing labels, and the friendlier
 * default for inline conflict detection is to flag "Status" vs "status"
 * before the user round-trips to the backend.
 */
function normalizeFieldName(name: string): string {
  return name.trim().toLowerCase()
}

const addNameConflict = computed(() => {
  const normalized = normalizeFieldName(newFieldName.value)
  if (!normalized) return false
  return props.fields.some((field) => normalizeFieldName(field.name) === normalized)
})

/**
 * #3: the two legs of the '+ Add' :disabled predicate, spelled out. Display-only —
 * deliberately NOT part of `hasPendingDrafts`, so an untouched panel with the hint
 * showing still closes without the discard confirm.
 */
const addNameMissing = computed(() => newFieldName.value.trim().length === 0)
const addDisabledHint = computed(() => {
  if (addNameMissing.value) return ml('field.nameRequiredHint')
  if (addNameConflict.value) return duplicateFieldName(newFieldName.value.trim(), isZh.value)
  return ''
})

const renameNameConflict = computed(() => {
  if (!editingId.value) return false
  const normalized = normalizeFieldName(editingName.value)
  if (!normalized) return false
  return props.fields.some(
    (field) => field.id !== editingId.value && normalizeFieldName(field.name) === normalized,
  )
})

const validationPanelVisible = computed(() => {
  const draftType = configDraftType.value
  if (!draftType) return false
  return VALIDATION_PANEL_TYPES.has(draftType)
})

const validationPanelFieldType = computed(() => {
  return mapTypeForValidationPanel(configDraftType.value ?? '')
})

const validationPanelOptions = computed(() => {
  if (configDraftType.value !== 'select' && configDraftType.value !== 'multiSelect') return undefined
  return selectDraft.options
    .map((option) => ({ value: option.value.trim() }))
    .filter((option) => option.value.length > 0)
})

function onValidationRulesChange(rules: FieldValidationRule[]) {
  validationDraft.value = [...rules]
  validationDraftTouched.value = true
}

function onNumberDecimalsInput(event: Event) {
  const value = (event.target as HTMLInputElement).value.trim()
  numberDraft.decimals = value === '' ? null : Number(value)
}

function requiresConfig(type: MetaFieldCreateType): boolean {
  return [
    'select', 'multiSelect', 'link', 'person', 'lookup', 'rollup', 'formula', 'attachment',
    'number', 'currency', 'percent', 'rating', 'duration', 'longText', 'autoNumber', 'button',
  ].includes(type)
}

function displayFieldType(field: MetaField): string {
  if (field.type === 'link' && field.property?.refKind === 'user') return 'person'
  return field.type
}

function fieldTypeName(field: MetaField): string {
  return fieldTypeLabel(displayFieldType(field), isZh.value)
}

function resetAiDraft() {
  aiDraft.enabled = false
  aiDraft.kind = 'summarize'
  aiDraft.sourceFieldIds = []
  aiDraft.options = []
  aiDraft.targetLang = ''
  aiDraft.instruction = ''
  aiPreviewSeq++
  aiPreviewRunning.value = false
  aiPreviewData.value = null
  aiPreviewError.value = ''
}

function resetDrafts() {
  resetAiDraft()
  selectDraft.options = [{ value: '', color: '' }]
  linkDraft.foreignSheetId = ''
  linkDraft.crossBase = false
  linkDraft.foreignBaseId = ''
  linkDraft.limitSingleRecord = false
  resetCrossBaseState()
  personDraft.limitSingleRecord = true
  lookupDraft.linkFieldId = ''
  lookupDraft.targetFieldId = ''
  lookupDraft.foreignSheetId = ''
  rollupDraft.linkFieldId = ''
  rollupDraft.targetFieldId = ''
  rollupDraft.foreignSheetId = ''
  rollupDraft.aggregation = 'count'
  rollupDraft.filters = []
  rollupDraft.filterConjunction = 'and'
  formulaDraft.expression = ''
  formulaFunctionSearch.value = ''
  formulaFunctionCategory.value = 'all'
  resetDryRunState()
  resetFormulaSuggestState()
  attachmentDraft.maxFiles = 1
  attachmentDraft.acceptedMimeTypesText = ''
  currencyDraft.code = 'CNY'
  currencyDraft.decimals = 2
  numberDraft.decimals = null
  numberDraft.thousands = false
  numberDraft.unit = ''
  percentDraft.decimals = 1
  ratingDraft.max = 5
  durationDraft.durationFormat = 'h:mm'
  autoNumberDraft.prefix = ''
  autoNumberDraft.digits = 0
  autoNumberDraft.start = 1
  buttonDraft.label = ''
  buttonDraft.variant = 'secondary'
  buttonDraft.actionType = 'record_click'
  buttonDraft.confirm = { enabled: false, message: '' }
  buttonDraft.actionConfig = null
  buttonNotifyDraft.message = ''
  buttonNotifyDraft.userIds = ''
  validationDraft.value = []
  validationDraftTouched.value = false
  fieldConfigError.value = ''
  aiSourceAllDeletedBlocked.value = false
}

function serializeFieldDraft(type: string | null): string {
  const validation = VALIDATION_PANEL_TYPES.has(type ?? '') && validationDraftTouched.value
    ? rulesToProperty(validationDraft.value)
    : undefined
  if (type === 'select' || type === 'multiSelect') {
    return JSON.stringify({
      options: selectDraft.options.map((option) => ({
        value: option.value.trim(),
        color: option.color.trim(),
      })),
      validation,
    })
  }
  if (type === 'link') {
    return JSON.stringify({
      foreignSheetId: linkDraft.foreignSheetId,
      // Cross-base keys only when toggled on, so a same-base field's signature
      // is byte-for-byte what it was before this feature (no spurious dirty).
      ...(linkDraft.crossBase ? { crossBase: true, foreignBaseId: linkDraft.foreignBaseId } : {}),
      limitSingleRecord: linkSingleRecordLockedByHierarchy.value || linkDraft.limitSingleRecord,
    })
  }
  if (type === 'person') {
    return JSON.stringify({
      limitSingleRecord: linkSingleRecordLockedByHierarchy.value || personDraft.limitSingleRecord,
    })
  }
  if (type === 'lookup') {
    return JSON.stringify({
      linkFieldId: lookupDraft.linkFieldId,
      targetFieldId: lookupDraft.targetFieldId,
      foreignSheetId: lookupDraft.foreignSheetId,
    })
  }
  if (type === 'rollup') {
    return JSON.stringify({
      linkFieldId: rollupDraft.linkFieldId,
      targetFieldId: rollupDraft.targetFieldId,
      foreignSheetId: rollupDraft.foreignSheetId,
      aggregation: rollupDraft.aggregation,
      filters: rollupFilterPayload(),
      filterConjunction: rollupDraft.filterConjunction,
    })
  }
  if (type === 'formula') {
    return JSON.stringify({ expression: formulaDraft.expression.trim() })
  }
  if (type === 'attachment') {
    return JSON.stringify({
      maxFiles: attachmentDraft.maxFiles,
      acceptedMimeTypesText: attachmentDraft.acceptedMimeTypesText.trim(),
    })
  }
  if (type === 'currency') {
    return JSON.stringify({ code: currencyDraft.code.trim().toUpperCase(), decimals: currencyDraft.decimals })
  }
  if (type === 'number') {
    return JSON.stringify({
      decimals: numberDraft.decimals,
      thousands: numberDraft.thousands,
      unit: numberDraft.unit.trim(),
      validation,
    })
  }
  if (type === 'percent') {
    return JSON.stringify({ decimals: percentDraft.decimals })
  }
  if (type === 'rating') {
    return JSON.stringify({ max: ratingDraft.max })
  }
  if (type === 'duration') {
    return JSON.stringify({ durationFormat: durationDraft.durationFormat })
  }
  if (type === 'button') {
    // B1-S1 D0-A: for send_notification, the actionConfig is the EDITABLE notify
    // shape (message + recipient user ids). Other action types keep the opaque
    // carried-through actionConfig (clobber guard).
    const actionType = buttonDraft.actionType.trim()
    const actionConfig = actionType === 'send_notification'
      ? { message: buttonNotifyDraft.message.trim(), userIds: parseRecipientUserIds(buttonNotifyDraft.userIds) }
      : buttonDraft.actionConfig
    return JSON.stringify({
      label: buttonDraft.label.trim(),
      variant: buttonDraft.variant,
      actionType,
      confirm: { enabled: buttonDraft.confirm.enabled, message: buttonDraft.confirm.message.trim() },
      actionConfig,
    })
  }
  if (type === 'autoNumber') {
    return JSON.stringify({
      prefix: autoNumberDraft.prefix.trim(),
      digits: autoNumberDraft.digits,
      start: autoNumberDraft.start,
      startAt: autoNumberDraft.start,
    })
  }
  if (type === 'string' || type === 'longText') {
    // A3: the ai draft participates in dirty/outdated detection so an
    // aiShortcut-only edit marks the config dirty (and a background field
    // change while editing flips the outdated banner, same as validation).
    return JSON.stringify({ validation, aiShortcut: serializeAiDraft() })
  }
  if (type === 'number') {
    return JSON.stringify({ validation })
  }
  return ''
}

function serializeAiDraft(): Record<string, unknown> | null {
  if (!aiDraft.enabled) return null
  return {
    kind: aiDraft.kind,
    sourceFieldIds: [...aiDraft.sourceFieldIds],
    options: [...aiDraft.options],
    targetLang: aiDraft.targetLang,
    instruction: aiDraft.instruction,
  }
}

function serializeFieldSourceSignature(field: MetaField | null): string {
  if (!field) return ''
  return JSON.stringify({
    id: field.id,
    name: field.name,
    type: field.type,
    property: field.property ?? null,
    fields: props.fields.map((item) => ({
      id: item.id,
      name: item.name,
      type: item.type,
      property: item.property ?? null,
    })),
    sheets: props.sheets.map((sheet) => ({
      id: sheet.id,
      name: sheet.name,
    })),
    sheetId: props.sheetId,
  })
}

function hydrateExistingFieldConfig(field: MetaField, options?: { liveRefreshText?: string }) {
  newFieldConfigVisible.value = false
  configTargetId.value = field.id
  resetDrafts()
  const fieldType = displayFieldType(field)
  configDraftType.value = fieldType
  configTypeBaseline.value = fieldType
  fieldConfigLiveRefreshText.value = options?.liveRefreshText ?? ''
  if (fieldType === 'select' || fieldType === 'multiSelect') {
    const optionsList = resolveSelectFieldOptions(field.property)
    selectDraft.options = optionsList.length > 0
      ? optionsList.map((option) => ({ value: option.value, color: option.color ?? '' }))
      : [{ value: '', color: '' }]
  } else if (fieldType === 'link') {
    const property = resolveLinkFieldProperty(field.property)
    linkDraft.foreignSheetId = property.foreignSheetId ?? ''
    linkDraft.limitSingleRecord = property.limitSingleRecord
    // Cross-base existing field: reflect the stored base (axis locked), resolve
    // its name for the locked select, and fetch its sheets so the foreign sheet
    // shows selected. A foreign-base 403 surfaces as the gated state (not blank).
    if (property.foreignBaseId) {
      linkDraft.crossBase = true
      linkDraft.foreignBaseId = property.foreignBaseId
      void loadCrossBaseBases()
      void fetchCrossBaseSheets(property.foreignBaseId)
    }
  } else if (fieldType === 'person') {
    const property = resolveLinkFieldProperty(field.property)
    personDraft.limitSingleRecord = property.limitSingleRecord || property.limitSingleRecord !== false
  } else if (fieldType === 'lookup') {
    const property = resolveLookupFieldProperty(field.property)
    lookupDraft.linkFieldId = property.linkFieldId ?? ''
    lookupDraft.targetFieldId = property.targetFieldId ?? ''
    lookupDraft.foreignSheetId = property.foreignSheetId ?? ''
  } else if (fieldType === 'rollup') {
    const property = resolveRollupFieldProperty(field.property)
    rollupDraft.linkFieldId = property.linkFieldId ?? ''
    rollupDraft.targetFieldId = property.targetFieldId ?? ''
    rollupDraft.foreignSheetId = property.foreignSheetId ?? ''
    rollupDraft.aggregation = property.aggregation
    // Hydrate the builder from the (typed, normalized) stored filters; value → string for the inputs.
    rollupDraft.filters = (property.filters ?? []).map((c) => ({
      fieldId: c.fieldId,
      operator: c.operator,
      value: c.value === null || c.value === undefined ? '' : String(c.value),
    }))
    rollupDraft.filterConjunction = property.filterConjunction ?? 'and'
  } else if (fieldType === 'formula') {
    formulaDraft.expression = resolveFormulaFieldProperty(field.property).expression
  } else if (fieldType === 'attachment') {
    const property = resolveAttachmentFieldProperty(field.property)
    attachmentDraft.maxFiles = property.maxFiles ?? 1
    attachmentDraft.acceptedMimeTypesText = property.acceptedMimeTypes.join(',')
  } else if (fieldType === 'currency') {
    const property = resolveCurrencyFieldProperty(field.property)
    currencyDraft.code = property.code
    currencyDraft.decimals = property.decimals
  } else if (fieldType === 'number') {
    const property = resolveNumberFieldProperty(field.property)
    numberDraft.decimals = property.decimals
    numberDraft.thousands = property.thousands
    numberDraft.unit = property.unit
  } else if (fieldType === 'percent') {
    const property = resolvePercentFieldProperty(field.property)
    percentDraft.decimals = property.decimals
  } else if (fieldType === 'rating') {
    const property = resolveRatingFieldProperty(field.property)
    ratingDraft.max = property.max
  } else if (fieldType === 'duration') {
    durationDraft.durationFormat = resolveDurationFieldProperty(field.property).durationFormat
  } else if (fieldType === 'autoNumber') {
    const property = resolveAutoNumberFieldProperty(field.property)
    autoNumberDraft.prefix = property.prefix
    autoNumberDraft.digits = property.digits
    autoNumberDraft.start = property.start
  } else if (fieldType === 'button') {
    // B1-c CLOBBER GUARD (mirrors the A3 aiShortcut leg below): hydrate
    // actionConfig into the draft so EVERY save re-emits it — a label/variant
    // edit must not drop a server-authored actionConfig (update-field replaces
    // property wholesale; design-lock §3.4).
    const property = resolveButtonFieldProperty(field.property)
    buttonDraft.label = property.label
    buttonDraft.variant = property.variant
    buttonDraft.actionType = property.actionType
    buttonDraft.confirm = { enabled: property.confirm.enabled, message: property.confirm.message }
    buttonDraft.actionConfig = property.actionConfig
    // B1-S1 D0-A: hydrate the editable notify draft from the persisted actionConfig
    // so re-opening a send_notification button shows its message + recipients.
    const cfg = property.actionConfig ?? {}
    buttonNotifyDraft.message = typeof cfg.message === 'string' ? cfg.message : ''
    buttonNotifyDraft.userIds = Array.isArray(cfg.userIds)
      ? cfg.userIds.filter((id): id is string => typeof id === 'string').join(', ')
      : ''
  } else if (fieldType === 'string' || fieldType === 'longText') {
    // A3 CLOBBER GUARD leg 1 (LOCKED §2.1): hydrate the persisted aiShortcut
    // into the draft so EVERY subsequent save re-emits it (see
    // currentDraftProperty). Without this, any validation-only save would
    // silently delete the configured shortcut (property is replaced wholesale).
    hydrateAiShortcutDraft(field.property)
  }
  if (VALIDATION_PANEL_TYPES.has(fieldType)) {
    const loaded = rulesFromProperty(field.property ?? null)
    validationDraft.value = loaded
    validationDraftTouched.value = loaded.length > 0
  }
  fieldConfigBaseline.value = serializeFieldDraft(fieldType)
  fieldConfigOutdated.value = false
  fieldConfigSourceSignature.value = serializeFieldSourceSignature(field)
}

function closeConfig() {
  if (!configTarget.value) {
    newFieldConfigVisible.value = false
  }
  configTargetId.value = null
  configDraftType.value = null
  configTypeBaseline.value = null
  fieldConfigBaseline.value = ''
  fieldConfigOutdated.value = false
  fieldConfigLiveRefreshText.value = ''
  fieldConfigSourceSignature.value = ''
  resetDrafts()
}

function resetTransientState() {
  newFieldName.value = ''
  newFieldType.value = 'string'
  editingId.value = null
  dragFieldId.value = null
  dragOverFieldId.value = null
  editingName.value = ''
  deleteTargetId.value = null
  configTargetId.value = null
  configDraftType.value = null
  configTypeBaseline.value = null
  newFieldConfigVisible.value = false
  fieldConfigBaseline.value = ''
  fieldConfigOutdated.value = false
  fieldConfigLiveRefreshText.value = ''
  fieldConfigSourceSignature.value = ''
  resetDrafts()
  resetConfigPaneSessionState()
}

function requestClose() {
  if (conversion.value || !confirmDiscardFieldManagerChanges()) return
  resetTransientState()
  emit('close')
}

function openNewFieldConfigIfNeeded() {
  if (!requiresConfig(newFieldType.value)) {
    newFieldConfigVisible.value = false
    configTargetId.value = null
    configDraftType.value = null
    configTypeBaseline.value = null
    fieldConfigBaseline.value = ''
    fieldConfigOutdated.value = false
    fieldConfigLiveRefreshText.value = ''
    fieldConfigSourceSignature.value = ''
    return
  }
  resetDrafts()
  newFieldConfigVisible.value = true
  configTargetId.value = null
  configDraftType.value = newFieldType.value
  configTypeBaseline.value = null
  fieldConfigBaseline.value = serializeFieldDraft(newFieldType.value)
  fieldConfigOutdated.value = false
  fieldConfigLiveRefreshText.value = ''
  fieldConfigSourceSignature.value = ''
}

// --- A3: aiShortcut config section logic (string/longText targets) ---

const aiShortcutSectionVisible = computed(() =>
  configTargetType.value === 'string' || configTargetType.value === 'longText',
)

// A11 (customer feedback 2026-09-24 #7c): RENDER-ONLY availability gate — fail-closed (only an
// explicit `true` from the workbench counts). It decides what is OFFERED (config controls, preview,
// bulk fill, usage card, formula AI-suggest); it never touches the draft, the dirty leg or the save
// payload, so `aiShortcutSectionVisible` above keeps its three jobs unchanged.
const aiSurfacesAvailable = computed(() => props.aiAvailable === true)
// A11: the collapsed section's 了解更多 expander (session-local, closed by default).
const aiHelpOpen = ref(false)

// Constraint mirror (A2): existing, non-computed, not the target field itself.
const aiSourceFieldCandidates = computed(() =>
  props.fields.filter((field) =>
    field.id !== configTarget.value?.id && !AI_SHORTCUT_COMPUTED_SOURCE_TYPES.has(field.type),
  ),
)

function hydrateAiShortcutDraft(property: Record<string, unknown> | null | undefined) {
  const raw = property?.aiShortcut
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    aiDraft.enabled = false
    return
  }
  const obj = raw as Record<string, unknown>
  const params = obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params)
    ? (obj.params as Record<string, unknown>)
    : {}
  aiDraft.enabled = true
  aiDraft.kind = (AI_SHORTCUT_KINDS as readonly string[]).includes(String(obj.kind))
    ? (obj.kind as AiShortcutKind)
    : 'summarize'
  aiDraft.sourceFieldIds = Array.isArray(obj.sourceFieldIds)
    ? obj.sourceFieldIds.filter((entry): entry is string => typeof entry === 'string')
    : []
  aiDraft.options = Array.isArray(params.options)
    ? params.options.filter((entry): entry is string => typeof entry === 'string')
    : []
  aiDraft.targetLang = typeof params.targetLang === 'string' ? params.targetLang : ''
  aiDraft.instruction = typeof params.instruction === 'string' ? params.instruction : ''
}

function toggleAiSourceField(fieldId: string, event: Event) {
  const checked = (event.target as HTMLInputElement).checked
  if (checked) {
    if (aiDraft.sourceFieldIds.includes(fieldId)) return
    aiDraft.sourceFieldIds = [...aiDraft.sourceFieldIds, fieldId]
  } else {
    aiDraft.sourceFieldIds = aiDraft.sourceFieldIds.filter((id) => id !== fieldId)
  }
}

function addAiOption() {
  if (aiDraft.options.length >= AI_SHORTCUT_MAX_OPTIONS) return
  aiDraft.options = [...aiDraft.options, '']
}

function removeAiOption(index: number) {
  aiDraft.options = aiDraft.options.filter((_, i) => i !== index)
}

function onAiOptionInput(index: number, event: Event) {
  const next = [...aiDraft.options]
  next[index] = (event.target as HTMLInputElement).value
  aiDraft.options = next
}

/**
 * Resolve the draft into the canonical wire config, mirroring the A2 caps
 * client-side. ok:false → fieldConfigError is already set. ok:true with no
 * config = the toggle is off (removal-by-key-omission, §2.1 LOCK — never
 * `aiShortcut: null`, which the backend 400s).
 *
 * r2 item 5 — INTENTIONAL DRAFT CANONICALIZATION (review F1). Because the
 * §2.1 clobber guard re-emits this resolved config on EVERY save of a
 * string/longText field (even a validation-only edit), the returned config is a
 * canonical form of the persisted aiShortcut, not a verbatim copy. The
 * transforms applied here, all of them deliberate:
 *   - self-heal deleted sources: `sourceFieldIds` is filtered to ids that still
 *     exist as candidates, so a since-deleted source field is dropped rather
 *     than re-persisted as a dangling reference (see item 6 for the all-deleted
 *     case, which BLOCKS instead of silently emptying);
 *   - drop inert non-classify options: `params.options` is emitted only when
 *     `kind === 'classify'` (options on summarize/translate/custom are inert,
 *     so they are not round-tripped);
 *   - drop inert non-translate targetLang likewise (emitted only for
 *     `kind === 'translate'`);
 *   - trim + drop empties: options are trimmed and blank ones removed;
 *     `targetLang` and `instruction` are trimmed (an empty instruction is
 *     omitted entirely).
 * Net effect: a validation-only save may rewrite the stored aiShortcut into this
 * canonical shape. That is acceptable and by design (it cannot enable/disable the
 * shortcut or change its kind/instruction intent) — flagged here so the rewrite
 * is not mistaken for an accidental clobber.
 */
function resolveAiShortcutDraft(): { ok: boolean; config?: AiShortcutConfigInput } {
  aiSourceAllDeletedBlocked.value = false
  if (!aiDraft.enabled) return { ok: true }
  const candidateIds = new Set(aiSourceFieldCandidates.value.map((field) => field.id))
  const sourceFieldIds = aiDraft.sourceFieldIds.filter((id) => candidateIds.has(id))
  if (sourceFieldIds.length === 0) {
    // r2 item 6: separate "every configured source was DELETED" (the draft had source ids, but none
    // survive as candidates) from "none picked yet". The former gets an actionable, AI-section-specific
    // message + a distinct warning state; we still BLOCK (no silent auto-disable of the shortcut).
    if (aiDraft.sourceFieldIds.length > 0) {
      aiSourceAllDeletedBlocked.value = true
      fieldConfigError.value = ml('field.error.aiSourceAllDeleted')
      return { ok: false }
    }
    fieldConfigError.value = ml('field.error.aiSourceRequired')
    return { ok: false }
  }
  if (sourceFieldIds.length > AI_SHORTCUT_MAX_SOURCE_FIELDS) {
    fieldConfigError.value = ml('field.error.aiSourceTooMany')
    return { ok: false }
  }
  const options = aiDraft.options.map((option) => option.trim()).filter((option) => option.length > 0)
  if (options.length > AI_SHORTCUT_MAX_OPTIONS) {
    fieldConfigError.value = ml('field.error.aiOptionsTooMany')
    return { ok: false }
  }
  if (options.some((option) => option.length > AI_SHORTCUT_MAX_OPTION_LENGTH)) {
    fieldConfigError.value = ml('field.error.aiOptionTooLong')
    return { ok: false }
  }
  const targetLang = aiDraft.targetLang.trim()
  if (targetLang.length > AI_SHORTCUT_MAX_TARGET_LANG_LENGTH) {
    fieldConfigError.value = ml('field.error.aiTargetLangTooLong')
    return { ok: false }
  }
  const instruction = aiDraft.instruction.trim()
  if (instruction.length > AI_SHORTCUT_MAX_INSTRUCTION_LENGTH) {
    fieldConfigError.value = ml('field.error.aiInstructionTooLong')
    return { ok: false }
  }
  const params: AiShortcutConfigInput['params'] = {
    ...(aiDraft.kind === 'classify' && options.length > 0 ? { options } : {}),
    ...(aiDraft.kind === 'translate' && targetLang ? { targetLang } : {}),
    ...(instruction ? { instruction } : {}),
  }
  return {
    ok: true,
    config: {
      kind: aiDraft.kind,
      sourceFieldIds,
      ...(Object.keys(params).length > 0 ? { params } : {}),
    },
  }
}

// dirty leg for the save no-op skip (mirrors fieldConfigDirty's serialization).
const aiShortcutDirty = computed(() => {
  if (!configTarget.value) return false
  if (!aiShortcutSectionVisible.value) return false
  const baseline = safeParseBaseline(fieldConfigBaseline.value)
  return JSON.stringify(baseline?.aiShortcut ?? null) !== JSON.stringify(serializeAiDraft())
})

function safeParseBaseline(raw: string): { aiShortcut?: unknown } | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as { aiShortcut?: unknown }
  } catch {
    return null
  }
}

// --- B-3: AI bulk-fill (whole-column) trigger gating ---
// The bulk run executes ONLY the PERSISTED aiShortcut (the backend 400s inline
// config), so the trigger reflects what is SAVED, not the draft:
//  - a persisted aiShortcut must exist on the field being edited, AND
//  - there must be no unsaved aiShortcut edits (otherwise the user would
//    preview a different config than what runs).
const aiBulkPersistedConfig = computed(() => {
  const baseline = safeParseBaseline(fieldConfigBaseline.value)
  const cfg = baseline?.aiShortcut
  return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : null
})
// A11: the field being edited carries a SAVED aiShortcut (read from the baseline, so it stays true
// while the user unticks the toggle and only changes after a save). While AI is unavailable this keeps
// the enable toggle — and the all-sources-deleted warning — reachable in the collapsed section.
const aiSavedConfigPresent = computed(() => aiBulkPersistedConfig.value !== null)
const aiBulkFillVisible = computed(
  () => Boolean(configTarget.value) && aiShortcutSectionVisible.value && aiBulkPersistedConfig.value !== null,
)
const aiBulkFillEnabled = computed(() => aiBulkFillVisible.value && !aiShortcutDirty.value)
const aiBulkFillTriggerLabel = computed(() => aiBulkLabel('aibulk.trigger', isZh.value))
const aiBulkFillTriggerTitle = computed(() => aiBulkLabel('aibulk.triggerAria', isZh.value))
const aiBulkFillDisabledHint = computed(() => {
  if (!aiBulkFillVisible.value) return aiBulkLabel('aibulk.triggerNeedsConfig', isZh.value)
  if (aiShortcutDirty.value) return aiBulkLabel('aibulk.triggerDirtyConfig', isZh.value)
  return ''
})
function onBulkFill(): void {
  if (!aiBulkFillEnabled.value || !configTarget.value) return
  emit('bulk-fill', { fieldId: configTarget.value.id })
}

// --- A3 §2.1: config-time preview ("用当前记录预览", inline DRAFT config) ---
const aiPreviewRunning = ref(false)
const aiPreviewData = ref<AiShortcutPreviewData | null>(null)
const aiPreviewError = ref('')
let aiPreviewSeq = 0

const aiPreviewCanRun = computed(() =>
  Boolean(props.aiPreviewFn) &&
  Boolean(props.currentRecordId) &&
  aiDraft.enabled &&
  !aiPreviewRunning.value &&
  // Review F3: countdown / cross-surface in-flight → disable, like the drawer.
  !props.aiPreviewBusy,
)

async function runAiPreview() {
  if (!props.aiPreviewFn || !props.currentRecordId || !aiPreviewCanRun.value) return
  fieldConfigError.value = ''
  const resolved = resolveAiShortcutDraft()
  if (!resolved.ok || !resolved.config) return // constraint mirror already set fieldConfigError
  const seq = ++aiPreviewSeq
  aiPreviewRunning.value = true
  aiPreviewError.value = ''
  aiPreviewData.value = null
  try {
    const outcome = await props.aiPreviewFn({ recordId: props.currentRecordId, config: resolved.config })
    if (seq !== aiPreviewSeq) return
    if (!outcome) return // unified in-flight guard refused (another AI request active)
    if ('error' in outcome) {
      if (outcome.error.code === 'VALIDATION_ERROR') {
        // A2 server-side config rejection → the EXISTING fieldConfigError inline (§2.1).
        fieldConfigError.value = outcome.error.message || ml('field.error.aiSourceRequired')
      } else {
        // AI-state errors use the §2.3 copy (fall back to the raw message for unknown codes).
        aiPreviewError.value = aiShortcutErrorMessage(outcome.error.code, isZh.value) ?? outcome.error.message
      }
      return
    }
    aiPreviewData.value = outcome.data
  } finally {
    if (seq === aiPreviewSeq) aiPreviewRunning.value = false
  }
}

const aiPreviewTokensText = computed(() => {
  const usage = aiPreviewData.value?.usage
  if (!usage) return ''
  return aiTokensConsumed(usage.promptTokens + usage.completionTokens, isZh.value)
})

// --- A3 §2.4: admin usage card (403 probe session-cached in useAiShortcut) ---
const aiUsageSummary = ref<AiUsageSummary | null>(null)
let aiUsageSeq = 0

async function loadAiUsageSummary() {
  const fn = props.aiUsageSummaryFn
  if (!fn) return
  const seq = ++aiUsageSeq
  try {
    const summary = await fetchAiUsageSummaryWithProbeCache(fn)
    if (seq === aiUsageSeq) aiUsageSummary.value = summary
  } catch {
    // Non-403 read failure: hide the card quietly — it is admin telemetry,
    // never a blocker for field configuration.
    if (seq === aiUsageSeq) aiUsageSummary.value = null
  }
}

// A11: no admin usage probe (and no card) while AI is unavailable — the watch source includes the
// availability gate, so the card also loads if availability resolves after the section opened.
watch(() => aiShortcutSectionVisible.value && aiSurfacesAvailable.value, (visible) => {
  if (visible) void loadAiUsageSummary()
  else aiUsageSummary.value = null
})

function currentDraftProperty(type: MetaFieldCreateType | string): Record<string, unknown> | undefined {
  const normalizedType = type === 'link' || type === 'select' || type === 'multiSelect' || type === 'lookup' || type === 'rollup' || type === 'formula' || type === 'attachment' || type === 'person' || type === 'number' || type === 'currency' || type === 'percent' || type === 'rating' || type === 'duration' || type === 'autoNumber' || type === 'button'
    ? type
    : null
  fieldConfigError.value = ''

  const validationProperty = VALIDATION_PANEL_TYPES.has(type) && validationDraftTouched.value
    ? { validation: rulesToProperty(validationDraft.value) }
    : {}

  if (normalizedType === 'select' || normalizedType === 'multiSelect') {
    const options = selectDraft.options
      .map((option) => ({ value: option.value.trim(), color: option.color.trim() }))
      .filter((option) => option.value.length > 0)
    if (!options.length) {
      fieldConfigError.value = fieldOptionRequired(normalizedType, isZh.value)
      return undefined
    }
    return { options, ...validationProperty }
  }
  if (normalizedType === 'link') {
    // Defense-in-depth (mirrors the hierarchy single-record lock): cross-base-ness
    // is immutable after create. When editing a field whose STORED foreignBaseId
    // was null, never emit a cross-base property even if the toggle was somehow
    // flipped — same-base↔cross-base re-targeting is deferred + unsafe (existing
    // values are IDs in the current base). The toggle :disabled + handler guard
    // already prevent this in the UI; this guarantees the emit too.
    const editingSameBaseLink = Boolean(configTarget.value)
      && resolveLinkFieldProperty(configTarget.value?.property).foreignBaseId === null
    if (linkDraft.crossBase && !editingSameBaseLink) {
      // Cross-base: validate the foreign sheet against the FETCHED foreign-base
      // list (not same-base targetSheets), and require a foreignBaseId. A 403 /
      // transport error on the foreign base blocks the save (fail-closed) — it
      // must NEVER fall through to a same-base property.
      if (
        crossBaseSheetsError.value
        || !linkDraft.foreignBaseId
        || !linkDraft.foreignSheetId
        || !crossBaseSheetOptions.value.some((sheet) => sheet.id === linkDraft.foreignSheetId)
      ) {
        fieldConfigError.value = ml('field.error.linkNeedsCrossBaseTarget')
        return undefined
      }
      // foreignBaseId emitted ONLY when cross-base AND both ids present —
      // mirrors the codec's both-present rule (field-codecs.ts:235).
      return {
        foreignSheetId: linkDraft.foreignSheetId,
        foreignDatasheetId: linkDraft.foreignSheetId,
        foreignBaseId: linkDraft.foreignBaseId,
        limitSingleRecord: linkSingleRecordLockedByHierarchy.value || linkDraft.limitSingleRecord,
      }
    }
    if (!linkDraft.foreignSheetId || !targetSheets.value.some((sheet) => sheet.id === linkDraft.foreignSheetId)) {
      fieldConfigError.value = ml('field.error.linkNeedsTargetSheet')
      return undefined
    }
    // Same-base: unchanged, no foreignBaseId key (backward compatible).
    return {
      foreignSheetId: linkDraft.foreignSheetId,
      foreignDatasheetId: linkDraft.foreignSheetId,
      limitSingleRecord: linkSingleRecordLockedByHierarchy.value || linkDraft.limitSingleRecord,
    }
  }
  if (normalizedType === 'person') {
    // 历史“link 背书的人员字段”（stored type='link' + refKind:'user'，displayFieldType 把它显示成
    // person）：`update-field` 是整体替换 property，而这个分支过去只发 `limitSingleRecord` ——
    // 于是一次“改单选/多选”就把 refKind 和 foreignSheetId 一起抹掉，字段当场退化成“link 但没有目标表”，
    // 正是用户报告里那种点「选择关联记录」必 400 的坏字段。这里把这两个结构键按存量原样带回（和本文件
    // 既有的 actionConfig / hidden / visible 不透明携带同一套做法），既堵住这条产坏字段的路，也让后端
    // 新加的 fail-closed 门不会把这条合法编辑挡在外面。新建 person 字段没有 configTarget，落的是原生
    // `person` 类型，不受影响。
    const storedPersonProperty = (configTarget.value?.property ?? {}) as Record<string, unknown>
    const storedRefKind = typeof storedPersonProperty.refKind === 'string' ? storedPersonProperty.refKind.trim() : ''
    const storedForeign = resolveLinkFieldProperty(storedPersonProperty).foreignSheetId
    // 只在存量确实有目标表时才携带（后端唯一的 refKind:'user' 生产者 `ensurePeopleSheetPreset`
    // 总是同时写 foreignSheetId，univer-meta.ts:5595）。存量本来就没有目标表的话，这里凭空补 refKind
    // 也救不了它 —— 那种字段得当成 link 去「管理字段」里选目标表，不在这条携带的职责范围内。
    const isLegacyLinkBackedPerson = configTarget.value?.type === 'link'
      && storedRefKind.length > 0
      && Boolean(storedForeign)
    return {
      ...(isLegacyLinkBackedPerson
        ? { refKind: storedRefKind, foreignSheetId: storedForeign as string, foreignDatasheetId: storedForeign as string }
        : {}),
      limitSingleRecord: linkSingleRecordLockedByHierarchy.value || personDraft.limitSingleRecord,
    }
  }
  if (normalizedType === 'lookup') {
    if (!lookupDraft.linkFieldId || !linkSourceFields.value.some((field) => field.id === lookupDraft.linkFieldId) || !lookupDraft.targetFieldId) {
      fieldConfigError.value = ml('field.error.lookupNeedsLinkAndTarget')
      return undefined
    }
    if (lookupDraft.foreignSheetId && !targetSheets.value.some((sheet) => sheet.id === lookupDraft.foreignSheetId)) {
      fieldConfigError.value = ml('field.error.lookupNeedsValidTargetSheet')
      return undefined
    }
    return {
      relatedLinkFieldId: lookupDraft.linkFieldId,
      lookUpTargetFieldId: lookupDraft.targetFieldId,
      ...(lookupDraft.foreignSheetId ? { foreignSheetId: lookupDraft.foreignSheetId } : {}),
    }
  }
  if (normalizedType === 'rollup') {
    if (!rollupDraft.linkFieldId || !linkSourceFields.value.some((field) => field.id === rollupDraft.linkFieldId) || !rollupDraft.targetFieldId) {
      fieldConfigError.value = ml('field.error.rollupNeedsLinkAndTarget')
      return undefined
    }
    if (rollupDraft.foreignSheetId && !targetSheets.value.some((sheet) => sheet.id === rollupDraft.foreignSheetId)) {
      fieldConfigError.value = ml('field.error.rollupNeedsValidTargetSheet')
      return undefined
    }
    const rollupFilters = rollupFilterPayload()
    return {
      linkedFieldId: rollupDraft.linkFieldId,
      targetFieldId: rollupDraft.targetFieldId,
      aggregation: rollupDraft.aggregation,
      ...(rollupDraft.foreignSheetId ? { foreignSheetId: rollupDraft.foreignSheetId } : {}),
      // Slice 3b — emit the authored filter conditions (omit entirely when none, so an unfiltered rollup's
      // property is byte-identical to before this feature). Backend validates operators per resolved type.
      ...(rollupFilters.length > 0 ? { filters: rollupFilters, filterConjunction: rollupDraft.filterConjunction } : {}),
    }
  }
  if (normalizedType === 'formula') {
    const blockingDiagnostic = formulaDiagnostics.value.find((diagnostic) => diagnostic.severity === 'error')
    if (blockingDiagnostic) {
      fieldConfigError.value = blockingDiagnostic.message
      return undefined
    }
    return { expression: formulaDraft.expression.trim() }
  }
  if (normalizedType === 'attachment') {
    return {
      maxFiles: attachmentDraft.maxFiles,
      acceptedMimeTypes: normalizeStringArray(attachmentDraft.acceptedMimeTypesText.split(',')),
    }
  }
  if (normalizedType === 'currency') {
    const code = currencyDraft.code.trim().toUpperCase()
    if (!/^[A-Z]{3}$/.test(code)) {
      fieldConfigError.value = ml('field.error.currencyCode')
      return undefined
    }
    const decimals = Number(currencyDraft.decimals)
    if (!Number.isFinite(decimals) || decimals < 0 || decimals > 6) {
      fieldConfigError.value = ml('field.error.currencyDecimals')
      return undefined
    }
    return { code, decimals: Math.round(decimals) }
  }
  if (normalizedType === 'number') {
    const property: Record<string, unknown> = { ...validationProperty }
    if (numberDraft.decimals !== null) {
      const decimals = Number(numberDraft.decimals)
      if (!Number.isFinite(decimals) || decimals < 0 || decimals > 6) {
        fieldConfigError.value = ml('field.error.numberDecimals')
        return undefined
      }
      property.decimals = Math.round(decimals)
    }
    property.thousands = numberDraft.thousands
    const unit = numberDraft.unit.trim()
    if (unit.length > 24) {
      fieldConfigError.value = ml('field.error.numberUnit')
      return undefined
    }
    if (unit) property.unit = unit
    return property
  }
  if (normalizedType === 'percent') {
    const decimals = Number(percentDraft.decimals)
    if (!Number.isFinite(decimals) || decimals < 0 || decimals > 6) {
      fieldConfigError.value = ml('field.error.percentDecimals')
      return undefined
    }
    return { decimals: Math.round(decimals) }
  }
  if (normalizedType === 'rating') {
    const max = Number(ratingDraft.max)
    if (!Number.isFinite(max) || max < 1 || max > 10) {
      fieldConfigError.value = ml('field.error.ratingMax')
      return undefined
    }
    return { max: Math.round(max) }
  }
  if (normalizedType === 'duration') {
    // durationFormat is a constrained <select> (h:mm | mm:ss); no error path needed.
    return { durationFormat: durationDraft.durationFormat }
  }
  if (normalizedType === 'button') {
    const actionType = buttonDraft.actionType.trim()
    if (!actionType) {
      fieldConfigError.value = ml('field.error.buttonActionType')
      return undefined
    }
    // B1-S1 D0-A: send_notification authors an EDITABLE actionConfig (message +
    // recipient user ids). Require both; recipients are FILTERED to members
    // server-side at run, but config-time must be non-empty.
    if (actionType === 'send_notification') {
      const message = buttonNotifyDraft.message.trim()
      const userIds = parseRecipientUserIds(buttonNotifyDraft.userIds)
      if (!message || userIds.length === 0) {
        fieldConfigError.value = ml('field.error.buttonNotifyConfig')
        return undefined
      }
      return {
        label: buttonDraft.label.trim(),
        variant: buttonDraft.variant,
        actionType,
        confirm: { enabled: buttonDraft.confirm.enabled, message: buttonDraft.confirm.message.trim() },
        actionConfig: { message, userIds },
      }
    }
    // KEYSTONE: re-emit actionConfig from the draft (hydrated on edit) so a
    // label/variant change never drops a server-authored config — update-field
    // replaces property wholesale (design-lock §3.4). actionConfig stays opaque.
    return {
      label: buttonDraft.label.trim(),
      variant: buttonDraft.variant,
      actionType,
      confirm: { enabled: buttonDraft.confirm.enabled, message: buttonDraft.confirm.message.trim() },
      ...(buttonDraft.actionConfig ? { actionConfig: buttonDraft.actionConfig } : {}),
    }
  }
  if (normalizedType === 'autoNumber') {
    const prefix = autoNumberDraft.prefix.trim()
    if (prefix.length > 32) {
      fieldConfigError.value = ml('field.error.autoNumberPrefix')
      return undefined
    }
    const digits = Number(autoNumberDraft.digits)
    if (!Number.isFinite(digits) || digits < 0 || digits > 12) {
      fieldConfigError.value = ml('field.error.autoNumberDigits')
      return undefined
    }
    const start = Number(autoNumberDraft.start)
    if (!Number.isFinite(start) || start < 1) {
      fieldConfigError.value = ml('field.error.autoNumberStart')
      return undefined
    }
    const normalizedStart = Math.floor(start)
    return {
      prefix,
      digits: Math.floor(digits),
      start: normalizedStart,
      startAt: normalizedStart,
    }
  }
  if (type === 'string' || type === 'longText') {
    // A3 CLOBBER GUARD leg 2 (LOCKED §2.1, regression-tested A3-T1b): EVERY
    // string/longText save re-emits the aiShortcut carried by the draft
    // (hydrated from the persisted field), because update-field replaces the
    // property wholesale. Removal = key omission via the enable toggle
    // (A3-T1c) — never `aiShortcut: null` (the backend 400s null).
    const ai = resolveAiShortcutDraft()
    if (!ai.ok) return undefined
    return { ...validationProperty, ...(ai.config ? { aiShortcut: ai.config } : {}) }
  }
  return undefined
}

function insertFormulaField(fieldId: string) {
  formulaDraft.expression = buildFormulaFieldTokenInsertion(formulaDraft.expression, fieldId)
}

function insertFormulaFunction(doc: FormulaFunctionDoc) {
  formulaDraft.expression = buildFormulaFunctionInsertion(formulaDraft.expression, doc)
}

function onAddField() {
  const name = newFieldName.value.trim()
  if (!name) return
  if (addNameConflict.value) return
  if (requiresConfig(newFieldType.value) && !newFieldConfigVisible.value) {
    openNewFieldConfigIfNeeded()
    return
  }
  const property = requiresConfig(newFieldType.value) ? currentDraftProperty(newFieldType.value) : undefined
  if (requiresConfig(newFieldType.value) && !property && fieldConfigError.value) return
  emit('create-field', {
    sheetId: props.sheetId,
    name,
    type: newFieldType.value,
    ...(property ? { property } : {}),
  })
  resetTransientState()
}

function saveConfig() {
  if (!configTarget.value) {
    if (requiresConfig(newFieldType.value)) currentDraftProperty(newFieldType.value)
    return
  }
  if (fieldConfigBlockingReason.value) return
  const fieldType = configDraftType.value ?? displayFieldType(configTarget.value)
  // #9 retype: one explicit confirm carrying the exact consequence (the server
  // re-sanitizes `property` under the NEW type, and no cell value is converted).
  // Same window.confirm affordance as confirmDiscardFieldManagerChanges.
  const retyping = userRetypeRequested.value
  if (retyping && !window.confirm(retypeNoticeText.value)) return
  const property = currentDraftProperty(fieldType)
  if (!property && fieldConfigError.value) return
  if (!property) return
  // Layer-2 visibility keys (`hidden` / `visible`) are CARRIED OPAQUELY — exactly like `actionConfig`
  // above, and for exactly the same reason: this form does not edit them, but `update-field` REPLACES
  // `property` wholesale, and several `currentDraftProperty` branches (person, button, …) rebuild it as a
  // closed literal. Without this, an unrelated Save (rename a button, flip person single/multi, edit a
  // validation rule) would silently drop a stored `hidden: true` and UN-HIDE the field for everyone.
  //
  // Safe by construction: the FE has no writer of these keys anywhere (grep — the only FE reference is the
  // reader in utils/field-permissions.ts), so re-emitting them can never block an un-hide; whatever
  // authored the hide is also what clears it. Mirrors the server-side cross-cutting carrier.
  const carried = { ...property }
  const storedProperty = (configTarget.value.property ?? {}) as Record<string, unknown>
  if (storedProperty.hidden === true) carried.hidden = true
  if (storedProperty.visible === false) carried.visible = false
  // #9 retype, part 2: `currentDraftProperty` was just called with the NEW type, but the
  // validation draft it serialises was authored under the OLD one — and both number and
  // string/longText/select sit in VALIDATION_PANEL_TYPES, so a number field's `min`/`max`
  // (or a select's `enum`) would ride along into a text column. That is not lossless: the
  // engine coerces before comparing (field-validation-engine.ts:76-80 `toNumber` → null →
  // false) and record-service.ts:725-731 turns every subsequent write into
  // RecordValidationFailedError — a text column no non-numeric value can ever enter again.
  // The server keeps whatever we send (field-codecs.ts:552 default branch returns the
  // object as-is), so the filter has to happen HERE. Keep only what the target type's own
  // validation panel could have authored; drop the key entirely when nothing survives.
  if (retyping) {
    const keptRules = retainedRetypeValidationRules(carried.validation, fieldType)
    if (keptRules.length) carried.validation = keptRules
    else delete carried.validation
  }
  // Skip no-op saves for types that only expose validation + aiShortcut: if
  // the user touched neither surface there is nothing to persist, and
  // emitting an empty `property: {}` would otherwise clobber existing values
  // on the server. Types with mandatory structural config (select/link/
  // lookup/rollup/formula/attachment) always have keys to persist.
  // A retype is ALWAYS a real change, so it must never take the no-op skip below
  // (number -> string with untouched validation would otherwise close silently and
  // drop the retype on the floor).
  const onlyValidationSurface = (fieldType === 'string' || fieldType === 'longText')
  if (!retyping && onlyValidationSurface && !validationDraftTouched.value && !aiShortcutDirty.value) {
    closeConfig()
    return
  }
  // `type` only when the user asked for it — a plain settings save keeps the exact
  // pre-existing payload shape. `property: carried` (not a bare `{ type }`) is what
  // preserves the hidden/visible carry above.
  emit('update-field', configTarget.value.id, { ...(retyping ? { type: fieldType } : {}), property: carried })
  closeConfig()
}

function startRename(field: MetaField) {
  if (editingId.value !== field.id && !confirmDiscardFieldManagerChanges()) return
  editingId.value = field.id
  editingName.value = field.name
}

function confirmRename(fieldId: string) {
  if (renameNameConflict.value) return
  const name = editingName.value.trim()
  if (name && name !== props.fields.find((field) => field.id === fieldId)?.name) {
    emit('update-field', fieldId, { name })
  }
  cancelRename()
}

function cancelRename() {
  editingId.value = null
  editingName.value = ''
}

function moveField(fieldId: string, newIdx: number) {
  emit('update-field', fieldId, { takePlaceOf: props.fields[newIdx].id })
}

/** Which edge of `fieldId`'s row the dragged field would land on -- the drop placeholder. Dragging
 *  DOWN (fromIdx < toIdx) lands the field after the hovered row, dragging UP lands it before, which
 *  is exactly where the splice in `moveField`'s destination-index semantics puts it. */
function dropIndicatorFor(fieldId: string): 'before' | 'after' | null {
  if (!dragFieldId.value || dragOverFieldId.value !== fieldId || dragFieldId.value === fieldId) return null
  const fromIdx = props.fields.findIndex((field) => field.id === dragFieldId.value)
  const toIdx = props.fields.findIndex((field) => field.id === fieldId)
  if (fromIdx < 0 || toIdx < 0) return null
  return fromIdx < toIdx ? 'after' : 'before'
}

function onRowDragStart(event: DragEvent, fieldId: string) {
  // A row being renamed is not draggable (`:draggable` is false there) so its <input> keeps native
  // caret dragging; this guard is the belt to that suspenders.
  if (editingId.value === fieldId) return
  dragFieldId.value = fieldId
  dragOverFieldId.value = null
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', fieldId)
  }
}

function onRowDragOver(fieldId: string) {
  // `@dragover.prevent` in the template is what makes the row a valid drop target at all -- without
  // the preventDefault the browser never fires `drop`.
  if (!dragFieldId.value) return
  dragOverFieldId.value = fieldId
}

function onRowDragLeave(event: DragEvent, fieldId: string) {
  // dragleave bubbles up from the row's OWN children (the action buttons), so an unguarded handler
  // flickers the placeholder off every time the pointer crosses one.
  const row = event.currentTarget as HTMLElement | null
  const related = event.relatedTarget as Node | null
  if (related && row?.contains(related)) return
  if (dragOverFieldId.value === fieldId) dragOverFieldId.value = null
}

/** LOAD-BEARING: the drop persists through `moveField` -- the very function the ▲▼ buttons call --
 *  so drag and the arrows are ONE code path, ONE `update-field` emit, and ONE ordering semantics
 *  (take the place of the field at the destination index). Nothing is written on dragstart/dragover/dragend, so a cancelled
 *  drag (Escape, or a drop outside the list) persists nothing at all. */
function onRowDrop(targetIdx: number) {
  const fromId = dragFieldId.value
  dragFieldId.value = null
  dragOverFieldId.value = null
  if (!fromId) return
  const fromIdx = props.fields.findIndex((field) => field.id === fromId)
  // Dropping a row on itself (or on nothing we can locate) is not a move: no emit, no PATCH.
  if (fromIdx < 0 || fromIdx === targetIdx) return
  moveField(fromId, targetIdx)
}

function onRowDragEnd() {
  dragFieldId.value = null
  dragOverFieldId.value = null
}

function onDeleteField(field: MetaField) {
  deleteTargetId.value = field.id
}

function confirmDelete() {
  if (deleteTarget.value) {
    emit('delete-field', deleteTarget.value.id)
    deleteTargetId.value = null
  }
}

const fieldConfigDirty = computed(() => {
  if (!configTarget.value) return false
  // A user retype is a pending draft in its own right. serializeFieldDraft is keyed by
  // type and string/longText serialize IDENTICALLY (:1924 both return
  // {validation, aiShortcut}, and both are in VALIDATION_PANEL_TYPES), so string ->
  // longText would otherwise read as NOT dirty — and the manager-dialog metadata keep-alive
  // in MultitableWorkbench (DIALOG_META_REFRESH_INTERVAL_MS; #5743 changed its cadence from
  // 1.2s, not the re-hydrate -> any upstream rename changes the source signature) would take
  // the `else` branch below at :2834 and re-hydrate, silently resetting configDraftType back
  // to the stored type under the user's cursor.
  // It also keeps hasPendingDrafts/update:dirty honest, so closing the dialog or
  // switching fields asks before dropping the pick.
  if (userRetypeRequested.value) return true
  return serializeFieldDraft(configDraftType.value) !== fieldConfigBaseline.value
})

const newFieldDraftDirty = computed(() => {
  if (!requiresConfig(newFieldType.value) || !newFieldConfigVisible.value) return false
  return serializeFieldDraft(newFieldType.value) !== fieldConfigBaseline.value
})

const renameDirty = computed(() => {
  if (!editingId.value) return false
  return editingName.value.trim() !== (props.fields.find((field) => field.id === editingId.value)?.name ?? '')
})

const hasPendingDrafts = computed(() => fieldConfigDirty.value ||
  renameDirty.value ||
  newFieldName.value.trim().length > 0 ||
  newFieldType.value !== 'string' ||
  newFieldDraftDirty.value)

const managerDirty = computed(() => props.visible && hasPendingDrafts.value)

function confirmDiscardFieldManagerChanges() {
  if (!hasPendingDrafts.value) return true
  return window.confirm(ml('field.discardManagerConfirm'))
}

function reloadLatestConfig() {
  if (!configTarget.value) return
  hydrateExistingFieldConfig(configTarget.value)
}

function dismissLiveRefreshNotice() {
  fieldConfigLiveRefreshText.value = ''
}

function addSelectOption() {
  // #6: auto-assign the next palette colour so a fresh option is never "unset"
  // (which renders as an uncoloured chip). EXISTING options are never rewritten —
  // resetDrafts/hydrate still seed `color: ''` so a stored blank stays blank.
  selectDraft.options.push({ value: '', color: nextPaletteColor(selectDraft.options.length) })
}

function removeSelectOption(index: number) {
  if (selectDraft.options.length === 1) {
    selectDraft.options.splice(0, 1, { value: '', color: '' })
    return
  }
  selectDraft.options.splice(index, 1)
}

function openConfig(field: MetaField) {
  if (configTargetId.value && configTargetId.value !== field.id && !confirmDiscardFieldManagerChanges()) return
  hydrateExistingFieldConfig(field)
}

watch(
  () => props.visible,
  (visible) => {
    if (!visible) resetTransientState()
  },
)

watch(
  [() => props.fields, () => props.sheets, () => props.sheetId, () => configTargetId.value, () => deleteTargetId.value, () => editingId.value],
  () => {
    if (configTargetId.value && !configTarget.value) closeConfig()
    else if (configTarget.value) {
      const latestSignature = serializeFieldSourceSignature(configTarget.value)
      if (latestSignature !== fieldConfigSourceSignature.value) {
        if (fieldConfigDirty.value) {
          fieldConfigOutdated.value = true
          fieldConfigLiveRefreshText.value = ''
        } else {
          hydrateExistingFieldConfig(configTarget.value, {
            liveRefreshText: ml('field.latestMetadataLoaded'),
          })
        }
      }
    }
    if (deleteTargetId.value && !deleteTarget.value) deleteTargetId.value = null
    if (editingId.value && !props.fields.some((field) => field.id === editingId.value)) cancelRename()
  },
)

watch(
  fieldConfigDirty,
  (dirty) => {
    if (dirty) fieldConfigLiveRefreshText.value = ''
  },
)

watch(
  managerDirty,
  (dirty) => {
    emit('update:dirty', dirty)
  },
  { immediate: true },
)

// ---------------------------------------------------------------------------
// r8-B (2026-09-11, feedback item 8 "管理字段弹窗上下两半都看不全，要能放大缩小"):
// a horizontal splitter between the field LIST (`__body`) and the field CONFIG pane.
//
// Why it moves a CEILING and not a fixed height: `.meta-field-mgr__config--scrollable` bounds the
// config pane with `max-height` (r4 item 5) so a SHORT panel still hugs its content instead of
// leaving a tall empty box. The splitter therefore moves that ceiling, and `__body`'s own
// `min-height: 96px` (added alongside, see the <style> block) is what keeps the list from being
// squeezed to zero -- `overflow-y: auto` there resolves `min-height: auto` to 0, which is the
// actual mechanism behind the "the list collapses when the config panel is tall" report.
//
// Every mechanic below is deliberately COPIED from MetaRecordInspector.vue's already-reviewed
// splitter (primary-button guard -> preventDefault -> setPointerCapture on the HANDLE -> try/finally
// teardown of all three pointer listeners -> persist only on release; +-16px keyboard steps with
// Home/End; clamp; re-clamp on viewport change) rather than abstracted into a shared component:
// that one is a right-edge VERTICAL drawer splitter, this one a HORIZONTAL in-dialog one, and
// folding both into one abstraction would drag two separately reviewed files into a single
// regression surface. Extract when a third one appears.
//
// 客户反馈 2026-09-24 #7a (also #5864 ②): "配置区高度调不了、⤢ 无效". The ceiling above was real but
// invisible. The dialog is a flex column capped at 84vh with no definite height, the list is its only
// `flex: 1` region, and the pane used to be an ordinary shrinkable flex item. Whenever the two halves
// wanted more than the frame had, the shortfall was shared out in proportion to CONTENT height, so a
// tall pane was drawn well below its ceiling and raising the ceiling (drag up, ArrowUp, End, ⤢)
// changed nothing on screen. On top of that, drag and key steps started from the ceiling rather than
// from what was drawn. Now:
//   - the pane never shrinks (`flex: 0 0 auto` in <style>), so it is drawn at min(content, published
//     height) -- a short config still hugs its content;
//   - the published height is bounded by what the frame REALLY has left after its measured fixed
//     rows (header, splitter, add-field row, delete confirmation) and the list's floor, so it can
//     always be honoured, and a short window shrinks the floors instead of pushing those rows out;
//   - drag and key steps start from the drawn height, and a step that draws nothing new (growing a
//     pane that already shows all its content, a click on the splitter) chooses nothing;
//   - no height is written to localStorage unless the user chose it, a clamp never overwrites one,
//     and what the deployed r8-B build stored is not trusted (it moved to a versioned key).
// #7a round 3: a step that grows the pane stops at its content height, so every stored height was
// drawn; the untouched split gives the list only what its rows need; ⤡ at the ceiling forgets the
// choice instead of storing a window-derived number; on a window too short for the pane's own padding
// the pane drops it, and whatever still does not fit scrolls inside the dialog.
const CONFIG_PANE_MIN_HEIGHT = 120
const CONFIG_PANE_STEP = 16
// Mirrors `.meta-field-mgr__config`'s vertical padding (14px + 14px) and top border (1px) in <style>:
// a border-box pane is never drawn shorter than this, whatever its max-height says. Pinned against
// the CSS at source level by multitable-field-config-panel.spec.ts.
const CONFIG_PANE_CHROME_HEIGHT = 29
// The list's floor whenever the frame has room for both floors. Mirrors the `96px` fallback of
// `--meta-field-mgr-list-min-height` on `.meta-field-mgr__body`.
const FIELD_LIST_MIN_HEIGHT = 96
// Mirrors the frame's `max-height: 84vh` in <style> (the frame has no padding or border of its own).
// multitable-field-config-panel.spec.ts pins the two against each other at source level.
const FRAME_MAX_HEIGHT_VH_RATIO = 0.84
// Header + splitter + add-field row, used ONLY while no row can be measured (jsdom, SSR, a dialog
// that is not laid out). 64 keeps r8-B's `0.84vh - 160` ceiling (0.84vh - 64 - 96) in that case.
// As soon as a row is laid out, the real sum replaces it (Chromium: 57 + 6 + 53 to 74).
const FALLBACK_FIXED_ROWS_HEIGHT = 64
// A drag whose pointer is still within this many px of where it went down is a click or a wobble, not
// a choice: the pane stays (or returns to) exactly as it was when the drag began.
const CONFIG_PANE_DRAG_DEAD_ZONE = 3
// Per-browser, NOT per-user: a pane height is a device/viewport preference, not an identity-scoped
// one (the same call MetaRecordInspector.vue made for its own width key).
// #7a review B1: versioned. Under the r8-B key the deployed build stored heights nobody chose -- the
// first ⤢ click saved the mount-time default (round(0.52 * vh)) and a drag started from the ceiling
// saved r8-B's ceiling -- and no stored number can tell those apart from a real choice. Trusting
// them now that the stored height is drawn faithfully leaves ⤢ with 0px of travel at 728px windows
// and below, 23px at 800. Dropping them costs at most one re-drag: r8-B drew a stored height as
// chosen only when the list and the pane both fitted the frame; whenever they did not (the #7a case)
// the pane was shrunk in proportion to its content, so the stored number was never what the user saw.
const CONFIG_PANE_STORAGE_KEY = 'metasheet.fieldManager.configPaneHeight.v2'
// Read by nothing: removed on mount so it stops lingering in the browser.
const LEGACY_CONFIG_PANE_STORAGE_KEY = 'metasheet.fieldManager.configPaneHeight'

// Viewport-tracked (not read once) so the ceiling -- and with it Home/End, the drag clamp, the
// enlarge target and the default split -- stays correct across a live window resize.
const viewportHeight = ref(typeof window !== 'undefined' ? window.innerHeight : 900)

// The frame's fixed-size rows, MEASURED rather than estimated: the add-field row grows with its
// conflict error, name-required hint and system-type hint, and the delete confirmation exists only
// while a delete is pending -- and it opens WITHOUT closing the config pane.
const headerRef = ref<HTMLElement | null>(null)
const splitterRef = ref<HTMLElement | null>(null)
const addSectionRef = ref<HTMLElement | null>(null)
const confirmRef = ref<HTMLElement | null>(null)
const configPaneRef = ref<HTMLElement | null>(null)
// The wrapper around the field rows (its parent, the list, scrolls and carries the padding).
const listContentRef = ref<HTMLElement | null>(null)
// null = nothing is laid out, which selects FALLBACK_FIXED_ROWS_HEIGHT.
const measuredFixedRowsHeight = ref<number | null>(null)
// #7a round 3 (SF2): the height the field list needs to show every row -- rows plus the list's own
// padding. null = not laid out, and the untouched split falls back to half and half.
const measuredListContentHeight = ref<number | null>(null)

function renderedHeight(el: HTMLElement | null): number {
  if (!el) return 0
  const { height } = el.getBoundingClientRect()
  return Number.isFinite(height) && height > 0 ? height : 0
}

function measureFixedRows() {
  const header = renderedHeight(headerRef.value)
  if (header <= 0) {
    measuredFixedRowsHeight.value = null
    return
  }
  // Rounded UP: a fractional row (the confirmation is 84.5px in Chromium) must never leave the
  // arithmetic below short of what the frame actually spends on it.
  measuredFixedRowsHeight.value = Math.ceil(
    header
      + renderedHeight(splitterRef.value)
      + renderedHeight(addSectionRef.value)
      + renderedHeight(confirmRef.value),
  )
}

function cssPx(value: string): number {
  const px = Number.parseFloat(value)
  return Number.isFinite(px) ? px : 0
}

function measureListContent() {
  const rows = listContentRef.value
  const content = renderedHeight(rows)
  const list = rows?.parentElement
  if (content <= 0 || !list) {
    measuredListContentHeight.value = null
    return
  }
  const style = window.getComputedStyle(list)
  // Rounded UP, like the fixed rows: a list given a fraction of a px less than its rows need shows a
  // scrollbar for nothing.
  measuredListContentHeight.value = Math.ceil(
    content
      + cssPx(style.paddingTop) + cssPx(style.paddingBottom)
      + cssPx(style.borderTopWidth) + cssPx(style.borderBottomWidth),
  )
}

function measureLayout() {
  measureFixedRows()
  measureListContent()
}

function syncViewportHeight() {
  viewportHeight.value = window.innerHeight
  measureLayout()
}

let fixedRowsObserver: ResizeObserver | null = null
function disconnectFixedRowsObserver() {
  fixedRowsObserver?.disconnect()
  fixedRowsObserver = null
}
// Re-armed whenever a measured row mounts or unmounts (the splitter and the confirmation are
// `v-if`s); the observer then catches height changes INSIDE a row (the add-field hints) and in the
// list's rows (a field added or removed, a rename error). Where ResizeObserver does not exist (jsdom),
// this watch, the one below, the window `resize` listener and every gesture entry point still
// re-measure.
watch(
  [headerRef, splitterRef, addSectionRef, confirmRef, listContentRef],
  (rows) => {
    disconnectFixedRowsObserver()
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => measureLayout())
      for (const row of rows) if (row) observer.observe(row)
      fixedRowsObserver = observer
    }
    measureLayout()
  },
  { flush: 'post' },
)
// The add-field row's three conditional lines, re-measured once they have rendered.
watch([addNameConflict, addNameMissing, newFieldTypeIsSystem], () => measureFixedRows(), { flush: 'post' })

const fixedRowsHeight = computed(() => measuredFixedRowsHeight.value ?? FALLBACK_FIXED_ROWS_HEIGHT)
// What the field list and the config pane share: the frame's ceiling minus every fixed-size row.
const splitRoomHeight = computed(() =>
  Math.max(0, viewportHeight.value * FRAME_MAX_HEIGHT_VH_RATIO - fixedRowsHeight.value),
)
// The list's floor (published as `--meta-field-mgr-list-min-height`). With room for both floors it
// is the full 96px. When a short window -- or a pending delete on one -- leaves less than 96 + 120,
// both floors shrink in the same proportion instead: holding either at full size pushes the
// add-field row and the confirmation's 取消/删除 out of the dialog (what #6072's verifiers measured
// at 640x360). With no config pane open the list is the only flexible region and may use all of it.
const fieldListFloor = computed(() => {
  const room = splitRoomHeight.value
  if (!configTargetType.value) return Math.floor(Math.min(FIELD_LIST_MIN_HEIGHT, room))
  const floors = FIELD_LIST_MIN_HEIGHT + CONFIG_PANE_MIN_HEIGHT
  if (room >= floors) return FIELD_LIST_MIN_HEIGHT
  return Math.floor((room * FIELD_LIST_MIN_HEIGHT) / floors)
})
// The tallest the pane may get with the list at its floor. Rounded DOWN so the published px never
// exceeds the room the frame really has.
const maxConfigPaneHeight = computed(() =>
  Math.max(0, Math.floor(splitRoomHeight.value - fieldListFloor.value)),
)
// 120px wherever it fits. On a window too short for it the floor meets the ceiling (there is
// genuinely no room to resize) instead of overrunning it.
const minConfigPaneHeight = computed(() => Math.min(CONFIG_PANE_MIN_HEIGHT, maxConfigPaneHeight.value))
function clampConfigPaneHeight(height: number): number {
  return Math.max(minConfigPaneHeight.value, Math.min(maxConfigPaneHeight.value, height))
}
// An untouched split gives the list what its rows need and the pane the rest, but never less than
// half of the room: on a sheet with few fields the pane gets everything the list leaves unused (about
// what r8-B's `0.52 * viewport` drew there), on one with many each half gets half. Recomputed live
// with the window and the list, clamped, and never stored. (r8-B's `0.52 * viewport` sat at or near
// the ceiling on common laptop windows whatever the list held, so ⤢ had little or nothing to enlarge
// to on the sheets where the list needed the room.) Unmeasured (jsdom): half and half.
const defaultConfigPaneHeight = computed(() => {
  const room = splitRoomHeight.value
  const half = Math.floor(room / 2)
  const listNeeds = measuredListContentHeight.value
  return clampConfigPaneHeight(listNeeds === null ? half : Math.max(half, Math.floor(room - listNeeds)))
})

// Corrupt-safe: absent / non-numeric / non-finite / non-positive means "no manual choice" (null), so
// the live default applies. A valid value is kept AS STORED and clamped only for display (see
// `configPaneHeight`): a height chosen on a taller window is clamped on a shorter one and comes back
// in full once the window is tall enough again. The legacy r8-B key is removed, never read (B1).
function readStoredConfigPaneHeight(): number | null {
  if (typeof window === 'undefined') return null
  try {
    window.localStorage?.removeItem(LEGACY_CONFIG_PANE_STORAGE_KEY)
  } catch {
    // Best-effort cleanup; the legacy key is ignored either way.
  }
  try {
    const raw = window.localStorage?.getItem(CONFIG_PANE_STORAGE_KEY)
    if (!raw) return null
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed <= 0) return null
    return parsed
  } catch {
    return null
  }
}

// The last height the USER chose (drag or keyboard), or null while there never was one (or ⤡ has
// forgotten it). This -- not the published px -- is the state, and the collapse target.
const chosenConfigPaneHeight = ref<number | null>(readStoredConfigPaneHeight())
// What storage holds (as written: rounded), so a release that chose nothing new writes nothing.
let storedConfigPaneHeight: number | null =
  chosenConfigPaneHeight.value === null ? null : Math.round(chosenConfigPaneHeight.value)

function persistConfigPaneHeight(height: number) {
  if (typeof window === 'undefined') return
  try {
    window.localStorage?.setItem(CONFIG_PANE_STORAGE_KEY, String(Math.round(height)))
    storedConfigPaneHeight = Math.round(height)
  } catch {
    // Quota/serialization failures must never block resizing itself -- persistence is best-effort.
  }
}

/** Back to "the user chose nothing": the live default applies again, and nothing is left in storage
 *  for the next mount to seed from. */
function forgetChosenConfigPaneHeight() {
  chosenConfigPaneHeight.value = null
  if (typeof window === 'undefined') return
  try {
    window.localStorage?.removeItem(CONFIG_PANE_STORAGE_KEY)
    storedConfigPaneHeight = null
  } catch {
    // Best-effort, like the write.
  }
}

// Presentation state only -- deliberately not persisted (a reload that comes back "pressed" without
// the user having pressed anything is worse than starting off).
const isConfigPaneExpanded = ref(false)
// #7a review S2: set by ⤡ when the manual height was chosen on a TALLER window and is only clamped to
// this one's ceiling. The collapse must still visibly move (r8-B), so the pane shows the collapse
// fallback -- but only for this dialog, and only while the choice stays clamped: the stored height is
// never overwritten by a clamp, and a window tall enough for it gives it back in full. Cleared by the
// next gesture that chooses a height, by closing the dialog (#7a round 3: the component stays mounted
// while it is closed, see `resetConfigPaneSessionState`), and as soon as the choice fits again (the
// watch below), so a later clamp shows the clamped choice rather than bringing the fallback back.
const isConfigPaneCollapsedBelowClampedChoice = ref(false)
// ⤡'s DISPLAY-ONLY target while the manual height is clamped: the default, capped one step below the
// ceiling so the move is always visible. On a window so short that the floor meets the ceiling this
// clamps back onto the ceiling -- there is genuinely nowhere to go.
const collapseFallbackConfigPaneHeight = computed(() =>
  clampConfigPaneHeight(Math.min(defaultConfigPaneHeight.value, maxConfigPaneHeight.value - CONFIG_PANE_STEP)),
)
// The published height (the CSS ceiling and aria-valuenow), derived on every read: expanded pins it
// to the CURRENT ceiling, otherwise it is the manual choice (or the live default) clamped into the
// CURRENT range. Deriving it keeps aria-valuenow inside [valuemin, valuemax] through any resize or
// any row appearing, with no watcher writing clamped copies back.
const configPaneHeight = computed(() => {
  if (isConfigPaneExpanded.value) return maxConfigPaneHeight.value
  const chosen = chosenConfigPaneHeight.value
  if (chosen === null) return clampConfigPaneHeight(defaultConfigPaneHeight.value)
  // `chosen > max` is also enforced by the watch below, which clears the flag once the choice fits;
  // kept so this derivation is right on its own, without depending on that watch's timing.
  if (isConfigPaneCollapsedBelowClampedChoice.value && chosen > maxConfigPaneHeight.value) {
    return collapseFallbackConfigPaneHeight.value
  }
  return clampConfigPaneHeight(chosen)
})
watch(
  () => isConfigPaneCollapsedBelowClampedChoice.value
    && chosenConfigPaneHeight.value !== null
    && chosenConfigPaneHeight.value <= maxConfigPaneHeight.value,
  (fits) => {
    if (fits) isConfigPaneCollapsedBelowClampedChoice.value = false
  },
)
// #7a round 3: a border-box pane is never drawn below its own padding + border, so where the ceiling
// is lower than that (640x360 with the add-field row's system-type hint and a pending delete leaves
// about 25px) the pane drops its vertical padding (`--squeezed` in <style>) and is drawn at the
// published height instead of pushing the rows below it out of the dialog.
const isConfigPaneSqueezed = computed(() => configPaneHeight.value < CONFIG_PANE_CHROME_HEIGHT)

/** The ONLY thing ever written to localStorage is the last MANUAL height.
 *
 *  r8-B follow-up: persisting the published height instead made the enlarge/collapse pair dead
 *  ACROSS MOUNTS -- enlarge wrote the ceiling, the next mount seeded both the live height and the
 *  restore target from it, and neither button changed anything.
 *  #7a: while the user has chosen nothing, nothing is written -- storing the live default would
 *  freeze a window-derived number into a px preference that no longer follows the window. Nor is a
 *  number that storage already holds written again, so a gesture that chose nothing new is silent. */
function persistChosenConfigPaneHeight() {
  const chosen = chosenConfigPaneHeight.value
  if (chosen === null || Math.round(chosen) === storedConfigPaneHeight) return
  persistConfigPaneHeight(chosen)
}

/** The pane as a drag or key step found it. `from` is where the step starts: the height actually
 *  DRAWN -- a pane whose content is shorter than its published height is drawn at content height, and
 *  starting from the published number made the first stretch of every downward drag / ArrowDown
 *  invisible. When nothing is laid out (jsdom) it is the published height. */
type ConfigPaneGestureOrigin = {
  published: number
  /** The exact height drawn (never above the published one); the published height when unmeasured. */
  drawn: number
  from: number
  /** #7a round 3 (SF1): the tallest the pane can be DRAWN -- its content's natural border-box height,
   *  rounded up. Infinity while nothing is laid out. */
  growCap: number
  chosen: number | null
  expanded: boolean
  collapsedBelowClampedChoice: boolean
}

/** The border-box height the pane would take with no ceiling: `scrollHeight` is its content plus
 *  padding; what the box adds outside its padding box (the top border, a horizontal scrollbar) is the
 *  drawn height minus `clientHeight`. */
function naturalConfigPaneHeight(pane: HTMLElement, drawn: number): number {
  return pane.scrollHeight + (drawn - pane.clientHeight)
}

function captureConfigPaneGestureOrigin(): ConfigPaneGestureOrigin {
  // #7a: bound the gesture by the rows (and the list) as they are NOW.
  measureLayout()
  const published = configPaneHeight.value
  const pane = configPaneRef.value
  const rendered = renderedHeight(pane)
  // Drawn more than 1px below its published height: the pane hugs content shorter than that.
  const contentBound = rendered > 0 && published - rendered > 1
  return {
    published,
    drawn: rendered > 0 ? Math.min(rendered, published) : published,
    from: contentBound ? Math.round(rendered) : published,
    growCap: pane && rendered > 0 ? Math.ceil(naturalConfigPaneHeight(pane, rendered)) : Number.POSITIVE_INFINITY,
    chosen: chosenConfigPaneHeight.value,
    expanded: isConfigPaneExpanded.value,
    collapsedBelowClampedChoice: isConfigPaneCollapsedBelowClampedChoice.value,
  }
}

/** Puts the pane back exactly as the gesture found it (a drag that returns to where it began). */
function restoreConfigPaneGestureOrigin(origin: ConfigPaneGestureOrigin) {
  chosenConfigPaneHeight.value = origin.chosen
  isConfigPaneExpanded.value = origin.expanded
  isConfigPaneCollapsedBelowClampedChoice.value = origin.collapsedBelowClampedChoice
}

/** Manual resize (drag or keyboard) toward `next`. Does NOT persist: it runs on every intermediate
 *  pointermove/keydown step; the localStorage write waits for the gesture's release.
 *
 *  #7a review S1: a step that draws nothing new chooses nothing -- the pane stays exactly as the
 *  gesture found it. Growing a content-bound pane draws nothing (it already shows all its content),
 *  and neither does shrinking one to a target at or above what it draws, nor any step that clamps
 *  back onto the published height (the ceiling, the floor, or a window where they meet). Without
 *  this, ArrowUp on one short config stored its content height + 16 as the height of EVERY config.
 *  A step that does draw something is the user's choice: it becomes the manual height, and it always
 *  leaves the expanded state (the toggle's aria-pressed must not keep claiming "the max").
 *
 *  #7a review S2: reaching the ceiling keeps a manual height that already reaches it -- one chosen on
 *  a taller window and only clamped here -- instead of replacing it with this window's clamp.
 *
 *  #7a round 3 (SF1): a step that GROWS the pane (ArrowUp, End, a drag up) stops at the pane's content
 *  height, so what is chosen is always what is drawn. Before, End on a config with ~300px of content
 *  under a 267px pane stored the 439px ceiling while drawing 300: the next tall config opened at 439
 *  and ⤢ had nothing left to enlarge -- the #7a symptom again. A step moves the pane only if the drawn
 *  height changes by at least 1px; the same rule, the same cap, for a key step and for every
 *  pointermove of a drag, so held ArrowUp and a drag stop at the same height. */
function applyConfigPaneGesture(origin: ConfigPaneGestureOrigin, next: number) {
  const grows = next > origin.from
  const target = grows
    ? Math.min(clampConfigPaneHeight(next), origin.growCap)
    : clampConfigPaneHeight(next)
  const draws = grows ? target - origin.drawn >= 1 : origin.drawn - target >= 1
  if (!draws) {
    restoreConfigPaneGestureOrigin(origin)
    return
  }
  const max = maxConfigPaneHeight.value
  chosenConfigPaneHeight.value =
    target >= max && origin.chosen !== null && origin.chosen > max ? origin.chosen : target
  isConfigPaneExpanded.value = false
  isConfigPaneCollapsedBelowClampedChoice.value = false
}

/** 放大/缩小: enlarge pins the pane to the current ceiling, collapse returns to the last MANUAL
 *  height ("记住上一次手动值"), or to the live default when there never was one.
 *
 *  When the remembered manual height IS the ceiling (the user dragged, or pressed End, all the way up,
 *  possibly in an earlier session), "restoring" it would draw no change at all. #7a round 3: collapse
 *  then FORGETS it -- the choice goes back to "none" and the key is removed -- so the live default
 *  applies. r8-B stored the default (capped one step below the ceiling) instead, which froze a number
 *  derived from this window -- and from a delete confirmation, when one was pending -- into the px
 *  preference. ⤡ never writes a height.
 *
 *  #7a review S2: when the manual height is ABOVE this ceiling (chosen on a taller window), it is kept:
 *  the fallback is only shown, and only while it moves the pane. */
function toggleConfigPaneExpand() {
  measureLayout()
  if (!isConfigPaneExpanded.value) {
    isConfigPaneExpanded.value = true
    return
  }
  isConfigPaneExpanded.value = false
  isConfigPaneCollapsedBelowClampedChoice.value = false
  const chosen = chosenConfigPaneHeight.value
  const max = maxConfigPaneHeight.value
  if (chosen === null || clampConfigPaneHeight(chosen) < max) return
  if (chosen > max) {
    if (collapseFallbackConfigPaneHeight.value < max) isConfigPaneCollapsedBelowClampedChoice.value = true
    return
  }
  forgetChosenConfigPaneHeight()
}

// The handle sits ABOVE the config pane, so dragging it UP (smaller clientY) grows the pane:
// ArrowUp grows and ArrowDown shrinks, the same direction as the pointer drag below.
// #7a: the rows are re-measured first and each step starts from the DRAWN height.
function onSplitterKeydown(event: KeyboardEvent) {
  const origin = captureConfigPaneGestureOrigin()
  switch (event.key) {
    case 'ArrowUp':
      event.preventDefault()
      applyConfigPaneGesture(origin, origin.from + CONFIG_PANE_STEP)
      break
    case 'ArrowDown':
      event.preventDefault()
      applyConfigPaneGesture(origin, origin.from - CONFIG_PANE_STEP)
      break
    case 'Home':
      event.preventDefault()
      applyConfigPaneGesture(origin, minConfigPaneHeight.value)
      break
    case 'End':
      event.preventDefault()
      applyConfigPaneGesture(origin, maxConfigPaneHeight.value)
      break
    default:
      break
  }
}

const SPLITTER_RESIZE_KEYS = new Set(['ArrowUp', 'ArrowDown', 'Home', 'End'])
function fromSplitter(event: Event): boolean {
  return (event.target as HTMLElement | null)?.closest('[role="separator"]') != null
}
/** Root-level dispatch (see the template comment for why the listener lives on the root): the four
 *  resize keys act ONLY when the event originates inside the splitter, so nothing else in the dialog
 *  -- the rename input's Enter/Escape, the selects, the type dropdown -- changes behaviour. */
function onManagerKeydown(event: KeyboardEvent) {
  if (!SPLITTER_RESIZE_KEYS.has(event.key)) return
  if (!fromSplitter(event)) return
  onSplitterKeydown(event)
}
/** Persist once the key is RELEASED: a held-down arrow repeat-fires keydown many times and each of
 *  those already applied live. Scoped to the same four keys, so a plain Tab on/off the splitter
 *  writes nothing. */
function onManagerKeyup(event: KeyboardEvent) {
  if (!SPLITTER_RESIZE_KEYS.has(event.key)) return
  if (!fromSplitter(event)) return
  persistChosenConfigPaneHeight()
}

// #7a round 3 (nit 6): ends the drag in progress WITHOUT choosing anything -- its listeners come off
// the handle and the pane goes back to exactly how the drag found it. null while no drag is live.
let discardActiveConfigPaneDrag: (() => void) | null = null

/** What belongs to ONE opening of the dialog. MultitableWorkbench.vue keeps this component mounted
 *  and toggles `:visible`, so these survive a close unless `resetTransientState` ends them here: a
 *  drag still in progress, and ⤡'s display-only collapse fallback (#7a round 3, nits 4 and 6). */
function resetConfigPaneSessionState() {
  discardActiveConfigPaneDrag?.()
  isConfigPaneCollapsedBelowClampedChoice.value = false
}

// Pointer Events + setPointerCapture on the HANDLE ITSELF (not `document`): capture redirects every
// later pointermove/pointerup to this exact element wherever the pointer travels, so the listeners
// live on -- and are torn down from -- the handle alone. The dialog closing mid-drag discards the
// drag (`resetConfigPaneSessionState`); the config pane's own v-if flipping takes the element and its
// listeners with it.
function onSplitterPointerDown(event: PointerEvent) {
  // Primary-button guard: only a MOUSE pointerdown is checked (touch/pen have no meaningful
  // `button`), and only a non-primary one is rejected -- it returns BEFORE preventDefault/capture,
  // so a right-click here still opens its native context menu instead of silently starting a drag.
  if (event.pointerType === 'mouse' && event.button !== 0) return
  // Without preventDefault the drag starts a text selection across the dialog.
  event.preventDefault()
  // #7a: bound the drag by the rows as they are NOW, and start it from the drawn height.
  const origin = captureConfigPaneGestureOrigin()
  const startY = event.clientY
  const pointerId = event.pointerId
  const handle = event.currentTarget as HTMLElement
  handle.setPointerCapture?.(pointerId)
  function onMove(moveEvent: PointerEvent) {
    const grow = startY - moveEvent.clientY
    // #7a review N1: a tap or a 1-2px wobble sends pointermoves too; inside the dead zone the pane is
    // (or goes back to) exactly as the drag found it, so a click never freezes the live default.
    if (Math.abs(grow) < CONFIG_PANE_DRAG_DEAD_ZONE) {
      restoreConfigPaneGestureOrigin(origin)
      return
    }
    applyConfigPaneGesture(origin, origin.from + grow)
  }
  function detach() {
    discardActiveConfigPaneDrag = null
    handle.removeEventListener('pointermove', onMove)
    handle.removeEventListener('pointerup', onUp)
    handle.removeEventListener('pointercancel', onUp)
  }
  function onUp(upEvent: PointerEvent) {
    // `releasePointerCapture` has been observed to throw on some browser/input-device combinations
    // (and jsdom has no implementation at all, hence the `?.`). Without this `finally` a throw would
    // skip the three removeEventListener calls, leaving `onMove` attached to the handle forever --
    // every later pointermove over it would keep resizing, long past the drag that started it.
    // `try/finally`, not `try/catch`: the exception still propagates and is reported by the platform;
    // this block's only job is to guarantee that cleanup (and the release-time persist) still runs.
    try {
      handle.releasePointerCapture?.(upEvent.pointerId)
    } finally {
      detach()
      // Persist on release (pointerup/pointercancel), never per pointermove.
      persistChosenConfigPaneHeight()
    }
  }
  handle.addEventListener('pointermove', onMove)
  handle.addEventListener('pointerup', onUp)
  handle.addEventListener('pointercancel', onUp)
  discardActiveConfigPaneDrag = () => {
    detach()
    restoreConfigPaneGestureOrigin(origin)
    try {
      handle.releasePointerCapture?.(pointerId)
    } catch {
      // The pointer may already be gone; the drag is over either way, and a close must not throw.
    }
  }
}

onMounted(() => {
  window.addEventListener('resize', syncViewportHeight)
})
onBeforeUnmount(() => {
  window.removeEventListener('resize', syncViewportHeight)
  disconnectFixedRowsObserver()
})

onBeforeUnmount(() => {
  emit('update:dirty', false)
})
</script>

<style scoped>
.meta-field-mgr__overlay { position: fixed; inset: 0; background: rgba(0,0,0,.3); z-index: 100; display: flex; align-items: center; justify-content: center; }
/* r8-B (2026-09-11): the width was a bare `720px`, so on a narrow window the dialog ran off both
   edges with no way to shrink it. It is now a custom property (same idiom as MetaRecordInspector's
   `--meta-record-drawer-width`) with the SAME 720px default, bounded by the viewport. */
/* #7a round 3 (nit 5): `overflow-y: auto` is the last resort of a very short window. The script sizes
   the list and the config pane so that everything fits the 84vh frame, but once the fixed rows alone
   (header, add-field row with its hints, a pending delete's 取消/删除) leave less room than the list's
   own 16px of padding and the pane's 1px border, nothing else can give way: the frame then scrolls
   instead of spilling those rows below its edge and off the window. In every layout the browser
   matrix measures above that point (verification/field-manager-config-pane.spec.ts), nothing
   overflows and no scrollbar shows. */
.meta-field-mgr {
  width: var(--meta-field-mgr-width, 720px);
  max-width: calc(100vw - 32px);
  max-height: 84vh; overflow-y: auto; background: #fff; border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,.15); display: flex; flex-direction: column;
}
.meta-field-mgr__header { display: flex; justify-content: space-between; align-items: center; padding: 12px 16px; border-bottom: 1px solid #eee; }
.meta-field-mgr__title { font-size: 15px; font-weight: 600; margin: 0; }
/* .meta-field-mgr__close: now <MtIconButton> (ghost, token-styled; the &times; glyph char passes through
   its default-slot icon fallback (size token-normalized to the icon control)). Bespoke hardcoded CSS removed
   (UI-P2-1c T1 batch-7). Class kept on the element only for selector stability (multitable-field-manager.spec.ts,
   scripts/verify-multitable-live-smoke.mjs, packages/core-backend/tests/e2e/multitable-ai-bulk-fill-over-cap.e2e.spec.ts). */
/* r8-B: `overflow-y: auto` makes this flex item's `min-height: auto` resolve to 0, so a tall config
   pane below could squeeze the field list to nothing (feedback item 8: "上半的字段列表看不全").
   96px is the floor the splitter can never push past -- the JS clamp's ceiling
   (`maxConfigPaneHeight`) is the primary bound, this is the belt-and-suspenders CSS half.
   #7a: the floor is published by the script (`fieldListFloor`) with the same 96px as fallback. It
   stays 96px wherever both halves fit; a very short window lowers it so the add-field row and the
   delete confirmation stay inside the dialog instead. `border-box` keeps that floor the list's WHOLE
   height, padding included, without relying on App.vue's global reset (the component is exported). */
.meta-field-mgr__body { flex: 1; box-sizing: border-box; min-height: var(--meta-field-mgr-list-min-height, 96px); overflow-y: auto; padding: 8px 16px; }
/* r8-B: the drag/keyboard handle between the field list and the config pane (see
   `onSplitterPointerDown` / `onSplitterKeydown`). `flex: 0 0 auto` keeps it out of the flex
   distribution; `touch-action: none` stops a touch drag from scrolling the list instead. */
.meta-field-mgr__splitter {
  flex: 0 0 auto; height: 6px; cursor: row-resize; touch-action: none; background: #eef1f5;
}
.meta-field-mgr__splitter:hover, .meta-field-mgr__splitter:focus-visible { background: #409eff; opacity: 0.45; }
.meta-field-mgr__splitter:focus-visible { outline: 2px solid #409eff; outline-offset: -2px; }
/* Deliberately NOT reusing .meta-field-mgr__btn-inline: meta-field-manager-migration.spec.ts
   reaches the select-option "+ Add option" button as "the first .meta-field-mgr__btn-inline", and
   this control renders earlier in the config pane. */
.meta-field-mgr__expand { padding: 2px 8px; border: 1px solid #ddd; border-radius: 3px; background: #fff; color: #666; cursor: pointer; font-size: 12px; line-height: 1; }
.meta-field-mgr__expand--active { border-color: #409eff; color: #409eff; }
.meta-field-mgr__row { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid #f5f5f5; }
/* Feedback B: press-and-drag reorder. The grip is decorative (`aria-hidden`) -- it adds no tab stop
   and the ▲▼ buttons remain the keyboard/touch path (HTML5 drag does not fire on touch). */
.meta-field-mgr__grip { width: 12px; text-align: center; color: #c0c4cc; font-size: 12px; line-height: 1; cursor: grab; user-select: none; }
.meta-field-mgr__row:active .meta-field-mgr__grip { cursor: grabbing; }
.meta-field-mgr__row--dragging { opacity: 0.45; }
/* Drop placeholder. `box-shadow: inset` rather than a border so the 2px cue costs no layout shift
   (a border would nudge every later row). Same #ecf5ff / #409eff pair the grid's column-reorder
   drop target already uses (MetaFieldHeader.vue .meta-field-header--drag-over). */
.meta-field-mgr__row--drop-before { background: #ecf5ff; box-shadow: inset 0 2px 0 0 #409eff; }
.meta-field-mgr__row--drop-after { background: #ecf5ff; box-shadow: inset 0 -2px 0 0 #409eff; }
.meta-field-mgr__icon { width: 24px; text-align: center; color: #999; font-size: 13px; }
.meta-field-mgr__name { flex: 1; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta-field-mgr__type { font-size: 11px; color: #999; background: #f5f5f5; padding: 1px 6px; border-radius: 3px; }
.meta-field-mgr__rename { flex: 1; padding: 2px 6px; border: 1px solid #409eff; border-radius: 3px; font-size: 13px; }
.meta-field-mgr__action { border: none; background: none; color: #999; cursor: pointer; font-size: 13px; padding: 2px 4px; }
.meta-field-mgr__action:hover { color: #333; }
.meta-field-mgr__action:disabled { opacity: 0.3; cursor: not-allowed; }
.meta-field-mgr__action--ok { color: #67c23a; }
.meta-field-mgr__action--danger:hover { color: #f56c6c; }
.meta-field-mgr__empty { text-align: center; padding: 20px; color: #999; font-size: 13px; }
/* No-configurable-options fallback copy (r4 item 4) — same muted treatment as this
   file's __empty class above, kept as a distinct class so tests can target it precisely
   without also matching the (unrelated) "no fields defined" empty state. */
.meta-field-mgr__no-config { margin: 0; padding: 4px 0; color: #909399; font-size: 12px; }
.meta-field-mgr__config { padding: 14px 16px; border-top: 1px solid #eee; background: #fbfdff; display: flex; flex-direction: column; gap: 12px; }
/* r4 item 5: the formula config panel (expression box + AI generate + insert-field chips +
   formula reference catalog) has no bound on its own, so — inside a modal whose OUTER box
   merely caps at max-height:84vh with default (visible) overflow — it was free to grow past
   the modal, pushing the save/cancel row (__config-actions, the LAST child inside this same
   container) below the viewport with no scrollbar to reach it. Bounding height here
   (relative to the viewport, not a fixed px) turns this panel into its own scroll region
   for every field type, not just formula. */
/* r8-B: the ceiling is now the splitter-driven `--meta-field-mgr-config-height` (set inline on
   `.meta-field-mgr`, in px). The previous expression stays as the var's FALLBACK, so the rule is
   still viewport-relative whenever JS has not set the property (SSR, a stale/absent var, or the
   var being unsupported) -- never a hardcoded px ceiling, which multitable-field-config-panel.spec
   pins at source level.
   客户反馈 2026-09-24 #7a: `flex: 0 0 auto` is what makes that ceiling visible. As a shrinkable flex
   item the pane was shrunk in proportion to its CONTENT height whenever both halves wanted more than
   the 84vh frame had, so a tall pane was drawn below its ceiling and raising the ceiling (splitter,
   End, ⤢) showed nothing. Now it is drawn at min(content, ceiling) -- a short config still hugs its
   content -- and the field list, the one `flex: 1` region, absorbs the difference down to its
   floor, which the script's ceiling already reserves. `border-box` makes the published px the
   pane's WHOLE height (the app's global reset already sets it; stated here so the arithmetic holds
   wherever the component is mounted). */
.meta-field-mgr__config--scrollable {
  flex: 0 0 auto;
  box-sizing: border-box;
  max-height: var(--meta-field-mgr-config-height, min(52vh, calc(84vh - 160px)));
  overflow-y: auto;
}
/* #7a round 3 (nit 5): set by the script while the published height is below the 29px of vertical
   padding + border above (`CONFIG_PANE_CHROME_HEIGHT`) -- a border-box pane is never drawn shorter
   than those, so on such a window it would overrun its max-height and push the rows below it out. */
.meta-field-mgr__config--squeezed { padding-top: 0; padding-bottom: 0; }
/* Keeps Save/Cancel reachable without scrolling to the very bottom of a long panel (e.g.
   formula, button+notification). Sits inside the scrollable container above, so it rides
   along with it rather than escaping to the fixed-size row of buttons elsewhere. */
.meta-field-mgr__config--scrollable .meta-field-mgr__config-actions {
  position: sticky;
  bottom: 0;
  padding-top: 8px;
  margin-top: 4px;
  background: #fbfdff;
}
.meta-field-mgr__config-header { display: flex; justify-content: space-between; align-items: center; font-size: 13px; color: #666; }
.meta-field-mgr__field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #666; }
.meta-field-mgr__toggle { display: flex; gap: 8px; align-items: center; font-size: 12px; color: #444; }
.meta-field-mgr__hint { padding: 8px 10px; border: 1px solid #d9ecff; border-radius: 6px; background: #ecf5ff; color: #4a6785; font-size: 12px; }
.meta-field-mgr__hint--error { border-color: #fbc4c4; background: #fef0f0; color: #a8323f; }
.meta-field-mgr__warning { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 10px; border: 1px solid #f3d19e; border-radius: 6px; background: #fff7e6; color: #8a5a00; font-size: 12px; }
.meta-field-mgr__refresh { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 10px; border: 1px solid #bfd6ff; border-radius: 6px; background: #eef5ff; color: #1d4ed8; font-size: 12px; }
.meta-field-mgr__chips { display: flex; flex-wrap: wrap; gap: 6px; }
.meta-field-mgr__chip { border: 1px solid #d9ecff; border-radius: 999px; background: #f0f7ff; color: #2563eb; padding: 3px 10px; cursor: pointer; font-size: 11px; }
.meta-field-mgr__formula-diagnostics { display: flex; flex-direction: column; gap: 4px; }
.meta-field-mgr__formula-diagnostic { padding: 6px 8px; border-radius: 5px; font-size: 12px; }
.meta-field-mgr__formula-diagnostic--warning { background: #fff7e6; color: #8a5a00; border: 1px solid #f3d19e; }
.meta-field-mgr__formula-diagnostic--error { background: #fef0f0; color: #c0392b; border: 1px solid #fbc4c4; }
.meta-field-mgr__formula-toolbar { display: grid; grid-template-columns: minmax(0, 1fr) 180px; gap: 8px; }
.meta-field-mgr__formula-docs { display: flex; flex-direction: column; gap: 10px; max-height: 220px; overflow-y: auto; }
.meta-field-mgr__formula-section { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.meta-field-mgr__formula-section-title { grid-column: 1 / -1; display: flex; align-items: baseline; gap: 8px; color: #334155; }
.meta-field-mgr__formula-section-title strong { font-size: 12px; color: #0f172a; }
.meta-field-mgr__formula-section-title span { font-size: 11px; color: #64748b; }
.meta-field-mgr__formula-doc { display: flex; flex-direction: column; gap: 3px; padding: 8px; border: 1px solid #e2e8f0; border-radius: 6px; background: #fff; color: #334155; text-align: left; cursor: pointer; }
.meta-field-mgr__formula-doc:hover { border-color: #93c5fd; background: #f8fbff; }
.meta-field-mgr__formula-doc strong { font-size: 12px; color: #1d4ed8; }
.meta-field-mgr__formula-doc span { font-size: 11px; color: #64748b; }
.meta-field-mgr__formula-doc code { font-size: 11px; color: #475569; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.meta-field-mgr__formula-empty { padding: 8px; border: 1px dashed #cbd5e1; border-radius: 6px; color: #64748b; background: #fff; font-size: 12px; }
.meta-field-mgr__grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.meta-field-mgr__stack { display: flex; flex-direction: column; gap: 8px; }
.meta-field-mgr__option-row { display: grid; grid-template-columns: 1fr 1fr auto; gap: 8px; align-items: center; }
.meta-field-mgr__add-section { padding: 10px 16px; border-top: 1px solid #eee; }
.meta-field-mgr__add-row { display: flex; gap: 8px; }
.meta-field-mgr__input, .meta-field-mgr__select, .meta-field-mgr__textarea { width: 100%; padding: 5px 10px; border: 1px solid #ddd; border-radius: 4px; font-size: 13px; background: #fff; }
.meta-field-mgr__textarea { min-height: 88px; resize: vertical; }
/* UI-P2-1c batch-3: .meta-field-mgr__btn-add (both sharers: config-panel save/apply-defaults +
   add-section add-field), .meta-field-mgr__btn-cancel (both sharers: config-panel + delete-confirm) and
   .meta-field-mgr__btn-delete (its only sharer) are now <MtButton> (variant="primary" / default ghost /
   variant="danger"); the bespoke #409eff / #f56c6c fills normalize to --ms-color-primary /
   --ms-color-danger (sanctioned token convergence). Each class's FULL sharer set was migrated at once,
   so its bespoke CSS below is removed (no double-styling); classes kept as additive for selector
   stability (existing specs query them). .meta-field-mgr__dryrun-btn (its "Test" / "Test with record" /
   AI-preview / AI-bulk-fill sharers) and .meta-field-mgr__add-btn (its rollup-filter-add sharer) are
   ALSO now <MtButton> but never carried any bespoke CSS (plain unstyled buttons) — no rule to remove.
   .meta-field-mgr__dryrun-btn's remaining 4 sharers (NL-formula-suggest generate/accept/reject/
   regenerate) stay bespoke <button> — deferred as behind-flow (a 2-hop async reveal: generate must
   resolve before accept/reject/regenerate even render, unlike the single-hop dry-run/preview/bulk-fill
   triggers). __btn-inline stays bespoke (T3-GATED). */
.meta-field-mgr__btn-inline { align-self: flex-start; padding: 4px 10px; border: 1px dashed #cbd5e1; border-radius: 4px; background: #fff; color: #475569; cursor: pointer; font-size: 12px; }
.meta-field-mgr__confirm { padding: 12px 16px; border-top: 1px solid #eee; background: #fef0f0; }
.meta-field-mgr__confirm p { margin: 0 0 8px; font-size: 13px; color: #333; }
.meta-field-mgr__confirm-actions, .meta-field-mgr__config-actions { display: flex; gap: 8px; justify-content: flex-end; }
.meta-field-mgr__error { color: #f56c6c; font-size: 12px; }
.meta-field-mgr__validation { margin-top: 4px; }
/* A3: AI shortcut config section */
.meta-field-mgr__ai { display: flex; flex-direction: column; gap: 10px; padding: 10px 12px; border: 1px solid #e0e7ff; border-radius: 8px; background: #fafbff; }
.meta-field-mgr__ai-header { font-size: 12px; color: #4338ca; }
/* A11: collapsed "AI not enabled" line + its 了解更多 help list. */
.meta-field-mgr__ai-unavailable { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; font-size: 12px; color: #475569; }
.meta-field-mgr__ai-help { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #475569; }
.meta-field-mgr__ai-sources { display: flex; flex-wrap: wrap; gap: 6px 12px; }
.meta-field-mgr__ai-source { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; color: #444; }
/* r2 item 6: all-sources-deleted needs-attention banner ON the AI section. */
.meta-field-mgr__ai-source-deleted-warning {
  margin: 6px 0 0;
  padding: 6px 8px;
  border: 1px solid #f0c36d;
  border-radius: 6px;
  background: #fdf6ec;
  color: #b45309;
  font-size: 12px;
}
.meta-field-mgr__ai-preview { display: flex; flex-direction: column; gap: 6px; }
.meta-field-mgr__ai-preview-output { font-size: 12px; color: #334155; white-space: pre-wrap; word-break: break-word; }
/* §2.4 admin usage card — automation stats-card styling family
   (MetaAutomationManager .meta-automation__card-stats / __stat). */
.meta-field-mgr__ai-usage { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; border: 1px solid #e2e8f0; border-radius: 6px; background: #fff; font-size: 12px; }
.meta-field-mgr__ai-usage-stats { display: flex; flex-wrap: wrap; gap: 10px; font-size: 12px; }
.meta-field-mgr__ai-stat { font-weight: 600; }
.meta-field-mgr__ai-stat--day { color: #16a34a; }
.meta-field-mgr__ai-stat--week { color: #1d4ed8; }
.meta-field-mgr__ai-stat--usd { color: #b45309; }
.meta-field-mgr__rename-wrap { flex: 1; display: flex; flex-direction: column; gap: 2px; }
.meta-field-mgr__rename--invalid { border-color: #f56c6c; }
.meta-field-mgr__input--invalid { border-color: #f56c6c; }
.meta-field-mgr__inline-error { color: #f56c6c; font-size: 11px; margin-top: 4px; }
/* --- field-manager: empty-name hint / select-option palette / retype select --- */
.meta-field-mgr__inline-hint { color: #909399; font-size: 11px; margin-top: 4px; }
.meta-field-mgr__option-row--select { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.meta-field-mgr__option-row--select > .meta-field-mgr__input { flex: 1 1 120px; width: auto; min-width: 96px; }
.meta-field-mgr__swatches { display: inline-flex; flex-wrap: wrap; gap: 4px; }
.meta-field-mgr__swatch { width: 18px; height: 18px; border-radius: 4px; border: 1px solid #d0d5dc; cursor: pointer; padding: 0; }
.meta-field-mgr__swatch--active { box-shadow: 0 0 0 2px #1d4ed8; }
.meta-field-mgr__color-input { width: 32px; height: 24px; padding: 0; border: 1px solid #ddd; border-radius: 4px; background: #fff; cursor: pointer; }
.meta-field-mgr__color-preview { width: 18px; height: 18px; border-radius: 4px; border: 1px solid #d0d5dc; display: inline-block; }
.meta-field-mgr__color-preview--empty { background: repeating-linear-gradient(45deg, #fff, #fff 3px, #e4e7ed 3px, #e4e7ed 6px); }
.meta-field-mgr__type-select { width: auto; max-width: 160px; }
.meta-field-mgr__hint--retype { border-color: #f5dab1; background: #fdf6ec; color: #8a5a1a; }
</style>
