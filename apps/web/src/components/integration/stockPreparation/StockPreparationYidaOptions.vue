<template>
  <fieldset class="yo" :disabled="disabled" :data-testid="'sp-choice-' + row.target">
    <legend>宜搭选项</legend>
    <div class="yo__setup">
      <label v-if="mode !== 'raw'" class="yo__field">
        表单中的选项值（每行一个）
        <textarea
          ref="optionsBox" v-model="optionsText" rows="2" :aria-label="row.label + ' 可选值'"
          :data-testid="'sp-choice-options-' + row.target" :placeholder="projectCode ? '每行一个宜搭表单中的可选编号' : '每行一个宜搭表单中的选项值'" />
      </label>
      <label class="yo__field">
        取值方式
        <select v-model="mode" :data-testid="'sp-choice-mode-' + row.target">
          <option value="raw">原样写入</option>
          <option value="original">按原值匹配</option>
          <option value="fixed">固定选项</option>
          <option value="map">自定义对应</option>
        </select>
      </label>
    </div>
    <div v-if="mode !== 'raw' && row.formOptions" class="yo__form" :data-testid="'sp-choice-form-' + row.target">
      <template v-if="difference">
        <p class="yo__warning">上面的选项与从宜搭表单读取的不一致，系统没有改动上面的内容。</p>
        <p v-if="difference.added.length">表单里有、上面没有：{{ difference.added.join('、') }}</p>
        <p v-if="difference.gone.length">上面有、表单里没有：{{ difference.gone.join('、') }}</p>
        <p v-if="difference.repeated.length">上面重复填写：{{ difference.repeated.join('、') }}</p>
        <button type="button" :data-testid="'sp-choice-use-form-' + row.target" @click="useFormOptions(row.formOptions)">改用表单的选项</button>
      </template>
      <p v-else>选项已从宜搭表单读取，共 {{ row.formOptions.length }} 个，与上面一致。</p>
      <p>保存后系统不会再自动核对。宜搭表单改了选项时，请重新读取表单字段。</p>
    </div>
    <template v-else-if="mode !== 'raw'">
      <p v-if="projectCode">请填写宜搭表单中实际可选的编号，每行一个，不要填写「设备编号」或「项目号」这样的字段名。</p>
      <p v-else>请填写宜搭表单里可选的文字，不要填写字段名。</p>
      <p>系统不会与宜搭核对这些选项，请从宜搭表单的选项设置中原样复制。</p>
    </template>
    <p v-if="mode === 'raw' && !issue">直接写入「{{ sourceLabel }}」的内容，不检查是否在宜搭选项中。</p>
    <p v-else-if="mode === 'original'">按「{{ sourceLabel }}」的值匹配宜搭选项。</p>
    <p v-else-if="mode === 'fixed'">「{{ sourceLabel }}」有值时，统一选用下列选项。</p>
    <p v-else-if="mode === 'map'">为「{{ sourceLabel }}」中的每个来源值选择对应的宜搭选项。未配置对应的值将阻断推送。</p>
    <div v-if="groups.length" class="yo__groups">
      <div v-for="(group, index) in groups" :key="index" class="yo__group">
        <div v-if="row.selection?.mode === 'map'" class="yo__source">
          <label class="yo__field">
            来源值 {{ index + 1 }}
            <input :value="row.selection.entries[index].from" type="text" @input="editGroup(index, { from: ($event.target as HTMLInputElement).value })" :data-testid="'sp-choice-from-' + row.target + '-' + index">
          </label>
          <button type="button" :aria-label="'移除来源值 ' + (index + 1)" @click="removeEntry(index)">移除</button>
        </div>
        <fieldset v-if="multiple" class="yo__picks">
          <legend>宜搭选项（可多选）</legend>
          <label v-for="option in choices" :key="option">
            <input type="checkbox" :checked="group.values.includes(option)" @change="toggleValue(index, option, $event)">
            {{ option }}
          </label>
        </fieldset>
        <label v-else class="yo__field">
          宜搭选项
          <select :value="group.values[0] ?? ''" :data-testid="'sp-choice-value-' + row.target + '-' + index" @change="pickValue(index, $event)">
            <option value="">请选择选项</option>
            <option v-for="option in choices" :key="option" :value="option">{{ option }}</option>
          </select>
        </label>
        <div v-for="removed in missingOptions(group.values)" :key="removed" class="yo__removed">
          <span>已不在宜搭选项中：{{ removed }}</span>
          <button type="button" :aria-label="'移除无效选项 ' + removed" @click="editGroup(index, { values: group.values.filter(value => value !== removed) })">移除</button>
        </div>
      </div>
    </div>
    <button v-if="mode === 'map'" type="button" :data-testid="'sp-choice-add-' + row.target" :disabled="groups.length >= 64" @click="addEntry">＋ 添加来源值</button>
    <p v-if="issue" class="yo__warning">{{ issue }}</p>
    <details v-if="mode !== 'raw'" class="yo__try">
      <summary>本地试算</summary>
      <label class="yo__field">
        测试来源值（可选）
        <input v-model="sample" type="text" :data-testid="'sp-choice-sample-' + row.target" placeholder="手动输入示例值">
      </label>
      <p v-if="sample.trim()" role="status" :data-testid="'sp-choice-result-' + row.target">{{ result }}</p>
      <p>源列为空时沿用原有空值规则。</p>
    </details>
  </fieldset>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { resolveYidaSelection } from '../../../../../../plugins/plugin-integration-core/lib/yida-static-plan.mjs'
