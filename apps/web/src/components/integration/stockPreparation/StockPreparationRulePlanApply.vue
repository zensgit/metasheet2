<template>
  <section class="plan-apply" data-testid="stock-prep-rule-plan-apply-panel" :aria-busy="running">
    <header>
      <h3 ref="heading" tabindex="-1">{{ bi('应用到备料表', 'Apply to sheets') }} · {{ name }}</h3>
      <button type="button" data-testid="stock-prep-rule-plan-apply-close" :disabled="running" @click="emit('close')">{{ bi('关闭', 'Close') }}</button>
    </header>
    <p v-if="!canEdit" role="status">{{ bi('只读 · 你现在不能应用公共方案。', 'Read only. You cannot apply shared plans right now.') }}</p>
    <p v-else-if="!available" role="status">{{ bi('该公共方案已停用或无法读取，不能应用。', 'This shared plan is retired or cannot be read, so it cannot be applied.') }}</p>
    <fieldset :disabled="running || Boolean(confirming) || !canEdit">
      <div class="filters">
        <label>
          {{ bi('查找项目', 'Find a project') }}
          <input v-model="search" type="search" autocomplete="off" data-testid="stock-prep-rule-plan-apply-search">
        </label>
        <label>
          <input type="checkbox" data-testid="stock-prep-rule-plan-apply-all" :checked="allChosen" :disabled="!choosable.length" @change="chooseAll">
          {{ bi('选择列出的全部可用备料表', 'Select every available sheet listed') }}
        </label>
      </div>
      <div class="scroll">
        <table :aria-label="bi('选择备料表', 'Choose sheets')">
          <thead><tr>
            <th scope="col">{{ bi('项目', 'Project') }}</th>
            <th scope="col">{{ bi('使用的方案', 'Plan in use') }}</th>
            <th scope="col">{{ bi('结果', 'Result') }}</th>
          </tr></thead>
          <tbody>
            <tr v-for="row in visibleRows" :key="row.projectNo" data-testid="stock-prep-rule-plan-apply-row">
              <th scope="row">
                <label>
                  <input v-model="selected" type="checkbox" :value="row.projectNo" :disabled="!ready(row)">
                  {{ row.projectNo }}
                </label>
              </th>
              <td>
                <template v-if="row.plan">{{ tr(planDisplayName(row.plan)) }}<small>{{ tr(originText(row.origin)) }}</small></template>
                <template v-else>{{ bi('无法读取', 'Unreadable') }}</template>
              </td>
              <td>
                <span v-if="resultOf(row)" data-testid="stock-prep-rule-plan-apply-result">{{ resultText(resultOf(row)!) }}</span>
                <span v-if="blockedReason(row)" class="muted">{{ blockedReason(row) }}</span>
                <label v-else-if="resultOf(row)?.override" class="override">
                  <input
                    type="checkbox" data-testid="stock-prep-rule-plan-apply-override"
                    :checked="overwrites(row)" @change="setOverwrite(row, $event)">
                  {{ bi('覆盖本表的修改', 'Overwrite this sheet’s changes') }}
                  <small>{{ bi('同名但内容不同的副本也会被替换。', 'A different copy with the same name is replaced too.') }}</small>
                </label>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </fieldset>
    <p v-if="!visibleRows.length" role="status">{{ bi('没有符合条件的备料表。', 'No sheet matches.') }}</p>

    <p v-if="running" role="status">{{ checking ? bi('正在核对结果…', 'Checking the results…')
      : bi(`正在逐张应用（${progress}），完成前请不要离开。`, `Applying one sheet at a time (${progress}). Stay on this page until it finishes.`) }}</p>
    <template v-else>
      <p v-if="stopped" role="alert">{{ bi('已停止。', 'Stopped. ') }}{{ tr(stopped) }}</p>
      <p v-if="currentResults.length" role="status" data-testid="stock-prep-rule-plan-apply-summary">
        {{ bi(`已应用 ${counts.applied} 张，未应用 ${counts.failed} 张，未知 ${counts.unknown} 张`,
          `${counts.applied} applied, ${counts.failed} not applied, ${counts.unknown} unknown`) }}{{ counts.earlier
          ? bi(`；另有 ${counts.earlier} 张是较早版本`, `; ${counts.earlier} more have an earlier version`) : '' }}
        <button v-if="unread" type="button" data-testid="stock-prep-rule-plan-apply-check" @click="recheck">{{ bi('重新核对未知结果', 'Check unknown results again') }}</button>
      </p>
    </template>
    <div
      v-if="confirming" ref="confirmation" class="confirm" role="group" tabindex="-1" data-testid="stock-prep-rule-plan-apply-confirm"
      :aria-label="bi('确认应用', 'Confirm')" :aria-describedby="`${textId}-what ${textId}-sheets ${textId}-overwrite`"
    >
      <p :id="textId + '-what'">{{ bi(`将把「${confirming.name}」复制到 ${confirming.jobs.length} 张备料表。已接收批次不受影响；这些表上未完成的变更预览需要重新载入。`,
        `“${confirming.name}” will be copied to ${confirming.jobs.length} sheet(s). Received batches are not affected. Open change previews on these sheets must be reloaded.`) }}</p>
      <p :id="textId + '-sheets'" class="muted">{{ confirming.jobs.map(job => job.projectNo).join(bi('、', ', ')) }}</p>
      <p v-if="overwriting.length" :id="textId + '-overwrite'" role="alert">{{ bi(`会覆盖这些表自己的修改：${overwriting.join('、')}`, `These sheets’ own changes will be overwritten: ${overwriting.join(', ')}`) }}</p>
      <div class="actions">
        <button type="button" :disabled="running" data-testid="stock-prep-rule-plan-apply-back" @click="back">{{ bi('返回', 'Back') }}</button>
        <button type="button" class="primary" data-testid="stock-prep-material-rule-plan-apply" :disabled="running || !available" @click="start">{{ bi('确认应用', 'Apply now') }}</button>
      </div>
    </div>
    <div v-else-if="!running" class="actions">
      <button v-if="retryable.length" ref="retryButton" type="button" data-testid="stock-prep-rule-plan-apply-retry" :disabled="!available" @click="prepare(retryable, true)">
        {{ bi(`重试未应用的 ${retryable.length} 张`, `Retry ${retryable.length} not applied`) }}
      </button>
      <button ref="nextButton" type="button" class="primary" data-testid="stock-prep-rule-plan-apply-next" :disabled="!available || !chosen.length" @click="prepare(chosen)">
        {{ bi(`应用到选中的 ${chosen.length} 张`, `Apply to ${chosen.length} selected`) }}
      </button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, shallowRef, useId } from 'vue'
