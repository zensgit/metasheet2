<template>
  <section v-if="settingsOnly || changedRows.length" class="disposition" :aria-label="settingsOnly ? bi('订单规则方案', 'Order rule plans') : bi('处置试算', 'Disposition preview')">
    <div class="heading">
      <div>
        <span class="muted">{{ settingsOnly ? bi('当前方案', 'Current plan') : paused ? bi('本地方案 · 已暂停分级', 'Local plan · suggestions paused') : bi('当前处置方式 · 本次预览', 'Current plan · preview only') }}</span>
        <strong class="current-name">{{ planLabel(current) }}</strong>
      </div>
      <button v-if="!paused && !settingsOnly" ref="moreButton" type="button" :aria-expanded="open" :disabled="saving" @click="toggleOpen">
        {{ open ? bi('收起', 'Less') : bi('更多', 'More') }}
      </button>
    </div>
    <div v-if="paused" class="paused">
      <p v-if="!samePlan(candidate, current)">{{ bi('未应用的试算', 'Unapplied trial') }} · {{ planLabel(candidate) }}</p>
      <p v-if="localCopies.length">{{ bi('本地新增副本', 'New local copies') }} · {{ localCopies.join(bi('、', ', ')) }}</p>
      <p v-if="trialCopies.length">{{ trialCopySummary }}</p>
      <div v-if="latest" role="status" class="comparison">
        <h4>{{ bi('本单最新方案', 'Latest order plan') }} v{{ latest.version }} · {{ planLabel(latest.rules.active) }}</h4>
        <p class="muted">{{ hasUnsavedRuleEdit
          ? bi('左边是您还没保存的，右边是最新保存的。这里不会合并。您可以照着重新填。', 'The left side is what you have not saved. The right side is the latest save. Nothing is merged. You can fill yours in again from this list.')
          : bi('仅核对本地已应用方案与最新方案。不会合并、覆盖或下发。', 'Review the applied local plan and latest plan. No changes are merged, overwritten or dispatched.') }}</p>
        <table v-if="nameDifference || fieldDifferences.length || optionDifferences.length">
          <thead><tr>
            <th scope="col">{{ bi('变化', 'Change') }}</th>
            <th scope="col">{{ hasUnsavedRuleEdit ? bi('我的修改', 'My edit') : bi('本地', 'Local') }}</th>
            <th scope="col">{{ hasUnsavedRuleEdit ? bi('最新保存', 'Latest saved') : bi('最新', 'Latest') }}</th>
          </tr></thead>
          <tbody><tr v-if="nameDifference">
            <th scope="row">{{ bi('方案', 'Plan') }}</th>
            <td>{{ nameDifference.local }}</td><td>{{ nameDifference.remote }}</td>
          </tr>
          <tr v-for="diff in fieldDifferences" :key="diff.type">
            <th scope="row">{{ changeLabel(diff.type) }}</th>
            <td>{{ levelLabel(diff.local) }}</td><td>{{ levelLabel(diff.remote) }}</td>
          </tr>
          <tr v-for="diff in optionDifferences" :key="diff.key">
            <th scope="row">{{ bi(...optionNames[diff.key]) }}</th>
            <td>{{ choiceNames[diff.before][isZh ? 0 : 1] }}</td>
            <td>{{ choiceNames[diff.after][isZh ? 0 : 1] }}</td>
          </tr></tbody>
        </table>
        <p v-else>{{ bi('两个方案的字段处置方式相同。', 'The field settings are identical.') }}</p>
        <p v-if="copyDifference" class="muted">{{ copyDifference }}</p>
      </div>
    </div>
    <ul v-else-if="!settingsOnly && filterOptions.length" class="totals filters" :aria-label="bi('按分级筛选本页物料', 'Filter materials on this page by level')">
      <li v-for="option in filterOptions" :key="option.level" :data-level="option.level">
        <button
          type="button" :data-testid="`stock-prep-material-filter-${option.level}`"
          :aria-pressed="levelFilter === option.level" :disabled="saving || blocked"
          @click="emit('update:levelFilter', option.level)"
        >{{ option.label }} <b>{{ option.count }}</b></button>
      </li>
    </ul>
    <ul v-else-if="!settingsOnly" class="totals" :aria-label="bi('本页分级统计', 'Preview counts on this page')">
      <li v-for="level in levels" :key="level" :data-level="level">
        {{ levelLabel(level) }} <b>{{ counts[level] }}</b>
      </li>
    </ul>

    <div
      v-if="(settingsOnly || open) && !paused" class="picker" :class="{ 'picker--settings': settingsOnly }"
      :inert="saving || undefined" @keydown.esc.stop="cancelEditing">
      <fieldset>
        <legend>{{ settingsOnly ? bi('选择规则方案', 'Choose a rule plan') : bi('选择方案试算', 'Choose a plan to compare') }}</legend>
        <div class="choices">
          <button
            v-for="(option, index) in options" :key="index" type="button"
            :aria-pressed="historyVersion === null && (settingsOnly ? selectedIndex === index : samePlan(candidate, option))"
            :disabled="naming" @click="select(option)"
          >{{ planLabel(option) }}</button>
        </div>
        <template v-if="settingsOnly">
          <p v-for="plan in renamedBuiltins" :key="plan.preset" class="muted" data-testid="stock-prep-rule-renamed-builtin">
            {{ bi(`「${plan.name}」基于${builtinName(plan.preset)}`, `“${plan.name}” is based on ${builtinName(plan.preset)}`) }}
          </p>
        </template>
      </fieldset>
      <StockPreparationDispositionHistory
        v-if="baseline && loadHistory"
        :load-history="loadHistory"
        :is-zh="isZh"
        :plan-label="planLabel"
        :selected-version="historyVersion"
        :settings-only="settingsOnly"
        :can-save="writable"
        @choose="chooseHistory"
        @reload="emit('reloadOrder')"
      />
      <div v-if="!settingsOnly" class="comparison">
        <h4>{{ bi('本页级别变化', 'Level changes on this page') }}</h4>
        <p class="muted">
          {{ bi('当前', 'Current') }} · {{ planLabel(current) }} →
          {{ bi('试算', 'Trial') }} · {{ planLabel(candidate) }}
          <span v-if="historyVersion !== null">{{ bi(`（历史版本 v${historyVersion}）`, `(from v${historyVersion})`) }}</span>
        </p>
        <p v-if="historyVersion !== null" class="muted">
          {{ writable
            ? bi('先应用到本项目预览，再单独保存到本订单，才会形成新版本。', 'Apply the plan to this preview, then save it to this order to create a new version.')
            : bi('选择「应用到本项目预览」后，仅影响本次预览。', 'Apply the plan to use it in this preview only.') }}
        </p>
        <p v-if="heldCount" class="muted">
          {{ bi('原始明细中已挂起的行数', 'Rows on hold in the original detail') }} ·
          {{ heldCount }} · {{ bi('试算保留挂起状态', 'The hold stays in place') }}
        </p>
        <p role="status">
          {{ differences.length
            ? bi(`有 ${differences.length} 项级别变化`, `${differences.length} changed on this page`)
            : fieldOnlyChanges.length
              ? bi('本页物料的整行级别不变。', 'The overall level of each material stays the same.')
              : bi('两种方案对本页变更的分级相同。', 'Both plans give these changes the same levels.') }}
        </p>
        <ul v-if="differences.length" class="differences">
          <li v-for="item in differences.slice(0, visibleCount)" :key="item.number">
            <span>
              <b>{{ bi(`第 ${item.number} 行`, `Row ${item.number}`) }}</b> · {{ item.description }}
              <small v-if="item.held" class="muted">({{ bi('原行挂起', 'Source on hold') }})</small>
            </span>
            <span>{{ levelLabel(item.before) }} → <strong>{{ levelLabel(item.after) }}</strong></span>
            <small
              v-for="field in item.fields" :key="field.type" class="row-field-change muted"
              data-testid="stock-prep-trial-row-field-change"
            >{{ changeLabel(field.type) }} · {{ levelLabel(field.before) }} → {{ levelLabel(field.after) }}</small>
          </li>
        </ul>
        <button v-if="differences.length > visibleCount" type="button" @click="visibleCount += pageSize">
          {{ bi('显示更多变化', 'Show more changes') }}
        </button>
        <div v-if="fieldOnlyChanges.length" class="field-changes" data-testid="stock-prep-trial-field-changes">
          <h4>{{ bi('这些行的字段处置变化了，整行级别不变', 'Field changes that leave the row level unchanged') }}</h4>
          <ul>
            <li v-for="item in fieldOnlyChanges" :key="item.type">
              <div>
                <b>{{ changeLabel(item.type) }}</b>
                <details v-if="item.numbers.length > pageSize" :key="item.numbers.join(',')" class="muted">
                  <summary>{{ bi(`查看 ${item.numbers.length} 行`, `Show ${item.numbers.length} rows`) }}</summary>
                  {{ rowNumbers(item.numbers) }}
                </details>
                <span v-else class="muted"> · {{ rowNumbers(item.numbers) }}</span>
              </div>
              <span>{{ levelLabel(item.before) }} → <strong>{{ levelLabel(item.after) }}</strong></span>
            </li>
          </ul>
        </div>
      </div>
      <template v-if="settingsOnly">
        <fieldset class="rule-editor" :disabled="!writable || saving || blocked || naming">
          <label class="rule-name">
            {{ bi('方案名称', 'Plan name') }}
            <input
              type="text" data-testid="stock-prep-rule-name" maxlength="32" autocomplete="off"
              :readonly="builtinSelected" :aria-describedby="builtinSelected && writable ? 'stock-prep-rule-builtin-name' : undefined"
              :value="displayName(candidate)" @input="rename">
          </label>
          <p v-if="builtinSelected && writable" id="stock-prep-rule-builtin-name" class="muted">
            {{ bi('内置方案不能直接改名。需要新名称时，请用「另存为」。', 'A built-in plan cannot be renamed here. Use “Save as” for a new name.') }}
          </p>
          <div v-if="builtinChanged" class="builtin" data-testid="stock-prep-rule-builtin">
            <span>{{ bi(`基于${builtinName(candidate.preset)}`, `Based on ${builtinName(candidate.preset)}`) }}</span>
            <button v-if="writable" type="button" data-testid="stock-prep-rule-restore" @click="restoreBuiltin">
              {{ bi('恢复默认', 'Restore default') }}
            </button>
          </div>
          <p v-else-if="builtinRestored" role="status" class="muted">
            {{ bi('已恢复为默认内容，点「保存」后生效。', 'The default is restored. Select “Save” to apply it.') }}
          </p>
          <StockPreparationRuleMatrix :plan="candidate" :is-zh="isZh" :manual-fields="manualFields" @change="editPreferences" />
        </fieldset>
        <div v-if="writable" class="settings-actions">
          <p v-if="historyCopy?.error" role="alert">{{ historyCopy.error }}</p>
          <p v-else-if="historyCopy?.append" role="status">{{ bi(
            `保存后会新增一份副本「${historyCopy.plan.name}」并启用它，已有副本不变。`,
            `Saving will add and activate a new copy named “${historyCopy.plan.name}”. Existing copies will stay unchanged.`) }}</p>
          <p v-if="feedback" role="alert">{{ feedbackText }}</p>
          <div v-if="naming" class="actions" data-testid="stock-prep-rule-copy-form">
            <label class="rule-name">
              {{ bi('新方案名称', 'New plan name') }}
              <input
                ref="copyInput" v-model="copyName" type="text" maxlength="32" autocomplete="off"
                data-testid="stock-prep-rule-copy-name" @input="feedback = ''" @keydown.enter.prevent="saveSettings(true)">
            </label>
            <button type="button" @click="cancelCopy">{{ bi('取消', 'Cancel') }}</button>
            <button type="button" class="apply" :disabled="saving || blocked || !copyName.trim()" @click="saveSettings(true)">
              {{ saving ? bi('正在保存…', 'Saving…') : bi('确认另存为', 'Save new plan') }}
            </button>
          </div>
          <div v-else class="actions">
            <span v-if="!historyCopy?.error" class="muted">{{ copyCount >= maxSaved ? bi('本订单已有 20 个副本。', 'This order has 20 saved copies.')
              : bi('保存后，本订单以后分批拉取时按此方案核对；系统核实不了规则的批次，仍需人工核对。', 'This plan is used when this order is pulled in batches from now on. Batches whose rules cannot be verified are still reviewed by hand.') }}</span>
            <button type="button" :disabled="saving || blocked" @click="cancelEditing">{{ bi('取消', 'Cancel') }}</button>
            <button
              ref="copyButton" type="button" data-testid="stock-prep-rule-save-as"
              :disabled="saving || blocked || copyCount >= maxSaved" @click="beginCopy">{{ bi('另存为', 'Save as') }}</button>
            <button
              type="button" class="apply" data-testid="stock-prep-project-material-change-rules-set"
              :disabled="saving || blocked || !!historyCopy?.error" @click="saveSettings(false)">{{ saving ? bi('正在保存…', 'Saving…') : bi('保存', 'Save') }}</button>
          </div>
        </div>
        <p v-else class="muted">{{ bi('只读 · 你可以查看方案，无法保存修改。', 'Read only. You can view plans but cannot save edits.') }}</p>
      </template>
      <template v-else>
        <button type="button" :aria-expanded="editing" @click="editing = !editing">
          {{ bi('改名或自定义字段', 'Rename or customize fields') }}
        </button>
        <fieldset v-if="editing" class="editor">
          <legend>{{ bi('自定义方案', 'Customize plan') }}</legend>
          <p class="muted">{{ bi('数量、单位、移除和无法确定归属的变化必须人工确认。多个字段同时变化时，以最严格的级别为准。', 'Quantity, unit, removal and uncertain matches require review. The strictest level applies across fields.') }}</p>
          <label class="name">
            {{ bi('方案名称', 'Plan name') }}
            <input
              type="text" maxlength="32" autocomplete="off" :value="displayName(candidate)"
              @input="rename"
            >
          </label>
          <h4>{{ bi('哪些变化需要关注', 'Fields to monitor') }}</h4>
          <div class="fields">
            <label v-for="type in visibleFields" :key="type">
              <span>{{ changeLabel(type) }}</span>
              <select v-if="manualFields?.includes(type)" disabled>
                <option value="must">{{ bi('人工维护 · 必须确认', 'Operator entry · must confirm') }}</option>
              </select>
              <select
                v-else
                :value="configuredLevel(candidate, type)" :disabled="allowedLevels(type).length === 1"
                @change="editLevel(type, $event)"
              >
                <option v-for="level in allowedLevels(type)" :key="level" :value="level">{{ levelLabel(level) }}</option>
              </select>
            </label>
          </div>
          <StockPreparationRulePreferences :plan="candidate" :is-zh="isZh" @change="editPreferences" />
          <p class="muted">{{ bi('本项目预览最多可复用 20 个副本。', 'You can reuse up to 20 copies in this project preview.') }}</p>
          <button type="button" :disabled="copyCount >= maxSaved" @click="stageCopy">
            {{ bi('另存为可复用方案', 'Save as reusable plan') }}
          </button>
        </fieldset>
        <p v-if="feedback" role="status">{{ feedbackText }}</p>
        <div v-if="trialCopies.length" role="status">
          <p>{{ trialCopySummary }}</p>
          <p class="muted">{{ writable
            ? bi('应用后可保存到本订单。取消试算会移除这些副本。', 'Apply these copies to the preview before saving them to the order. Cancelling the trial removes them.')
            : bi('应用后可在本页复用。取消试算会移除这些副本。', 'Apply these copies to reuse them on this page. Cancelling the trial removes them.') }}</p>
        </div>
        <div class="actions">
          <button type="button" @click="closeAndFocus">{{ bi('取消试算', 'Cancel trial') }}</button>
          <button type="button" class="apply" :disabled="!hasUnappliedTrial" @click="apply">
            {{ bi('应用到本项目预览', 'Use in this project preview') }}
          </button>
        </div>
      </template>
    </div>
    <div v-if="writable && !settingsOnly" v-show="open || dirty || saving" class="save-order">
      <div class="order-summary">
        <p class="muted">{{ bi('保存已应用的方案和副本，供下次打开本订单时使用。', 'Save the applied plan and its copies for the next time you open this order.') }}</p>
        <p v-if="localCopies.length">{{ bi('待保存副本', 'Copies pending save') }} · {{ localCopies.join(bi('、', ', ')) }}</p>
      </div>
      <button v-if="dirty" type="button" :disabled="saving || blocked" @click="discardDraft">
        {{ bi('放弃本单草稿', 'Discard order draft') }}
      </button>
      <button
        type="button" data-testid="stock-prep-project-material-change-rules-set"
        :disabled="!canSubmit" @click="saveOrder"
      >
        {{ saving ? bi('正在保存…', 'Saving…') : bi('保存到本订单', 'Save to this order') }}
      </button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { useWorkbenchDraft } from './workbenchDrafts'
