<template>
  <section class="rule-plans" data-testid="stock-prep-material-rule-plans" :aria-busy="Boolean(busy)">
    <h3 ref="heading" tabindex="-1">{{ bi('公共方案库', 'Shared plans') }}</h3>
    <p class="muted">{{ canEdit
      ? bi('内置方案只读，可复制为公共方案后调整。', 'Built-in plans are read only. Copy one to a shared plan to adjust it.')
      : bi('只读 · 公共方案由备料管理员维护。', 'Read only. Preparation administrators maintain the shared plans.') }}</p>
    <div v-if="canEdit && sources.length" class="from-sheet">
      <label>
        {{ bi('从备料表新建', 'New from a sheet') }}
        <select v-model="source" :disabled="locked" data-testid="stock-prep-rule-plan-source">
          <option value="">{{ bi('选择项目', 'Choose a project') }}</option>
          <option v-for="row in sources" :key="row.projectNo" :value="row.projectNo">{{ row.projectNo }} · {{ tr(planDisplayName(row.plan!)) }}</option>
        </select>
      </label>
      <button type="button" data-testid="stock-prep-rule-plan-from-sheet" :disabled="locked || !source" @click="copyFromSheet">
        {{ busy === 'read' ? bi('正在读取…', 'Reading…') : bi('读取并新建', 'Read and create') }}
      </button>
    </div>
    <p v-if="notice && !notice.editor" ref="noticeLine" tabindex="-1" :role="notice.alert ? 'alert' : 'status'" data-testid="stock-prep-rule-plan-notice">
      {{ tr(notice.text) }}
      <button v-if="unsettled" type="button" :disabled="Boolean(busy)" @click="check">{{ checkLabel }}</button>
    </p>
    <div class="scroll">
      <table :aria-label="bi('规则方案', 'Rule plans')">
        <thead><tr>
          <th scope="col">{{ bi('方案', 'Plan') }}</th>
          <th scope="col">{{ bi('状态', 'Status') }}</th>
          <th scope="col">{{ bi('操作', 'Action') }}</th>
        </tr></thead>
        <tbody>
          <tr v-for="plan in builtins" :key="plan.preset" data-testid="stock-prep-rule-plan-builtin">
            <th scope="row">{{ tr(planDisplayName(plan)) }}</th>
            <td>{{ bi('内置，只读', 'Built-in, read only') }}</td>
            <td><div class="actions">
              <button type="button" :aria-expanded="viewing === plan.preset" @click="toggleView(plan.preset)">{{ viewLabel(plan.preset) }}</button>
              <button v-if="canEdit" type="button" data-testid="stock-prep-rule-plan-copy" :disabled="locked" @click="copyBuiltin(plan)">
                {{ bi('复制为公共方案', 'Copy to a shared plan') }}
              </button>
            </div></td>
          </tr>
          <tr v-for="item in plans" :key="item.id" data-testid="stock-prep-rule-plan-row">
            <th scope="row">
              {{ item.plan ? item.plan.name : bi('无法读取', 'Unreadable') }}
              <small v-if="item.plan">{{ tr(planBasis(item.plan)) }}</small>
              <small v-else>{{ item.status === 'active' && canEdit
                ? bi('此方案内容无法读取，请编辑后保存或停用。', 'This plan cannot be read. Edit and save it, or retire it.')
                : bi('此方案内容无法读取。', 'This plan cannot be read.') }}</small>
            </th>
            <td>{{ item.status === 'active' ? bi('使用中', 'Active') : bi('已停用', 'Retired') }}</td>
            <td><div class="actions">
              <button v-if="item.plan" type="button" :aria-expanded="viewing === item.id" @click="toggleView(item.id)">{{ viewLabel(item.id) }}</button>
              <template v-if="canEdit && item.status === 'active'">
                <button type="button" data-testid="stock-prep-rule-plan-edit" :disabled="locked || draft?.id === item.id" @click="edit(item)">{{ bi('编辑', 'Edit') }}</button>
                <button type="button" data-testid="stock-prep-rule-plan-retire" :disabled="locked || draft?.id === item.id" @click="setStatus(item, 'retired')">{{ bi('停用', 'Retire') }}</button>
                <button
                  v-if="item.plan" type="button" data-testid="stock-prep-rule-plan-apply-open"
                  :disabled="locked || draft?.id === item.id" @click="emit('apply', item.id)"
                >{{ bi('应用到备料表', 'Apply to sheets') }}</button>
              </template>
              <button v-else-if="canEdit" type="button" data-testid="stock-prep-rule-plan-restore" :disabled="locked" @click="setStatus(item, 'active')">{{ bi('恢复', 'Restore') }}</button>
            </div></td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-if="!plans.length" class="muted">{{ bi('还没有公共方案。', 'There are no shared plans yet.') }}</p>

    <fieldset v-if="viewed" ref="viewPanel" class="panel" disabled data-testid="stock-prep-rule-plan-view">
      <legend>{{ bi('查看', 'View') }} · {{ tr(planDisplayName(viewed)) }}</legend>
      <StockPreparationRuleMatrix :plan="viewed" :is-zh="isZh" :manual-fields="operatorChangeTypes" />
    </fieldset>

    <div v-if="draft" class="panel" data-testid="stock-prep-rule-plan-editor">
      <h4>{{ draft.id ? bi('编辑公共方案', 'Edit a shared plan') : bi('新建公共方案', 'New shared plan') }} · {{ tr(planBasis(draft.plan)) }}</h4>
      <p v-if="draft.note" class="muted">{{ tr(draft.note) }}</p>
      <fieldset :disabled="locked || !canEdit">
        <label class="name">
          {{ bi('方案名称', 'Plan name') }}
          <input
            ref="nameInput" type="text" maxlength="32" autocomplete="off" data-testid="stock-prep-rule-plan-name"
            :value="draft.plan.name" @input="rename">
        </label>
        <StockPreparationRuleMatrix :plan="draft.plan" :is-zh="isZh" :manual-fields="operatorChangeTypes" @change="change" />
      </fieldset>
      <details v-if="draft.latest?.plan">
        <summary>{{ bi('最新内容', 'Latest version') }} · {{ draft.latest.plan.name }}</summary>
        <fieldset disabled>
          <StockPreparationRuleMatrix :plan="draft.latest.plan" :is-zh="isZh" :manual-fields="operatorChangeTypes" />
        </fieldset>
      </details>
      <p v-if="notice?.editor" ref="noticeLine" tabindex="-1" :role="notice.alert ? 'alert' : 'status'" data-testid="stock-prep-rule-plan-notice">
        {{ tr(notice.text) }}
        <button v-if="unsettled" type="button" :disabled="Boolean(busy)" @click="check">{{ checkLabel }}</button>
        <button v-else-if="notice.reload" type="button" data-testid="stock-prep-rule-plan-reload" :disabled="locked" @click="reloadDraft">
          {{ bi('重新载入', 'Reload') }}
        </button>
      </p>
      <p v-else-if="draft.retired" role="alert">
        {{ tr(planRetired) }}
        <button type="button" :disabled="locked" @click="reloadDraft">{{ bi('重新载入', 'Reload') }}</button>
      </p>
      <p v-if="!canEdit" role="status">{{ bi('你现在不能保存公共方案。修改还在。', 'You cannot save shared plans right now. Your edits are still here.') }}</p>
      <div class="actions end">
        <span class="muted">{{ bi('保存不会改动任何备料表。', 'Saving changes no sheet.') }}</span>
        <button type="button" data-testid="stock-prep-rule-plan-cancel" :disabled="Boolean(busy)" @click="cancel">{{ bi('取消', 'Cancel') }}</button>
        <button
          type="button" class="primary" data-testid="stock-prep-material-rule-plan-save"
          :disabled="locked || !canEdit || draft.retired" @click="save"
        >{{ busy === 'save' ? bi('正在保存…', 'Saving…') : bi('保存公共方案', 'Save shared plan') }}</button>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, shallowRef } from 'vue'