import { useStockPrepSessionGuard } from '../../../composables/useStockPrepSessionGuard'
import type { IntegrationScope } from '../../../services/integration/workbench'
import { listMaterialRulesUsage, type MaterialRulesUsageRow } from '../../../services/integration/stockPreparation/materialChangeRules'
import { applyRulePlan, type RulePlanItem } from '../../../services/integration/stockPreparation/materialRulePlans'
import { applyRefusal, originText, planDisplayName, planWriteRefused, type RulePlanText } from './rulePlanText'

const props = defineProps<{
  scope: IntegrationScope
  isZh: boolean
  /** The server's last word on whether this user may apply a plan. Results stay on screen without it. */
  canEdit: boolean
  plan: RulePlanItem
  rows: readonly MaterialRulesUsageRow[]
  /** Why a sheet's rules cannot be changed, or an empty string. */
  lockedReason: (row: MaterialRulesUsageRow) => string
}>()
const emit = defineEmits<{
  /** Both lists may be stale, or the check may have found that they are no longer readable. */
  done: [readError?: unknown]
  close: []
}>()

/** One request, exactly as the user confirmed it. */
interface Job { projectNo: string; targetId: string; version: number; planId: string; planVersion: number; replace: boolean }
interface Result {
  job: Job
  /** `unknown`: no reply and not checked yet. `unclear`: checked, and the sheet does not tell. */
  state: 'sending' | 'applied' | 'already' | 'refused' | 'unwritten' | 'unsent' | 'unknown' | 'unclear'
  reason?: RulePlanText
  /** The user may ask to overwrite this sheet's own work. */
  override?: boolean
  checked?: boolean
}

