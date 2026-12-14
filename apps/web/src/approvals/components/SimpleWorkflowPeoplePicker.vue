<template>
  <div>
    <el-select
      :model-value="modelValue"
      multiple
      filterable
      remote
      :remote-method="search"
      :loading="loading"
      :disabled="disabled"
      :placeholder="placeholder"
      :aria-label="placeholder"
      no-data-text="未找到可选人员，请更换姓名搜索"
      style="width: 100%"
      @visible-change="onVisibleChange"
      @update:model-value="select"
    >
      <!-- Remote el-select caches selected labels; remount the option after name resolution. -->
      <el-option v-for="user in options" :key="JSON.stringify([user.id, user.name, user.email])" :value="user.id" :label="user.email ? `${user.name} · ${user.email}` : user.name" />
    </el-select>
    <p v-if="error" role="alert">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { apiFetch } from '../../utils/api'
import { ensureUserNamesResolved, getResolvedUserName } from '../directoryResolve'

interface Person { id: string; name: string; email: string }
const props = defineProps<{ modelValue: string[]; placeholder: string; disabled?: boolean }>()
const emit = defineEmits<{
  (event: 'update:modelValue', value: string[]): void
  (event: 'labels', people: Person[]): void
}>()
const found = ref<Person[]>([])
const selected = ref<Person[]>([])
const loading = ref(false)
const error = ref('')
let sequence = 0
const options = computed(() => [...new Map([
  ...props.modelValue.map((id, index) => ({ id, name: getResolvedUserName(id) || `已选人员 ${index + 1}（待核对）`, email: '' })),
  ...selected.value, ...found.value,
].map(user => [user.id, user])).values()])
watch(() => [...props.modelValue], ids => ensureUserNamesResolved(ids), { immediate: true })
watch(() => options.value.filter(user => props.modelValue.includes(user.id)), users => emit('labels', users), { immediate: true })

async function search(query: string) {
  const request = ++sequence
  loading.value = true
  error.value = ''
  try {
    const response = await apiFetch(`/api/approval-templates/directory/users?${new URLSearchParams({ q: query.trim(), limit: '20' })}`)
    if (!response.ok) throw new Error('directory unavailable')
    const body = await response.json() as { users?: Person[] }
    if (request !== sequence) return
    found.value = Array.isArray(body.users) ? body.users.filter(user => user.id && user.name?.trim()) : []
  } catch {
    if (request !== sequence) return
    found.value = []
    error.value = '人员列表暂时无法加载，请重新打开选择框重试'
  } finally {
    if (request === sequence) loading.value = false
  }
}

function select(ids: string[]) {
  selected.value = [...new Map([...selected.value, ...found.value].map(user => [user.id, user])).values()].filter(user => ids.includes(user.id))
  emit('labels', selected.value)
  emit('update:modelValue', ids)
}
function onVisibleChange(open: boolean) {
  if (open) void search('')
}
onBeforeUnmount(() => { sequence++ })
</script>
