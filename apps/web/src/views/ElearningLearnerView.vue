<template>
  <ElearningSessionOrgStaleBanner
    v-if="sessionOrgStale"
    :is-zh="isZh"
    @reload="reloadSessionOrgPage"
  />
  <section
    class="elearning-learner"
    aria-labelledby="elearning-learner-title"
    :inert="sessionOrgStale || undefined"
    :aria-hidden="sessionOrgStale || undefined"
  >
    <header class="elearning-learner__header">
      <h1 id="elearning-learner-title">{{ elearningLabel('learner.title', isZh) }}</h1>
      <p data-testid="elearning-learner-subtitle">
        {{ mediaEnabled === false
          ? elearningLearnerNoMediaSubtitle(contentEnabled, practiceEnabled, isZh)
          : elearningLabel('learner.subtitle', isZh) }}
      </p>
    </header>

    <SessionOrgSwitcher
      v-if="sessionOrgVisible"
      :tr="sessionOrgText"
      :orgs="sessionOrgIds"
      :model-value="sessionOrgSelectedId"
      :loading="sessionOrgLoading"
      :switching="sessionOrgSwitching"
      :disabled="busy || scopeBusy"
      :error-message="sessionOrgError"
      :has-usable-claim="Boolean(sessionOrgCurrentId)"
      @change="changeSessionOrg"
    />

    <ElearningCourseScopeSection
      v-if="enrollmentEnabled && hasPermission('elearning:write')"
      :is-zh="isZh"
      @busy="scopeBusy = $event"
    />

    <ElearningPortalHero v-if="contentEnabled" />

    <ElearningCreditWalletSection v-if="incentiveEnabled" />
    <ElearningCertificateWalletSection v-if="incentiveEnabled" />
    <ElearningLearningProfileSection v-if="incentiveEnabled" />

    <ElearningPracticeLearnerSection v-if="practiceEnabled" />

    <ElearningWatchChallengePrompt
      v-if="activeChallenge"
      :challenge="activeChallenge"
      :busy="challengeAckPending"
      @confirm="confirmWatchChallenge"
    />

    <p
      v-if="status"
      class="elearning-status"
      :class="{ 'elearning-status--error': statusTone === 'error' }"
      data-testid="elearning-learner-status"
      role="status"
      aria-live="polite"
    >
      {{ explainOrgContext(status) }}
    </p>

    <p v-if="ready && loading && courses.length === 0" class="elearning-muted">{{ elearningLabel('learner.loading', isZh) }}</p>
    <p v-else-if="ready && courses.length === 0 && statusTone !== 'error'" class="elearning-muted">{{ elearningLabel('learner.empty', isZh) }}</p>

    <article
      v-for="course in courses"
      :key="course.courseVersionId"
      class="elearning-course"
      :data-testid="`elearning-course-${course.courseId}`"
      :data-course-version-id="course.courseVersionId"
    >
      <h2>{{ course.title }}</h2>
      <dl class="elearning-meta">
        <div>
          <dt>{{ elearningLabel('learner.access', isZh) }}</dt>
          <dd>{{ course.access.required
            ? elearningLabel('learner.required', isZh)
            : elearningLabel('learner.selfStudy', isZh) }}</dd>
        </div>
        <div>
          <dt>{{ elearningLabel('learner.deadline', isZh) }}</dt>
          <dd :data-testid="`elearning-due-${course.courseId}`">{{ formatElearningDate(course.assignment?.deadline, isZh) || elearningLabel('learner.deadlineNone', isZh) }}</dd>
        </div>
        <div v-if="isElearningAssessmentCourse(course)">
          <dt>{{ elearningLabel('learner.videoProgress', isZh) }}</dt>
          <dd data-testid="elearning-video-progress">{{ elearningLearnerVideoProgressLabel(course.video.status, course.video.effectiveMs, course.video.durationMs, isZh) }}</dd>
        </div>
        <div>
          <dt>{{ elearningLabel('learner.courseCompletion', isZh) }}</dt>
          <dd>{{ course.completed ? elearningLabel('status.completed', isZh) : elearningLabel('status.incomplete', isZh) }}</dd>
        </div>
        <div v-if="enrollmentEnabled && course.access.kind === 'visibility'">
          <dt>{{ elearningLabel('learner.enrollment', isZh) }}</dt>
          <dd data-testid="elearning-enrollment-status">{{ course.enrollment
            ? elearningLabel('learner.enrolledContinue', isZh)
            : elearningLabel('learner.notEnrolled', isZh) }}</dd>
        </div>
      </dl>

      <button
        v-if="courseNeedsEnrollment(course)"
        type="button"
        class="elearning-btn elearning-btn--primary"
        data-testid="elearning-enroll-course"
        :disabled="busy"
        @click="void enrollAndStart(course)"
      >
        {{ elearningLabel('learner.enrollAndStart', isZh) }}
      </button>

      <ElearningContentLearnerCourse
        v-if="!isElearningAssessmentCourse(course) && canUseCourse(course)"
        :course="course"
        @completed="void onContentCompleted()"
      />

      <div v-if="isElearningAssessmentCourse(course) && canUseCourse(course)" class="elearning-course__actions">
        <button
          type="button"
          class="elearning-btn elearning-btn--primary"
          data-testid="elearning-start-watch"
          :disabled="busy"
          @click="void startWatch(course)"
        >
          {{ course.enrollment
            ? elearningLabel('learner.continueLearning', isZh)
            : elearningLabel('learner.startWatch', isZh) }}
        </button>
        <button
          type="button"
          class="elearning-btn elearning-btn--secondary"
          data-testid="elearning-start-exam"
          :disabled="busy
            || course.video.status !== 'completed'
            || course.exam.latestAttempt?.status === 'awaiting_manual'"
          :aria-disabled="course.video.status !== 'completed'
            || course.exam.latestAttempt?.status === 'awaiting_manual'"
          @click="void startExam(course)"
        >
          {{ course.exam.latestAttempt?.status === 'awaiting_manual'
            ? elearningLabel('learner.awaitingManual', isZh)
            : course.exam.latestAttempt?.status === 'started'
              ? elearningLabel('learner.continueExam', isZh)
              : elearningLabel('learner.startExam', isZh) }}
        </button>
      </div>

      <video
        v-if="isElearningAssessmentCourse(course) && activeCourseVersionId === course.courseVersionId && playbackSrc"
        class="elearning-video"
        data-testid="elearning-learner-video"
        controls
        :src="playbackSrc"
        @loadedmetadata="tryApplyResumeCursor($event)"
        @durationchange="tryApplyResumeCursor($event)"
        @play="onPlay($event)"
        @pause="onPause($event)"
        @ended="onEnded($event)"
        @seeking="onSeeking($event)"
        @seeked="onSeeked($event)"
        @error="onPlaybackError($event)"
      >
        {{ elearningLabel('learner.videoUnsupported', isZh) }}
      </video>

      <p
        v-if="isElearningAssessmentCourse(course) && course.exam.latestAttempt
          && (course.exam.latestAttempt.status === 'graded'
            || course.exam.latestAttempt.status === 'awaiting_manual')"
        class="elearning-result"
        data-testid="elearning-latest-attempt"
      >
        {{ course.exam.latestAttempt.status === 'awaiting_manual'
          ? elearningLabel('learner.awaitingManual', isZh)
          : elearningLatestAttempt(course.exam.latestAttempt, isZh) }}
      </p>

      <form
        v-if="isElearningAssessmentCourse(course) && examCourseVersionId === course.courseVersionId && paper"
        class="elearning-exam"
        data-testid="elearning-exam-form"
        @submit.prevent="void submitExam()"
      >
        <p
          class="elearning-muted"
          data-testid="elearning-exam-answer-progress"
          role="status"
          aria-live="polite"
        >
          {{ elearningExamAnswerProgress(answeredCount, paper.questions.length, isZh) }}
        </p>
        <p
          v-if="examDeadlineAt !== null"
          class="elearning-muted"
          data-testid="elearning-exam-countdown"
          role="timer"
          aria-live="polite"
          aria-atomic="true"
          :aria-label="examCountdownLabel"
        >
          {{ examCountdownLabel }}
        </p>
        <fieldset
          v-for="question in paper.questions"
          :key="question.questionRevisionId"
          class="elearning-exam-question"
        >
          <legend>{{ question.position }}. {{ question.prompt }}</legend>
          <p class="elearning-muted">{{ elearningQuestionPoints(question.points, isZh) }}</p>
          <textarea
            v-if="question.questionType === 'short_answer'"
            class="elearning-short-answer"
            data-testid="elearning-short-answer"
            :value="shortAnswerValue(question.questionRevisionId)"
            :maxlength="ELEARNING_SHORT_ANSWER_MAX_CHARS"
            :disabled="busy || examLocked"
            @input="onShortAnswerInput($event, question.questionRevisionId)"
          />
          <template v-else>
            <label
              v-for="option in question.options"
              :key="option.id"
              class="elearning-option"
            >
              <input
                :type="question.questionType === 'multiple_choice' ? 'checkbox' : 'radio'"
                :name="`elearning-answer-${question.questionRevisionId}`"
                :value="option.id"
                :checked="isSelected(question.questionRevisionId, option.id)"
                :disabled="busy || examLocked"
                @change="onAnswerChange($event, question.questionRevisionId, option.id, question.questionType)"
              >
              <span>{{ option.text }}</span>
            </label>
          </template>
        </fieldset>
        <button
          type="submit"
          class="elearning-btn elearning-btn--primary"
          data-testid="elearning-submit-exam"
          :disabled="busy || examLocked || !examFullyAnswered"
        >
          {{ elearningLabel('learner.submitExam', isZh) }}
        </button>
      </form>

      <p
        v-if="isElearningAssessmentCourse(course) && examCourseVersionId === course.courseVersionId && examResult"
        class="elearning-result"
        data-testid="elearning-exam-result"
      >
        {{ examResult.status === 'awaiting_manual'
          ? elearningLabel('learner.awaitingManual', isZh)
          : elearningExamScore(examResult.autoScore, examResult.totalScore, examResult.passed, isZh) }}
      </p>
    </article>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useAuth } from '../composables/useAuth'
