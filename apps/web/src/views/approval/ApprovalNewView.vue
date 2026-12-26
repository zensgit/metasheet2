<template>
  <PageShell width="narrow">
    <PageHeader
      class="approval-new__header"
      :title="t.pageTitle"
      back
      :back-label="t.back"
      @back="goBack"
    />

    <el-alert
      v-if="templateStore.error || approvalStore.error"
      :title="templateStore.error || approvalStore.error || ''"
      type="error"
      show-icon
      :closable="true"
      class="approval-new__error"
      @close="templateStore.error = null; approvalStore.error = null"
    >
      <template #default>
        <el-button type="primary" link @click="retryLoad">{{ t.reload }}</el-button>
      </template>
    </el-alert>

    <div v-loading="templateStore.loading || approvalStore.loading || prefillLoading" class="approval-new__content-wrapper">
      <div v-if="template" class="approval-new__body">
        <!-- Template info card -->
        <el-card class="approval-new__info-card" shadow="never">
          <template #header>
            <div class="approval-new__info-header">
              <h2>{{ template.name }}</h2>
              <StatusTag domain="approvalTemplate" :status="template.status" size="sm" />
            </div>
          </template>
          <p v-if="template.description" class="approval-new__info-desc">{{ template.description }}</p>
          <p v-else class="approval-new__info-desc approval-new__info-desc--empty">{{ t.noDescription }}</p>
        </el-card>

        <!-- UX B2-13 (再次提交): shown only once a `?fromInstance=` prefill actually applied at
             least one field (see `applyResubmitPrefill`) — a requester fixing a rejected/revoked/
             cancelled submission should know the form was pre-populated, not silently discover it. -->
        <el-alert
          v-if="draftRestoreVisible"
          type="info"
          :closable="false"
          class="approval-new__draft-alert"
          data-testid="approval-draft-restore"
        >
          <template #title>
            {{ t.draftRestorePrompt }}
            <el-button size="small" type="primary" data-testid="approval-draft-restore-apply" @click="applyDraftRestore">{{ t.draftRestoreApply }}</el-button>
            <el-button size="small" data-testid="approval-draft-restore-discard" @click="discardDraftRestore">{{ t.draftRestoreDiscard }}</el-button>
          </template>
        </el-alert>
        <el-alert
          v-if="prefillNoticeVisible"
          :title="t.prefillNotice"
          type="info"
          show-icon
          :closable="true"
          class="approval-new__prefill-notice"
          data-testid="approval-prefill-notice"
          @close="prefillNoticeVisible = false"
        />

        <!-- UX B2-07: submit-time flow preview ("会到谁手上、几步") — read-only, derived from the
             loaded template's approvalGraph, so a requester can see the flow BEFORE filling the
             form in. STATIC per the loaded template only: no per-form-value resolution of which
             conditional branch will actually be taken (that live-resolve is the gated B3-05
             enhancement) — a condition/fan-out step honestly renders "按条件进入后续分支"
             (see `summarizeApprovalFlow`) instead of fabricating a guessed path. -->
        <el-card
          v-if="flowPreviewSteps.length > 0"
          class="approval-new__flow-preview"
          shadow="never"
          data-testid="approval-flow-preview"
        >
          <template #header>
            <span class="approval-new__flow-preview-header">{{ t.flow }}</span>
          </template>
          <div class="approval-new__flow-preview-row">
            <span class="approval-new__flow-preview-chip approval-new__flow-preview-chip--requester">
              {{ t.requester }}
            </span>
            <template v-for="step in flowPreviewSteps" :key="step.key">
              <span class="approval-new__flow-preview-arrow">→</span>
              <span
                class="approval-new__flow-preview-chip"
                :class="{ 'approval-new__flow-preview-chip--conditional': step.isConditional }"
                data-testid="approval-flow-preview-step"
              >
                {{ step.name }}
                <span class="approval-new__flow-preview-chip-summary">{{ step.assigneeSummary }}</span>
              </span>
            </template>
          </div>

          <!-- RP-2 (B3-05): live route preview — resolves the ACTUAL path for the values typed so
               far by walking the real create pipeline server-side (read-only). Compute-at-click,
               and any later form edit clears the result so a stale path never misleads. -->
          <div class="approval-new__route-preview" data-testid="approval-route-preview">
            <el-button
              size="small"
              :loading="routePreviewLoading"
              data-testid="approval-route-preview-btn"
              @click="loadRoutePreview"
            >
              {{ t.routePreview }}
            </el-button>
            <div v-if="routePreviewError" class="approval-new__route-preview-error" data-testid="approval-route-preview-error">
              {{ routePreviewError }}
            </div>
            <div v-else-if="routePreview" class="approval-new__flow-preview-row" data-testid="approval-route-preview-row">
              <span class="approval-new__flow-preview-chip approval-new__flow-preview-chip--requester">
                {{ t.requester }}
              </span>
              <template v-for="node in routePreview.route" :key="node.nodeKey">
                <span class="approval-new__flow-preview-arrow">→</span>
                <span
                  class="approval-new__flow-preview-chip"
                  :class="{ 'approval-new__flow-preview-chip--unresolved': !!node.resolveError }"
                  data-testid="approval-route-preview-node"
                >
                  {{ node.nodeLabel }}
                  <span class="approval-new__flow-preview-chip-summary">{{ routePreviewAssigneeSummary(node, isZh) }}</span>
                </span>
              </template>
              <span
                v-if="routePreview.truncated"
                class="approval-new__route-preview-truncated"
                data-testid="approval-route-preview-truncated"
              >
                {{ t.routeTruncated }}
              </span>
              <span v-else-if="routePreview.route.length === 0" class="approval-new__route-preview-truncated">
                {{ t.routeDirectPass }}
              </span>
            </div>
          </div>
        </el-card>

        <!-- Lock-1 §K2 (提交人自选): submit-time chooser. Rendered only when the loaded
             template's graph carries a requester_choice node — an APPROVAL node (K2) or, since
             W1-1d (Lock-3 §1.5 forward row "`requester_choice` (K2) … ADMIT"), a HANDLER node;
             REQUIRED — handleSubmit blocks until every such node has a mode-satisfying choice.
             The picker is scope-filtered server-side (members/role scope → userIds/roleIds params
             on the participant directory search); createApproval re-validates the submitted
             choice fail-closed either way. -->
        <el-card
          v-if="requesterChoiceNodes.length > 0"
          class="approval-new__requester-choice"
          shadow="never"
          data-testid="approval-requester-choice"
        >
          <template #header>
            <span class="approval-new__flow-preview-header">{{ requesterChoiceHeader }}</span>
          </template>
          <el-form label-position="top">
            <el-form-item
              v-for="chooser in requesterChoiceNodes"
              :key="chooser.nodeKey"
              :label="chooserItemLabel(chooser)"
              required
              data-testid="approval-requester-choice-item"
            >
              <el-select
                :model-value="chooser.mode === 'multi' ? (requesterChoices[chooser.nodeKey] ?? []) : (requesterChoices[chooser.nodeKey]?.[0] ?? undefined)"
                :multiple="chooser.mode === 'multi'"
                filterable
                remote
                clearable
                :remote-method="(q: string) => searchChoiceCandidates(chooser, q)"
                :loading="choiceSearchLoading[chooser.nodeKey] === true"
                class="ms-w-100pct"
                :placeholder="chooser.nodeType === 'handler' ? t.chooserHandlerPlaceholder : t.chooserPlaceholder"
                :data-testid="`approval-requester-choice-picker-${chooser.nodeKey}`"
                @update:model-value="(value: string[] | string | null) => setRequesterChoice(chooser, value)"
                @visible-change="(visible: boolean) => visible && searchChoiceCandidates(chooser, '')"
              >
                <el-option
                  v-for="(option, optionIndex) in choiceOptions[chooser.nodeKey] ?? []"
                  :key="option.id"
                  :label="choiceOptionLabel(option, optionIndex)"
                  :value="option.id"
                  :disabled="isChoiceOptionUnidentifiable(chooser, option)"
                />
              </el-select>
            </el-form-item>
          </el-form>
        </el-card>

        <el-divider content-position="left">{{ t.fillForm }}</el-divider>

        <el-form
          ref="formRef"
          :model="formData"
          :rules="formRules"
          label-position="top"
          class="approval-new__form"
        >
          <el-form-item
            v-for="field in visibleFields"
            :key="field.id"
            :label="field.label"
            :prop="field.id"
            :required="field.required"
          >
            <template v-if="field.placeholder" #label>
              {{ field.label }}
              <span class="approval-new__field-hint">{{ field.placeholder }}</span>
            </template>

            <!-- FWB-0 Layer 2 record-link: single-record picker locked to server-pinned sheetId.
                 No free-text record-id entry — value shape is exactly { recordId }. -->
            <div
              v-if="field.type === 'record-link'"
              class="approval-new__record-link"
              data-testid="approval-record-link-field"
            >
              <div class="approval-new__record-link-row">
                <el-input
                  :model-value="recordLinkDisplay(field.id)"
                  readonly
                  :placeholder="t.recordLinkPlaceholder"
                  data-testid="approval-record-link-display"
                />
                <el-button
                  type="primary"
                  plain
                  data-testid="approval-record-link-pick"
                  @click="openRecordLinkPicker(field)"
                >
                  {{ t.pickRecord }}
                </el-button>
                <el-button
                  v-if="formData[field.id]"
                  plain
                  data-testid="approval-record-link-clear"
                  @click="clearRecordLink(field.id)"
                >
                  {{ t.clear }}
                </el-button>
              </div>
            </div>

            <!-- text -->
            <el-input
              v-else-if="field.type === 'text'"
              v-model="formData[field.id]"
              :placeholder="field.placeholder || inputPlaceholder(field.label)"
            />

            <!-- textarea -->
            <el-input
              v-else-if="field.type === 'textarea'"
              v-model="formData[field.id]"
              type="textarea"
              :rows="3"
              :placeholder="field.placeholder || inputPlaceholder(field.label)"
            />

            <!-- number -->
            <el-input-number
              v-else-if="field.type === 'number'"
              v-model="formData[field.id]"
              :placeholder="field.placeholder"
              :disabled="isAutoSummedTotal(field.id)"
              :controls="!isAutoSummedTotal(field.id)"
              v-bind="numberFieldProps(field)"
              class="ms-w-100pct"
            />
            <!-- date: strict YYYY-MM-DD civil string (T4a-E1) -->
            <MsDatePicker
              v-else-if="field.type === 'date'"
              :key="dateWidgetKey(field.id)"
              :model-value="civilDateText(formData[field.id])"
              :placeholder="field.placeholder || selectPlaceholder(field.label)"
              class="ms-w-100pct"
              @update:model-value="assignCivilDate(formData, field.id, $event); recheckFilledDate(field)"
              @invalid="setDateInputInvalid(fieldDateKey(field.id), $event)"
              @vue:unmounted="clearDateInputInvalid(fieldDateKey(field.id))"
            />

            <!-- datetime: minute-granular entry with the form-open time of day (T4a); the stored
                 value is unchanged (a Date, i.e. an ISO instant on the wire) -->
            <ApprovalDateTimeInput
              v-else-if="field.type === 'datetime'"
              :key="dateWidgetKey(field.id)"
              :model-value="formData[field.id]"
              :default-time="datetimeDefaultTime"
              :placeholder="field.placeholder || t.datetimePlaceholder"
              @update:model-value="formData[field.id] = $event; recheckFilledDate(field)"
              @invalid="setDateInputInvalid(fieldDateKey(field.id), $event)"
              @vue:unmounted="clearDateInputInvalid(fieldDateKey(field.id))"
            />

            <!-- Lock-8 L8-B date_range: `{ start, end }` at the field's granularity. Duration stays
                 a read-only projection of those endpoints (OD-L8-8). -->
            <div
              v-else-if="field.type === 'date_range'"
              class="approval-new__date-range"
              data-testid="approval-date-range-field"
            >
              <ApprovalRangeInput
                :key="dateWidgetKey(field.id, String(field.props?.dateType ?? ''))"
                :model-value="formData[field.id]"
                :date-type="field.props?.dateType"
                :start-label="rangeEndpointLabel(field, 'startLabel', t.rangeStart)"
                :end-label="rangeEndpointLabel(field, 'endLabel', t.rangeEnd)"
                @update:model-value="setDateRangeValue(field.id, $event); recheckFilledDate(field)"
                @invalid="setDateInputInvalid(fieldDateKey(field.id), $event)"
                @vue:unmounted="clearDateInputInvalid(fieldDateKey(field.id))"
              />
              <div class="approval-new__date-range-duration" data-testid="approval-date-range-duration">
                <span class="approval-new__date-range-duration-label">{{ dateRangeDurationLabel(field) }}</span>
                <span data-testid="approval-date-range-duration-value">{{ dateRangeDurationDisplay(field) }}</span>
              </div>
            </div>

            <!-- select -->
            <el-select
              v-else-if="field.type === 'select'"
              v-model="formData[field.id]"
              :placeholder="field.placeholder || selectPlaceholder(field.label)"
              class="ms-w-100pct"
            >
              <el-option
                v-for="opt in (field.options || [])"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              />
            </el-select>

            <!-- multi-select -->
            <el-select
              v-else-if="field.type === 'multi-select'"
              v-model="formData[field.id]"
              multiple
              :placeholder="field.placeholder || selectPlaceholder(field.label)"
              class="ms-w-100pct"
            >
              <el-option
                v-for="opt in (field.options || [])"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              />
            </el-select>

            <!-- user (B3-04 D-2: real participant directory picker) -->
            <ApprovalUserPicker
              v-else-if="field.type === 'user'"
              :model-value="userFieldValue(field)"
              :multiple="userSelection(field) === 'multi'"
              :max-selections="userMaxSelections(field)"
              :excluded-user-ids="userExcludedIds(field)"
              :initial-options="userInitialOptions(field)"
              :aria-label="chooseAriaLabel(field.label)"
              :placeholder="field.placeholder || selectPlaceholder(field.label)"
              @update:model-value="formData[field.id] = $event"
              @update:multiple-model-value="formData[field.id] = $event"
            />

            <ApprovalDepartmentPicker
              v-else-if="field.type === 'department'"
              :model-value="departmentFieldValue(field.id)"
              :selection="departmentSelection(field)"
              :display="departmentDisplay(field)"
              :max-selections="departmentMaxSelections(field)"
              :default-mode="departmentDefaultMode(field)"
              :default-department-ids="departmentDefaultIds(field)"
              :aria-label="chooseAriaLabel(field.label)"
              :placeholder="field.placeholder || selectPlaceholder(field.label)"
              @update:model-value="formData[field.id] = $event"
            />

            <!-- detail / sub-form (明细): editable rows × leaf-column cells. `formData[field.id]`
                 is an array of row objects keyed by sub-field id; each cell reuses the matching
                 leaf editor. Respects minRows/maxRows (add disabled at maxRows; remove disabled
                 at minRows). The backend re-validates row count / required / per-cell types. -->
            <div v-else-if="field.type === 'detail'" class="approval-new__detail">
              <el-table
                :data="detailRows(field.id)"
                :row-key="detailRowToken"
                border
                size="small"
                class="approval-new__detail-table"
              >
                <el-table-column
                  v-for="column in (field.columns || [])"
                  :key="column.id"
                  :label="column.label"
                  :prop="column.id"
                >
                  <template #header>
                    {{ column.label }}<span v-if="column.required" class="approval-new__detail-required">*</span>
                  </template>
                  <template #default="{ row }">
                    <!-- per-row sub-field visibility (design-lock §4): a cell whose
                         column.visibilityRule is false for THIS row renders nothing and is pruned
                         from the submit payload by the same evaluation. -->
                    <template v-if="isDetailCellVisible(field, column, row)">
                    <el-input
                      v-if="column.type === 'text'"
                      v-model="row[column.id]"
                      :placeholder="column.placeholder || column.label"
                    />
                    <el-input
                      v-else-if="column.type === 'textarea'"
                      v-model="row[column.id]"
                      type="textarea"
                      :rows="2"
                      :placeholder="column.placeholder || column.label"
                    />
                    <el-input-number
                      v-else-if="column.type === 'number'"
                      v-model="row[column.id]"
                      :controls="false"
                      :disabled="isDetailDerivedColumnReadOnly(field, column, row)"
                      v-bind="numberFieldProps(column)"
                      class="ms-w-100pct"
                    />
                    <MsDatePicker
                      v-else-if="column.type === 'date'"
                      :key="detailWidgetKey(field.id, row, column.id)"
                      :model-value="civilDateText(row[column.id])"
                      :placeholder="column.label"
                      class="ms-w-100pct"
                      @update:model-value="assignCivilDate(row, column.id, $event)"
                      @invalid="setDateInputInvalid(detailDateKey(row, column.id), $event)"
                      @vue:unmounted="clearDateInputInvalid(detailDateKey(row, column.id))"
                    />
                    <ApprovalDateTimeInput
                      v-else-if="column.type === 'datetime'"
                      :key="detailWidgetKey(field.id, row, column.id)"
                      :model-value="row[column.id]"
                      :default-time="datetimeDefaultTime"
                      :placeholder="column.label"
                      @update:model-value="row[column.id] = $event"
                      @invalid="setDateInputInvalid(detailDateKey(row, column.id), $event)"
                      @vue:unmounted="clearDateInputInvalid(detailDateKey(row, column.id))"
                    />
                    <el-select
                      v-else-if="column.type === 'select'"
                      v-model="row[column.id]"
                      :placeholder="column.label"
                      class="ms-w-100pct"
                    >
                      <el-option
                        v-for="opt in (column.options || [])"
                        :key="opt.value"
                        :label="opt.label"
                        :value="opt.value"
                      />
                    </el-select>
                    <el-select
                      v-else-if="column.type === 'multi-select'"
                      v-model="row[column.id]"
                      multiple
                      :placeholder="column.label"
                      class="ms-w-100pct"
                    >
                      <el-option
                        v-for="opt in (column.options || [])"
                        :key="opt.value"
                        :label="opt.label"
                        :value="opt.value"
                      />
                    </el-select>
                    <ApprovalUserPicker
                      v-else-if="column.type === 'user'"
                      :model-value="(row[column.id] as string | string[] | null | undefined) ?? null"
                      :multiple="userSelection(column) === 'multi'"
                      :max-selections="userMaxSelections(column)"
                      :excluded-user-ids="userExcludedIds(column)"
                      :initial-options="userInitialOptions(column, row[column.id])"
                      :aria-label="chooseAriaLabel(column.label)"
                      @update:model-value="row[column.id] = $event"
                      @update:multiple-model-value="row[column.id] = $event"
                    />
                    <el-input v-else v-model="row[column.id]" :placeholder="column.label" />
                    </template>
                  </template>
                </el-table-column>
                <el-table-column :label="t.colActions" width="80" align="center">
                  <template #default="{ $index }">
                    <el-button
                      type="danger"
                      link
                      :disabled="!canRemoveDetailRow(field)"
                      @click="removeDetailRow(field.id, $index)"
                    >
                      {{ t.deleteRow }}
                    </el-button>
                  </template>
                </el-table-column>
                <template #empty>
                  <span class="approval-new__detail-empty">{{ t.detailEmpty }}</span>
                </template>
              </el-table>
              <div class="approval-new__detail-actions">
                <el-button
                  type="primary"
                  plain
                  size="small"
                  :disabled="!canAddDetailRow(field)"
                  @click="addDetailRow(field)"
                >
                  {{ t.addRow }}
                </el-button>
                <span v-if="detailRowsHint(field)" class="approval-new__detail-hint">
                  {{ detailRowsHint(field) }}
                </span>
              </div>
            </div>

            <!-- attachment, flag ON (B3-07 #4195): the REAL uploader — each picked file is
                 client-pre-validated (mirror only; the server re-validates authoritatively) and
                 uploaded to POST /api/approval/attachments; formData[field.id] holds the returned
                 id ARRAY (never a raw File), which the create txn binds atomically (§4.4). -->
            <div
              v-else-if="field.type === 'attachment' && attachmentUploadEnabled"
              class="approval-new__attachment-upload"
              data-testid="approval-attachment-upload"
            >
              <input
                type="file"
                multiple
                accept=".pdf,.jpg,.jpeg,.png,.txt,.csv"
                :data-testid="`approval-attachment-input-${field.id}`"
                :disabled="attachmentUploading"
                @change="onAttachmentPick(field, $event)"
              />
              <ul v-if="attachmentList(field.id).length > 0" class="approval-new__attachment-list">
                <li v-for="item in attachmentList(field.id)" :key="item.id">
                  <span>{{ item.name }}</span>
                  <el-button link type="danger" @click="removeAttachment(field.id, item.id)">{{ t.removeAttachment }}</el-button>
                </li>
              </ul>
              <span class="approval-new__field-hint">{{ t.attachmentHint }}</span>
            </div>

            <!-- attachment, flag OFF: B2-28 honest-disable STOPGAP (byte-identical while
                 APPROVAL_ATTACHMENTS_ENABLED stays OFF — D5/G1; O-8 / F8-1 therefore leaves
                 its text untouched as a named exception of the F8-1 locale guards — the copy is
                 retired with the stopgap itself at rung 4). The previous el-upload
                 (action="#" + auto-upload=false) was fully interactive but never actually uploaded
                 anything: the raw File a user dropped landed in formData, and JSON.stringify-ing that
                 for the request body silently turned it into `{}` — a success toast over
                 quietly-dropped data. An honest disabled placeholder beats a fake uploader. The field
                 label + required marker (rendered by the surrounding el-form-item) stay visible;
                 `formRules` (below) excludes attachment fields so a `required` attachment can never
                 block submission. handleSubmit additionally strips attachment-typed keys defensively
                 flag-OFF (see stripAttachmentFields / buildSubmitFormData). -->
            <div
              v-else-if="field.type === 'attachment'"
              class="approval-new__attachment-disabled"
              data-testid="approval-attachment-disabled"
            >
              附件上传功能即将支持，请先在其他字段中注明附件信息。
            </div>

            <!-- Lock-8 L8-A (approval-lock8-field-vocabulary-20260817.md §1.1, OD-L8-2/OD-L8-3)
                 explanation: display-only. Renders the authored `props.text` body to the
                 requester. No v-model: an explanation collects nothing (A-1), so there is no
                 formData key to bind — WITHOUT this arm, an explanation field would fall through
                 to the plain-text-input fallback below and silently collect a value it must never
                 carry. white-space:pre-wrap preserves authored line breaks without interpreting
                 markup (plain text, never raw HTML). -->
            <div
              v-else-if="field.type === 'explanation'"
              class="approval-new__explanation"
              data-testid="approval-explanation-field"
            >
              {{ (field.props?.text as string) || '' }}
            </div>

            <!-- fallback -->
            <el-input
              v-else
              v-model="formData[field.id]"
              :placeholder="field.placeholder || inputPlaceholder(field.label)"
            />

            <!-- G-B2-16: 大写回显 — under the template-declared amount total (no label guessing),
                 OR (L8-C, §0.4: "re-sites [amountInWords] to a per-field display flag") under a
                 formatted-number field's own `props.uppercaseCny` — additive, neither trigger
                 replaces the other (an old template with no `uppercaseCny` prop keeps behaving
                 exactly as it does today). Keep this outside the field-type v-if chain so earlier
                 branches never fall through twice. -->
            <div
              v-if="field.type === 'number' && (isAutoSummedTotal(field.id) || isAmountWordsField(field)) && amountWordsFor(field)"
              class="approval-new__amount-words"
              data-testid="approval-amount-words"
            >
              {{ t.amountInWords }}{{ amountWordsFor(field) }}
            </div>

            <!-- L8-C: formatted-number display caption (currency prefix / thousands grouping) —
                 PRESENTATION ONLY, the same value the input holds (M10). -->
            <div
              v-if="field.type === 'number' && amountDisplayCaption(field)"
              class="approval-new__amount-display"
              data-testid="approval-amount-display"
            >
              {{ amountDisplayCaption(field) }}
            </div>

            <span v-if="isAutoSummedTotal(field.id)" class="approval-new__field-hint">
              {{ t.autoSummed }}
            </span>
          </el-form-item>

          <el-divider />

          <el-form-item class="approval-new__submit">
            <el-button
              type="primary"
              :loading="approvalStore.loading"
              :disabled="!canWrite"
              @click="handleSubmit"
            >
              {{ t.submit }}
            </el-button>
            <el-button @click="goBack">{{ t.cancel }}</el-button>
          </el-form-item>
        </el-form>
      </div>

      <el-empty v-else-if="!templateStore.loading" :description="t.notFound" />
    </div>

    <!-- FWB-0 Layer 2: dedicated record-link picker (pinned baseId+sheetId; no MetaField fabric). -->
    <ApprovalRecordLinkPicker
      v-if="recordLinkPickerField"
      :visible="recordLinkPickerVisible"
      :base-id="recordLinkPickerBaseId"
      :sheet-id="recordLinkPickerSheetId"
      :current-record-id="recordLinkPickerCurrentId"
      @close="recordLinkPickerVisible = false"
      @confirm="onRecordLinkPicked"
    />
  </PageShell>
</template>

<script setup lang="ts">
import { ref, reactive, computed, nextTick, onMounted, onScopeDispose, watch, toRaw } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { onAuthSessionSwitch, readFormOwnerKey } from '../../composables/authPrincipal'
import { useLocale } from '../../composables/useLocale'
import { NEW_EN, NEW_ZH } from './approvalNewLabels'
import { ElMessage } from 'element-plus'
import type { FormInstance, FormRules } from 'element-plus'
import PageShell from '../../components/layout/PageShell.vue'
import PageHeader from '../../components/layout/PageHeader.vue'
import StatusTag from '../../components/status/StatusTag.vue'
import type {
  ApprovalAssigneeSource,
  FormField,
  FormSchema,
  RequesterChoiceAssigneeSource,
} from '../../types/approval'
import { useApprovalStore } from '../../approvals/store'
import { useApprovalTemplateStore } from '../../approvals/templateStore'
import { useApprovalPermissions } from '../../approvals/permissions'
import { getVisibleFormFields } from '../../approvals/fieldVisibility'
import { recordRecentTemplate } from '../../approvals/recentTemplates'
import { useAuth } from '../../composables/useAuth'
import { useAutoSumTotal } from '../../approvals/useAutoSumTotal'
import { isRowDerivationActive } from '../../approvals/lineDerivation'
import {
  numberFieldProps,
  amountDisplayProps,
  isAmountWordsField,
  formatAmountDisplay,
  roundToFieldScale,
} from '../../approvals/numberFieldProps'
import { amountToChineseWords } from '../../approvals/amountInWords'
import { numberFieldScale } from '../../approvals/amountAutoSum'
import { formSchemaSignature } from '../../approvals/formDraft'
// P3-3: draft STORAGE moved server-side (cross-device + drafts inbox); the signature function
// above (schema-drift guard) is unchanged and still computed client-side by the caller.
import { clearFormDraftServer, loadFormDraftServer, saveFormDraftServer } from '../../approvals/serverFormDraft'
import ApprovalUserPicker from '../../approvals/components/ApprovalUserPicker.vue'
import ApprovalDepartmentPicker, {
  type ApprovalDepartmentValue,
} from '../../approvals/components/ApprovalDepartmentPicker.vue'
import {
  createEmptyDetailRow,
  isDetailCellVisible,
  pruneHiddenFormDataWithDetail,
  validateDetailRows,
} from '../../approvals/detailField'
import { summarizeApprovalFlow, type ApprovalFlowStep } from '../../approvals/graphSummary'
import {
  previewApprovalRoute,
  searchApprovalDirectoryUsers,
  type ApprovalDirectoryUser,
  type ApprovalRoutePreview,
} from '../../approvals/api'
import { routePreviewAssigneeSummary } from '../../approvals/routePreviewSummary'
import { createRoutePreviewController } from '../../approvals/routePreviewController'
import { getApproval } from '../../approvals/api'
import { prefillFromSnapshot } from '../../approvals/prefillFromSnapshot'
import {
  formatRecordLinkDisplay,
  parseRecordLinkValue,
  recordLinkBaseId,
  recordLinkSheetId,
} from '../../approvals/recordLinkField'
import ApprovalRecordLinkPicker from '../../approvals/components/ApprovalRecordLinkPicker.vue'
import ApprovalDateTimeInput from '../../approvals/components/ApprovalDateTimeInput.vue'
import ApprovalRangeInput from '../../approvals/components/ApprovalRangeInput.vue'
import MsDatePicker from '../../shared/date/MsDatePicker.vue'
import {
  computeDateRangeDurationText,
  isDateRangeEndpointValid,
  omitEmptyDateRanges,
} from '../../approvals/dateRangeField'
import { approvalDatetimeDefaultTime } from '../../approvals/datePickerFormat'
import {
  deleteApprovalAttachment,
  fetchApprovalAttachmentRefs,
  preValidateAttachments,
  uploadApprovalAttachmentsAtomic,
} from '../../approvals/attachmentUpload'
import { collectAttachmentRefIds, dropStaleAttachmentRefs } from '../../approvals/attachmentRefs'
import { useFeatureFlags } from '../../stores/featureFlags'
import { ensureUserNamesResolved, resolvedUserNames } from '../../approvals/directoryResolve'

const route = useRoute()
const editorTemplateId = route.params.templateId as string
const router = useRouter()
// O-8 / F8-1: this view follows the shell locale (module-scope `useLocale()` singleton); its own
// copy lives in approvalNewLabels.ts, interpolated copy is an `isZh.value ? … : …` pair below.
const { isZh } = useLocale()
const t = computed(() => (isZh.value ? NEW_ZH : NEW_EN))
// T4a: datetime inputs use the time this form was opened, to the minute.
const datetimeDefaultTime = approvalDatetimeDefaultTime()

function inputPlaceholder(label: string): string {
  return isZh.value ? `请输入${label}` : `Enter ${label}`
}

function selectPlaceholder(label: string): string {
  return isZh.value ? `请选择${label}` : `Select ${label}`
}

function chooseAriaLabel(label: string): string {
  return isZh.value ? `选择${label}` : `Choose ${label}`
}

function requiredMessage(label: string): string {
  return isZh.value ? `请填写${label}` : `${label} is required`
}
const approvalStore = useApprovalStore()
const templateStore = useApprovalTemplateStore()
const { canWrite } = useApprovalPermissions()

const formRef = ref<FormInstance>()
const formData = reactive<Record<string, unknown>>({})
// FWB-0 Layer 2 record-link picker state (single-record; value shape { recordId }).
const recordLinkPickerVisible = ref(false)
const recordLinkPickerField = ref<FormField | null>(null)
// Human labels keyed by field id (NOT recordId): two record-link fields may pin different
// sheets and still share the same record id with different display names. Keying by recordId
// alone overwrites the first field's label when the second is selected.
const recordLinkLabels = reactive<Record<string, string>>({})

// B3-07 (#4195): attachment upload — flag-gated swap of the B2-28 placeholder. formData[field.id]
// holds the uploaded id ARRAY (the §4.4 bind contract); the display names live here only.
const { features: productFeatures } = useFeatureFlags()
const attachmentUploadEnabled = computed(() => productFeatures.value.approvalAttachments === true)
const uploadedAttachments = reactive<Record<string, Array<{ id: string; name: string }>>>({})
const attachmentUploading = ref(false)

function departmentFieldValue(fieldId: string): ApprovalDepartmentValue[] {
  const value = formData[fieldId]
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const record = entry as Record<string, unknown>
    if (typeof record.id !== 'string' || !record.id) return []
    return [{
      id: record.id,
      ...(typeof record.name === 'string' ? { name: record.name } : {}),
      ...(typeof record.fullPath === 'string' ? { fullPath: record.fullPath } : {}),
    }]
  })
}

