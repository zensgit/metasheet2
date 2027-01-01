<script setup lang="ts">
import { computed, useId } from 'vue'
import { ElInput } from 'element-plus'
import { mergeWaitDefaults, type MergeRowsErrors, type Wait } from '../automationMergeRows'
import { automationLabel, type AutomationLabelKey } from '../utils/meta-automation-labels'

const props = defineProps<{ isZh: boolean; errors: MergeRowsErrors }>()
const quietSeconds = defineModel<Wait>('quietSeconds')
const maxWaitSeconds = defineModel<Wait>('maxWaitSeconds')
const id = useId()
const label = (key: AutomationLabelKey) => automationLabel(key, props.isZh)
const quiet = computed(() => quietSeconds.value ?? mergeWaitDefaults.quietSeconds)
const maxWait = computed(() => maxWaitSeconds.value ?? mergeWaitDefaults.maxWaitSeconds)
const seconds = (value: string): Wait => value === '' ? '' : Number(value)
</script>

<template>
  <div class="waits">
    <div>
      <label :for="`${id}-quiet`">{{ label('mergeRows.quiet') }}</label>
      <el-input
        :id="`${id}-quiet`"
        :model-value="quiet"
        type="number" min="2" max="60" step="1" required
        :aria-invalid="!!errors.mergeRowsQuietSeconds"
        :aria-describedby="errors.mergeRowsQuietSeconds ? `${id}-quiet-error` : undefined"
        data-field="mergeRowsQuietSeconds"
        @input="quietSeconds = seconds($event)"
      />
      <div v-if="errors.mergeRowsQuietSeconds" :id="`${id}-quiet-error`" class="error" role="alert">{{ errors.mergeRowsQuietSeconds }}</div>
    </div>
    <div>
      <label :for="`${id}-max`">{{ label('mergeRows.maxWait') }}</label>
      <el-input
        :id="`${id}-max`"
        :model-value="maxWait"
        type="number" :min="quiet || 2" max="300" step="1" required
        :aria-invalid="!!errors.mergeRowsMaxWaitSeconds"
        :aria-describedby="errors.mergeRowsMaxWaitSeconds ? `${id}-max-error` : undefined"
        data-field="mergeRowsMaxWaitSeconds"
        @input="maxWaitSeconds = seconds($event)"
      />
      <div v-if="errors.mergeRowsMaxWaitSeconds" :id="`${id}-max-error`" class="error" role="alert">{{ errors.mergeRowsMaxWaitSeconds }}</div>
    </div>
  </div>
</template>

<style scoped>
label { font-weight: 500; color: var(--ms-text-1); }
.waits { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr)); gap: 10px; }
.waits > div { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.error { color: var(--ms-color-danger); }
</style>
