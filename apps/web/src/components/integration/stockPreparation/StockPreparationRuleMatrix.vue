<template>
  <section class="rule-matrix">
    <table :aria-label="bi('字段变化规则', 'Field change rules')">
      <thead><tr>
        <th scope="col">{{ bi('字段变化', 'Field change') }}</th>
        <th scope="col">{{ levelHeading }}</th>
        <th scope="col">{{ actionHeading }}</th>
      </tr></thead>
      <tbody>
        <tr v-for="row in rows" :key="row.key">
          <th scope="row">{{ row.name[locale] }}</th>
          <td>
            <span class="mobile-label" aria-hidden="true">{{ levelHeading }}</span>
            <select
              v-if="row.attention" :aria-label="row.name[locale] + ' · ' + levelHeading"
              :data-testid="'stock-prep-rule-' + row.attention" :value="values[row.attention]" @change="setChoice(row.attention, $event)">
              <option v-for="value in actionChoices[row.attention]" :key="value" :value="value">{{ choiceNames[value][locale] }}</option>
            </select>
            <select
              v-else-if="row.level && allowedLevels(row.level).length > 1"
              :aria-label="row.name[locale] + ' · ' + levelHeading" :data-testid="'stock-prep-rule-level-' + row.level"
              :value="configuredLevel(plan, row.level)" @change="setLevel(row.level, $event)">
              <option v-for="level in allowedLevels(row.level)" :key="level" :value="level">{{ dispositionLevelLabels[level][locale] }}</option>
            </select>
            <span v-else>{{ dispositionLevelLabels.must[locale] }}</span>
          </td>
          <td>
            <span class="mobile-label" aria-hidden="true">{{ actionHeading }}</span>
            <select
              v-if="row.action" :aria-label="row.name[locale] + ' · ' + actionHeading"
              :data-testid="'stock-prep-rule-' + row.action" :value="values[row.action]" @change="setChoice(row.action, $event)">
              <option v-for="value in actionChoices[row.action]" :key="value" :value="value">{{ choiceNames[value][locale] }}</option>
            </select>
            <span v-else class="muted">{{ bi('无单独建议', 'No separate action') }}</span>
          </td>
        </tr>
      </tbody>
    </table>
    <p class="muted">{{ bi('设计人员和备注需由来源单独识别；无法识别的变化需人工确认。', 'Designer and remark changes must be identified separately by the source. Unrecognized changes require review.') }}</p>
    <details v-if="locked.length">
      <summary>{{ bi('始终需要人工确认', 'Always reviewed manually') }} · {{ locked.length }}</summary>
      <ul><li v-for="field in locked" :key="field">{{ materialChangeLabels[field][locale] }}</li></ul>
    </details>
    <fieldset class="manual">
      <legend>{{ bi('原有人工填写内容', 'Manual entries') }}</legend>
      <p class="muted">{{ bi('变更确认时显示这些填写要求。已完成的记录保留原值，负责人由关联流程分配。', 'Review these instructions during confirmation. Completed records retain their values. Linked workflows handle assignments.') }}</p>
      <div class="manual-fields">
        <label v-for="field in manualFieldsList" :key="field">
          {{ optionNames[field][locale] }}
          <select :data-testid="'stock-prep-rule-' + field" :value="values[field]" @change="setChoice(field, $event)">
            <option v-for="value in manualChoices[field]" :key="value" :value="value">{{ choiceNames[value][locale] }}</option>
          </select>
        </label>
      </div>
    </fieldset>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { allowedLevels, configuredLevel, dispositionChangeTypes, type DispositionChangeType, type DispositionLevel, type DispositionPlan } from '../../../services/integration/stockPreparation/materialDisposition'
import { dispositionLevelLabels, materialChangeLabels } from '../../../services/integration/stockPreparation/materialChangeLabels'
import { actionChoices, choiceNames, manualChoices, optionNames, suggestedActions, suggestedManual } from '../../../services/integration/stockPreparation/materialRuleOptions'

