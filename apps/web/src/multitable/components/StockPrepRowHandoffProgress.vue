<template>
  <section class="progress" data-testid="stock-prep-row-handoff-progress" :aria-label="t('岗位进度', 'Step progress')">
    <div class="progress__heading">
      <strong>{{ t('岗位进度', 'Step progress') }}</strong>
      <span>{{ t(`当前可见 ${progress.counts.all} 行，其中 ${progress.active} 行有效`, `${progress.counts.all} visible rows, ${progress.active} active`) }}</span>
    </div>
    <table v-if="progress.steps.length" :aria-label="t('各岗位办理行数', 'Rows by step')">
      <thead>
        <tr>
          <th scope="col">{{ t('岗位', 'Step') }}</th>
          <th scope="col">{{ t('进度', 'Phase') }}</th>
          <th scope="col">{{ t('已保存', 'Saved') }}</th>
          <th scope="col">{{ t('无需填写', 'Skipped') }}</th>
          <th scope="col">{{ t('待办理', 'Pending') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="step in progress.steps" :key="step.stepKey" data-testid="stock-prep-row-handoff-step"
          :data-step-key="step.stepKey" :aria-current="step.phase === 'current' ? 'step' : undefined">
          <th scope="row">{{ stockPrepHandoffStepPlain(step.stepKey)?.[isZh ? 'zh' : 'en'] ?? step.stepKey }}</th>
          <td>{{ phaseNames[step.phase] }}</td>
          <td>{{ step.saved }}</td>
          <td>{{ step.skipped }}</td>
          <td>{{ step.phase === 'current' ? step.pending : '—' }}</td>
        </tr>
      </tbody>
    </table>
    <small v-if="progress.steps.length">{{ t('通知只表示发送情况。已保存指办理结果，填写了哪些字段可查看办理记录。', 'Notification status tracks delivery only. Saved counts results. See History for field changes.') }}</small>
    <div class="progress__tools">
      <label>
        {{ t('筛选物料', 'Filter rows') }}
        <select data-testid="stock-prep-row-handoff-filter" :disabled="disabled" :value="modelValue" @change="choose">
          <option v-for="(name, key) in filterNames" :key="key" :value="key">{{ name }} ({{ progress.counts[key] }})</option>
        </select>
      </label>
      <button v-if="modelValue !== 'all'" type="button" :disabled="disabled" @click="$emit('update:modelValue', 'all')">
        {{ t('清除筛选', 'Clear filter') }}
      </button>
    </div>
    <p v-if="!progress.counts[modelValue]" role="status">
      {{ !progress.counts.all ? t('本批次暂无你可见的物料。', 'No materials are visible to you in this handoff.')
        : modelValue === 'mine' ? t('本步没有你可办理的物料。', 'There are no rows for you to handle at this step.')
        : t('没有符合筛选条件的物料。', 'No materials match this filter.') }}
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { stockPrepHandoffStepPlain } from '../../services/integration/stockPreparation/plainLanguage'
import type { HandoffProgress, HandoffRowFilter } from '../stockPrepHandoffProgress'

const props = defineProps<{
  progress: HandoffProgress
  modelValue: HandoffRowFilter
  disabled: boolean
  isZh: boolean
  completed: boolean
  entryBarrier: string
}>()
const emit = defineEmits<{ 'update:modelValue': [filter: HandoffRowFilter] }>()
const t = (zh: string, en: string) => props.isZh ? zh : en
const phaseNames = computed(() => ({
  past: t('已交接', 'Passed on'), current: t('当前步骤', 'Current'),
  future: props.completed ? t('未进入', 'Not reached') : t('未轮到', 'Upcoming'),
  waiting: props.entryBarrier, closed: t('本步结束', 'Ended'),
}))
const filterNames = computed<Record<HandoffRowFilter, string>>(() => ({
  all: t('全部可见行', 'All visible rows'),
  mine: t('我可办理', 'My actionable rows'),
  pending: props.completed ? t('本步无结果', 'No result recorded')
    : props.entryBarrier || t('本步待办理', 'Pending at this step'),
  saved: t('本步已保存', 'Saved at this step'),
  skipped: t('本步无需填写', 'Skipped at this step'),
  missing: t('原物料已失效', 'Unavailable material'),
  withdrawn: t('已撤回', 'Withdrawn'),
  voided: t('已作废', 'Voided'),
}))
function choose(event: Event) {
  if (props.disabled || !(event.target instanceof HTMLSelectElement)) return
  const key = event.target.value
  if (Object.prototype.hasOwnProperty.call(filterNames.value, key)) emit('update:modelValue', key as HandoffRowFilter)
}
</script>

<style scoped>
.progress { display: grid; grid-template-columns: minmax(0, 1fr); gap: .45rem; }
.progress__heading, .progress__tools { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
.progress__heading span, small { color: var(--mt-text-secondary, #52627a); font-size: .85em; }
table { border-collapse: collapse; width: 100%; font-size: .92em; font-variant-numeric: tabular-nums; }
th, td { padding: .35rem; border-bottom: 1px solid var(--mt-border, #d1d5db); text-align: start; }
tr > :nth-child(n+3) { text-align: center; }
tr[aria-current] { background: var(--mt-selected-bg, #eff6ff); color: var(--mt-primary, #1d4ed8); }
label, select { max-width: 100%; }
p { margin-block: .5rem; }
@media (max-width: 540px) {
  th, td { padding: .3rem .1rem; }
  table { table-layout: fixed; }
}
</style>
