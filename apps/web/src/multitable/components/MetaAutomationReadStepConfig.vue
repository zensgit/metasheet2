<script setup lang="ts">
import { ElCheckbox } from 'element-plus'
import { automationLabel } from '../utils/meta-automation-labels'
import MetaAutomationCallConnectionConfig from './MetaAutomationCallConnectionConfig.vue'
import MetaAutomationTransformRecordsConfig from './MetaAutomationTransformRecordsConfig.vue'

defineProps<{
  type: string
  config: Record<string, unknown>
  isZh: boolean
  callConnectionEnabled: boolean
  stepOutputsEnabled: boolean
  scheduledReadsEnabled: boolean
  stepOnErrorEnabled: boolean
  rowWriteBackEnabled: boolean
  rowFillEnabled: boolean
  earlierSteps: Array<{ stepKey: string; columns: string[] }>
  takenNames: string[]
  rowColumns: Array<{ name: string; type: string }>
  mergedColumns: string[]
  resultColumns: string[]
  fields: ReadonlyArray<{ id: string; name: string; type: string }>
  isFirstRead: boolean
  inBranch: boolean
  branchDisabled: boolean
}>()
defineEmits<{
  'rename-step': [payload: { from: string; to: string }]
  'rename-row-column': [payload: { from: string; to: string }]
}>()
</script>

<template>
  <MetaAutomationCallConnectionConfig
    v-if="type === 'call_connection'"
    :config="config"
    :read-only="branchDisabled || !callConnectionEnabled"
    :branch-disabled="branchDisabled"
    :step-outputs-on="stepOutputsEnabled"
    :earlier-steps="earlierSteps"
    :taken-names="takenNames"
    :shared-row-columns="rowColumns"
    :merged-columns="mergedColumns"
    :is-zh="isZh"
    :fields="fields"
    :row-input-on="callConnectionEnabled && stepOutputsEnabled"
    :is-first-read="isFirstRead"
    :scheduled-reads-on="scheduledReadsEnabled"
    :write-back-on="rowWriteBackEnabled"
    :row-fill-on="rowFillEnabled"
    :result-columns="resultColumns"
    @rename-step="$emit('rename-step', $event)"
    @rename-row-column="$emit('rename-row-column', $event)"
  />
  <MetaAutomationTransformRecordsConfig
    v-else
    :config="config"
    :read-only="branchDisabled || !(callConnectionEnabled && stepOutputsEnabled)"
    :is-zh="isZh"
    :earlier-steps="earlierSteps"
    :row-columns="rowColumns"
    :taken-names="takenNames"
    :disabled-because="branchDisabled ? 'branch' : !callConnectionEnabled ? 'call' : !stepOutputsEnabled ? 'steps' : ''"
    @rename-step="$emit('rename-step', $event)"
  />
  <div v-if="stepOnErrorEnabled || config.continueOnError" class="meta-rule-editor__action-config" data-field="continueOnError">
    <el-checkbox
      :model-value="config.continueOnError === true"
      :disabled="branchDisabled || !callConnectionEnabled"
      @update:model-value="config.continueOnError = $event === true"
    >
      {{ automationLabel('callConnection.continueOnError', isZh) }}
    </el-checkbox>
    <div class="note">{{ automationLabel(!stepOnErrorEnabled ? 'callConnection.continueOnErrorOff' : inBranch ? 'conditionBranch.continueNote' : 'callConnection.continueOnErrorNote', isZh) }}</div>
  </div>
</template>

<style scoped>
.note { font-weight: 400; color: var(--ms-text-3); font-size: 12px; }
</style>
