<script setup lang="ts">
import { computed, useId, watch } from 'vue'
import { ElCheckbox, ElInput, ElOption, ElSelect } from 'element-plus'
import type { MetaView } from '../types'
import { mergeDisplayTitle, mergeWaitDefaults, type MergeRowsDraft, type MergeRowsErrors } from '../automationMergeRows'
import { automationLabel, type AutomationLabelKey } from '../utils/meta-automation-labels'
import MetaAutomationMergeWaits from './MetaAutomationMergeWaits.vue'

const props = defineProps<{
  isZh: boolean
  ruleName: string
  group?: boolean
  initialTitle: string
  views: MetaView[]
  errors: MergeRowsErrors
}>()
const draft = defineModel<MergeRowsDraft>()
const id = useId()
const label = (key: AutomationLabelKey) => automationLabel(key, props.isZh)
const preview = computed(() => label(props.group ? 'mergeRows.groupPreview' : 'mergeRows.preview').replace('{title}', () =>
  mergeDisplayTitle(draft.value?.title ?? '', props.ruleName, props.isZh)))

function toggle(checked: boolean) {
  draft.value = checked ? {
    title: props.initialTitle,
    settings: { viewId: props.views[0]?.id ?? '', ...mergeWaitDefaults },
  } : undefined
}

// A fresh opt-in may precede loading the sheet's views. Never replace a saved, missing id.
watch(() => props.views[0]?.id, (first) => {
  if (first && draft.value && !draft.value.settings.viewId) draft.value.settings.viewId = first
})

function selectView(viewId: string) {
  if (!draft.value) return
  draft.value.settings.viewId = viewId
  draft.value.keepStoredView = false
}
</script>

<template>
  <div class="merge-rows">
    <el-checkbox
      :model-value="!!draft"
      data-field="mergeRows"
      :aria-describedby="`${id}-hint`"
      @update:model-value="toggle($event === true)"
    >{{ label('mergeRows.label') }}</el-checkbox>
    <div :id="`${id}-hint`">{{ label('mergeRows.hint') }}</div>
    <div v-if="errors.mergeRows" class="error" role="alert">{{ errors.mergeRows }}</div>
    <template v-if="draft">
      <label :for="`${id}-title`">{{ label('mergeRows.title') }}</label>
      <el-input
        :id="`${id}-title`"
        v-model="draft.title"
        :placeholder="label('mergeRows.titlePlaceholder')"
        :aria-invalid="!!errors.mergeRowsTitle"
        :aria-describedby="errors.mergeRowsTitle ? `${id}-title-error` : undefined"
        data-field="mergeRowsTitle"
      />
      <div v-if="errors.mergeRowsTitle" :id="`${id}-title-error`" class="error" role="alert">{{ errors.mergeRowsTitle }}</div>
      <label :for="`${id}-view`">{{ label('mergeRows.view') }} <span aria-hidden="true">*</span></label>
      <el-select
        :id="`${id}-view`"
        :model-value="errors.mergeRowsViewId ? '' : draft.settings.viewId"
        :placeholder="label('mergeRows.needView')"
        :aria-label="label('mergeRows.view')"
        aria-required="true"
        :aria-invalid="!!errors.mergeRowsViewId"
        :aria-describedby="errors.mergeRowsViewId ? `${id}-view-error` : undefined"
        data-field="mergeRowsViewId"
        @update:model-value="selectView"
      >
        <el-option v-for="view in views" :key="view.id" :value="view.id" :data-value="view.id" :label="view.name" />
      </el-select>
      <div v-if="errors.mergeRowsViewId" :id="`${id}-view-error`" class="error" role="alert">{{ errors.mergeRowsViewId }}</div>
      <MetaAutomationMergeWaits
        v-model:quiet-seconds="draft.settings.quietSeconds"
        v-model:max-wait-seconds="draft.settings.maxWaitSeconds"
        :is-zh="isZh"
        :errors="errors"
      />
      <div v-if="!errors.mergeRowsTitle" class="preview" data-field="mergeRowsPreview" aria-live="polite">{{ preview }}</div>
      <div v-if="group">{{ label('mergeRows.groupVisibility') }}</div>
    </template>
  </div>
</template>

<style scoped>
.merge-rows {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  margin: 0 0 12px 20px;
  font-size: 14px;
  line-height: 1.5;
  color: var(--ms-text-2);
}
.merge-rows label { font-weight: 500; color: var(--ms-text-1); }
.merge-rows :deep(.el-checkbox__label),
.merge-rows :deep(.el-input__inner),
.merge-rows :deep(.el-select__wrapper) { font-size: 14px; }
.error { color: var(--ms-color-danger); }
.preview { background: var(--ms-bg-page); color: var(--ms-text-1); border-radius: 6px; padding: 8px 12px; overflow-wrap: anywhere; }
</style>