import StockPreparationDispositionHistory from './StockPreparationDispositionHistory.vue'
import StockPreparationRuleMatrix from './StockPreparationRuleMatrix.vue'
import StockPreparationRulePreferences from './StockPreparationRulePreferences.vue'
import { choiceNames, optionNames, preferenceDifferences } from '../../../services/integration/stockPreparation/materialRuleOptions'
import { englishPresetNames as englishNames } from '../../../services/integration/stockPreparation/materialChangeRules'
import type { MaterialChangeRules as Configuration, MaterialRulesHistoryEntry, MaterialRulesState } from '../../../services/integration/stockPreparation/materialChangeRules'
import {
  allowedLevels, configuredLevel, defaultPlan, dispositionChangeTypes, evaluateDisposition, levels, parsePlan, presetIds, previewDispositionLevel,
  type DispositionChangeType, type DispositionLevel, type DispositionPlan, type DispositionRow, type PresetId,
} from '../../../services/integration/stockPreparation/materialDisposition'
import { dispositionLevelLabels, materialChangeLabels } from '../../../services/integration/stockPreparation/materialChangeLabels'
import { proposalChangeTypes } from '../../../services/integration/stockPreparation/proposalDisposition'
import type { RuleEditorDraft } from './materialRulesDraft'

const props = defineProps<{
  rows: readonly DispositionRow[]
  settingsOnly?: boolean
  isZh: boolean
  scopeKey: string
  configuration?: Configuration
  loadHistory?: () => Promise<MaterialRulesHistoryEntry[]>
  levelFilter?: 'all' | DispositionLevel
  manualFields?: readonly DispositionChangeType[]
  blocked?: boolean
  saving?: boolean
  canSave?: boolean
  paused?: boolean
  latest?: MaterialRulesState
  recoveredDraft?: RuleEditorDraft
}>()
const emit = defineEmits<{
  save: [configuration: Configuration]
  /** What was entered is given up: nothing is waiting to be saved again. */
  cancel: []
  preview: [plan: DispositionPlan]
  edited: []
  reloadOrder: []
  'update:levelFilter': [level: 'all' | DispositionLevel]
}>()