function departmentSelection(field: FormField): 'single' | 'multi' {
  return field.props?.selection === 'multi' ? 'multi' : 'single'
}

function departmentDisplay(field: FormField): 'leaf_only' | 'full_path' {
  return field.props?.display === 'full_path' ? 'full_path' : 'leaf_only'
}

function departmentMaxSelections(field: FormField): number | undefined {
  return typeof field.props?.maxSelections === 'number' ? field.props.maxSelections : undefined
}

function departmentDefaultMode(field: FormField): 'requester_department' | 'designated' | undefined {
  return field.props?.defaultMode === 'requester_department' || field.props?.defaultMode === 'designated'
    ? field.props.defaultMode
    : undefined
}

function departmentDefaultIds(field: FormField): string[] {
  return Array.isArray(field.props?.defaultDepartmentIds)
    ? field.props.defaultDepartmentIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : []
}

function userSelection(field: FormField): 'single' | 'multi' {
  return field.props?.selection === 'multi' ? 'multi' : 'single'
}

function userMaxSelections(field: FormField): number | undefined {
  return typeof field.props?.maxSelections === 'number' ? field.props.maxSelections : undefined
}

function userAllowSelf(field: FormField): boolean {
  return field.props?.allowSelf === true
}

function userDefaultIds(field: FormField): string[] {
  return Array.isArray(field.props?.defaultUserIds)
    ? field.props.defaultUserIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : []
}