import { useLocale } from '../composables/useLocale'
import SessionOrgSwitcher from '../components/SessionOrgSwitcher.vue'
import { useElearningSessionOrg } from '../composables/useElearningSessionOrg'
import ElearningSessionOrgStaleBanner from './ElearningSessionOrgStaleBanner.vue'
import { randomUuid } from '../utils/uuid'
import { createHeartbeatPacer, queueHeartbeat } from './elearningHeartbeatPacer'
import {
  ELEARNING_WATCH_HEARTBEAT_INTERVAL_MS,
  ELEARNING_SHORT_ANSWER_MAX_CHARS,
  ElearningApiError,
  acknowledgeElearningWatchChallenge,
  elearningPlaybackSourceUrl,
  enrollElearningCourse,
  getElearningCapabilities,
  isElearningAssessmentCourse,
  isElearningContentReady,
  isElearningLearnerReady,
  issueElearningPlaybackTicket,
  listMyElearningCourses,
  sendElearningHeartbeat,
  saveElearningExamAnswers,
  startElearningExam,
  startElearningWatch,
  submitElearningExam,
  type ElearningExamSubmitResult,
  type ElearningExamAnswers,
  type ElearningLearnerAssessmentCourse,
  type ElearningLearnerCourse,
  type ElearningPlaybackTicket,
  type ElearningPublicPaper,
  type ElearningExamQuestionType,
  type ElearningWatchState,
  type ElearningWatchChallenge,
} from '../services/elearning'
import ElearningCourseScopeSection from './ElearningCourseScopeSection.vue'
import ElearningContentLearnerCourse from './ElearningContentLearnerCourse.vue'
import ElearningCreditWalletSection from './ElearningCreditWalletSection.vue'
import ElearningCertificateWalletSection from './ElearningCertificateWalletSection.vue'
import ElearningLearningProfileSection from './ElearningLearningProfileSection.vue'
import ElearningPortalHero from './ElearningPortalHero.vue'
import ElearningPracticeLearnerSection from './ElearningPracticeLearnerSection.vue'
import ElearningWatchChallengePrompt from './ElearningWatchChallengePrompt.vue'
import { isElearningPracticeReady } from '../services/elearningPractice'
import {
  elearningErrorMessage,
  elearningExamAnswerProgress,
  elearningExamCountdown,
  elearningExamScore,
  elearningFailure,
  elearningLabel,
  elearningLatestAttempt,
  elearningLearnerNoMediaSubtitle,
  elearningLearnerVideoProgressLabel,
  elearningQuestionPoints,
  formatElearningDate,
} from './elearningLabels'

