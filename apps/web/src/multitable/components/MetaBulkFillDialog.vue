<template>
  <Teleport to="body">
    <div v-if="visible" class="bulk-fill__overlay" @click.self="close">
      <section ref="panel" class="bulk-fill" role="dialog" aria-modal="true" :aria-label="tr('批量填写与修改', 'Bulk fill and edit')" tabindex="-1" @keydown="onKeydown">
        <header><strong>{{ tr('批量填写与修改', 'Bulk fill and edit') }}</strong><MtIconButton :disabled="busy" :aria-label="tr('关闭', 'Close')" @click="close">×</MtIconButton></header>
        <div class="bulk-fill__body">
          <p>{{ tr(`已选 ${recordIds.length} 条记录`, `${recordIds.length} records selected`) }}</p>
          <template v-if="!plan">
            <fieldset :disabled="busy">
              <label class="bulk-fill__mode"><input v-model="onlyEmpty" type="checkbox" />{{ tr('只补空白，保留已有值', 'Fill empty cells only; keep existing values') }}</label>
              <div v-for="(entry, index) in entries" :key="entry.key" class="bulk-fill__entry">
                <label>{{ tr('填写哪一列', 'Column') }}
                  <select v-model="entry.fieldId" :aria-label="tr(`第 ${index + 1} 列`, `Column ${index + 1}`)" @change="entry.value = ''">
                    <option value="">{{ tr('请选择字段', 'Choose a field') }}</option>
                    <option v-for="field in eligibleFields" :key="field.id" :value="field.id" :disabled="entries.some(other => other !== entry && other.fieldId === field.id)">{{ field.name }}</option>
                  </select>
                </label>
                <div class="bulk-fill__editor">
                  <MetaCellEditor v-if="fieldFor(entry.fieldId)" :field="fieldFor(entry.fieldId)!" :model-value="entry.value" @update:model-value="entry.value = $event" @open-person-picker="personEntry = entry" />
                </div>
                <MtButton :disabled="entries.length === 1" :aria-label="tr(`删除第 ${index + 1} 列`, `Remove column ${index + 1}`)" @click="entries.splice(index, 1)">{{ tr('移除', 'Remove') }}</MtButton>
              </div>
              <MtButton :disabled="entries.length >= eligibleFields.length" @click="addEntry">{{ tr('＋ 再填写一列', '+ Add another column') }}</MtButton>
            </fieldset>
          </template>
          <template v-else>
            <p data-testid="bulk-fill-summary">{{ tr(`将修改 ${plan.recordIds.length} 条记录、${plan.cells.length} 个单元格；跳过 ${plan.skipped.length} 条记录。`, `Change ${plan.recordIds.length} records and ${plan.cells.length} cells; skip ${plan.skipped.length} records.`) }}</p>
            <p v-if="plan.skippedRequiredFields" role="status" class="bulk-fill__hint">{{ tr('必填字段不能为空，已跳过这些空值。', 'Skipped blank entries for required fields.') }}</p>
            <div class="bulk-fill__preview"><table>
              <thead><tr><th>{{ tr('记录', 'Record') }}</th><th>{{ tr('字段', 'Field') }}</th><th>{{ tr('修改前', 'Before') }}</th><th>{{ tr('修改后', 'After') }}</th></tr></thead>
              <tbody><tr v-for="cell in plan.cells" :key="`${cell.recordId}:${cell.fieldId}`"><td>{{ labelFor(cell.recordId) }}</td><td>{{ fieldFor(cell.fieldId)?.name }}</td><td>{{ display(cell.before, cell.fieldId, cell.recordId) }}</td><td>{{ display(cell.value, cell.fieldId) }}</td></tr></tbody>
            </table></div>
            <p v-for="skip in plan.skipped" :key="skip.recordId" class="bulk-fill__hint">{{ labelFor(skip.recordId) }} · {{ skipLabel(skip.reason) }}</p>
          </template>
          <p v-if="localError || error" role="alert" class="bulk-fill__error">{{ localError || error }}</p>
          <div v-if="result" role="status" data-testid="bulk-fill-results">
            <p>{{ tr(`已成功 ${result.updated.length} 条，失败 ${result.failed.length} 条。`, `${result.updated.length} succeeded; ${result.failed.length} failed.`) }}</p>
            <p v-for="failure in result.failed" :key="failure.recordId" class="bulk-fill__error">{{ labelFor(failure.recordId) }} · {{ failure.reason }}</p>
            <p v-if="result.failed.length" class="bulk-fill__hint">{{ tr('重试只处理失败记录。版本冲突时，请重新读取并预览失败项。', 'Retries only include failed records. For version conflicts, reload and preview the failed records.') }}</p>
          </div>
        </div>
        <footer>
          <MtButton :disabled="busy" @click="close">{{ result ? tr('完成', 'Done') : tr('取消', 'Cancel') }}</MtButton>
          <template v-if="!result">
            <MtButton v-if="plan" :disabled="busy" @click="plan = null">{{ tr('返回调整', 'Back') }}</MtButton>
            <MtButton v-if="!plan" variant="primary" :disabled="busy || !canPreview" @click="preview">{{ tr('预览修改', 'Preview changes') }}</MtButton>
            <MtButton v-else variant="primary" :disabled="busy || !plan.cells.length" data-testid="bulk-fill-apply" @click="apply()">{{ busy ? tr('正在保存…', 'Saving…') : tr('确认修改', 'Apply changes') }}</MtButton>
          </template>
          <template v-else-if="result.failed.length">
            <MtButton :disabled="busy" @click="emit('refresh-failed', result.failed.map(item => item.recordId))">{{ tr('重新读取并预览失败项', 'Reload and preview failed records') }}</MtButton>
            <MtButton variant="primary" :disabled="busy" @click="apply(result.failed.map(item => item.recordId))">{{ tr('只重试失败项', 'Retry failed only') }}</MtButton>
          </template>
        </footer>
      </section>
    </div>
    <MetaPersonPicker v-if="visible && personEntry && sheetId" class="bulk-fill__person-picker"
      :visible="true" :sheet-id="sheetId" :field="fieldFor(personEntry.fieldId)" :current-value="personEntry.value"
      :current-summaries="selectedPeople[personEntry.fieldId]" @close="personEntry = null" @confirm="onPeopleConfirm" />
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import type { CellChange, MetaField, MetaRecord, PersonSummary } from '../types'
import { MtButton, MtIconButton } from '../ui'
import MetaCellEditor from './cells/MetaCellEditor.vue'
import MetaPersonPicker from './MetaPersonPicker.vue'
import { bulkFillChanges, isBulkFillEmpty, planBulkFill, type BulkFillPlan } from '../utils/bulk-fill-plan'
import { isFieldAlwaysReadOnly, isFieldBulkEditable } from '../utils/field-permissions'

