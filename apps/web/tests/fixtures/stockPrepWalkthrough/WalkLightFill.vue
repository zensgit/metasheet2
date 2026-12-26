<script setup>
import { computed, nextTick, onMounted, ref } from 'vue'
import StockPrepLightFill from '@/multitable/components/StockPrepLightFill.vue'

// This rehearsal has only the newly issued records. No earlier or unselected
// material can become an editable row by sharing a code with one of these.
const props = defineProps({ materials: { type: Array, required: true }, sheetId: { type: String, required: true } })
const emit = defineEmits(['progress'])
const actors = [['owner', '发起人'], ['process', '工艺'], ['planning', '计划']]
const role = ref('owner')
const fields = [{ id: 'notes', name: '工艺备注' }, { id: 'date', name: '需求日期' }, { id: 'leadDays', name: '提前周期' }]
const columns = { process: ['notes'], planning: ['date', 'leadDays'] }
const fillRoles = Object.keys(columns)
const records = ref(props.materials.map(({ id, code, name, spec, quantity }) => ({
  id, code, name, spec, quantity, version: 1, notes: '', date: '', leadDays: null,
})))
const pending = (row, key) => columns[key].some(field => row[field] == null || String(row[field]).trim() === '')
const page = computed(() => ({
  selected: false, fields,
  rows: records.value.map(({ id, version, name, quantity }) => ({ id, version, label: name + ' · ' + quantity + ' 件' })),
}))
const projection = computed(() => {
  const actor = role.value
  return {
    async readStockPrepFillProgress(sheetId, ids) {
      if (sheetId !== props.sheetId || ids.length !== records.value.length ||
        ids.some((id, i) => records.value[i].id !== id)) throw new Error('Unexpected demo selection')
      return {
        available: true, sheetId,
        rows: records.value.map(({ id, version }) => ({ id, version })),
        roles: fillRoles.map(stepKey => ({
          stepKey, fieldIds: columns[stepKey], mine: stepKey === actor,
          pendingIds: records.value.filter(row => pending(row, stepKey)).map(row => row.id),
        })),
      }
    },
  }
})
function publish() {
  const rows = records.value.map(row => {
    const { id, notes, date, leadDays } = row
    const pendingRoles = fillRoles.filter(key => pending(row, key))
    return { id, notes, date, leadDays, status: 'active', pendingRoles, done: pendingRoles.length === 0 }
  })
  emit('progress', { batchId: 'demo-direct', rows, filled: rows.every(row => row.done) })
}
onMounted(publish)
const active = ref('')
const draft = ref({})
const message = ref('')
const detail = ref(null)
const current = computed(() => records.value.find(row => row.id === active.value))
const dirty = computed(() => current.value && columns[role.value]?.some(key => current.value[key] !== draft.value[key]))
function changeRole(key) {
  if (dirty.value || key === role.value) return
  role.value = key
  active.value = ''
  message.value = ''
}
async function open(id) {
  if (dirty.value) {
    message.value = '当前记录尚未保存，请先保存或取消。'
    return
  }
  active.value = id
  if (!current.value) return
  draft.value = { ...current.value }
  message.value = ''
  await nextTick()
  detail.value?.focus()
}
function save() {
  const row = current.value
  if (!row || !dirty.value) return
  if (role.value === 'process') row.notes = draft.value.notes.trim()
  else if (role.value === 'planning') {
    const days = draft.value.leadDays
    if (days !== '' && days != null && (!Number.isSafeInteger(days) || days < 0)) return
    row.date = draft.value.date
    row.leadDays = days === '' ? null : days
  } else return
  row.version++
  message.value = row.name + (pending(row, role.value) ? '已保存，仍有字段待填。' : '已保存，本岗字段已填齐。')
  active.value = ''
  publish()
}
</script>

<template>
  <section class="direct" aria-label="轻量回填演练">
    <div class="switch" role="group" aria-label="模拟身份">
      <span>切换身份</span>
      <button
        v-for="[key, label] in actors" :key="key" type="button" :data-testid="'walk-direct-' + key"
        :aria-pressed="role === key" :disabled="!!dirty" @click="changeRole(key)">{{ label }}</button>
    </div>
    <StockPrepLightFill :page="page" :client="projection" :sheet-id="sheetId" :is-zh="true" @open-record="open" />
    <div class="grid-wrap">
      <table class="ledger" data-testid="walk-direct-table">
        <thead><tr><th>本批物料</th><th>工艺备注</th><th>需求日期</th><th>提前周期</th><th>原记录</th></tr></thead>
        <tbody><tr v-for="row in records" :key="row.id" :class="{ marked: active === row.id }">
          <th scope="row">{{ row.name }} · {{ row.quantity }} 件<small>{{ row.code }} · {{ row.spec }}</small></th>
          <td data-name="工艺备注">{{ row.notes || '—' }}</td><td data-name="需求日期">{{ row.date || '—' }}</td>
          <td data-name="提前周期">{{ row.leadDays == null ? '—' : row.leadDays + ' 天' }}</td>
          <td data-name="原记录"><button
            class="link" type="button" :disabled="!!dirty"
            :data-testid="'walk-edit-' + row.code" @click="open(row.id)">{{ role === 'owner' ? '查看' : pending(row, role) ? '填写' : '修改' }}</button></td>
        </tr></tbody>
      </table>
    </div>
    <form v-if="current" ref="detail" tabindex="-1" class="direct-edit" @submit.prevent="save">
      <strong>{{ current.name }} · {{ current.spec }} · {{ current.quantity }} 件</strong>
      <template v-if="role === 'owner'">
        <p>工艺备注 {{ current.notes || '待填' }} · 需求日期 {{ current.date || '待填' }} · 提前周期 {{ current.leadDays == null ? '待填' : current.leadDays + ' 天' }}</p>
        <small>发起人可查看进度。切换工艺或计划身份，即可填写对应字段。</small>
      </template>
      <label v-else-if="role === 'process'">工艺备注<input v-model="draft.notes" maxlength="500" /></label>
      <template v-else>
        <label>需求日期<input v-model="draft.date" type="date" /></label>
        <label>提前周期（天）<input v-model.number="draft.leadDays" type="number" min="0" step="1" /></label>
      </template>
      <button v-if="role !== 'owner'" class="primary" type="submit" :disabled="!dirty">保存到多维表</button>
      <button class="link" type="button" @click="active = ''; message = ''">{{ role === 'owner' ? '关闭' : '取消' }}</button>
    </form>
    <small v-if="message || dirty" role="status">{{ message || '当前修改还未保存，进度按上次保存的内容统计。' }}</small>
  </section>
</template>

<style scoped>
.direct { display: grid; gap: 14px; grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere; }
.direct .switch { margin: 0; }
.direct-edit { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; background: #f3f7fe; padding: 16px; border-radius: 10px; }
.direct-edit label { display: grid; gap: 4px; flex: 1 1 165px; min-width: 0; }
.direct-edit input { background: white; border: 1px solid #adbed6; min-width: 0; padding: 7px; border-radius: 6px; }
.direct-edit strong { width: 100%; }
</style>
