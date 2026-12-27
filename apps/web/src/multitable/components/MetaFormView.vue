<template>
  <div class="meta-form-view">
    <div v-if="loading" class="meta-form-view__loading">{{ l('form.loading') }}</div>
    <template v-if="!loading || hasInvalidDateDraft">
      <div v-if="readOnly" v-show="!loading" class="meta-form-view__readonly-banner">{{ l('form.readOnly') }}</div>
      <div v-if="successMessage" v-show="!loading" class="meta-form-view__success">{{ successMessage }}</div>
      <div v-if="errorMessage" v-show="!loading" class="meta-form-view__error">{{ errorMessage }}</div>
      <form v-show="!loading" class="meta-form-view__form" @submit.prevent="onSubmit">
        <!-- A4: multi-page header (rendered only when the form has >1 page).
             Pages are RENDER-only grouping; validate() still iterates ALL
             visible fields regardless of which page is active. -->
        <div v-if="isMultiPage" class="meta-form-view__page-header" data-form-page-header>
          <span v-if="currentPage?.title" class="meta-form-view__page-title">{{ currentPage.title }}</span>
          <span class="meta-form-view__page-indicator" data-form-page-indicator>{{ pageIndicatorLabel }}</span>
        </div>
        <p
          v-if="isMultiPage && currentPage?.description"
          class="meta-form-view__page-description"
        >{{ currentPage.description }}</p>
        <div
          v-for="field in renderedFields"
          :key="field.id"
          class="meta-form-view__field"
        >
          <div class="meta-form-view__label-row">
            <label class="meta-form-view__label" :for="`field_${field.id}`">{{ field.name }}</label>
            <button
              v-if="record?.id && canComment"
              type="button"
              class="meta-form-view__comment-anchor"
              :class="formFieldAnchorClass(field.id)"
              :aria-label="commentForField(field.name, isZh)"
              @click="emit('comment-field', field)"
            >
              <MetaCommentAffordance :state="formFieldAffordance(field.id)" />
            </button>
          </div>
          <p v-if="isUnsupported(field.id)" class="meta-form-view__unsupported" data-form-unsupported>
            {{ l(fieldIsRequired(field) ? 'form.unsupportedRequiredField' : 'form.unsupportedField') }}
          </p>
          <input
            v-else-if="field.type === 'string'"
            :id="`field_${field.id}`"
            class="meta-form-view__input"
            :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
            type="text"
            :disabled="isFieldReadOnly(field.id)"
            :aria-required="fieldIsRequired(field) ? 'true' : undefined"
            :aria-invalid="(!!fieldErrors?.[field.id] || !!validationErrors[field.id]) ? 'true' : undefined"
            :aria-describedby="(fieldErrors?.[field.id] || validationErrors[field.id]) ? `error_${field.id}` : undefined"
            :value="textControlValue(formData[field.id])"
            @input="formData[field.id] = ($event.target as HTMLInputElement).value"
          />
          <!-- rich longText, read-only: formatted render (§7 form shows the render) -->
          <MetaRichLongTextRender
            v-else-if="field.type === 'longText' && isRichLongTextField(field) && isFieldReadOnly(field.id)"
            :html="formData[field.id]"
          />
          <!-- rich longText, editable: minimal rich editor (server re-sanitizes on write) -->
          <MetaRichLongTextEditor
            v-else-if="field.type === 'longText' && isRichLongTextField(field)"
            :model-value="formData[field.id]"
            :is-zh="isZh"
            @update:model-value="formData[field.id] = $event"
          />
          <!-- plain longText: unchanged textarea -->
          <textarea
            v-else-if="field.type === 'longText'"
            :id="`field_${field.id}`"
            class="meta-form-view__textarea"
            :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
            rows="5"
            :disabled="isFieldReadOnly(field.id)"
            :aria-required="fieldIsRequired(field) ? 'true' : undefined"
            :aria-invalid="(!!fieldErrors?.[field.id] || !!validationErrors[field.id]) ? 'true' : undefined"
            :aria-describedby="(fieldErrors?.[field.id] || validationErrors[field.id]) ? `error_${field.id}` : undefined"
            :value="textControlValue(formData[field.id])"
            @input="formData[field.id] = ($event.target as HTMLTextAreaElement).value"
          />
          <input
            v-else-if="field.type === 'barcode'"
            :id="`field_${field.id}`"
            class="meta-form-view__input"
            :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
            type="text"
            inputmode="text"
            :placeholder="lc('cell.barcodePlaceholder')"
            :disabled="isFieldReadOnly(field.id)"
            :aria-required="fieldIsRequired(field) ? 'true' : undefined"
            :aria-invalid="(!!fieldErrors?.[field.id] || !!validationErrors[field.id]) ? 'true' : undefined"
            :aria-describedby="(fieldErrors?.[field.id] || validationErrors[field.id]) ? `error_${field.id}` : undefined"
            :value="textControlValue(formData[field.id])"
            @input="formData[field.id] = ($event.target as HTMLInputElement).value"
          />
          <input
            v-else-if="field.type === 'qrcode'"
            :id="`field_${field.id}`"
            class="meta-form-view__input"
            :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
            type="text"
            inputmode="text"
            :placeholder="lc('cell.qrcodePlaceholder')"
            :disabled="isFieldReadOnly(field.id)"
            :aria-required="fieldIsRequired(field) ? 'true' : undefined"
            :aria-invalid="(!!fieldErrors?.[field.id] || !!validationErrors[field.id]) ? 'true' : undefined"
            :aria-describedby="(fieldErrors?.[field.id] || validationErrors[field.id]) ? `error_${field.id}` : undefined"
            :value="textControlValue(formData[field.id])"
            @input="formData[field.id] = ($event.target as HTMLInputElement).value"
          />
          <input
            v-else-if="field.type === 'location'"
            :id="`field_${field.id}`"
            class="meta-form-view__input"
            :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
            type="text"
            :placeholder="lc('cell.locationPlaceholder')"
            :disabled="isFieldReadOnly(field.id)"
            :aria-required="fieldIsRequired(field) ? 'true' : undefined"
            :aria-invalid="(!!fieldErrors?.[field.id] || !!validationErrors[field.id]) ? 'true' : undefined"
            :aria-describedby="(fieldErrors?.[field.id] || validationErrors[field.id]) ? `error_${field.id}` : undefined"
            :value="locationAddressValue(formData[field.id])"
            @input="formData[field.id] = locationValueFromAddress(($event.target as HTMLInputElement).value)"
          />
          <input
            v-else-if="field.type === 'number'"
            :id="`field_${field.id}`"
            class="meta-form-view__input"
            :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
            type="number"
            step="any"
            :disabled="isFieldReadOnly(field.id)"
            :aria-required="fieldIsRequired(field) ? 'true' : undefined"
            :aria-invalid="(!!fieldErrors?.[field.id] || !!validationErrors[field.id]) ? 'true' : undefined"
            :aria-describedby="(fieldErrors?.[field.id] || validationErrors[field.id]) ? `error_${field.id}` : undefined"
            :value="formData[field.id] ?? ''"
            @input="onNumberInput(field.id, $event)"
          />
          <label v-else-if="field.type === 'boolean'" class="meta-form-view__check">
            <input type="checkbox" :disabled="isFieldReadOnly(field.id)" :checked="isCheckboxChecked(formData[field.id])" @change="formData[field.id] = ($event.target as HTMLInputElement).checked" />
            {{ isCheckboxChecked(formData[field.id]) ? lc('cell.yes') : lc('cell.no') }}
          </label>
          <div
            v-else-if="field.type === 'date'"
            class="meta-form-view__date"
          >
            <MsDatePicker
              commit-on-change
              :id="`field_${field.id}`"
              :key="`${record?.id ?? ''}:${field.id}:${formControlEpoch}:${isFieldReadOnly(field.id)}`"
              class="meta-form-view__input"
              :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
              :model-value="dateControlText(formData[field.id])"
              :disabled="isFieldReadOnly(field.id)"
              :today="businessTodayKey()"
              :aria-required="fieldIsRequired(field) ? 'true' : undefined"
              :aria-invalid="(!!fieldErrors?.[field.id] || !!validationErrors[field.id]) ? 'true' : undefined"
              :aria-describedby="(fieldErrors?.[field.id] || validationErrors[field.id]) ? `error_${field.id}` : undefined"
              @update:model-value="formData[field.id] = $event"
              @invalid="setDateDraftInvalid(field.id, $event)"
              @vue:unmounted="setDateDraftInvalid(field.id, false)"
            />
          </div>
          <!-- dateTime: business-timezone wall clock, YYYY-MM-DD HH:mm 24h (客户反馈 2026-09-24 #4c) -->
          <template v-else-if="field.type === 'dateTime'">
            <!-- B2: a draft the parser rejects stays visible, is flagged as a validation error and BLOCKS submit
                 (a non-empty unparseable value never submits as empty or as the stale value). The calendar
                 button opens the shared date-time panel and writes the same UTC instant only on confirm. -->
            <div class="meta-form-view__datetime">
              <MetaDateTimeInput
                :id="`field_${field.id}`"
                :key="`${record?.id ?? ''}:${field.id}:${formControlEpoch}:${isFieldReadOnly(field.id)}`"
                class="meta-form-view__input"
                :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
                :disabled="isFieldReadOnly(field.id)"
                :aria-required="fieldIsRequired(field) ? 'true' : undefined"
                :aria-invalid="(!!fieldErrors?.[field.id] || !!validationErrors[field.id]) ? 'true' : undefined"
                :aria-describedby="(fieldErrors?.[field.id] || validationErrors[field.id]) ? `error_${field.id}` : undefined"
                :model-value="formData[field.id]"
                :timezone="resolveDateTimeTimezone(field.property)"
                @update:model-value="formData[field.id] = $event"
                @update:invalid="setDateTimeDraftInvalid(field.id, $event)"
                @update:unparseable="setDateTimeDraftUnparseable(field.id, $event)"
                @vue:unmounted="setDateTimeDraftUnparseable(field.id, false)"
              />
              <MetaDateTimePicker
                :key="`${record?.id ?? ''}:${field.id}:${formControlEpoch}`"
                :model-value="formData[field.id]"
                :timezone="resolveDateTimeTimezone(field.property)"
                :disabled="isFieldReadOnly(field.id)"
                @update:model-value="formData[field.id] = $event"
              />
            </div>
            <span
              v-if="dateTimeZoneHint(resolveDateTimeTimezone(field.property), isZh)"
              class="meta-form-view__tz-hint"
              data-meta-datetime-zone-hint=""
            >{{ dateTimeZoneHint(resolveDateTimeTimezone(field.property), isZh) }}</span>
          </template>
          <select
            v-else-if="field.type === 'select'"
            :id="`field_${field.id}`"
            class="meta-form-view__input"
            :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
            :disabled="isFieldReadOnly(field.id)"
            :aria-required="fieldIsRequired(field) ? 'true' : undefined"
            :aria-invalid="(!!fieldErrors?.[field.id] || !!validationErrors[field.id]) ? 'true' : undefined"
            :aria-describedby="(fieldErrors?.[field.id] || validationErrors[field.id]) ? `error_${field.id}` : undefined"
            :value="formData[field.id] ?? ''"
            @change="formData[field.id] = ($event.target as HTMLSelectElement).value"
          >
            <option value="">—</option>
            <option v-for="opt in field.options ?? []" :key="opt.value" :value="opt.value">{{ opt.value }}</option>
          </select>
          <select
            v-else-if="field.type === 'multiSelect'"
            :id="`field_${field.id}`"
            class="meta-form-view__input meta-form-view__input--multi"
            :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
            multiple
            :disabled="isFieldReadOnly(field.id)"
            :aria-required="fieldIsRequired(field) ? 'true' : undefined"
            :aria-invalid="(!!fieldErrors?.[field.id] || !!validationErrors[field.id]) ? 'true' : undefined"
            :aria-describedby="(fieldErrors?.[field.id] || validationErrors[field.id]) ? `error_${field.id}` : undefined"
            :value="multiSelectValue(field.id)"
            @change="formData[field.id] = multiSelectEventValue($event)"
          >
            <option v-for="opt in field.options ?? []" :key="opt.value" :value="opt.value">{{ opt.value }}</option>
          </select>
          <button
            v-else-if="field.type === 'link'"
            type="button"
            class="meta-form-view__link-btn"
            :disabled="isFieldReadOnly(field.id)"
            @click="emit('open-link-picker', field)"
          >{{ linkButtonLabel(field.id) }}</button>
          <button
            v-else-if="field.type === 'person'"
            type="button"
            class="meta-form-view__link-btn"
            data-test="form-person-picker-open"
            :disabled="isFieldReadOnly(field.id)"
            @click="emit('open-person-picker', field)"
          >{{ linkButtonLabel(field.id) }}</button>
          <div v-else-if="field.type === 'attachment'" class="meta-form-view__attachment-field">
            <div v-if="!isFieldReadOnly(field.id)" class="meta-form-view__attachment-controls">
              <input
                type="file"
                :multiple="attachmentAllowsMultiple(field)"
                :accept="attachmentAccept(field)"
                :disabled="!!attachmentActivity[field.id]"
                class="meta-form-view__file-input"
                @change="onFormFileSelect(field.id, $event)"
              />
              <span class="meta-form-view__attachment-hint">{{ attachmentActionHint(field.id) }}</span>
              <button
                v-if="attachmentList(field.id).length"
                type="button"
                class="meta-form-view__attachment-clear"
                :disabled="!!attachmentActivity[field.id]"
                @click="onClearAttachments(field.id)"
              >{{ lc('cell.clearAll') }}</button>
            </div>
            <span v-if="attachmentActivity[field.id]" class="meta-form-view__uploading">
              {{ attachmentActivityLabel(attachmentActivity[field.id] || 'uploading', isZh) }}
            </span>
            <MetaAttachmentList
              :attachments="attachmentItems(field.id)"
              :removable="!isFieldReadOnly(field.id)"
              empty-label=""
              @remove="onRemoveAttachment(field.id, $event)"
            />
            <div v-if="attachmentOperationErrors[field.id]" class="meta-form-view__field-error">{{ attachmentOperationErrors[field.id] }}</div>
          </div>
          <input
            v-else-if="field.type === 'currency' || field.type === 'percent'"
            :id="`field_${field.id}`"
            class="meta-form-view__input"
            :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
            type="number"
            step="any"
            :disabled="isFieldReadOnly(field.id)"
            :aria-required="fieldIsRequired(field) ? 'true' : undefined"
            :aria-invalid="(!!fieldErrors?.[field.id] || !!validationErrors[field.id]) ? 'true' : undefined"
            :value="formData[field.id] ?? ''"
            @input="onNumberInput(field.id, $event)"
          />
          <div v-else-if="field.type === 'rating'" class="meta-form-view__rating">
            <button
              v-for="n in ratingMaxFor(field)"
              :key="n"
              type="button"
              class="meta-form-view__rating-star"
              :class="{ 'meta-form-view__rating-star--filled': n <= ratingValueFor(field.id) }"
              :disabled="isFieldReadOnly(field.id)"
              @click="onRatingPick(field.id, n)"
            >★</button>
          </div>
          <!-- duration: format-aware text (h:mm / mm:ss) that parses to seconds.
               Parses on `change` (blur/enter), not `input`, so the displayed value
               is not reformatted under the typist's cursor on every keystroke. -->
          <input
            v-else-if="field.type === 'duration'"
            :id="`field_${field.id}`"
            class="meta-form-view__input"
            :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
            type="text"
            inputmode="numeric"
            :placeholder="durationPlaceholderFor(field)"
            :disabled="isFieldReadOnly(field.id)"
            :aria-required="fieldIsRequired(field) ? 'true' : undefined"
            :value="durationDisplayFor(field)"
            @change="onDurationChange(field, ($event.target as HTMLInputElement).value)"
          />
          <input
            v-else-if="field.type === 'url'"
            :id="`field_${field.id}`"
            class="meta-form-view__input"
            :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
            type="url"
            placeholder="https://example.com"
            :disabled="isFieldReadOnly(field.id)"
            :value="formData[field.id] ?? ''"
            @input="formData[field.id] = ($event.target as HTMLInputElement).value"
          />
          <input
            v-else-if="field.type === 'email'"
            :id="`field_${field.id}`"
            class="meta-form-view__input"
            :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
            type="email"
            placeholder="name@example.com"
            :disabled="isFieldReadOnly(field.id)"
            :value="formData[field.id] ?? ''"
            @input="formData[field.id] = ($event.target as HTMLInputElement).value"
          />
          <input
            v-else-if="field.type === 'phone'"
            :id="`field_${field.id}`"
            class="meta-form-view__input"
            :class="{ 'meta-form-view__input--error': !!fieldErrors?.[field.id] || !!validationErrors[field.id] }"
            type="tel"
            placeholder="+86 138 0000 0000"
            :disabled="isFieldReadOnly(field.id)"
            :value="formData[field.id] ?? ''"
            @input="formData[field.id] = ($event.target as HTMLInputElement).value"
          />
          <span v-else class="meta-form-view__readonly-val">{{ readonlyFieldDisplay(field) }}</span>
          <div v-if="!isUnsupported(field.id) && (field.type === 'link' || pickedSummaries[field.id]) && linkPreview(field.id)" class="meta-form-view__link-summary">{{ linkPreview(field.id) }}</div>
          <div v-if="fieldErrors?.[field.id] || validationErrors[field.id]" :id="`error_${field.id}`" class="meta-form-view__field-error">{{ fieldErrors?.[field.id] || validationErrors[field.id] }}</div>
          <div v-if="overtakenFields.has(field.id)" class="meta-form-view__overtaken" role="status" data-form-overtaken>
            {{ formFieldOvertaken(storedDisplay(field), isZh) }}
          </div>
        </div>
        <!-- A4: page navigation. Prev/Next move between render pages; submit
             only appears on the last page so the user reaches every page. On
             a single-page form (no layout / one page) this collapses to today's
             actions row with just submit/reset. -->
        <div v-if="!readOnly" class="meta-form-view__actions">
          <button
            v-if="isMultiPage && !isFirstPage"
            type="button"
            class="meta-form-view__nav"
            data-form-prev
            @click="goToPreviousPage"
          >{{ l('form.previousPage') }}</button>
          <button
            v-if="isMultiPage && !isLastPage"
            type="button"
            class="meta-form-view__nav meta-form-view__nav--next"
            data-form-next
            @click="goToNextPage"
          >{{ l('form.nextPage') }}</button>
          <button
            v-if="!isMultiPage || isLastPage"
            type="submit"
            class="meta-form-view__submit"
            data-form-submit
            :disabled="submitting || hasPendingAttachmentActions"
          >
            {{ submitting ? l('form.saving') : (record ? l('form.save') : l('form.create')) }}
          </button>
          <MtButton v-if="record" class="meta-form-view__reset" @click="resetForm">{{ l('form.reset') }}</MtButton>
        </div>
      </form>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import type {
  FormLayoutConfig,
  LinkedRecordSummary,
  PersonSummary,
  MetaAttachment,
  MetaAttachmentDeleteFn,
  MetaAttachmentUploadFn,
  MultitableCommentPresenceSummary,
  MetaFieldPermission,
  MetaField,
  MetaRecord,
  MetaRowActions,
} from '../types'
import MetaAttachmentList from './MetaAttachmentList.vue'
import MetaCommentAffordance from './MetaCommentAffordance.vue'
import MetaRichLongTextRender from './cells/MetaRichLongTextRender.vue'
import MetaRichLongTextEditor from './cells/MetaRichLongTextEditor.vue'
import { isRichLongTextField } from '../utils/rich-longtext'
import {
  resolveCommentAffordanceStateClass,
  resolveFieldCommentAffordance,
} from '../utils/comment-affordance'
import {
  attachmentAcceptAttr,
  durationSecondsFromInput,
  formatDurationValue,
  resolveAttachmentFieldProperty,
  resolveDurationFieldProperty,
  resolveRatingFieldProperty,
  shouldReplaceAttachmentSelection,
  validateAttachmentSelection,
} from '../utils/field-config'
import { linkActionLabel } from '../utils/link-fields'
import { useLocale } from '../../composables/useLocale'
import {
  formFieldOvertaken, formPageIndicator,
  recordLabel,
  requiredField,
  type MetaRecordLabelKey,
} from '../utils/meta-record-labels'
import {
  metaCoreLabel,
  attachmentActionHint as attachmentActionHintFn,
  attachmentActivityLabel,
  commentForField,
  type MetaCoreLabelKey,
} from '../utils/meta-core-labels'
import {
  formatDateOnlyValue,
  formatFieldDisplay,
  isCheckboxChecked,
  locationAddressValue,
  locationValueFromAddress,
} from '../utils/field-display'
import { businessTodayKey, dateTimeValueToUtcMs, dateTimeZoneHint, resolveDateTimeTimezone } from '../utils/business-timezone'
import MetaDateTimeInput from './cells/MetaDateTimeInput.vue'
import MetaDateTimePicker from './cells/MetaDateTimePicker.vue'
import MsDatePicker from '../../shared/date/MsDatePicker.vue'
import { isSystemField } from '../utils/system-fields'
import { isFieldAlwaysReadOnly, isFieldReadOnlyForPeople } from '../utils/field-permissions'
import { isFieldConditionallyRequired, isFieldVisible } from '../utils/field-visibility'
import { resolveFormPages } from '../utils/form-layout'
import { MtButton } from '../ui'

const props = defineProps<{
  fields: MetaField[]
  hiddenFieldIds?: string[]
  record?: MetaRecord | null
  loading: boolean
  readOnly?: boolean
  submitting?: boolean
  successMessage?: string | null
  errorMessage?: string | null
  fieldErrors?: Record<string, string> | null
  fieldPermissions?: Record<string, MetaFieldPermission> | null
  rowActions?: MetaRowActions | null
  linkSummariesByField?: Record<string, LinkedRecordSummary[]> | null
  personSummariesByField?: Record<string, PersonSummary[]> | null
  attachmentSummariesByField?: Record<string, MetaAttachment[]> | null
  uploadFn?: MetaAttachmentUploadFn
  deleteAttachmentFn?: MetaAttachmentDeleteFn
  canComment?: boolean
  commentPresence?: MultitableCommentPresenceSummary | null
  // A4: optional public-form logic layout (pages / prefill / redirect /
  // confirmation). Absent ⇒ today's flat single-page render (shared with the
  // inline record editor, which never passes this).
  formLayout?: FormLayoutConfig | null
  // A4: create-mode prefill seed (fieldId → value). Merged into formData ONLY
  // when there is no loaded record; it must never override an existing record's
  // data, and the caller is responsible for excluding read-only / system /
  // non-allowlisted fields before passing it.
  initialValues?: Record<string, unknown> | null
  // Goes up when a submit of this form was accepted, together with the record it returned.
  savedCount?: number
  // Fields this page has no control for (the public form cannot pick records or people, or upload files).
  unsupportedFieldIds?: string[]
}>()

const emit = defineEmits<{
  (e: 'submit', data: Record<string, unknown>): void
  (e: 'open-link-picker', field: MetaField): void
  (e: 'open-person-picker', field: MetaField): void
  (e: 'update:dirty', dirty: boolean): void
  (e: 'comment-field', field: MetaField): void
}>()

const { isZh } = useLocale()
const l = (key: MetaRecordLabelKey) => recordLabel(key, isZh.value)
const lc = (key: MetaCoreLabelKey) => metaCoreLabel(key, isZh.value)

const formData = reactive<Record<string, unknown>>({})
const validationErrors = ref<Record<string, string>>({})
const dateDraftInvalid = ref<Record<string, boolean>>({})
const dateTimeDraftUnparseable = ref<Record<string, boolean>>({})
const attachmentActivity = ref<Record<string, 'uploading' | 'removing' | 'clearing'>>({})
const attachmentOperationErrors = ref<Record<string, string>>({})
// What was picked for a record that does not exist yet (`setDraftValue`): shown by name until the form is submitted.
const pickedSummaries = ref<Record<string, Array<{ id: string; display?: string | null }>>>({})
// Typed over by this person and changed in the stored record meanwhile.
const changedElsewhere = ref<Record<string, true>>({})
let submitted: Record<string, unknown> | null = null
const localAttachmentSummaries = ref<Record<string, Record<string, MetaAttachment>>>({})

const fieldsById = computed<Record<string, MetaField | undefined>>(() => {
  const map: Record<string, MetaField | undefined> = {}
  for (const field of props.fields) map[field.id] = field
  return map
})

const editableFields = computed(() => {
  const hidden = new Set(props.hiddenFieldIds ?? [])
  const byId = fieldsById.value
  // `formData` is read inside `isFieldVisible` (via the rule's dependency
  // fieldId), so this computed re-evaluates as the user edits the dependency —
  // conditional fields appear/disappear live. Presentation only: a rule-hidden
  // field is NOT a security boundary (field permissions still apply, above).
  return props.fields.filter(
    (field) =>
      !hidden.has(field.id) &&
      props.fieldPermissions?.[field.id]?.visible !== false &&
      isFieldVisible(field, formData, byId),
  )
})

// A4 (required-IF): is `field` required RIGHT NOW? Static `field.required` OR a
// satisfied `property.requiredWhen` condition (conditional-required, evaluated
// through the same path as visibility). Drives BOTH the submit gate (`validate`)
// and the `aria-required` indicator so the two never disagree. `formData` is
// read inside `isFieldConditionallyRequired`, so anything bound to this
// re-computes live as the user edits the dependency. The hidden-field guarantee
// is structural: both call sites operate on VISIBLE fields only (the template
// renders `currentPageFields` ⊆ `editableFields`; `validate` iterates
// `editableFields`), so a field hidden by a visibility rule is never treated as
// conditionally required.
function fieldIsRequired(field: MetaField): boolean {
  if (field.required) return true
  return isFieldConditionallyRequired(field, formData, fieldsById.value)
}

// A4: render pages, derived from the layout + the FULL visible field list.
// `editableFields` (above) stays the authoritative visible list that
// `validate()` iterates — pages NEVER subset what is validated (that would be a
// silent cross-page skip). `currentPageFields` only drives what is rendered.
const formPages = computed(() => resolveFormPages(props.formLayout ?? null, editableFields.value))
const isMultiPage = computed(() => formPages.value.length > 1)
const currentPageIndex = ref(0)

// Clamp the active page when the resolved page set shrinks (e.g. a conditional
// page empties out as the user edits a dependency) so the index never dangles.
watch(formPages, (pages) => {
  if (currentPageIndex.value > pages.length - 1) {
    currentPageIndex.value = Math.max(0, pages.length - 1)
  }
})

const currentPage = computed(() => formPages.value[currentPageIndex.value] ?? formPages.value[0] ?? null)
const currentPageFields = computed(() => currentPage.value?.fields ?? [])
const renderedFields = computed(() => props.loading
  ? currentPageFields.value.filter(field =>
    dateDraftInvalid.value[field.id] || dateTimeDraftUnparseable.value[field.id],
  )
  : currentPageFields.value)
const isFirstPage = computed(() => currentPageIndex.value <= 0)
const isLastPage = computed(() => currentPageIndex.value >= formPages.value.length - 1)
const pageIndicatorLabel = computed(() => formPageIndicator(currentPageIndex.value + 1, formPages.value.length, isZh.value))

function goToNextPage() {
  if (dateDraftBlocksPageTurn() || isLastPage.value) return
  currentPageIndex.value += 1
}

function goToPreviousPage() {
  if (dateDraftBlocksPageTurn() || isFirstPage.value) return
  currentPageIndex.value -= 1
}

// B4: `isFieldAlwaysReadOnly(field)` is ADDITIVE to `fieldPermissions?.[fieldId]?.readOnly` (the
// server-supplied flag already carrying mirror/system/formula/lookup/rollup readOnly) — see the matching
// comment in MetaGridTable.isEditable / apps/web/src/multitable/utils/field-permissions.ts for the
// defense-in-depth rationale.
function isFieldReadOnly(fieldId: string): boolean {
  const field = props.fields.find((item) => item.id === fieldId) ?? null
  return !!props.readOnly || props.fieldPermissions?.[fieldId]?.readOnly === true || props.rowActions?.canEdit === false || isSystemField(field) || isFieldAlwaysReadOnly(field)
}

const hasUnsavedChanges = computed(() => {
  if (!props.record) return Object.keys(formData).some((k) => !isEmptyFormValue(formData[k]))
  return Object.keys(formData).some((k) => !isSameFormValue(formData[k], props.record!.data[k]))
})

const hasPendingAttachmentActions = computed(() => Object.keys(attachmentActivity.value).length > 0)
const hasInvalidDateDraft = computed(() =>
  Object.values(dateDraftInvalid.value).some(Boolean) ||
  Object.values(dateTimeDraftUnparseable.value).some(Boolean),
)
const formDirty = computed(() => hasUnsavedChanges.value || hasPendingAttachmentActions.value || hasInvalidDateDraft.value)

function formFieldAffordance(fieldId: string) {
  return resolveFieldCommentAffordance(props.commentPresence, fieldId)
}

function formFieldAnchorClass(fieldId: string): string {
  return resolveCommentAffordanceStateClass('meta-form-view__comment-anchor', formFieldAffordance(fieldId))
}

function textControlValue(value: unknown): string {
  return value === null || value === undefined ? '' : String(value)
}

/** A number box (number, currency, percent) holding a draft it cannot read ("-", "1e": `validity.badInput`, whose
 *  value then reads "") leaves the form's value as it is: the stored number, or the last number the box could
 *  read. Held as empty, it would clear the stored number on Save, also from a page of the form no longer shown.
 *  An empty box still clears. The same rule as the drawer's number box (MetaRecordFieldsPanel.vue). */
function onNumberInput(fieldId: string, event: Event) {
  const input = event.target as HTMLInputElement
  if (input.validity.badInput) return
  formData[fieldId] = input.value === '' ? null : Number(input.value)
}

function dateControlText(value: unknown): string {
  if (value === null || value === undefined || value === '') return ''
  return formatDateOnlyValue(value) ?? ''
}

function clearDateDraftState() {
  dateDraftInvalid.value = {}
  dateTimeDraftUnparseable.value = {}
}

function dateInvalidMessage(): string {
  return isZh.value ? '日期无效。' : 'Date is not valid.'
}

function multiSelectValue(fieldId: string): string[] {
  const value = formData[fieldId]
  return Array.isArray(value) ? value.map(String) : []
}

function multiSelectEventValue(event: Event): string[] {
  const select = event.target as HTMLSelectElement
  return Array.from(select.selectedOptions).map((option) => option.value)
}

function isUnsupported(fieldId: string): boolean {
  return props.unsupportedFieldIds?.includes(fieldId) === true
}

const overtakenFields = computed(() => new Set(
  Object.keys(changedElsewhere.value).filter((id) => !isSameFormValue(formData[id], props.record?.data[id])),
))

function storedDisplay(field: MetaField): string {
  return formatFieldDisplay({
    field,
    value: props.record?.data[field.id],
    linkSummaries: props.linkSummariesByField?.[field.id],
    personSummaries: props.personSummariesByField?.[field.id],
    isZh: isZh.value,
  })
}

/** The same record was read again: every field still as it was takes the new value, what was typed stays. */
function mergeRecord(record: MetaRecord, previous: MetaRecord) {
  const overtaken = { ...changedElsewhere.value }
  for (const id of new Set([...Object.keys(formData), ...Object.keys(previous.data), ...Object.keys(record.data)])) {
    const before = previous.data[id]
    const stored = record.data[id]
    if (isSameFormValue(formData[id], before)) {
      if (id in record.data) formData[id] = stored
      else delete formData[id]
      delete overtaken[id]
    } else if (fieldsById.value[id]?.type === 'attachment') {
      // Files uploaded here and not saved yet stay beside the stored ones; files removed here stay removed.
      const old = new Set(idList(before))
      const shown = new Set(idList(formData[id]))
      formData[id] = [
        ...idList(stored).filter((file) => !old.has(file) || shown.has(file)),
        ...[...shown].filter((file) => !old.has(file) && !idList(stored).includes(file)),
      ]
    } else if (!isSameFormValue(before, stored)) {
      overtaken[id] = true
    }
  }
  changedElsewhere.value = overtaken
}

function idList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : value ? [String(value)] : []
}

