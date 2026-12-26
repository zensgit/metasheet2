<template>
  <dialog ref="panel" class="retype" aria-labelledby="retype-title" @cancel.prevent="close">
    <h3 id="retype-title">{{ isZh ? '转换文本列' : 'Convert text column' }} · {{ field.name }}</h3>
    <template v-if="!result && !terminal">
      <label>{{ isZh ? '转换为' : 'Convert to' }}
        <select v-model="target" :disabled="busy" @change="resetPreview">
          <option v-for="type in convertTargets.string" :key="type" :value="type">{{ type === 'select' && !isZh ? 'Single select' : fieldTypeLabel(type, isZh) }}</option>
        </select>
      </label>
      <p v-if="target === 'multiSelect'">{{ isZh ? '每格文字作为一个选项，不按逗号拆分。' : 'Each cell becomes one option. Commas do not split the text.' }}</p>
      <button type="button" data-test="preview" :disabled="busy" @click="run('preview')">{{ isZh ? '预览' : 'Preview' }}</button>
      <template v-if="preview">
        <p>{{ isZh ? '将转换' : 'To convert' }}: {{ preview.cells.converted }} · {{ isZh ? '空值' : 'Empty' }}: {{ preview.cells.empty }} · {{ isZh ? '拒绝' : 'Refused' }}: {{ preview.cells.rejected }}</p>
        <p>{{ isZh ? '新建选项' : 'New options' }}: {{ preview.options.new }}</p>
        <p v-if="preview.options.droppedValidationRuleCount">{{ isZh ? '将移除的校验规则' : 'Validation rules to remove' }}: {{ preview.options.droppedValidationRuleCount }}</p>
        <div v-if="preview.verdict === 'rejected'" role="alert">
          {{ isZh ? '整列未通过预览，不能转换。' : 'Preview rejected. The column cannot be converted.' }}
          <p v-for="item in preview.rejections" :key="item.reason">{{ conversionMessage(item.reason, isZh) }}: {{ item.recordCount }}</p>
          <button
            v-for="(recordId, index) in rejectedRows.slice(0, rowLimit)" :key="index"
            type="button" @click="openRecord(recordId)"
          >{{ isZh ? `第 ${index + 1} 行` : `Row ${index + 1}` }}</button>
          <span v-if="rejectedRows.length > rowLimit">{{ isZh ? `另有 ${rejectedRows.length - rowLimit} 行` : `and ${rejectedRows.length - rowLimit} more` }}</span>
        </div>
      </template>
    </template>
    <template v-if="result && !undone">
      <p role="status">{{ isZh ? '转换成功，改写格数' : 'Conversion complete. Cells rewritten' }}: {{ result.cells.rewritten }}</p>
      <p v-if="!terminal">{{ isZh ? '只能在关闭此窗口前撤销。编辑此列或增删记录可能导致无法撤销。' : 'Undo is available only in this dialog. Editing this column or adding or deleting rows may prevent undo.' }}</p>
    </template>
    <p v-if="undone" role="status">{{ isZh ? '已撤销，恢复格数' : 'Conversion undone. Cells restored' }}: {{ undone.restored }}</p>
    <template v-if="required && !terminal">
      <strong>{{ result ? (isZh ? '撤销会恢复整列原值。' : 'Undo restores the entire column.') : (isZh ? '转换会改写整列，包括当前视图外的记录。' : 'Conversion rewrites the entire column, including rows outside this view.') }}</strong>
      <label>{{ isZh ? '请输入' : 'Type' }} <code>{{ required }}</code>
        <input v-model="confirmation" autocomplete="off" :disabled="busy" />
      </label>
      <button type="button" class="retype__confirm" data-test="confirm" :disabled="busy || confirmation !== required" @click="run(result ? 'undo' : 'execute')">
        {{ result ? (isZh ? '撤销本次转换' : 'Undo this conversion') : (isZh ? '转换整列' : 'Convert entire column') }}
      </button>
    </template>
    <p v-if="error" role="alert">{{ error }}</p>
    <footer>
      <span v-if="busy" role="status">{{ isZh ? '处理中…' : 'Working…' }}</span>
      <button type="button" data-test="close" :disabled="writing" @click="close">{{ isZh ? '关闭' : 'Close' }}</button>
    </footer>
  </dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { MetaField } from '../types'
import { fieldTypeLabel } from '../utils/meta-core-labels'
import { conversionMessage, convertTargets, type ConversionSession, type ConvertTarget } from '../utils/field-retype-convert'
import {
  ConversionRefusal, executeConversion, previewConversion, undoConversion,
  type ConversionPreview, type ConversionResult,
} from '../api/field-retype-convert-client'

