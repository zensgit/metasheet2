<template>
  <AssistantLauncher
    ref="assistantTrigger"
    :label="t(...assistantBrand.launcher)"
    :aria-expanded="open"
    :aria-controls="panelId"
    data-testid="open-stock-prep-assistant"
    @click="toggle"
  />
  <AssistantSidePanel
    v-if="open"
    :id="panelId"
    :title="t(...assistantBrand.name)"
    :scope="`${t('项目', 'Project')} ${projectNo}`"
    :close-label="t('关闭', 'Close')"
    :return-focus="assistantTrigger?.button"
    :busy="busy"
    data-testid="stock-prep-assistant"
    @close="close"
  >
    <div class="board-assistant">
      <form class="board-assistant__form" @submit.prevent="submit">
        <label>
          {{ t('当前项目的问题', 'Question about this project') }}
          <input v-model="question" maxlength="240" type="text" />
        </label>
        <button type="submit" :disabled="busy || !question.trim()">{{ t('查询', 'Ask') }}</button>
      </form>
      <div class="board-assistant__questions">
        <button v-for="item in BOARD_QUESTIONS" :key="item.id" type="button" :disabled="busy"
          @click="choose(item)">
          {{ t(item.zh, item.en) }}
        </button>
      </div>
      <div role="status" aria-live="polite">
        <p v-if="busy">{{ t('正在读取项目看板…', 'Reading the project board…') }}</p>
        <template v-else-if="suggestion">
          <p>{{ t('请确认要查询当前项目的这个问题：', 'Confirm this question about the current project:') }} {{ t(suggestion.item.zh, suggestion.item.en) }}</p>
          <button type="button" @click="acceptInterpretation">{{ t('按这个问题查询', 'Run this question') }}</button>
        </template>
        <p v-else-if="notice === 'batch'">
          {{ t('“上一批”指归档快照还是现场拉取？请选择上方对应的变化问题。', 'Does the previous batch mean an archived snapshot or a live pull? Choose the corresponding change question above.') }}
        </p>
        <p v-else-if="notice === 'unsupported'">
          {{ t('请选择上方的问题，查询项目看板或核对采购跟进记录。', 'Choose a question above to read the project board or check purchase follow-ups.') }}
        </p>
        <p v-else-if="notice === 'unavailable'">{{ t('当前无法读取此项目的助理结果。', 'The assistant result for this project is unavailable.') }}</p>
        <template v-else-if="operations">
          <p v-for="(entry, index) in operations.data.lines" :key="index">{{ t(entry.zh, entry.en) }}</p>
          <small>{{ t('来源', 'Source') }} · {{ t(operations.data.source.zh, operations.data.source.en) }} · {{ projectNo }}
            · {{ t('读取于', 'Read at') }} {{ operations.readAt.toLocaleTimeString(locale) }}</small>
        </template>
        <template v-else-if="review">
          <p>{{ t('对照 PLM 冻结基线中的变化行，输入子件在备料表使用的图号。', 'Check the changed line in the frozen PLM comparison and enter the child drawing number used on this sheet.') }}</p>
          <form class="board-assistant__form" @submit.prevent="ask('bom_review_candidates', undefined, undefined, drawing.trim())">
            <label>{{ t('子件图号', 'Child drawing number') }}
              <input v-model="drawing" maxlength="240" required @input="review = { kind: 'input' }; evidenceChanged = false" />
            </label>
            <button :disabled="!drawing.trim()">{{ t('查找候选行', 'Find candidate rows') }}</button>
          </form>
          <p v-if="review.kind === 'missing'">{{ t('当前视图无法核实项目号、图号或有效状态。', 'This view cannot verify the project, drawing number or active status.') }}</p>
          <template v-if="review.kind === 'answer'">
            <p>{{ t('当前读取窗口中可见的候选行', 'Visible candidate rows in this read window') }} · {{ review.rows.length }}</p>
            <small>{{ projectNo }} · {{ review.viewName }} · {{ review.code }}</small>
            <p>{{ t('每次最多核对当前视图首批 200 行匹配记录。', 'Each read checks up to the first 200 matching rows in this view.') }}</p>
            <p v-if="review.rows.length">{{ t('逐行核对父组件和装配位置，再决定是否调整备料。', 'Verify the parent and assembly position for each candidate before adjusting stock preparation.') }}</p>
            <p v-if="evidenceChanged">{{ t('所选记录已不在当前结果中。', 'The selected record is no longer in the current results.') }}</p>
            <ul>
              <li v-for="row in review.rows" :key="row.id">
                <button type="button" @click="ask('bom_review_candidates', undefined, row.id, review.code)">
                  {{ row.name || review.code }} · {{ row.id }}
                </button>
                <span v-if="row.parent"> · {{ t('父组件图号', 'Parent drawing') }} {{ row.parent }}</span>
                <span v-if="row.path"> · {{ t('展开路径', 'BOM path') }} {{ row.path }}</span>
                <span v-if="row.manual"> · {{ t('人工补充', 'Manual supplement') }}</span>
              </li>
            </ul>
          </template>
        </template>
        <template v-else-if="changes">
          <p v-for="(entry, index) in changes.data.lines" :key="index">{{ t(entry.zh, entry.en) }}</p>
          <small>{{ t('来源', 'Source') }} · {{ t(changes.data.source.zh, changes.data.source.en) }} · {{ projectNo }}
            · {{ t('读取于', 'Read at') }} {{ changes.readAt.toLocaleTimeString(locale) }}</small>
          <p v-if="evidenceChanged">{{ t('所选记录已不在本次可核对的结果中。', 'The selected record is outside the results you can currently verify.') }}</p>
          <div v-if="changes.data.evidence.length" class="board-assistant__questions">
            <span>{{ t('本次计划和视图读取中可核对的记录', 'Records verified on the current plan and view pages') }}</span>
            <button v-for="(item, index) in changes.data.evidence" :key="item.id" type="button"
              @click="ask(changes.intent, undefined, item.id)">
              {{ item.label || t('查看记录', 'View record') + ' ' + (index + 1) }}
              {{ item.manual ? t(' · 人工补充', ' · Manual supplement') : '' }}
            </button>
          </div>
        </template>
        <template v-else-if="procurement">
          <p v-if="evidenceChanged">{{ t('所选记录已不在本次可查看的结果中。', 'The selected record is outside the results you can currently view.') }}</p>
          <p v-if="procurement.data.kind === 'missing'">
            {{ t('当前视图缺少或无法读取所需字段', 'Required fields are missing or unreadable in this view') }} ·
            {{ procurement.data.fields.map(key => label(PROCUREMENT_FIELDS[key])).join('、') }}
          </p>
          <p v-else-if="procurement.data.kind === 'dictionary'">{{ t('当前表没有可用的自制/外购选项字典。', 'The table has no usable make-or-buy dictionary.') }}</p>
          <template v-else-if="procurement.data.kind === 'choose'">
            <p>{{ t('本项目的哪个选项代表外购？', 'Which option means purchased for this project?') }}</p>
            <div class="board-assistant__questions">
              <button v-for="option in procurement.data.options" :key="option" type="button"
                @click="confirmOption(option)">{{ option }}</button>
            </div>
          </template>
          <template v-else-if="procurement.data.kind === 'answer'">
            <p>{{ t('本次核对', 'Reviewed') }} {{ procurement.data.reviewed }} {{ t('行有效记录，命中', 'active rows on this page, with') }}
              {{ procurement.data.matched }} {{ t('行。', 'matches.') }}
              <span v-if="procurement.data.distinctMaterials !== null">
                {{ t('命中记录涉及', 'Matching records cover') }} {{ procurement.data.distinctMaterials }} {{ t('种物料。', 'distinct materials.') }}
              </span>
            </p>
            <small>{{ t('来源：项目备料视图', 'Source: stock-preparation view') }} · {{ projectNo }} · {{ procurement.data.viewName }}
              · {{ t('外购选项', 'Purchase option') }} {{ procurement.data.choice.value }}
              · {{ t('读取于', 'Read at') }} {{ procurement.readAt.toLocaleTimeString(locale) }}</small>
            <p>{{ t('仅统计当前用户在首个读取窗口可见的项目行，每次最多读取', 'Counts cover only project rows visible to you in the first window, up to') }}
              {{ PROCUREMENT_PAGE_SIZE }} {{ t('行。', 'rows.') }}</p>
            <section v-for="section in groupedRows" :key="section.key">
              <strong>{{ label(FOLLOW_UP_GROUPS[section.key]) }} ({{ section.rows.length }})</strong>
              <ul>
                <li v-for="(row, index) in section.rows" :key="row.id">
                  <button type="button" @click="openEvidence(row.id)">{{ row.label || t('查看记录', 'View record') + ' ' + (index + 1) }}</button>
                  <span v-if="row.manual"> · {{ t('人工补充', 'Manual supplement') }}</span>
                  <span v-if="procurement.intent === 'unfinished_purchases'"> · {{ t('回复日期', 'Reply date') }} {{ row.replyDate || '—' }}</span>
                </li>
              </ul>
            </section>
            <StockPreparationFollowUpTable
              v-if="followUpSource && procurement.data.matched > 0"
              ref="followUpTable"
              :source="followUpSource"
              :match-count="procurement.data.matched"
              :is-zh="locale === 'zh-CN'"
              @created="target => emit('open-multitable', target)"
              @access-changed="onDraftAccessChanged"
            />
            <p v-else>{{ t('本次没有可生成跟进表的确定命中项。', 'This read found no confirmed matches for a follow-up table.') }}</p>
            <StockPreparationSharedView
              v-if="followUpSource && procurement.data.canSaveView"
              ref="sharedView"
              :source="followUpSource"
              :is-zh="locale === 'zh-CN'"
              @saved="target => emit('open-multitable', target)"
              @access-changed="onDraftAccessChanged"
            />
          </template>
        </template>
        <template v-else-if="result">
          <p>{{ answerBoardQuestion(result.intent, result.board, locale) }}</p>
          <small>{{ t('来源：项目看板', 'Source: project board') }} · {{ result.board.projectNo }} ·
            {{ t('读取于', 'Read at') }} {{ result.readAt.toLocaleTimeString(locale) }}</small>
        </template>
      </div>
    </div>
  </AssistantSidePanel>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue'
