<template>
  <div class="receipt" data-testid="stock-prep-receipt-rules">
    <details>
      <summary>
        {{ bi('本批处置方式', 'Rules at receipt') }} · <strong>{{ name }}</strong>
        {{ receipt.version ? 'v' + receipt.version : bi('默认', 'Default') }}
        <span>{{ bi('查看填写要求', 'View entry instructions') }}</span>
      </summary>
      <dl>
        <div v-for="(value, field) in manual" :key="field">
          <dt>{{ optionNames[field][locale] }}</dt><dd>{{ choiceNames[value][locale] }}</dd>
        </div>
      </dl>
      <p>{{ bi('请按本批要求核对人工填写内容。已完成记录保留原值。', 'Check manual entries against these instructions. Completed records retain their values.') }}</p>
    </details>
    <div v-if="counts.length > 1" class="filters">
      <button type="button" data-testid="stock-prep-material-filter-all" :disabled="disabled" :aria-pressed="filter === 'all'" @click="emit('update:filter', 'all')">
        {{ bi('本页全部', 'All on page') }} {{ levels.length }}
      </button>
      <button
        v-for="item in counts" :key="item.kind" type="button" :disabled="disabled" :aria-pressed="filter === item.kind"
        :data-testid="`stock-prep-material-filter-${item.kind}`" @click="emit('update:filter', item.kind)"
      >{{ dispositionLevelLabels[item.kind][locale] }} {{ item.count }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { RulesAtReceipt } from '../../../services/integration/stockPreparation/refreshChangePlan'
import { defaultPlan, levels as kinds, type DispositionLevel } from '../../../services/integration/stockPreparation/materialDisposition'
import { dispositionLevelLabels } from '../../../services/integration/stockPreparation/materialChangeLabels'
import { choiceNames, optionNames, suggestedManual } from '../../../services/integration/stockPreparation/materialRuleOptions'

const props = defineProps<{
  receipt: RulesAtReceipt
  levels: (DispositionLevel | null)[]
  filter: DispositionLevel | 'all'
  disabled: boolean
  isZh: boolean
}>()
const emit = defineEmits<{ 'update:filter': [filter: DispositionLevel | 'all'] }>()
const locale = computed(() => props.isZh ? 0 : 1)
const bi = (zh: string, en: string) => props.isZh ? zh : en
const name = computed(() => {
  const { name, preset } = props.receipt.active
  return name !== defaultPlan(preset).name || props.isZh ? name :
    { std: 'Standard equipment', custom: 'Custom equipment', spare: 'After-sales spares' }[preset]
})
const manual = computed(() => ({ ...suggestedManual, ...props.receipt.active.manual }))
const counts = computed(() => kinds.map(kind => ({ kind, count: props.levels.filter(value => value === kind).length })).filter(item => item.count))
</script>

<style scoped>
.receipt, .filters, dl { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px 14px; }
.receipt { justify-content: space-between; color: var(--ms-text-2); font-size: 14px; }
summary { cursor: pointer; overflow-wrap: anywhere; }
summary span { color: var(--ms-color-primary); margin-inline-start: 8px; }
details[open] { width: 100%; }
dl { gap: 12px 28px; padding: 12px 16px; margin-bottom: 8px; border-radius: 8px; background: var(--ms-bg-page); }
dd { margin: 4px 0 0; font-weight: 600; color: var(--ms-text-1); }
button { background: transparent; color: inherit; font: inherit; border: 1px solid var(--ms-border-1); border-radius: 6px; padding: 4px 8px; cursor: pointer; }
button[aria-pressed="true"] { color: var(--ms-color-primary); border-color: currentColor; }
</style>
