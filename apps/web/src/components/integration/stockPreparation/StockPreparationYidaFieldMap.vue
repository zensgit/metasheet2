<template>
  <section class="ym" aria-label="字段对应关系">
    <div class="ym__heading">
      <h4>字段对应关系 <small>已对应 {{ mapped.length }} 项</small></h4>
      <button type="button" data-testid="sp-target-auto-match" :disabled="disabled || !rows.length" @click="match">
        自动匹配同名字段
      </button>
    </div>
    <p class="ym__help">从当前备料表取值，填入宜搭表单。只匹配名称或常用别名明确、类型一致的字段，保留已选项。</p>
    <p v-if="message" role="status" class="ym__message" data-testid="sp-target-match-result">{{ message }}</p>

    <div v-if="shown.length" class="ym__list">
      <div class="ym__grid ym__head" aria-hidden="true">
        <span>当前备料表字段</span><span></span><span>宜搭接收字段</span><span>必填</span><span>示例值</span><span></span>
      </div>
      <div v-for="row in shown" :key="row.target" class="ym__pair" :data-testid="'sp-target-pair-' + row.target">
        <div class="ym__grid">
          <div class="ym__from">
            <span class="ym__mobile">当前备料表字段</span>
            <select
:value="row.fieldId" :data-testid="'sp-target-column-' + row.target"
              :aria-label="label(row) + ' 对应的当前备料表字段'" :disabled="disabled" @change="chooseColumn(row, $event)">
              <option value="">{{ row.yidaRequired ? '请选择必填字段' : '不发送' }}</option>
              <option v-if="row.fieldId && !available(row)" :value="row.fieldId" disabled>原字段不可用，请重选</option>
              <option
v-for="field in choices(row)" :key="field.id" :value="field.id"
                :disabled="row.fieldId !== field.id && usedColumns.has(field.id)">
                {{ fieldLabel(field) }}{{ row.fieldId !== field.id && usedColumns.has(field.id) ? '（已选）' : '' }}
              </option>
            </select>
          </div>
          <span class="ym__arrow" aria-hidden="true">→</span>
          <div class="ym__to">
            <span class="ym__mobile">宜搭接收字段</span>
            <select
v-if="!row.yidaRequired && remaining.length" :value="row.target"
              :aria-label="label(row) + ' 的宜搭接收字段'" :disabled="disabled" @change="changeTarget(row, $event)">
              <option :value="row.target">{{ label(row) }}</option>
              <option v-for="other in remaining" :key="other.target" :value="other.target">{{ label(other) }} · {{ controls[other.control] }}</option>
            </select>
            <strong v-else :title="row.target">{{ label(row) }}</strong>
            <small>{{ controls[row.control] }}</small>
          </div>
          <label class="ym__required" :class="{ 'ym__required--on': row.yidaRequired }">
            <input
v-model="row.yidaRequired" type="checkbox" :aria-label="label(row) + ' 宜搭必填'"
              :data-testid="'sp-target-required-' + row.target" :disabled="disabled || row.requiredByForm">
            {{ row.yidaRequired ? '必填' : '选填' }}
          </label>
          <span class="ym__example"><span class="ym__mobile">示例值 </span>{{ example(row) }}</span>
          <button
v-if="!row.yidaRequired" type="button" class="ym__remove" :disabled="disabled"
            :aria-label="'移除与' + label(row) + '的对应'" :data-testid="'sp-target-remove-' + row.target" @click="remove(row)">×</button>
        </div>
        <p v-if="!row.fieldId && !choices(row).length" class="ym__warning">没有可用的{{ row.control === 'number' ? '数字' : '文本' }}列，请核对列的类型，以及当前账号能否查看。</p>
        <StockPreparationYidaOptions
          v-if="row.fieldId && isYidaChoice(row.control)"
          :row="row" :disabled="disabled" :source-label="sourceLabel(row)" :identity="identity(row)" @change="Object.assign(row, $event)"
        />
        <label v-if="primary && row.fieldId && (advanced || !row.source || conflicting(row))" class="ym__options">
          这一列表示
          <select
            :value="row.source" :aria-label="label(row) + ' 的业务含义'" :disabled="disabled"
            :data-testid="'sp-target-meaning-' + row.target" @change="setMeaning(row, ($event.target as HTMLSelectElement).value)">
            <option value="">请选择业务含义</option>
            <option v-for="field in standards(row)" :key="field.source" :value="field.source">{{ field.label }}</option>
          </select>
        </label>
      </div>
    </div>
    <p v-else class="ym__empty">{{ rows.length ? '没有可直接匹配的字段，请添加对应关系。' : '没有可用的宜搭接收字段，请检查表单。' }}</p>
    <div class="ym__tools">
      <button v-if="remaining.length && !adding" type="button" data-testid="sp-target-add-pair" :disabled="disabled" @click="startAdding">＋ 添加字段对应关系</button>
      <template v-if="remaining.length && adding">
        <select ref="addPicker" aria-label="选择要添加的宜搭接收字段" data-testid="sp-target-add-picker" :disabled="disabled" @change="add">
          <option value="">选择宜搭接收字段</option>
          <option v-for="row in remaining" :key="row.target" :value="row.target">{{ label(row) }} · {{ controls[row.control] }}</option>
        </select>
        <button type="button" :disabled="disabled" @click="adding = false">取消添加</button>
      </template>
      <small v-else-if="!remaining.length && rows.length">已列出全部可用字段</small>
      <button