import AssistantLauncher, { assistantBrand } from '../../AssistantLauncher.vue'
import AssistantSidePanel from '../../AssistantSidePanel.vue'
import { onAuthSessionSwitch, readAuthSessionSignature } from '../../../composables/authPrincipal'
import { useLocale } from '../../../composables/useLocale'
import type { IntegrationScope } from '../../../services/integration/workbench'
import {
  BOARD_QUESTIONS, answerBoardQuestion, isChangeQuestion, isProcurementQuestion, resolveBoardQuestion,
  type ProjectSummaryQuestionId, type ProcurementQuestionId, type ChangeQuestionId,
} from '../../../services/integration/stockPreparation/boardAssistant'
import { readStockPreparationProjectBoard, type StockPreparationProjectBoard, type StockPreparationFillTarget } from '../../../services/integration/stockPreparation/projectBoard'
import {
  FOLLOW_UP_GROUPS, PROCUREMENT_FIELDS, PROCUREMENT_PAGE_SIZE, readProcurementFollowUp,
  type FollowUpGroup, type ProcurementFollowUp, type PurchaseChoice,
} from '../../../services/integration/stockPreparation/procurementAssistant'

import { readBomReviewCandidates, type BomReview } from '../../../services/integration/stockPreparation/bomReviewAssistant'
import { multitableClient } from '../../../multitable/api/client'
import { readOperationsAnswer } from '../../../services/integration/stockPreparation/operationsAssistant'
import StockPreparationSharedView from './StockPreparationSharedView.vue'
import StockPreparationFollowUpTable from './StockPreparationFollowUpTable.vue'
import type { AssistantPurchaseFollowUpSource } from '../../../multitable/api/businessAssistantDrafts'
import { readChangeExplanation, type ChangeExplanation } from '../../../services/integration/stockPreparation/changeAssistant'