const presets = presetIds.map(defaultPlan)
const bi = (zh: string, en: string) => props.isZh ? zh : en
const levelLabel = (level: DispositionLevel) => bi(...dispositionLevelLabels[level])
const changeLabel = (type: DispositionChangeType) => bi(...materialChangeLabels[type])
const visibleFields = dispositionChangeTypes

function displayName(plan: DispositionPlan) {
  const builtin = presets.find(p => p.preset === plan.preset)!
  return plan.name === builtin.name ? bi(builtin.name, englishNames[plan.preset]) : plan.name
}
function builtinName(id: PresetId) {
  return bi(defaultPlan(id).name, englishNames[id])
}
function planLabel(plan: DispositionPlan) {
  const name = displayName(plan) || bi('未命名方案', 'Unnamed plan')
  const builtin = presets.find(p => p.preset === plan.preset)!
  const alias = presets.find(p => p.name === name.trim() || englishNames[p.preset].toLowerCase() === name.trim().toLowerCase())
  if (alias && alias.preset !== plan.preset) {
    return name + bi('（基于' + builtin.name + '）', ' (based on ' + englishNames[plan.preset] + ')')
  }
  const adjusted = alias && !samePlan(plan, { ...builtin, name: plan.name })
  return adjusted ? `${name}${bi('（已调整）', ' (adjusted)')}` : name
}
function samePlan(a: DispositionPlan, b: DispositionPlan) {
  return a.preset === b.preset && a.name === b.name
    && !preferenceDifferences(a, b).length
    && dispositionChangeTypes.every(type => configuredLevel(a, type) === configuredLevel(b, type))
}
function copy(plan: DispositionPlan): DispositionPlan {
  return { ...plan, overrides: { ...plan.overrides },
    ...(plan.actions && { actions: { ...plan.actions } }), ...(plan.manual && { manual: { ...plan.manual } }) }
}