import { useStockPrepSessionGuard } from '../../../composables/useStockPrepSessionGuard'
import type { IntegrationScope } from '../../../services/integration/workbench'
import { createMaterialRulesApi, isReservedPlanName, samePlan, type MaterialRulesUsageRow } from '../../../services/integration/stockPreparation/materialChangeRules'
import { defaultPlan, parsePlan, presetIds, type DispositionPlan } from '../../../services/integration/stockPreparation/materialDisposition'
import { listRulePlans, saveRulePlan, type RulePlanItem, type RulePlanSave, type RulePlanStatus } from '../../../services/integration/stockPreparation/materialRulePlans'
import { operatorChangeTypes } from '../../../services/integration/stockPreparation/proposalDisposition'
import StockPreparationRuleMatrix from './StockPreparationRuleMatrix.vue'
import {
  failureOf, libraryRefusalText, planBasis, planDisplayName, planNameTaken, planRetired, planWriteRefused, type RulePlanText,
} from './rulePlanText'

const props = defineProps<{
  scope: IntegrationScope
  isZh: boolean
  canEdit: boolean
  plans: readonly RulePlanItem[]
  rows: readonly MaterialRulesUsageRow[]
}>()
const emit = defineEmits<{
  /** The library changed or was read again. `items` is what is already known; the owner re-reads the rest. */
  changed: [items: RulePlanItem[]]
  /** Only a read of the shared list can invalidate the page's permission to keep it on screen. */
  readError: [error: unknown]
  apply: [planId: string]
}>()

