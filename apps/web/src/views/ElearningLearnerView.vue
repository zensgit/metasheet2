<template>
  <ElearningSessionOrgStaleBanner
    v-if="sessionOrgStale"
    :is-zh="isZh"
    @reload="reloadSessionOrgPage"
  />
  <dialog
    v-if="destination && pageCourse"
    v-show="!sessionOrgStale"
    :inert="sessionOrgStale || undefined"
    :aria-hidden="sessionOrgStale || undefined"
    ref="page"
    class="assessment-page"
    :data-testid="destination.view === 'exam' ? 'elearning-exam-page' : undefined"
    :data-version="pageCourse.courseVersionId"
    aria-labelledby="assessment-heading"
    @cancel.prevent="void leavePage()"
  >
    <header class="assessment-header">
      <button type="button" data-testid="elearning-back-to-course" :disabled="busy" @click="void leavePage()">
        ‹ {{ sessionOrgText('Back to course', '返回课程') }}
      </button>
      <h1 id="assessment-heading" tabindex="-1">
        {{ destination.view === 'exam' ? sessionOrgText('Course exam', '课程考试') : sessionOrgText('Exam result', '考试成绩') }}
      </h1>
      <span>{{ pageCourse.title }}</span>
    </header>
    <p v-if="status" class="elearning-status elearning-status--error" data-testid="elearning-learner-status" role="alert">
      {{ explainOrgContext(status) }}
    </p>
    <ElearningExamPage
      v-if="destination.view === 'exam' && examCourseVersionId === pageCourse.courseVersionId && paper"
      :key="attemptId ?? undefined"
      :questions="paper.questions"
      :answers="answers"
      :completed="answeredQuestions"
      :countdown="examDeadlineAt ? examCountdownLabel : ''"
      :busy="busy"
      :locked="examLocked"
      :is-zh="isZh"
      @select="onAnswerChange"
      @write="onShortAnswerInput"
      @submit="void submitExam()"
    />
    <ElearningResultPage
      v-else-if="pageResult"
      :title="pageCourse.title"
      :result="pageResult"
      :attempts-remaining="resultAttemptsRemaining"
      :busy="busy"
      :is-zh="isZh"
      @refresh="void refreshResult()"
      @retake="void retakeFromResult()"
      @back="void leavePage()"
    />
    <div v-else class="resume-exam">
      <h2>{{ pageCourse.title }}</h2>
      <button
        v-if="pageCourse.exam.latestAttempt?.status === 'started' && canUseCourse(pageCourse)"
        type="button"
        class="elearning-btn elearning-btn--primary"
        data-testid="elearning-resume"
        :disabled="busy"
        @click="void startExam(pageCourse)"
      >{{ elearningLabel('learner.continueExam', isZh) }}</button>
      <p v-else>{{ sessionOrgText('Return to the course to check your exam status.', '请返回课程查看考试状态。') }}</p>
    </div>
  </dialog>
  <section
    v-show="!sessionOrgStale && (!destination || !pageCourse)"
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
    <ElearningCertificateWalletSection v-if="incentiveEnabled" :key="`certificates-${completedRevision}`" />
    <ElearningLearningProfileSection v-if="incentiveEnabled" :key="`archive-${completedRevision}`" />

    <ElearningPracticeLearnerSection v-if="practiceEnabled" />

    <ElearningWatchChallengePrompt
      v-if="activeChallenge"
      :challenge="activeChallenge"
      :busy="challengeAckPending"
      @confirm="confirmWatchChallenge"
    />

    <p
      v-if="status && !pageCourse && !startErrorVersion"
      class="elearning-status"
      :class="{ 'elearning-status--error': statusTone === 'error' }"
      data-testid="elearning-learner-status"
      role="status"
      aria-live="polite"
    >
      {{ explainOrgContext(status) }}
    </p>

    <nav v-if="courseOffset || moreCourses" class="course-pages" :aria-label="sessionOrgText('Course pages', '课程分页')">
      <button
        type="button" data-testid="courses-previous" :disabled="busy || loading || !!activeChallenge || !courseOffset"
        @click="changeCoursePage(-1)">{{ sessionOrgText('Previous page', '上一页') }}</button>
      <span aria-live="polite">{{ sessionOrgText(`Page ${coursePage}`, `第 ${coursePage} 页`) }}</span>
      <button
        type="button" data-testid="courses-next" :disabled="busy || loading || !!activeChallenge || !moreCourses"
        @click="changeCoursePage(1)">{{ sessionOrgText('Next page', '下一页') }}</button>
    </nav>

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
        <div
          v-if="isElearningAssessmentCourse(course) && canUseCourse(course)
            && course.exam.attemptsRemaining !== undefined && course.video.status === 'completed'
            && !canResumeExam(course) && !course.completed && !awaitingAttemptCount(course) && resultFor(course)?.status !== 'awaiting_manual'"
        >
          <dt>{{ sessionOrgText('Attempts remaining', '剩余考试次数') }}</dt>
          <dd data-testid="elearning-attempts-remaining">
            {{ noAttemptsLeft(course) ? sessionOrgText('No exam attempts currently available', '当前无可用考试次数') : course.exam.attemptsRemaining }}
          </dd>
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
          v-if="!noAttemptsLeft(course) && !awaitingAttemptCount(course)"
          class="elearning-btn"
          :class="course.video.status === 'completed' ? 'elearning-btn--primary' : 'elearning-btn--secondary'"
          data-testid="elearning-start-exam"
          :disabled="busy
            || course.video.status !== 'completed'
            || resultFor(course)?.status === 'awaiting_manual'"
          :aria-disabled="course.video.status !== 'completed'
            || resultFor(course)?.status === 'awaiting_manual'"
          @click="void startExam(course)"
        >
          {{ starting === course.courseVersionId ? sessionOrgText('Opening exam…', '正在进入考试…')
            : resultFor(course)?.status === 'awaiting_manual'
            ? elearningLabel('learner.awaitingManual', isZh)
            : canResumeExam(course)
              ? elearningLabel('learner.continueExam', isZh)
              : resultFor(course)?.passed === false || course.exam.latestAttempt?.status === 'expired'
                ? sessionOrgText('Retake exam', '参加补考')
                : elearningLabel('learner.startExam', isZh) }}
        </button>
        <button
          v-if="resultFor(course)"
          type="button"
          class="elearning-btn elearning-btn--secondary"
          data-testid="elearning-view-result"
          :disabled="busy"
          @click="void viewResult(course)"
        >{{ sessionOrgText('View result', '查看成绩') }}</button>
      </div>
      <p
        v-if="startErrorVersion === course.courseVersionId && status && !pageCourse"
        class="elearning-status elearning-status--error"
        role="alert"
        data-testid="elearning-learner-status"
      >
        {{ explainOrgContext(status) }}
      </p>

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
          && course.exam.latestAttempt.attemptNo >= (resultFor(course)?.attemptNo ?? 0)
          && (course.exam.latestAttempt.status === 'graded'
            || course.exam.latestAttempt.status === 'awaiting_manual')"
        class="elearning-result"
        data-testid="elearning-latest-attempt"
      >
        {{ course.exam.latestAttempt.status === 'awaiting_manual'
          ? elearningLabel('learner.awaitingManual', isZh)
          : elearningLatestAttempt(course.exam.latestAttempt, isZh) }}
      </p>

    </article>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import ElearningExamPage from './ElearningExamPage.vue'