const bi = (zh: string, en: string) => props.isZh ? zh : en
const tr = (text: RulePlanText) => bi(...text)
const { current } = useStockPrepSessionGuard()
const textId = useId()
const heading = ref<HTMLElement>()
const confirmation = ref<HTMLElement>()
const retryButton = ref<HTMLButtonElement>()
const nextButton = ref<HTMLButtonElement>()
const search = ref('')
const selected = ref<string[]>([])
const results = reactive(new Map<string, Result>())
/** What the user agreed to overwrite, and with which plan version. A change to either needs a new decision. */
const overwrite = reactive(new Map<string, string>())
const confirming = shallowRef<{ name: string; jobs: Job[]; retry: boolean }>()
const stopped = shallowRef<RulePlanText>()
const running = ref(false)
const checking = ref(false)
const progress = ref('')

const name = computed(() => props.plan.plan?.name ?? '')
const available = computed(() => props.canEdit && props.plan.status === 'active' && props.plan.plan !== null)
const visibleRows = computed(() => {
  const text = search.value.trim().toLowerCase()
  return props.rows.filter(row => row.projectNo.toLowerCase().includes(text))
})
function blockedReason(row: MaterialRulesUsageRow): string {
  return props.lockedReason(row)
    || (row.targetId === null || row.version === null ? bi('缺少登记信息，不能应用', 'Registration details are missing, so nothing can be applied') : '')
}
const consentKey = (row: MaterialRulesUsageRow) => JSON.stringify([row.targetId, row.version, props.plan.version])
function overwrites(row: MaterialRulesUsageRow): boolean {
  return overwrite.get(row.projectNo) === consentKey(row)
}
function setOverwrite(row: MaterialRulesUsageRow, event: Event) {
  if ((event.target as HTMLInputElement).checked) overwrite.set(row.projectNo, consentKey(row))
  else overwrite.delete(row.projectNo)
}
/** A project deleted and registered again is another sheet: the earlier result says nothing about it. */
function resultOf(row: MaterialRulesUsageRow): Result | undefined {
  const result = results.get(row.projectNo)
  return result && row.targetId !== null && result.job.targetId !== row.targetId ? undefined : result
}
const outdated = (result: Result) => result.job.planVersion !== props.plan.version
/** May this sheet be sent now? A finished one, one whose outcome is open and one awaiting 覆盖 may not. */
function ready(row: MaterialRulesUsageRow): boolean {
  if (blockedReason(row)) return false
  const result = resultOf(row)
  if (!result) return true
  if (result.state === 'applied' || result.state === 'already') return outdated(result)
  if (result.state === 'unknown' || result.state === 'unclear' || result.state === 'sending') return false
  return !result.override || overwrites(row)
}
const choosable = computed(() => visibleRows.value.filter(ready))
const chosen = computed(() => props.rows.filter(row => ready(row) && selected.value.includes(row.projectNo)))
const allChosen = computed(() => choosable.value.length > 0 && choosable.value.every(row => selected.value.includes(row.projectNo)))
const retryable = computed(() => props.rows.filter(row => {
  const state = resultOf(row)?.state
  return (state === 'refused' || state === 'unwritten' || state === 'unsent') && ready(row)
}))
const overwriting = computed(() => confirming.value?.jobs.filter(job => job.replace).map(job => job.projectNo) ?? [])
// Search only filters the rows on screen. The summary and recheck cover all current registrations.
const currentResults = computed(() => props.rows.flatMap(row => {
  const result = resultOf(row)
  return result ? [result] : []
}))
const unread = computed(() => currentResults.value.some(result => result.state === 'unknown'))
const counts = computed(() => {
  const count = { applied: 0, earlier: 0, failed: 0, unknown: 0 }
  for (const result of currentResults.value) {
    const { state } = result
    if (state === 'applied' || state === 'already') count[outdated(result) ? 'earlier' : 'applied']++
    else if (state === 'unknown' || state === 'unclear') count.unknown++
    else count.failed++
  }
  return count
})
function chooseAll(event: Event) {
  const listed = new Set(choosable.value.map(row => row.projectNo))
  const others = selected.value.filter(no => !listed.has(no))
  selected.value = (event.target as HTMLInputElement).checked ? [...others, ...listed] : others
}

