<template>
  <section class="purchase-report" data-testid="purchase-report">
    <strong>{{ title }}</strong>
    <small>{{ report.today }} · {{ report.timeZone }}</small>
    <div class="metrics">
      <div v-for="[name, count] in metrics" :key="name"><span>{{ name }}</span><b>{{ count }}</b></div>
    </div>
    <p>{{ t('未来七天含今天，至', 'Seven days including today, through') }} {{ report.through }}{{ t('，到期未完成', ' · Due and unfinished') }} {{ totals.dueSoon }}{{ t(' 行', ' rows') }}</p>
    <p v-if="totals.undated">{{ t('未完成且交期缺失或无效', 'Open with missing or invalid date') }} {{ totals.undated }}</p>
    <p v-if="totals.unknown || totals.unclearReply">{{ t('完成状态待核实', 'Unknown completion') }} {{ totals.unknown }} · {{ t('未完成且回复待核实', 'Unknown reply on open rows') }} {{ totals.unclearReply }}</p>
    <template v-if="report.kind === 'suppliers'">
      <div class="scroll" v-if="report.suppliers.length">
        <table>
          <thead><tr>
            <th>{{ t('供应商', 'Supplier') }}</th><th>{{ t('总行', 'Rows') }}</th>
            <th>{{ t('已完成', 'Done') }}</th><th>{{ t('待回复', 'Awaiting') }}</th>
            <th>{{ t('逾期', 'Overdue') }}</th><th>{{ t('逾期占比', 'Overdue %') }}</th>
            <th>{{ t('状态未知', 'Unknown') }}</th>
          </tr></thead>
          <tbody><tr v-for="g in report.suppliers" :key="JSON.stringify(g.supplier)">
            <td>{{ g.supplier ?? t('未填供应商', 'Unassigned') }}</td>
            <td>{{ g.total }}</td><td>{{ g.completed }}</td><td>{{ g.awaiting }}</td>
            <td>{{ g.overdue }}</td><td>{{ (100 * g.overdue / g.total).toFixed(1) }}%</td><td>{{ g.unknown }}</td>
          </tr></tbody>
        </table>
      </div>
      <small>{{ t('逾期占比按该供应商全部可见外购行计算。采购完成标记不能证明实际到货。', 'Overdue share uses all visible purchased rows per supplier. Completion does not confirm receipt.') }}</small>
    </template>
    <p v-if="report.kind === 'risk'">{{ t('按已逾期、近期到期、缺交期和状态待核实的顺序排查。仅依据采购记录，无法断定项目会延期。', 'Review overdue, upcoming, undated and unverified rows first. Purchase records alone cannot predict project delays.') }}</p>
    <p v-if="report.kind === 'daily'">{{ t('今日待办', 'Today’s priorities') }} · {{ action }}</p>
    <small>{{ t('待回复仅统计未完成且无回复的行，可能与逾期重叠。逾期指承诺交期早于今天且未完成。', 'Awaiting replies counts open rows without replies and may overlap with overdue rows. Overdue means open and due before today.') }}</small>
    <details v-if="evidence.length" :open="report.kind !== 'suppliers'">
      <summary>{{ t('核对明细', 'Review rows') }} · {{ evidence.length }}{{ truncated ? t('（预览）', ' (preview)') : '' }}</summary>
      <ul>
        <li v-for="(row, i) in evidence" :key="row.id">
          <button type="button" :disabled="disabled" @click="emit('inspect', row.id)">{{ row.label || t('记录 ', 'Record ') + (i + 1) }}</button>
          <div v-if="row.signals">
            <span v-if="report.kind === 'suppliers'">{{ row.supplier ?? t('未填供应商', 'Unassigned') }} · </span>
            {{ stateLabel[row.signals.state] }} {{ row.signals.due ?? '' }}
            <span v-if="row.signals.response"> · {{ replyLabel[row.signals.response] }}</span>
          </div>
        </li>
      </ul>
    </details>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { FollowUpRow, PurchaseReport } from '../../../services/integration/stockPreparation/procurementAssistant'

const props = defineProps<{ report: PurchaseReport; rows: FollowUpRow[]; truncated?: boolean; zh: boolean; disabled: boolean }>()
const emit = defineEmits<{ inspect: [id: string] }>()
const t = (zh: string, en: string) => props.zh ? zh : en
const totals = computed(() => props.report.totals)
const title = computed(() => ({
  risk: t('项目交付风险', 'Project delivery risks'),
  daily: t('采购日报', 'Daily procurement report'),
  suppliers: t('供应商履约分析', 'Supplier performance'),
})[props.report.kind])
const metrics = computed<[string, number][]>(() => {
  const n = totals.value
  return [[t('已完成', 'Done'), n.completed], [t('未完成', 'Open'), n.total - n.completed - n.unknown],
    [t('已逾期', 'Overdue'), n.overdue], [t('待回复', 'Awaiting'), n.awaiting]]
})
const action = computed(() => {
  const n = totals.value
  if (n.overdue) return t('先核实逾期物料的新交期。', 'Confirm revised dates for overdue items first.')
  if (n.dueSoon) return t('确认七天内到期物料的交付安排。', 'Check delivery plans for items due within seven days.')
  if (n.undated || n.unknown || n.unclearReply) return t('核实缺失交期或不明状态。', 'Verify missing dates and unknown statuses.')
  if (n.awaiting) return t('跟进未回复的采购项。', 'Follow up on outstanding replies.')
  return t('暂无紧急跟进项。', 'No urgent follow-ups identified.')
})
const evidence = computed(() => props.rows.filter(r => props.report.kind === 'suppliers' || r.signals?.state !== 'completed'))
const stateLabel = computed(() => ({
  overdue: t('逾期', 'Overdue'), dueSoon: t('近期到期', 'Due soon'), undated: t('交期待核实', 'Check date'),
  completed: t('已完成', 'Done'), unknown: t('完成状态待核实', 'Check status'), later: t('未完成', 'Open'),
}))
const replyLabel = computed(() => ({
  replied: t('已回复', 'Replied'), awaiting: t('未回复', 'Awaiting reply'), unclearReply: t('回复待核实', 'Check reply'),
}))
</script>

<style scoped>
.purchase-report { font-size: 13px; line-height: 1.55; }
.purchase-report strong, .purchase-report small { display: block; margin-bottom: 6px; }
.purchase-report small { opacity: .8; }
.metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px; }
.metrics div { padding: 6px; border-radius: 6px; background: rgb(54 126 146 / 9%); overflow-wrap: anywhere; }
.metrics b { display: block; font-size: 19px; }
.scroll { overflow-x: auto; margin: 10px 0; }
table { border-collapse: collapse; min-width: 100%; font-size: 12px; font-variant-numeric: tabular-nums; }
th, td { text-align: right; padding: 5px; border-bottom: 1px solid #cfdbe3; white-space: nowrap; }
th:first-child, td:first-child { text-align: left; white-space: normal; min-width: 60px; overflow-wrap: anywhere; }
summary, button { cursor: pointer; }
ul { list-style: none; padding: 0; }
li { margin: 8px 0; }
button { background: none; color: inherit; border: 0; padding: 0; text-align: left; text-decoration: underline; }
</style>
