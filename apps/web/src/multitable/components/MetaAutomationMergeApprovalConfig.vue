<script setup lang="ts">
import { computed, useId } from 'vue'
import { ElButton, ElCheckbox, ElOption, ElSelect } from 'element-plus'
import type { BatchWorkflowList, MergeApprovalDraft } from '../automationMergeApproval'
import { mergeWaitDefaults, type MergeRowsErrors } from '../automationMergeRows'
import { automationLabel, type AutomationLabelKey } from '../utils/meta-automation-labels'
import { recordLabel } from '../utils/meta-record-labels'
import MetaAutomationMergeWaits from './MetaAutomationMergeWaits.vue'

const props = defineProps<{ isZh: boolean; workflows: BatchWorkflowList; errors: MergeRowsErrors }>()
const emit = defineEmits<{ reload: [] }>()
const draft = defineModel<MergeApprovalDraft>()
const id = useId()
const label = (key: AutomationLabelKey) => automationLabel(key, props.isZh)
const selected = computed(() => props.workflows.choices.find(choice =>
  choice.templateId.toLowerCase() === draft.value?.settings.templateId.toLowerCase()))
const unavailable = computed(() => props.workflows.choices.filter(choice => choice.disabledReason))
const canReselect = computed(() => !!selected.value && !selected.value.disabledReason)

function toggle(checked: boolean) {
  draft.value = checked ? { settings: { templateId: '', ...mergeWaitDefaults } } : undefined
}

function selectWorkflow(templateId: string) {
  if (!draft.value) return
  draft.value.settings.templateId = templateId
  draft.value.keepStoredPin = false
}

// A retry after a failed read must never opt a saved rule into a new publication.
// Only clear a usable selection when the author explicitly requests reselection.
function reselect() {
  if (canReselect.value) selectWorkflow('')
  emit('reload')
}
</script>

<template>
  <div class="merge-approval">
    <el-checkbox
      :model-value="!!draft"
      data-field="mergeRows"
      :aria-describedby="`${id}-hint`"
      @update:model-value="toggle($event === true)"
    >{{ label('mergeApproval.label') }}</el-checkbox>
    <div :id="`${id}-hint`">{{ label('mergeApproval.hint') }}</div>
    <div v-if="errors.mergeRows" class="error" role="alert">{{ errors.mergeRows }}</div>
    <template v-if="draft">
      <label :for="id">{{ label('mergeApproval.workflow') }} <span aria-hidden="true">*</span></label>
      <div class="picker">
        <el-select
          :id="id"
          :model-value="selected?.templateId ?? ''"
          :loading="workflows.status === 'loading'"
          :placeholder="recordLabel('approval.templatePlaceholder', isZh)"
          :aria-label="label('mergeApproval.workflow')"
          :aria-invalid="!!errors.mergeRowsTemplateId"
          :aria-describedby="`${id}-help`"
          aria-required="true"
          data-field="mergeRowsTemplateId"
          @update:model-value="selectWorkflow"
        >
          <el-option
            v-for="choice in workflows.choices"
            :key="choice.templateId"
            :value="choice.templateId"
            :data-value="choice.templateId"
            :label="choice.label"
            :disabled="!!choice.disabledReason"
          />
        </el-select>
        <el-button
          v-if="draft.settings.templateId || !workflows.choices.length || unavailable.length"
          data-field="mergeApprovalReselect"
          :disabled="workflows.status === 'loading'"
          @click="reselect"
        >{{ label(canReselect ? 'mergeApproval.reselect' : 'log.retry') }}</el-button>
      </div>
      <div :id="`${id}-help`">
        <div v-if="workflows.status === 'loading'" role="status">{{ recordLabel('approval.templatesLoading', isZh) }}</div>
        <div v-else-if="errors.mergeRowsTemplateId" class="error" role="alert">{{ errors.mergeRowsTemplateId }}</div>
        <div>{{ label('mergeApproval.limit') }}</div>
        <div v-for="choice in unavailable" :key="choice.templateId">{{ choice.label }} · {{ choice.disabledReason }}</div>
      </div>
      <MetaAutomationMergeWaits
        v-model:quiet-seconds="draft.settings.quietSeconds"
        v-model:max-wait-seconds="draft.settings.maxWaitSeconds"
        :is-zh="isZh"
        :errors="errors"
      />
    </template>
  </div>
</template>

<style scoped>
.merge-approval {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  margin: 0 0 12px 20px;
  font-size: 14px;
  line-height: 1.5;
  color: var(--ms-text-2);
}
label { font-weight: 500; color: var(--ms-text-1); }
.picker { display: flex; gap: 8px; flex-wrap: wrap; }
.picker .el-select { flex: 1 1 180px; min-width: 0; }
.error { color: var(--ms-color-danger); }
</style>