function syncFromRecord(record: MetaRecord | null | undefined) {
  pickedSummaries.value = {}
  changedElsewhere.value = {}
  Object.keys(formData).forEach((k) => delete formData[k])
  if (record) {
    // Existing record ⇒ load its data. Prefill NEVER applies over a loaded
    // record (the public form is create-only today; this also keeps the shared
    // inline-editor behavior intact).
    Object.assign(formData, { ...record.data })
    return
  }
  // CREATE mode ⇒ seed from prefill. The caller has already filtered the seed
  // to allowlisted, non-read-only, non-system fields; we additionally drop any
  // fieldId that is currently read-only as a last-line guard so prefill can
  // never populate a control the user could not have set.
  const seed = props.initialValues
  if (!seed) return
  for (const [fieldId, value] of Object.entries(seed)) {
    if (value === undefined) continue
    if (isFieldReadOnly(fieldId)) continue
    // 客户反馈 2026-09-24 #4c (S1): a prefilled dateTime (`?prefill_x=2026-09-24 09:00`) is a BUSINESS wall
    // clock (zone rule of the field), normalised here to the UTC instant so the box and the submitted value
    // agree and nothing is read in the browser's zone. Text that is not a date-time is not seeded at all —
    // the box would show empty while the payload carried garbage.
    const field = fieldsById.value[fieldId]
    if (field?.type === 'dateTime' && typeof value === 'string') {
      const ms = dateTimeValueToUtcMs(value, resolveDateTimeTimezone(field.property))
      if (ms === null) continue
      formData[fieldId] = new Date(ms).toISOString()
      continue
    }
    if (field?.type === 'date' && value !== null && value !== '' && formatDateOnlyValue(value) === null) continue
    formData[fieldId] = value
  }
}

