<template>
  <section class="walk-handoff" aria-label="岗位交接演示">
    <p v-if="!demo" class="walk-handoff__empty">当前没有待交接的物料。</p>
    <template v-else>
      <div class="walk-handoff__switch">
        <span id="walk-handoff-role-label">模拟身份</span>
        <div class="walk-handoff__roles" role="group" aria-labelledby="walk-handoff-role-label">
          <button
            v-for="item in handoffRoles" :key="item.key" type="button"
            :data-testid="'walk-role-' + item.key" :aria-pressed="role === item.key"
            :disabled="role !== item.key && editing" @click="changeRole(item.key)">
            {{ item.title }}
          </button>
        </div>
        <small v-if="editing">保存或取消当前编辑后可切换身份。</small>
      </div>
      <aside v-if="status" class="walk-handoff__notice" role="status" data-testid="walk-notice">
        <div>
          <strong>{{ noticeTitle }}</strong>
          <p>{{ guidance }}</p>
        </div>
        <span class="walk-handoff__count">{{ status.active }} 行有效物料</span>
      </aside>
      <div
        v-if="openedMaterial" ref="recordPanel" class="walk-handoff__record" tabindex="-1"
        data-testid="walk-material-detail" :aria-label="openedMaterial.name + '物料详情'">
        <div class="walk-handoff__record-title">
          <strong>{{ openedMaterial.name }}</strong>
          <span>{{ openedMaterial.code }} · {{ openedMaterial.spec }} · {{ openedMaterial.quantity }} 件</span>
          <button type="button" aria-label="关闭物料详情" @click="closeRecord">关闭</button>
        </div>
        <dl>
          <div><dt>工艺备注</dt><dd>{{ openedValues.notes || '尚未填写' }}</dd></div>
          <div><dt>需求日期</dt><dd>{{ openedValues.date || '尚未填写' }}</dd></div>
          <div><dt>提前周期</dt><dd>{{ openedValues.leadDays === null ? '尚未填写' : openedValues.leadDays + ' 天' }}</dd></div>
        </dl>
      </div>
      <StockPrepRowHandoffs
        ref="panel" :key="role" :client="client" :sheet-id="sheetId"
        :initial-batch-id="batchId" :selected-ids="[]" :labels="labels" :is-zh="true"
        @changed="refresh" @open-record="openRecord" />
    </template>
  </section>
</template>

<script setup>
import { computed, nextTick, onMounted, ref, shallowRef } from 'vue'
import StockPrepRowHandoffs from '@/multitable/components/StockPrepRowHandoffs.vue'
import { randomUuid } from '@/utils/uuid'
import * as rules from 'virtual:handoff-rules'
import { createWalkHandoff, handoffRoles } from './handoff.mjs'

const props = defineProps({
  projectNo: { type: String, required: true },
  sheetId: { type: String, required: true },
  materials: { type: Array, required: true },
})
const emit = defineEmits(['progress'])
// This panel represents the one captured selection. The parent keys it on a new run.
const selected = props.materials.filter(item => !item.completed).map(item => ({ ...item }))
const labels = Object.fromEntries(selected.map(item => [item.id, item.name]))
const batchId = selected.length ? randomUuid() : ''
const demo = batchId ? createWalkHandoff({
  projectNo: props.projectNo, sheetId: props.sheetId, batchId, materials: selected,
}, rules) : null
const role = ref('prep_entry')
const client = computed(() => demo?.client(role.value))
const status = shallowRef(demo?.status(role.value))
const emptyProgress = { batchId: '', batchStatus: null, stepKey: null, rows: [] }
const saved = shallowRef(demo?.progress() ?? emptyProgress)
const panel = ref(null)
const recordPanel = ref(null)
const openedId = ref('')
let lastRecordButton = null
let previousPayload = ''
const openedMaterial = computed(() => selected.find(item => item.id === openedId.value))
const openedValues = computed(() => saved.value.rows.find(row => row.id === openedId.value))
const editing = computed(() => Boolean(panel.value?.hasDraft || panel.value?.submitting))
const currentRole = computed(() => handoffRoles.find(item => item.key === status.value?.stepKey)?.title)
const noticeTitle = computed(() => {
  if (role.value === 'prep_entry') return '发起人 · 交接跟踪'
  if (status.value?.message) return (role.value === 'process' ? '工艺岗' : '计划岗') + ' · 模拟收件箱'
  return '计划岗 · 暂无交接通知'
})
const guidance = computed(() => {
  const state = status.value
  if (!state) return ''
  if (state.status === 'completed') return '本批交接已结束。点物料名称查看已回填的字段，展开办理记录可查看经手人。'
  if (role.value === state.stepKey) {
    if (!state.pending) return '本岗没有待办行。点击清单末尾的“完成本步交接”' +
      (state.stepKey === 'process' && state.active ? '，转给计划岗。' : '，结束本批交接。')
    return state.message + ' 还有 ' + state.pending + ' 行待办理。'
  }
  if (role.value === 'planning' && !state.message) return '工艺岗点击“完成本步交接”后，这里会收到计划岗的模拟通知。'
  if (role.value !== 'prep_entry') return (state.message ? '最近通知：' + state.message + ' ' : '') +
    '当前由' + currentRole.value + '办理。'
  return state.pending ? '本批已交给' + currentRole.value + '，还有 ' + state.pending +
    ' 行待办理。切换到该岗位即可查看通知并回填。' : currentRole.value + '已无待办行，等待该岗位确认完成本步交接。'
})