function userExcludedIds(field: FormField): string[] {
  return !userAllowSelf(field) && draftUserId.value ? [draftUserId.value] : []
}

function userFieldValue(field: FormField): string | string[] | null {
  const value = formData[field.id]
  if (userSelection(field) === 'multi') {
    return Array.isArray(value)
      ? value.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : []
  }
  return typeof value === 'string' && value.length > 0 ? value : null
}

function userInitialOptions(
  field: FormField,
  sourceValue: unknown = formData[field.id],
): ApprovalDirectoryUser[] {
  const ids = Array.isArray(sourceValue)
    ? sourceValue.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : typeof sourceValue === 'string' && sourceValue.length > 0 ? [sourceValue] : []
  return ids.map((id) => ({ id, name: resolvedUserNames[id] ?? '', email: '' }))
}

function collectSelectedUserIds(): string[] {
  if (!template.value) return []
  const ids: string[] = []
  for (const field of template.value.formSchema.fields) {
    if (field.type === 'user') {
      ids.push(...userInitialOptions(field).map((option) => option.id))
      continue
    }
    if (field.type !== 'detail' || !Array.isArray(formData[field.id])) continue
    for (const row of formData[field.id] as Array<Record<string, unknown>>) {
      for (const column of field.columns ?? []) {
        if (column.type === 'user') {
          ids.push(...userInitialOptions(column, row[column.id]).map((option) => option.id))
        }
      }
    }
  }
  return [...new Set(ids)]
}

function initialUserFieldValue(field: FormField, requesterId: string | null): string | string[] | undefined {
  const multi = userSelection(field) === 'multi'
  if (field.props?.defaultMode === 'requester' && requesterId) {
    return multi ? [requesterId] : requesterId
  }
  if (field.props?.defaultMode === 'designated') {
    const defaults = userDefaultIds(field)
    return multi ? defaults : defaults[0]
  }
  return multi ? [] : undefined
}

function attachmentList(fieldId: string): Array<{ id: string; name: string }> {
  return uploadedAttachments[fieldId] ?? []
}

function syncAttachmentFormValue(fieldId: string): void {
  formData[fieldId] = attachmentList(fieldId).map((item) => item.id)
}

async function onAttachmentPick(field: FormField, event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const picked = Array.from(input.files ?? [])
  input.value = '' // allow re-picking the same file after a reject/remove
  if (picked.length === 0) return
  const templateId = route.params.templateId as string
  const current = attachmentList(field.id)
  if (current.length + picked.length > 10) {
    ElMessage.error(t.value.attachmentTooMany)
    return
  }
  // client mirror of the ratified caps/allowlist — the server re-validates authoritatively (422).
  const rejects = preValidateAttachments(picked.map((f) => ({ name: f.name, type: f.type, size: f.size })))
  if (rejects.length > 0) {
    ElMessage.error(isZh.value ? `附件被拒绝（${rejects[0].code}）` : `Attachment rejected (${rejects[0].code})`)
    return
  }
  attachmentUploading.value = true
  try {
    // Atomic multi-file selection: if a later authoritative server upload fails, successful
    // uploads from THIS pick are compensated (DELETE) so the draft gains zero live/bindable refs
    // from a refused selection. DELETE soft-deletes + enqueues a durable purge intent; physical
    // blob deletion is eventual (GC worker). Files already staged from a prior pick stay untouched.
    const uploaded = await uploadApprovalAttachmentsAtomic(picked, templateId, field.id)
    const list = uploadedAttachments[field.id] ?? (uploadedAttachments[field.id] = [])
    for (let i = 0; i < uploaded.length; i += 1) {
      list.push({ id: uploaded[i].id, name: picked[i].name })
    }
    syncAttachmentFormValue(field.id)
  } catch (error) {
    // values-free code from the client mirror / server reject — never file contents or paths.
    ElMessage.error(error instanceof Error ? error.message : t.value.attachmentUploadFailed)
  } finally {
    attachmentUploading.value = false
  }
}

/**
 * §4.3 removal. The server-side DELETE is the load-bearing half: it soft-deletes the staged row and
 * enqueues the durable blob-purge intent, so a removed file's blob is actually reclaimed instead of
 * lingering until the 7-day unbound TTL. Dropping the id from `formData` alone would leave the blob
 * (and its row) live and orphaned — a client-only removal is not a removal.
 *
 * Ordering: the server call comes FIRST and the local drop happens only after it resolves. On failure
 * the id STAYS in the list — a UI that showed the file as removed while it is still bound-able would
 * be lying, and the user could not retry. `deleteApprovalAttachment` treats the values-free 404 as
 * success (see its doc comment), so the only thing that keeps the entry is a genuine failure.
 */
async function removeAttachment(fieldId: string, attachmentId: string): Promise<void> {
  const list = uploadedAttachments[fieldId]
  if (!list) return
  try {
    await deleteApprovalAttachment(attachmentId)
  } catch {
    ElMessage.error(t.value.attachmentRemoveFailed)
    return
  }
  const index = list.findIndex((item) => item.id === attachmentId)
  if (index >= 0) list.splice(index, 1)
  syncAttachmentFormValue(fieldId)
}
// UX B2-13 (再次提交): true once a `?fromInstance=` prefill actually applied at least one field —
// see `applyResubmitPrefill` below. Drives the "已从上一次申请预填" notice.
const prefillNoticeVisible = ref(false)

// G-B2-14 / P3-3: server-backed draft autosave/restore (per user+template; storage lives in
// `approval_form_drafts`, one row per (user, template) — the FE-visible shape is identical to the
// former localStorage era, only the medium moved). The machinery arms only once the template, the
// user id, AND (P3-3) the initial restore fetch have all settled — a resubmit-prefill (B2-13)
// takes precedence and skips the restore offer entirely. `draftUserId` is also used elsewhere in
// this file (selected-user defaults, :800/:1706) — kept as-is; the draft calls below no longer
// need it themselves (the server derives the acting user from the auth token), only `templateId`.
const draftUserId = ref<string | null>(null)
const draftRestoreVisible = ref(false)
const pendingDraft = ref<Record<string, unknown> | null>(null)
let draftSaveTimer: ReturnType<typeof setTimeout> | null = null
let draftArmed = false
const viewOwner = readFormOwnerKey()
let sessionRetired = false