import ElearningResultPage from './ElearningResultPage.vue'
import { useElearningExamPages } from './useElearningExamPages'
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
  elearningExamCountdown,
  elearningFailure,
  elearningLabel,
  elearningLatestAttempt,
  elearningLearnerNoMediaSubtitle,
  elearningLearnerVideoProgressLabel,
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
const coursePageSize = 100
const courseOffset = ref(0)
const moreCourses = ref(false)
const coursePage = computed(() => 1 + courseOffset.value / coursePageSize)
const loading = ref(false)
const busy = ref(false)
const scopeBusy = ref(false)
const ready = ref(false)
const assessmentReady = ref(false)
const contentEnabled = ref(false)
const enrollmentEnabled = ref(false)
const incentiveEnabled = ref(false)
const completedRevision = ref(0)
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

const { destination, course: pageCourse, page, open, close } = useElearningExamPages(courses, saveBeforeLeave)
const starting = ref<string | null>(null)
const startErrorVersion = ref<string | null>(null)
const exhausted = ref(new Set<string>())
const answeredQuestions = computed(() => paper.value?.questions.map(
  q => answerHasValue(answers.value[q.questionRevisionId]),
) ?? [])
const pageResult = computed(() => pageCourse.value && resultFor(pageCourse.value))
const resultAttemptsRemaining = computed(() => {
  const course = pageCourse.value
  if (!course || course.completed || !canUseCourse(course) || course.video.status !== 'completed'
    || pageResult.value?.passed !== false || awaitingAttemptCount(course) || canResumeExam(course)) return undefined
  return noAttemptsLeft(course) ? 0 : course.exam.attemptsRemaining
})