const { hasPermission } = useAuth()
const { isZh } = useLocale()
const {
  draft: draftSession,
  visible: sessionOrgVisible,
  orgs: sessionOrgIds,
  selectedOrgId: sessionOrgSelectedId,
  currentOrgId: sessionOrgCurrentId,
  loading: sessionOrgLoading,
  switching: sessionOrgSwitching,
  errorMessage: sessionOrgError,
  stale: sessionOrgStale,
  changeSessionOrg,
  reloadPage: reloadSessionOrgPage,
  explainOrgContext,
} = useElearningSessionOrg()

function sessionOrgText(en: string, zh: string): string {
  return isZh.value ? zh : en
}

const courses = ref<ElearningLearnerCourse[]>([])
const loading = ref(false)
const busy = ref(false)
const scopeBusy = ref(false)
const ready = ref(false)
const assessmentReady = ref(false)
const contentEnabled = ref(false)
const enrollmentEnabled = ref(false)
const incentiveEnabled = ref(false)
const practiceEnabled = ref(false)
// F11: null until GET /api/elearning/capabilities answers, then the deployment's MEDIA
// capability under the master flag. Only a known-off answer swaps the subtitle.
const mediaEnabled = ref<boolean | null>(null)
const status = ref('')
const statusTone = ref<'info' | 'error'>('info')
const activeCourseVersionId = ref<string | null>(null)
const playbackSrc = ref('')
const examCourseVersionId = ref<string | null>(null)
const paper = ref<ElearningPublicPaper | null>(null)
const attemptId = ref<string | null>(null)
const answers = ref<ElearningExamAnswers>({})
const examResult = ref<ElearningExamSubmitResult | null>(null)
const examLocked = ref(false)
const examDeadlineAt = ref<string | null>(null)
const examRemainingMs = ref(0)
const activeChallenge = ref<ElearningWatchChallenge | null>(null)
const challengeAckPending = ref(false)

const answeredCount = computed(() => {
  if (!paper.value) return 0
  let count = 0
  for (const question of paper.value.questions) {
    if (answerHasValue(answers.value[question.questionRevisionId])) count += 1
  }
  return count
})

const examFullyAnswered = computed(() => {
  if (!paper.value || paper.value.questions.length === 0) return false
  return paper.value.questions.every(
    (question) => answerHasValue(answers.value[question.questionRevisionId]),
  )
})

const examCountdownLabel = computed(() => (
  elearningExamCountdown(examRemainingMs.value, isZh.value)
))

interface PendingBeat {
  periodic: boolean
  sampledAt: number
  playing: boolean
  positionMs: number
  sessionId: string
  epoch: number
}

interface ChallengeResumeAttempt {
  epoch: number
  sessionId: string
  video: HTMLVideoElement
}

const TICKET_RENEWAL_LEAD_MS = 30_000
const TICKET_RENEWAL_MIN_DELAY_MS = 5_000

let sessionId: string | null = null
let lastSequence = 0
let heartbeatTimer: number | null = null
let sendingHeartbeat = false
let watchStopped = false
let watchEpoch = 0
let videoNode: HTMLVideoElement | null = null
const heartbeatPacer = createHeartbeatPacer()
let pendingBeats: PendingBeat[] = []
let resumePositionMs: number | null = null
let applyingResumeSeek = false
let activeItemId: string | null = null
let ticketRenewalTimer: number | null = null
let applyingTicketRenewal = false
let ticketRenewalRestorePlaying = false
let finishingTicketRenewal = false
let viewMounted = false
let watchStartPending = false
let pendingDraft: ElearningExamAnswers | null = null
let saveWork: Promise<void> = Promise.resolve()
let examEpoch = 0
let statusSource: 'draft' | null = null
let examCountdownTimer: number | null = null
let challengeAckIdentity: { key: string; requestId: string } | null = null
let enrollmentRequestIdentity: { courseId: string; requestId: string } | null = null
let resumePlaybackAfterChallenge = false
let soughtDuringChallenge = false
let challengeResumeAttempt: ChallengeResumeAttempt | null = null

function formatError(error: unknown): string {
  if (error instanceof ElearningApiError) {
    return elearningErrorMessage(error.code, error.status, isZh.value)
  }
  return elearningFailure('request_failed', 0, isZh.value)
}

function invalidateDraftStatusOwnership(): void {
  statusSource = null
}

function writeStatus(text: string, tone: 'info' | 'error'): void {
  invalidateDraftStatusOwnership()
  statusTone.value = tone
  status.value = text
}

function clearStatus(): void {
  invalidateDraftStatusOwnership()
  statusTone.value = 'info'
  status.value = ''
}

function clearExamCountdownTimer(): void {
  if (examCountdownTimer != null) {
    window.clearInterval(examCountdownTimer)
    examCountdownTimer = null
  }
}

function clearExamDeadline(): void {
  clearExamCountdownTimer()
  examDeadlineAt.value = null
  examRemainingMs.value = 0
}

function updateExamCountdown(): void {
  if (examDeadlineAt.value === null) return
  const deadlineMs = Date.parse(examDeadlineAt.value)
  examRemainingMs.value = Number.isFinite(deadlineMs)
    ? Math.max(0, deadlineMs - Date.now())
    : 0
  if (examRemainingMs.value === 0) clearExamCountdownTimer()
}

function applyExamDeadline(deadlineAt: string | null): void {
  clearExamCountdownTimer()
  if (
    !viewMounted
    || typeof deadlineAt !== 'string'
    || !Number.isFinite(Date.parse(deadlineAt))
  ) {
    examDeadlineAt.value = null
    examRemainingMs.value = 0
    return
  }
  examDeadlineAt.value = deadlineAt
  updateExamCountdown()
  if (examRemainingMs.value === 0) return
  examCountdownTimer = window.setInterval(updateExamCountdown, 1000)
}

function bindVideo(event: Event): HTMLVideoElement | null {
  if (event.currentTarget instanceof HTMLVideoElement) {
    videoNode = event.currentTarget
  }
  return videoNode
}