const formControlEpoch = ref(0)
function setDateDraftInvalid(fieldId: string, invalid: boolean) {
  if (!!dateDraftInvalid.value[fieldId] === invalid) return
  const next = { ...dateDraftInvalid.value }
  if (invalid) next[fieldId] = true
  else delete next[fieldId]
  dateDraftInvalid.value = next
  if (!invalid && validationErrors.value[fieldId] === dateInvalidMessage()) {
    const errs = { ...validationErrors.value }
    delete errs[fieldId]
    validationErrors.value = errs
  }
}

watch(
  // A4: also re-seed when `initialValues` (prefill) arrives or changes in
  // create-mode — the public form loads the context (and thus the prefill seed)
  // asynchronously, so the seed can land after the initial record watch fires.
  () => [props.record, props.initialValues, props.savedCount] as const,
  ([record, , savedCount], previous) => {
    const previousRecord = previous?.[0]
    if (record && previousRecord && record.id === previousRecord.id && savedCount === previous?.[2]) {
      mergeRecord(record, previousRecord)
      return
    }
    // Typed while the submit was on its way: not part of what was saved.
    const sent = savedCount !== previous?.[2] ? submitted : null
    submitted = null
    const typedSince = sent ? Object.entries(formData).filter(([id, value]) => !isSameFormValue(value, sent[id])) : []
    syncFromRecord(record)
    if (record) Object.assign(formData, Object.fromEntries(typedSince))
    validationErrors.value = {}
    attachmentOperationErrors.value = {}
    if (record?.id !== previousRecord?.id) {
      localAttachmentSummaries.value = {}
      attachmentActivity.value = {}
      clearDateDraftState()
    }
  },
  { immediate: true },
)