interface Draft {
  id: string | null
  version: number
  initial: DispositionPlan
  plan: DispositionPlan
  retired: boolean
  note?: RulePlanText
  /** What the server had when the user reloaded after a conflict. */
  latest?: RulePlanItem
}
interface Notice { text: RulePlanText; editor: boolean; alert?: boolean; reload?: boolean }

const bi = (zh: string, en: string) => props.isZh ? zh : en
const tr = (text: RulePlanText) => bi(...text)
const { current } = useStockPrepSessionGuard()
const builtins = presetIds.map(defaultPlan)
const heading = ref<HTMLElement>()
const nameInput = ref<HTMLInputElement>()
const noticeLine = ref<HTMLElement>()
const viewPanel = ref<HTMLElement>()
const source = ref('')
const viewing = ref('')
const draft = shallowRef<Draft>()
const notice = shallowRef<Notice>()
const busy = ref<'' | 'save' | 'read'>('')
/** A save whose reply was lost. Nothing else may be sent until a read has shown what became of it. */
const unsettled = shallowRef<{ request: RulePlanSave; known: ReadonlySet<string> }>()
const locked = computed(() => Boolean(busy.value || unsettled.value))
/** The open draft was sent, and it is not known whether it was saved. */
const undecided = computed(() => Boolean(draft.value && unsettled.value?.request.plan))
const dirty = computed(() => undecided.value || Boolean(draft.value && !samePlan(draft.value.plan, draft.value.initial)))
const unsaved = computed(() => dirty.value || busy.value === 'save')
const checkLabel = computed(() => bi('重新核对', 'Check again'))
const sources = computed(() => props.rows.filter(row => row.plan))
const viewed = computed(() => builtins.find(plan => plan.preset === viewing.value)
  ?? props.plans.find(item => item.id === viewing.value)?.plan)

function mayDiscard(): boolean {
  return !dirty.value || window.confirm(undecided.value
    ? bi('保存结果未知，这次修改可能已经保存。仍要关闭编辑吗？', 'It is unknown whether this edit was saved. It may be. Close the editor anyway?')
    : bi('放弃未保存的公共方案修改？', 'Discard unsaved changes to the shared plan?'))
}
/** An agreed leave also closes the editor, so a later check on the same way out does not ask again. */
function confirmRuleLeave(): boolean {
  if (!current()) return true
  if (busy.value === 'save' || !mayDiscard()) return false
  drop()
  return true
}
/** Close the editor. A save whose outcome is unknown stays open: its message moves above the list. */
function drop() {
  draft.value = undefined
  if (notice.value?.editor) notice.value = unsettled.value ? { ...notice.value, editor: false } : undefined
}
defineExpose({ confirmRuleLeave, unsaved, focusHeading })