function clearHeartbeatTimer(): void {
  if (heartbeatTimer != null) {
    window.clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
}

function clearTicketRenewalTimer(): void {
  if (ticketRenewalTimer != null) {
    window.clearTimeout(ticketRenewalTimer)
    ticketRenewalTimer = null
  }
}

function startHeartbeatTimer(): void {
  if (heartbeatTimer != null || watchStopped || !sessionId || activeChallenge.value) return
  heartbeatTimer = window.setInterval(() => {
    if (!videoNode?.seeking) enqueueBeat('tick')
  }, ELEARNING_WATCH_HEARTBEAT_INTERVAL_MS)
}

function stopWatchSession(): void {
  watchStopped = true
  watchEpoch += 1
  clearHeartbeatTimer()
  clearTicketRenewalTimer()
  pendingBeats = []
  heartbeatPacer.reset()
  resumePositionMs = null
  applyingResumeSeek = false
  applyingTicketRenewal = false
  ticketRenewalRestorePlaying = false
  finishingTicketRenewal = false
  activeItemId = null
  activeChallenge.value = null
  challengeAckPending.value = false
  challengeAckIdentity = null
  resumePlaybackAfterChallenge = false
  soughtDuringChallenge = false
}

function applyWatchChallenge(challenge: ElearningWatchChallenge | null | undefined): void {
  activeChallenge.value = challenge ?? null
  if (!challenge) return
  clearHeartbeatTimer()
  pendingBeats = []
  heartbeatPacer.reset()
  if (videoNode && !videoNode.paused) {
    resumePlaybackAfterChallenge = true
    videoNode.pause()
  }
}

function watchChallengeRequestId(
  session: string,
  challengeId: string,
  selections: readonly [string, string],
): string {
  const key = `${session}\n${challengeId}\n${selections[0]}\n${selections[1]}`
  if (challengeAckIdentity?.key === key) return challengeAckIdentity.requestId
  const requestId = randomUuid()
  challengeAckIdentity = { key, requestId }
  return requestId
}

async function resumePlaybackAfterWatchChallenge(
  shouldResume: boolean,
  expectedEpoch: number,
  expectedSession: string,
): Promise<'acknowledged' | 'manual' | 'resumed' | 'stale'> {
  const video = videoNode
  if (!shouldResume || !video || video.ended) return 'acknowledged'
  if (
    watchStopped
    || watchEpoch !== expectedEpoch
    || sessionId !== expectedSession
  ) return 'stale'
  const attempt: ChallengeResumeAttempt = {
    epoch: expectedEpoch,
    sessionId: expectedSession,
    video,
  }
  challengeResumeAttempt = attempt
  try {
    await video.play()
    if (
      challengeResumeAttempt !== attempt
      || watchStopped
      || watchEpoch !== attempt.epoch
      || sessionId !== attempt.sessionId
      || videoNode !== attempt.video
    ) {
      if (challengeResumeAttempt === attempt) challengeResumeAttempt = null
      return 'stale'
    }
    challengeResumeAttempt = null
    if (video.paused) return 'manual'
    startHeartbeatTimer()
    enqueueBeat('play')
    return 'resumed'
  } catch {
    const stale = (
      challengeResumeAttempt !== attempt
      || watchStopped
      || watchEpoch !== attempt.epoch
      || sessionId !== attempt.sessionId
      || videoNode !== attempt.video
    )
    if (challengeResumeAttempt === attempt) challengeResumeAttempt = null
    return stale ? 'stale' : 'manual'
  }
}

async function confirmWatchChallenge(selections: [string, string]): Promise<void> {
  const challenge = activeChallenge.value
  const currentSession = sessionId
  if (!challenge || !currentSession || challengeAckPending.value || watchStopped) return
  challengeAckPending.value = true
  const epoch = watchEpoch
  try {
    const result = await acknowledgeElearningWatchChallenge(
      currentSession,
      challenge.challengeId,
      watchChallengeRequestId(currentSession, challenge.challengeId, selections),
      selections,
      draftSession.fetch,
    )
    if (!draftSession.isCurrent()) return
    if (watchStopped || epoch !== watchEpoch || sessionId !== currentSession) return
    challengeAckIdentity = null
    const shouldResume = resumePlaybackAfterChallenge
    resumePlaybackAfterChallenge = false
    lastSequence = result.lastSequence
    if (activeCourseVersionId.value) {
      applyServerWatchProgress(activeCourseVersionId.value, result)
    }
    applyWatchChallenge(result.challenge)
    if (result.status === 'completed') {
      stopWatchSession()
      await refreshCourses()
    } else {
      if (!activeChallenge.value && soughtDuringChallenge) {
        soughtDuringChallenge = false
        enqueueBeat('stop')
      }
      const resumeStatus = await resumePlaybackAfterWatchChallenge(
        shouldResume && result.challenge === null,
        epoch,
        currentSession,
      )
      if (resumeStatus === 'stale' || !draftSession.isCurrent()) return
      writeStatus(
        elearningLabel(
          resumeStatus === 'resumed'
            ? 'learner.challengePlaybackResumed'
            : resumeStatus === 'manual'
              ? 'learner.challengeResumeManual'
              : 'learner.challengeAcknowledged',
          isZh.value,
        ),
        'info',
      )
    }
  } catch (error) {
    if (!draftSession.isCurrent()) return
    if (!watchStopped && epoch === watchEpoch && sessionId === currentSession) {
      writeStatus(formatError(error), 'error')
    }
  } finally {
    if (epoch === watchEpoch) challengeAckPending.value = false
  }
}

function ticketRenewalDelayMs(expiresAt: string, ttlSeconds: number, nowMs = Date.now()): number {
  const ttlMs = Math.max(1, ttlSeconds) * 1000
  const parsedExpiryMs = Date.parse(expiresAt)
  const leadMs = Math.min(TICKET_RENEWAL_LEAD_MS, Math.floor(ttlMs / 2))
  const localExpiryMs = nowMs + ttlMs
  const serverExpiryMs = Number.isFinite(parsedExpiryMs) ? parsedExpiryMs : localExpiryMs
  const safeExpiryMs = Math.min(serverExpiryMs, localExpiryMs)
  return Math.max(TICKET_RENEWAL_MIN_DELAY_MS, safeExpiryMs - nowMs - leadMs)
}

function isUsablePlaybackTicket(
  ticket: ElearningPlaybackTicket,
  itemId: string,
  nowMs = Date.now(),
): boolean {
  if (ticket.itemId !== itemId) return false
  const ttlMs = ticket.ttlSeconds * 1000
  if (!Number.isFinite(ttlMs) || ttlMs <= TICKET_RENEWAL_MIN_DELAY_MS) return false
  const parsedExpiryMs = Date.parse(ticket.expiresAt)
  if (!Number.isFinite(parsedExpiryMs)) return false
  return parsedExpiryMs - nowMs > TICKET_RENEWAL_MIN_DELAY_MS
}

function ownsPendingWatchStart(epoch: number, courseVersionId: string): boolean {
  return viewMounted && epoch === watchEpoch && activeCourseVersionId.value === courseVersionId
}

function isCurrentPlaybackContext(
  epoch: number,
  courseVersionId: string | null,
  itemId: string | null,
): boolean {
  return (
    viewMounted
    && !watchStopped
    && epoch === watchEpoch
    && courseVersionId != null
    && itemId != null
    && activeCourseVersionId.value === courseVersionId
    && activeItemId === itemId
  )
}

function rejectPlaybackTicket(): void {
  writeStatus(formatError(null), 'error')
  stopWatchSession()
}

function schedulePlaybackTicketRenewal(expiresAt: string, ttlSeconds: number): void {
  clearTicketRenewalTimer()
  if (!viewMounted || watchStopped || !activeItemId) return
  const epoch = watchEpoch
  const courseVersionId = activeCourseVersionId.value
  const itemId = activeItemId
  ticketRenewalTimer = window.setTimeout(() => {
    ticketRenewalTimer = null
    void renewPlaybackTicket(epoch, courseVersionId, itemId)
  }, ticketRenewalDelayMs(expiresAt, ttlSeconds))
}

function isPlaybackIntendedPlaying(video: HTMLVideoElement | null): boolean {
  if (heartbeatTimer != null) return true
  if (!video) return false
  return !video.paused && !video.ended
}

function applyRenewedPlaybackTicket(token: string): void {
  ticketRenewalRestorePlaying = isPlaybackIntendedPlaying(videoNode)
  if (videoNode && Number.isFinite(videoNode.currentTime)) {
    resumePositionMs = positionMs()
  }
  applyingTicketRenewal = true
  finishingTicketRenewal = false
  clearHeartbeatTimer()
  playbackSrc.value = elearningPlaybackSourceUrl(token)
}

function finishTicketRenewalRestore(video: HTMLVideoElement): void {
  if (!applyingTicketRenewal || finishingTicketRenewal) return
  if (resumePositionMs != null || applyingResumeSeek) return
  finishingTicketRenewal = true
  void settleTicketRenewalRestore(video)
}

async function settleTicketRenewalRestore(video: HTMLVideoElement): Promise<void> {
  const epoch = watchEpoch
  const shouldPlay = ticketRenewalRestorePlaying
  ticketRenewalRestorePlaying = false
  try {
    if (shouldPlay && viewMounted && !watchStopped && epoch === watchEpoch) {
      try {
        await video.play()
        if (viewMounted && epoch === watchEpoch && !watchStopped && sessionId) {
          startHeartbeatTimer()
        }
      } catch {
        /* autoplay/play rejection must not claim playing credit */
      }
    }
  } finally {
    if (epoch === watchEpoch) {
      applyingTicketRenewal = false
      finishingTicketRenewal = false
    }
  }
}

async function renewPlaybackTicket(
  epoch: number,
  courseVersionId: string | null,
  itemId: string | null,
): Promise<void> {
  if (!isCurrentPlaybackContext(epoch, courseVersionId, itemId) || !itemId) return
  try {
    const ticket = await issueElearningPlaybackTicket(itemId, draftSession.fetch)
    if (!draftSession.isCurrent()) return
    if (!isCurrentPlaybackContext(epoch, courseVersionId, itemId)) return
    if (!isUsablePlaybackTicket(ticket, itemId)) {
      rejectPlaybackTicket()
      return
    }
    applyRenewedPlaybackTicket(ticket.token)
    schedulePlaybackTicketRenewal(ticket.expiresAt, ticket.ttlSeconds)
  } catch (error) {
    if (!draftSession.isCurrent()) return
    if (!isCurrentPlaybackContext(epoch, courseVersionId, itemId)) return
    writeStatus(formatError(error), 'error')
    stopWatchSession()
  }
}

function applyServerWatchProgress(
  courseVersionId: string,
  watch: Pick<ElearningWatchState, 'status' | 'effectiveMs' | 'maxPositionMs'>,
): void {
  courses.value = courses.value.map((course) => {
    if (course.courseVersionId !== courseVersionId || !isElearningAssessmentCourse(course)) return course
    return {
      ...course,
      video: {
        ...course.video,
        status: watch.status,
        effectiveMs: watch.effectiveMs,
        maxPositionMs: watch.maxPositionMs,
      },
    }
  })
}

function applyResumeCursor(video: HTMLVideoElement): void {
  if (resumePositionMs == null) return
  const durationSec = video.duration
  if (!Number.isFinite(durationSec) || durationSec <= 0) return
  const targetSec = Math.max(0, Math.min(resumePositionMs / 1000, durationSec))
  resumePositionMs = null
  const currentSec = Number.isFinite(video.currentTime) ? video.currentTime : 0
  if (Math.abs(currentSec - targetSec) < 0.001) return
  applyingResumeSeek = true
  video.currentTime = targetSec
}

function releaseResumeSeek(): void {
  applyingResumeSeek = false
}

function positionMs(): number {
  const video = videoNode
  if (!video || !Number.isFinite(video.currentTime)) return 0
  return Math.max(0, Math.round(video.currentTime * 1000))
}

function isNaturalVideoEnd(video: HTMLVideoElement | null): boolean {
  if (!video) return false
  if (video.ended) return true
  const duration = video.duration
  const currentTime = video.currentTime
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(currentTime)) return false
  return currentTime >= duration
}

