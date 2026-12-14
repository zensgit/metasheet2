<template>
  <div class="approval-handler-fields" data-testid="approval-handler-fields">
    <p v-if="fieldAccess == null" class="approval-handler-fields__hint" data-testid="approval-handler-access-unavailable">{{ t.handlerAccessUnavailable }}</p>
    <el-form-item
      v-for="state in states"
      :key="state.field.id"
      :label="state.field.label"
      :required="state.required"
      :data-testid="`approval-handler-field-${state.field.id}`"
    >
      <template v-if="state.editable">
        <el-input
          v-if="state.field.type === 'text' || state.field.type === 'textarea'"
          :model-value="textValue(state.value)"
          :type="state.field.type === 'textarea' ? 'textarea' : 'text'"
          :rows="3"
          :placeholder="state.field.placeholder"
          :aria-label="state.field.label"
          :disabled="disabled"
          @update:model-value="update(state.field.id, $event)"
        />
        <el-input-number
          v-else-if="state.field.type === 'number'"
          :model-value="numberValue(state.value)"
          v-bind="numberFieldProps(state.field)"
          :aria-label="state.field.label"
          :disabled="disabled"
          @update:model-value="update(state.field.id, $event)"
        />
        <el-date-picker
          v-else-if="state.field.type === 'date' || state.field.type === 'datetime'"
          :model-value="dateValue(state.value)"
          :type="state.field.type === 'date' ? 'date' : 'datetime'"
          :value-format="state.field.type === 'date' ? APPROVAL_CIVIL_DATE_VALUE_FORMAT : undefined"
          :default-time="datetimeDefaultTime"
          :format="state.field.type === 'datetime' ? APPROVAL_DATETIME_DISPLAY_FORMAT : undefined"
          :aria-label="state.field.label"
          :disabled="disabled"
          @update:model-value="update(state.field.id, $event)"
        />
        <el-select
          v-else-if="state.field.type === 'select' || state.field.type === 'multi-select'"
          :model-value="state.value"
          :multiple="state.field.type === 'multi-select'"
          :placeholder="state.field.placeholder"
          :aria-label="state.field.label"
          :disabled="disabled"
          clearable
          @update:model-value="update(state.field.id, $event)"
        >
          <el-option v-for="option in state.field.options ?? []" :key="option.value" :label="option.label" :value="option.value" />
        </el-select>
        <ApprovalUserPicker
          v-else-if="state.field.type === 'user'"
          :model-value="userValue(state.value, state.field)"
          :multiple="state.field.props?.selection === 'multi'"
          :max-selections="maxSelections(state.field)"
          :excluded-user-ids="state.field.props?.allowSelf === true || !currentUserId ? [] : [currentUserId]"
          :initial-options="userOptions(state.value)"
          :aria-label="state.field.label"
          :disabled="disabled"
          @update:model-value="update(state.field.id, $event)"
          @update:multiple-model-value="update(state.field.id, $event)"
        />
        <div v-else-if="state.field.type === 'date_range'" class="approval-handler-fields__range">
          <el-date-picker
            :model-value="rangeEndpoint(state.value, 'start')"
            :type="dateRangePickerElementType(state.field.props?.dateType)"
            :value-format="dateRangePickerValueFormat(state.field.props?.dateType)"
            :placeholder="rangeLabel(state.field, 'startLabel', t.handlerRangeStart)"
            :aria-label="rangeLabel(state.field, 'startLabel', t.handlerRangeStart)"
            :disabled="disabled"
            @update:model-value="updateRange(state, 'start', $event)"
          />
          <el-date-picker
            :model-value="rangeEndpoint(state.value, 'end')"
            :type="dateRangePickerElementType(state.field.props?.dateType)"
            :value-format="dateRangePickerValueFormat(state.field.props?.dateType)"
            :placeholder="rangeLabel(state.field, 'endLabel', t.handlerRangeEnd)"
            :aria-label="rangeLabel(state.field, 'endLabel', t.handlerRangeEnd)"
            :disabled="disabled"
            @update:model-value="updateRange(state, 'end', $event)"
          />
          <span>{{ rangeLabel(state.field, 'durationLabel', t.handlerRangeDuration) }}: {{ rangeDuration(state) }}</span>
        </div>
      </template>
      <div v-else class="approval-handler-fields__readonly" :data-testid="`approval-handler-readonly-${state.field.id}`">
        <span>{{ displayValue(state) }}</span>
        <small>{{ state.reason === 'unsupported' ? t.handlerUnsupportedField : state.reason === 'unavailable' ? t.handlerAccessUnavailable : t.handlerReadonlyField }}</small>
      </div>
      <small v-if="state.required && isEmptyValue(state.value)" class="approval-handler-fields__required" data-testid="approval-handler-required-error">
        {{ state.editable ? t.handlerRequiredField : t.handlerRequiredUnavailable }}
      </small>
    </el-form-item>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { FormField, FormSchema, NodeFieldAccess } from '../../types/approval'