function approvalSessionCurrent(): boolean {
  return !sessionRetired && viewOwner !== 'invalid' && readFormOwnerKey() === viewOwner
}
// P3-3 FIX C (gate2 P3-D): the debounced SAVE this timer schedules is fire-and-forget
// (`void saveFormDraftServer(...)`) — cancelling the TIMER (FIX 8, below) only stops a save that
// has not been ISSUED yet. Once the timer fires, the HTTP request is in flight and clearing the
// timer does nothing for it. `draftSaveInFlight` tracks that in-flight request's promise so a
// later CLEAR (submit/discard) can wait for it to settle FIRST — see the submit handler below for
// why this, and not a `res.ok`/abort-based approach, is what actually closes the race.
//
// FIX (this round, reviewer-found): the FIRST version of this fix let `scheduleDraftSave` simply
// OVERWRITE this slot with each new save's own promise — a single slot, not a queue. That is only
// correct while at most one save is ever outstanding, but two CAN be outstanding at once (the user
// types again 800ms later while the first save's HTTP request is still on the wire). If the LATER
// save's promise settles BEFORE the earlier one, the old `.finally` (keyed on
// `draftSaveInFlight === <this call's own promise>`) nulled the slot while the earlier save was
// still unsettled — a quiescing caller reading the slot at that instant saw "nothing in flight"
// and issued its CLEAR immediately, and if the earlier save's transaction then committed AFTER
// that CLEAR's DELETE had already committed, its INSERT resurrected the draft. Same resurrection
// shape FIX C below closes for "one save in flight"; this is that same window reached through a
// SECOND, later-issued save completing first, not through a rejected/late network response —
// reproduced with an in-memory probe of the extracted save/clear helpers.
//
// This slot is now the TAIL of a promise CHAIN scoped to THIS COMPONENT INSTANCE, not a single
// overwritten promise — see `scheduleDraftSave` below: each new save is chained onto whatever this
// slot currently holds, so (a) saves issued from this instance run in the order they were
// scheduled (a later save's fetch is not even issued until the earlier one has settled) and (b)
// this slot always names the chain's current tail, so any quiescing caller reading it is always
// waiting on the true tail, never a promise a later save has already superseded and nulled out
// from under it. `cancelPendingDraftSaveThenClear` needed NO change for this — it already just
// reads whatever is in this slot, and this slot is now always correct.
//
// Scope, precisely: NOT per-(user,template) — `currentDraftTemplateId()` is re-read independently
// at each call site (this timer's own callback, and `cancelPendingDraftSaveThenClear`), so if this
// instance were ever reused across a templateId change (the router-view key is the path plus an
// identity epoch, so an account or organization switch remounts, but a same-session permission
// refresh does not), a save queued for the OLD template would chain ahead of
// one for the NEW template. That is a latency artifact, not a resurrection risk: every save/clear
// still carries its OWN correct templateId captured at ITS OWN call time, so the wrong-order
// effect is "the newer template's autosave is delayed," never "data lands under the wrong row."
//
// Chaining relies on `saveFormDraftServer` never rejecting (its own `try { … } catch {}` body in
// serverFormDraft.ts) — a link that rejected would skip every save queued behind it. One accepted,
// deliberate consequence: a slow save now makes later debounced saves QUEUE behind it in order
// rather than fire independently of it — the most recently typed content still wins once the
// chain drains, just later than before.
let draftSaveInFlight: Promise<void> | null = null

function currentDraftTemplateId(): string | null {
  const templateId = route.params.templateId as string
  if (!templateId || templateId !== editorTemplateId || !template.value) return null
  return templateId
}

/** P3-3: now async (a network round-trip, not a synchronous storage.getItem). Callers MUST await
 *  this before arming `draftArmed` — see onMounted below — otherwise the 800ms autosave watcher
 *  could fire (and clobber this restore, or be clobbered by it) while the GET is still in flight. */
async function offerDraftRestore(): Promise<void> {
  if (!approvalSessionCurrent()) return
  const templateId = currentDraftTemplateId()
  if (!templateId || !template.value) return
  const draft = await loadFormDraftServer(templateId, formSchemaSignature(template.value.formSchema))
  if (!approvalSessionCurrent() || currentDraftTemplateId() !== templateId) return
  if (!draft) return
  pendingDraft.value = draft
  draftRestoreVisible.value = true
}

/**
 * G13 / O2 — **stale attachment-reference detection on draft restore.**
 *
 * With the flag ON a draft persists its staged attachment ids (below), and those ids point at rows the
 * 7-day unbound-retention GC may have swept in the meantime. Restoring them unmodified would carry a
 * DANGLING id into the create, where the §4.4 bind fails the WHOLE submission closed — with nothing
 * the user can act on. So the restore asks the server which of the draft's ids are still live (an
 * uploader-scoped check that discloses nothing) and drops the rest, telling the user their staged
 * files expired. Never silently kept as a dangling id; never resolved to a deleted blob.
 *
 * Fail-closed on a failed check: if the server cannot be reached we drop EVERY attachment ref rather
 * than restore ids we could not confirm — an unverified ref is exactly the dangling-ref case this
 * gate exists to prevent, and re-picking a file is cheap next to a rejected submission.
 */
async function applyDraftRestore(): Promise<void> {
  if (!approvalSessionCurrent()) return
  const draft = pendingDraft.value
  pendingDraft.value = null
  draftRestoreVisible.value = false
  if (!draft) return
  const schema = template.value?.formSchema ?? null
  if (!attachmentUploadEnabled.value || !schema) {
    // Flag OFF: drafts never carried attachment ids in the first place (B2-28 strip) — restore as-is.
    Object.assign(formData, draft)
    return
  }
  const refIds = collectAttachmentRefIds(schema, draft)
  if (refIds.length === 0) {
    Object.assign(formData, draft)
    return
  }
  let staleIds: string[] = refIds
  let liveByIdName = new Map<string, string>()
  try {
    const refs = await fetchApprovalAttachmentRefs(refIds)
    staleIds = refs.filter((ref) => ref.stale !== false).map((ref) => ref.id)
    liveByIdName = new Map(
      refs.filter((ref) => ref.stale === false).map((ref) => [ref.id, ref.fileName ?? ref.id]),
    )
  } catch {
    // fail-closed: unverifiable ⇒ treat every ref as stale (staleIds already = every ref id).
    liveByIdName = new Map()
  }
  if (!approvalSessionCurrent()) return
  const scan = dropStaleAttachmentRefs(schema, draft, staleIds)
  Object.assign(formData, scan.data)
  // Rebuild the uploader's display list from what the SERVER confirmed live — never from the draft's
  // own remembered names, which could disagree with the row the id actually resolves to now.
  for (const field of schema.fields ?? []) {
    if (field.type !== 'attachment') continue
    const kept = Array.isArray(scan.data[field.id]) ? (scan.data[field.id] as string[]) : []
    uploadedAttachments[field.id] = kept.map((id) => ({ id, name: liveByIdName.get(id) ?? id }))
  }
  if (scan.staleIds.length > 0) {
    ElMessage.warning(isZh.value
      ? `${scan.staleIds.length} 个暂存附件已过期，已从草稿中移除，请重新上传`
      : `${scan.staleIds.length} staged attachment(s) expired and were removed from the draft. Upload them again.`)
  }
}

/** P3-3 FIX C (gate2 P3-D) — the "quiesce then clear" sequence, factored out so the submit path and
 *  the discard-restore path cannot drift onto different behavior again (which is exactly how
 *  `discardDraftRestore` missed this fix the first time — gate2 P3-D residual #1). See the submit
 *  call site's own comment (below) for the full race/residual/rejected-alternatives writeup this
 *  sequence closes; this function IS that sequence: cancel the pending debounce timer (a save that
 *  has not been ISSUED yet must never fire after the clear) and defer the CLEAR itself until any
 *  already-IN-FLIGHT save (issued, HTTP request already sent) settles — because a save whose fetch
 *  RESOLVES via a real response can only do so after its own server-side transaction has already
 *  committed or rolled back, so once that promise settles there is no window left for this CLEAR to
 *  land first.
 *
 *  Deliberately does NOT touch `draftArmed` — that is each CALL SITE's own decision, not shared.
 *  `handleSubmit` sets `draftArmed = false` at its own call site because the component is about to
 *  navigate away and never needs to autosave again; `discardDraftRestore` must NOT do that — it
 *  runs early in this component's lifecycle (right after mount, before the user has necessarily
 *  typed anything), and the user is expected to keep filling out THIS SAME form afterward. Sharing
 *  a permanent disarm here would silently kill autosave for the rest of the session on every
 *  discard — a session-wide, common-path regression, not a narrow one (unlike the submit call
 *  site's own version of this hazard — see that site's comment).
 *
 *  Fire-and-forget from the CALLER's point of view — neither `saveFormDraftServer` nor
 *  `clearFormDraftServer` ever throws, and nothing here needs to block the caller on a network
 *  round-trip. */
function cancelPendingDraftSaveThenClear(templateId: string | null): void {
  if (draftSaveTimer) {
    clearTimeout(draftSaveTimer)
    draftSaveTimer = null
  }
  const pendingSave = draftSaveInFlight
  if (templateId && approvalSessionCurrent()) {
    void (pendingSave ?? Promise.resolve()).finally(() => {
      if (!approvalSessionCurrent()) return
      void clearFormDraftServer(templateId)
    })
  }
}

function discardDraftRestore(): void {
  const templateId = currentDraftTemplateId()
  cancelPendingDraftSaveThenClear(templateId)
  pendingDraft.value = null
  draftRestoreVisible.value = false
}

function freezeDraftValue(value: unknown): unknown {
  if (value instanceof Date) return new Date(value.getTime())
  if (Array.isArray(value)) return value.map((entry) => freezeDraftValue(entry))
  if (value && typeof value === 'object') {
    const source = toRaw(value) as Record<string, unknown>
    const copy: Record<string, unknown> = {}
    for (const key of Object.keys(source)) copy[key] = freezeDraftValue(source[key])
    return copy
  }
  return value
}

function freezeDraftSnapshot(data: Record<string, unknown>): Record<string, unknown> {
  return freezeDraftValue(data) as Record<string, unknown>
}

function scheduleDraftSave(): void {
  if (!draftArmed || !approvalSessionCurrent()) return
  if (draftSaveTimer) clearTimeout(draftSaveTimer)
  const scheduledTemplateId = currentDraftTemplateId()
  if (!scheduledTemplateId || !template.value) {
    draftSaveTimer = null
    return
  }
  const scheduledSignature = formSchemaSignature(template.value.formSchema)
  draftSaveTimer = setTimeout(() => {
    draftSaveTimer = null
    if (!approvalSessionCurrent()) return
    const templateId = currentDraftTemplateId()
    if (
      !templateId
      || !template.value
      || templateId !== scheduledTemplateId
      || formSchemaSignature(template.value.formSchema) !== scheduledSignature
    ) return
    // Flag ON (#4195 G13): attachment ids ARE persisted in the draft, because the restore path now
    // detects stale refs (`applyDraftRestore` above) — a draft that outlives the 7-day unbound GC has
    // its swept ids dropped and surfaced at restore instead of being carried into a submission. Flag
    // OFF keeps the B2-28 strip byte-identical (there is no uploader, so an attachment key in a draft
    // could only be junk).
    const savable = withoutUnfinishedDates()
    const data = freezeDraftSnapshot(attachmentUploadEnabled.value
      ? savable
      : stripAttachmentFields(template.value.formSchema, savable))
    // Snapshotted NOW, at debounce-fire time — same timing as `data` above, and as the whole
    // pre-fix synchronous call — even though the actual network call below may not run until
    // later (chained behind an earlier unsettled save). Reading `template.value` again from
    // inside the (possibly much later) `.then()` callback instead would let a template swap that
    // happens while this save is queued silently change what gets persisted.
    const schemaSignature = formSchemaSignature(template.value.formSchema)
    // Fire-and-forget from THIS call site's point of view — saveFormDraftServer never throws, and
    // the 800ms debounce already keeps this off the hot path, so nothing here needs to await the
    // network round-trip. The promise itself IS retained (`draftSaveInFlight`), though: it is the
    // only way a later submit/discard-triggered CLEAR can tell "a save I already issued has not
    // settled yet" and wait for it — see FIX C above and the submit handler below.
    //
    // Chained onto the EXISTING slot, not assigned over it (this round's fix — see the slot's own
    // declaration comment above for the reverse-completion-order window this closes, and for this
    // slot's exact scope): the actual `saveFormDraftServer` call is deferred inside the `.then()`,
    // so if an earlier save from this instance is still unsettled, this one is not even ISSUED
    // until that earlier one settles — saves from this instance always run in issue order, and
    // this slot always names the chain's current TAIL, never a stale link a later save has already
    // superseded.
    const tail: Promise<void> = (draftSaveInFlight ?? Promise.resolve()).then(() => {
      if (!approvalSessionCurrent()) return undefined
      if (
        currentDraftTemplateId() !== templateId
        || !template.value
        || formSchemaSignature(template.value.formSchema) !== schemaSignature
      ) return undefined
      return saveFormDraftServer(templateId, schemaSignature, data)
    })
    draftSaveInFlight = tail
    void tail.finally(() => {
      if (draftSaveInFlight === tail) draftSaveInFlight = null
    })
  }, 800)
}