function resultText(result: Result): string {
  const { state, reason, checked } = result
  if ((state === 'applied' || state === 'already') && outdated(result)) return bi('已应用（较早版本）', 'Applied (an earlier version)')
  switch (state) {
    case 'sending': return bi('正在应用…', 'Applying…')
    case 'applied': return checked ? bi('已应用（已核对）', 'Applied (checked)') : bi('已应用', 'Applied')
    case 'already': return bi('已是该方案', 'Already has this plan')
    case 'unwritten': return bi('核对时未写入，可重试', 'Not written when checked. You can try again')
    case 'unsent': return bi('未发送', 'Not sent')
    case 'unknown': return bi('结果未知', 'Result unknown')
    case 'unclear': return bi('结果未知：请打开该表核对', 'Result unknown: open the sheet to check')
    default: return bi('未应用：', 'Not applied: ') + (reason ? tr(reason) : '')
  }
}

/** The control just used is about to go. Without a new place, the focus would fall back to the page. */
function focusNext(target: () => HTMLElement | undefined) {
  void nextTick(() => {
    const element = target()
    ;(element && !element.matches(':disabled') ? element : heading.value)?.focus()
  })
}
function prepare(rows: readonly MaterialRulesUsageRow[], retry = false) {
  if (running.value || !available.value) return
  const { id, version } = props.plan
  const jobs = rows.flatMap(row => row.targetId === null || row.version === null ? [] : [{
    projectNo: row.projectNo, targetId: row.targetId, version: row.version, planId: id, planVersion: version,
    replace: Boolean(resultOf(row)?.override) && overwrites(row),
  }])
  if (!jobs.length) return
  confirming.value = { name: name.value, jobs, retry }
  focusNext(() => confirmation.value)
}
function back() {
  const retry = confirming.value?.retry
  confirming.value = undefined
  focusNext(() => retry ? retryButton.value : nextButton.value)
}

