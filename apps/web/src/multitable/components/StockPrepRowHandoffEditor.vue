<template>
  <form @submit.prevent="submit">
    <fieldset :disabled="busy">
      <legend>{{ row.recordId }} · {{ actionNames[action] }}</legend>
      <label v-if="action === 'correct'">{{ t('更正步骤', 'Step to correct') }}
        <select v-model="targetStep" @change="changes = {}; result = ''">
          <option v-for="step in row.correctableSteps" :key="step.stepKey" :value="step.stepKey">{{ step.stepKey }}</option>
        </select>
      </label>
      <template v-if="action === 'save' || action === 'correct'">
        <label v-for="field in fields" :key="field.id">
          <span>{{ field.name }}</span>
          <input v-if="field.type === 'boolean'" type="checkbox" :checked="field.value === true"
            @change="setCheck(field.id, $event)">
          <textarea v-else-if="field.type === 'longText'" :value="String(field.value ?? '')"
            @input="setValue(field, $event)" />
          <input v-else :type="field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text'"
            :step="field.type === 'number' ? 'any' : undefined" :value="field.value ?? ''" @input="setValue(field, $event)">
        </label>
        <label>{{ t('办理结果', 'Result') }}<textarea v-model.trim="result" /></label>
      </template>
      <label v-if="needsReason">{{ t('原因', 'Reason') }}<textarea v-model.trim="reason" required /></label>
      <button type="submit" :disabled="!valid">{{ t('确认', 'Confirm') }}{{ actionNames[action] }}</button>
      <button type="button" @click="$emit('close')">{{ t('取消', 'Cancel') }}</button>
    </fieldset>
  </form>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type { HandoffField, HandoffRow, HandoffUpdate, RowHandoffAction } from '../api/stock-prep-row-handoffs'

const props = defineProps<{ row: HandoffRow; action: RowHandoffAction; actionNames: Record<RowHandoffAction, string>; isZh: boolean; busy: boolean }>()
const emit = defineEmits<{ close: []; submit: [update: Omit<HandoffUpdate, 'operationId'>] }>()
const targetStep = ref(props.row.correctableSteps.at(-1)?.stepKey ?? '')
const fields = computed(() => props.action === 'correct'
  ? props.row.correctableSteps.find(step => step.stepKey === targetStep.value)?.editableFields ?? []
  : props.row.editableFields)
const result = ref('')
const reason = ref('')
const changes = ref<Record<string, HandoffField['value']>>({})
const needsReason = computed(() => props.action === 'void' || props.action === 'correct')
const valid = computed(() => (!needsReason.value || Boolean(reason.value))
  && ((props.action !== 'save' && props.action !== 'correct') || Boolean(result.value) || Object.keys(changes.value).length > 0))
const t = (zh: string, en: string) => props.isZh ? zh : en

function setCheck(id: string, event: Event) {
  if (event.target instanceof HTMLInputElement) changes.value[id] = event.target.checked
}
function setValue(field: HandoffField, event: Event) {
  const input = event.target
  if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) return
  changes.value[field.id] = field.type === 'number' && input.value !== '' ? Number(input.value) : input.value || null
}
function submit() {
  if (!valid.value || props.busy) return
  const update: Omit<HandoffUpdate, 'operationId'> = { action: props.action, expectedVersion: props.row.version }
  if (props.action === 'correct') update.targetStepKey = targetStep.value
  if (result.value) update.result = result.value
  if (needsReason.value) update.reason = reason.value
  if (Object.keys(changes.value).length) {
    if (props.row.recordVersion === null) return
    update.recordVersion = props.row.recordVersion
    update.data = { ...changes.value }
  }
  emit('submit', update)
}
</script>

<style scoped>
fieldset { display: grid; gap: .5rem; max-width: 32rem; padding: .75rem; }
label { display: grid; gap: .25rem; }
input[type=checkbox] { justify-self: start; }
button { justify-self: start; }
</style>