watch(
  formDirty,
  (dirty) => {
    emit('update:dirty', dirty)
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  emit('update:dirty', false)
})

function validate(): boolean {
  const errs: Record<string, string> = {}
  // Iterate the FULL visible field list (NOT the current page) so a required
  // field on another page can never slip through unvalidated. A field counts as
  // required if it is statically `required` OR its `requiredWhen` condition holds
  // (`fieldIsRequired`). Because this list is the VISIBLE set, a field hidden by
  // a visibility rule is excluded here and so can never block submit when its
  // requiredWhen condition is (vacuously) satisfied.
  for (const f of editableFields.value) {
    const v = formData[f.id]
    if (isUnsupported(f.id)) continue
    if (fieldIsRequired(f) && isEmptyFormValue(v)) {
      errs[f.id] = requiredField(f.name, isZh.value)
    }
    // B2 (客户反馈 2026-09-24 #4c): a dateTime box holding non-empty text the parser rejects — touched or
    // half-typed — is a validation error. `formData` still holds the previous (or no) value, and submitting
    // THAT over a visible garbage draft would silently drop what the person typed.
    if (f.type === 'dateTime' && dateTimeDraftUnparseable.value[f.id]) {
      errs[f.id] = lc('cell.dateTimeInvalid')
    }
    if (f.type === 'date' && dateDraftInvalid.value[f.id]) {
      errs[f.id] = dateInvalidMessage()
    }
  }
  validationErrors.value = errs
  return Object.keys(errs).length === 0
}