const props = defineProps<{ projectNo: string; scope: IntegrationScope; target?: StockPreparationFillTarget | null; canReadPlan?: boolean }>()
const emit = defineEmits<{ 'open-multitable': [target: StockPreparationFillTarget] }>()
const { locale } = useLocale()
const t = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const label = (pair: readonly [string, string]) => t(pair[0], pair[1])
type Question = typeof BOARD_QUESTIONS[number]
const suggestion = shallowRef<{ item: Question; question: string; session: string } | null>(null)
const operations = shallowRef<{ data: Extract<Awaited<ReturnType<typeof readOperationsAnswer>>, { kind: 'answer' }>; readAt: Date } | null>(null)
const panelId = useId()
const assistantTrigger = ref<InstanceType<typeof AssistantLauncher> | null>(null)
const open = ref(false)
const question = ref('')
const busy = ref(false)
const evidenceChanged = ref(false)
const notice = ref<'unsupported' | 'unavailable' | 'batch' | null>(null)
type ProcurementState = { intent: ProcurementQuestionId; data: ProcurementFollowUp; readAt: Date }
const changes = shallowRef<{ intent: ChangeQuestionId; data: ChangeExplanation; readAt: Date } | null>(null)
const procurement = shallowRef<ProcurementState | null>(null)
const followUpTable = ref<InstanceType<typeof StockPreparationFollowUpTable> | null>(null)
const sharedView = ref<InstanceType<typeof StockPreparationSharedView> | null>(null)
const followUpSource = computed<AssistantPurchaseFollowUpSource | null>(() => {
  const state = procurement.value
  if (state?.data.kind !== 'answer') return null
  const { sheetId, viewId, value } = state.data.choice
  return { projectNo: props.projectNo, sheetId, viewId, purchaseOption: value, intent: state.intent }
})