// A submit receipt confirms the grade, not whether the rule unlocked a retake.
// Never reuse the count from before submission when the catalog refresh fails.
function awaitingAttemptCount(course: ElearningLearnerAssessmentCourse): boolean {
  const receipt = examResult.value
  if (!receipt || course.courseVersionId !== examCourseVersionId.value || course.exam.attemptsRemaining === undefined) return false
  const latest = course.exam.latestAttempt
  return !latest || latest.attemptNo < receipt.attemptNo
    || (latest.attemptNo === receipt.attemptNo && latest.status === 'started')
}

function resultFor(course: ElearningLearnerAssessmentCourse) {
  const latest = course.exam.latestAttempt
  if (examCourseVersionId.value === course.courseVersionId && examResult.value
    && (!latest || latest.attemptNo <= examResult.value.attemptNo)) return examResult.value
  return latest?.status === 'graded' || latest?.status === 'awaiting_manual' ? latest : null
}

function canResumeExam(course: ElearningLearnerAssessmentCourse): boolean {
  return course.exam.latestAttempt?.status === 'started'
    || (!!paper.value && !examLocked.value && examCourseVersionId.value === course.courseVersionId)
}

// The count covers new starts only. The final attempt can still be resumed or await grading.
function noAttemptsLeft(course: ElearningLearnerAssessmentCourse): boolean {
  if (canResumeExam(course) || resultFor(course)?.status === 'awaiting_manual') return false
  return exhausted.value.has(course.courseVersionId) || course.exam.attemptsRemaining === 0
}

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
let unsavedDraft = false
let saveWork: Promise<void> = Promise.resolve()
let examEpoch = 0
let activeAttemptNo = 0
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
  startErrorVersion.value = null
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

async function changeCoursePage(direction: -1 | 1) {
  if (busy.value || loading.value || activeChallenge.value || !draftSession.isCurrent()) return
  if (direction > 0 ? !moreCourses.value : !courseOffset.value) return
  busy.value = true
  startErrorVersion.value = null
  writeStatus('', 'info')
  try {
    await refreshCourses({ offset: courseOffset.value + direction * coursePageSize })
  } catch (error) {
    if (draftSession.isCurrent()) writeStatus(formatError(error), 'error')
  } finally {
    busy.value = false
  }
}