const naming = ref(false)
const copyName = ref('')
const current = ref(defaultPlan('std'))
const candidate = ref(defaultPlan('std'))
const selected = ref(defaultPlan('std'))
const historyVersion = ref<number | null>(null)
const saved = ref<DispositionPlan[]>([])
const trialCopies = ref<DispositionPlan[]>([])
const copyCount = computed(() => saved.value.length + trialCopies.value.length)
const trialCopySummary = computed(() => bi('本次试算暂存的副本', 'Temporary copies in this trial')
  + ' · ' + trialCopies.value.map(planLabel).join(bi('、', ', ')))
const maxSaved = 20
const baseline = shallowRef<Configuration>()
const writable = computed(() => !props.paused && props.canSave === true && Boolean(baseline.value))
const localCopies = computed(() => saved.value.slice(baseline.value?.saved.length ?? 0).map(planLabel))
const copyDifference = computed(() => {
  const remote = props.latest?.rules.saved
  if (!remote || (remote.length === saved.value.length && saved.value.every((plan, index) => samePlan(plan, remote[index])))) return ''
  const names = (plans: readonly DispositionPlan[]) => plans.map(planLabel).join(bi('、', ', ')) || bi('（没有）', '(none)')
  const mine = names(saved.value), theirs = names(remote)
  const what = mine === theirs
    ? bi('两边的副本名称相同，但内容有变化。', 'The copies have the same names on both sides, but their settings differ. ')
    : bi(`两边的副本列表也不一样：您这边是${mine}；最新保存的是${theirs}。`, `The lists of copies differ as well: yours has ${mine}; the latest saved one has ${theirs}. `)
  return what + bi('重读后只保留最新保存的副本。', 'Reloading keeps only the latest saved copies.')
})
/** The name typed for “save as”. It is an edit of its own, also when the plan itself is unchanged. */
const newCopyName = computed(() => props.settingsOnly && naming.value ? copyName.value.trim() : '')
// `current` is already applied. An edit that is not saved yet stays on `candidate`
// (`selected` is only which slot a save would replace; `trialCopies` are extra plans).
// Reading `current` here would hide that edit after someone else saves.
const hasUnsavedRuleEdit = computed(() => newCopyName.value !== '' || !samePlan(candidate.value, current.value))
const planForComparison = computed(() => hasUnsavedRuleEdit.value ? candidate.value : current.value)
const nameDifference = computed(() => {
  const mine = planForComparison.value, latest = props.latest?.rules.active
  if (!latest || (mine.preset === latest.preset && (newCopyName.value || displayName(mine)) === displayName(latest))) return null
  return { local: newCopyName.value || planLabel(mine), remote: planLabel(latest) }
})
const optionDifferences = computed(() => props.latest ? preferenceDifferences(planForComparison.value, props.latest.rules.active) : [])
const fieldDifferences = computed(() => {
  const latest = props.latest?.rules.active
  if (!latest) return []
  return dispositionChangeTypes.flatMap(type => {
    if (props.manualFields?.includes(type)) return []
    const local = configuredLevel(planForComparison.value, type)
    const remote = configuredLevel(latest, type)
    return local === remote ? [] : [{ type, local, remote }]
  })
})
const dirty = computed(() => {
  const loaded = baseline.value
  return Boolean(loaded && (!samePlan(current.value, loaded.active) || saved.value.length !== loaded.saved.length
    || saved.value.some((plan, index) => !samePlan(plan, loaded.saved[index]))))
})
const hasUnappliedTrial = computed(() => trialCopies.value.length > 0 || historyVersion.value !== null || !samePlan(current.value, candidate.value))
const hasDraft = computed(() => dirty.value || hasUnappliedTrial.value)
// Browsing a template or history is not itself an edit. Keep unapplied custom
// fields separate so restoring a draft never applies it to the freshly read rows.
const hasEdits = computed(() => dirty.value || trialCopies.value.length > 0
  || newCopyName.value !== ''
  || (!samePlan(candidate.value, selected.value) && !samePlan(candidate.value, current.value)))