const props = defineProps<{
  visible: boolean; fields: MetaField[]; rows: MetaRecord[]; recordIds: string[]; canEdit: boolean
  fieldPermissions?: Record<string, { readOnly?: boolean }>; labels?: Record<string, string>
  sheetId?: string; personSummaries?: Record<string, Record<string, PersonSummary[]>>
  busy?: boolean; error?: string | null; refreshToken?: number
  result?: { updated: string[]; failed: Array<{ recordId: string; reason: string }> } | null
}>()
const emit = defineEmits<{
  (event: 'apply', changes: CellChange[]): void
  (event: 'cancel'): void
  (event: 'refresh-failed', recordIds: string[]): void
}>()
const { isZh } = useLocale()
const tr = (zh: string, en: string) => isZh.value ? zh : en
const panel = ref<HTMLElement | null>(null)
let opener: HTMLElement | null = null
let nextKey = 0
const entries = ref<Array<{ key: number; fieldId: string; value: unknown }>>([])
const personEntry = ref<{ fieldId: string; value: unknown } | null>(null)
const selectedPeople = ref<Record<string, PersonSummary[]>>({})
const onlyEmpty = ref(false)
const plan = ref<BulkFillPlan | null>(null)
const localError = ref('')
const eligibleFields = computed(() => props.fields.filter(field => (field.type !== 'person' || props.sheetId) && !isFieldAlwaysReadOnly(field) && isFieldBulkEditable({ field, canEdit: props.canEdit, fieldPermission: props.fieldPermissions?.[field.id] })))
const fieldFor = (id: string) => eligibleFields.value.find(field => field.id === id)
const canPreview = computed(() => entries.value.length > 0 && entries.value.every(entry => fieldFor(entry.fieldId) && !isBulkFillEmpty(entry.value)))
const labelFor = (id: string) => props.labels?.[id] || tr(`记录 ${props.recordIds.indexOf(id) + 1}`, `Record ${props.recordIds.indexOf(id) + 1}`)
function display(value: unknown, fieldId: string, recordId?: string): string {
  if (isBulkFillEmpty(value)) return tr('（空）', '(empty)')
  if (fieldFor(fieldId)?.type === 'person') {
    const summaries = recordId ? props.personSummaries?.[recordId]?.[fieldId] : selectedPeople.value[fieldId]
    return (Array.isArray(value) ? value : [value]).map(id => summaries?.find(person => person.id === id)?.display || tr('成员', 'Member')).join('、')
  }
  if (Array.isArray(value)) return value.map(String).join('、')
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}
function onPeopleConfirm(payload: { userIds: string[]; summaries: PersonSummary[] }) {
  if (!props.busy && personEntry.value) {
    personEntry.value.value = payload.userIds
    selectedPeople.value[personEntry.value.fieldId] = payload.summaries
  }
  personEntry.value = null
}
function skipLabel(reason: BulkFillPlan['skipped'][number]['reason']) {
  return reason === 'missing' ? tr('记录已不在当前范围，请重新加载', 'Record unavailable; reload it')
    : reason === 'readonly' ? tr('记录只读或已锁定', 'Record is read-only or locked')
      : tr('已有值被保留，或内容无需修改', 'Existing values preserved or no change needed')
}
function addEntry() { entries.value.push({ key: ++nextKey, fieldId: '', value: '' }) }
function preview() {
  localError.value = ''
  try {
    plan.value = planBulkFill({ rows: props.rows, recordIds: props.recordIds, fields: props.fields, values: entries.value, onlyEmpty: onlyEmpty.value, canEdit: props.canEdit, fieldPermissions: props.fieldPermissions })
  } catch { localError.value = tr('字段或权限已变化，请重新选择要填写的列。', 'Fields or permissions changed. Select the columns again.') }
}
function apply(recordIds?: string[]) {
  if (props.busy || !plan.value) return
  if (!props.canEdit || plan.value.cells.some(cell => !fieldFor(cell.fieldId))) {
    localError.value = tr('字段或权限已变化，请重新选择要填写的列。', 'Fields or permissions changed. Select the columns again.')
    return
  }
  const changes = bulkFillChanges(plan.value, recordIds)
  if (changes.length) emit('apply', changes)
}
function close() { if (!props.busy) emit('cancel') }
function onKeydown(event: KeyboardEvent) {
  if (personEntry.value) return
  if (event.key === 'Escape') { event.stopPropagation(); close() }
  if (event.key !== 'Tab') return
  const elements = [...(panel.value?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]') ?? [])].filter(element => element.getClientRects().length)
  const first = elements[0]; const last = elements.at(-1)
  if (!first) { event.preventDefault(); panel.value?.focus(); return }
  if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.value)) { event.preventDefault(); last?.focus() }
  else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panel.value)) { event.preventDefault(); first.focus() }
}
watch(() => props.visible, async visible => {
  if (!visible) { personEntry.value = null; opener?.focus(); return }
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  entries.value = []; addEntry(); onlyEmpty.value = false; plan.value = null; localError.value = ''; selectedPeople.value = {}
  await nextTick(); panel.value?.focus()
}, { immediate: true })
watch(() => props.refreshToken, () => { if (props.visible) preview() })
</script>