const groupedRows = computed(() => {
  const data = procurement.value?.data
  if (data?.kind !== 'answer') return []
  return (Object.keys(FOLLOW_UP_GROUPS) as FollowUpGroup[])
    .map(key => ({ key, rows: data.rows.filter(row => row.group === key) }))
    .filter(group => group.rows.length)
})
const result = shallowRef<{ intent: ProjectSummaryQuestionId; board: StockPreparationProjectBoard; readAt: Date } | null>(null)
const review = shallowRef<BomReview | null>(null)
const drawing = ref('')
let reviewTarget: StockPreparationFillTarget | null = null
let generation = 0
let questionVersion = 0
let observedSession = readAuthSessionSignature()

function reset() {
  observedSession = readAuthSessionSignature()
  generation++
  operations.value = null
  suggestion.value = null
  review.value = null
  drawing.value = ''
  reviewTarget = null
  evidenceChanged.value = false
  changes.value = null
  procurement.value = null
  result.value = null
  notice.value = null
  busy.value = false
  question.value = ''
}

watch(() => [props.projectNo, props.scope.tenantId, props.scope.workspaceId, props.target?.sheetId, props.target?.viewId, props.canReadPlan], reset, { flush: 'sync' })
watch(question, () => { questionVersion++; suggestion.value = null }, { flush: 'sync' })
function sessionChanged() {
  if (observedSession === readAuthSessionSignature()) return false
  reset()
  return true
}
const onSessionStorage = () => { sessionChanged() }
if (typeof window !== 'undefined') {
  window.addEventListener('storage', onSessionStorage)
  window.addEventListener('focus', onSessionStorage)
}
const stopSessionWatch = onAuthSessionSwitch(reset)
onBeforeUnmount(() => {
  stopSessionWatch()
  if (typeof window !== 'undefined') {
    window.removeEventListener('storage', onSessionStorage)
    window.removeEventListener('focus', onSessionStorage)
  }
  reset()
})