// B2: per-field dateTime draft state from MetaDateTimeInput. `unparseable` is the LIVE gate `validate()`
// blocks submit on; `invalid` (a commit was attempted on the garbage) shows the inline error at once through
// `validationErrors` (same slot as the required-field error). Both are cleared by MetaDateTimeInput the
// moment the text parses / empties / the value changes from outside.
function clearDateTimeError(fieldId: string) {
  const message = lc('cell.dateTimeInvalid')
  if (validationErrors.value[fieldId] !== message) return
  const errs = { ...validationErrors.value }
  delete errs[fieldId]
  validationErrors.value = errs
}
function setDateTimeDraftUnparseable(fieldId: string, unparseable: boolean) {
  const next = { ...dateTimeDraftUnparseable.value }
  if (unparseable) next[fieldId] = true
  else delete next[fieldId]
  dateTimeDraftUnparseable.value = next
  // Parseable again → the error `validate()` may have raised on a never-blurred draft goes too.
  if (!unparseable) clearDateTimeError(fieldId)
}
function setDateTimeDraftInvalid(fieldId: string, invalid: boolean) {
  if (!invalid) {
    clearDateTimeError(fieldId)
    return
  }
  validationErrors.value = { ...validationErrors.value, [fieldId]: lc('cell.dateTimeInvalid') }
}