const props = defineProps<{
  field: MetaField
  session: ConversionSession
  sourceType?: string
  isZh: boolean
}>()
const emit = defineEmits<{ close: []; 'open-record': [recordId: string] }>()
const panel = ref<HTMLDialogElement>()
const target = ref<ConvertTarget>('select')
const preview = ref<ConversionPreview>()
const result = ref<ConversionResult>()
const undone = ref<{ restored: number }>()
const pending = ref<'preview' | 'execute' | 'undo'>()
const busy = computed(() => !!pending.value)
const writing = computed(() => pending.value === 'execute' || pending.value === 'undo')
const terminal = ref(false)
const error = ref('')
const confirmation = ref('')
const rowLimit = 20
const rejectedRows = computed(() => {
  if (!preview.value) return []
  const { rejections, trash } = preview.value
  const trashed = rejections.find(item => item.reason === 'trashed_rows_with_value')?.recordCount ?? 0
  return rejections.flatMap(item => {
    if (item.reason === 'trashed_rows_with_value') return []
    // Malformed records from both scans share a single list.
    if (item.reason === 'record_data_not_object' && trash.blocking > trashed) return []
    return item.recordIds
  })
})
const required = computed(() => {
  if (result.value) return result.value.undo.confirm
  if (preview.value?.verdict === 'ok' && preview.value.targetType === target.value && preview.value.previewToken) return preview.value.confirm
  return undefined
})

let closed = false
onMounted(() => panel.value?.showModal?.())
onBeforeUnmount(() => { closed = true })
watch(() => props.sourceType, () => {
  if (!result.value) close()
})
function close() {
  if (writing.value) return
  closed = true
  emit('close')
}
function openRecord(recordId: string) {
  close()
  if (props.session.isCurrent()) emit('open-record', recordId)
}
function resetPreview() {
  preview.value = undefined
  confirmation.value = ''
  error.value = ''
}

async function run(action: 'preview' | 'execute' | 'undo') {
  if (busy.value || closed || terminal.value) return
  const { session } = props
  if (!session.isCurrent() || (result.value && result.value.sheetId !== session.sheetId)) return close()
  const fieldId = props.field.id
  const confirm = confirmation.value
  if (action !== 'preview' && (!required.value || confirm !== required.value)) return
  pending.value = action
  error.value = ''
  confirmation.value = ''
  try {
    if (action === 'preview') {
      resetPreview()
      const plan = await previewConversion(fieldId, target.value)
      if (closed || plan.targetType !== target.value) return
      if (!session.isCurrent()) return close()
      preview.value = plan
      return
    }
    if (action === 'execute' && preview.value?.previewToken) {
      const converted = await executeConversion(fieldId, preview.value.previewToken, confirm)
      if (converted.sheetId !== session.sheetId || converted.fieldId !== fieldId) return emit('close')
      if (!converted.convertRevisionId || !converted.undo?.confirm || !converted.cells) throw new Error('Missing conversion receipt')
      result.value = converted
      resetPreview()
    } else if (action === 'undo' && result.value) {
      const restored = await undoConversion(fieldId, result.value.convertRevisionId, confirm)
      if (restored.sheetId !== session.sheetId || restored.fieldId !== fieldId) return emit('close')
      if (!restored.cells) throw new Error('Missing undo receipt')
      undone.value = restored.cells
      terminal.value = true
    } else return
    session.refresh()
  } catch (failure) {
    if (closed) return
    resetPreview()
    if (failure instanceof ConversionRefusal) {
      error.value = conversionMessage(failure.code, props.isZh, failure.reason)
      terminal.value = action === 'undo' && !['CONFLICT', 'RECOVERY_IN_PROGRESS', 'UNDO_PRECONDITION_FAILED'].includes(failure.code)
    } else if (action === 'preview') {
      error.value = props.isZh ? '无法获取预览，请稍后重试。' : 'Preview unavailable. Try again later.'
    } else {
      terminal.value = true
      error.value = props.isZh ? '无法确认操作结果。请刷新并检查此列，不要重复提交。' : 'Outcome unknown. Refresh and check the column. Do not submit again.'
    }
  } finally {
    pending.value = undefined
    if (!closed && !session.isCurrent()) close()
  }
}
</script>

<style scoped>
.retype { width: min(420px, 85vw); max-height: 80vh; overflow: auto; border: 0; border-radius: 10px; padding: 20px; color: #1f2937; font-size: 14px; overflow-wrap: anywhere; }
.retype::backdrop { background: rgb(15 23 42 / 45%); }
.retype h3 { margin-top: 0; }
.retype label, .retype strong { display: block; margin: 14px 0; }
.retype input, .retype select, .retype button { padding: 6px 10px; border: 1px solid #cbd5e1; border-radius: 5px; }
.retype input { display: block; margin-top: 6px; }
.retype button:enabled { cursor: pointer; }
.retype__confirm:enabled { background: #b42318; color: white; }
.retype [role="alert"] { color: #b42318; }
.retype footer { margin-top: 14px; text-align: right; }
</style>
