<template>
  <details class="board-assistant" @toggle="onToggle">
    <summary>{{ t('问备料助理', 'Ask the stock preparation assistant') }}</summary>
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
      <p v-else-if="notice === 'unsupported'">
        {{ t('请选择上方的问题，查询项目看板或核对采购跟进记录。', 'Choose a question above to read the project board or check purchase follow-ups.') }}
      </p>
      <p v-else-if="notice === 'unavailable'">{{ t('当前无法读取此项目的助理结果。', 'The assistant result for this project is unavailable.') }}</p>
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
        </template>
      </template>
      <template v-else-if="result">
        <p>{{ answerBoardQuestion(result.intent, result.board, locale) }}</p>
        <small>{{ t('来源：项目看板', 'Source: project board') }} · {{ result.board.projectNo }} ·
          {{ t('读取于', 'Read at') }} {{ result.readAt.toLocaleTimeString(locale) }}</small>
      </template>
    </div>
  </details>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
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

import { readChangeExplanation, type ChangeExplanation } from '../../../services/integration/stockPreparation/changeAssistant'

const props = defineProps<{ projectNo: string; scope: IntegrationScope; target?: StockPreparationFillTarget | null; canReadPlan?: boolean }>()
const { locale } = useLocale()
const t = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const label = (pair: readonly [string, string]) => t(pair[0], pair[1])
type Question = typeof BOARD_QUESTIONS[number]
const question = ref('')
const busy = ref(false)
const evidenceChanged = ref(false)
const notice = ref<'unsupported' | 'unavailable' | null>(null)
type ProcurementState = { intent: ProcurementQuestionId; data: ProcurementFollowUp; readAt: Date }
const changes = shallowRef<{ intent: ChangeQuestionId; data: ChangeExplanation; readAt: Date } | null>(null)
const procurement = shallowRef<ProcurementState | null>(null)
const groupedRows = computed(() => {
  const data = procurement.value?.data
  if (data?.kind !== 'answer') return []
  return (Object.keys(FOLLOW_UP_GROUPS) as FollowUpGroup[])
    .map(key => ({ key, rows: data.rows.filter(row => row.group === key) }))
    .filter(group => group.rows.length)
})
const result = shallowRef<{ intent: ProjectSummaryQuestionId; board: StockPreparationProjectBoard; readAt: Date } | null>(null)
let generation = 0

function reset() {
  generation++
  evidenceChanged.value = false
  changes.value = null
  procurement.value = null
  result.value = null
  notice.value = null
  busy.value = false
  question.value = ''
}

watch(() => [props.projectNo, props.scope.tenantId, props.scope.workspaceId, props.target?.sheetId, props.target?.viewId, props.canReadPlan], reset, { flush: 'sync' })
const stopSessionWatch = onAuthSessionSwitch(reset)
onBeforeUnmount(() => { stopSessionWatch(); reset() })

function onToggle(event: Event) {
  if (!(event.currentTarget as HTMLDetailsElement).open) reset()
}

function choose(item: Question) {
  question.value = t(item.zh, item.en)
  void ask(item.id)
}

function submit() {
  const intent = resolveBoardQuestion(question.value)
  if (!intent) {
    generation++
    changes.value = null
    procurement.value = null
    result.value = null
    busy.value = false
    notice.value = 'unsupported'
    return
  }
  void ask(intent)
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

async function ask(intent: Question['id'], choice?: PurchaseChoice, evidenceId?: string) {
  const current = ++generation
  const session = readAuthSessionSignature()
  const projectNo = props.projectNo
  const isCurrent = () => current === generation && session === readAuthSessionSignature()
  evidenceChanged.value = false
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
.board-assistant { margin-block: 1rem; }
.board-assistant summary { cursor: pointer; font-weight: 600; }
.board-assistant__form, .board-assistant__questions { display: flex; flex-wrap: wrap; align-items: end; gap: .5rem; margin-top: .75rem; }
.board-assistant label { display: grid; gap: .25rem; flex: 1 1 14rem; }
.board-assistant input, .board-assistant button { font: inherit; padding: .35rem .6rem; }
.board-assistant small { color: var(--text-secondary, #475569); }
</style>