v-if="primary" type="button" :aria-expanded="advanced" data-testid="sp-target-advanced"
        @click="advanced = !advanced">{{ advanced ? '收起业务含义' : '核对业务含义' }}</button>
    </div>
    <p class="ym__help">必填项按宜搭表单标记，漏标时可手动勾选。示例值均为模拟数据。</p>
    <p v-if="unsupported" class="ym__help">另有 {{ unsupported }} 个子表或不支持的组件未列出。</p>
    <p v-if="primary && missing.length" class="ym__warning">产品资料表还需对应{{ missing.join('、') }}。如缺少列，请核对本表是否有这一列、当前账号能否查看。</p>
    <p v-if="issue && !(missing.length && issue.startsWith('还没有映射'))" role="status" class="ym__warning">
      {{ issue === '请选择备料字段。' ? '有字段含义不明确，请在「这一列表示」中选择。' : issue.replaceAll('来源列', '备料表字段') }}
    </p>
    <button
type="button" class="ym__preview" data-testid="sp-target-preview-example"
      :aria-expanded="preview" :disabled="disabled || !!issue || !mapped.length" @click="preview = !preview">
      {{ preview ? '收起预览' : '预览推送效果' }}
    </button>
    <section v-if="preview && !issue" class="ym__preview-panel" data-testid="sp-target-example-panel" aria-label="模拟推送预览">
      <strong>宜搭表单预览 · 模拟数据</strong>
      <p>仅展示字段对应效果。保存后可在「推送」中选择一条记录核对实际值。</p>
      <dl>
        <div v-for="row in mapped" :key="row.target">
          <dt>{{ label(row) }}</dt>
          <dd>{{ example(row) }}</dd>
        </div>
      </dl>
    </section>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { MetaField } from '../../../multitable/types'
import { STOCK_PREP_YIDA_SOURCE_FIELDS, stockPrepYidaSourceField } from '../../../services/integration/yidaSetupMapping'
import StockPreparationYidaOptions from './StockPreparationYidaOptions.vue'
import { autoMatchYidaRows, inferYidaSource, isYidaChoice, sourceColumnType, yidaChoiceIssue, type YidaSheetMapping } from '../../../services/integration/yidaTargetSettings'

const props = defineProps<{
  fields: readonly MetaField[]
  primary: boolean
  saved: boolean
  reread?: boolean
  disabled: boolean
  issue: string
  unsupported: number
}>()
const rows = defineModel<YidaSheetMapping[]>({ required: true })
const controls = { text: '文本', number: '数字', select: '下拉单选', radio: '单选', multiSelect: '下拉多选', checkbox: '多选' }
const advanced = ref(false)
const preview = ref(false)
const adding = ref(false)
const addPicker = ref<HTMLSelectElement>()
const expanded = ref(new Set<string>())
const message = ref('')
const mapped = computed(() => rows.value.filter(row => row.fieldId))
const usedColumns = computed(() => new Set(mapped.value.map(row => row.fieldId)))
const shown = computed(() => rows.value.filter(row => expanded.value.has(row.target) || row.fieldId || row.yidaRequired))
const remaining = computed(() => rows.value.filter(row => !expanded.value.has(row.target) && !row.fieldId && !row.yidaRequired))
const missing = computed(() => STOCK_PREP_YIDA_SOURCE_FIELDS.filter(f => (f.identity || f.required)
  && !mapped.value.some(row => row.source === f.source)).map(f => f.label))