function toggleView(key: string) {
  viewing.value = viewing.value === key ? '' : key
  // The content opens below the table, which may be longer than the screen.
  void nextTick(() => viewPanel.value?.scrollIntoView?.({ block: 'nearest' }))
}
function viewLabel(key: string) {
  return viewing.value === key ? bi('收起', 'Close') : bi('查看', 'View')
}
function open(id: string | null, version: number, plan: DispositionPlan, note?: RulePlanText) {
  draft.value = { id, version, initial: plan, plan, retired: false, note }
  notice.value = undefined
  void nextTick(() => nameInput.value?.focus())
}
function copyBuiltin(plan: DispositionPlan) {
  if (!locked.value && mayDiscard()) open(null, 0, { ...plan, name: '' })
}
function edit(item: RulePlanItem) {
  if (locked.value || !mayDiscard()) return
  if (item.plan) open(item.id, item.version, item.plan)
  else open(item.id, item.version, { ...defaultPlan('std'), name: '' },
    ['原内容无法读取，已从标准设备的默认内容开始。保存后替换原内容。', 'The stored plan cannot be read. This starts from the Standard equipment defaults and replaces it when saved.'])
}
async function copyFromSheet() {
  const row = sources.value.find(entry => entry.projectNo === source.value)
  // The open draft is replaced only once the sheet has been read.
  if (!row || locked.value || !mayDiscard()) return
  busy.value = 'read'
  try {
    const state = await createMaterialRulesApi({ ...props.scope }, current).read(row.projectNo)
    if (!current()) return
    if (row.targetId && state.targetId !== row.targetId) throw new Error('Sheet registration changed')
    const { active } = state.rules
    const reserved = isReservedPlanName(active.name)
    open(null, 0, reserved ? { ...active, name: '' } : active, reserved
      ? [`内容来自项目 ${row.projectNo}。内置方案的名称不能用于公共方案，请起一个新名称。`, `Copied from project ${row.projectNo}. A shared plan cannot use a built-in name. Enter a new one.`]
      : [`内容来自项目 ${row.projectNo}。`, `Copied from project ${row.projectNo}.`])
  } catch {
    if (current()) notice.value = { editor: false, alert: true, text: ['暂时无法读取这张表的规则，请重试。', 'Could not read this sheet’s rules. Try again.'] }
  } finally {
    busy.value = ''
    showOutcome()
  }
}
function change(plan: DispositionPlan) {
  if (!draft.value || locked.value) return
  draft.value = { ...draft.value, plan }
  if (!notice.value?.reload) notice.value = undefined
}
function rename(event: Event) {
  if (draft.value) change({ ...draft.value.plan, name: (event.target as HTMLInputElement).value })
}
function cancel() {
  if (busy.value || !mayDiscard()) return
  drop()
  focusHeading()
  if (unsettled.value) void check()
}
function focusHeading() {
  void nextTick(() => heading.value?.focus())
}

/** Show a failure that may be out of sight, and hold the focus if the control just used lost it. */
function showOutcome() {
  if (!notice.value?.alert && !notice.value?.editor) return
  void nextTick(() => {
    noticeLine.value?.scrollIntoView?.({ block: 'nearest' })
    if (!document.activeElement || document.activeElement === document.body) noticeLine.value?.focus({ preventScroll: true })
  })
}

function save() {
  const own = draft.value
  if (!own || locked.value || !props.canEdit || own.retired) return
  const refuse = (text: RulePlanText) => {
    notice.value = { editor: true, alert: true, text }
    nameInput.value?.focus()
  }
  const plan = parsePlan(own.plan)
  if (!plan) return refuse(['请输入有效的方案名称（1–32 个字符）。', 'Enter a valid plan name (1–32 characters).'])
  if (isReservedPlanName(plan.name)) return refuse(['不能使用内置方案的名称，请换一个名称。', 'That is a built-in plan’s name. Choose another name.'])
  const name = plan.name.toLowerCase()
  if (props.plans.some(item => item.id !== own.id && item.status === 'active' && item.plan?.name.toLowerCase() === name)) {
    refuse(planNameTaken)
    // The list may be out of date. Once it is read again, the next Save is judged against the latest names.
    emit('changed', [])
    return
  }
  void submit({ planId: own.id, expectedVersion: own.version, status: 'active', plan })
}
function setStatus(item: RulePlanItem, status: RulePlanStatus) {
  if (!locked.value && props.canEdit) void submit({ planId: item.id, expectedVersion: item.version, status, plan: null })
}

