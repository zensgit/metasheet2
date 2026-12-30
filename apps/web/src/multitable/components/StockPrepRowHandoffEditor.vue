<template>
  <form @submit.prevent="submit">
    <fieldset :disabled="busy">
      <legend>{{ row.displayName || row.recordId }} · {{ actionNames[action] }}</legend>
      <p v-if="needsRefresh" role="alert">{{ t('请刷新页面后重新核对物料。', 'Refresh the page and review the material again.') }}</p>
      <template v-else-if="review !== undefined">
        <p v-if="!submitted || reviewed" role="alert">{{ t('提交前请核对最新物料。', 'Review the latest material before submitting.') }}</p>
        <p v-else role="alert">{{ t('物料已变化，本次未提交。草稿已保留，请核对最新内容后再提交。', 'The material changed. Your draft was kept. Review the latest details before submitting again.') }}</p>
        <template v-if="review">
          <dl>
            <div v-for="field in review.fields" :key="field.id">
              <dt>{{ field.name }}</dt> <dd>{{ field.value ?? '—' }}</dd>
            </div>
          </dl>
          <label><input v-model="reviewed" type="checkbox"> {{ t('已核对最新物料', 'I reviewed the latest material') }}</label>
        </template>
        <template v-else-if="!busy">
          <small>{{ t('暂时无法读取最新物料，请重试。', 'The latest material could not be loaded. Try again.') }}</small>
          <button type="button" @click="$emit('reload-material')">{{ t('重新读取物料', 'Reload material') }}</button>
        </template>
      </template>
      <p v-if="action === 'withdraw' && breaksEntrySelection" role="alert">
        {{ t('撤回后，本批不能按原清单重新送审。若只需重试流程，请取消撤回。', 'Withdrawing this row prevents resubmission of the original selection. Cancel if you only need to retry the workflow.') }}
      </p>
      <label v-if="action === 'correct'">{{ t('更正步骤', 'Step to correct') }}
        <select v-model="targetStep" @change="changes = {}; result = ''">
          <option v-for="step in row.correctableSteps" :key="step.stepKey" :value="step.stepKey">{{ stockPrepHandoffStepPlain(step.stepKey)?.[isZh ? 'zh' : 'en'] ?? step.stepKey }}</option>
        </select>
      </label>
      <template v-if="action === 'save' || action === 'correct'">
        <label v-for="field in fields" :key="field.id">
          <span>{{ field.name }}</span>
          <input
            v-if="field.type === 'boolean'" type="checkbox" :checked="draftValue(field) === true"
            @change="setCheck(field.id, $event)">
          <select v-else-if="field.type === 'select'" :value="draftValue(field) ?? ''" @change="setValue(field, $event)">
            <option value="">{{ t('（空）', '(empty)') }}</option>
            <option v-if="isRetiredChoice(field)" disabled :value="draftValue(field)">{{ draftValue(field) }}</option>
            <option v-for="option in field.options" :key="option" :value="option">{{ option }}</option>
          </select>
          <textarea
            v-else-if="field.type === 'longText'" :value="String(draftValue(field) ?? '')"
            @input="setValue(field, $event)" />
          <input
            v-else :type="field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text'"
            :step="field.type === 'number' ? 'any' : undefined" :value="draftValue(field) ?? ''" @input="setValue(field, $event)">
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
import { computed, ref, watch } from 'vue'
import { stockPrepHandoffStepPlain } from '../../services/integration/stockPreparation/plainLanguage'
import type { HandoffField, HandoffMaterialReview, HandoffRow, HandoffUpdate, RowHandoffAction } from '../api/stock-prep-row-handoffs'

const props = defineProps<{
  row: HandoffRow
  action: RowHandoffAction
  actionNames: Record<RowHandoffAction, string>
  isZh: boolean
  busy: boolean
  review?: HandoffMaterialReview | null
  breaksEntrySelection?: boolean
}>()
const emit = defineEmits<{ close: []; 'reload-material': []; submit: [update: Omit<HandoffUpdate, 'operationId'>] }>()
const openedRecordVersion = props.row.recordVersion
const submitted = ref(false)
const needsMaterial = props.action === 'save' || props.action === 'correct' || props.action === 'skip'
const needsRefresh = needsMaterial && (openedRecordVersion == null || !Number.isSafeInteger(openedRecordVersion) || openedRecordVersion < 0)
const reviewed = ref(false)
watch(() => props.review, () => { reviewed.value = false })
const targetStep = ref(props.row.correctableSteps[props.row.correctableSteps.length - 1]?.stepKey ?? '')
const fields = computed(() => props.action === 'correct'
  ? props.row.correctableSteps.find(step => step.stepKey === targetStep.value)?.editableFields ?? []
  : props.row.editableFields)
const result = ref('')
const reason = ref('')
const changes = ref<Record<string, HandoffField['value']>>({})
const needsReason = computed(() => props.action === 'void' || props.action === 'correct')
const valid = computed(() => !needsRefresh && (!needsReason.value || Boolean(reason.value))
  && (props.review === undefined || (props.review !== null && reviewed.value))
  && ((props.action !== 'save' && props.action !== 'correct') || Boolean(result.value) || Object.keys(changes.value).length > 0))
const t = (zh: string, en: string) => props.isZh ? zh : en

function draftValue(field: HandoffField) {
  // Empty, false and zero are edits too. Re-render exactly what submit() will send.
  if (Object.prototype.hasOwnProperty.call(changes.value, field.id)) return changes.value[field.id]
  return props.review ? props.review.fields.find(f => f.id === field.id)?.value : field.value
}
function isRetiredChoice(field: HandoffField) {
  const value = draftValue(field)
  return value != null && value !== '' && !field.options?.includes(String(value))
}
function setCheck(id: string, event: Event) {
  if (event.target instanceof HTMLInputElement) changes.value[id] = event.target.checked
}
function setValue(field: HandoffField, event: Event) {
  const input = event.target
  if (input instanceof HTMLSelectElement) {
    // The single-choice codec uses the empty string for a cleared cell.
    changes.value[field.id] = input.value
    return
  }
  if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) return
  changes.value[field.id] = field.type === 'number' && input.value !== '' ? Number(input.value) : input.value || null
}
function submit() {
  if (!valid.value || props.busy) return
  const update: Omit<HandoffUpdate, 'operationId'> = { action: props.action, expectedVersion: props.row.version }
  if (props.action === 'correct') update.targetStepKey = targetStep.value
  if (result.value) update.result = result.value
  if (needsReason.value) update.reason = reason.value
  if (needsMaterial) {
    const version = props.review?.version ?? openedRecordVersion
    if (version == null) return
    update.recordVersion = version
  }
  if (Object.keys(changes.value).length) update.data = { ...changes.value }
  submitted.value = true
  emit('submit', update)
}
</script>

<style scoped>
fieldset { display: grid; gap: .5rem; max-width: 32rem; min-width: 0; padding: .75rem; }
dl { margin: 0; max-height: 12rem; overflow: auto; }
dl div { display: grid; grid-template-columns: 2fr 3fr; gap: .5rem; }
dd { margin: 0; }
label { display: grid; gap: .25rem; min-width: 0; }
input, select, textarea { box-sizing: border-box; min-width: 0; max-width: 100%; }
input[type=checkbox] { justify-self: start; }
button { justify-self: start; }
</style>