/** Runs only from the confirmation. One sheet at a time, and no request is ever sent twice. */
async function start() {
  const jobs = confirming.value?.jobs
  if (!jobs || running.value || !available.value || !current()) return
  confirming.value = undefined
  heading.value?.focus()
  selected.value = []
  stopped.value = undefined
  running.value = true
  for (const job of jobs) results.set(job.projectNo, { job, state: 'unsent' })
  let readError: unknown
  try {
    for (const [index, job] of jobs.entries()) {
      progress.value = `${index + 1} / ${jobs.length}`
      if (!await send(job)) break
    }
    if (current() && unread.value) readError = await verify()
  } finally {
    running.value = false
  }
  if (current()) emit('done', readError)
}
/** Returns whether the next sheet may be sent. */
async function send(job: Job): Promise<boolean> {
  const { projectNo, targetId, version, planId, planVersion, replace } = job
  results.set(projectNo, { job, state: 'sending' })
  overwrite.delete(projectNo)
  try {
    const { written } = await applyRulePlan({ ...props.scope }, {
      projectNo, expectedTargetId: targetId, expectedVersion: version, planId, expectedPlanVersion: planVersion, replaceExisting: replace,
    }, current)
    results.set(projectNo, { job, state: written ? 'applied' : 'already' })
  } catch (error) {
    if (planWriteRefused(error)) {
      const { text, override, stop } = applyRefusal(error)
      results.set(projectNo, { job, state: 'refused', reason: text, override })
      if (stop) {
        stopped.value = text
        return false
      }
    } else results.set(projectNo, { job, state: 'unknown' })
  }
  if (current()) return true
  stopped.value = ['登录或工作区已变化。', 'The session or workspace changed.']
  return false
}
/** Read the list once and compare. A sheet that does not answer the question stays unknown. */
async function verify() {
  checking.value = true
  try {
    const usage = await listMaterialRulesUsage({ ...props.scope }, current)
    for (const { job, state } of currentResults.value) {
      if (state !== 'unknown') continue
      const { projectNo } = job
      const row = usage.find(entry => entry.projectNo === projectNo && entry.targetId === job.targetId)
      const holds = row?.origin?.planId === job.planId && row.origin.planVersion === job.planVersion && !row.origin.sheetChanged
      const next = row?.version === job.version ? 'unwritten'
        : row && row.version !== null && row.version > job.version && holds ? 'applied' : 'unclear'
      results.set(projectNo, { job, state: next, checked: true })
    }
  } catch (error) {
    // Still unknown. Let the page distinguish a read refusal from a temporary failure.
    return error
  } finally {
    checking.value = false
  }
}
async function recheck() {
  if (running.value || !current()) return
  heading.value?.focus()
  running.value = true
  let readError: unknown
  try { readError = await verify() } finally { running.value = false }
  if (current()) emit('done', readError)
}

/** Leaving while a sheet is being written would lose its result. */
function confirmRuleLeave(): boolean {
  return !running.value || !current()
}
defineExpose({ confirmRuleLeave, running })
onMounted(() => heading.value?.focus())
</script>

<style scoped>
.plan-apply { display: grid; gap: 12px; min-width: 0; padding: 12px; border: 1px solid var(--ms-border-light, #e3e9f1); border-radius: 8px; }
header, .filters, .actions, label { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
header { justify-content: space-between; }
.filters { gap: 8px 20px; }
.actions { justify-content: flex-end; }
h3, p { margin: 0; overflow-wrap: anywhere; }
h3 { font-size: var(--ms-font-size-section-title); }
h3:focus { outline: none; }
.muted, small { color: var(--ms-text-2, #596b82); }
small { display: block; }
th label { flex-wrap: nowrap; }
.override { margin-top: 6px; }
.override small { flex-basis: 100%; }
fieldset { display: grid; gap: 12px; min-width: 0; margin: 0; padding: 0; border: 0; }
.scroll { max-height: 60vh; overflow: auto; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 10px 8px; border-bottom: 1px solid var(--ms-border-light, #e3e9f1); text-align: start; vertical-align: top; overflow-wrap: anywhere; }
thead th { color: var(--ms-text-2, #596b82); font-weight: 500; white-space: nowrap; }
.confirm { display: grid; gap: 8px; padding: 12px; border: 1px solid var(--sp-accent, #245dce); border-radius: 6px; }
[role="alert"] { color: var(--ms-color-danger, #b42318); }
button, input[type="search"] { min-height: 36px; max-width: 100%; padding: 6px 12px; background: var(--ms-color-surface, #fff); border: 1px solid var(--ms-border-light, #e3e9f1); border-radius: 6px; color: inherit; font: inherit; }
button { color: var(--sp-accent, #245dce); cursor: pointer; }
.primary { background: var(--ms-color-primary, #245dce); color: #fff; }
button:disabled { opacity: .55; cursor: default; }
:is(button, input):focus-visible { outline: 2px solid var(--sp-accent, #245dce); outline-offset: 2px; }
/* Three columns leave a result a few characters a line on a phone. */
@media (max-width: 600px) {
  table, tbody { display: block; }
  thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  tbody tr { display: grid; gap: 6px; padding: 10px 8px; border-bottom: 1px solid var(--ms-border-light, #e3e9f1); }
  tbody :is(th, td) { padding: 0; border: 0; }
  td:empty { display: none; }
}
</style>