function close() {
  open.value = false
  reset()
}

function toggle() {
  if (open.value) close()
  else open.value = true
}

function choose(item: Question) {
  question.value = t(item.zh, item.en)
  void ask(item.id)
}

function onDraftAccessChanged() {
  reset()
  notice.value = 'unavailable'
}

function submit() {
  if (sessionChanged()) return
  if (busy.value) return
  const text = question.value.trim().toLowerCase().replace(/[。.!！?？]$/, '')
  const prior = procurement.value
  if (prior?.data.kind === 'answer') {
    if (['把这些做成今天的跟进表', '把这些做成跟进表', 'create a follow-up table from these matches'].includes(text)) {
      followUpTable.value?.start()
      return
    }
    if (sharedView.value && ['保存共享筛选视图', '保存筛选视图', 'save a shared filtered view'].includes(text)) {
      sharedView.value.start()
      return
    }
  }
  if (prior && ['只看外购', '只看外购项', 'only purchased items'].includes(text)) {
    const data = prior.data
    let choice: PurchaseChoice | undefined
    if (data.kind === 'answer') choice = data.choice
    else if (data.kind === 'choose' && data.options.includes('外购')) choice = { ...data.source, value: '外购' }
    void ask(prior.intent, choice)
    return
  }
  const intent = resolveBoardQuestion(question.value)
  if (!intent) {
    const submitted = question.value
    reset()
    question.value = submitted
    if (['上一批', '上一批呢', 'previous batch'].includes(text)) notice.value = 'batch'
    else if (props.target?.sheetId && props.target.viewId) void interpretQuestion(submitted)
    else notice.value = 'unsupported'
    return
  }
  void ask(intent)
}

async function interpretQuestion(submitted: string) {
  const current = ++generation
  const session = readAuthSessionSignature()
  const target = props.target
  const submittedVersion = questionVersion
  const isCurrent = () => current === generation && session === readAuthSessionSignature()
    && submittedVersion === questionVersion && question.value === submitted
  busy.value = true
  try {
    const board = await readStockPreparationProjectBoard({ ...props.scope, projectNo: props.projectNo }, { cache: 'no-store' })
    if (!isCurrent()) return
    if (!target || board.assistantEnabled !== true || board.projectNo !== props.projectNo || !board.pullTargetReady
      || board.fillTarget?.sheetId !== target.sheetId || board.fillTarget?.viewId !== target.viewId) {
      notice.value = 'unavailable'
      return
    }
    const result = await multitableClient.interpretStockPreparationAssistant(target.sheetId, submitted)
    if (!isCurrent()) return
    const item = result.available === true ? BOARD_QUESTIONS.find(item => item.id === result.intent) : undefined
    if (item) suggestion.value = { item, question: submitted, session }
    else notice.value = 'unsupported'
  } catch {
    if (isCurrent()) notice.value = 'unsupported'
  } finally {
    if (current === generation) busy.value = false
  }
}

function acceptInterpretation() {
  const selected = suggestion.value
  if (sessionChanged()) return
  if (selected && selected.session !== readAuthSessionSignature()) { reset(); return }
  if (!selected || selected.question !== question.value) return
  void ask(selected.item.id)
}

function confirmOption(value: string) {
  const state = procurement.value
  if (state?.data.kind !== 'choose') return
  void ask(state.intent, { ...state.data.source, value })
}

function openEvidence(recordId: string) {
  const state = procurement.value
  if (state?.data.kind !== 'answer') return
  void ask(state.intent, state.data.choice, recordId)
}

function navigateToRecord(target: StockPreparationFillTarget, id: string) {
  const base = import.meta.env.BASE_URL.replace(/\/+$/, '')
  window.location.assign(`${base}/multitable/${encodeURIComponent(target.sheetId)}/${encodeURIComponent(target.viewId)}#recordId=${encodeURIComponent(id)}`)
}