watch(formData, scheduleDraftSave, { deep: true })
watch(formData, () => ensureUserNamesResolved(collectSelectedUserIds()), { deep: true })
// UX B2-13: folded into the SAME `v-loading` overlay as the template/submit loads (below) so the
// form can't be interacted with — and submitted un-prefilled — during the brief window between
// the template finishing its own load and the source-instance prefill fetch resolving.
const prefillLoading = ref(false)
// A cached template can have the right id but belong to the previous account.
const templateLoaded = ref(false)
const template = computed(() => {
  const active = templateStore.activeTemplate
  return templateLoaded.value && active?.id === editorTemplateId ? active : null
})

async function loadEditorTemplate(): Promise<void> {
  await templateStore.loadTemplate(editorTemplateId)
  templateLoaded.value = approvalSessionCurrent() && !templateStore.error
    && templateStore.activeTemplate?.id === editorTemplateId
}

const visibleFields = computed(() => {
  if (!template.value) return []
  return getVisibleFormFields(template.value.formSchema, formData)
})
const visibleFieldIds = computed(() => visibleFields.value.map((field) => field.id))

// UX B2-07: submit-time flow preview ("审批流程") — STATIC per the loaded template (walks the
// whole graph from `start`; no per-form-value branch resolution, see the template comment above).
const flowPreviewSteps = computed<ApprovalFlowStep[]>(() => {
  const graph = template.value?.approvalGraph
  if (!graph) return []
  return summarizeApprovalFlow(graph, template.value?.formSchema ?? null, isZh.value)
})

// ---------------------------------------------------------------------------
// Lock-1 §K2 (提交人自选) — submit-time approver chooser state.
// ---------------------------------------------------------------------------
interface RequesterChoiceChooser {
  nodeKey: string
  nodeName: string
  // W1-1d: the carrying node's type drives the 审批人 / 办理人 wording only — the payload shape,
  // the per-node key and the server-side validation are identical for both node types.
  nodeType: 'approval' | 'handler'
  mode: 'single' | 'multi'
  scope: RequesterChoiceAssigneeSource['scope']
}

// One chooser row per approval OR handler node whose sources include a requester_choice entry
// (the FIRST such source drives the UI; the server validates the submitted choice against EVERY
// requester_choice source on the node, so the UI can never under-constrain the create). Handler
// nodes since W1-1d — Lock-3 §1.5's forward row ("`requester_choice` (K2) … ADMIT" on a handler):
// the backend collector keys a handler's choice under its node key and REQUIRES it at create
// (422 APPROVAL_REQUESTER_CHOICE_REQUIRED), so a submit page that skipped handler nodes would
// leave the requester unable to satisfy the node at all.
const requesterChoiceNodes = computed<RequesterChoiceChooser[]>(() => {
  const graph = template.value?.approvalGraph
  if (!graph) return []
  const choosers: RequesterChoiceChooser[] = []
  for (const node of graph.nodes) {
    if (node.type !== 'approval' && node.type !== 'handler') continue
    const sources = (node.config as { assigneeSources?: ApprovalAssigneeSource[] }).assigneeSources
    if (!Array.isArray(sources)) continue
    const source = sources.find(
      (entry): entry is RequesterChoiceAssigneeSource => !!entry && entry.kind === 'requester_choice',
    )
    if (source) {
      choosers.push({
        nodeKey: node.key,
        nodeName: (node.name && node.name.trim()) || node.key,
        nodeType: node.type,
        mode: source.mode,
        scope: source.scope,
      })
    }
  }
  return choosers
})

// W1-1d: the chooser card's header names the role(s) the requester is choosing — 审批人 for
// approval nodes, 办理人 for handler nodes, both when the route carries both kinds of chooser.
const requesterChoiceHeader = computed<string>(() => {
  const hasApproval = requesterChoiceNodes.value.some((chooser) => chooser.nodeType === 'approval')
  const hasHandler = requesterChoiceNodes.value.some((chooser) => chooser.nodeType === 'handler')
  if (hasApproval && hasHandler) return t.value.chooseApproverAndHandler
  if (hasHandler) return t.value.chooseHandler
  return t.value.chooseApprover
})

const requesterChoices = reactive<Record<string, string[]>>({})
const choiceOptions = reactive<Record<string, ApprovalDirectoryUser[]>>({})
const choiceSearchLoading = reactive<Record<string, boolean>>({})
// member-display-identity (2026-08-19; requester-choice raw-id-render fix; stale-cache fix
// 2026-08-21): nodeKey -> id -> real name, kept in sync with the FRESHEST search response for
// that id (`searchChoiceCandidates` below) — a name is written when the latest page confirms one,
// and DELETED the moment the latest page for that id comes back blank/absent (a directory record
// can be renamed to blank, anonymized, or deactivated between two searches; the freshest answer
// must win, never an earlier append). Accumulating confirmed names ACROSS pages (rather than
// replacing the whole map per page) is what lets a candidate picked from an EARLIER search page
// stay identifiable at submit time even after a LATER search's result page doesn't happen to
// re-include that id at all — the deletion above only fires when that id IS present in a later
// page with a blank name, never merely because a later page omits it. This is the single source of
// truth `isChoiceOptionUnidentifiable` and the submit-time gate below both read.
const choiceConfirmedNames = reactive<Record<string, Record<string, string>>>({})
// Per-node request epoch (2026-08-21, mirrors routePreviewController.ts's race-guard): a search
// fired by an EARLIER focus/keystroke can resolve AFTER a LATER one if the network reorders
// responses. Only the response whose captured generation still matches the node's CURRENT
// generation may write `choiceOptions`/`choiceConfirmedNames` — an out-of-order resolution is
// discarded outright rather than silently clobbering a newer, already-rendered result page. Not
// `reactive`: purely an internal ordering token, never read by a template or computed.
const choiceSearchGeneration: Record<string, number> = {}

function chooserScopeLabel(chooser: RequesterChoiceChooser): string {
  if (chooser.scope.type === 'members') return t.value.scopeMembers
  if (chooser.scope.type === 'role') return t.value.scopeRole
  return t.value.scopeCompany
}

function chooserItemLabel(chooser: RequesterChoiceChooser): string {
  const mode = chooser.mode === 'multi' ? t.value.chooserMulti : t.value.chooserSingle
  // W1-1d: a handler row is tagged 办理人 so a requester can tell it from an approver row when a
  // route carries both (the header alone cannot say which row is which).
  const roleTag = chooser.nodeType === 'handler' ? `${t.value.chooserHandlerTag} · ` : ''
  return isZh.value
    ? `${chooser.nodeName}（${roleTag}${mode} · ${chooserScopeLabel(chooser)}）`
    : `${chooser.nodeName} (${roleTag}${mode} · ${chooserScopeLabel(chooser)})`
}

// raw-id-render fix (2026-08-19): SAME contract as ApprovalUserPicker.vue's `optionLabel` — a
// blank/unresolved directory name falls back to a values-free, per-list ordinal ("成员 N"), NEVER
// the raw directory id. Previously this fell back to `option.id`, which a requester (not just an
// admin) would see whenever a scope-matched candidate's directory record has no name — the
// primary site this fix closes (census class: requester-facing SELECT leak).
function choiceOptionLabel(option: ApprovalDirectoryUser, index: number): string {
  const primary = option.name?.trim() || (isZh.value ? `成员 ${index + 1}` : `Member ${index + 1}`)
  const email = option.email?.trim()
  return email ? `${primary} · ${email}` : primary
}

// Same GOAL as ApprovalUserPicker.vue's `isUnidentifiable` (a candidate with no resolvable name
// must be UNSELECTABLE, never merely relabelled, so a requester can never hand approval authority
// to an account they cannot identify by name) but NO LONGER the same shape as of the 2026-08-21
// stale-cache fix -- this now reads `choiceConfirmedNames` (the freshest-wins record) rather than
// the CURRENT render page's `option.name` directly, and there is deliberately NO "currently-
// selected ids are exempt" special case any more. That exemption (which ApprovalUserPicker.vue
// still has, unchanged by this PR: `if (option.id === props.modelValue) return false`) was
// checking `option.name` against the page the option happens to be rendered from, which is
// exactly the site a stale/renamed-to-blank directory record slipped through here: the id was
// selected while an EARLIER page still confirmed a real name, a LATER page then re-confirmed it
// blank (deleting the entry above), and the exemption kept the now-unconfirmed option enabled
// anyway. Reading `choiceConfirmedNames` alone already preserves the one property the exemption
// existed for -- a selection confirmed on an earlier page stays selectable even when a later
// page's results don't happen to re-include that id at all -- without ever re-enabling an id the
// freshest page has actively retracted.
//
// SIBLING NOT FIXED HERE (2026-08-21 audit, out of this PR's scope): ApprovalUserPicker.vue keeps
// its `modelValue`-exemption AND has no `choiceConfirmedNames`-style freshest-wins record --
// `fetchedOptions` is replaced wholesale per search rather than accumulated, so a re-search that
// returns the CURRENTLY-selected id with a newly-blank name would hit the same exemption shape
// this fix removed. Whether that is exploitable end-to-end depends on whether its 4 consuming
// flows (transfer / add-sign / fill-form user field / delegation delegatee) each enforce
// identifiability independently server-side -- NOT verified by this PR, which only touches the
// requester_choice path (this file only, frontend-side; the backend identifiability arm was
// withdrawn -- it contradicted the RATIFIED Lock-1 §K2 create-time contract, see PR #5043 body).
// Flagged as a candidate follow-up, deliberately not expanded into this diff.
function isChoiceOptionUnidentifiable(chooser: RequesterChoiceChooser, option: ApprovalDirectoryUser): boolean {
  return !choiceConfirmedNames[chooser.nodeKey]?.[option.id]?.trim()
}

async function searchChoiceCandidates(chooser: RequesterChoiceChooser, q: string): Promise<void> {
  const generation = (choiceSearchGeneration[chooser.nodeKey] = (choiceSearchGeneration[chooser.nodeKey] ?? 0) + 1)
  choiceSearchLoading[chooser.nodeKey] = true
  try {
    // Scope-filtered SERVER-SIDE so a members/role-scoped candidate outside the current search
    // page still surfaces, and out-of-scope users never appear as pickable at all.
    const scope = chooser.scope.type === 'members'
      ? { userIds: chooser.scope.userIds }
      : chooser.scope.type === 'role'
        ? { roleIds: chooser.scope.roleIds }
        : {}
    const results = await searchApprovalDirectoryUsers(q, 20, scope)
    // Epoch guard: a later focus/keystroke on this SAME node already started a newer search
    // while this one was in flight -- discard this response entirely (never partially apply it).
    if (choiceSearchGeneration[chooser.nodeKey] !== generation) return
    choiceOptions[chooser.nodeKey] = results
    // Freshest-wins identifiability record for the submit-time gate (see choiceConfirmedNames'
    // own doc above): write a real name when confirmed, DELETE any earlier confirmation the
    // moment this same id comes back blank on the freshest page for this node.
    const confirmed = choiceConfirmedNames[chooser.nodeKey] ?? (choiceConfirmedNames[chooser.nodeKey] = {})
    for (const candidate of results) {
      const name = candidate.name?.trim()
      if (name) confirmed[candidate.id] = name
      else delete confirmed[candidate.id]
    }
    // Also prime the shared authorized-scope resolver cache (directoryResolve.ts) with these
    // candidate ids — harmless if this component never reads it back, but keeps this picker
    // consistent with every other viewer-facing member-identity site's contract of feeding the one
    // shared cache, and means a LATER unrelated resolve() elsewhere on this session for the same
    // id does not need its own network round trip.
    ensureUserNamesResolved(results.map((candidate) => candidate.id))
  } finally {
    // Only the still-current generation may clear the loading flag -- an out-of-order response's
    // `finally` must not mask a still-in-flight newer request as "done".
    if (choiceSearchGeneration[chooser.nodeKey] === generation) choiceSearchLoading[chooser.nodeKey] = false
  }
}

function setRequesterChoice(chooser: RequesterChoiceChooser, value: string[] | string | null): void {
  const ids = Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : typeof value === 'string' && value.length > 0
      ? [value]
      : []
  if (ids.length === 0) delete requesterChoices[chooser.nodeKey]
  else requesterChoices[chooser.nodeKey] = ids
  // A changed choice invalidates a previously resolved route preview (stale names must not stick).
  routePreviewController.invalidate()
}