import { rawYidaChoiceIssue } from '../../../services/integration/yidaSetupMapping'
import { isYidaChoice, yidaChoiceIssue, yidaOptionDifference, yidaTargetOptions, type YidaSheetMapping } from '../../../services/integration/yidaTargetSettings'

const props = defineProps<{ row: YidaSheetMapping; disabled: boolean; sourceLabel: string; identity?: boolean; trackEdits?: boolean }>()
const emit = defineEmits<{
  change: [patch: Partial<Pick<YidaSheetMapping, 'optionsText' | 'optionsEdited' | 'selection'>>]
}>()
const optionsText = computed({
  get: () => props.row.optionsText,
  set: (value: string) => emit('change', { optionsText: value, ...(props.trackEdits ? { optionsEdited: true as const } : {}) }),
})
const optionsBox = ref<HTMLTextAreaElement>()
async function useFormOptions(form: readonly string[]) {
  emit('change', { optionsText: form.join('\n'), ...(props.trackEdits ? { optionsEdited: undefined } : {}) })
  // The button goes away once the lists agree; keep the keyboard on this row.
  await nextTick()
  optionsBox.value?.focus()
}
function setSelection(selection: YidaSheetMapping['selection']) {
  emit('change', { selection })
}
const sample = ref('')
watch(() => [props.row, props.row.fieldId, props.row.control], () => { sample.value = '' })