async function refreshCourses({
  offset = courseOffset.value, bookmark = false, examVersion = pageCourse.value?.courseVersionId,
}: { offset?: number; bookmark?: boolean; examVersion?: string } = {}): Promise<void> {
  if (!ready.value || !draftSession.isCurrent()) return
  const epoch = ++courseReadEpoch
  const originalRoute = destination.value?.version
  let result = await listMyElearningCourses(draftSession.fetch, offset)
  // Assignment changes can move an open exam or result across a page boundary.
  // Check adjacent pages first and only use courses from the fresh catalog.
  const route = bookmark ? destination.value?.version : originalRoute
  const target = assessmentReady.value && (bookmark ? route : examVersion)
  if (target && !result.courses.some(item => item.courseVersionId === target)) {
    const current = () => draftSession.isCurrent() && epoch === courseReadEpoch && destination.value?.version === route
    try {
      let before = offset
      let after = offset
      let more = result.hasMore
      while (before > 0 || more) {
        if (!current()) break
        const backwards = before > 0 && (!more || offset - before <= after - offset)
        if (backwards) before -= coursePageSize
        else after += coursePageSize
        const next = backwards ? before : after
        const candidate = await listMyElearningCourses(draftSession.fetch, next)
        if (!current()) break
        if (candidate.courses.some(item => isElearningAssessmentCourse(item) && item.courseVersionId === target)) {
          offset = next
          result = candidate
          break
        }
        if (!backwards) more = candidate.hasMore
      }
    } catch (error) {
      // Keep the receipt on a failed refresh. A bookmark still needs its first page.
      if (current()) {
        if (!bookmark) throw error
        writeStatus(formatError(error), 'error')
      }
    }
  }
  if (!draftSession.isCurrent() || epoch !== courseReadEpoch) return
  if (courseOffset.value !== offset) {
    stopWatchSession()
    activeCourseVersionId.value = null
    playbackSrc.value = ''
    sessionId = null
  }
  courseOffset.value = offset
  moreCourses.value = result.hasMore === true
  for (const course of result.courses) {
    if (!isElearningAssessmentCourse(course)) continue
    const latest = course.exam.latestAttempt
    if (course.exam.attemptsRemaining) exhausted.value.delete(course.courseVersionId)
    if (latest?.status === 'graded' && latest.attemptId === examResult.value?.attemptId
      && (examResult.value.status === 'awaiting_manual' || latest.earnedScore !== undefined)) {
      examResult.value = null
    }
  }
  // Results and courses share the same page. Refresh the archive and wallet
  // after a newly completed course without resetting their pagination on every read.
  if (incentiveEnabled.value && courses.value.length) {
    const pending = new Set(courses.value.filter(course => !course.completed).map(course => course.courseVersionId))
    if (result.courses.some(course => course.completed && pending.has(course.courseVersionId))) completedRevision.value++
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

function answerHasValue(answer: string[] | string | undefined): boolean {
  return typeof answer === 'string' ? answer.trim().length > 0 : (answer?.length ?? 0) > 0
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
    unsavedDraft = false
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

async function reconcileExamConflict(error: unknown, attempt: string, epoch: number): Promise<boolean> {
  if (!(error instanceof ElearningApiError) || error.code !== 'conflict' || !ownsDraftSave(attempt, epoch)) return false
  try {
    await refreshCourses()
  } catch {
    return false
  }
  if (!ownsDraftSave(attempt, epoch) || !draftSession.isCurrent()) return false
  const course = pageCourse.value
  const latest = course?.exam.latestAttempt
  if (!course || course.courseVersionId !== examCourseVersionId.value || !latest) return false
  const superseded = latest.attemptNo > activeAttemptNo
  if (!superseded && (latest.attemptId !== attempt
    || (latest.status !== 'graded' && latest.status !== 'awaiting_manual'))) return false
  // The catalog only returns the latest attempt. A higher number also retires this paper.
  examEpoch += 1
  clearExamDeadline()
  pendingDraft = null
  unsavedDraft = false
  paper.value = null
  clearStatus()
  if (!busy.value || examLocked.value) {
    if (superseded) {
      await close()
      writeStatus(sessionOrgText('A newer attempt is available. Check the course.', '已有新的考试记录，请查看课程。'), 'info')
    } else {
      await open('result', course, true)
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
      if (ownsDraftSave(currentAttempt, epoch)) {
        unsavedDraft = pendingDraft !== null
        applyExamDeadline(result.deadlineAt)
      }
      clearOwnedDraftSaveError(currentAttempt, epoch)
    } catch (error) {
      if (!draftSession.isCurrent()) return
      if (await handleAttemptExpired(error, {
        expectedAttempt: currentAttempt,
        expectedEpoch: epoch,
        lockActiveAttempt: true,
        refresh: true,
      })) return
      if (await reconcileExamConflict(error, currentAttempt, epoch)) return
      applyDraftSaveFailure(error, currentAttempt, epoch)
      if (pendingDraft === null) return
    }
  }
}

function queueDraftSave(): void {
  if (examLocked.value || !attemptId.value || !paper.value || !draftSession.isCurrent()) return
  unsavedDraft = true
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

watch(sessionOrgStale, stale => {
  if (stale) {
    page.value?.querySelector('dialog')?.close?.()
    page.value?.close?.()
  }
})

watch(pageCourse, course => {
  if (course && videoNode && !videoNode.paused) videoNode.pause()
})

async function saveBeforeLeave(): Promise<boolean> {
  if (!paper.value || examCourseVersionId.value !== pageCourse.value?.courseVersionId || !draftSession.isCurrent()) return true
  if (busy.value) return false
  busy.value = true
  try {
    await awaitExamDraftSaves()
    if (unsavedDraft) {
      queueDraftSave()
      await awaitExamDraftSaves()
    }
    return !unsavedDraft
  } finally {
    busy.value = false
  }
}

async function leavePage(): Promise<void> {
  if (busy.value || !draftSession.isCurrent()) return
  await close()
  if (!destination.value) clearStatus()
}

async function viewResult(course: ElearningLearnerAssessmentCourse): Promise<void> {
  if (busy.value || !draftSession.isCurrent() || unsavedDraft) return
  clearStatus()
  await open('result', course)
  await refreshResult()
}

async function refreshResult(): Promise<void> {
  if (busy.value) return
  busy.value = true
  clearStatus()
  try {
    await refreshCourses()
  } catch (error) {
    if (draftSession.isCurrent()) writeStatus(formatError(error), 'error')
  } finally {
    busy.value = false
  }
}

async function retakeFromResult(): Promise<void> {
  if (pageCourse.value && resultAttemptsRemaining.value) await startExam(pageCourse.value)
}

async function startExam(course: ElearningLearnerAssessmentCourse): Promise<void> {
  if (
    busy.value
    || !ready.value
    || course.video.status !== 'completed'
    || awaitingAttemptCount(course)
    || noAttemptsLeft(course)
    || resultFor(course)?.status === 'awaiting_manual'
  ) return
  const epochBeforeDraftDrain = examEpoch
  starting.value = course.courseVersionId
  busy.value = true
  try {
    await awaitExamDraftSaves()
    if (examEpoch !== epochBeforeDraftDrain || unsavedDraft || !draftSession.isCurrent()) return
    clearStatus()
    const latest = course.exam.latestAttempt
    const resume = latest?.status === 'started' ? latest.attemptId
      : !destination.value && paper.value && !examLocked.value && examCourseVersionId.value === course.courseVersionId
        ? attemptId.value : null
    if (resume) {
      await refreshCourses({ examVersion: course.courseVersionId })
      if (!draftSession.isCurrent()) return
      const fresh = courses.value.find(c => c.courseVersionId === course.courseVersionId)
      if (!fresh || !isElearningAssessmentCourse(fresh)) return
      const current = fresh.exam.latestAttempt
      if (current?.status !== 'started' || current.attemptId !== resume) {
        if (attemptId.value === resume) {
          clearExamDeadline()
          paper.value = null
          attemptId.value = null
        }
        if (resultFor(fresh)) await open('result', fresh, !!destination.value)
        else writeStatus(sessionOrgText('Exam status changed. Please check the course.', '考试状态已变更，请查看课程。'), 'error')
        return
      }
    }
    pendingDraft = null
    examEpoch += 1
    const result = await startElearningExam(course.exam.itemId, draftSession.fetch)
    if (!draftSession.isCurrent()) return
    clearExamDeadline()
    examCourseVersionId.value = course.courseVersionId
    paper.value = result.paper
    attemptId.value = result.attemptId
    activeAttemptNo = result.attemptNo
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
    await open('exam', course, !!destination.value)
  } catch (error) {
    if (!draftSession.isCurrent()) return
    if (error instanceof ElearningApiError && error.code === 'max_attempts') {
      exhausted.value.add(course.courseVersionId)
      try {
        await refreshCourses({ examVersion: course.courseVersionId })
      } catch {
        // Keep the attempt limit visible even if the result is temporarily unavailable.
      }
      if (!draftSession.isCurrent()) return
      writeStatus(sessionOrgText('No attempts left.', '考试次数已用完。'), 'error')
      startErrorVersion.value = course.courseVersionId
      return
    }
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
    startErrorVersion.value = course.courseVersionId
  } finally {
    starting.value = null
    busy.value = false
  }
}

async function submitExam(): Promise<void> {
  if (busy.value || !ready.value || !attemptId.value || !paper.value || !draftSession.isCurrent()) return
  if (examLocked.value || !answeredQuestions.value.length || !answeredQuestions.value.every(Boolean)) return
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
    unsavedDraft = false
    clearStatus()
    const course = pageCourse.value
    if (course && course.courseVersionId === examCourseVersionId.value) await open('result', course, true)
    await refreshCourses()
  } catch (error) {
    if (!draftSession.isCurrent()) return
    if (await handleAttemptExpired(error, {
      expectedAttempt: currentAttempt,
      expectedEpoch: currentEpoch,
      lockActiveAttempt: true,
      refresh: true,
    })) return
    if (await reconcileExamConflict(error, currentAttempt, currentEpoch)) return
    if (!paper.value && examResult.value) {
      writeStatus(sessionOrgText('Submitted. Course refresh failed.', '已交卷，暂时无法刷新课程。无需重新交卷。'), 'error')
      return
    }
    examLocked.value = false
    writeStatus(formatError(error), 'error')
  } finally {
    busy.value = false
  }
}

watch(() => destination.value?.version, async version => {
  if (!version || pageCourse.value || !viewMounted || loading.value || busy.value || !assessmentReady.value
    || (!moreCourses.value && !courseOffset.value)) return
  try {
    await refreshCourses({ bookmark: true })
  } catch (error) {
    if (draftSession.isCurrent() && destination.value?.version === version) writeStatus(formatError(error), 'error')
  }
})

onMounted(() => {
  viewMounted = true
  loading.value = true
  void ensureV01Ready()
    .then(() => refreshCourses({ bookmark: true }))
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
.course-pages { display: flex; align-items: center; justify-content: center; gap: 16px; }
.course-pages button { font: inherit; min-height: 40px; padding: 6px 14px; border-radius: 8px; color: #2054b2; border: 1px solid #c6d9f2; background: white; cursor: pointer; }
.course-pages button:disabled { opacity: 0.55; cursor: default; }
.assessment-page[open] {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  height: 100dvh;
  max-height: none;
  max-width: none;
  box-sizing: border-box;
  margin: 0;
  padding: 0;
  border: none;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  overflow: hidden;
  overscroll-behavior: contain;
  color: #123154;
  background: #f2f5fa;
}
.assessment-page:has(.elearning-status) { grid-template-rows: auto auto minmax(0, 1fr); }
.assessment-header {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  padding: 10px clamp(12px, 3vw, 40px);
  background: white;
  border-bottom: 1px solid #dfe7f4;
}
.assessment-header button { justify-self: start; background: transparent; border: 0; font: inherit; color: #2054b2; min-height: 44px; padding: 0; cursor: pointer; }
.assessment-header h1 { margin: 0; font-size: 19px; outline: none; }
.assessment-header span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; justify-self: end; max-width: 92%; color: #586b83; font-size: 14px; }
.resume-exam { padding: 24px; text-align: center; }
@media (max-width: 640px) {
  .assessment-header { font-size: 14px; padding-block: 6px; }
  .assessment-header h1 { font-size: 17px; }
  .assessment-header span { grid-column: 1 / -1; justify-self: center; font-size: 13px; padding-bottom: 6px; }
}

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

.elearning-course {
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

.elearning-course__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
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
