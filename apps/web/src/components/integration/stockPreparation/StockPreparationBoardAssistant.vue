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
        {{ t('可以查询有效备料行、待确认事项或归档批次数。请选择上方的问题。', 'Choose a question above about active rows, pending decisions or archived batches.') }}
      </p>
      <p v-else-if="notice === 'unavailable'">{{ t('当前无法读取此项目的助理结果。', 'The assistant result for this project is unavailable.') }}</p>
      <template v-else-if="result">
        <p>{{ answerBoardQuestion(result.intent, result.board, locale) }}</p>
        <small>{{ t('来源：项目看板', 'Source: project board') }} · {{ result.board.projectNo }} ·
          {{ t('读取于', 'Read at') }} {{ result.readAt.toLocaleTimeString(locale) }}</small>
      </template>
    </div>
  </details>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { onAuthSessionSwitch, readAuthSessionSignature } from '../../../composables/authPrincipal'
import { useLocale } from '../../../composables/useLocale'
import type { IntegrationScope } from '../../../services/integration/workbench'
import { BOARD_QUESTIONS, answerBoardQuestion, resolveBoardQuestion } from '../../../services/integration/stockPreparation/boardAssistant'
import { readStockPreparationProjectBoard, type StockPreparationProjectBoard } from '../../../services/integration/stockPreparation/projectBoard'

const props = defineProps<{ projectNo: string; scope: IntegrationScope }>()
const { locale } = useLocale()
const t = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
type Question = typeof BOARD_QUESTIONS[number]
const question = ref('')
const busy = ref(false)
const notice = ref<'unsupported' | 'unavailable' | null>(null)
const result = shallowRef<{ intent: Question['id']; board: StockPreparationProjectBoard; readAt: Date } | null>(null)
let generation = 0

function reset() {
  generation++
  result.value = null
  notice.value = null
  busy.value = false
  question.value = ''
}

watch(() => [props.projectNo, props.scope.tenantId, props.scope.workspaceId], reset, { flush: 'sync' })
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
    result.value = null
    notice.value = 'unsupported'
    return
  }
  void ask(intent)
}

async function ask(intent: Question['id']) {
  const current = ++generation
  const session = readAuthSessionSignature()
  const projectNo = props.projectNo
  result.value = null
  notice.value = null
  busy.value = true
  try {
    const board = await readStockPreparationProjectBoard({ ...props.scope, projectNo }, { cache: 'no-store' })
    if (current !== generation || session !== readAuthSessionSignature()) return
    if (board?.assistantEnabled !== true || board.projectNo !== projectNo) {
      notice.value = 'unavailable'
      return
    }
    result.value = { intent, board, readAt: new Date() }
  } catch {
    if (current === generation) notice.value = 'unavailable'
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