function dateDraftBlocksPageTurn(): boolean {
  return currentPageFields.value.some(field =>
    dateDraftInvalid.value[field.id] || dateTimeDraftUnparseable.value[field.id],
  )
}

// A4: index of the first page that contains a field with a validation error,
// or -1 when none. Used to jump the user to the page where the error lives so a
// cross-page required-field block is actually visible.
function firstInvalidPageIndex(errs: Record<string, string>): number {
  const invalid = new Set(Object.keys(errs))
  if (invalid.size === 0) return -1
  const pages = formPages.value
  for (let i = 0; i < pages.length; i += 1) {
    if (pages[i].fields.some((field) => invalid.has(field.id))) return i
  }
  return -1
}

function onSubmit() {
  if (props.loading) return
  if (!validate()) {
    if (dateDraftBlocksPageTurn()) return
    // Jump to the first page carrying an error (validationErrors persists across
    // the switch, so the inline error is visible after the jump).
    const target = firstInvalidPageIndex(validationErrors.value)
    if (target >= 0) currentPageIndex.value = target
    return
  }
  submitted = { ...formData }
  emit('submit', buildSubmitPayload())
}

function resetForm() {
  if (hasUnsavedChanges.value && !confirm(l('form.discardConfirm'))) return
  syncFromRecord(props.record)
  validationErrors.value = {}
  clearDateDraftState()
  formControlEpoch.value += 1
}

function linkButtonLabel(fieldId: string): string {
  const count = linkSummaryCount(fieldId)
  const field = props.fields.find((item) => item.id === fieldId) ?? null
  return linkActionLabel(field, count, isZh.value)
}

function ratingMaxFor(field: MetaField): number {
  return resolveRatingFieldProperty(field.property).max
}

function ratingValueFor(fieldId: string): number {
  const v = formData[fieldId]
  const num = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(num)) return 0
  return Math.max(0, Math.round(num))
}

function onRatingPick(fieldId: string, value: number) {
  formData[fieldId] = value === ratingValueFor(fieldId) ? null : value
}

// --- duration (seconds-backed) form helpers ---
function durationPlaceholderFor(field: MetaField): string {
  return resolveDurationFieldProperty(field.property).durationFormat
}

function durationDisplayFor(field: MetaField): string {
  const v = formData[field.id]
  const num = typeof v === 'number' ? v : Number(v)
  if (v === null || v === undefined || v === '' || !Number.isFinite(num)) return ''
  return formatDurationValue(num, resolveDurationFieldProperty(field.property).durationFormat)
}

function onDurationChange(field: MetaField, raw: string) {
  formData[field.id] = durationSecondsFromInput(raw, resolveDurationFieldProperty(field.property).durationFormat)
}

function linkPreview(fieldId: string): string {
  const summaries = pickedSummaries.value[fieldId] ?? props.linkSummariesByField?.[fieldId] ?? []
  if (summaries.length) return summaries.map((item) => item.display || item.id).join(', ')
  const raw = formData[fieldId] ?? props.record?.data[fieldId]
  const ids = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : []
  return ids.join(', ')
}

function linkSummaryCount(fieldId: string): number {
  const summaries = pickedSummaries.value[fieldId] ?? props.linkSummariesByField?.[fieldId] ?? []
  if (summaries.length) return summaries.length
  const raw = formData[fieldId] ?? props.record?.data[fieldId]
  return Array.isArray(raw) ? raw.length : raw ? 1 : 0
}

function readonlyFieldDisplay(field: MetaField): string {
  return formatFieldDisplay({
    field,
    value: formData[field.id] ?? props.record?.data[field.id],
    linkSummaries: props.linkSummariesByField?.[field.id],
    personSummaries: props.personSummariesByField?.[field.id],
    attachmentSummaries: props.attachmentSummariesByField?.[field.id],
    isZh: isZh.value,
  })
}

function buildSubmitPayload(): Record<string, unknown> {
  // One field the server does not take from a person (a formula, a mirrored link, a read-only column) refuses the whole
  // form. The other fields all go, changed or not: the server checks the required ones against what it is sent.
  const stored = props.record?.data
  return Object.fromEntries(
    Object.entries(formData).filter(([fieldId, value]) => {
      const field = fieldsById.value[fieldId]
      if (isUnsupported(fieldId) || props.fieldPermissions?.[fieldId]?.readOnly === true) return false
      if (field && (isSystemField(field) || isFieldReadOnlyForPeople(field))) return false
      return !(stored && value == null && stored[fieldId] == null)
    }),
  )
}

/** A record or person picked for a record that does not exist yet: kept in the draft and sent with it. */
function setDraftValue(fieldId: string, ids: string[], summaries: Array<{ id: string; display?: string | null }>) {
  if (props.record) return
  formData[fieldId] = ids
  pickedSummaries.value = { ...pickedSummaries.value, [fieldId]: summaries }
}

defineExpose({
  setDraftValue,
  draftValue: (fieldId: string) => (props.record ? undefined : formData[fieldId]),
  draftSummaries: (fieldId: string) => (props.record ? undefined : pickedSummaries.value[fieldId]),
})