function refresh() {
  status.value = demo?.status(role.value)
  const payload = demo?.progress() ?? emptyProgress
  saved.value = payload
  const signature = JSON.stringify(payload)
  if (signature !== previousPayload) {
    previousPayload = signature
    emit('progress', payload)
  }
}
function changeRole(key) {
  if (editing.value || key === role.value) return
  openedId.value = ''
  role.value = key
  refresh()
}
async function openRecord(id) {
  lastRecordButton = document.activeElement
  openedId.value = id
  await nextTick()
  recordPanel.value?.focus()
}
function closeRecord() {
  openedId.value = ''
  if (lastRecordButton?.isConnected) lastRecordButton.focus()
}
onMounted(refresh)
</script>

<style scoped>
.walk-handoff {
  --walk-ink: #203b37;
  --walk-muted: #546c64;
  --walk-line: #d8e4dc;
  --walk-accent: #1d654d;
  --mt-primary: var(--walk-accent);
  --mt-border: var(--walk-line);
  --mt-selected-bg: #e9f3ed;
  --mt-surface-raised: #f0f6f1;
  color: var(--walk-ink);
  display: grid;
  gap: 12px;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
}
.walk-handoff__switch, .walk-handoff__roles, .walk-handoff__notice, .walk-handoff__record-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.walk-handoff__switch > span, .walk-handoff__count { font-size: .82rem; color: var(--walk-muted); }
.walk-handoff__switch small { color: var(--walk-muted); }
.walk-handoff__roles { gap: 3px; padding: 3px; border: 1px solid var(--walk-line); border-radius: 10px; background: #eef4ef; }
.walk-handoff :deep(button), .walk-handoff :deep(select), .walk-handoff :deep(input), .walk-handoff :deep(textarea) {
  max-width: 100%; border: 1px solid #b9ccc0; border-radius: 7px; background: white;
  padding: .36rem .65rem; color: var(--walk-ink); font: inherit;
}
.walk-handoff :deep(button:enabled), .walk-handoff :deep(summary), .walk-handoff :deep(select:enabled) { cursor: pointer; }
.walk-handoff :deep(button:enabled:hover) { border-color: var(--walk-accent); color: var(--walk-accent); }
.walk-handoff :deep(button:disabled) { opacity: .56; }
.walk-handoff :deep(:focus-visible) { outline: 2px solid var(--walk-accent); outline-offset: 2px; }
.walk-handoff .walk-handoff__roles button { border: 1px solid transparent; background: transparent; padding: .35rem .9rem; }
.walk-handoff .walk-handoff__roles button[aria-pressed="true"] { color: white; background: var(--walk-accent); }
.walk-handoff__notice {
  justify-content: space-between; align-items: flex-start; background: #f2f7f2;
  border: 1px solid var(--walk-line); border-inline-start: 3px solid #599477; border-radius: 9px; padding: 12px 14px;
}
.walk-handoff__notice > div { flex: 1 1 260px; }
.walk-handoff__notice strong, .walk-handoff__record-title strong { font-weight: 650; }
.walk-handoff__notice p { margin: .2rem 0 0; color: #415d50; font-size: .9rem; line-height: 1.6; }
.walk-handoff__count { white-space: nowrap; font-variant-numeric: tabular-nums; }
.walk-handoff__empty, .walk-handoff__record { background: #fbfcf9; border: 1px solid var(--walk-line); border-radius: 9px; padding: 12px 14px; }
.walk-handoff__record-title span, .walk-handoff__record dt { font-size: .83rem; color: var(--walk-muted); }
.walk-handoff__record-title button { margin-inline-start: auto; }
.walk-handoff__record dl { display: flex; gap: 10px 24px; flex-wrap: wrap; margin: 8px 0 0; }
.walk-handoff__record dd { margin: .15rem 0 0; overflow-wrap: anywhere; }
.walk-handoff :deep(.handoffs) {
  border: 1px solid var(--walk-line); border-radius: 12px; padding: 12px 14px; background: white; font-size: .9rem;
}
.walk-handoff :deep(.handoffs__detail) { max-height: none; overflow: visible; }
.walk-handoff :deep(.handoffs__notice) { border-radius: 5px; font-size: .85rem; }
.walk-handoff :deep(.handoffs__summary) { gap: .2rem 1rem; }
.walk-handoff :deep(.handoffs__summary span), .walk-handoff :deep(.handoffs__row summary) { color: var(--walk-muted); }
.walk-handoff :deep(.handoffs__row) { padding-block: .65rem; }
.walk-handoff :deep(.handoffs__row > button), .walk-handoff :deep(.handoffs__row > span) { margin-block: 2px; }
.walk-handoff :deep(.handoffs__row > button:first-child) { font-weight: 600; color: var(--walk-accent); }
.walk-handoff :deep(.handoffs__row details) { margin-block-start: .22rem; font-size: .83rem; }
.walk-handoff :deep(.handoffs__row fieldset) { background: #f7faf7; border: 1px solid var(--walk-line); border-radius: 8px; margin-block: .5rem; }
.walk-handoff :deep(.handoffs__row textarea) { resize: vertical; }
.walk-handoff :deep(.handoffs__detail > .handoffs__bar > button), .walk-handoff :deep(.handoffs button[type="submit"]:enabled) {
  color: white; border-color: var(--walk-accent); background: var(--walk-accent);
}
@media (max-width: 560px) {
  .walk-handoff { gap: 8px; }
  .walk-handoff__switch { gap: 6px; }
  .walk-handoff .walk-handoff__roles button { padding-inline: .58rem; }
  .walk-handoff__notice { gap: 4px; padding: 9px 10px; }
  .walk-handoff__notice > div { flex-basis: 100%; }
  .walk-handoff :deep(.handoffs) { padding: 9px; }
  .walk-handoff :deep(.handoffs__bar select) { flex: 1 1 140px; }
  .walk-handoff :deep(.handoffs__row fieldset) { margin-inline: 0; }
}
</style>
