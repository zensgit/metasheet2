<template>
  <form class="assistant-table-form" @submit.prevent="submit">
    <strong>{{ isZh ? '空表结构' : 'Blank table structure' }}</strong>
    <p v-if="suggested">{{ isZh ? '这是建议结构。可以修改字段和视图，然后预览。' : 'This is a suggested structure. Edit the fields and views, then preview it.' }}</p>
    <label>
      {{ isZh ? '表名' : 'Table name' }}
      <input v-model.trim="name" :disabled="busy" required maxlength="100" data-testid="assistant-table-name">
    </label>
    <fieldset v-for="(field, index) in fields" :key="field.key">
      <legend>{{ isZh ? `字段 ${index + 1}` : `Field ${index + 1}` }}</legend>
      <label>
        {{ isZh ? '名称' : 'Name' }}
        <input v-model.trim="field.name" :disabled="busy" required maxlength="100">
      </label>
      <label>
        {{ isZh ? '类型' : 'Type' }}
        <select v-model="field.type" :disabled="busy">
          <option v-for="type in fieldTypes" :key="type.value" :value="type.value">{{ isZh ? type.zh : type.en }}</option>
        </select>
      </label>
      <label v-if="field.type === 'select'" class="assistant-table-form__options">
        {{ isZh ? '选项（每行一项）' : 'Options (one per line)' }}
        <textarea v-model="field.options" :disabled="busy" rows="2" required maxlength="3030" />
      </label>
      <MtButton v-if="fields.length > 1" size="sm" :disabled="busy" @click="fields.splice(index, 1)">
        {{ isZh ? '删除字段' : 'Remove field' }}
      </MtButton>
    </fieldset>
    <label v-if="selectFields.length">
      {{ isZh ? '看板分组字段（可选）' : 'Kanban grouping field (optional)' }}
      <select v-model="kanbanKey" :disabled="busy">
        <option :value="null">{{ isZh ? '仅表格视图' : 'Grid view only' }}</option>
        <option v-for="field in selectFields" :key="field.key" :value="field.key">{{ field.name }}</option>
      </select>
    </label>
    <div class="assistant-table-form__actions">
      <MtButton size="sm" :disabled="busy || fields.length >= 30" @click="addField">
        {{ isZh ? '添加字段' : 'Add field' }}
      </MtButton>
      <MtButton size="sm" variant="primary" type="submit" :loading="busy" data-testid="assistant-preview-table">
        {{ isZh ? '预览结构' : 'Preview structure' }}
      </MtButton>
    </div>
  </form>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AssistantFieldType, AssistantTableInput } from '../api/businessAssistantDrafts'
import { MtButton } from '../ui'

type TableStructure = Pick<AssistantTableInput, 'name' | 'fields' | 'kanbanField'>
type FieldInput = { key: number; name: string; type: AssistantFieldType; options: string }

const props = defineProps<{ isZh: boolean; busy: boolean; initial?: TableStructure; suggested?: boolean }>()
const emit = defineEmits<{ submit: [input: TableStructure] }>()
const fieldTypes: Array<{ value: AssistantFieldType; zh: string; en: string }> = [
  { value: 'string', zh: '文本', en: 'Text' },
  { value: 'longText', zh: '多行文本', en: 'Long text' },
  { value: 'number', zh: '数字', en: 'Number' },
  { value: 'date', zh: '日期', en: 'Date' },
  { value: 'boolean', zh: '复选框', en: 'Checkbox' },
  { value: 'select', zh: '单选', en: 'Single select' },
]

let nextKey = 0
const name = ref(props.initial?.name ?? '')
const fields = ref<FieldInput[]>(props.initial?.fields.map((field) => ({
  key: ++nextKey,
  name: field.name,
  type: field.type,
  options: field.options?.join('\n') ?? '',
})) ?? [{ key: ++nextKey, name: props.isZh ? '标题' : 'Title', type: 'string', options: '' }])
const kanbanKey = ref(props.initial?.kanbanField
  ? fields.value.find((field) => field.name === props.initial?.kanbanField)?.key ?? null
  : null)
const selectFields = computed(() => fields.value.filter((field) => field.type === 'select' && field.name.trim()))

function addField() {
  fields.value.push({ key: ++nextKey, name: '', type: 'string', options: '' })
}

function submit() {
  if (props.busy) return
  const kanbanField = selectFields.value.find((field) => field.key === kanbanKey.value)?.name
  emit('submit', {
    name: name.value.trim(),
    fields: fields.value.map((field) => ({
      name: field.name.trim(),
      type: field.type,
      ...(field.type === 'select' ? { options: field.options.split('\n').map((option) => option.trim()).filter(Boolean) } : {}),
    })),
    ...(kanbanField ? { kanbanField } : {}),
  })
}
</script>

<style scoped>
.assistant-table-form { display: grid; gap: var(--ms-space-3); }
.assistant-table-form fieldset {
  min-width: 0;
  margin: 0;
  padding: var(--ms-space-2);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: var(--ms-space-2);
}
.assistant-table-form label { display: grid; gap: var(--ms-space-1); font-size: 13px; }
.assistant-table-form input, .assistant-table-form select, .assistant-table-form textarea {
  box-sizing: border-box;
  max-width: 100%;
  padding: var(--ms-space-2);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  color: var(--ms-text-1);
  background: var(--ms-bg-card);
  font: inherit;
}
.assistant-table-form input:focus, .assistant-table-form select:focus, .assistant-table-form textarea:focus {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 1px;
}
.assistant-table-form__options { flex: 1 0 100%; }
.assistant-table-form__actions { display: flex; justify-content: space-between; gap: var(--ms-space-2); }
</style>