watch(rows, list => {
  expanded.value = new Set(list.filter(row => row.fieldId || row.yidaRequired || (props.primary && row.source)).map(row => row.target))
  adding.value = false
  advanced.value = false
  message.value = props.reread ? '' : props.saved ? '已加载上次保存的对应关系。' : matchedMessage(mapped.value.length)
}, { immediate: true })
watch([rows, () => props.fields], () => { preview.value = false }, { deep: true })

function matchedMessage(count: number) {
  return count ? '已自动匹配 ' + count + ' 项，请核对后保存。' : '没有新增匹配，请手动选择或添加字段。'
}
function match() {
  const count = autoMatchYidaRows(rows.value, props.fields, props.primary)
  for (const row of rows.value) {
    if (row.fieldId || (props.primary && row.source)) expanded.value.add(row.target)
  }
  message.value = count ? '本次补全 ' + count + ' 项，已保留原有选择。' : matchedMessage(0)
  adding.value = false
}
function label(row: YidaSheetMapping) {
  return rows.value.some(item => item !== row && item.label === row.label)
    ? row.label + ' · ' + row.target : row.label
}
function fieldLabel(field: MetaField) {
  return props.fields.some(item => item.id !== field.id && item.name === field.name)
    ? field.name + ' · ' + field.id : field.name
}
function sourceLabel(row: YidaSheetMapping) {
  return props.fields.find(field => field.id === row.fieldId)?.name || '来源列'
}
// The rule that refuses the mapping when it is saved (buildTargetMapping).
function identity(row: YidaSheetMapping) { return props.primary && stockPrepYidaSourceField(row.source)?.identity === true }
function numeric(row: YidaSheetMapping) { return row.control === 'number' }
const textFields = computed(() => props.fields.filter(field => sourceColumnType(field) === 'string'))
const numberFields = computed(() => props.fields.filter(field => sourceColumnType(field) === 'number'))
function choices(row: YidaSheetMapping) {
  return numeric(row) ? numberFields.value : textFields.value
}
function available(row: YidaSheetMapping) { return choices(row).some(field => field.id === row.fieldId) }
function standards(row: YidaSheetMapping) {
  return STOCK_PREP_YIDA_SOURCE_FIELDS.filter(item => (item.type === 'number') === numeric(row))
}
function conflicting(row: YidaSheetMapping) {
  return row.source !== inferYidaSource(row, props.fields)
    || mapped.value.some(other => other !== row && other.source === row.source)
}
function setMeaning(row: YidaSheetMapping, source: string) {
  if (row.source !== source && source === 'projectNo' && row.selection?.mode === 'raw') delete row.selection
  row.source = source
}
function setColumn(row: YidaSheetMapping, id: string) {
  if (row.fieldId !== id && row.selection?.mode !== 'raw') delete row.selection
  row.fieldId = id
  if (props.primary) setMeaning(row, inferYidaSource(row, props.fields))
  message.value = ''
}
function chooseColumn(row: YidaSheetMapping, event: Event) {
  setColumn(row, (event.target as HTMLSelectElement).value)
}
function remove(row: YidaSheetMapping) {
  if (row.yidaRequired) return
  setColumn(row, '')
  expanded.value.delete(row.target)
}
function changeTarget(row: YidaSheetMapping, event: Event) {
  const next = remaining.value.find(item => item.target === (event.target as HTMLSelectElement).value)
  if (!next || row.yidaRequired) return
  const id = choices(next).some(f => f.id === row.fieldId) ? row.fieldId : ''
  remove(row)
  expanded.value.add(next.target)
  setColumn(next, id)
}
async function startAdding() {
  adding.value = true
  await nextTick()
  addPicker.value?.focus()
}
async function add(event: Event) {
  const select = event.target as HTMLSelectElement
  const row = remaining.value.find(item => item.target === select.value)
  if (!row) return
  const section = select.closest('section')
  expanded.value.add(row.target)
  adding.value = false
  message.value = ''
  await nextTick()
  section?.querySelector<HTMLSelectElement>('[data-testid="sp-target-column-' + row.target + '"]')?.focus()
}

