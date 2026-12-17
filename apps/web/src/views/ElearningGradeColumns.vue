<template>
  <div class="columns">
    <div class="row">
      <button
        type="button" class="primary" data-testid="gradebook-add-column"
        :disabled="saving || (!adding && columns.length >= 20)" :aria-expanded="adding" @click="adding = !adding"
      >{{ adding ? text('Cancel', '取消') : text('+ Add column', '+ 新增列') }}</button>
      <span v-if="columns.length >= 20">{{ text('Column limit reached (20)', '已达到 20 列上限') }}</span>
      <div v-if="columns.length" class="remove-actions">
        <select v-model="removing" data-testid="gradebook-remove-column" :disabled="saving" :aria-label="text('Custom column', '选择自定义列')">
          <option value="">{{ text('Column', '自定义列') }}</option>
          <option v-for="col in columns" :key="col.id" :value="col.id">{{ col.name }}</option>
        </select>
        <button type="button" class="remove" data-testid="gradebook-delete-column" :disabled="!removing || saving" @click="remove">
          {{ text('Delete column', '删除列') }}
        </button>
      </div>
    </div>
    <form v-if="adding" class="row" @submit.prevent="add">
      <input v-model="name" data-testid="gradebook-column-name" :placeholder="text('Column name', '列名')" :aria-label="text('Column name', '列名')" maxlength="40" required>
      <select v-model="type" data-testid="gradebook-column-type" :aria-label="text('Column type', '列类型')">
        <option value="text">{{ text('Text', '文本') }}</option>
        <option value="number">{{ text('Number', '数字') }}</option>
        <option value="formula">{{ text('Formula', '公式') }}</option>
      </select>
      <template v-if="type === 'formula'">
        <input ref="editor" v-model="expression" class="expression" data-testid="gradebook-expression" :aria-label="text('Formula', '公式')" :placeholder="example" maxlength="300" required>
        <div class="row references">
          <button v-for="field in numericFields" :key="field.id" type="button" @click="insert(field.name)">{{ field.name }}</button>
          <button type="button" data-testid="gradebook-percent" @click="expression = example">{{ text('Example out of 100', '百分制示例') }}</button>
        </div>
        <small>{{ text('Select numeric fields above and use + - * / and parentheses. Missing values and division by zero return blanks.', '点选数值列插入公式，支持 + - * / 和括号。缺值或除以零时留空。') }}</small>
      </template>
      <p v-if="error" role="alert">{{ error }}</p>
      <button type="submit" class="primary" data-testid="gradebook-create-column" :disabled="saving || !name.trim()">{{ text('Create column', '添加列') }}</button>
    </form>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useLocale } from '../composables/useLocale'
import type { GradeColumn, GradeTableChange } from '../services/elearningGradebook'

const props = defineProps<{ columns: GradeColumn[]; fields: { id: string; name: string; type: string }[]; saving: boolean }>()
const emit = defineEmits<{ edit: [change: GradeTableChange] }>()
const { isZh } = useLocale()
const text = (en: string, zh: string) => isZh.value ? zh : en
const adding = ref(false)
const removing = ref('')
const name = ref('')
const type = ref<GradeColumn['type']>('text')
const expression = ref('')
const editor = ref<HTMLInputElement>()
const error = ref('')
const numericFields = computed(() => props.fields.filter(field => field.type === 'number'))
const example = computed(() => text('{Score}/{Max}*100', '{总分}/{满分}*100'))

watch([name, type, expression], () => { error.value = '' })
watch(() => props.columns.length, (count, previous) => {
  if (count > previous) {
    adding.value = false
    name.value = ''
    type.value = 'text'
    expression.value = ''
  }
  if (!props.columns.some(c => c.id === removing.value)) removing.value = ''
})

function insert(label: string) {
  const input = editor.value!
  input.setRangeText('{' + label + '}', input.selectionStart!, input.selectionEnd!, 'end')
  expression.value = input.value
  input.focus()
}

function add() {
  if (props.saving || !name.value.trim()) return
  const label = name.value.trim()
  if (/[{}]/.test(label) || props.fields.some(f => f.name.toLowerCase() === label.toLowerCase())) {
    error.value = text('Choose a unique name without braces.', '列名不能重复或包含花括号。')
    return
  }
  if (type.value !== 'formula') {
    emit('edit', { op: 'addColumn', type: type.value, name: label })
    return
  }
  const raw = expression.value.trim().replace(/^=/, '')
  const formula = raw.replace(/\{([^{}]+)\}/g, (_, field) => {
    const match = numericFields.value.find(f => f.name === field)
    return match ? '{' + match.id + '}' : '?'
  })
  if (formula.length > 300 || !formula.includes('{') || /[^\d+*/.()\s-]/.test(formula.replace(/\{[^{}]+\}/g, '0'))) {
    error.value = text('Use a numeric column and arithmetic operators. Limit the formula to 300 characters.', '请使用数值列和算术运算符，公式最多 300 字符。')
    return
  }
  emit('edit', { op: 'addColumn', type: 'formula', name: label, expression: formula })
}

function remove() {
  const col = props.columns.find(c => c.id === removing.value)
  if (!col || props.saving) return
  if (window.confirm(text(`Delete “${col.name}” and its values from all rows?`, `确定删除「${col.name}」及所有行中的该列数据吗？`))) {
    emit('edit', { op: 'removeColumn', columnId: col.id })
  }
}
</script>

<style scoped>
.columns { display: grid; min-width: 0; gap: 8px; }
.remove-actions { display: flex; min-width: 0; gap: 6px; }
.remove-actions button { flex-shrink: 0; }
@media (max-width: 640px) {
  .remove-actions { flex: 1; }
  .remove-actions select { flex: 1; width: 0; }
}
.row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-width: 0; }
form { padding: 12px; background: #f6f9fe; border-radius: 8px; }
input, select, button { font: inherit; font-size: .9rem; min-width: 0; max-width: 100%; color: inherit; border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px 10px; background: white; }
button { cursor: pointer; }
button:disabled { opacity: .5; cursor: not-allowed; }
.primary { background: #2563eb; color: white; border-color: #2563eb; }
.remove, p { color: #a12b2b; }
input { flex: 1 1 135px; }
.expression, .references, small, p { flex-basis: 100%; margin: 0; }
.references button { color: #1d4ed8; padding: 5px 8px; }
small, span { color: #5f7088; }
</style>
