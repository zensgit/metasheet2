<template>
  <section v-for="group in groups" :key="group.key" class="preferences">
    <h4>{{ group.title[locale] }}</h4>
    <div class="choice-grid">
      <label v-for="field in group.fields" :key="field">
        <span>{{ optionNames[field][locale] }}</span>
        <select
          :data-testid="`stock-prep-rule-${field}`" :value="values[field]"
          @change="setChoice(field, $event)"
        >
          <option v-for="value in choices[field]" :key="value" :value="value">{{ choiceNames[value][locale] }}</option>
        </select>
      </label>
    </div>
    <p v-if="group.key === 'attention'">{{ isZh
      ? '只有来源能单独识别这些字段时才可分级。无法识别的变化需要人工确认。'
      : 'These levels require a separately identified source field. Unrecognized changes require review.' }}</p>
    <p v-if="group.key === 'manual'">{{ isZh
      ? '变更确认时显示这些填写要求。已完成的记录保留原值，负责人由关联流程分配。'
      : 'Review these instructions during confirmation. Completed records retain their values. Linked workflows handle assignments.' }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { DispositionPlan } from '../../../services/integration/stockPreparation/materialDisposition'
import {
  actionChoices, choiceNames, manualChoices, optionNames, suggestedActions, suggestedManual,
} from '../../../services/integration/stockPreparation/materialRuleOptions'

const props = defineProps<{ plan: DispositionPlan; isZh: boolean }>()
const emit = defineEmits<{ change: [plan: DispositionPlan] }>()
const locale = computed(() => props.isZh ? 0 : 1)
const choices = { ...actionChoices, ...manualChoices }
type Field = keyof typeof choices
const groups = [
  { key: 'attention', title: ['其他关注字段', 'Other fields to monitor'], fields: ['designer_changed', 'remark_changed'] },
  { key: 'actions', title: ['发生变化后，建议怎么处理', 'Suggested actions'], fields: ['added', 'quantity_increase', 'quantity_decrease', 'spec_changed', 'material_changed'] },
  { key: 'manual', title: ['原有人工填写内容', 'Manual entries'], fields: Object.keys(manualChoices) as (keyof typeof manualChoices)[] },
] as const
const values = computed(() => ({
  ...suggestedActions(props.plan.preset), ...props.plan.actions, ...suggestedManual, ...props.plan.manual,
}))
function setChoice(field: Field, event: Event) {
  const value = (event.target as HTMLSelectElement).value
  if (!(choices[field] as readonly string[]).includes(value)) return
  const key = Object.prototype.hasOwnProperty.call(manualChoices, field) ? 'manual' : 'actions'
  const next: Record<string, string> = { ...props.plan[key], [field]: value }
  const defaults = { ...suggestedActions(props.plan.preset), ...suggestedManual }
  if (value === defaults[field]) delete next[field]
  const plan = { ...props.plan }
  if (Object.keys(next).length) Object.assign(plan, { [key]: next })
  else delete plan[key]
  emit('change', plan)
}
</script>

<style scoped>
.preferences { display: grid; gap: 10px; min-width: 0; margin: 6px 0 0; border-top: 1px solid var(--ms-border-light); padding-top: 14px; }
h4, p { margin: 0; }
p { color: var(--ms-text-2); font-size: .875rem; }
.choice-grid { display: grid; gap: 10px 16px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); }
label { display: grid; gap: 4px; min-width: 0; }
select { min-width: 0; width: 100%; padding: 5px 10px; font: inherit; color: inherit; background: var(--ms-bg-page); border: 1px solid var(--ms-border-light); border-radius: 5px; }
select:focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: 2px; }
</style>