// Snapshot previews have no order editor to protect their custom plans. A preset alone is recoverable.
useWorkbenchDraft(() => !props.configuration && (hasEdits.value || localCopies.value.length > 0
  || !presets.some(plan => samePlan(plan, current.value))))
function captureDraft(): RuleEditorDraft | null {
  if (!hasEdits.value) return null
  const keepTrial = props.settingsOnly || historyVersion.value === null
  return {
    active: copy(current.value), saved: saved.value.map(copy), trialCopies: trialCopies.value.map(copy),
    candidate: copy(keepTrial ? candidate.value : current.value),
    selected: copy(keepTrial ? selected.value : current.value),
    open: open.value && (keepTrial || trialCopies.value.length > 0), editing: editing.value && keepTrial,
    ...(props.settingsOnly && naming.value ? { copyName: copyName.value } : {}),
    ...(props.settingsOnly && historyVersion.value !== null ? { historyVersion: historyVersion.value } : {}),
  }
}
defineExpose({ hasDraft, hasEdits, hasUnsavedRuleEdit, captureDraft })
const canSubmit = computed(() => writable.value && dirty.value && !props.saving && !props.blocked && !hasUnappliedTrial.value)
// Older orders stored a renamed template only in active. A named saved copy
// has its own slot and must never replace its source preset.
const effectiveOverrides = computed(() => {
  const overrides = { ...baseline.value?.builtinOverrides }
  const active = baseline.value?.active
  if (active && !overrides[active.preset] && !samePlan(active, defaultPlan(active.preset))
    && !baseline.value?.saved.some(plan => equalName(plan.name, active.name))
    && !reservedForOther(active.name, active.preset)) overrides[active.preset] = active
  return overrides
})
const options = computed(() => [
  ...presets.map(plan => effectiveOverrides.value[plan.preset] ?? plan), ...saved.value, ...trialCopies.value,
])
// An earlier plan applied from the preview can be active alongside a different copy of the same name.
const selectedIndex = computed(() => options.value.findIndex((plan, index) =>
  plan.preset === selected.value.preset && equalName(plan.name, selected.value.name)
  && (index < presets.length || samePlan(plan, { ...selected.value, name: plan.name }))))