import { useLocale } from '../../composables/useLocale'
import { numberFieldProps } from '../../approvals/numberFieldProps'
import { APPROVAL_CIVIL_DATE_VALUE_FORMAT, APPROVAL_DATETIME_DISPLAY_FORMAT, approvalDatetimeDefaultTime } from '../../approvals/datePickerFormat'
import { computeDateRangeDurationText, dateRangePickerElementType, dateRangePickerValueFormat } from '../../approvals/dateRangeField'
import { buildDisplayFields } from '../../approvals/detailField'
import { isEmptyValue } from '../../approvals/fieldVisibility'
import { getResolvedUserName } from '../../approvals/directoryResolve'
import ApprovalUserPicker from '../../approvals/components/ApprovalUserPicker.vue'
import { handlerFieldStates, type HandlerFieldState } from './handlerFields'
import { DETAIL_EN, DETAIL_ZH } from './approvalDetailLabels'

const props = defineProps<{
  schema?: FormSchema | null
  snapshot?: Record<string, unknown> | null
  independent?: boolean
  fieldAccess?: Record<string, NodeFieldAccess> | null
  modelValue: Record<string, unknown>
  currentUserId: string | null
  disabled: boolean
}>()
const datetimeDefaultTime = approvalDatetimeDefaultTime()
const emit = defineEmits<{ (event: 'update:modelValue', value: Record<string, unknown>): void }>()
const { isZh } = useLocale()
const t = computed(() => isZh.value ? DETAIL_ZH : DETAIL_EN)
const states = computed(() => handlerFieldStates(props.schema, props.snapshot, props.fieldAccess, props.modelValue, props.independent))

function update(id: string, value: unknown): void {
  if (props.disabled || !states.value.some(state => state.field.id === id && state.editable)) return
  emit('update:modelValue', { ...props.modelValue, [id]: value ?? null })
}
function dateValue(value: unknown): string | Date | undefined {
  return typeof value === 'string' || value instanceof Date ? value : undefined
}
function textValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}
function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined
}
function maxSelections(field: FormField): number | undefined {
  return typeof field.props?.maxSelections === 'number' ? field.props.maxSelections : undefined
}
function userValue(value: unknown, field: FormField): string | string[] | null {
  return field.props?.selection === 'multi' ? userIds(value) : typeof value === 'string' ? value : null
}
function userIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : typeof value === 'string' ? [value] : []
}
function userOptions(value: unknown) {
  return userIds(value).map(id => ({ id, name: getResolvedUserName(id) ?? '', email: '' }))
}
function rangeEndpoint(value: unknown, endpoint: 'start' | 'end'): string {
  return value && typeof value === 'object' ? textValue((value as Record<string, unknown>)[endpoint]) : ''
}
function updateRange(state: HandlerFieldState, endpoint: 'start' | 'end', value: string | null): void {
  update(state.field.id, { start: rangeEndpoint(state.value, 'start'), end: rangeEndpoint(state.value, 'end'), [endpoint]: value ?? '' })
}
function rangeLabel(field: FormField, key: string, fallback: string): string {
  return textValue(field.props?.[key]) || fallback
}
function rangeDuration(state: HandlerFieldState): string {
  return computeDateRangeDurationText(state.field.props?.dateType, rangeEndpoint(state.value, 'start'), rangeEndpoint(state.value, 'end'), isZh.value) ?? '—'
}
function displayValue(state: HandlerFieldState): string {
  // The original form above remains the full read-only view; complex values are never dumped as JSON.
  return buildDisplayFields({ fields: [state.field] }, { [state.field.id]: state.value }, {
    isZh: isZh.value, attachmentPipelineEnabled: true, resolveUserName: getResolvedUserName,
  })[0]?.value || '—'
}
</script>

<style scoped>
.approval-handler-fields :deep(.el-select),
.approval-handler-fields :deep(.el-date-editor),
.approval-handler-fields :deep(.el-input-number) { width: 100%; }
.approval-handler-fields__range,
.approval-handler-fields__readonly { display: flex; flex-direction: column; gap: 8px; width: 100%; }
.approval-handler-fields__hint,
.approval-handler-fields__readonly small { color: var(--el-text-color-secondary); }
.approval-handler-fields__required { display: block; color: var(--el-color-danger); }
</style>
