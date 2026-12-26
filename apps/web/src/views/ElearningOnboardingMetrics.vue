<template>
  <section class="metrics" data-testid="onboarding-metrics">
    <h4>{{ tr('Plan progress', '计划进度') }}</h4>
    <p>{{ tr('Counts active course assignments. Each course counts once per learner. Revoked assignments are excluded.',
      '按有效指派课次统计。同一学员参加多门课分别计数，已撤销的指派不计入。') }}</p>
    <div class="totals">
      <div>
        <span>{{ tr('Assigned', '已指派') }}</span>
        <strong>{{ summary.total.assigned }}</strong>
      </div>
      <div>
        <span>{{ tr('Completed / assigned', '完成率 · 已完成 / 已指派') }}</span>
        <strong>{{ rate(summary.total.completed, summary.total.assigned) }}</strong>
        <span>{{ summary.total.completed }} / {{ summary.total.assigned }}</span>
      </div>
      <div>
        <span>{{ tr('Passed / results released', '通过率 · 已通过 / 已公布成绩') }}</span>
        <strong>{{ rate(summary.total.passed, summary.total.attempted) }}</strong>
        <span>{{ summary.total.passed }} / {{ summary.total.attempted }}</span>
      </div>
    </div>
    <div v-if="summary.departments.length" class="scroll" tabindex="0">
      <table>
        <thead>
          <tr>
            <th scope="col">{{ tr('Department', '部门') }}</th>
            <th scope="col">{{ tr('Assigned', '已指派') }}</th>
            <th scope="col">{{ tr('Completion rate', '完成率') }}</th>
            <th scope="col">{{ tr('Pass rate', '通过率') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, index) in summary.departments" :key="index">
            <th scope="row">{{ row.department || tr('Unspecified', '未填写部门') }}</th>
            <td>{{ row.assigned }}</td>
            <td>{{ rate(row.completed, row.assigned) }} <span>({{ row.completed }}/{{ row.assigned }})</span></td>
            <td>{{ rate(row.passed, row.attempted) }} <span>({{ row.passed }}/{{ row.attempted }})</span></td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<script setup lang="ts">
import type { OnboardingSummary } from '../services/elearningOnboarding'

const props = defineProps<{ summary: OnboardingSummary, isZh: boolean }>()
const tr = (en: string, zh: string) => props.isZh ? zh : en
const rate = (part: number, total: number) => total === 0
  ? '—'
  : Intl.NumberFormat(props.isZh ? 'zh-CN' : 'en', { style: 'percent', maximumFractionDigits: 1 }).format(part / total)
</script>

<style scoped>
.metrics { display: grid; min-width: 0; gap: var(--ms-space-2); grid-template-columns: minmax(0, 1fr); }
.metrics h4, .metrics p { margin: 0; }
p, span { color: var(--ms-text-2); font-size: .9rem; }
.totals { display: grid; grid-template-columns: .7fr 1fr 1fr; gap: var(--ms-space-2); }
.totals div {
  background: var(--ms-bg-page);
  padding: var(--ms-space-3);
  border-radius: var(--ms-radius-md);
  display: flex;
  flex-wrap: wrap;
  gap: var(--ms-space-2);
  align-content: flex-start;
  align-items: baseline;
}
.totals span:first-child { flex-basis: 100%; }
.totals strong { color: var(--ms-color-primary); font-size: var(--ms-font-size-page-title); }
.scroll { overflow: auto; }
table { border-collapse: collapse; font-size: .94rem; text-align: left; white-space: nowrap; width: 100%; }
th, td { font-variant-numeric: tabular-nums; padding: var(--ms-space-2); border-bottom: 1px solid var(--ms-border-light); }
@media (max-width: 550px) {
  .totals { grid-template-columns: 1fr 1fr; }
  .totals div:first-child { grid-column: 1 / -1; align-items: center; }
  .totals div:first-child span { flex: 1; }
}
</style>