// The name is how a built-in plan is found again. Renaming one in place made the original leave the list.
const builtinSelected = computed(() => selectedIndex.value >= 0 && selectedIndex.value < presets.length)
const builtinChanged = computed(() => builtinSelected.value && !samePlan(candidate.value, defaultPlan(candidate.value.preset)))
const builtinRestored = computed(() => builtinSelected.value && !builtinChanged.value && !samePlan(selected.value, candidate.value))
const renamedBuiltins = computed(() => options.value.slice(0, presets.length)
  .filter(plan => !equalName(plan.name, defaultPlan(plan.preset).name) && !equalName(plan.name, englishNames[plan.preset])))
const copyInput = ref<HTMLInputElement>()
const copyButton = ref<HTMLButtonElement>()
const open = ref(false)
const editing = ref(false)
const moreButton = ref<HTMLButtonElement>()
const pageSize = 8
const visibleCount = ref(pageSize)
const feedback = ref<'' | 'name' | 'duplicate' | 'limit'>('')
const feedbackText = computed(() => {
  if (feedback.value === 'limit') return bi('本订单已有 20 个副本。', 'This order has 20 saved copies.')
  if (feedback.value === 'duplicate' && props.settingsOnly) return bi('方案名称已使用，请换一个名称。', 'That plan name is in use. Choose another name.')
  if (feedback.value === 'duplicate') return bi('请为另存的方案取一个不同的名称。', 'Choose a different name for the new plan.')
  return bi('请输入有效的方案名称（1–32 个字符）。', 'Enter a valid plan name (1–32 characters).')
})

const changedRows = computed(() => props.rows.flatMap((row, index) => {
  const level = previewDispositionLevel(row, current.value)
  return level ? [{ row, number: index + 1, level }] : []
}))
const counts = computed(() => {
  const result: Record<DispositionLevel, number> = { must: 0, warn: 0, auto: 0, log: 0 }
  for (const item of changedRows.value) result[item.level]++
  return result
})
const filterOptions = computed(() => {
  if (props.levelFilter === undefined || props.paused) return []
  const available = levels.filter(level => counts.value[level] > 0)
  if (available.length < 2) return []
  return [
    { level: 'all' as const, label: bi('本页全部', 'All on this page'), count: props.rows.length },
    ...available.map(level => ({ level, label: levelLabel(level), count: counts.value[level] })),
  ]
})
const heldCount = computed(() => changedRows.value.filter(({ row }) => row.reviewStatus === 'held').length)

// A change to the strictest level need not affect every field in the row.
// Only an order's classified proposal can support this detail, never a snapshot.
function changedFieldLevels(row: DispositionRow) {
  if (!baseline.value || props.paused || row.diffType !== 'changed' || row.reviewStatus !== 'held' || row.rowCount !== 1
    || !Array.isArray(row.changeTypes) || row.changeTypes.length < 2
    || row.changeTypes.some(type => !proposalChangeTypes.includes(type) || props.manualFields?.includes(type))) return []
  const types = [...new Set(row.changeTypes)]
  if (types.length < 2) return []
  return types.flatMap(type => {
    const before = configuredLevel(current.value, type)
    const after = configuredLevel(candidate.value, type)
    return before === after ? [] : [{ type, before, after }]
  })
}

const differences = computed(() => changedRows.value.flatMap(({ row, number, level }) => {
  const after = evaluateDisposition(row, candidate.value).level
  if (after === level) return []
  const description = row.changeTypes.map(changeLabel).join(bi('、', ', '))
  return [{
    number, before: level, after, held: row.reviewStatus === 'held', fields: changedFieldLevels(row),
    description: description || bi('变更类型未提供', 'Change type unavailable'),
  }]
}))

// Quantity can keep the whole row at "must" even when a rule for its name,
// material or model changed. Only use classified private proposal rows here.
// A historical snapshot has no such evidence and no order configuration.
const fieldOnlyChanges = computed(() => {
  if (!baseline.value || props.paused) return []
  const grouped = new Map<DispositionChangeType, {
    type: DispositionChangeType; before: DispositionLevel; after: DispositionLevel; numbers: number[]
  }>()
  for (const { row, number, level } of changedRows.value) {
    if (evaluateDisposition(row, candidate.value).level !== level) continue
    for (const { type, before, after } of changedFieldLevels(row)) {
      const existing = grouped.get(type)
      if (existing) existing.numbers.push(number)
      else grouped.set(type, { type, before, after, numbers: [number] })
    }
  }
  return [...grouped.values()]
})
function rowNumbers(numbers: number[]) {
  return bi(`第 ${numbers.join('、')} 行`, (numbers.length === 1 ? 'Row ' : 'Rows ') + numbers.join(', '))
}