const props = defineProps<{ plan: DispositionPlan; isZh: boolean; manualFields?: readonly DispositionChangeType[] }>()
const emit = defineEmits<{ change: [plan: DispositionPlan] }>()
const locale = computed(() => props.isZh ? 0 : 1)
const bi = (zh: string, en: string) => props.isZh ? zh : en
const levelHeading = computed(() => bi('关注级别', 'Attention level'))
const actionHeading = computed(() => bi('建议处理方式', 'Suggested action'))
const manualFieldsList = Object.keys(manualChoices) as (keyof typeof manualChoices)[]
const choices = { ...actionChoices, ...manualChoices }
const defaults = computed(() => ({ ...suggestedActions(props.plan.preset), ...suggestedManual }))
const values = computed(() => ({ ...defaults.value, ...props.plan.actions, ...props.plan.manual }))

type Attention = 'designer_changed' | 'remark_changed'
type Action = Exclude<keyof typeof actionChoices, Attention>
interface Row {
  key: string
  name: readonly [string, string]
  level?: DispositionChangeType
  attention?: Attention
  action?: Action
}
const locked = computed(() => dispositionChangeTypes.filter(type => type !== 'quantity_changed' &&
  (allowedLevels(type).length === 1 || props.manualFields?.includes(type))))
const rows = computed<Row[]>(() => {
  const list: Row[] = []
  for (const type of dispositionChangeTypes) {
    if (locked.value.includes(type)) continue
    if (type === 'quantity_changed') {
      for (const direction of ['quantity_increase', 'quantity_decrease'] as const) {
        list.push({ key: direction, name: optionNames[direction], level: type, action: direction })
      }
    } else {
      const action = type === 'added' || type === 'spec_changed' || type === 'material_changed' ? type : undefined
      list.push({ key: type, name: materialChangeLabels[type], level: type, action })
    }
  }
  for (const attention of ['designer_changed', 'remark_changed'] as const) {
    list.push({ key: attention, name: optionNames[attention], attention })
  }
  return list
})
function setLevel(type: DispositionChangeType, event: Event) {
  const value = (event.target as HTMLSelectElement).value as DispositionLevel
  if (!allowedLevels(type).includes(value) || allowedLevels(type).length < 2 || props.manualFields?.includes(type)) return
  emit('change', { ...props.plan, overrides: { ...props.plan.overrides, [type]: value } })
}
function setChoice(field: keyof typeof choices, event: Event) {
  const value = (event.target as HTMLSelectElement).value
  if (!(choices[field] as readonly string[]).includes(value)) return
  const key = Object.prototype.hasOwnProperty.call(manualChoices, field) ? 'manual' : 'actions'
  const next: Record<string, string> = { ...props.plan[key], [field]: value }
  if (value === defaults.value[field]) delete next[field]
  const plan = { ...props.plan }
  if (Object.keys(next).length) Object.assign(plan, { [key]: next })
  else delete plan[key]
  emit('change', plan)
}
</script>

<style scoped>
.rule-matrix { display: grid; gap: 10px; min-width: 0; }
table { width: 100%; table-layout: fixed; border-collapse: collapse; }
th, td { padding: 7px 10px; text-align: start; vertical-align: middle; border-bottom: 1px solid var(--ms-border-light); overflow-wrap: anywhere; }
th { font-weight: 600; }
thead { background: var(--ms-bg-page); }
.muted { color: var(--ms-text-2); font-size: .875rem; margin: 0; }
.mobile-label { display: none; }
select { width: 100%; max-width: 100%; min-width: 0; box-sizing: border-box; padding: 5px 7px; font: inherit; color: inherit;
  background: var(--ms-bg-surface, white); border: 1px solid var(--ms-border-light); border-radius: 5px; }
select:focus-visible, summary:focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: 2px; }
summary { cursor: pointer; }
ul { display: flex; flex-wrap: wrap; gap: 4px 24px; padding-inline-start: 20px; }
.manual { min-width: 0; margin: 6px 0 0; padding: 8px 12px 12px; border: 1px solid var(--ms-border-light); border-radius: 6px; }
.manual legend { padding-inline: 4px; font-weight: 600; }
.manual-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 160px), 1fr)); gap: 8px 12px; margin-top: 8px; }
.manual-fields label { display: grid; gap: 3px; min-width: 0; }
@media (max-width: 600px) {
  thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  table, tbody { display: block; }
  tr { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr); gap: 5px 10px; padding: 8px 0; border-bottom: 1px solid var(--ms-border-light); }
  th, td { min-width: 0; padding: 0; border: 0; }
  th[scope="row"] { grid-column: 1 / -1; }
  .mobile-label { display: block; color: var(--ms-text-2); font-size: .8rem; }
}
</style>
