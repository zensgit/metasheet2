<template>
  <form class="exam-layout" data-testid="elearning-exam-form" @submit.prevent="requestSubmit">
    <div class="summary">
      <strong data-testid="elearning-exam-answer-progress" role="status" aria-live="polite">{{ elearningExamAnswerProgress(answered, questions.length, isZh) }}</strong>
      <progress :value="answered" :max="questions.length" :aria-label="tr('Answered', '答题进度')" />
      <span v-if="countdown" data-testid="elearning-exam-countdown" role="timer" aria-live="polite" aria-atomic="true" :aria-label="countdown">{{ countdown }}</span>
    </div>
    <div ref="body" class="questions">
      <fieldset v-for="(q, i) in questions" v-show="i === current" :key="q.questionRevisionId" :disabled="locked || busy">
        <legend tabindex="-1">
          <span class="meta">
            <span>{{ tr('Question', '第') }} {{ i + 1 }} {{ isZh ? '题' : '' }}</span>
            {{ typeNames[q.questionType] }} · {{ elearningQuestionPoints(q.points, isZh) }}
          </span>
          {{ q.prompt }}
        </legend>
        <textarea
          v-if="q.questionType === 'short_answer'"
          data-testid="elearning-short-answer"
          :value="answers[q.questionRevisionId]"
          :maxlength="ELEARNING_SHORT_ANSWER_MAX_CHARS"
          :placeholder="tr('Enter your answer', '请输入答案')"
          :aria-label="q.prompt"
          @input="emit('write', $event, q.questionRevisionId)"
        />
        <template v-else>
          <label v-for="option in q.options" :key="option.id" :class="{ selected: selected(q.questionRevisionId, option.id) }">
            <input
              :type="q.questionType === 'multiple_choice' ? 'checkbox' : 'radio'"
              :name="`elearning-answer-${q.questionRevisionId}`"
              :value="option.id"
              :checked="selected(q.questionRevisionId, option.id)"
              :disabled="busy || locked"
              @change="emit('select', $event, q.questionRevisionId, option.id, q.questionType)"
            />
            <span>{{ option.text }}</span>
          </label>
        </template>
      </fieldset>
    </div>
    <aside :class="{ expanded }">
      <strong>{{ tr('Answer sheet', '答题卡') }}</strong>
      <nav id="exam-sheet" :aria-label="tr('Question navigation', '题号导航')">
        <button
          v-for="(q, i) in questions"
          :key="q.questionRevisionId"
          type="button"
          :data-testid="`elearning-question-${i + 1}`"
          :aria-current="i === current ? 'step' : undefined"
          :class="{ done: completed[i] }"
          :aria-label="`${i + 1} · ${completed[i] ? tr('Answered', '已答') : tr('Unanswered', '未答')}`"
          @click="jump(i)"
        >{{ i + 1 }}</button>
      </nav>
      <small>{{ tr('Unanswered', '未答') }} {{ questions.length - answered }} {{ isZh ? '题' : '' }}</small>
    </aside>
    <footer>
      <button type="button" data-testid="elearning-previous-question" :disabled="current === 0" @click="jump(current - 1)">{{ tr('Previous', '上一题') }}</button>
      <button type="button" class="toggle" data-testid="elearning-answer-sheet-toggle" aria-controls="exam-sheet" :aria-expanded="expanded" @click="expanded = !expanded">
        {{ expanded ? tr('Close', '收起') : tr('Sheet', '答题卡') }}
      </button>
      <button v-if="current < questions.length - 1" type="button" data-testid="elearning-next-question" @click="jump(current + 1)">{{ tr('Next', '下一题') }}</button>
      <button type="submit" class="primary" data-testid="elearning-submit-exam" :disabled="busy || locked || answered !== questions.length">
        {{ busy && locked ? tr('Submitting…', '提交中…') : elearningLabel('learner.submitExam', isZh) }}
      </button>
    </footer>
    <dialog v-if="confirming" ref="dialog" aria-labelledby="submit-title" role="alertdialog" @cancel.prevent="confirming = false">
      <h2 id="submit-title">{{ tr('Submit answers?', '确认交卷？') }}</h2>
      <p>{{ tr('All questions answered. You cannot edit after submitting.', '已全部作答，交卷后将无法修改。') }}</p>
      <div class="actions">
        <button type="button" data-testid="elearning-cancel-submit" autofocus @click="confirming = false">{{ tr('Review answers', '返回检查') }}</button>
        <button type="button" class="primary" data-testid="elearning-confirm-submit" @click="confirm">{{ tr('Submit', '确认交卷') }}</button>
      </div>
    </dialog>
  </form>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { ELEARNING_SHORT_ANSWER_MAX_CHARS, type ElearningExamAnswers, type ElearningExamQuestionType, type ElearningPublicQuestion } from '../services/elearning'
import { elearningExamAnswerProgress, elearningLabel, elearningQuestionPoints } from './elearningLabels'