function select(plan: DispositionPlan) {
  naming.value = false
  copyName.value = ''
  historyVersion.value = null
  selected.value = copy(plan)
  candidate.value = copy(plan)
  editing.value = false
  feedback.value = ''
  visibleCount.value = pageSize
}
function chooseHistory(entry: MaterialRulesHistoryEntry) {
  select(entry.active)
  historyVersion.value = entry.version
}
function close() {
  open.value = false
  trialCopies.value = []
  select(current.value)
}
function toggleOpen() {
  if (open.value) close()
  else {
    select(current.value)
    open.value = true
  }
}
function closeAndFocus() {
  close()
  void nextTick(() => moreButton.value?.focus())
}
function rename(event: Event) {
  if (!props.settingsOnly) historyVersion.value = null
  candidate.value.name = (event.target as HTMLInputElement).value
  feedback.value = ''
}
function restoreBuiltin() {
  if (!writable.value || props.saving || props.blocked || !builtinSelected.value) return
  historyVersion.value = null
  candidate.value = defaultPlan(candidate.value.preset)
  feedback.value = ''
}
function editPreferences(plan: DispositionPlan) {
  if (!props.settingsOnly) historyVersion.value = null
  candidate.value = plan
  feedback.value = ''
}
function editLevel(type: DispositionChangeType, event: Event) {
  const value = (event.target as HTMLSelectElement).value as DispositionLevel
  if (!allowedLevels(type).includes(value)) return
  historyVersion.value = null
  candidate.value.overrides[type] = value
  feedback.value = ''
  visibleCount.value = pageSize
}
function validatedCandidate() {
  const plan = parsePlan(candidate.value)
  if (!plan) {
    editing.value = true
    feedback.value = 'name'
  }
  return plan
}
function equalName(left: string, right: string) {
  return left.trim().toLowerCase() === right.trim().toLowerCase()
}
function reservedForOther(name: string, owner?: PresetId) {
  return presets.some(plan => plan.preset !== owner
    && (equalName(plan.name, name) || equalName(englishNames[plan.preset], name)))
}
function nameInUse(name: string, except = -1, owner?: PresetId) {
  return reservedForOther(name, owner) || options.value.some((other, i) => i !== except && equalName(other.name, name))
}
// History records the active plan, not the identity of a saved copy. Even after
// editing that plan, a matching name alone never authorizes replacing a copy.
const historyCopy = computed(() => {
  if (!props.settingsOnly || builtinSelected.value || naming.value) return null
  if (historyVersion.value === null && (selectedIndex.value >= 0
    || !saved.value.some(other => equalName(other.name, selected.value.name)))) return null
  const plan = parsePlan(candidate.value)
  if (!plan) return null
  const existing = saved.value.find(other => equalName(other.name, plan.name))
  if (existing && samePlan(existing, { ...plan, name: existing.name })) return { plan: copy(existing), append: false }
  if (copyCount.value >= maxSaved) return { error: bi(
    '本订单已有 20 个副本，无法新增副本。已有副本不变。',
    'This order already has 20 copies. No more can be added. Existing copies are unchanged.',
  ) }
  const base = plan.name
  let suffix = 2
  while (nameInUse(plan.name)) plan.name = `${base} (${suffix++})`
  if (plan.name.length > 32) return { error: bi(
    '新副本的名称会超过 32 个字符。请用「另存为」取一个较短的名称。',
    'The new copy name would exceed 32 characters. Use “Save as” to choose a shorter name.',
  ) }
  return { plan, append: true }
})
function beginCopy() {
  if (!writable.value || props.saving || props.blocked || copyCount.value >= maxSaved) return
  feedback.value = ''
  copyName.value = ''
  naming.value = true
  void nextTick(() => copyInput.value?.focus())
}
function cancelCopy() {
  emit('cancel')
  feedback.value = ''
  copyName.value = ''
  naming.value = false
  void nextTick(() => copyButton.value?.focus())
}
function cancelEditing() {
  emit('cancel')
  if (!props.settingsOnly) return closeAndFocus()
  if (naming.value) return cancelCopy()
  select(current.value)
}
function saveSettings(asCopy: boolean) {
  if (!writable.value || props.saving || props.blocked || asCopy !== naming.value) return
  if (asCopy && copyCount.value >= maxSaved) return
  const restore = historyCopy.value
  if (restore?.error) return
  const plan = restore?.plan ?? parsePlan({ ...candidate.value, name: asCopy ? copyName.value : candidate.value.name })
  if (!plan) { feedback.value = 'name'; return }
  const copies = saved.value.map(copy)
  const overrides = { ...effectiveOverrides.value }
  if (restore) {
    if (restore.append) copies.push(copy(plan))
  } else {
    const index = asCopy ? -1 : selectedIndex.value
    const owner = index >= 0 && index < presets.length ? plan.preset : undefined
    if (nameInUse(plan.name, index, owner)) { feedback.value = 'duplicate'; return }
    if (index < 0) {
      if (copies.length >= maxSaved) { feedback.value = 'limit'; return }
      copies.push(copy(plan))
    } else if (index >= presets.length) copies[index - presets.length] = copy(plan)
    else if (samePlan(plan, defaultPlan(plan.preset))) delete overrides[plan.preset]
    else overrides[plan.preset] = copy(plan)
  }
  feedback.value = ''
  emit('save', { active: plan, saved: copies, ...(Object.keys(overrides).length ? { builtinOverrides: overrides } : {}) })
}
function stageCopy() {
  if (copyCount.value >= maxSaved) return
  const plan = validatedCandidate()
  if (!plan) return
  const name = plan.name.toLowerCase()
  if (options.value.some(p => p.name.toLowerCase() === name)
    || Object.values(englishNames).some(n => n.toLowerCase() === name)) {
    feedback.value = 'duplicate'
    return
  }
  trialCopies.value.push(plan)
  select(plan)
}
function apply() {
  const plan = validatedCandidate()
  if (!plan) return
  current.value = plan
  saved.value.push(...trialCopies.value)
  closeAndFocus()
}
function discardDraft() {
  if (!baseline.value || !writable.value || props.saving || props.blocked) return
  emit('cancel')
  current.value = copy(baseline.value.active)
  saved.value = baseline.value.saved.map(copy)
  closeAndFocus()
}
function saveOrder() {
  if (canSubmit.value) emit('save', { active: copy(current.value), saved: saved.value.map(copy),
    ...(baseline.value?.builtinOverrides ? { builtinOverrides: baseline.value.builtinOverrides } : {}) })
}
watch(current, plan => emit('preview', copy(plan)))
watch(hasDraft, pending => { if (pending) emit('edited') })
watch(() => props.loadHistory, () => {
  // On a settings page an earlier plan stays chosen after a refused save: it is what the person wanted to save.
  if (historyVersion.value !== null && !(props.settingsOnly && props.paused)) select(current.value)
})
watch(
  [() => props.scopeKey, () => props.configuration],
  ([scope, configuration], [previousScope, previousConfig]) => {
    // A reused instance can receive the new scope before its configuration finishes loading.
    const stale = previousScope !== undefined && scope !== previousScope && configuration === previousConfig
    baseline.value = stale ? undefined : configuration
    current.value = baseline.value ? copy(baseline.value.active) : defaultPlan('std')
    saved.value = baseline.value?.saved.map(copy) ?? []
    close()
    // Only the first, freshly authorized mount may consume the recovery snapshot.
    const restored = previousScope === undefined && baseline.value ? props.recoveredDraft : undefined
    if (restored) {
      current.value = copy(restored.active)
      saved.value = restored.saved.map(copy)
      trialCopies.value = restored.trialCopies?.map(copy) ?? []
      selected.value = copy(restored.selected)
      candidate.value = copy(restored.candidate)
      historyVersion.value = restored.historyVersion ?? null
      editing.value = restored.editing
      open.value = restored.open
      if (props.settingsOnly && restored.copyName !== undefined) {
        naming.value = true
        copyName.value = restored.copyName
      }
    }
  },
  { immediate: true },
)
watch(() => changedRows.value.length, length => {
  if (!length) close()
})
</script>

