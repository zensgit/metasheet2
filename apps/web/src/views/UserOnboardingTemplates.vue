<template>
  <details class="templates" @toggle="reload">
    <summary><DocumentCopy aria-hidden="true" />创建模板<ArrowDown aria-hidden="true" /></summary>
    <p>保存在当前浏览器。模板只保存岗位、考勤和授权配置，个人资料及密码需单独填写。</p>
    <div class="actions">
      <label>已有模板
        <select v-model="selected" @change="name = selected">
          <option value="">选择模板</option>
          <option v-for="item in entries" :key="item.name">{{ item.name }}</option>
        </select>
      </label>
      <button type="button" :disabled="!selected" @click="apply">套用模板</button>
      <button type="button" :disabled="!selected" @click="save('update')">用当前配置更新</button>
      <button type="button" :disabled="!selected" @click="save('delete')">删除模板</button>
      <label>模板名称 <input v-model.trim="name" maxlength="80" /></label>
      <button class="primary" type="button" :disabled="!name" @click="save('add')">保存新模板</button>
    </div>
    <p role="status">{{ message }}</p>
  </details>
</template>

<script setup lang="ts">
import { ArrowDown, DocumentCopy } from '@element-plus/icons-vue'
import { ref, watch } from 'vue'
import { readOnboardingSettings, type OnboardingSettings } from './userOnboardingSettings'

const props = defineProps<{
  scope: () => string
  snapshot: () => OnboardingSettings
  applySettings: (settings: OnboardingSettings) => string
}>()
type Entry = { name: string; settings: OnboardingSettings }
const entries = ref<Entry[]>([])
const selected = ref('')
const name = ref('')
const message = ref('')
let loadedScope = ''

function read(scope: string): Entry[] {
  if (!scope) throw new Error()
  const values: unknown = JSON.parse(localStorage.getItem(scope) || '[]')
  if (!Array.isArray(values)) throw new Error()
  return values.map(item => {
    if (typeof item?.name !== 'string' || !item.name.trim()) throw new Error()
    return { name: item.name, settings: readOnboardingSettings(item.settings) }
  })
}

function reload() {
  loadedScope = props.scope()
  try {
    entries.value = read(loadedScope)
  } catch {
    entries.value = []
    message.value = '当前账号的模板暂不可用。'
  }
  if (!entries.value.some(item => item.name === selected.value)) selected.value = ''
}

function save(action: 'add' | 'update' | 'delete') {
  if (props.scope() !== loadedScope) { reload(); return }
  try {
    const items = read(loadedScope)
    const key = action === 'add' ? name.value : selected.value
    const index = items.findIndex(item => item.name === key)
    if (action === 'add' && index >= 0) { message.value = '已有同名模板，请改名或选择更新。'; return }
    if (action !== 'add' && index < 0) { reload(); message.value = '模板已移除。'; return }
    if (action === 'delete') items.splice(index, 1)
    else {
      const entry = { name: key, settings: readOnboardingSettings(props.snapshot()) }
      if (action === 'add') items.push(entry)
      else items[index] = entry
    }
    localStorage.setItem(loadedScope, JSON.stringify(items))
    entries.value = items
    selected.value = name.value = action === 'delete' ? '' : key
    message.value = action === 'delete' ? '模板已删除。' : '模板已保存。'
  } catch {
    message.value = '模板保存失败，请检查浏览器存储。'
  }
}

function apply() {
  if (props.scope() !== loadedScope) { reload(); return }
  reload()
  const item = entries.value.find(entry => entry.name === selected.value)
  if (item) message.value = props.applySettings(item.settings)
}
watch(() => props.scope(), () => { selected.value = name.value = message.value = ''; reload() }, { immediate: true })
</script>

<style scoped>
.templates[open] {
  padding: 14px;
  margin-bottom: 16px;
  border: 1px solid #d8e5f8;
  border-radius: 10px;
  background: #f5f9ff;
}
summary {
  position: absolute;
  top: var(--section-top);
  right: var(--gutter);
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 10px;
  height: 30px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 500;
  color: #245ed6;
  background: #eef4ff;
  cursor: pointer;
}
summary::-webkit-details-marker { display: none; }
summary:hover { background: #e1ebff; }
summary svg { width: 15px; }
summary svg:last-child { width: 12px; }
[open] summary svg:last-child { transform: rotate(180deg); }
.actions, label { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.actions { font-size: 13px; margin-top: 12px; }
label { flex: 1 1 180px; min-width: 0; }
input, select, button { min-width: 0; max-width: 100%; font: inherit; background: white; border: 1px solid #cbd5e1; border-radius: 6px; padding: 6px 10px; }
input, select { flex: 1; }
button { cursor: pointer; color: #334155; }
button:disabled { opacity: .55; cursor: not-allowed; }
.primary { background: #2563eb; color: white; border-color: #2563eb; }
p { margin: 0; color: #475569; font-size: 13px; }
p[role="status"] { margin-top: 8px; color: #245ed6; }
p:empty { display: none; }
@media (max-width: 580px) {
  label { flex-basis: 100%; }
}
</style>