function attachmentList(fieldId: string): string[] {
  const raw = formData[fieldId] ?? props.record?.data[fieldId]
  if (Array.isArray(raw)) return raw.map(String)
  if (raw) return [String(raw)]
  return []
}

function attachmentItems(fieldId: string): MetaAttachment[] {
  const summaryMap = new Map((props.attachmentSummariesByField?.[fieldId] ?? []).map((attachment) => [attachment.id, attachment]))
  for (const attachment of Object.values(localAttachmentSummaries.value[fieldId] ?? {})) {
    summaryMap.set(attachment.id, attachment)
  }
  return attachmentList(fieldId).map((id) => summaryMap.get(id) ?? ({
    id,
    filename: id,
    mimeType: 'application/octet-stream',
    size: 0,
    url: '',
    thumbnailUrl: null,
    uploadedAt: '',
  }))
}

function attachmentActionHint(fieldId: string): string {
  // T3B1 (F-T3B-B): reuse the T3A2 meta-core-labels helper with mode='add'
  // so this surface does not re-implement the ternary chain. Non-attachment
  // fields fall back to the multi-file add copy (matches the old behavior of
  // the inline string before the refactor).
  const field = props.fields.find((item) => item.id === fieldId)
  if (!field || field.type !== 'attachment') {
    return attachmentActionHintFn(true, false, isZh.value, 'add')
  }
  return attachmentActionHintFn(
    attachmentAllowsMultiple(field),
    attachmentList(fieldId).length > 0,
    isZh.value,
    'add',
  )
}

async function onFormFileSelect(fieldId: string, e: Event) {
  const input = e.target as HTMLInputElement
  const files = input.files
  if (!files?.length) return
  clearAttachmentOperationError(fieldId)
  const field = props.fields.find((item) => item.id === fieldId)
  if (field) {
    const validationError = validateAttachmentSelection(field, files, attachmentList(fieldId).length, isZh.value)
    if (validationError) {
      setAttachmentOperationError(fieldId, validationError)
      input.value = ''
      return
    }
  }
  if (!props.uploadFn) {
    setAttachmentOperationError(fieldId, lc('cell.uploadFailed'))
    input.value = ''
    return
  }
  // The form can move to another record while the upload runs (its draft discarded): every file goes to the
  // record it started on, and the result lands in the form only while that record is still the form's.
  const recordId = props.record?.id
  const same = () => props.record?.id === recordId
  setAttachmentActivity(fieldId, 'uploading')
  try {
    const existing = attachmentList(fieldId)
    const replaceExisting = field ? shouldReplaceAttachmentSelection(field, files, existing.length) : false
    const newIds: string[] = []
    for (const file of Array.from(files)) {
      const attachment = await props.uploadFn(file, {
        recordId,
        fieldId,
      })
      if (same()) rememberLocalAttachment(fieldId, attachment)
      newIds.push(attachment.id)
    }
    if (same()) formData[fieldId] = replaceExisting ? newIds : [...existing, ...newIds]
  } catch (error: any) {
    if (same()) setAttachmentOperationError(fieldId, error?.message ?? lc('cell.uploadFailed'))
  } finally {
    if (same()) setAttachmentActivity(fieldId)
    input.value = ''
  }
}

async function onRemoveAttachment(fieldId: string, attachmentId: string) {
  clearAttachmentOperationError(fieldId)
  // As for an upload: the delete is the record's it started on, and its result the form's only while it is.
  const recordId = props.record?.id
  const same = () => props.record?.id === recordId
  if (props.deleteAttachmentFn) {
    setAttachmentActivity(fieldId, 'removing')
    try {
      await props.deleteAttachmentFn(attachmentId, {
        recordId,
        fieldId,
      })
    } catch (error: any) {
      if (same()) {
        setAttachmentOperationError(fieldId, error?.message ?? lc('cell.removeFailed'))
        setAttachmentActivity(fieldId)
      }
      return
    }
    if (!same()) return
    setAttachmentActivity(fieldId)
  }
  formData[fieldId] = attachmentList(fieldId).filter((id) => id !== attachmentId)
  forgetLocalAttachment(fieldId, attachmentId)
}

async function onClearAttachments(fieldId: string) {
  const existingIds = attachmentList(fieldId)
  if (!existingIds.length) return
  clearAttachmentOperationError(fieldId)
  // As for an upload: the deletes are the record's it started on, and the result the form's only while it is.
  const recordId = props.record?.id
  const same = () => props.record?.id === recordId
  if (props.deleteAttachmentFn) {
    setAttachmentActivity(fieldId, 'clearing')
    try {
      for (const attachmentId of existingIds) {
        await props.deleteAttachmentFn(attachmentId, {
          recordId,
          fieldId,
        })
        if (same()) forgetLocalAttachment(fieldId, attachmentId)
      }
    } catch (error: any) {
      if (same()) {
        setAttachmentOperationError(fieldId, error?.message ?? lc('cell.clearFailed'))
        setAttachmentActivity(fieldId)
      }
      return
    }
    if (!same()) return
    setAttachmentActivity(fieldId)
  }
  formData[fieldId] = []
}

function attachmentAccept(field: MetaField): string | undefined {
  return attachmentAcceptAttr(field)
}

function attachmentAllowsMultiple(field: MetaField): boolean {
  return resolveAttachmentFieldProperty(field.property).maxFiles !== 1
}

function setAttachmentActivity(fieldId: string, activity?: 'uploading' | 'removing' | 'clearing') {
  const next = { ...attachmentActivity.value }
  if (activity) next[fieldId] = activity
  else delete next[fieldId]
  attachmentActivity.value = next
}

function setAttachmentOperationError(fieldId: string, message: string) {
  attachmentOperationErrors.value = {
    ...attachmentOperationErrors.value,
    [fieldId]: message,
  }
}

function clearAttachmentOperationError(fieldId: string) {
  if (!attachmentOperationErrors.value[fieldId]) return
  const next = { ...attachmentOperationErrors.value }
  delete next[fieldId]
  attachmentOperationErrors.value = next
}

function rememberLocalAttachment(fieldId: string, attachment: MetaAttachment) {
  localAttachmentSummaries.value = {
    ...localAttachmentSummaries.value,
    [fieldId]: {
      ...(localAttachmentSummaries.value[fieldId] ?? {}),
      [attachment.id]: attachment,
    },
  }
}

function forgetLocalAttachment(fieldId: string, attachmentId: string) {
  const current = localAttachmentSummaries.value[fieldId]
  if (!current?.[attachmentId]) return
  const nextFieldMap = { ...current }
  delete nextFieldMap[attachmentId]
  localAttachmentSummaries.value = {
    ...localAttachmentSummaries.value,
    [fieldId]: nextFieldMap,
  }
}

function isEmptyFormValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  return false
}

function isSameFormValue(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    const leftValues = Array.isArray(left) ? left.map(String) : left == null ? [] : [String(left)]
    const rightValues = Array.isArray(right) ? right.map(String) : right == null ? [] : [String(right)]
    if (leftValues.length !== rightValues.length) return false
    return leftValues.every((value, index) => value === rightValues[index])
  }
  if (left && right && typeof left === 'object' && typeof right === 'object') return JSON.stringify(left) === JSON.stringify(right)
  return left === right
}
</script>