<style scoped>
.disposition { display: grid; gap: 12px; min-width: 0; padding: 16px; color: var(--ms-text-1); border: 1px solid var(--ms-border-light); border-radius: 8px; }
.heading, .choices, .totals, .actions, .save-order { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.heading { justify-content: space-between; }
.heading > div { min-width: 0; }
.current-name { display: block; overflow-wrap: anywhere; }
.muted { color: var(--ms-text-2); font-size: 0.875rem; }
ul { list-style: none; margin: 0; padding: 0; }
.totals li { padding: 3px 8px; background: var(--ms-bg-page); border-radius: 4px; font-size: 0.875rem; }
.totals.filters li { padding: 0; }
.totals b { margin-inline-start: 4px; }
.picker, .comparison, .editor { display: grid; gap: 10px; min-width: 0; }
.picker { padding-top: 12px; border-top: 1px solid var(--ms-border-light); }
.picker > button, .editor > button, .comparison > button { justify-self: start; }
.disposition :is(h4, p) { margin: 0; }
fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
legend { margin-bottom: 8px; padding: 0; font-weight: 600; }
button, input, select { font: inherit; color: inherit; background: var(--ms-bg-page); border: 1px solid var(--ms-border-light); border-radius: 5px; padding: 5px 10px; }
button { cursor: pointer; overflow-wrap: anywhere; }
button[aria-pressed="true"], .apply { border-color: var(--ms-color-primary); color: var(--ms-color-primary); }
button[aria-pressed="true"] { box-shadow: inset 0 0 0 1px currentColor; }
button:disabled { opacity: .55; cursor: default; }
.disposition :is(button, input, select):focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: 2px; }
.comparison { padding: 10px 0; }
.paused { min-width: 0; overflow-wrap: anywhere; }
.paused table { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: .875rem; }
.paused th, .paused td { padding: 6px 4px; border-bottom: 1px solid var(--ms-border-light); text-align: start; }
.differences li, .field-changes li { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; padding: 7px 0; border-bottom: 1px solid var(--ms-border-light); }
.row-field-change { flex-basis: 100%; overflow-wrap: anywhere; }
.field-changes { padding: 10px 12px; background: var(--ms-bg-page); border-radius: 6px; overflow-wrap: anywhere; }
.field-changes li:last-child { padding-bottom: 0; border: 0; }
.field-changes summary { cursor: pointer; color: var(--ms-color-primary); }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); gap: 8px 16px; }
.editor label { display: grid; gap: 4px; }
.editor .name { max-width: 24rem; }
.picker--settings { grid-template-columns: minmax(0, 1fr); gap: 16px; }
.rule-editor { display: grid; gap: 14px; }
.rule-name { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; font-size: .9rem; }
.rule-name input { width: min(22rem, 100%); box-sizing: border-box; min-width: 0; }
.settings-actions { position: sticky; bottom: 0; z-index: 1; background: var(--ms-bg-surface, white); padding: 12px 0 2px; border-top: 1px solid var(--ms-border-light); }
.settings-actions .muted { margin-inline-end: auto; }
.settings-actions .rule-name { flex: 1 1 16rem; flex-wrap: nowrap; white-space: nowrap; }
.settings-actions .rule-name input { flex: 1 1 0; width: auto; max-width: 28rem; }
.settings-actions .apply { background: var(--ms-color-primary, #245bdc); color: #fff; }
.settings-actions [role="alert"] { color: var(--ms-color-danger, #b42318); margin-bottom: 8px; }
@media (max-width: 760px) {
  .picker--settings { gap: 12px; }
  .settings-actions .muted { flex-basis: 100%; }
}
.editor :is(select, input) { min-width: 0; max-width: 100%; }
.actions { justify-content: flex-end; }
.save-order { border-top: 1px solid var(--ms-border-light); padding-top: 10px; }
.order-summary { flex: 1 1 16rem; min-width: 0; overflow-wrap: anywhere; }
.picker [role="status"] { overflow-wrap: anywhere; }
.builtin { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.choices + .muted { margin-top: 8px; }
</style>