async function submit(request: RulePlanSave) {
  busy.value = 'save'
  notice.value = undefined
  const known = new Set(props.plans.map(item => item.id))
  try {
    const { item } = await saveRulePlan({ ...props.scope }, request, current)
    succeed(request, item)
    emit('changed', [item])
  } catch (error) {
    if (!current()) return
    if (planWriteRefused(error)) refused(request, error)
    else {
      unsettled.value = { request, known }
      await settle()
    }
  } finally {
    busy.value = ''
    showOutcome()
  }
}
async function check() {
  if (busy.value) return
  busy.value = 'save'
  try { await settle() } finally {
    busy.value = ''
    showOutcome()
  }
}
/** Never resend. Read the list, and say what became of the save. */
async function settle() {
  const open = unsettled.value
  if (!open) return
  const { request, known } = open
  const editor = undecided.value
  let items: RulePlanItem[]
  try {
    ({ items } = await listRulePlans({ ...props.scope }, current))
  } catch (error) {
    if (!current()) return
    emit('readError', error)
    notice.value = { editor, alert: true, text: ['保存结果未知，也没能重新读取公共方案。请先重新核对。', 'It is unknown whether this was saved, and the shared plans could not be read. Check again first.'] }
    return
  }
  if (!current()) return
  unsettled.value = undefined
  const { planId, expectedVersion, status, plan } = request
  const matches = (item: RulePlanItem) => item.status === status && (!plan || Boolean(item.plan && samePlan(item.plan, plan)))
  const stored = planId === null ? items.find(item => !known.has(item.id) && matches(item)) : items.find(item => item.id === planId)
  if (stored && matches(stored) && (planId === null || stored.version === expectedVersion + 1)) succeed(request, stored)
  else if (planId === null || stored?.version === expectedVersion) {
    notice.value = { editor, alert: true, text: request.plan && !editor
      ? ['已重新核对：刚才还没有看到关闭的那次修改，服务器也可能仍在处理。请稍后再看清单。',
        'Checked again: the edit you closed was not there yet. The server may still be working on it. Check the list again later.']
      : ['没有收到保存结果。刚才核对时还没有保存，服务器也可能仍在处理。可以稍后重试；如果提示同名或刚被改过，请先看清单，可能就是这次的修改。',
        'The reply was lost. When the list was read again, nothing was saved yet, but the server may still be working on it. Try again in a moment. If it then says the name is taken or the plan was changed, check the list first: that may be this very change.'] }
  } else if (editor) conflicted(editor)
  else notice.value = { editor, alert: true, text: ['方案后来又被改过，无法确认上次操作是否生效。请核对最新清单。', 'The plan has changed again since, so it is unknown whether the last action took effect. Check the latest list.'] }
  emit('changed', items)
}
function succeed(request: RulePlanSave, item: RulePlanItem) {
  const zhName = item.plan ? `「${item.plan.name}」` : ''
  const enName = item.plan ? ` “${item.plan.name}”` : ''
  const own = draft.value
  if (request.plan) {
    draft.value = undefined
    focusHeading()
  } else if (own?.id === item.id) {
    // Restoring the plan that is being edited lets its draft be saved again, but only over the version the
    // draft has taken into account. An older draft keeps its version, so a save still conflicts until a reload.
    if (own.version !== request.expectedVersion) {
      notice.value = { editor: true, alert: true, reload: true, text: [
        `已恢复公共方案${zhName}。它在你编辑期间有过改动，你的修改还在，请重新载入后再保存。`,
        `Shared plan${enName} restored. It changed while you were editing. Your edits are still here. Reload the plan before saving.`] }
      return
    }
    draft.value = { ...own, version: item.version, retired: item.status === 'retired' }
  }
  notice.value = { editor: false, text: request.plan
    ? [`已保存公共方案${zhName}。没有改动任何备料表。`, `Shared plan${enName} saved. No sheet was changed.`]
    : request.status === 'retired'
      ? [`已停用公共方案${zhName}。已应用的备料表不受影响。`, `Shared plan${enName} retired. Sheets that already use it keep their rules.`]
      : [`已恢复公共方案${zhName}。`, `Shared plan${enName} restored.`] }
}
function conflicted(editor: boolean) {
  notice.value = editor
    ? { editor, alert: true, reload: true, text: libraryRefusalText({ status: 409, code: 'STOCK_PREP_RULE_PLAN_CONFLICT' }) }
    : { editor, alert: true, text: ['方案刚被别人改过，这次操作没有生效。请核对最新清单后再操作。', 'Someone else just changed this plan, so nothing was done. Check the latest list first.'] }
}
function refused(request: RulePlanSave, error: unknown) {
  const { code } = failureOf(error)
  const editor = Boolean(request.plan)
  if (code === 'STOCK_PREP_RULE_PLAN_CONFLICT') conflicted(editor)
  else if (code === 'STOCK_PREP_RULE_PLAN_NAME_TAKEN' && !editor) {
    notice.value = { editor, alert: true, text: ['已有同名的公共方案，暂时不能恢复。请先给它换名或停用。', 'A shared plan with this name exists. Rename or retire that one before restoring this plan.'] }
  } else notice.value = { editor, alert: true, reload: editor && code === 'STOCK_PREP_RULE_PLAN_RETIRED', text: libraryRefusalText(error) }
  // The list on screen is out of date. The draft is not touched by reading it again.
  if (failureOf(error).status === 409) emit('changed', [])
}
/** Bring in the latest version next to the draft. Only another click on Save replaces it. */
async function reloadDraft() {
  const own = draft.value
  if (!own?.id || locked.value) return
  busy.value = 'read'
  try {
    const { items } = await listRulePlans({ ...props.scope }, current)
    if (!current()) return
    const latest = items.find(item => item.id === own.id)
    if (!latest) {
      notice.value = { editor: true, alert: true, text: libraryRefusalText({ code: 'STOCK_PREP_RULE_PLAN_ABSENT' }) }
    } else {
      const retired = latest.status === 'retired'
      draft.value = { ...own, version: latest.version, retired, latest }
      notice.value = retired ? { editor: true, alert: true, reload: true, text: planRetired }
        : { editor: true, text: ['已载入最新版本，你的修改还在。再次保存会用你的修改替换最新内容。', 'The latest version is loaded and your edits are still here. Saving again replaces the latest version with your edits.'] }
    }
    emit('changed', items)
  } catch (error) {
    if (!current()) return
    emit('readError', error)
    notice.value = { editor: true, alert: true, reload: true, text: ['暂时无法重新载入，你的修改还在。', 'Could not reload the plan. Your edits are still here.'] }
  } finally {
    busy.value = ''
    showOutcome()
  }
}
</script>

