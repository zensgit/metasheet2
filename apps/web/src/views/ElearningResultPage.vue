<template>
  <div class="result-body">
    <section data-testid="elearning-result-page" class="result-card" aria-live="polite">
      <svg viewBox="0 0 56 56" fill="none" aria-hidden="true" :class="pending ? 'pending' : result.passed ? 'passed' : 'failed'">
        <circle cx="28" cy="28" r="27" fill="currentColor" opacity=".12" />
        <path :d="pending ? 'M28 14v15l10 6' : result.passed ? 'm16 29 8 8 16-18' : 'M28 15v16m0 9v1'" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <h2>{{ title }}</h2>
      <p class="outcome" data-testid="elearning-exam-result">
        <template v-if="pending">{{ elearningLabel('learner.awaitingManual', isZh) }}</template>
        <template v-else-if="score !== null && result.totalScore !== null && result.passed !== null">{{ elearningExamScore(score, result.totalScore, result.passed, isZh) }}</template>
        <template v-else>{{ elearningLabel(result.passed ? 'status.passed' : 'status.failed', isZh) }}</template>
      </p>
      <p class="attempt">
        {{ isZh ? `第 ${result.attemptNo} 次考试` : `Attempt ${result.attemptNo}` }}
        <template v-if="'submittedAt' in result && result.submittedAt"> · {{ formatElearningDate(result.submittedAt, isZh) }}</template>
      </p>
      <p v-if="attemptsRemaining !== undefined" class="attempt" data-testid="elearning-result-attempts">
        {{ attemptsRemaining
          ? (isZh ? `还可考试 ${attemptsRemaining} 次。点击「参加补考」后开始考试。` : `${attemptsRemaining} attempt(s) left. The retake starts when you open it.`)
          : (isZh ? '当前无可用考试次数' : 'No exam attempts currently available') }}
      </p>
      <button
        v-if="attemptsRemaining" class="primary" type="button" :disabled="busy"
        data-testid="elearning-retake-exam" @click="emit('retake')"
      >{{ isZh ? '参加补考' : 'Retake exam' }}</button>
      <button v-if="pending || result.passed === false" type="button" :disabled="busy" data-testid="elearning-refresh-result" @click="emit('refresh')">
        {{ isZh ? '刷新成绩' : 'Refresh result' }}
      </button>
      <button type="button" :class="{ primary: !attemptsRemaining }" :disabled="busy" @click="emit('back')">{{ isZh ? '返回学习中心' : 'Back to learning' }}</button>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { ElearningExamSubmitResult, ElearningLearnerLatestAttempt } from '../services/elearning'
import { elearningLabel, elearningExamScore, formatElearningDate } from './elearningLabels'

const props = defineProps<{
  title: string
  result: ElearningExamSubmitResult | ElearningLearnerLatestAttempt
  attemptsRemaining?: number
  isZh: boolean
  busy: boolean
}>()
const emit = defineEmits<{ back: []; refresh: []; retake: [] }>()
const pending = computed(() => props.result.status !== 'graded')
const score = computed(() => {
  const r = props.result
  if (r.status !== 'graded') return null
  if ('duplicate' in r) return r.autoScore
  // A legacy list can omit the manual marks. Do not present a partial score as final.
  return r.earnedScore ?? (r.autoScore === r.totalScore ? r.autoScore : null)
})
</script>

<style scoped>
.result-body { overflow: auto; padding: 24px 16px; }
.result-card { max-width: 520px; margin: 6vh auto 0; text-align: center; padding: 36px 18px; background: white; border-radius: 18px; border: 1px solid #e2e9f4; }
svg { width: 58px; }
.pending { color: #2e60ba; }
.passed { color: #008264; }
.failed { color: #b6600c; }
h2 { font-size: 18px; font-weight: 500; overflow-wrap: anywhere; }
.outcome { font-size: clamp(21px, 4.6vw, 30px); font-weight: 650; margin: 18px 0 8px; }
.attempt { color: #546984; font-size: 14px; margin: 0 0 24px; }
button { background: #edf2fa; color: #23436a; border: 0; font: inherit; cursor: pointer; padding: 12px 18px; border-radius: 8px; margin: 4px; }
.primary { background: #2159d9; color: white; }
button:disabled { opacity: .6; }
</style>