async function ensureV01Ready(): Promise<void> {
  const capabilities = await getElearningCapabilities(draftSession.fetch)
  if (!draftSession.isCurrent()) return
  assessmentReady.value = isElearningLearnerReady(capabilities)
  contentEnabled.value = isElearningContentReady(capabilities)
  enrollmentEnabled.value = capabilities.enabled === true
    && capabilities.capabilities.content === true
    && capabilities.capabilities.enrollment === true
  incentiveEnabled.value = capabilities.enabled === true
    && capabilities.capabilities.incentive === true
  practiceEnabled.value = isElearningPracticeReady(capabilities)
  if (
    !assessmentReady.value
    && !contentEnabled.value
    && !incentiveEnabled.value
    && !practiceEnabled.value
  ) {
    throw new ElearningApiError('feature_disabled', 404)
  }
  mediaEnabled.value = capabilities.enabled === true && capabilities.capabilities.media === true
  ready.value = assessmentReady.value || contentEnabled.value
}

function courseNeedsEnrollment(course: ElearningLearnerCourse): boolean {
  return enrollmentEnabled.value
    && course.access.kind === 'visibility'
    && course.enrollment === null
}

function canUseCourse(course: ElearningLearnerCourse): boolean {
  return !courseNeedsEnrollment(course)
}