<style scoped>
.rule-plans { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; min-width: 0; }
h3, h4, p { margin: 0; }
h3 { font-size: var(--ms-font-size-section-title); }
:is(h3, p):focus { outline: none; }
.muted, small { color: var(--ms-text-2, #596b82); }
small { display: block; font-weight: 400; }
.from-sheet, .actions, label { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
label { min-width: 0; max-width: 100%; }
.scroll { min-width: 0; overflow-x: auto; }
table { width: 100%; border-collapse: collapse; }
.scroll > table > * > tr > :is(th, td) { padding: 10px 8px; border-bottom: 1px solid var(--ms-border-light, #e3e9f1); text-align: start; vertical-align: top; overflow-wrap: anywhere; }
thead th { color: var(--ms-text-2, #596b82); font-weight: 500; white-space: nowrap; }
fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
.panel { display: grid; gap: 12px; min-width: 0; padding: 12px; border: 1px solid var(--ms-border-light, #e3e9f1); border-radius: 8px; }
.panel fieldset { display: grid; gap: 12px; }
.name input { width: min(22rem, 100%); box-sizing: border-box; }
.end { justify-content: flex-end; }
.end .muted { margin-inline-end: auto; }
summary { cursor: pointer; margin-bottom: 8px; }
[role="alert"] { color: var(--ms-color-danger, #b42318); }
button, input, .from-sheet select { min-height: 36px; max-width: 100%; padding: 6px 12px; background: var(--ms-color-surface, #fff); border: 1px solid var(--ms-border-light, #e3e9f1); border-radius: 6px; color: inherit; font: inherit; }
button { color: var(--sp-accent, #245dce); cursor: pointer; }
.primary { background: var(--ms-color-primary, #245dce); color: #fff; }
button:disabled, select:disabled { opacity: .55; cursor: default; }
:is(button, input, select, summary):focus-visible { outline: 2px solid var(--sp-accent, #245dce); outline-offset: 2px; }
</style>