async function ask(intent: Question['id'], choice?: PurchaseChoice, evidenceId?: string, code?: string) {
  if (sessionChanged()) return
  const priorTarget = reviewTarget
  reviewTarget = null
  review.value = null
  if (!code) drawing.value = ''
  const current = ++generation
  const session = readAuthSessionSignature()
  const projectNo = props.projectNo
  const isCurrent = () => current === generation && session === readAuthSessionSignature()
  evidenceChanged.value = false
  operations.value = null
  suggestion.value = null
  changes.value = null
  procurement.value = null
  result.value = null
  notice.value = null
  busy.value = true
  try {
    const board = await readStockPreparationProjectBoard({ ...props.scope, projectNo }, { cache: 'no-store' })
    if (!isCurrent()) return
    if (board?.assistantEnabled !== true || board.projectNo !== projectNo) {
      notice.value = 'unavailable'
      return
    }
    if (intent === 'missing_components' || intent === 'handoff_status' || intent === 'warehouse_status') {
      const data = await readOperationsAnswer(intent, board, props.scope, isCurrent)
      if (!isCurrent()) return
      if (data.kind === 'unavailable') notice.value = 'unavailable'
      else operations.value = { data, readAt: new Date() }
      return
    }
    if (intent === 'bom_review_candidates') {
      const target = board.fillTarget
      if (!target || !board.pullTargetReady || (code && (priorTarget?.sheetId !== target.sheetId || priorTarget.viewId !== target.viewId))) {
        notice.value = 'unavailable'
        return
      }
      const data: BomReview = code ? await readBomReviewCandidates(target, projectNo, code, isCurrent) : { kind: 'input' }
      if (!isCurrent()) return
      if (data.kind === 'unavailable') {
        notice.value = 'unavailable'
        return
      }
      reviewTarget = target
      review.value = data
      if (evidenceId) {
        if (data.kind === 'answer' && data.rows.some(row => row.id === evidenceId)) navigateToRecord(target, evidenceId)
        else evidenceChanged.value = true
      }
      return
    }
    if (isChangeQuestion(intent)) {
      const data = await readChangeExplanation(intent, board, props.scope, props.canReadPlan === true, isCurrent)
      if (!isCurrent()) return
      changes.value = { intent, data, readAt: new Date() }
      if (evidenceId) {
        if (board.fillTarget && data.evidence.some(record => record.id === evidenceId)) navigateToRecord(board.fillTarget, evidenceId)
        else evidenceChanged.value = true
      }
      return
    }
    if (isProcurementQuestion(intent)) {
      if (!board.fillTarget || !board.pullTargetReady) {
        notice.value = 'unavailable'
        return
      }
      const data = await readProcurementFollowUp(intent, projectNo, board.fillTarget, choice, isCurrent)
      if (!isCurrent()) return
      if (data.kind === 'unavailable') {
        notice.value = 'unavailable'
        return
      }
      procurement.value = { intent, data, readAt: new Date() }
      if (evidenceId) {
        if (data.kind !== 'answer' || !data.rows.some(row => row.id === evidenceId)) {
          evidenceChanged.value = true
          return
        }
        navigateToRecord(data.choice, evidenceId)
      }
      return
    }
    result.value = { intent, board, readAt: new Date() }
  } catch {
    if (isCurrent()) notice.value = 'unavailable'
  } finally {
    if (current === generation) busy.value = false
  }
}
</script>

<style scoped>
.board-assistant__form, .board-assistant__questions { display: flex; flex-wrap: wrap; align-items: end; gap: .5rem; }
.board-assistant__questions { margin-top: .75rem; }
.board-assistant input { width: 100%; box-sizing: border-box; }
.board-assistant label { display: grid; gap: .25rem; flex: 1 1 14rem; }
.board-assistant input, .board-assistant button { font: inherit; padding: .35rem .6rem; }
.board-assistant small { color: var(--text-secondary, #475569); }
</style>