function enrollmentRequestId(courseId: string): string {
  if (enrollmentRequestIdentity?.courseId === courseId) {
    return enrollmentRequestIdentity.requestId
  }
  const requestId = randomUuid()
  enrollmentRequestIdentity = { courseId, requestId }
  return requestId
}

async function enrollAndStart(course: ElearningLearnerCourse): Promise<void> {
  if (!ready.value || !viewMounted || busy.value || !courseNeedsEnrollment(course)) return
  busy.value = true
  clearStatus()
  let assessmentToStart: ElearningLearnerAssessmentCourse | null = null
  try {
    const requestId = enrollmentRequestId(course.courseId)
    await enrollElearningCourse(course.courseId, requestId, draftSession.fetch)
    if (!draftSession.isCurrent()) return
    enrollmentRequestIdentity = null
    await refreshCourses()
    if (!draftSession.isCurrent()) return
    const refreshed = courses.value.find((candidate) => (
      candidate.courseId === course.courseId
      && candidate.courseVersionId === course.courseVersionId
    ))
    if (refreshed && isElearningAssessmentCourse(refreshed)) assessmentToStart = refreshed
    writeStatus(elearningLabel('learner.enrolledContinue', isZh.value), 'info')
  } catch (error) {
    if (!draftSession.isCurrent()) return
    writeStatus(formatError(error), 'error')
  } finally {
    busy.value = false
  }
  if (assessmentToStart) await startWatch(assessmentToStart)
}

let courseReadEpoch = 0

async function refreshCourses(): Promise<void> {
  if (!ready.value || !draftSession.isCurrent()) return
  const epoch = ++courseReadEpoch
  const result = await listMyElearningCourses(draftSession.fetch)
  if (!draftSession.isCurrent() || epoch !== courseReadEpoch) return
  for (const course of result.courses) {
    if (!isElearningAssessmentCourse(course)) continue
    const latest = course.exam.latestAttempt
    if (latest?.status === 'graded' && latest.attemptId === examResult.value?.attemptId
      && (examResult.value.status === 'awaiting_manual' || latest.earnedScore !== undefined)) {
      examResult.value = null
    }
  }
  courses.value = assessmentReady.value
    ? result.courses
    : result.courses.filter((course) => !isElearningAssessmentCourse(course))
}

async function onContentCompleted(): Promise<void> {
  try {
    await refreshCourses()
  } catch (error) {
    if (!draftSession.isCurrent()) return
    writeStatus(formatError(error), 'error')
  }
}

function enqueueBeat(event: 'play' | 'tick' | 'stop'): void {
  if (watchStopped || !sessionId || applyingTicketRenewal || activeChallenge.value) return
  queueHeartbeat(pendingBeats, {
    periodic: event === 'tick',
    sampledAt: performance.now(),
    playing: event !== 'stop',
    positionMs: positionMs(),
    sessionId,
    epoch: watchEpoch,
  })
  void flushHeartbeatQueue()
}

async function flushHeartbeatQueue(): Promise<void> {
  if (sendingHeartbeat) return
  sendingHeartbeat = true
  const drainEpoch = watchEpoch
  try {
    while (pendingBeats.length > 0) {
      const beat = pendingBeats[0]
      if (!beat) break
      if (watchStopped || !sessionId || beat.sessionId !== sessionId || beat.epoch !== watchEpoch) {
        pendingBeats.shift()
        continue
      }
      if (heartbeatPacer.defer(beat, flushHeartbeatQueue)) return
      pendingBeats.shift()
      const epoch = watchEpoch
      const currentSession = sessionId
      const result = await sendElearningHeartbeat(currentSession, {
        sequence: lastSequence + 1,
        positionMs: beat.positionMs,
        playing: beat.playing,
      }, draftSession.fetch)
      if (!draftSession.isCurrent()) return
      if (watchStopped || epoch !== watchEpoch || sessionId !== currentSession) {
        break
      }
      lastSequence = result.lastSequence
      heartbeatPacer.confirm(beat.sampledAt, result.lastClientPositionMs)
      if (activeCourseVersionId.value) {
        applyServerWatchProgress(activeCourseVersionId.value, result)
      }
      applyWatchChallenge(result.challenge)
      if (result.status === 'completed') {
        stopWatchSession()
        await refreshCourses()
        break
      }
    }
  } catch (error) {
    if (!draftSession.isCurrent()) return
    if (drainEpoch === watchEpoch) {
      writeStatus(formatError(error), 'error')
      stopWatchSession()
    }
  } finally {
    sendingHeartbeat = false
  }
  if (pendingBeats.length > 0 && !watchStopped && sessionId) {
    void flushHeartbeatQueue()
  }
}

function tryApplyResumeCursor(event: Event): void {
  const video = bindVideo(event)
  if (video) applyResumeCursor(video)
  if (video && applyingTicketRenewal) finishTicketRenewalRestore(video)
}

function onPlay(event: Event): void {
  const video = bindVideo(event)
  if (applyingTicketRenewal) return
  if (challengeResumeAttempt?.video === video) return
  if (activeChallenge.value) {
    if (video && !video.paused) video.pause()
    return
  }
  releaseResumeSeek()
  if (!sessionId || watchStopped) return
  startHeartbeatTimer()
  enqueueBeat('play')
}

function onPause(event: Event): void {
  const video = bindVideo(event)
  if (applyingTicketRenewal || applyingResumeSeek) return
  clearHeartbeatTimer()
  if (!sessionId || watchStopped) return
  if (activeChallenge.value) return
  if (isNaturalVideoEnd(video)) return
  enqueueBeat('stop')
}

function onEnded(event: Event): void {
  bindVideo(event)
  if (applyingTicketRenewal || applyingResumeSeek) return
  clearHeartbeatTimer()
  enqueueBeat('play')
}

function onSeeking(event: Event): void {
  bindVideo(event)
  if (applyingTicketRenewal || applyingResumeSeek) return
  clearHeartbeatTimer()
  if (!sessionId || watchStopped) return
  if (activeChallenge.value) {
    soughtDuringChallenge = true
    return
  }
  enqueueBeat('stop')
}