/** First chooser whose selection does not satisfy its mode cardinality; null when all chosen. */
function missingRequesterChoiceNode(): RequesterChoiceChooser | null {
  for (const chooser of requesterChoiceNodes.value) {
    const ids = requesterChoices[chooser.nodeKey] ?? []
    if (chooser.mode === 'single' ? ids.length !== 1 : ids.length === 0) return chooser
  }
  return null
}

/**
 * raw-id-render fix (2026-08-19), defense in depth: `isChoiceOptionUnidentifiable` already
 * disables an unidentifiable option so it cannot be SELECTED in the first place, but this gate
 * closes the same case `reducibleAssignees`' submit-guard closes for 减签 — a chosen id that is no
 * longer identifiable (e.g. the disabled-option check has any gap this fix did not foresee) must
 * still never reach `createApproval`. First chooser carrying a selected id with no confirmed name;
 * null when every selection across every chooser is identifiable.
 */
function firstUnidentifiableChoiceNode(): RequesterChoiceChooser | null {
  for (const chooser of requesterChoiceNodes.value) {
    const confirmed = choiceConfirmedNames[chooser.nodeKey] ?? {}
    const ids = requesterChoices[chooser.nodeKey] ?? []
    if (ids.some((id) => !confirmed[id]?.trim())) return chooser
  }
  return null
}

function buildRequesterChoicesPayload(): Record<string, string[]> {
  const payload: Record<string, string[]> = {}
  for (const chooser of requesterChoiceNodes.value) {
    const ids = requesterChoices[chooser.nodeKey]
    if (ids && ids.length > 0) payload[chooser.nodeKey] = [...ids]
  }
  return payload
}

// RP-2 (B3-05): live route preview state. Compute-at-click; any form edit invalidates the resolved
// path (stale resolution must never keep rendering as if it matched the current values). The
// generation race-guard lives in createRoutePreviewController so it is unit-testable.
const routePreview = ref<ApprovalRoutePreview | null>(null)
const routePreviewLoading = ref(false)
const routePreviewError = ref('')

const routePreviewController = createRoutePreviewController(previewApprovalRoute, (patch) => {
  if (!approvalSessionCurrent()) return
  if ('preview' in patch) routePreview.value = patch.preview ?? null
  if (patch.loading !== undefined) routePreviewLoading.value = patch.loading
  if (patch.error !== undefined) routePreviewError.value = patch.error
}, () => isZh.value)

function dropStaleApprovalSession(): void {
  sessionRetired = true
  templateLoaded.value = false
  draftArmed = false
  if (draftSaveTimer) {
    clearTimeout(draftSaveTimer)
    draftSaveTimer = null
  }
  pendingDraft.value = null
  draftRestoreVisible.value = false
  prefillNoticeVisible.value = false
  routePreviewController.invalidate()
}

onScopeDispose(onAuthSessionSwitch(() => { if (!approvalSessionCurrent()) dropStaleApprovalSession() }))

async function loadRoutePreview() {
  if (!template.value || !currentDraftTemplateId() || !approvalSessionCurrent()) return
  if (dateEntryBlocksAction()) {
    ElMessage.warning(t.value.checkRequired)
    return
  }
  // §K2: choices made so far ride along so the preview resolves the chosen names; pre-choice
  // the server previews the requester_choice node honestly (placeholder / unresolved).
  const choices = buildRequesterChoicesPayload()
  await routePreviewController.run({
    templateId: template.value.id,
    formData: omitEmptyDateRanges(visibleFields.value, formData),
    ...(Object.keys(choices).length > 0 ? { requesterChoices: choices } : {}),
  })
}

watch(formData, () => routePreviewController.invalidate(), { deep: true })

// Detail-row auto-sum (design-lock #3189, Gate B): when the template declares amountConsistencyCheck the
// total field is derived from the detail rows (read-only) — auto-fill (UX) + backend total-check
// (tamper-proof). FE-only. See useAutoSumTotal for the watch + the backend-identical mirror.
const { isAutoSummedTotal } = useAutoSumTotal(template, formData)

// G-B2-16: uppercase caption for the declared amount total. L8-C (§0.4) adds a SECOND, independent
// trigger (`props.uppercaseCny`) without touching this branch's byte-identical existing behavior —
// the auto-summed-total path below is UNCHANGED (same raw `formData` read, same call shape). The
// new per-field-flag branch is additionally gated on `numberFieldScale(field) <= 2`:
// amountInWords.ts's own header records that `amountToChineseWords` always rounds to 2 decimals
// internally and is therefore only an honest caption when the field's declared scale is <= 2 — the
// pre-existing auto-sum trigger stays within that bound by authoring convention (money-total
// presets are 2-decimal), but L8-C's `uppercaseCny` is a free-standing per-field opt-in an author
// could otherwise set on a `precision: 4` field, silently misrepresenting the stored value. Gating
// here (rather than loosening amountToChineseWords's own 2-decimal rounding) keeps that pure
// util's contract unchanged.
function amountWordsFor(field: FormField): string {
  if (isAutoSummedTotal(field.id)) return amountToChineseWords(formData[field.id])
  if (isAmountWordsField(field) && numberFieldScale(field) <= 2) {
    return amountToChineseWords(roundToFieldScale(formData[field.id], numberFieldScale(field)))
  }
  return ''
}

// L8-C: formatted-number display caption (currency prefix / thousands grouping), PRESENTATION ONLY
// — reads the SAME `formData` value the input holds, rounded to the field's declared scale (the
// same scale the total-check and the 大写 caption already respect).
function amountDisplayCaption(field: FormField): string {
  const spec = amountDisplayProps(field)
  return formatAmountDisplay(formData[field.id], spec, numberFieldScale(field))
}

const formRules = computed<FormRules>(() => {
  const rules: FormRules = {}
  for (const field of visibleFields.value) {
    // B2-28: attachment fields render a disabled stopgap block (no working uploader yet — see the
    // template comment above), so a `required` attachment must never make the form unsubmittable;
    // there is no way for the user to satisfy it. Excluded from validation entirely.
    if (field.required && field.type !== 'attachment') {
      if (field.type === 'date_range') {
        // Lock-8 L8-B: `formData[field.id]` is `{ start, end }` — a non-null OBJECT even when both
        // endpoints are blank, so el-form's built-in `required: true` empty-check (string/array/
        // null/undefined only) would silently pass a wholly-unfilled required date_range. A custom
        // validator closes that (the server's `isDateRangeEndpointValid` still catches it either
        // way at submit — this is client-side UX clarity, not the authority).
        rules[field.id] = [
          {
            required: true,
            trigger: ['blur', 'change'],
            validator: (_rule: unknown, _value: unknown, callback: (error?: Error) => void) => {
              if (!dateRangeStart(field.id) || !dateRangeEnd(field.id)) {
                callback(new Error(requiredMessage(field.label)))
                return
              }
              callback()
            },
          },
        ]
      } else {
        // B2-15: `blur` alone never reliably fires for a select / date-picker (the user picks via
        // a click in a popper, not a native blur on a text input), so a required select/date left
        // unset could silently pass validation until submit-time. `change` catches those; `blur`
        // stays too so leaving a text/textarea/number field empty validates without a submit click.
        rules[field.id] = [
          { required: true, message: requiredMessage(field.label), trigger: ['blur', 'change'] },
        ]
      }
    }
  }
  return rules
})

/**
 * B2-28: defensive submit-time exclusion of attachment-typed fields. The disabled placeholder never
 * populates `formData` for these ids, but this strips them anyway — belt-and-suspenders so a future
 * edit to the fill view (e.g. reintroducing a real uploader before the B3-07 pipeline lands) can't
 * silently reach the create-approval payload without an explicit decision here. Kept local to this
 * view's submit composition rather than folded into the shared `detailField` prune utils, which are
 * also used by the read-only detail-view snapshot rendering (a different concern: displaying
 * already-submitted data, not gating what a NEW submission may contain).
 */
function stripAttachmentFields(
  formSchema: FormSchema,
  data: Record<string, unknown>,
): Record<string, unknown> {
  const attachmentFieldIds = new Set(
    formSchema.fields.filter((field) => field.type === 'attachment').map((field) => field.id),
  )
  if (attachmentFieldIds.size === 0) return data
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(data)) {
    if (attachmentFieldIds.has(key)) continue
    result[key] = value
  }
  return result
}

// ---------------------------------------------------------------------------
// FWB-0 Layer 2 record-link fill helpers — value is exactly `{ recordId }`.
// ---------------------------------------------------------------------------
function recordLinkDisplay(fieldId: string): string {
  const parsed = parseRecordLinkValue(formData[fieldId])
  if (!parsed.ok) return ''
  // Human label for THIS field when the picker supplied one; otherwise a generic selected-record
  // label. NEVER fall back to the raw recordId (review: id oracle surface).
  return formatRecordLinkDisplay(recordLinkLabels[fieldId], isZh.value)
}

function clearRecordLink(fieldId: string): void {
  formData[fieldId] = undefined
  // Drop stale display so a later pick (or empty state) does not show a previous label.
  delete recordLinkLabels[fieldId]
}

function openRecordLinkPicker(field: FormField): void {
  // Require both pins before opening — no free-text id fallback when pins are missing.
  if (!recordLinkBaseId(field) || !recordLinkSheetId(field)) return
  recordLinkPickerField.value = field
  recordLinkPickerVisible.value = true
}

const recordLinkPickerBaseId = computed(() => {
  const field = recordLinkPickerField.value
  return field ? recordLinkBaseId(field) : ''
})

const recordLinkPickerSheetId = computed(() => {
  const field = recordLinkPickerField.value
  return field ? recordLinkSheetId(field) : ''
})

const recordLinkPickerCurrentId = computed<string | null>(() => {
  const field = recordLinkPickerField.value
  if (!field) return null
  const parsed = parseRecordLinkValue(formData[field.id])
  return parsed.ok ? parsed.recordId : null
})

function onRecordLinkPicked(payload: { recordId: string; display: string }): void {
  const field = recordLinkPickerField.value
  if (!field) return
  const recordId = payload.recordId?.trim()
  if (!recordId) {
    formData[field.id] = undefined
    delete recordLinkLabels[field.id]
  } else {
    // Strict product shape: only { recordId } — server rejects extra keys / free-text / arrays.
    formData[field.id] = { recordId }
    // Per-field human label only (never raw id; never key by recordId alone).
    const display = typeof payload.display === 'string' ? payload.display.trim() : ''
    if (display && display !== recordId) {
      recordLinkLabels[field.id] = display
    } else {
      // No distinct human label — clear any previous label for this field (generic fallback).
      delete recordLinkLabels[field.id]
    }
  }
  recordLinkPickerVisible.value = false
  recordLinkPickerField.value = null
}

// ---------------------------------------------------------------------------
// Lock-8 L8-B (approval-lock8-field-vocabulary-20260817.md §1.2, OD-L8-8) date_range fill helpers
// — `formData[field.id]` is `{ start, end }`. Duration is DERIVED and DISPLAY-ONLY: computed fresh
// on every read, never stored in `formData`, never submitted, no control offers editing it.
// ---------------------------------------------------------------------------
function dateRangeStart(fieldId: string): string {
  const value = formData[fieldId]
  return value && typeof value === 'object' && typeof (value as { start?: unknown }).start === 'string'
    ? ((value as { start: string }).start)
    : ''
}

function dateRangeEnd(fieldId: string): string {
  const value = formData[fieldId]
  return value && typeof value === 'object' && typeof (value as { end?: unknown }).end === 'string'
    ? ((value as { end: string }).end)
    : ''
}

function setDateRangeValue(fieldId: string, value: { start: string; end: string }): void {
  formData[fieldId] = {
    start: typeof value?.start === 'string' ? value.start : '',
    end: typeof value?.end === 'string' ? value.end : '',
  }
}

function rangeEndpointLabel(field: FormField, key: 'startLabel' | 'endLabel', fallback: string): string {
  const value = field.props?.[key]
  return typeof value === 'string' && value ? value : fallback
}

function civilDateText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function assignCivilDate(target: Record<string, unknown>, key: string, value: string): void {
  target[key] = value === '' ? null : value
}

const dateInputInvalid = reactive<Record<string, true>>({})
const detailRowTokens = new WeakMap<object, string>()
let detailRowSerial = 0

function fieldDateKey(fieldId: string): string {
  return `field:${fieldId}`
}

function detailRowToken(row: object): string {
  const existing = detailRowTokens.get(row)
  if (existing) return existing
  detailRowSerial += 1
  const token = String(detailRowSerial)
  detailRowTokens.set(row, token)
  return token
}

function detailDateKey(row: object, columnId: string): string {
  return `detail:${detailRowToken(row)}:${columnId}`
}

function dateWidgetKey(fieldId: string, extra = ''): string {
  return JSON.stringify([editorTemplateId, fieldId, extra])
}

function detailWidgetKey(detailId: string, row: object, columnId: string): string {
  return JSON.stringify([editorTemplateId, detailId, detailRowToken(row), columnId])
}

function setDateInputInvalid(key: string, invalid: boolean): void {
  if (invalid) {
    dateInputInvalid[key] = true
    // Illegal text does not update formData, so the form watcher never sees it.
    routePreviewController.invalidate()
    return
  }
  delete dateInputInvalid[key]
}