const props = defineProps<{
  questions: ElearningPublicQuestion[]
  answers: ElearningExamAnswers
  completed: boolean[]
  countdown: string
  busy: boolean
  locked: boolean
  isZh: boolean
}>()
const emit = defineEmits<{
  select: [event: Event, questionId: string, optionId: string, kind: ElearningExamQuestionType]
  write: [event: Event, questionId: string]
  submit: []
}>()
const tr = (en: string, zh: string) => props.isZh ? zh : en
const typeNames = computed(() => ({
  single_choice: tr('Single choice', '单选题'), multiple_choice: tr('Multiple choice', '多选题'),
  true_false: tr('True / false', '判断题'), short_answer: tr('Short answer', '简答题'),
}))
const answered = computed(() => props.completed.filter(Boolean).length)
const current = ref(Math.max(0, props.completed.indexOf(false)))
const expanded = ref(false)
const confirming = ref(false)
const dialog = ref<HTMLDialogElement>()
const body = ref<HTMLElement>()

function selected(id: string, option: string): boolean {
  const answer = props.answers[id]
  return Array.isArray(answer) && answer.includes(option)
}

async function jump(index: number): Promise<void> {
  current.value = index
  expanded.value = false
  await nextTick()
  body.value?.querySelectorAll('legend')[index]?.focus({ preventScroll: true })
  if (body.value) body.value.scrollTop = 0
}

async function requestSubmit(): Promise<void> {
  if (confirming.value || props.busy || props.locked || answered.value !== props.questions.length) return
  confirming.value = true
  await nextTick()
  if (dialog.value?.showModal) dialog.value.showModal()
  else if (dialog.value) dialog.value.open = true
}

function confirm(): void {
  if (!confirming.value || props.busy || props.locked) return
  confirming.value = false
  emit('submit')
}

watch(() => props.locked, locked => { if (locked) confirming.value = false })
</script>

<style scoped>
.exam-layout {
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 248px;
  grid-template-rows: auto minmax(0, 1fr) auto;
  grid-template-areas: "summary summary" "questions sheet" "actions sheet";
  gap: 0 20px;
  width: min(1060px, 100%);
  justify-self: center;
  padding: 0 20px 28px;
  box-sizing: border-box;
}
.summary, footer, .actions, label, .meta { display: flex; align-items: center; gap: 12px; }
.summary { grid-area: summary; padding: 18px 0; font-size: 14px; font-variant-numeric: tabular-nums; }
progress { accent-color: #245dde; flex: 1; min-width: 0; height: 9px; }
.questions { grid-area: questions; overflow: auto; padding: 30px; border-radius: 14px 14px 0 0; background: white; }
fieldset { min-width: 0; padding: 0; border: 0; margin: 0; }
legend { font-size: 20px; line-height: 1.55; font-weight: 600; overflow-wrap: anywhere; white-space: pre-wrap; margin-bottom: 20px; padding: 0; }
.meta { font-size: 14px; font-weight: 400; color: #566882; margin-bottom: 16px; }
.meta span { color: #2156bb; font-weight: 600; }
label { cursor: pointer; padding: 14px 16px; margin-bottom: 12px; border: 1px solid #d8e2ef; border-radius: 10px; overflow-wrap: anywhere; }
.selected { background: #f0f6ff; border-color: #3267dd; color: #1547a6; }
input { margin: 0; accent-color: #245dde; width: 18px; height: 18px; flex-shrink: 0; }
textarea { width: 100%; padding: 14px; min-height: 150px; box-sizing: border-box; border: 1px solid #cbd6e4; border-radius: 10px; font: inherit; font-size: 16px; }
aside { grid-area: sheet; align-self: start; max-height: 100%; overflow: auto; box-sizing: border-box; padding: 20px; border-radius: 14px; background: white; }
nav { display: grid; grid-template-columns: repeat(auto-fill, minmax(38px, 1fr)); gap: 8px; margin: 16px 0; }
small { color: #536984; }
footer { grid-area: actions; padding: 18px 30px; background: white; border-top: 1px solid #e8edf3; border-radius: 0 0 14px 14px; }
button { color: #23436a; background: #edf2fa; border: 0; border-radius: 8px; padding: 0 16px; font: inherit; font-size: 15px; font-weight: 500; min-height: 44px; cursor: pointer; }
button:disabled { opacity: .5; cursor: not-allowed; }
nav button { padding: 0; min-height: 38px; }
.done { color: #175e52; background: #dcf5eb; }
[aria-current] { box-shadow: inset 0 0 0 2px #245dde; }
.primary { color: white; background: #2159d9; margin-left: auto; }
.toggle { display: none; }
dialog {
  position: fixed;
  inset: 0;
  margin: auto;
  width: min(360px, 88vw);
  max-height: calc(100dvh - 32px);
  overflow: auto;
  padding: 26px;
  border: 0;
  border-radius: 16px;
  color: inherit;
  box-sizing: border-box;
}
dialog::backdrop { background: #06173380; }
dialog h2 { margin: 0; font-size: 20px; }
dialog p { margin: 12px 0 24px; }
@media (max-width: 760px) {
  .exam-layout { grid-template-areas: "summary" "questions" "sheet" "actions"; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr) auto auto; padding: 0; }
  .summary { padding: 12px 16px; }
  .questions { padding: 20px 16px; border-radius: 0; }
  legend { font-size: 18px; }
  aside { display: none; max-height: 35vh; border-top: 1px solid #e3eaf5; border-radius: 0; }
  aside.expanded, .toggle { display: block; }
  footer { padding: 12px 12px calc(12px + env(safe-area-inset-bottom)); gap: 6px; border-radius: 0; }
  button { padding: 0 8px; font-size: 14px; }
  footer button { flex: 1; padding: 0 3px; }
  footer .primary { flex: 1.2; }
}
</style>