function onSeeked(event: Event): void {
  const video = bindVideo(event)
  if (applyingResumeSeek) {
    releaseResumeSeek()
    if (applyingTicketRenewal && video) finishTicketRenewalRestore(video)
    return
  }
  if (applyingTicketRenewal) {
    if (video) finishTicketRenewalRestore(video)
    return
  }
  if (!sessionId || watchStopped || !video || video.paused || video.ended) return
  startHeartbeatTimer()
}

function onPlaybackError(event: Event): void {
  bindVideo(event)
  if (!applyingTicketRenewal) return
  writeStatus(formatError(null), 'error')
  stopWatchSession()
  playbackSrc.value = ''
  sessionId = null
  videoNode = null
}

function isSelected(questionRevisionId: string, optionId: string): boolean {
  const answer = answers.value[questionRevisionId]
  return Array.isArray(answer) && answer.includes(optionId)
}

function answerHasValue(answer: string[] | string | undefined): boolean {
  return typeof answer === 'string' ? answer.trim().length > 0 : (answer?.length ?? 0) > 0
}

function shortAnswerValue(questionRevisionId: string): string {
  const answer = answers.value[questionRevisionId]
  return typeof answer === 'string' ? answer : ''
}

function canonicalDraft(): ElearningExamAnswers {
  const payload: ElearningExamAnswers = {}
  if (!paper.value) return payload
  for (const question of paper.value.questions) {
    const answer = answers.value[question.questionRevisionId]
    payload[question.questionRevisionId] = question.questionType === 'short_answer'
      ? typeof answer === 'string' ? answer : ''
      : Array.isArray(answer) ? [...answer] : []
  }
  return payload
}

function ownsDraftSave(attempt: string, epoch: number): boolean {
  return epoch === examEpoch && attemptId.value === attempt
}

function isAttemptExpired(error: unknown): error is ElearningApiError {
  return error instanceof ElearningApiError && error.code === 'attempt_expired'
}

async function handleAttemptExpired(
  error: unknown,
  options: {
    expectedAttempt?: string
    expectedEpoch?: number
    lockActiveAttempt: boolean
    refresh: boolean
  },
): Promise<boolean> {
  if (!isAttemptExpired(error)) return false
  if (
    options.expectedAttempt !== undefined
    && options.expectedEpoch !== undefined
    && !ownsDraftSave(options.expectedAttempt, options.expectedEpoch)
  ) {
    return false
  }
  if (options.lockActiveAttempt) {
    pendingDraft = null
    examLocked.value = true
    examEpoch += 1
    clearExamDeadline()
  }
  statusSource = null
  statusTone.value = 'error'
  status.value = elearningLabel('learner.examExpired', isZh.value)
  if (options.refresh && ready.value && viewMounted) {
    try {
      await refreshCourses()
    } catch {
      /* Preserve the authoritative expiry message if the follow-up refresh fails. */
    }
  }
  return true
}

function applyDraftSaveFailure(error: unknown, attempt: string, epoch: number): void {
  if (examLocked.value || !ownsDraftSave(attempt, epoch)) return
  statusTone.value = 'error'
  status.value = formatError(error)
  statusSource = 'draft'
}

function clearOwnedDraftSaveError(attempt?: string, epoch?: number): void {
  if (statusSource !== 'draft') return
  if (attempt !== undefined && epoch !== undefined && !ownsDraftSave(attempt, epoch)) return
  statusSource = null
  statusTone.value = 'info'
  status.value = ''
}

async function runPendingDraftSave(): Promise<void> {
  while (pendingDraft && attemptId.value) {
    if (!draftSession.isCurrent()) return
    const payload = pendingDraft
    pendingDraft = null
    const currentAttempt = attemptId.value
    const epoch = examEpoch
    try {
      const result = await saveElearningExamAnswers(currentAttempt, payload, draftSession.fetch)
      if (!draftSession.isCurrent()) return
      if (ownsDraftSave(currentAttempt, epoch)) applyExamDeadline(result.deadlineAt)
      clearOwnedDraftSaveError(currentAttempt, epoch)
    } catch (error) {
      if (!draftSession.isCurrent()) return
      if (await handleAttemptExpired(error, {
        expectedAttempt: currentAttempt,
        expectedEpoch: epoch,
        lockActiveAttempt: true,
        refresh: true,
      })) return
      applyDraftSaveFailure(error, currentAttempt, epoch)
      if (pendingDraft === null) return
    }
  }
}

function queueDraftSave(): void {
  if (examLocked.value || !attemptId.value || !paper.value || !draftSession.isCurrent()) return
  pendingDraft = canonicalDraft()
  saveWork = saveWork.then(runPendingDraftSave, runPendingDraftSave)
}

async function awaitExamDraftSaves(): Promise<void> {
  let current = saveWork
  await current
  while (saveWork !== current) {
    current = saveWork
    await current
  }
}

function onAnswerChange(
  event: Event,
  questionRevisionId: string,
  optionId: string,
  questionType: ElearningExamQuestionType,
): void {
  if (examLocked.value || questionType === 'short_answer') return
  const checked = event.target instanceof HTMLInputElement ? event.target.checked : false
  const stored = answers.value[questionRevisionId]
  const current = Array.isArray(stored) ? stored : []
  if (questionType === 'multiple_choice') {
    answers.value = {
      ...answers.value,
      [questionRevisionId]: checked
        ? [...current.filter((id) => id !== optionId), optionId]
        : current.filter((id) => id !== optionId),
    }
  } else {
    answers.value = {
      ...answers.value,
      [questionRevisionId]: checked ? [optionId] : [],
    }
  }
  queueDraftSave()
}

function onShortAnswerInput(event: Event, questionRevisionId: string): void {
  if (examLocked.value) return
  const value = event.target instanceof HTMLTextAreaElement ? event.target.value : ''
  answers.value = {
    ...answers.value,
    [questionRevisionId]: value.slice(0, ELEARNING_SHORT_ANSWER_MAX_CHARS),
  }
  queueDraftSave()
}

