<template>
  <Teleport to="body">
    <div v-if="visible" class="meta-bulk-edit-overlay" @click.self="onCancel">
      <div class="meta-bulk-edit-modal" role="dialog" :aria-label="title">
        <div class="meta-bulk-edit__header">
          <strong>{{ title }}</strong>
          <MtIconButton class="meta-bulk-edit__close" :aria-label="b('bulk.close')" @click="onCancel">&times;</MtIconButton>
        </div>

        <div class="meta-bulk-edit__body">
          <p class="meta-bulk-edit__hint">{{ summary }}</p>

          <label class="meta-bulk-edit__row">
            <span class="meta-bulk-edit__label">{{ b('bulk.field') }}</span>
            <select
              v-model="selectedFieldId"
              class="meta-bulk-edit__select"
              :disabled="busy"
              :aria-label="b('bulk.fieldAria')"
              @change="onFieldChange"
            >
              <option value="">{{ b('bulk.chooseField') }}</option>
              <option v-for="field in eligibleFields" :key="field.id" :value="field.id">
                {{ field.name }}
              </option>
            </select>
          </label>
          <p v-if="!eligibleFields.length" class="meta-bulk-edit__hint meta-bulk-edit__hint--muted">
            {{ b('bulk.noEditableFields') }}
          </p>

          <div v-if="mode === 'set' && selectedField" class="meta-bulk-edit__row">
            <span class="meta-bulk-edit__label">{{ b('bulk.value') }}</span>
            <div class="meta-bulk-edit__value-wrap">
              <!--
                Intentionally NOT wiring @confirm to onApply: MetaCellEditor
                fires `confirm` on select/boolean `@change` (cells/MetaCellEditor.vue:113,124),
                which would silently submit the bulk patch the moment the
                user opens the select dropdown or toggles a checkbox. Bulk
                edit must require an explicit "Set value" click.
              -->
              <MetaCellEditor
                :field="selectedField"
                :model-value="value"
                @update:model-value="value = $event"
                @cancel="onCancel"
              />
            </div>
          </div>
          <div v-else-if="mode === 'clear' && selectedField" class="meta-bulk-edit__row">
            <span class="meta-bulk-edit__label">{{ b('bulk.action') }}</span>
            <span class="meta-bulk-edit__hint">
              <span>{{ clearHintPrefix }}</span><strong>{{ selectedField.name }}</strong><span>{{ clearHintSuffix }}</span>
            </span>
          </div>

          <div v-if="error" class="meta-bulk-edit__error" role="alert">{{ error }}</div>
          <div v-if="resultMessage" class="meta-bulk-edit__success" role="status">{{ resultMessage }}</div>
        </div>

        <div class="meta-bulk-edit__actions">
          <MtButton class="meta-bulk-edit__btn" :disabled="busy" @click="onCancel">{{ b('bulk.cancel') }}</MtButton>
          <MtButton
            variant="primary"
            class="meta-bulk-edit__btn meta-bulk-edit__btn--primary"
            :disabled="!canSubmit || busy"
            @click="onApply"
          >
            {{ submitLabel }}
          </MtButton>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { MtButton, MtIconButton } from '../ui'
import type { MetaField } from '../types'
import {
  bulkClearHintPrefix,
  bulkClearHintSuffix,
  bulkEditLabel,
  bulkSummary,
} from '../utils/meta-bulk-edit-labels'
import { isFieldBulkEditable } from '../utils/field-permissions'
import MetaCellEditor from './cells/MetaCellEditor.vue'

const props = defineProps<{
  visible: boolean
  mode: 'set' | 'clear'
  fields: MetaField[]
  canEdit: boolean
  fieldPermissions?: Record<string, { readOnly?: boolean }>
  recordIds: string[]
  busy?: boolean
  error?: string | null
  resultMessage?: string | null
}>()

const emit = defineEmits<{
  (e: 'apply', payload: { mode: 'set' | 'clear'; fieldId: string; value: unknown; recordIds: string[] }): void
  (e: 'cancel'): void
}>()

const selectedFieldId = ref<string>('')
const value = ref<unknown>('')
const { isZh } = useLocale()
const b = (key: Parameters<typeof bulkEditLabel>[0]) => bulkEditLabel(key, isZh.value)