// Never read grid records for configuration. The existing send preview fetches the actual values separately.
const samples: Record<string, string> = {
  projectNo: 'DEMO-001', componentCode: 'CD-101', componentName: '传动轴', specification: 'Ø30 × 420',
  material: '45 钢', version: 'V2', parentCode: 'ZJ-100', quantity: '5', priority: '普通',
}
function example(row: YidaSheetMapping) {
  if (!row.fieldId || !available(row)) return '—'
  if (isYidaChoice(row.control)) {
    if (yidaChoiceIssue(row, identity(row))) return '待核对选项'
    if (row.selection?.mode === 'fixed') return row.selection.values.join('、')
    if (row.selection?.mode === 'map') return '已配置 ' + row.selection.entries.length + ' 条对应'
    if (!row.selection) return '按' + sourceLabel(row) + '原值匹配'
  }
  const key = props.primary ? row.source : inferYidaSource(row, props.fields)
  return samples[key] ?? (numeric(row) ? '5' : '示例文本')
}
</script>

<style scoped>
.ym { display: grid; grid-template-columns: minmax(0, 1fr); gap: 9px; }
.ym h4, .ym p, .ym dl, .ym dd { margin: 0; }
.ym__heading, .ym__tools, .ym__options, .ym__required { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.ym__heading { justify-content: space-between; }
.ym h4 { font-size: 16px; }
.ym h4 small { margin-left: 6px; font-weight: 400; }
.ym small, .ym__help, .ym__example, .ym__required { color: var(--ms-text-2); font-size: 13px; }
.ym__heading button, .ym__preview, .ym__message, .ym__tools button { color: var(--ms-color-primary, #2563eb); }
.ym__warning, .ym__message { font-size: 13px; }
.ym__warning, .ym__required--on { color: var(--ms-color-danger, #b42318); }
.ym__list { border: 1px solid var(--ms-border-light); border-radius: 9px; overflow: clip; }
.ym__grid { display: grid; grid-template-columns: minmax(0, 1fr) 22px minmax(0, 1fr) 76px minmax(82px, .48fr) 30px; gap: 8px; align-items: center; }
.ym__pair, .ym__head { padding: 9px 12px; }
.ym__head { background: var(--ms-bg-page); color: var(--ms-text-2); font-size: 13px; }
.ym__pair { border-top: 1px solid var(--ms-border-light); }
.ym__from select, .ym__to select { width: 100%; }
.ym__to { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.ym__to strong { font-weight: 500; }
.ym__to small { font-size: 12px; }
.ym__arrow { color: var(--ms-text-3); text-align: center; }
.ym__required { gap: 5px; cursor: pointer; }
.ym__pair .ym__remove { border: 0; padding: 3px; color: var(--ms-text-2); font-size: 19px; }
.ym__pair .ym__remove:hover { background: var(--ms-bg-page); color: var(--ms-color-danger); }
.ym__mobile { display: none; }
.ym__empty { padding: 16px; background: var(--ms-bg-page); text-align: center; }
.ym__options { margin-top: 6px; font-size: 13px; }
.ym__example, .ym__preview-panel dd { overflow-wrap: anywhere; min-width: 0; }
.ym__preview { justify-self: start; }
.ym__preview-panel { border: 1px solid var(--ms-border-light); background: var(--ms-bg-page); border-radius: 8px; padding: 12px 14px; }
.ym__preview-panel p, .ym dt { color: var(--ms-text-2); font-size: 13px; }
.ym dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 155px), 1fr)); gap: 12px; margin-top: 12px; }
.ym dd { margin-top: 3px; font-weight: 600; }
@media (max-width: 720px) {
  .ym__head { display: none; }
  .ym__mobile { display: inline; color: var(--ms-text-2); font-size: 12px; }
  .ym__pair .ym__grid { grid-template-columns: minmax(0, 1fr) 16px minmax(0, 1fr) 22px; gap: 6px; }
  .ym__pair { padding: 9px; }
  .ym__from, .ym__to { display: grid; gap: 4px; grid-template-columns: minmax(0, 1fr); align-self: start; }
  .ym__to { grid-column: 3 / 5; }
  .ym__required { grid-row: 2; grid-column: 1; }
  .ym__example { grid-row: 2; grid-column: 2 / 4; }
  .ym__remove { grid-row: 2; grid-column: 4; }
  .ym__pair select { padding-inline: 4px; }
}
@media (max-width: 480px) {
  .ym__from, .ym__to { grid-column: 1 / -1; }
  .ym__arrow { display: none; }
  .ym__required, .ym__example, .ym__remove { grid-row: 3; }
}
</style>