<style scoped>
.bulk-fill__overlay { position: fixed; inset: 0; z-index: 110; background: #0005; display: grid; place-items: center; padding: 16px; }
.bulk-fill { width: min(860px, 100%); max-height: calc(100dvh - 32px); min-width: 0; display: flex; flex-direction: column; border-radius: 10px; background: var(--ms-bg-card, #fff); color: var(--ms-text-1); box-shadow: 0 8px 36px #0003; }
.bulk-fill header, .bulk-fill footer { display: flex; align-items: center; gap: 8px; padding: 12px 16px; flex-wrap: wrap; }
.bulk-fill header { justify-content: space-between; border-bottom: 1px solid var(--ms-border); }
.bulk-fill footer { justify-content: flex-end; border-top: 1px solid var(--ms-border); }
.bulk-fill__body { padding: 16px; overflow: auto; min-height: 0; }
.bulk-fill fieldset { min-width: 0; border: 0; padding: 0; margin: 0; }
.bulk-fill__entry { display: grid; grid-template-columns: minmax(140px, 1fr) minmax(0, 2fr) auto; align-items: end; gap: 10px; margin: 16px 0; }
.bulk-fill__entry label { display: grid; gap: 6px; }
.bulk-fill select { max-width: 100%; min-width: 0; border: 1px solid var(--ms-border); border-radius: 6px; padding: 8px; background: var(--ms-bg-card); color: inherit; }
.bulk-fill__editor { min-width: 0; border: 1px solid var(--ms-border); padding: 4px; border-radius: 6px; }
.bulk-fill__mode { display: flex; gap: 6px; align-items: center; }
.bulk-fill__preview { max-height: 350px; overflow: auto; }
.bulk-fill table { border-collapse: collapse; width: 100%; font-size: 13px; }
.bulk-fill td, .bulk-fill th { text-align: left; padding: 8px; border: 1px solid var(--ms-border); overflow-wrap: anywhere; max-width: 260px; }
.bulk-fill__hint { font-size: 13px; color: var(--ms-text-2); }
.bulk-fill__error { color: var(--ms-color-danger, #b42318); font-size: 13px; }
.bulk-fill__person-picker { z-index: 120; }
@media (max-width: 600px) { .bulk-fill__entry { grid-template-columns: minmax(0, 1fr) auto; } .bulk-fill__entry label { grid-column: 1 / -1; } }
</style>