async function startWatch(course: ElearningLearnerAssessmentCourse): Promise<void> {
  if (!ready.value || !viewMounted) return
  if (busy.value && !watchStartPending) return
  busy.value = true
  watchStartPending = true
  clearStatus()
  stopWatchSession()
  sessionId = null
  videoNode = null
  playbackSrc.value = ''
  activeCourseVersionId.value = course.courseVersionId
  const epoch = watchEpoch
  const courseVersionId = course.courseVersionId
  const itemId = course.video.itemId
  try {
    const watch = await startElearningWatch(itemId, draftSession.fetch)
    if (!draftSession.isCurrent()) return
    if (!ownsPendingWatchStart(epoch, courseVersionId)) return
    const ticket = await issueElearningPlaybackTicket(itemId, draftSession.fetch)
    if (!draftSession.isCurrent()) return
    if (!ownsPendingWatchStart(epoch, courseVersionId)) return
    if (!isUsablePlaybackTicket(ticket, itemId)) {
      writeStatus(formatError(null), 'error')
      return
    }
    lastSequence = watch.lastSequence
    sessionId = watch.sessionId
    watchStopped = false
    activeItemId = itemId
    applyServerWatchProgress(courseVersionId, watch)
    applyWatchChallenge(watch.challenge)
    resumePositionMs = watch.status === 'in_progress' ? watch.maxPositionMs : null
    playbackSrc.value = elearningPlaybackSourceUrl(ticket.token)
    schedulePlaybackTicketRenewal(ticket.expiresAt, ticket.ttlSeconds)
    if (watch.status === 'completed' && ownsPendingWatchStart(epoch, courseVersionId)) {
      await refreshCourses()
    }
  } catch (error) {
    if (!draftSession.isCurrent()) return
    if (!ownsPendingWatchStart(epoch, courseVersionId)) return
    writeStatus(formatError(error), 'error')
  } finally {
    if (epoch === watchEpoch) {
      busy.value = false
      watchStartPending = false
    }
  }
}

async function startExam(course: ElearningLearnerAssessmentCourse): Promise<void> {
  if (
    busy.value
    || !ready.value
    || course.video.status !== 'completed'
    || course.exam.latestAttempt?.status === 'awaiting_manual'
  ) return
  const epochBeforeDraftDrain = examEpoch
  busy.value = true
  try {
    await awaitExamDraftSaves()
    if (examEpoch !== epochBeforeDraftDrain || statusSource === 'draft' || !draftSession.isCurrent()) return
    clearStatus()
    pendingDraft = null
    examEpoch += 1
    const result = await startElearningExam(course.exam.itemId, draftSession.fetch)
    if (!draftSession.isCurrent()) return
    clearExamDeadline()
    examCourseVersionId.value = course.courseVersionId
    paper.value = result.paper
    attemptId.value = result.attemptId
    examResult.value = null
    examLocked.value = false
    applyExamDeadline(result.deadlineAt)
    answers.value = Object.fromEntries(
      result.paper.questions.map((question) => [
        question.questionRevisionId,
        typeof result.answers[question.questionRevisionId] === 'string'
          ? result.answers[question.questionRevisionId]
          : [...(result.answers[question.questionRevisionId] ?? [])],
      ]),
    )
  } catch (error) {
    if (!draftSession.isCurrent()) return
    const currentAttempt = attemptId.value
    const locksCurrentAttempt = currentAttempt !== null
      && examCourseVersionId.value === course.courseVersionId
    if (await handleAttemptExpired(error, {
      ...(locksCurrentAttempt
        ? { expectedAttempt: currentAttempt, expectedEpoch: examEpoch }
        : {}),
      lockActiveAttempt: locksCurrentAttempt,
      refresh: locksCurrentAttempt || course.exam.latestAttempt !== null,
    })) return
    writeStatus(formatError(error), 'error')
  } finally {
    busy.value = false
  }
}

async function submitExam(): Promise<void> {
  if (busy.value || !ready.value || !attemptId.value || !paper.value || !draftSession.isCurrent()) return
  if (!examFullyAnswered.value) return
  const currentAttempt = attemptId.value
  const currentEpoch = examEpoch
  examLocked.value = true
  busy.value = true
  try {
    await awaitExamDraftSaves()
    if (attemptId.value !== currentAttempt || examEpoch !== currentEpoch || !draftSession.isCurrent()) return
    const payload = canonicalDraft()
    const result = await submitElearningExam(currentAttempt, payload, draftSession.fetch)
    if (!draftSession.isCurrent()) return
    examResult.value = result
    examEpoch += 1
    clearExamDeadline()
    paper.value = null
    pendingDraft = null
    clearOwnedDraftSaveError()
    await refreshCourses()
  } catch (error) {
    if (!draftSession.isCurrent()) return
    if (await handleAttemptExpired(error, {
      expectedAttempt: currentAttempt,
      expectedEpoch: currentEpoch,
      lockActiveAttempt: true,
      refresh: true,
    })) return
    examLocked.value = false
    writeStatus(formatError(error), 'error')
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  viewMounted = true
  loading.value = true
  void ensureV01Ready()
    .then(() => refreshCourses())
    .catch((error) => {
      if (!draftSession.isCurrent()) return
      writeStatus(formatError(error), 'error')
    })
    .finally(() => {
      loading.value = false
    })
})

onUnmounted(() => {
  viewMounted = false
  clearExamCountdownTimer()
  stopWatchSession()
})
</script>

<style scoped>
.elearning-learner {
  width: min(880px, 100%);
  margin: 0 auto;
  padding: 16px;
  display: grid;
  gap: 16px;
  color: #123154;
}

.elearning-learner__header h1,
.elearning-course h2 {
  margin: 0 0 6px;
}

.elearning-course,
.elearning-exam,
.elearning-exam-question {
  display: grid;
  gap: 10px;
  border: 1px solid #dfe7f4;
  border-radius: 10px;
  padding: 12px;
  background: #fff;
}

.elearning-meta {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 8px;
  margin: 0;
}

.elearning-meta dt {
  color: #5f7088;
  font-size: 0.8rem;
}

.elearning-meta dd {
  margin: 0;
}

.elearning-course__actions,
.elearning-option {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.elearning-short-answer {
  width: 100%;
  min-height: 120px;
  resize: vertical;
  box-sizing: border-box;
}

.elearning-video {
  width: 100%;
  max-height: 360px;
  background: #0f172a;
}

.elearning-btn {
  border: 0;
  border-radius: 8px;
  padding: 8px 12px;
  font: inherit;
  cursor: pointer;
}

.elearning-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.elearning-btn--primary {
  background: #2563eb;
  color: #fff;
}

.elearning-btn--secondary {
  background: #eef3fb;
  color: #123154;
}

.elearning-muted {
  color: #5f7088;
  font-size: 0.9rem;
}

.elearning-status {
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: #eef7ff;
}

.elearning-status--error {
  background: #fdecec;
  color: #9b1c1c;
}

.elearning-result {
  margin: 0;
  font-weight: 600;
}

@media (max-width: 640px) {
  .elearning-learner {
    padding: 12px;
  }

  .elearning-course__actions {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