function clearDateInputInvalid(key: string): void {
  delete dateInputInvalid[key]
}

function clearDetailRowDateInvalid(row: object): void {
  const token = detailRowTokens.get(row)
  if (!token) return
  const prefix = `detail:${token}:`
  for (const key of Object.keys(dateInputInvalid)) {
    if (key.startsWith(prefix)) delete dateInputInvalid[key]
  }
}

function dateRangeValueBlocks(field: FormField): boolean {
  const value = formData[field.id]
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const start = typeof (value as { start?: unknown }).start === 'string'
    ? (value as { start: string }).start
    : ''
  const end = typeof (value as { end?: unknown }).end === 'string'
    ? (value as { end: string }).end
    : ''
  if (!start && !end) return false
  if (!start || !end) return true
  const dateType = field.props?.dateType
  if (!isDateRangeEndpointValid(dateType, start) || !isDateRangeEndpointValid(dateType, end)) return true
  return computeDateRangeDurationText(dateType, start, end, isZh.value) === null
}

function dateEntryBlocksAction(): boolean {
  if (Object.keys(dateInputInvalid).length > 0) return true
  return visibleFields.value.some((field) => field.type === 'date_range' && dateRangeValueBlocks(field))
}

// A draft leaves out only the dates still being typed. Every other answer is kept.
function withoutUnfinishedDates(): Record<string, unknown> {
  const data: Record<string, unknown> = { ...formData }
  for (const field of visibleFields.value) {
    if (dateInputInvalid[fieldDateKey(field.id)]
      || (field.type === 'date_range' && dateRangeValueBlocks(field))) {
      delete data[field.id]
      continue
    }
    const rows = formData[field.id]
    if (field.type !== 'detail' || !Array.isArray(rows)) continue
    data[field.id] = rows.map((row: unknown) => {
      const token = row && typeof row === 'object' ? detailRowTokens.get(row) : undefined
      if (!token) return row
      const prefix = `detail:${token}:`
      const copy = { ...(row as Record<string, unknown>) }
      for (const key of Object.keys(dateInputInvalid)) {
        if (key.startsWith(prefix)) delete copy[key.slice(prefix.length)]
      }
      return copy
    })
  }
  return data
}

// Element Plus only rechecks a field when its control asks, and the shared date inputs do not.
function recheckFilledDate(field: FormField): void {
  if (!field.required) return
  const filled = field.type === 'date_range'
    ? Boolean(dateRangeStart(field.id) && dateRangeEnd(field.id))
    : Boolean(formData[field.id])
  if (!filled) return
  void nextTick(() => formRef.value?.validateField?.(field.id)?.catch(() => undefined))
}

function pruneHiddenDateInputInvalid(): void {
  const visible = new Set(visibleFieldIds.value)
  for (const key of Object.keys(dateInputInvalid)) {
    if (!key.startsWith('field:')) continue
    if (!visible.has(key.slice('field:'.length))) delete dateInputInvalid[key]
  }
}

function dateRangeDurationDisplay(field: FormField): string {
  const dateType = field.props?.dateType
  const text = computeDateRangeDurationText(dateType, dateRangeStart(field.id), dateRangeEnd(field.id), isZh.value)
  return text ?? '-'
}

function dateRangeDurationLabel(field: FormField): string {
  const label = field.props?.durationLabel
  return typeof label === 'string' && label.trim() ? label.trim() : t.value.duration
}

// ---------------------------------------------------------------------------
// detail / sub-form (明细) fill helpers — `formData[field.id]` is the row array.
// ---------------------------------------------------------------------------
function detailRows(fieldId: string): Array<Record<string, unknown>> {
  const value = formData[fieldId]
  return Array.isArray(value) ? (value as Array<Record<string, unknown>>) : []
}

function addDetailRow(field: FormField): void {
  if (!canAddDetailRow(field)) return
  if (!Array.isArray(formData[field.id])) formData[field.id] = []
  ;(formData[field.id] as Array<Record<string, unknown>>).push(createEmptyDetailRow(field.columns))
}

function removeDetailRow(fieldId: string, index: number): void {
  const rows = formData[fieldId]
  if (!Array.isArray(rows)) return
  const row = rows[index]
  if (row && typeof row === 'object') clearDetailRowDateInvalid(row)
  rows.splice(index, 1)
}

function canAddDetailRow(field: FormField): boolean {
  if (typeof field.maxRows !== 'number') return true
  return detailRows(field.id).length < field.maxRows
}

function canRemoveDetailRow(field: FormField): boolean {
  const minRows = typeof field.minRows === 'number' ? field.minRows : 0
  return detailRows(field.id).length > minRows
}

function detailRowsHint(field: FormField): string {
  const parts: string[] = []
  if (typeof field.minRows === 'number') parts.push(isZh.value ? `至少 ${field.minRows} 行` : `at least ${field.minRows} row(s)`)
  if (typeof field.maxRows === 'number') parts.push(isZh.value ? `最多 ${field.maxRows} 行` : `at most ${field.maxRows} row(s)`)
  return parts.join(' · ')
}

function isDetailDerivedColumnReadOnly(
  detailField: FormField,
  column: FormField,
  row: Record<string, unknown>,
): boolean {
  return isRowDerivationActive(detailField.columns, column, row)
}

function goBack() {
  router.back()
}

function retryLoad() {
  if (!approvalSessionCurrent()) return
  templateStore.error = null
  approvalStore.error = null
  void loadEditorTemplate()
}

// Submit-time formData composition: prune hidden fields/detail-cells (existing contract), THEN —
// flag OFF only — strip attachment-typed fields (B2-28) so the create-approval payload never
// carries an attachment key while the fill UI can't legitimately populate one. Flag ON (B3-07),
// the attachment value IS the uploaded id array and MUST reach the payload: the server freezes it
// into form_snapshot and binds the rows atomically in the create transaction (§4.4).
function buildSubmitFormData(): Record<string, unknown> {
  if (!template.value) return { ...formData }
  const pruned = pruneHiddenFormDataWithDetail(template.value.formSchema, omitEmptyDateRanges(visibleFields.value, formData))
  if (attachmentUploadEnabled.value) {
    // Flag ON: an attachment key is submitted ONLY as a non-empty uploaded-id array (§4.4). The
    // form-init default ('' / anything non-array) and a no-uploads field are DROPPED — the server
    // treats an absent key as "no attachments", while a non-array value would fail its validation.
    const result: Record<string, unknown> = { ...pruned }
    for (const field of template.value.formSchema.fields) {
      if (field.type !== 'attachment') continue
      const value = result[field.id]
      if (!Array.isArray(value) || value.length === 0) delete result[field.id]
    }
    return result
  }
  return stripAttachmentFields(template.value.formSchema, pruned)
}

// B2-15 (item 2): on a failed `el-form` validation, the first invalid field can already be
// scrolled past on a long form, leaving no visual cue that IT is why submit did nothing beyond the
// toast. Element Plus marks an invalid `<el-form-item>`'s root with `.is-error`. jsdom does not
// implement `scrollIntoView` at all — optional-chaining the METHOD itself (not just the element)
// is the no-op guard, mirroring `PlmProductPanel.vue`'s existing convention for the same gap.
function scrollFirstErrorIntoView(): void {
  const firstError = document.querySelector<HTMLElement>('.el-form-item.is-error')
  firstError?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
}

async function handleSubmit() {
  const templateId = currentDraftTemplateId()
  if (!templateId || !approvalSessionCurrent()) return
  if (formRef.value) {
    try {
      await formRef.value.validate()
      if (!approvalSessionCurrent()) return
    } catch {
      if (!approvalSessionCurrent()) return
      ElMessage.warning(t.value.checkRequired)
      scrollFirstErrorIntoView()
      return
    }
  }

  if (dateEntryBlocksAction()) {
    ElMessage.warning(t.value.checkRequired)
    return
  }

  // B2-15 (item 3): `el-form`'s `rules` only ever cover TOP-LEVEL fields — a `detail` (子表)
  // column's `required` has no client-side check of its own, so a missing required cell would
  // otherwise only surface as an unreadable backend 400. Checked AFTER the top-level validate()
  // above succeeds, so both validation layers must pass before anything is submitted.
  if (template.value) {
    const detailViolations = validateDetailRows(template.value.formSchema, formData, isZh.value)
    if (detailViolations.length > 0) {
      ElMessage.warning(detailViolations[0])
      return
    }
  }

  // Lock-1 §K2: block submit until every requester_choice node carries a mode-satisfying
  // choice — the server would 422 values-free anyway; this surfaces the actionable message.
  const missingChoice = missingRequesterChoiceNode()
  if (missingChoice) {
    const isHandlerChoice = missingChoice.nodeType === 'handler'
    ElMessage.warning(isZh.value
      ? `请为「${missingChoice.nodeName}」选择${isHandlerChoice ? '办理人' : '审批人'}`
      : `Choose ${isHandlerChoice ? 'a handler' : 'an approver'} for "${missingChoice.nodeName}"`)
    return
  }

  // raw-id-render fix (2026-08-19): mirrors the 减签 disable+submit-guard posture — a selection
  // that cannot be shown by name must never be submittable, defense in depth alongside the
  // disabled-option UI gate above.
  const unidentifiableChoice = firstUnidentifiableChoiceNode()
  if (unidentifiableChoice) {
    ElMessage.warning(isZh.value
      ? `「${unidentifiableChoice.nodeName}」选择的审批人暂无法确认身份，请重新选择`
      : `The approver chosen for "${unidentifiableChoice.nodeName}" cannot be identified right now. Choose again.`)
    return
  }

  if (currentDraftTemplateId() !== templateId || !approvalSessionCurrent()) return
  try {
    const result = await approvalStore.submitApproval({
      templateId,
      formData: buildSubmitFormData(),
      ...(requesterChoiceNodes.value.length > 0 ? { requesterChoices: buildRequesterChoicesPayload() } : {}),
    })
    if (!approvalSessionCurrent()) return
    // G-B2-14: a successful submit consumes the draft.
    // P3-3 FIX 8 (gate P3-3): the 800ms debounced autosave (`scheduleDraftSave`) can already have a
    // SAVE timer PENDING at this exact moment (the user's last keystroke was < 800ms ago). Clearing
    // the draft here without cancelling that timer lets it fire AFTER this clear — confirmed
    // sequence `["CLEAR","SAVE"]` — resurrecting the draft the user just submitted. Pre-existing
    // shape (the same race existed against the old localStorage clear), but P3-3 gives it a new
    // blast radius: the resurrection is now server-side, so it reappears cross-device and in the
    // drafts inbox, and CLEAR/SAVE are now two independently-ordered HTTP requests rather than two
    // synchronous calls in one JS tick. Cancel the pending timer AND disarm further scheduling
    // (`draftArmed = false`) — the deep `watch(formData, scheduleDraftSave)` below stays live until
    // this component unmounts, so merely clearing the timer once would not stop a LATER edit (e.g.
    // from a lingering render tick during navigation) from arming a fresh one.
    //
    // P3-3 FIX C (gate2 P3-D): cancelling the TIMER only closes the PENDING-debounce half of this
    // race. The debounce can ALSO already have fired — the SAVE's HTTP request already issued,
    // its promise sitting in `draftSaveInFlight`, unsettled — at the exact moment submit runs. If
    // CLEAR is fired right away regardless, its DELETE can commit on the server BEFORE that
    // in-flight SAVE's own transaction opens; the save then finds no existing row (`existingId`
    // undefined, approval-form-draft-service.ts's upsert `else` branch) and INSERTs, resurrecting
    // the draft the user just submitted — the exact "silently resurrect the row" outcome
    // `clearApprovalFormDraft`'s own comment (approval-form-draft-service.ts) rejects for the
    // narrower SELECT-vs-UPDATE window; this is that same rejection, widened to cover the
    // already-in-flight-request window too.
    //   - Chosen: AWAIT the in-flight save (if any) before issuing CLEAR. This closes the window
    //     for the DOMINANT case: `saveFormDraftServer` never throws, but for a save whose fetch
    //     RESOLVES (a real HTTP response — 2xx or otherwise — actually came back), that response can
    //     only be sent after that save's own transaction has committed or rolled back. So once the
    //     awaited promise settles via a genuine response, the save it was racing has unconditionally
    //     finished on the server, and there is no window left for CLEAR to land first.
    //     RESIDUAL (NOT closed by this fix, and shared with the rejected "abort" alternative below):
    //     if the save's fetch instead REJECTS — network error, client-side timeout, dropped
    //     connection — `saveFormDraftServer`'s own `catch {}` swallows that too, and its promise
    //     still settles. But a rejection observed on the CLIENT does not mean the request never
    //     reached the server: an abandoned-by-the-client request can still be sitting in flight (or
    //     already committing) at the server when CLEAR is issued right after. Awaiting does not
    //     close this narrower window — only a server-side guard (below) can, since it does not
    //     depend on what the client believes happened.
    //   - Rejected: aborting the in-flight fetch client-side. Same fundamental limit as the residual
    //     above, not a different one: an `AbortController` only stops the CLIENT from waiting on the
    //     response — over a real network the request may already have reached the server and
    //     started its transaction by the time abort() runs, so it does not guarantee the server
    //     won't still complete (and commit) the save. The chosen AWAIT approach is strictly no worse
    //     — it gets the dominant (settles-via-response) case exactly right with a real
    //     happens-before, which abort cannot offer either — so abort would add a mechanism without
    //     closing anything AWAIT leaves open.
    //   - Rejected: a server-side monotonic/epoch guard (compare each save's "captured at" against a
    //     persisted "cleared at" high-water-mark). This is the more general fix — the ONLY one of the
    //     three that would ALSO close the rejection-path residual above, since it never depends on
    //     what the client observed. It would also close multi-tab / multi-device interleavings this
    //     client-side await cannot (it can only order requests THIS tab issues). It requires a new
    //     persisted marker that survives the row's own deletion — schema growth this final fix round
    //     does not take on; left as a follow-up (see the PR body's disclosure list).
    // The await is NOT on the outer `handleSubmit` (navigation/other post-submit work below must
    // not block on a network round-trip that may already be seconds old) — only the CLEAR itself
    // is deferred until the in-flight save (if any) settles, via `.finally()`.
    //
    // FIX (gate2 P3-D, this same fix round): the cancel-timer / await-in-flight-save / defer-clear
    // sequence itself now lives in the shared `cancelPendingDraftSaveThenClear` helper (used by
    // `discardDraftRestore` too — see its own comment for why `draftArmed = false` stays HERE,
    // submit-only, rather than moving into the shared helper). Separately, `saveApprovalFormDraft`
    // / `clearApprovalFormDraft` (server) now serialize against each other via a shared advisory
    // lock, closing this same race INSIDE an overlapping transaction even without this client-side
    // await — but that does not make this await redundant: it is what stops CLEAR from even being
    // SENT until the dominant-case save is known-settled, and it is still the only thing that helps
    // at all for the "save's fetch rejects but the request already reached the server" residual
    // described two paragraphs up, which the server lock cannot see (the two requests never overlap
    // as far as the lock is concerned once the earlier one has already fully committed).
    {
      // Submit-only: the component is about to navigate away (see below) and will not autosave
      // again, so a PERMANENT disarm here is safe. `discardDraftRestore` must NOT do this — see
      // `cancelPendingDraftSaveThenClear`'s own comment for why.
      draftArmed = false
      cancelPendingDraftSaveThenClear(templateId)
    }
    if (currentDraftTemplateId() !== templateId) return
    ElMessage.success(t.value.submitted)
    // B1-08: best-effort 最近使用 record — must never delay or fail the navigation.
    const submittedTemplate = template.value
    if (submittedTemplate) {
      void useAuth()
        .getCurrentUserId()
        .then((uid) => {
          if (!approvalSessionCurrent()) return
          recordRecentTemplate(uid, {
            templateId,
            name: submittedTemplate.name,
            category: submittedTemplate.category,
          })
        })
        .catch(() => {})
    }
    router.push({ name: 'approval-detail', params: { id: result.id } })
  } catch {
    if (!approvalSessionCurrent()) return
    ElMessage.error(t.value.submitFailed)
  }
}