<style scoped>
.meta-form-view { padding: 16px 24px; overflow-y: auto; flex: 1; }
.meta-form-view__loading { text-align: center; padding: 32px; color: #999; }
.meta-form-view__readonly-banner { padding: 8px 12px; background: #fdf6ec; color: #e6a23c; border-radius: 4px; font-size: 12px; margin-bottom: 12px; }
.meta-form-view__success { padding: 8px 12px; background: #f0f9eb; color: #67c23a; border-radius: 4px; font-size: 12px; margin-bottom: 12px; }
.meta-form-view__error { padding: 8px 12px; background: #fef0f0; color: #f56c6c; border-radius: 4px; font-size: 12px; margin-bottom: 12px; }
.meta-form-view__form { max-width: 560px; }
.meta-form-view__unsupported { margin: 0; color: #64748b; font-size: 13px; }
.meta-form-view__overtaken { margin-top: 4px; color: #b45309; font-size: 12px; overflow-wrap: anywhere; }
.meta-form-view__field { margin-bottom: 16px; }
.meta-form-view__label-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
.meta-form-view__label { display: block; font-size: 13px; font-weight: 500; color: #333; }
.meta-form-view__comment-anchor { display: inline-flex; align-items: center; justify-content: center; min-width: 28px; height: 24px; padding: 0 6px; border: 1px solid #d8e1ee; border-radius: 999px; background: #fff; cursor: pointer; color: #64748b; }
.meta-form-view__comment-anchor:hover { border-color: #93c5fd; background: #eff6ff; color: #2563eb; }
.meta-form-view__comment-anchor--active { border-color: var(--ms-color-comment-active-border); background: var(--ms-color-comment-active-bg); color: var(--ms-color-comment-active-text); }
.meta-form-view__comment-anchor--idle { border-color: #d8e1ee; background: #fff; color: #64748b; }
.meta-form-view__input { width: 100%; padding: 6px 10px; border: 1px solid #ddd; border-radius: 4px; font-size: 13px; }
.meta-form-view__date { width: 100%; }
.meta-form-view__date :deep(.ms-date) { display: flex; width: 100%; }
.meta-form-view__date :deep(.ms-date__field) { width: 100%; }
.meta-form-view__date :deep(.ms-date__input) { flex: 1 1 auto; width: auto; min-width: 0; }
.meta-form-view__tz-hint { display: inline-block; margin-top: 4px; font-size: 12px; color: #909399; }
/* dateTime composite (客户反馈 2026-09-24 #4c): the strict text box takes the width, the picker button sits beside it. */
.meta-form-view__datetime { display: flex; align-items: center; gap: 6px; }
.meta-form-view__datetime .meta-form-view__input { flex: 1; min-width: 0; }
.meta-form-view__input--multi { min-height: 110px; }
.meta-form-view__textarea {
  width: 100%; min-height: 120px; padding: 8px 10px; border: 1px solid #ddd; border-radius: 4px;
  font-size: 13px; line-height: 1.5; resize: vertical; white-space: pre-wrap;
}
.meta-form-view__input--error { border-color: #f56c6c; background: #fff7f7; }
.meta-form-view__input:disabled { background: #f5f7fa; color: #999; cursor: not-allowed; }
.meta-form-view__textarea:disabled { background: #f5f7fa; color: #999; cursor: not-allowed; }
.meta-form-view__check { display: flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer; }
.meta-form-view__link-btn { padding: 6px 12px; border: 1px solid #409eff; border-radius: 4px; background: #ecf5ff; color: #409eff; cursor: pointer; font-size: 13px; }
.meta-form-view__link-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.meta-form-view__link-summary { margin-top: 6px; font-size: 12px; color: #606266; }
.meta-form-view__attachment-field { display: flex; flex-direction: column; gap: 6px; }
.meta-form-view__attachment-controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.meta-form-view__file-input { font-size: 12px; }
.meta-form-view__attachment-hint { font-size: 12px; color: #606266; }
.meta-form-view__attachment-clear { border: none; background: none; color: #e67e22; cursor: pointer; font-size: 12px; }
.meta-form-view__attachment-clear:disabled { opacity: 0.5; cursor: not-allowed; }
.meta-form-view__uploading { font-size: 12px; color: #409eff; }
.meta-form-view__readonly-val { color: #999; font-size: 13px; }
.meta-form-view__field-error { margin-top: 6px; color: #f56c6c; font-size: 12px; }
.meta-form-view__page-header { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.meta-form-view__page-title { font-size: 16px; font-weight: 600; color: #1f2937; }
.meta-form-view__page-indicator { font-size: 12px; color: #94a3b8; white-space: nowrap; }
.meta-form-view__page-description { margin: 0 0 16px; font-size: 13px; color: #64748b; }
.meta-form-view__actions { display: flex; gap: 8px; margin-top: 16px; }
/* .meta-form-view__nav / __nav--next: left bespoke (UI-P2-1c batch7 scope decision). Both share the
   base `.meta-form-view__nav` class (shared-class rule: all sharers migrate together or the group
   defers), and __nav--next is a soft-tinted variant (#ecf5ff bg / #409eff border+text) with no clean
   MtButton mapping — primary(filled)/ghost(borderless) are both a visible, subjective change, same
   deferred category as the soft-tinted `create` buttons in MetaGalleryView/Kanban/Timeline (see
   multitable-ui-p2-1c-completion-verification-20260707.md §3). Migrating __nav alone (dropping the
   shared class) would leave prev/next visually inconsistent within the same actions row, so the pair
   stays bespoke pending an owner-decided soft variant. */
.meta-form-view__nav { padding: 8px 18px; border: 1px solid #cbd5e1; border-radius: 4px; background: #fff; font-size: 13px; cursor: pointer; color: #334155; }
.meta-form-view__nav:hover { background: #f1f5f9; }
.meta-form-view__nav--next { border-color: #409eff; color: #409eff; background: #ecf5ff; }
.meta-form-view__nav--next:hover { background: #d9ecff; }
/* .meta-form-view__submit: left bespoke — `type="submit"` (relies on native form submission via
   @submit.prevent="onSubmit" on the <form>); MtButton always renders `type="button"`, so swapping it
   in would NOT be byte-equivalent (native browser submit semantics — e.g. Enter-key-triggered submit
   from a focused text input — would silently stop working). Out of scope by design (UI-P2-1c batch7). */
.meta-form-view__submit { padding: 8px 24px; background: #409eff; color: #fff; border: none; border-radius: 4px; font-size: 14px; cursor: pointer; }
.meta-form-view__submit:hover:not(:disabled) { background: #66b1ff; }
.meta-form-view__submit:disabled { opacity: 0.6; cursor: not-allowed; }
/* .meta-form-view__reset: the Reset control is now <MtButton> (ghost, token-styled) — UI-P2-1c batch7.
   Its bespoke hex CSS was removed to avoid double-styling the MtButton root; class kept for selector
   stability (no test currently selects it, but existing multitable-form-view.spec.ts does). */
.meta-form-view__rating { display: inline-flex; gap: 2px; align-items: center; }
.meta-form-view__rating-star {
  border: none; background: none; padding: 0 1px; cursor: pointer;
  font-size: 22px; color: #d6d6d6; line-height: 1;
}
.meta-form-view__rating-star--filled { color: #f5a623; }
.meta-form-view__rating-star:disabled { cursor: not-allowed; }
.meta-form-view__rating-star:hover:not(:disabled) { color: #f5a623; }
</style>