const mode = computed<'raw' | 'original' | 'fixed' | 'map'>({
  get: () => props.row.selection?.mode ?? 'original',
  set(value) {
    if (value === 'raw') setSelection({ mode: 'raw' })
    else if (value === 'fixed') setSelection({ mode: 'fixed', values: [] })
    else if (value === 'map') setSelection({ mode: 'map', entries: [{ from: '', values: [] }] })
    else setSelection(undefined)
  },
})
const options = computed(() => yidaTargetOptions(props.row.optionsText))
const difference = computed(() => {
  const found = yidaOptionDifference(props.row.optionsText, props.row.formOptions ?? [])
  return found.added.length || found.gone.length || found.repeated.length ? found : null
})
const choices = computed(() => [...new Set(options.value)])
const projectCode = computed(() => /项目号|项目编号|设备编号/u.test(props.sourceLabel) || /设备编号/u.test(props.row.label))
const missingOptions = (values: string[]) => [...new Set(values.filter(value => !choices.value.includes(value)))]
const issue = computed(() => yidaChoiceIssue(props.row, props.identity))
const multiple = computed(() => props.row.control === 'checkbox' || props.row.control === 'multiSelect')
const groups = computed(() => {
  const selection = props.row.selection
  if (selection?.mode === 'fixed') return [selection]
  return selection?.mode === 'map' ? selection.entries : []
})
function addEntry() {
  const rule = props.row.selection
  if (rule?.mode === 'map' && rule.entries.length < 64) setSelection({ mode: 'map', entries: [...rule.entries, { from: '', values: [] }] })
}
function removeEntry(index: number) {
  const rule = props.row.selection
  if (rule?.mode === 'map') setSelection({ mode: 'map', entries: rule.entries.filter((_, i) => i !== index) })
}
function editGroup(index: number, patch: { values?: string[]; from?: string }) {
  const rule = props.row.selection
  if (rule?.mode === 'fixed' && patch.values) setSelection({ mode: 'fixed', values: patch.values })
  if (rule?.mode === 'map') {
    setSelection({ mode: 'map', entries: rule.entries.map((entry, i) => i === index ? { ...entry, ...patch } : entry) })
  }
}
function pickValue(index: number, event: Event) {
  const value = (event.target as HTMLSelectElement).value
  editGroup(index, { values: value ? [value] : [] })
}
function toggleValue(index: number, option: string, event: Event) {
  // A second change can arrive before Vue renders the previous group's new values.
  const values = groups.value[index].values
  const checked = (event.target as HTMLInputElement).checked
  editGroup(index, { values: checked ? [...values, option] : values.filter(value => value !== option) })
}
const result = computed(() => {
  const { row } = props
  if (issue.value || row.selection?.mode === 'raw' || !isYidaChoice(row.control)) return '请先补全选项配置，再试算。'
  const resolved = resolveYidaSelection({
    id: row.target, control: row.control, options: options.value, required: row.yidaRequired,
    ...(row.selection ? { selection: row.selection } : {}),
  }, sample.value)
  if (resolved === undefined) return '没有匹配的宜搭选项，此值将阻断推送。'
    + (rawYidaChoiceIssue(row, !!props.identity) ? '' : '可改用「原样写入」。')
  return '匹配结果：' + (Array.isArray(resolved) ? resolved.join('、') : resolved)
})
</script>

<style scoped>
.yo, .yo__group, .yo__field { display: grid; grid-template-columns: minmax(0, 1fr); gap: 5px; min-width: 0; }
.yo { margin: 8px 0 0; padding: 8px 12px 12px; gap: 8px; border: 1px solid var(--ms-border-light); border-radius: 8px; font-size: 13px; overflow-wrap: anywhere; }
.yo legend { padding-inline: 4px; font-weight: 600; }
.yo__setup { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); align-items: start; gap: 8px 12px; }
.yo__groups { display: grid; gap: 6px; max-height: 23rem; overflow: auto; }
.yo__form { display: grid; justify-items: start; gap: 4px; }
.yo__removed { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; color: var(--ms-color-danger, #b42318); }
.yo p { margin: 0; color: var(--ms-text-2); }
.yo .yo__warning { color: var(--ms-color-danger, #b42318); }
.yo textarea, .yo select, .yo input[type='text'] { box-sizing: border-box; width: 100%; min-width: 0; max-width: 100%; font: inherit; }
.yo textarea { resize: vertical; padding: 6px 8px; border: 1px solid var(--ms-border-light); border-radius: 6px; background: var(--ms-bg-surface, white); color: inherit; }
.yo__group { padding: 8px; border-radius: 6px; background: var(--ms-bg-page); }
.yo__source { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: end; gap: 8px; }
.yo__picks { display: flex; flex-wrap: wrap; gap: 5px 14px; min-width: 0; border: 0; margin: 0; padding: 0; }
.yo__picks legend { padding: 0; font-weight: normal; }
.yo__picks label { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; }
.yo > button { justify-self: start; }
.yo__try summary { cursor: pointer; color: var(--ms-color-primary); }
.yo__try .yo__field, .yo__try p { margin-top: 5px; }
@media (max-width: 600px) { .yo__setup { grid-template-columns: minmax(0, 1fr); } }
</style>