const eligibleFields = computed(() =>
  props.fields.filter((field) =>
    isFieldBulkEditable({
      field,
      canEdit: props.canEdit,
      fieldPermission: props.fieldPermissions?.[field.id],
    }),
  ),
)

const selectedField = computed<MetaField | null>(
  () => eligibleFields.value.find((f) => f.id === selectedFieldId.value) ?? null,
)

const title = computed(() => b(props.mode === 'clear' ? 'bulk.titleClear' : 'bulk.titleSet'))
const summary = computed(() => bulkSummary(props.mode, props.recordIds.length, isZh.value))
const clearHintPrefix = computed(() => bulkClearHintPrefix(props.recordIds.length, isZh.value))
const clearHintSuffix = computed(() => bulkClearHintSuffix(props.recordIds.length, isZh.value))
const submitLabel = computed(() => b(props.mode === 'clear' ? 'bulk.submitClear' : 'bulk.submitSet'))
const canSubmit = computed(() => Boolean(selectedField.value) && (props.mode === 'clear' || hasMeaningfulValue(value.value)))

watch(
  () => [props.visible, props.mode],
  ([visible]) => {
    if (visible) {
      selectedFieldId.value = ''
      value.value = ''
    }
  },
  { immediate: true },
)

function hasMeaningfulValue(input: unknown): boolean {
  if (input === null || input === undefined) return false
  if (typeof input === 'string') return input.length > 0
  if (Array.isArray(input)) return input.length > 0
  return true
}

function onFieldChange() {
  value.value = ''
}

function onApply() {
  if (!selectedField.value) return
  if (props.mode === 'set' && !hasMeaningfulValue(value.value)) return
  emit('apply', {
    mode: props.mode,
    fieldId: selectedField.value.id,
    value: props.mode === 'clear' ? null : value.value,
    recordIds: [...props.recordIds],
  })
}

function onCancel() {
  emit('cancel')
}
</script>

<style scoped>
.meta-bulk-edit-overlay { position: fixed; inset: 0; z-index: 110; background: rgba(0,0,0,.3); display: flex; align-items: center; justify-content: center; }
.meta-bulk-edit-modal { background: #fff; border-radius: 6px; min-width: 420px; max-width: 540px; box-shadow: 0 10px 40px rgba(0,0,0,.18); display: flex; flex-direction: column; }
.meta-bulk-edit__header { display: flex; align-items: center; justify-content: space-between; padding: 12px 16px; border-bottom: 1px solid #ebedf0; }
/* .meta-bulk-edit__close: now <MtIconButton> (ghost, token-styled; the &times; glyph char passes through
   its default-slot icon fallback (size token-normalized to the icon control)). Bespoke hardcoded CSS removed (UI-P2-1c T1 batch-1).
   Class kept on the element only for selector stability. */
.meta-bulk-edit__body { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
.meta-bulk-edit__hint { color: #606266; font-size: 13px; margin: 0; }
.meta-bulk-edit__hint--muted { color: #909399; font-style: italic; }
.meta-bulk-edit__row { display: flex; flex-direction: column; gap: 4px; }
.meta-bulk-edit__label { font-size: 12px; color: #909399; }
.meta-bulk-edit__select { padding: 6px 8px; border: 1px solid #dcdfe6; border-radius: 4px; font-size: 14px; }
.meta-bulk-edit__value-wrap { border: 1px solid #dcdfe6; border-radius: 4px; padding: 4px; min-height: 36px; }
.meta-bulk-edit__error { color: #f56c6c; background: #fef0f0; padding: 8px 10px; border-radius: 4px; font-size: 13px; white-space: pre-line; max-height: 35vh; overflow-y: auto; }
.meta-bulk-edit__success { color: #67c23a; background: #f0f9eb; padding: 8px 10px; border-radius: 4px; font-size: 13px; }
.meta-bulk-edit__actions { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 16px; border-top: 1px solid var(--ms-border-light, #ebedf0); }
/* .meta-bulk-edit__btn / --primary: the action controls are now <MtButton> (token-styled, variant="primary"
   for apply); their bespoke hardcoded-hex button CSS was removed (P2-1c). Classes kept on the elements
   only for selector stability. */
</style>