// UX B2-13 (再次提交) — `?fromInstance=<id>` (set by `ApprovalDetailView`'s 「再次提交」button)
// carries a REJECTED/REVOKED/CANCELLED source instance to prefill this fresh draft from, so a
// requester fixing a rejected submission doesn't have to retype the whole form. Runs AFTER the
// defaultValue seeding in `onMounted` below so a prefilled value always wins over a field's own
// `defaultValue`. `prefillFromSnapshot`'s drift guard (dropped/retyped fields, no attachments) is
// the ONLY gate — no crash / bad value regardless of how much the template changed since the
// source was submitted. Best-effort: a failed source-instance fetch never blocks filling the form
// fresh — it just silently skips the prefill.
async function applyResubmitPrefill(): Promise<void> {
  if (!template.value) return
  const fromInstance = route.query.fromInstance
  const sourceId = typeof fromInstance === 'string' ? fromInstance : null
  if (!sourceId) return
  if (!approvalSessionCurrent()) return
  prefillLoading.value = true
  try {
    const source = await getApproval(sourceId)
    if (!approvalSessionCurrent() || !template.value) return
    const prefilled = prefillFromSnapshot(template.value.formSchema, source.formSnapshot)
    if (Object.keys(prefilled).length === 0) return
    Object.assign(formData, prefilled)
    prefillNoticeVisible.value = true
  } catch {
    // best-effort — the fresh form still works fully unprefilled.
  } finally {
    prefillLoading.value = false
  }
}

onMounted(async () => {
  if (!approvalSessionCurrent()) return
  const currentUserPromise = useAuth().getCurrentUserId().catch(() => null)
  await loadEditorTemplate()
  const currentUserId = await currentUserPromise
  if (!approvalSessionCurrent()) return
  if (route.params.templateId !== editorTemplateId) return
  // Initialize form with default values
  if (template.value) {
    for (const field of template.value.formSchema.fields) {
      if (field.defaultValue !== undefined) {
        formData[field.id] = field.defaultValue
      } else if (field.type === 'user') {
        formData[field.id] = initialUserFieldValue(field, currentUserId)
      } else if (field.type === 'multi-select' || field.type === 'detail') {
        // detail value is an array of row objects; seed empty so the fill table binds an array.
        formData[field.id] = []
      } else if (field.type === 'date_range') {
        // Lock-8 L8-B: value is `{ start, end }` — seed BOTH keys present (empty strings) so the
        // two pickers and the derived-duration display always have a well-defined shape to bind
        // against, rather than reading off `undefined`.
        formData[field.id] = { start: '', end: '' }
      } else {
        formData[field.id] = undefined
      }
    }
  }
  await applyResubmitPrefill()
  if (!approvalSessionCurrent()) return
  ensureUserNamesResolved(collectSelectedUserIds())
  // G-B2-14 / P3-3: arm the draft machinery once user id resolves AND (P3-3) the restore fetch
  // itself has settled — the restore offer only appears when NO resubmit prefill claimed the form
  // (prefill wins — it is an explicit user intent, contract §4 G). `draftArmed` is deliberately set
  // AFTER `await`ing the restore GET: arming it earlier would let the 800ms autosave watcher fire
  // (on any formData mutation, including the restore's own upcoming `Object.assign` once the user
  // accepts it) while the initial GET is still in flight, racing an in-progress restore against an
  // autosave of a still-empty/partial form.
  draftUserId.value = currentUserId
  if (!prefillNoticeVisible.value) {
    await offerDraftRestore()
  }
  if (!approvalSessionCurrent()) return
  draftArmed = true
})

function syncVisibleFormState() {
  if (!template.value) return
  const visibleFieldIdSet = new Set(visibleFieldIds.value)
  for (const key of Object.keys(formData)) {
    if (!visibleFieldIdSet.has(key)) {
      delete formData[key]
    }
  }
  for (const field of visibleFields.value) {
    if (formData[field.id] === undefined) {
      if (field.defaultValue !== undefined) {
        formData[field.id] = field.defaultValue
      } else if (field.type === 'user') {
        formData[field.id] = initialUserFieldValue(field, draftUserId.value)
      } else if (field.type === 'multi-select' || field.type === 'detail') {
        formData[field.id] = []
      } else if (field.type === 'date_range') {
        formData[field.id] = { start: '', end: '' }
      }
    }
  }
}

watch([visibleFieldIds, template], () => {
  syncVisibleFormState()
  pruneHiddenDateInputInvalid()
}, { immediate: true })

// Illegal text does not change formData, so entering and leaving that state needs its own save.
watch(() => Object.keys(dateInputInvalid).join(), scheduleDraftSave)

watch(() => template.value?.id, (id, previous) => {
  if (previous === undefined || id === previous) return
  for (const key of Object.keys(dateInputInvalid)) delete dateInputInvalid[key]
})
</script>

<style scoped>
.approval-new__error {
  margin-bottom: 16px;
}

.approval-new__content-wrapper {
  min-height: 200px;
}

.approval-new__info-card {
  margin-bottom: 8px;
}

/* UX B2-13: 再次提交 prefill notice — same weight as the top-level error alert, but info-toned. */
.approval-new__prefill-notice {
  margin-bottom: 8px;
}

.approval-new__info-header {
  display: flex;
  align-items: center;
  gap: 12px;
}

.approval-new__info-header h2 {
  font-size: 16px;
  font-weight: 600;
  margin: 0;
}

.approval-new__info-desc {
  color: var(--el-text-color-regular);
  margin: 0;
  font-size: 14px;
}

.approval-new__info-desc--empty {
  color: var(--el-text-color-placeholder);
  font-style: italic;
}

/* UX B2-07: submit-time flow preview — a muted, horizontal step/chip row (发起人 → node → node …),
   deliberately NOT the authoring canvas's node-graph styling — this is a compact glance, not an
   editing surface. */
.approval-new__flow-preview {
  margin-bottom: 8px;
}

/* Lock-1 §K2: submit-time approver chooser card. */
.approval-new__requester-choice {
  margin-bottom: 8px;
}

.approval-new__flow-preview-header {
  font-size: 14px;
  font-weight: 600;
}

.approval-new__flow-preview-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.approval-new__flow-preview-chip {
  display: inline-flex;
  flex-direction: column;
  padding: 4px 10px;
  border-radius: 6px;
  background: var(--el-fill-color-light);
  color: var(--el-text-color-regular);
  font-size: 12px;
  line-height: 1.4;
}

.approval-new__flow-preview-chip--requester {
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
  font-weight: 500;
}

.approval-new__flow-preview-chip--conditional {
  border: 1px dashed var(--el-color-warning);
}

.approval-new__flow-preview-chip-summary {
  font-size: 11px;
  color: var(--el-text-color-placeholder);
}

.approval-new__flow-preview-arrow {
  color: var(--el-text-color-placeholder);
  font-size: 12px;
}

.approval-new__route-preview {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px dashed var(--el-border-color-lighter);
}

.approval-new__route-preview .approval-new__flow-preview-row {
  margin-top: 8px;
}

.approval-new__flow-preview-chip--unresolved {
  border: 1px dashed var(--el-color-danger);
}

.approval-new__route-preview-error {
  margin-top: 8px;
  font-size: 12px;
  color: var(--el-color-danger);
}

.approval-new__route-preview-truncated {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.approval-new__field-hint {
  display: block;
  font-size: 12px;
  font-weight: 400;
  color: var(--el-text-color-secondary);
  margin-top: 2px;
}

.approval-new__amount-words {
  margin-top: var(--ms-space-1);
  font-size: 12px;
  color: var(--ms-text-3);
}

.approval-new__amount-display {
  margin-top: var(--ms-space-1);
  font-size: 12px;
  color: var(--ms-text-3);
}

.approval-new__date-range-row {
  display: flex;
  align-items: center;
  gap: var(--ms-space-2, 8px);
  width: 100%;
}

.approval-new__date-range-row .el-date-editor {
  flex: 1;
}

.approval-new__date-range-sep {
  flex: none;
  color: var(--el-text-color-secondary);
}

.approval-new__date-range-duration {
  margin-top: var(--ms-space-1);
  font-size: 12px;
  color: var(--ms-text-3);
  display: flex;
  gap: var(--ms-space-1, 4px);
}

.approval-new__date-range-duration-label::after {
  content: '：';
}

.approval-new__explanation {
  width: 100%;
  box-sizing: border-box;
  padding: 10px 12px;
  border-radius: 6px;
  background: var(--ms-bg-subtle, var(--el-fill-color-light));
  color: var(--ms-text-2, var(--el-text-color-regular));
  font-size: 13px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.approval-new__form {
  background: var(--ms-bg-card);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  padding: 24px;
}

.approval-new__attachment-disabled {
  width: 100%;
  box-sizing: border-box;
  padding: 12px 16px;
  border: 1px dashed var(--el-border-color);
  border-radius: 6px;
  background: var(--el-fill-color-lighter);
  color: var(--el-text-color-secondary);
  font-size: 13px;
  line-height: 1.6;
}

/* B3-07 flag-ON uploader (replaces the disabled block above when approvalAttachments is enabled) */
.approval-new__attachment-upload {
  width: 100%;
  box-sizing: border-box;
  padding: 12px 16px;
  border: 1px dashed var(--el-border-color);
  border-radius: 6px;
  background: var(--el-fill-color-lighter);
  font-size: 13px;
  line-height: 1.6;
}

.approval-new__attachment-list {
  margin: 8px 0 0;
  padding: 0;
  list-style: none;
}

.approval-new__attachment-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 0;
}

.approval-new__submit {
  margin-top: 8px;
  margin-bottom: 0;
}

.approval-new__detail {
  width: 100%;
}

.approval-new__detail-table {
  width: 100%;
}

.approval-new__detail-required {
  color: var(--el-color-danger);
  margin-left: 2px;
}

.approval-new__detail-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 8px;
}

.approval-new__detail-hint,
.approval-new__detail-empty {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
</style>
