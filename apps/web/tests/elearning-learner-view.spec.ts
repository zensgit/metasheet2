import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App as VueApp } from 'vue'
import { useLocale } from '../src/composables/useLocale'

const h = vi.hoisted(() => ({
  capabilities: vi.fn(),
  list: vi.fn(),
  enroll: vi.fn(),
  startWatch: vi.fn(),
  ticket: vi.fn(),
  heartbeat: vi.fn(),
  acknowledgeChallenge: vi.fn(),
  startExam: vi.fn(),
  saveExam: vi.fn(),
  submitExam: vi.fn(),
  openContent: vi.fn(),
  listCertificates: vi.fn(),
  getProfile: vi.fn(),
  listPractice: vi.fn(),
  startPractice: vi.fn(),
  answerPractice: vi.fn(),
  wrongPractice: vi.fn(),
}))

vi.mock('../src/services/elearning', async () => {
  const actual = await vi.importActual<typeof import('../src/services/elearning')>('../src/services/elearning')
  return {
    ...actual,
    getElearningCapabilities: h.capabilities,
    listMyElearningCourses: h.list,
    enrollElearningCourse: h.enroll,
    startElearningWatch: h.startWatch,
    issueElearningPlaybackTicket: h.ticket,
    sendElearningHeartbeat: h.heartbeat,
    acknowledgeElearningWatchChallenge: h.acknowledgeChallenge,
    startElearningExam: h.startExam,
    saveElearningExamAnswers: h.saveExam,
    submitElearningExam: h.submitExam,
  }
})

vi.mock('../src/services/elearningContent', async () => {
  const actual = await vi.importActual<typeof import('../src/services/elearningContent')>(
    '../src/services/elearningContent',
  )
  return { ...actual, openElearningContentItem: h.openContent }
})

vi.mock('../src/services/elearningCertificate', async () => {
  const actual = await vi.importActual<typeof import('../src/services/elearningCertificate')>(
    '../src/services/elearningCertificate',
  )
  return { ...actual, listMyElearningCertificates: h.listCertificates }
})

vi.mock('../src/services/elearningProfile', async () => {
  const actual = await vi.importActual<typeof import('../src/services/elearningProfile')>(
    '../src/services/elearningProfile',
  )
  return { ...actual, getMyElearningLearningProfile: h.getProfile }
})

vi.mock('../src/services/elearningPractice', async () => {
  const actual = await vi.importActual<typeof import('../src/services/elearningPractice')>(
    '../src/services/elearningPractice',
  )
  return {
    ...actual,
    listElearningPracticeSets: h.listPractice,
    startElearningPracticeSession: h.startPractice,
    submitElearningPracticeAnswer: h.answerPractice,
    listElearningWrongQuestions: h.wrongPractice,
  }
})

// Session-org fake: the real composable is covered by useSessionOrg.spec.ts; here only the
// e-learning page's use of it (visibility, switch, reload-after-switch) is under test.
const sessionOrgFake = vi.hoisted(() => ({
  orgs: [] as string[],
  currentOrgId: null as string | null,
  load: vi.fn(),
  switch: vi.fn(),
}))

vi.mock('../src/composables/useSessionOrg', async () => {
  const { computed, ref } = await import('vue')
  return {
    useSessionOrg: () => {
      const orgs = ref<string[]>([...sessionOrgFake.orgs])
      const currentOrgId = ref<string | null>(sessionOrgFake.currentOrgId)
      return {
        loading: ref(false),
        switching: ref(false),
        errorMessage: ref(''),
        orgs,
        currentOrgId,
        selectedOrgId: computed(() => currentOrgId.value ?? ''),
        hasMultipleOrgs: computed(() => orgs.value.length > 1),
        loadSessionOrgs: sessionOrgFake.load,
        switchSessionOrg: sessionOrgFake.switch,
      }
    },
  }
})

import {
  ELEARNING_WATCH_HEARTBEAT_INTERVAL_MS,
  ElearningApiError,
  elearningPlaybackSourceUrl,
  type ElearningLearnerVideoStatus,
} from '../src/services/elearning'
import ElearningLearnerView from '../src/views/ElearningLearnerView.vue'
import { elearningSessionOrgPage } from '../src/composables/useElearningSessionOrg'
import {
  elearningExamAnswerProgress,
  elearningExamCountdown,
  elearningLabel,
  elearningLearnerVideoProgressLabel,
  elearningVideoStatusLabel,
  elearningWatchProgressPercent,
  formatElearningDate,
} from '../src/views/elearningLabels'

const COURSE = '11111111-1111-4111-8111-111111111111'
const COURSE_PROGRESS = '12121212-1212-4121-8121-121212121212'
const COURSE_DONE = '13131313-1313-4131-8131-131313131313'
const VERSION = '22222222-2222-4222-8222-222222222222'
const VERSION_B = '23232323-2323-4232-8232-232323232323'
const VIDEO = '33333333-3333-4333-8333-333333333333'
const VIDEO_B = '35353535-3535-4353-8353-353535353535'
const EXAM_ITEM = '44444444-4444-4444-8444-444444444444'
const TICKET_RENEWAL_LEAD_MS = 30_000
const TICKET_RENEWAL_MIN_DELAY_MS = 5_000
const SESSION = '77777777-7777-4777-8777-777777777777'
const SESSION_B = '99999999-9999-4999-8999-999999999999'
const CHALLENGE = 'abababab-abab-4bab-8bab-abababababab'
const CHALLENGE_B = 'acacacac-acac-4cac-8cac-acacacacacac'
const CHALLENGE_OPTIONS = [
  { optionId: '10101010-1010-4010-8010-101010101010', x: 24, y: 112, width: 92, height: 62 },
  { optionId: '20202020-2020-4020-8020-202020202020', x: 134, y: 112, width: 92, height: 62 },
  { optionId: '30303030-3030-4030-8030-303030303030', x: 244, y: 112, width: 92, height: 62 },
  { optionId: '40404040-4040-4040-8040-404040404040', x: 24, y: 186, width: 92, height: 62 },
  { optionId: '50505050-5050-4050-8050-505050505050', x: 134, y: 186, width: 92, height: 62 },
  { optionId: '60606060-6060-4060-8060-606060606060', x: 244, y: 186, width: 92, height: 62 },
] as const
const CHALLENGE_IMAGE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADElEQVR42mP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
const CHALLENGE_SELECTIONS = [
  CHALLENGE_OPTIONS[1].optionId,
  CHALLENGE_OPTIONS[4].optionId,
] as const
const ATTEMPT = '88888888-8888-4888-8888-888888888888'
const ENROLLMENT = '89898989-8989-4989-8989-898989898989'
const ATTEMPT_B = '86868686-8686-4868-8868-868686868686'
const Q1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const Q2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const MEDIA = '66666666-6666-4666-8666-666666666666'
const ARTICLE_ITEM = '67676767-6767-4767-8767-676767676767'

async function flushUi(cycles = 10): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function flushUntil(predicate: () => boolean, cycles = 40): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
    if (predicate()) return
  }
  throw new Error('flushUntil timeout')
}

async function drainHeartbeats(cycles = 80): Promise<void> {
  let last = -1
  let idle = 0
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
    const next = h.heartbeat.mock.calls.length
    if (next === last) {
      idle += 1
      if (idle >= 8) return
    } else {
      idle = 0
      last = next
    }
  }
}

function heartbeatBodies(): Array<{ sequence: number; positionMs: number; playing: boolean }> {
  return h.heartbeat.mock.calls.map((call) => call[1] as { sequence: number; positionMs: number; playing: boolean })
}

function courseEl(root: HTMLElement, courseId: string): HTMLElement {
  return root.querySelector(`[data-testid="elearning-course-${courseId}"]`) as HTMLElement
}

function courseVersionEl(root: HTMLElement, versionId: string): HTMLElement {
  return root.querySelector(`[data-course-version-id="${versionId}"]`) as HTMLElement
}

function courseQuery<T extends Element>(root: HTMLElement, courseId: string, testId: string): T {
  return courseEl(root, courseId).querySelector(`[data-testid="${testId}"]`) as T
}

function progressText(root: HTMLElement, courseId: string): string {
  return courseQuery(root, courseId, 'elearning-video-progress').textContent ?? ''
}

function completedVideoCourse(over: Record<string, unknown> = {}) {
  return course({
    video: vid({
      status: 'completed',
      effectiveMs: 4500,
      maxPositionMs: 5000,
      completedAt: '2026-01-03T04:05:06.000Z',
    }),
    ...over,
  })
}

function gradedCourse(attempt: Record<string, unknown>) {
  return completedVideoCourse({
    exam: {
      itemId: EXAM_ITEM,
      latestAttempt: {
        attemptId: ATTEMPT,
        attemptNo: 1,
        status: 'graded',
        passed: true,
        startedAt: '2026-01-04T05:06:07.000Z',
        submittedAt: '2026-01-04T05:10:00.000Z',
        gradedAt: '2026-01-04T05:10:00.000Z',
        ...attempt,
      },
    },
  })
}

async function confirmSubmit(root: HTMLElement): Promise<void> {
  await nextTick()
  const button = root.querySelector<HTMLButtonElement>('[data-testid="elearning-confirm-submit"]')
  expect(button?.closest('dialog')?.open).toBe(true)
  button!.click()
}

function selectOption(root: HTMLElement, value: string, checked = true): void {
  const option = root.querySelector(`input[value="${value}"]`) as HTMLInputElement
  option.checked = checked
  option.dispatchEvent(new Event('change', { bubbles: true }))
}

function prepareVideo(video: HTMLVideoElement, durationSec: number, currentTime = 0): HTMLVideoElement {
  Object.defineProperty(video, 'duration', { configurable: true, writable: true, value: durationSec })
  Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: currentTime })
  return video
}

function dispatchSeekCycle(video: HTMLVideoElement, startEvent: 'loadedmetadata' | 'durationchange'): void {
  video.dispatchEvent(new Event(startEvent))
  video.dispatchEvent(new Event('seeking'))
  video.dispatchEvent(new Event('seeked'))
}

function playbackTicket(over: Record<string, unknown> = {}) {
  const ttlSeconds = typeof over.ttlSeconds === 'number' ? over.ttlSeconds : 600
  return {
    token: 'play.token',
    itemId: VIDEO,
    mediaId: MEDIA,
    ttlSeconds,
    expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
    ...over,
  }
}

function videoSrc(video: HTMLVideoElement): string {
  return video.getAttribute('src') || video.src
}

function simulateTicketSrcReload(video: HTMLVideoElement, durationSec = 5): void {
  Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: true })
  Object.defineProperty(video, 'ended', { configurable: true, writable: true, value: false })
  if (!Number.isFinite(video.duration) || video.duration <= 0) {
    Object.defineProperty(video, 'duration', { configurable: true, writable: true, value: durationSec })
  }
  video.dispatchEvent(new Event('pause'))
  video.currentTime = 0
  dispatchSeekCycle(video, 'loadedmetadata')
}

function vid(over: Record<string, unknown> = {}) {
  return {
    itemId: VIDEO,
    durationMs: 5000,
    status: 'not_started',
    effectiveMs: 0,
    maxPositionMs: 0,
    completedAt: null,
    ...over,
  }
}

function course(over: Record<string, unknown> = {}) {
  const courseId = typeof over.courseId === 'string' ? over.courseId : COURSE
  const courseVersionId = typeof over.courseVersionId === 'string'
    ? over.courseVersionId
    : courseId === COURSE
      ? VERSION
      : courseId
  return {
    courseId,
    courseVersionId,
    title: '示范课',
    access: { kind: 'assignment', required: true },
    assignment: { deadline: null, assignedAt: '2026-01-02T03:04:05.000Z' },
    enrollment: null,
    video: vid(),
    exam: { itemId: EXAM_ITEM, latestAttempt: null },
    completed: false,
    ...over,
  }
}

function contentCourse(completed = false) {
  return {
    courseId: COURSE_DONE,
    courseVersionId: VERSION_B,
    title: '阅读课程',
    access: { kind: 'visibility', required: false },
    assignment: null,
    enrollment: null,
    items: [{
      itemId: ARTICLE_ITEM,
      itemType: 'article',
      title: '安全文章',
      status: completed ? 'completed' : 'not_started',
      completedAt: completed ? '2026-08-29T01:02:03.000Z' : null,
    }],
    completed,
  }
}

function watchState(over: Record<string, unknown> = {}) {
  return {
    sessionId: SESSION,
    status: 'in_progress',
    lastSequence: 1,
    lastClientPositionMs: 0,
    effectiveMs: 0,
    maxPositionMs: 0,
    durationMs: 5000,
    creditedMs: 0,
    duplicate: false,
    ...over,
  }
}

function watchChallenge(
  challengeId = CHALLENGE,
  over: Record<string, unknown> = {},
) {
  return {
    challengeId,
    deadlineAt: new Date(Date.now() + 120_000).toISOString(),
    ordinal: challengeId === CHALLENGE ? 1 : 2,
    status: 'challenged',
    promptVersion: 'raster-position-v2',
    imagePngBase64: CHALLENGE_IMAGE,
    imageWidth: 360,
    imageHeight: 260,
    options: CHALLENGE_OPTIONS,
    ...over,
  }
}

async function selectWatchChallenge(
  root: HTMLElement,
  selections: readonly string[] = CHALLENGE_SELECTIONS,
): Promise<void> {
  for (const optionId of selections) {
    const index = CHALLENGE_OPTIONS.findIndex((option) => option.optionId === optionId)
    ;(root.querySelectorAll('.elearning-watch-challenge__option')[index] as HTMLButtonElement).click()
    await flushUi()
  }
}

function examStartResult(over: Record<string, unknown> = {}) {
  return {
    attemptId: ATTEMPT,
    attemptNo: 1,
    status: 'started',
    duplicate: false,
    deadlineAt: null,
    paper: {
      domain: 'elearning.exam.paper.v1',
      version: 1,
      questions: [{
        position: 1,
        questionRevisionId: Q1,
        questionType: 'single_choice',
        prompt: 'Pick one',
        options: [
          { id: 'a', text: 'alpha' },
          { id: 'b', text: 'beta' },
        ],
        points: 10,
      }],
    },
    answers: { [Q1]: [] },
    ...over,
  }
}

function v01Capabilities(over: Record<string, unknown> = {}, flags: Record<string, unknown> = {}) {
  return {
    enabled: true,
    capabilities: {
      content: true,
      assignment: true,
      assessment: true,
      incentive: false,
      analytics: false,
      media: true,
      enrollment: false,
      ...flags,
    },
    ...over,
  }
}

describe('ElearningLearnerView', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  function mountView(router?: Router) {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(ElearningLearnerView)
    if (router) app.use(router)
    app.mount(container)
    return container
  }

  beforeEach(() => {
    useLocale().setLocale('zh-CN')
    h.capabilities.mockReset()
    h.list.mockReset()
    h.enroll.mockReset()
    h.startWatch.mockReset()
    h.ticket.mockReset()
    h.heartbeat.mockReset()
    h.acknowledgeChallenge.mockReset()
    h.startExam.mockReset()
    h.saveExam.mockReset()
    h.submitExam.mockReset()
    h.openContent.mockReset()
    h.listCertificates.mockReset()
    h.getProfile.mockReset()
    h.listPractice.mockReset()
    h.startPractice.mockReset()
    h.answerPractice.mockReset()
    h.wrongPractice.mockReset()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date', 'performance'] })
    h.capabilities.mockResolvedValue(v01Capabilities())
    h.list.mockResolvedValue({ courses: [course()] })
    h.enroll.mockResolvedValue({
      enrollmentId: ENROLLMENT,
      courseId: COURSE,
      courseVersionId: VERSION,
      status: 'enrolled',
      enrolledAt: '2026-09-01T00:00:00.000Z',
    })
    h.listCertificates.mockResolvedValue([])
    h.listPractice.mockResolvedValue({ practiceSets: [] })
    h.wrongPractice.mockResolvedValue({ practiceSetId: COURSE, questions: [] })
    h.getProfile.mockResolvedValue({
      userId: 'learner-1',
      summary: { completedCourses: 0, assessmentCourses: 0, contentCourses: 0 },
      courses: [],
      nextCursor: null,
    })
    h.startWatch.mockResolvedValue(watchState())
    h.ticket.mockResolvedValue(playbackTicket())
    h.heartbeat.mockImplementation(async (_session: string, body: { sequence: number; positionMs: number; playing: boolean }) => watchState({
      lastSequence: body.sequence,
      lastClientPositionMs: body.positionMs,
      status: 'in_progress',
    }))
    h.acknowledgeChallenge.mockResolvedValue(watchState({ challenge: null }))
    h.startExam.mockResolvedValue(examStartResult())
    h.saveExam.mockImplementation(async (_attemptId: string, answers: Record<string, string[]>) => (
      examStartResult({ answers })
    ))
    h.submitExam.mockResolvedValue({
      attemptId: ATTEMPT,
      attemptNo: 1,
      status: 'graded',
      autoScore: 10,
      totalScore: 10,
      passed: true,
      duplicate: false,
    })
    h.openContent.mockResolvedValue({
      itemId: ARTICLE_ITEM,
      itemType: 'article',
      title: '安全文章',
      articleHtml: '<p>服务端净化正文</p>',
      externalUrl: null,
      status: 'completed',
      completedAt: '2026-08-29T01:02:03.000Z',
      assurance: 'weak_server_recorded_open',
    })
  })

  afterEach(() => {
    app?.unmount()
    container?.remove()
    app = null
    container = null
    vi.useRealTimers()
    useLocale().setLocale('en')
    vi.clearAllMocks()
  })

  it.each([
    ['elearning:write', true, true],
    ['elearning:read', true, false],
    ['elearning:write', false, false],
  ] as const)('shows the enrollment scope editor for %s with enrollment=%s: %s', async (permission, enrollment, visible) => {
    const previous = localStorage.getItem('user_permissions')
    localStorage.setItem('user_permissions', JSON.stringify([permission]))
    try {
      h.capabilities.mockResolvedValue(v01Capabilities({}, { enrollment }))
      const root = mountView()
      await flushUi()
      expect(Boolean(root.querySelector('[data-testid="elearning-scope-find"]'))).toBe(visible)
      expect(root.querySelector('[data-testid="elearning-admin-publish"]')).toBeNull()
    } finally {
      if (previous === null) localStorage.removeItem('user_permissions')
      else localStorage.setItem('user_permissions', previous)
    }
  })

  it('lists assigned courses and keeps exam disabled until the server reports video completed', async () => {
    const root = mountView()
    await flushUi()
    expect(root.textContent).toContain('学习中心')
    expect(root.textContent).toContain('示范课')
    expect(h.getProfile).not.toHaveBeenCalled()
    const examBtn = root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement
    expect(examBtn.disabled).toBe(true)
  })

  it('keeps the first page on failure and lets a learner reach training beyond 100 courses', async () => {
    const first = { courses: [course({ title: '旧课程' })], hasMore: true }
    const last = { courses: [course({ title: '第101门', courseVersionId: VERSION_B })], hasMore: false }
    h.list.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(last).mockResolvedValueOnce(first)
    const root = mountView()
    const button = (name: string) => root.querySelector<HTMLButtonElement>(`[data-testid="courses-${name}"]`)!
    await flushUi()
    expect(button('previous').disabled).toBe(true)
    button('next').click()
    await flushUi()
    expect(root.textContent).toContain('旧课程')
    button('next').click()
    await flushUi()
    expect(root.textContent).toContain('第101门')
    expect(root.textContent).not.toContain('旧课程')
    expect(button('next').disabled).toBe(true)
    button('previous').click()
    await flushUi()
    expect(root.textContent).toContain('旧课程')
    expect(h.list.mock.calls.map(args => args[1])).toEqual([0, 100, 100, 0])
  })

  it('F13: renders the assignment deadline formatted in local time, never the raw ISO string', async () => {
    const due = new Date(2026, 7, 25, 9, 5, 30).toISOString()
    h.list.mockResolvedValue({
      courses: [course({ assignment: { deadline: due, assignedAt: '2026-01-02T03:04:05.000Z' } })],
    })
    const root = mountView()
    await flushUi()
    expect(root.querySelector(`[data-testid="elearning-due-${COURSE}"]`)?.textContent).toBe('2026-08-25 09:05')
    expect(root.textContent).not.toContain(due)
    useLocale().setLocale('en')
    await flushUi()
    expect(root.querySelector(`[data-testid="elearning-due-${COURSE}"]`)?.textContent).toContain('Aug 25, 2026')
    expect(root.textContent).not.toContain(due)
  })

  it('F13: shows the no-deadline label when the assignment has none', async () => {
    const root = mountView()
    await flushUi()
    expect(root.querySelector(`[data-testid="elearning-due-${COURSE}"]`)?.textContent).toBe('无')
  })

  it('requires visible self-study registration and starts assessment learning after success', async () => {
    const before = course({
      access: { kind: 'visibility', required: false },
      assignment: null,
      enrollment: null,
    })
    const after = course({
      access: { kind: 'visibility', required: false },
      assignment: null,
      enrollment: { status: 'enrolled', enrolledAt: '2026-09-01T00:00:00.000Z' },
    })
    h.capabilities.mockResolvedValue(v01Capabilities({}, { enrollment: true }))
    h.list
      .mockResolvedValueOnce({ courses: [before] })
      .mockResolvedValueOnce({ courses: [after] })

    const root = mountView()
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-start-watch"]')).toBeNull()
    const enroll = root.querySelector('[data-testid="elearning-enroll-course"]') as HTMLButtonElement
    expect(enroll.textContent).toContain('报名并开始学习')
    enroll.click()
    await flushUi(20)

    expect(h.enroll).toHaveBeenCalledTimes(1)
    expect(h.enroll.mock.calls[0]?.[0]).toBe(COURSE)
    expect(h.enroll.mock.calls[0]?.[1]).toMatch(/^[0-9a-f-]{36}$/i)
    expect(h.startWatch).toHaveBeenCalledTimes(1)
    expect(root.textContent).toContain('已报名')
  })

  it('reuses registration request identity across failures and rotates it after success', async () => {
    const visible = course({
      access: { kind: 'visibility', required: false },
      assignment: null,
      enrollment: null,
    })
    h.capabilities.mockResolvedValue(v01Capabilities({}, { enrollment: true }))
    h.list
      .mockResolvedValueOnce({ courses: [visible] })
      .mockRejectedValueOnce(new ElearningApiError('unavailable', 503))
    h.enroll
      .mockRejectedValueOnce(new ElearningApiError('unavailable', 503))
      .mockResolvedValueOnce({
        enrollmentId: ENROLLMENT,
        courseId: COURSE,
        courseVersionId: VERSION,
        status: 'enrolled',
        enrolledAt: '2026-09-01T00:00:00.000Z',
      })
      .mockRejectedValueOnce(new ElearningApiError('unavailable', 503))

    const root = mountView()
    await flushUi()
    const clickEnroll = async () => {
      ;(root.querySelector('[data-testid="elearning-enroll-course"]') as HTMLButtonElement).click()
      await flushUi(15)
    }
    await clickEnroll()
    await clickEnroll()
    await clickEnroll()

    const requestIds = h.enroll.mock.calls.map((call) => call[1])
    expect(requestIds[1]).toBe(requestIds[0])
    expect(requestIds[2]).not.toBe(requestIds[1])
  })

  it('keeps legacy self-study controls unchanged when registration capability is off', async () => {
    h.list.mockResolvedValue({
      courses: [course({
        access: { kind: 'visibility', required: false },
        assignment: null,
        enrollment: null,
      })],
    })
    const root = mountView()
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-enroll-course"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-start-watch"]')).not.toBeNull()
    expect(h.enroll).not.toHaveBeenCalled()
  })

  it('renders English learner chrome when locale is en and keeps course titles as data', async () => {
    useLocale().setLocale('en')
    const root = mountView()
    await flushUi()
    const text = root.textContent ?? ''
    expect(text).toContain('Learning Center')
    expect(text).toContain('Start learning')
    expect(text).toContain('Start exam')
    expect(text).toContain('Deadline')
    expect(text).toContain('None')
    expect(text).toContain('Not started')
    expect(text).toContain('Incomplete')
    expect(text).toContain('示范课')
    expect(text).not.toContain('学习中心')
    expect(text).not.toContain('开始学习')
    expect(text).not.toContain('未开始')
  })

  it('renders Chinese learner chrome when locale is zh-CN', async () => {
    useLocale().setLocale('zh-CN')
    const root = mountView()
    await flushUi()
    const text = root.textContent ?? ''
    expect(text).toContain('学习中心')
    expect(text).toContain('开始学习')
    expect(text).toContain('开始考试')
    expect(text).toContain('截止日期')
    expect(text).toContain('未开始')
    expect(text).toContain('未完成')
    expect(text).toContain('示范课')
    expect(text).not.toContain('Learning Center')
    expect(text).not.toContain('Start learning')
    expect(text).not.toContain('Not started')
  })

  it('switches learner chrome live when locale changes', async () => {
    useLocale().setLocale('en')
    const root = mountView()
    await flushUi()
    expect(root.textContent).toContain('Learning Center')
    expect(root.textContent).toContain('Start learning')
    expect(root.textContent).toContain('Not started')
    expect(root.textContent).toContain('示范课')

    useLocale().setLocale('zh-CN')
    await nextTick()
    expect(root.textContent).toContain('学习中心')
    expect(root.textContent).toContain('开始学习')
    expect(root.textContent).toContain('未开始')
    expect(root.textContent).toContain('示范课')
    expect(root.textContent).not.toContain('Learning Center')
    expect(root.textContent).not.toContain('Start learning')
    expect(root.textContent).not.toContain('Not started')
  })

  it('renders each closed video status without a silent unknown fallback', async () => {
    const statuses: ElearningLearnerVideoStatus[] = ['not_started', 'in_progress', 'completed']
    expect(statuses.map((status) => elearningVideoStatusLabel(status, false))).toEqual([
      'Not started',
      'In progress',
      'Completed',
    ])
    expect(statuses.map((status) => elearningVideoStatusLabel(status, true))).toEqual([
      '未开始',
      '学习中',
      '已完成',
    ])

    h.list.mockResolvedValue({
      courses: [
        course({
          video: {
            itemId: VIDEO,
            durationMs: 5000,
            status: 'not_started',
            effectiveMs: 0,
            maxPositionMs: 0,
            completedAt: null,
          },
        }),
        course({
          courseId: COURSE_PROGRESS,
          video: {
            itemId: VIDEO,
            durationMs: 5000,
            status: 'in_progress',
            effectiveMs: 1000,
            maxPositionMs: 1000,
            completedAt: null,
          },
        }),
        course({
          courseId: COURSE_DONE,
          video: {
            itemId: VIDEO,
            durationMs: 5000,
            status: 'completed',
            effectiveMs: 4500,
            maxPositionMs: 5000,
            completedAt: '2026-01-03T04:05:06.000Z',
          },
        }),
      ],
    })
    useLocale().setLocale('en')
    const root = mountView()
    await flushUi()
    expect(root.querySelector(`[data-testid="elearning-course-${COURSE}"]`)?.textContent).toContain('Not started')
    expect(root.querySelector(`[data-testid="elearning-course-${COURSE_PROGRESS}"]`)?.textContent).toContain('In progress')
    expect(root.querySelector(`[data-testid="elearning-course-${COURSE_DONE}"]`)?.textContent).toContain('Completed')

    useLocale().setLocale('zh-CN')
    await nextTick()
    expect(root.querySelector(`[data-testid="elearning-course-${COURSE}"]`)?.textContent).toContain('未开始')
    expect(root.querySelector(`[data-testid="elearning-course-${COURSE_PROGRESS}"]`)?.textContent).toContain('学习中')
    expect(root.querySelector(`[data-testid="elearning-course-${COURSE_DONE}"]`)?.textContent).toContain('已完成')
  })

  it('isolates watch and exam state by course version when one course exposes old assigned and current visible versions', async () => {
    useLocale().setLocale('en')
    h.list.mockResolvedValue({
      courses: [
        completedVideoCourse({
          courseId: COURSE,
          courseVersionId: VERSION,
          title: 'Assigned retired version',
          access: { kind: 'assignment', required: true },
        }),
        completedVideoCourse({
          courseId: COURSE,
          courseVersionId: VERSION_B,
          title: 'Current self-study version',
          access: { kind: 'visibility', required: false },
          assignment: null,
          video: vid({
            itemId: VIDEO_B,
            status: 'completed',
            effectiveMs: 4500,
            maxPositionMs: 5000,
            completedAt: '2026-01-03T04:05:06.000Z',
          }),
          exam: {
            itemId: '45454545-4545-4454-8454-454545454545',
            latestAttempt: null,
          },
        }),
      ],
    })
    h.startWatch.mockResolvedValue(watchState({
      status: 'in_progress',
      effectiveMs: 2000,
      maxPositionMs: 2500,
    }))
    h.ticket.mockResolvedValue(playbackTicket({ itemId: VIDEO_B }))

    const root = mountView()
    await flushUi()
    const oldVersion = courseVersionEl(root, VERSION)
    const currentVersion = courseVersionEl(root, VERSION_B)
    expect(oldVersion).toBeTruthy()
    expect(currentVersion).toBeTruthy()

    ;(currentVersion.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).click()
    await flushUi()
    expect(h.startExam).toHaveBeenCalledWith('45454545-4545-4454-8454-454545454545', expect.any(Function))
    expect(oldVersion.querySelector('[data-testid="elearning-exam-form"]')).toBeNull()
    expect(root.querySelector(`[data-version="${VERSION_B}"] [data-testid="elearning-exam-form"]`)).toBeTruthy()
    expect(root.querySelector(`[data-version="${VERSION}"] [data-testid="elearning-exam-form"]`)).toBeNull()
    root.querySelector<HTMLButtonElement>('[data-testid="elearning-back-to-course"]')!.click()
    await flushUi()

    ;(currentVersion.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    expect(h.startWatch).toHaveBeenCalledWith(VIDEO_B, expect.any(Function))
    expect(oldVersion.querySelector('[data-testid="elearning-learner-video"]')).toBeNull()
    expect(currentVersion.querySelector('[data-testid="elearning-learner-video"]')).toBeTruthy()
    expect(oldVersion.querySelector('[data-testid="elearning-video-progress"]')?.textContent).toBe('Completed')
    expect(currentVersion.querySelector('[data-testid="elearning-video-progress"]')?.textContent).toBe('In progress 40%')
  })

  it('centers the submit dialog even with the app-wide zero-margin reset', async () => {
    // jsdom does not load SFC styles or calculate layout. Check the cascade on the native modal.
    const { default: source } = await import('../src/views/ElearningExamPage.vue?raw')
    const style = document.createElement('style')
    style.textContent = '* { margin: 0 }\n' + source.split('<style scoped>')[1].split('</style>')[0]
    const dialog = document.createElement('dialog')
    dialog.open = true
    document.head.append(style)
    document.body.append(dialog)
    try {
      const css = getComputedStyle(dialog)
      expect(css.margin).toBe('auto')
      expect(css.position).toBe('fixed')
      expect(css.inset).toBe('0')
    } finally {
      dialog.remove()
      style.remove()
    }
  })

  it('gives immediate start feedback and opens a dedicated exam, confirmation and result page', async () => {
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    let release!: () => void
    h.startExam.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve })
      return examStartResult()
    })
    const root = mountView()
    const find = (name: string) => root.querySelector<HTMLButtonElement>(`[data-testid="elearning-${name}"]`)
    await flushUi()
    find('start-exam')!.click()
    await flushUntil(() => h.startExam.mock.calls.length === 1)
    expect(find('start-exam')!.textContent).toContain('正在进入')
    expect(find('start-exam')!.disabled).toBe(true)
    release()
    await flushUi()
    expect(find('exam-page')?.closest('article')).toBeNull()
    expect(find('exam-page')?.querySelector('form')).toBe(find('exam-form'))
    expect(find('exam-form')).not.toBeNull()
    expect(find('submit-exam')!.disabled).toBe(true)
    selectOption(root, 'a')
    await flushUi()
    find('submit-exam')!.click()
    await nextTick()
    expect(h.submitExam).not.toHaveBeenCalled()
    find('cancel-submit')!.click()
    await nextTick()
    expect(root.querySelector<HTMLInputElement>('input[value="a"]')!.checked).toBe(true)
    find('submit-exam')!.click()
    await nextTick()
    find('confirm-submit')!.click()
    find('confirm-submit')?.click()
    await flushUi()
    expect(h.submitExam).toHaveBeenCalledTimes(1)
    expect(find('exam-page')).toBeNull()
    expect(find('result-page')?.textContent).toContain('得分 10 / 10')
    find('back-to-course')!.click()
    await flushUi()
    expect(find('result-page')).toBeNull()
    expect(h.startExam).toHaveBeenCalledTimes(1)
  })

  it('rechecks a resume action in case the other device already submitted', async () => {
    h.list.mockResolvedValueOnce({ courses: [gradedCourse({ status: 'started', passed: null })] })
      .mockResolvedValue({ courses: [gradedCourse({ autoScore: 10, totalScore: 10 })] })
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi()
    expect(h.startExam).not.toHaveBeenCalled()
    expect(root.querySelector('[data-testid="elearning-result-page"]')?.textContent).toContain('10 / 10')
  })

  it('keeps the submitted receipt accessible if the course refresh fails', async () => {
    h.list.mockResolvedValueOnce({ courses: [completedVideoCourse()] })
      .mockRejectedValue(new ElearningApiError('unavailable', 503))
    const root = mountView()
    const find = (name: string) => root.querySelector<HTMLButtonElement>(`[data-testid="elearning-${name}"]`)
    await flushUi()
    find('start-exam')!.click()
    await flushUi()
    selectOption(root, 'a')
    await flushUi()
    find('submit-exam')!.click()
    await confirmSubmit(root)
    await flushUi()
    expect(find('learner-status')?.textContent).toContain('已交卷')
    find('back-to-course')!.click()
    await flushUi()
    find('view-result')!.click()
    await flushUi()
    expect(find('result-page')?.textContent).toContain('10 / 10')
    expect(h.submitExam).toHaveBeenCalledTimes(1)
  })

  it('keeps the exam open on browser back until the draft can be saved', async () => {
    const router = createRouter({
      history: createMemoryHistory(), routes: [{ path: '/learn', component: ElearningLearnerView }],
    })
    await router.push('/learn')
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    h.saveExam.mockRejectedValue(new ElearningApiError('unavailable', 503))
    const root = mountView(router)
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi(60)
    const exam = router.currentRoute.value.query.exam
    expect(exam).toBeTruthy()
    selectOption(root, 'a')
    await flushUi()
    router.back()
    await flushUi(60)
    expect(router.currentRoute.value.query.exam).toBe(exam)
    expect(h.saveExam).toHaveBeenCalledTimes(2)
    h.saveExam.mockResolvedValue({ status: 'started' })
    router.back()
    await flushUi(60)
    expect(router.currentRoute.value.fullPath).toBe('/learn')
    expect(h.saveExam).toHaveBeenCalledTimes(3)
    expect(h.submitExam).not.toHaveBeenCalled()
  })

  it('preserves page one when a bookmarked exam on page two fails to load and finds it on browser forward', async () => {
    const router = createRouter({
      history: createMemoryHistory(), routes: [{ path: '/learn', component: ElearningLearnerView }],
    })
    await router.push('/learn')
    await router.push({ path: '/learn', query: { exam: VERSION } })
    const first = { courses: [contentCourse()], hasMore: true }
    const last = { courses: [completedVideoCourse()], hasMore: false }
    h.list.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(async (_send, offset) => offset === 100 ? last : first)
    const root = mountView(router)
    await flushUi(40)
    expect(root.textContent).toContain('阅读课程')
    expect(root.querySelector('[data-testid="courses-next"]')).not.toBeNull()
    router.back()
    await flushUi(40)
    router.forward()
    await flushUi(60)
    expect(root.querySelector('[data-testid="elearning-exam-page"]')).not.toBeNull()
    expect(h.startExam).not.toHaveBeenCalled()
  })

  it('keeps the failed result and retake when an earlier assignment is revoked during the exam', async () => {
    const router = createRouter({
      history: createMemoryHistory(), routes: [{ path: '/learn', component: ElearningLearnerView }],
    })
    await router.push('/learn')
    const first = { attemptId: ATTEMPT, attemptNo: 1, autoScore: 0, totalScore: 10, passed: false, status: 'graded' }
    const failed = gradedCourse({ ...first, earnedScore: 0 })
    const other = { courses: [contentCourse()], hasMore: true }
    h.list.mockResolvedValueOnce(other).mockResolvedValueOnce(other)
      .mockResolvedValueOnce({ courses: [completedVideoCourse()], hasMore: false })
      .mockResolvedValueOnce({ courses: [], hasMore: false })
      .mockResolvedValueOnce({ courses: [{ ...failed, exam: { ...failed.exam, attemptsRemaining: 1 } }], hasMore: false })
    h.submitExam.mockResolvedValueOnce({ ...first, duplicate: false })
    const root = mountView(router)
    const find = (id: string) => root.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
    await flushUi()
    for (let i = 0; i < 2; i++) {
      find('courses-next')!.click()
      await flushUi()
    }
    find('elearning-start-exam')!.click()
    await flushUi(60)
    selectOption(root, 'b')
    await flushUi()
    find('elearning-submit-exam')!.click()
    await confirmSubmit(root)
    await flushUi(60)
    expect(router.currentRoute.value.query).toEqual({ result: VERSION })
    expect(find('elearning-exam-result')?.textContent).toContain('未通过')
    expect(find('elearning-retake-exam')?.disabled).toBe(false)
    expect(h.list.mock.calls.map(args => args[1])).toEqual([0, 100, 200, 200, 100])
    expect(h.startExam).toHaveBeenCalledTimes(1)
    expect(h.submitExam).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('rechecks a resumed exam on the next page only if still accessible (%s)', async accessible => {
    const active = gradedCourse({ status: 'started', passed: null })
    h.list.mockResolvedValueOnce({ courses: [active], hasMore: false })
      .mockResolvedValueOnce({ courses: [contentCourse()], hasMore: true })
      .mockResolvedValueOnce({ courses: accessible ? [gradedCourse({ autoScore: 10, totalScore: 10 })] : [], hasMore: false })
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi()
    expect(h.list.mock.calls.map(args => args[1])).toEqual([0, 0, 100])
    expect(Boolean(root.querySelector('[data-testid="elearning-result-page"]'))).toBe(accessible)
    expect(Boolean(courseEl(root, COURSE))).toBe(accessible)
    expect(h.startExam).not.toHaveBeenCalled()
  })

  it('does not let an article bookmark override manual navigation to page two', async () => {
    const router = createRouter({
      history: createMemoryHistory(), routes: [{ path: '/learn', component: ElearningLearnerView }],
    })
    await router.push({ path: '/learn', query: { result: VERSION_B } })
    h.list.mockResolvedValueOnce({ courses: [contentCourse()], hasMore: true })
      .mockResolvedValueOnce({ courses: [completedVideoCourse()], hasMore: false })
    const root = mountView(router)
    await flushUi(30)
    root.querySelector<HTMLButtonElement>('[data-testid="courses-next"]')!.click()
    await flushUi(30)
    expect(root.textContent).toContain('示范课')
    expect(h.list).toHaveBeenCalledTimes(2)
    expect(h.startExam).not.toHaveBeenCalled()
  })

  it('opens a valid exam from a stale exam bookmark without blocking the navigation', async () => {
    const router = createRouter({
      history: createMemoryHistory(), routes: [{ path: '/learn', component: ElearningLearnerView }],
    })
    await router.push({ path: '/learn', query: { exam: VERSION_B } })
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    const root = mountView(router)
    await flushUi()
    expect(h.startExam).not.toHaveBeenCalled()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi(60)
    expect(router.currentRoute.value.query).toEqual({ exam: VERSION })
    expect(root.querySelector('[data-testid="elearning-exam-form"]')).not.toBeNull()
    expect(h.startExam).toHaveBeenCalledTimes(1)
  })

  it.each(['save', 'submit'])('shows the other device’s confirmed result after a %s conflict', async (action) => {
    h.list.mockResolvedValueOnce({ courses: [completedVideoCourse()] })
      .mockResolvedValue({ courses: [gradedCourse({ autoScore: 0, earnedScore: 0, totalScore: 10, passed: false })] })
    const conflict = new ElearningApiError('conflict', 409)
    if (action === 'save') h.saveExam.mockRejectedValue(conflict)
    else h.submitExam.mockRejectedValue(conflict)
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi()
    selectOption(root, 'a')
    await flushUi()
    if (action === 'submit') {
      root.querySelector<HTMLButtonElement>('[data-testid="elearning-submit-exam"]')!.click()
      await confirmSubmit(root)
    }
    await flushUi(30)
    expect(root.querySelector('[data-testid="elearning-result-page"]')?.textContent).toContain('得分 0 / 10')
    expect(root.querySelector('[data-testid="elearning-exam-form"]')).toBeNull()
    expect(h.submitExam).toHaveBeenCalledTimes(action === 'submit' ? 1 : 0)
    expect(h.startExam).toHaveBeenCalledTimes(1)
  })

  it.each(['started', 'graded'])('returns to the course when the other device has a newer %s attempt', async (status) => {
    h.list.mockResolvedValueOnce({ courses: [completedVideoCourse()] })
      .mockResolvedValue({ courses: [gradedCourse({
        attemptId: ATTEMPT_B, attemptNo: 2, status, autoScore: 5, earnedScore: 5, totalScore: 10,
      })] })
    h.saveExam.mockRejectedValue(new ElearningApiError('conflict', 409))
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi()
    selectOption(root, 'a')
    await flushUi(30)
    expect(root.querySelector('[data-testid="elearning-exam-page"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-result-page"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent).toContain('已有新的考试记录')
    expect(h.saveExam).toHaveBeenCalledTimes(1)
    expect(h.startExam).toHaveBeenCalledTimes(1)
    expect(h.submitExam).not.toHaveBeenCalled()
  })

  it.each([null, ATTEMPT_B])('retains answers when a conflict cannot be confirmed for %s', async (otherId) => {
    h.list.mockResolvedValueOnce({ courses: [completedVideoCourse()] })
      .mockResolvedValue({ courses: [otherId ? gradedCourse({ attemptId: otherId }) : completedVideoCourse()] })
    h.saveExam.mockRejectedValue(new ElearningApiError('conflict', 409))
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi()
    selectOption(root, 'a')
    await flushUi()
    root.querySelector<HTMLButtonElement>('[data-testid="elearning-back-to-course"]')!.click()
    await flushUi(30)
    expect(root.querySelector<HTMLInputElement>('input[value="a"]')?.checked).toBe(true)
    expect(h.saveExam).toHaveBeenCalledTimes(2)
    expect(h.submitExam).not.toHaveBeenCalled()
  })

  it('retries the unsaved draft on return after both autosave and submit fail', async () => {
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    let rejectSave!: (error: unknown) => void
    h.saveExam.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSave = reject }))
      .mockRejectedValueOnce(new ElearningApiError('unavailable', 503))
    h.submitExam.mockRejectedValue(new ElearningApiError('unavailable', 503))
    const root = mountView()
    const find = (name: string) => root.querySelector<HTMLButtonElement>(`[data-testid="elearning-${name}"]`)
    await flushUi()
    find('start-exam')!.click()
    await flushUi()
    selectOption(root, 'a')
    await flushUi()
    find('submit-exam')!.click()
    await confirmSubmit(root)
    rejectSave(new ElearningApiError('unavailable', 503))
    await flushUi(30)
    expect(h.submitExam).toHaveBeenCalledTimes(1)
    find('back-to-course')!.click()
    await flushUi(30)
    expect(h.saveExam).toHaveBeenCalledTimes(2)
    expect(root.querySelector<HTMLInputElement>('input[value="a"]')?.checked).toBe(true)
    find('back-to-course')!.click()
    await flushUi(30)
    expect(h.saveExam).toHaveBeenCalledTimes(3)
    expect(h.saveExam).toHaveBeenLastCalledWith(ATTEMPT, { [Q1]: ['a'] }, expect.any(Function))
    expect(find('exam-page')).toBeNull()
    expect(h.submitExam).toHaveBeenCalledTimes(1)
  })

  it('refreshes the latest grade when the other device has taken a second exam', async () => {
    h.list.mockResolvedValueOnce({ courses: [gradedCourse({ autoScore: 10, totalScore: 10 })] })
      .mockResolvedValue({ courses: [gradedCourse({
        attemptId: ATTEMPT_B, attemptNo: 2, autoScore: 2, earnedScore: 7, totalScore: 10,
      })] })
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-view-result').click()
    await flushUi(30)
    const result = root.querySelector('[data-testid="elearning-result-page"]')
    expect(result?.textContent).toContain('第 2 次考试')
    expect(result?.textContent).toContain('7 / 10')
    expect(h.startExam).not.toHaveBeenCalled()
    expect(h.submitExam).not.toHaveBeenCalled()
  })

  it.each([0, 1])('respects %s starts remaining after a failed grade while keeping the result accessible', async (attemptsRemaining) => {
    const failed = gradedCourse({ autoScore: 2, earnedScore: 2, totalScore: 10, passed: false })
    h.list.mockResolvedValue({ courses: [{ ...failed, exam: { ...failed.exam, attemptsRemaining } }] })
    const root = mountView()
    await flushUi()
    const card = courseEl(root, COURSE)
    const button = card.querySelector('[data-testid="elearning-start-exam"]')
    if (attemptsRemaining) expect(button?.textContent).toContain('参加补考')
    else expect(button).toBeNull()
    expect(courseQuery(root, COURSE, 'elearning-attempts-remaining').textContent)
      .toContain(attemptsRemaining ? '1' : '当前无可用考试次数')
    expect(card.querySelector('[data-testid="elearning-view-result"]')).not.toBeNull()
    expect(h.startExam).not.toHaveBeenCalled()
  })

  it('watches the assigned video, fails, explicitly retakes once, passes and refreshes the archive', async () => {
    const router = createRouter({
      history: createMemoryHistory(), routes: [{ path: '/learn', component: ElearningLearnerView }],
    })
    await router.push('/learn')
    h.capabilities.mockResolvedValue(v01Capabilities({}, { incentive: true }))
    const exam = { itemId: EXAM_ITEM, latestAttempt: null, attemptsRemaining: 1 }
    const first = { attemptId: ATTEMPT, attemptNo: 1, autoScore: 0, totalScore: 10, passed: false, status: 'graded' }
    const second = { ...first, attemptId: ATTEMPT_B, attemptNo: 2, autoScore: 10, passed: true }
    const failed = gradedCourse({ ...first, earnedScore: 0 })
    const passed = gradedCourse({ ...second, earnedScore: 10 })
    h.list.mockResolvedValueOnce({ courses: [course({ exam })] })
      .mockResolvedValueOnce({ courses: [completedVideoCourse({ exam })] })
      .mockResolvedValueOnce({ courses: [{ ...failed, exam: { ...failed.exam, attemptsRemaining: 1 } }] })
      .mockResolvedValue({ courses: [{ ...passed, completed: true, exam: { ...passed.exam, attemptsRemaining: 0 } }] })
    h.heartbeat.mockResolvedValue(watchState({ status: 'completed' }))
    h.startExam.mockResolvedValueOnce(examStartResult())
      .mockResolvedValueOnce(examStartResult({ attemptId: ATTEMPT_B, attemptNo: 2 }))
    h.submitExam.mockResolvedValueOnce({ ...first, duplicate: false }).mockResolvedValueOnce({ ...second, duplicate: false })
    const root = mountView(router)
    const find = (name: string) => root.querySelector<HTMLButtonElement>(`[data-testid="elearning-${name}"]`)
    await flushUi()
    expect(find('start-exam')!.disabled).toBe(true)
    find('start-watch')!.click()
    await flushUi()
    find('learner-video')!.dispatchEvent(new Event('play'))
    await flushUi(30)
    expect(find('start-exam')!.disabled).toBe(false)
    async function submitAnswer(option: string) {
      await flushUi(60)
      expect(router.currentRoute.value.query).toEqual({ exam: VERSION })
      selectOption(root, option)
      await flushUi()
      find('submit-exam')!.click()
      await confirmSubmit(root)
      await flushUi(60)
      expect(router.currentRoute.value.query).toEqual({ result: VERSION })
    }
    find('start-exam')!.click()
    await submitAnswer('b')
    expect(find('exam-result')?.textContent).toContain('未通过')
    expect(find('result-attempts')?.textContent).toContain('还可考试 1 次')
    expect(h.startExam).toHaveBeenCalledTimes(1)
    expect(h.getProfile).toHaveBeenCalledTimes(1)
    find('retake-exam')!.click()
    find('retake-exam')?.click()
    await submitAnswer('a')
    expect(h.startExam).toHaveBeenCalledTimes(2)
    expect(h.submitExam).toHaveBeenLastCalledWith(ATTEMPT_B, { [Q1]: ['a'] }, expect.any(Function))
    expect(find('result-page')?.textContent).toContain('第 2 次考试')
    expect(find('exam-result')?.textContent).toContain('得分 10 / 10')
    expect(find('retake-exam')).toBeNull()
    expect(h.getProfile).toHaveBeenCalledTimes(2)
    expect(h.listCertificates).toHaveBeenCalledTimes(2)
  })

  it('does not offer an attempt from before submission when the catalog fails, then refreshes without starting an exam', async () => {
    const first = { attemptId: ATTEMPT, attemptNo: 1, autoScore: 0, totalScore: 10, passed: false, status: 'graded' }
    const failed = gradedCourse({ ...first, earnedScore: 0 })
    h.list.mockResolvedValueOnce({ courses: [completedVideoCourse({
      exam: { itemId: EXAM_ITEM, latestAttempt: null, attemptsRemaining: 1 },
    })] }).mockRejectedValueOnce(new ElearningApiError('unavailable', 503))
      .mockResolvedValue({ courses: [{ ...failed, exam: { ...failed.exam, attemptsRemaining: 0 } }] })
    h.submitExam.mockResolvedValueOnce({ ...first, duplicate: false })
    const root = mountView()
    const find = (name: string) => root.querySelector<HTMLButtonElement>(`[data-testid="elearning-${name}"]`)
    await flushUi()
    find('start-exam')!.click()
    await flushUi()
    selectOption(root, 'b')
    await flushUi()
    find('submit-exam')!.click()
    await confirmSubmit(root)
    await flushUi()
    expect(find('learner-status')?.textContent).toContain('已交卷')
    expect(find('start-exam')).toBeNull()
    expect(find('attempts-remaining')).toBeNull()
    expect(find('retake-exam')).toBeNull()
    find('refresh-result')!.click()
    await flushUi()
    expect(find('result-attempts')?.textContent).toContain('当前无可用考试次数')
    expect(find('retake-exam')).toBeNull()
    useLocale().setLocale('en')
    await flushUi()
    expect(find('result-attempts')?.textContent).toContain('No exam attempts currently available')
    expect(find('attempts-remaining')?.textContent).toContain('No exam attempts currently available')
    expect(h.startExam).toHaveBeenCalledTimes(1)
    expect(h.submitExam).toHaveBeenCalledTimes(1)
  })

  it('allows a final in-progress attempt to resume even when there are no new starts left', async () => {
    const active = gradedCourse({ status: 'started', passed: null })
    h.list.mockResolvedValue({ courses: [{ ...active, exam: { ...active.exam, attemptsRemaining: 0 } }] })
    const root = mountView()
    await flushUi()
    expect(courseQuery(root, COURSE, 'elearning-start-exam').textContent).toContain('继续考试')
    expect(courseEl(root, COURSE).textContent).not.toContain('当前无可用考试次数')
  })

  it('recovers the result link on a stale device when the last attempt was used elsewhere', async () => {
    h.list.mockResolvedValueOnce({ courses: [completedVideoCourse()] })
      .mockResolvedValue({ courses: [gradedCourse({ autoScore: 10, totalScore: 10 })] })
    h.startExam.mockRejectedValue(new ElearningApiError('max_attempts', 409))
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi(30)
    expect(courseEl(root, COURSE).textContent).toContain('考试次数已用完')
    expect(courseEl(root, COURSE).querySelector('[data-testid="elearning-view-result"]')).not.toBeNull()
    expect(h.startExam).toHaveBeenCalledTimes(1)
    expect(h.submitExam).not.toHaveBeenCalled()
  })

  it('opens the final result from the course without starting or consuming another attempt', async () => {
    h.list.mockResolvedValue({ courses: [gradedCourse({ autoScore: 2, earnedScore: 8, totalScore: 10 })] })
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-view-result').click()
    await flushUi()
    const page = root.querySelector('[data-testid="elearning-result-page"]')
    expect(page?.textContent).toContain('8 / 10')
    expect(page?.textContent).not.toContain('2 / 10')
    expect(h.startExam).not.toHaveBeenCalled()
    expect(h.submitExam).not.toHaveBeenCalled()
  })

  it('keeps exhausted attempts on the course and shows a useful message next to the action', async () => {
    h.list.mockResolvedValue({ courses: [gradedCourse({ autoScore: 10, totalScore: 10 })] })
    h.startExam.mockRejectedValue(new ElearningApiError('max_attempts', 409))
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi()
    expect(courseEl(root, COURSE).textContent).toContain('考试次数已用完')
    expect(courseQuery(root, COURSE, 'elearning-view-result')).not.toBeNull()
    expect(root.querySelector('[data-testid="elearning-exam-page"]')).toBeNull()
  })

  it('starts authorized watch+ticket, sends monotonic playing heartbeats, and a final playing beat on ended', async () => {
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    expect(h.startWatch).toHaveBeenCalledWith(VIDEO, expect.any(Function))
    expect(h.ticket).toHaveBeenCalledWith(VIDEO, expect.any(Function))
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    expect(video.getAttribute('src') || video.src).toContain(elearningPlaybackSourceUrl('play.token'))
    Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 0 })
    video.dispatchEvent(new Event('play'))
    await flushUi()
    expect(h.heartbeat).toHaveBeenCalledTimes(1)
    expect(h.heartbeat.mock.calls[0]?.[0]).toBe(SESSION)
    expect(h.heartbeat.mock.calls[0]?.[1]).toEqual({ sequence: 2, positionMs: 0, playing: true })

    video.currentTime = 1
    vi.advanceTimersByTime(ELEARNING_WATCH_HEARTBEAT_INTERVAL_MS)
    await flushUi()
    expect(h.heartbeat).toHaveBeenCalledTimes(2)
    expect(h.heartbeat.mock.calls[1]?.[1]).toMatchObject({ sequence: 3, positionMs: 1000, playing: true })

    video.currentTime = 5
    video.dispatchEvent(new Event('ended'))
    await flushUi()
    const last = h.heartbeat.mock.calls.at(-1)?.[1] as { sequence: number; playing: boolean; positionMs: number }
    expect(last.playing).toBe(true)
    expect(last.sequence).toBe(4)
    expect(last.positionMs).toBe(5000)
    const sequences = h.heartbeat.mock.calls.map((call) => (call[1] as { sequence: number }).sequence)
    expect(sequences).toEqual([2, 3, 4])
  })

  it.each([
    { delay: 'request', seconds: 12 },
    { delay: 'response', seconds: 12 },
    { delay: 'steady', seconds: 60 },
  ])('unlocks the exam after one normal play with $delay latency', async ({ delay, seconds }) => {
    const durationMs = seconds * 1000
    const threshold = durationMs * 0.9
    let receivedAt = 0
    let position = 0
    let effectiveMs = 0
    const stall = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
    h.startWatch.mockResolvedValue(watchState({ durationMs }))
    h.heartbeat.mockImplementation(async (_session: string, body: { sequence: number; positionMs: number; playing: boolean }) => {
      if (delay === 'steady') await stall(800)
      if (body.sequence === 3 && delay === 'request') await stall(5000)
      const now = performance.now()
      if (body.playing) effectiveMs += Math.min(body.positionMs - position, (now - receivedAt) * 2)
      receivedAt = now
      position = body.positionMs
      if (body.sequence === 3 && delay === 'response') await stall(5000)
      const completed = effectiveMs >= threshold
      if (completed) h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
      return watchState({
        durationMs, effectiveMs, maxPositionMs: effectiveMs, lastSequence: body.sequence,
        lastClientPositionMs: position, status: completed ? 'completed' : 'in_progress',
      })
    })
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-watch').click()
    await flushUi()
    const video = prepareVideo(courseQuery<HTMLVideoElement>(root, COURSE, 'elearning-learner-video'), seconds)
    const exam = () => courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam')
    video.dispatchEvent(new Event('play'))
    await flushUi()
    for (let second = 1; second < seconds; second += 1) {
      video.currentTime = second
      await vi.advanceTimersByTimeAsync(1000)
      if (second === 6) expect(exam().disabled).toBe(true)
    }
    await vi.advanceTimersByTimeAsync(999)
    video.currentTime = seconds
    video.dispatchEvent(new Event('ended'))
    await vi.advanceTimersByTimeAsync(3000)
    await flushUi()
    expect(effectiveMs).toBeGreaterThanOrEqual(threshold)
    expect(exam().disabled).toBe(false)
    expect(heartbeatBodies().map(b => b.sequence)).toEqual(heartbeatBodies().map((_, i) => i + 2))
  })

  it('keeps a seek boundary between queued timer samples during a stall', async () => {
    h.heartbeat.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 5000))
      return watchState({ lastSequence: 2 })
    })
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-watch').click()
    await flushUi()
    const video = prepareVideo(courseQuery<HTMLVideoElement>(root, COURSE, 'elearning-learner-video'), 12)
    Object.defineProperty(video, 'paused', { configurable: true, value: false })
    video.dispatchEvent(new Event('play'))
    for (const second of [1, 2, 3, 9, 10]) {
      if (second === 9) {
        video.currentTime = 8
        video.dispatchEvent(new Event('seeking'))
        video.dispatchEvent(new Event('seeked'))
      }
      video.currentTime = second
      await vi.advanceTimersByTimeAsync(1000)
    }
    video.dispatchEvent(new Event('pause'))
    await vi.advanceTimersByTimeAsync(4000)
    const bodies = heartbeatBodies()
    const seek = bodies.findIndex((beat) => !beat.playing && beat.positionMs === 8000)
    expect(seek).toBeGreaterThan(0)
    expect(bodies[seek - 1]?.positionMs).toBe(3000)
    expect(bodies[seek + 1]?.positionMs).toBeGreaterThan(8000)
    expect(bodies.at(-1)).toMatchObject({ playing: false, positionMs: 10000 })
  })

  it('cancels a paced heartbeat when the learner leaves the page', async () => {
    h.heartbeat.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 1200))
      return watchState({ lastSequence: 2 })
    })
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-watch').click()
    await flushUi()
    const video = prepareVideo(courseQuery<HTMLVideoElement>(root, COURSE, 'elearning-learner-video'), 12)
    video.dispatchEvent(new Event('play'))
    video.currentTime = 1
    await vi.advanceTimersByTimeAsync(1200)
    expect(h.heartbeat).toHaveBeenCalledTimes(1)
    app?.unmount()
    app = null
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.heartbeat).toHaveBeenCalledTimes(1)
  })

  it('marks a seek directly to the end as non-playing before the ended beat', async () => {
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-watch').click()
    await flushUi()
    const video = prepareVideo(courseQuery<HTMLVideoElement>(root, COURSE, 'elearning-learner-video'), 12)
    video.dispatchEvent(new Event('play'))
    await flushUi()
    video.currentTime = 12
    Object.defineProperty(video, 'ended', { configurable: true, value: true })
    video.dispatchEvent(new Event('seeking'))
    video.dispatchEvent(new Event('seeked'))
    video.dispatchEvent(new Event('ended'))
    await vi.advanceTimersByTimeAsync(6000)
    expect(heartbeatBodies()).toEqual([
      { sequence: 2, positionMs: 0, playing: true },
      { sequence: 3, positionMs: 12000, playing: false },
      { sequence: 4, positionMs: 12000, playing: true },
    ])
    expect(courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').disabled).toBe(true)
  })

  it('does not treat a new cursor as playback while the native seeking event is queued', async () => {
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-watch').click()
    await flushUi()
    const video = prepareVideo(courseQuery<HTMLVideoElement>(root, COURSE, 'elearning-learner-video'), 12)
    video.dispatchEvent(new Event('play'))
    await flushUi()
    video.currentTime = 11
    Object.defineProperty(video, 'seeking', { configurable: true, value: true })
    await vi.advanceTimersByTimeAsync(1000)
    video.dispatchEvent(new Event('seeking'))
    await flushUi()
    expect(heartbeatBodies()).toEqual([
      { sequence: 2, positionMs: 0, playing: true },
      { sequence: 3, positionMs: 11000, playing: false },
    ])
  })

  it('holds a seek during a challenge until its acknowledgement and grants no jump credit', async () => {
    h.heartbeat.mockResolvedValueOnce(watchState({ lastSequence: 2, challenge: watchChallenge() }))
    h.acknowledgeChallenge.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 1000))
      return watchState({ lastSequence: 2, challenge: null })
    })
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-watch').click()
    await flushUi()
    const video = prepareVideo(courseQuery<HTMLVideoElement>(root, COURSE, 'elearning-learner-video'), 12)
    video.dispatchEvent(new Event('play'))
    await flushUi()
    await selectWatchChallenge(root)
    ;(root.querySelector('[data-testid="elearning-watch-challenge-confirm"]') as HTMLButtonElement).click()
    await flushUi()
    expect(h.acknowledgeChallenge).toHaveBeenCalledTimes(1)
    video.currentTime = 12
    video.dispatchEvent(new Event('seeking'))
    video.dispatchEvent(new Event('seeked'))
    video.dispatchEvent(new Event('ended'))
    await flushUi()
    expect(h.heartbeat).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1500)
    expect(root.querySelector('[data-testid="elearning-watch-challenge"]')).toBeNull()
    expect(heartbeatBodies()).toEqual([
      { sequence: 2, positionMs: 0, playing: true },
      { sequence: 3, positionMs: 12000, playing: false },
    ])
  })

  it('pauses for a challenge and reuses the ack request id only until success', async () => {
    const deadlineAt = new Date(Date.now() + 120_000).toISOString()
    h.heartbeat.mockResolvedValueOnce(watchState({
      lastSequence: 2,
      challenge: watchChallenge(CHALLENGE, { deadlineAt }),
    }))
    h.acknowledgeChallenge
      .mockRejectedValueOnce(new ElearningApiError('request_failed', 0))
      .mockRejectedValueOnce(new ElearningApiError('request_failed', 0))
      .mockResolvedValueOnce(watchState({ challenge: null }))
      .mockResolvedValueOnce(watchState({ challenge: null }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: false })
    const pause = vi.spyOn(video, 'pause').mockImplementation(() => {
      video.paused = true
      video.dispatchEvent(new Event('pause'))
    })
    const play = vi.spyOn(video, 'play').mockImplementation(async () => {
      video.paused = false
      video.dispatchEvent(new Event('play'))
    })
    video.dispatchEvent(new Event('play'))
    await flushUi()
    expect(pause).toHaveBeenCalledTimes(1)
    expect(root.querySelector('[data-testid="elearning-watch-challenge"]')).toBeTruthy()
    expect(root.querySelector('[data-testid="elearning-watch-challenge-countdown"]')?.textContent).toContain('秒')
    const challengeButtons = root.querySelectorAll('.elearning-watch-challenge__option')
    expect(challengeButtons).toHaveLength(6)
    expect([...challengeButtons].map((option) => option.getAttribute('aria-label')))
      .toEqual(['第 1 个位置', '第 2 个位置', '第 3 个位置', '第 4 个位置', '第 5 个位置', '第 6 个位置'])
    expect(root.textContent).not.toMatch(/[●▲■◆★♥][1-9]/u)
    for (const option of CHALLENGE_OPTIONS) expect(root.innerHTML).not.toContain(option.optionId)
    expect(root.querySelector('.elearning-watch-challenge__image')?.getAttribute('src'))
      .toBe(`data:image/png;base64,${CHALLENGE_IMAGE}`)
    expect((root.querySelector('[data-testid="elearning-watch-challenge-confirm"]') as HTMLButtonElement).disabled)
      .toBe(true)

    await selectWatchChallenge(root)
    const confirm = root.querySelector('[data-testid="elearning-watch-challenge-confirm"]') as HTMLButtonElement
    expect(confirm.disabled).toBe(false)
    confirm.click()
    await flushUi()
    const firstRequestId = h.acknowledgeChallenge.mock.calls[0]?.[2]
    expect(firstRequestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(h.acknowledgeChallenge.mock.calls[0]?.[3]).toEqual(CHALLENGE_SELECTIONS)
    expect(play).not.toHaveBeenCalled()
    expect(root.querySelector('[data-testid="elearning-watch-challenge"]')).toBeTruthy()
    ;(root.querySelector('[data-testid="elearning-watch-challenge-confirm"]') as HTMLButtonElement).click()
    await flushUi()
    expect(h.acknowledgeChallenge.mock.calls[1]?.[2]).toBe(firstRequestId)
    expect(root.querySelector('[data-testid="elearning-watch-challenge"]')).toBeTruthy()

    ;(root.querySelector('[data-testid="elearning-watch-challenge-reset"]') as HTMLButtonElement).click()
    await flushUi()
    await selectWatchChallenge(root, [...CHALLENGE_SELECTIONS].reverse())
    ;(root.querySelector('[data-testid="elearning-watch-challenge-confirm"]') as HTMLButtonElement).click()
    await flushUi()
    expect(h.acknowledgeChallenge.mock.calls[2]?.[2]).not.toBe(firstRequestId)
    expect(h.acknowledgeChallenge.mock.calls[2]?.[3]).toEqual([...CHALLENGE_SELECTIONS].reverse())
    expect(root.querySelector('[data-testid="elearning-watch-challenge"]')).toBeNull()
    expect(play).toHaveBeenCalledTimes(1)
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent)
      .toContain('视频已继续播放')

    h.heartbeat.mockResolvedValueOnce(watchState({
      lastSequence: 3,
      challenge: watchChallenge(CHALLENGE_B, { deadlineAt }),
    }))
    video.paused = false
    video.dispatchEvent(new Event('play'))
    await flushUi()
    await selectWatchChallenge(root)
    ;(root.querySelector('[data-testid="elearning-watch-challenge-confirm"]') as HTMLButtonElement).click()
    await flushUi()
    expect(h.acknowledgeChallenge.mock.calls[3]?.[2]).not.toBe(firstRequestId)
  })

  it('keeps watch credit paused when challenge playback resume is rejected', async () => {
    h.heartbeat.mockResolvedValueOnce(watchState({
      lastSequence: 2,
      challenge: watchChallenge(),
    }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: false })
    vi.spyOn(video, 'pause').mockImplementation(() => {
      video.paused = true
      video.dispatchEvent(new Event('pause'))
    })
    const play = vi.spyOn(video, 'play').mockRejectedValue(new Error('play rejected'))

    video.dispatchEvent(new Event('play'))
    await flushUi()
    await selectWatchChallenge(root)
    ;(root.querySelector('[data-testid="elearning-watch-challenge-confirm"]') as HTMLButtonElement).click()
    await flushUi()

    expect(play).toHaveBeenCalledTimes(1)
    expect(h.heartbeat).toHaveBeenCalledTimes(1)
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent)
      .toContain('请手动继续播放')
  })

  it('discards a stale challenge playback resume after the watch session is replaced', async () => {
    h.startWatch
      .mockResolvedValueOnce(watchState())
      .mockResolvedValueOnce(watchState({ sessionId: SESSION_B }))
    h.heartbeat.mockResolvedValueOnce(watchState({
      lastSequence: 2,
      challenge: watchChallenge(),
    }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    let settlePlay: (() => void) | null = null
    const pendingPlay = new Promise<void>((resolve) => {
      settlePlay = () => {
        video.paused = false
        video.dispatchEvent(new Event('play'))
        resolve()
      }
    })
    Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: false })
    vi.spyOn(video, 'pause').mockImplementation(() => {
      video.paused = true
      video.dispatchEvent(new Event('pause'))
    })
    const play = vi.spyOn(video, 'play').mockImplementation(() => pendingPlay)

    video.dispatchEvent(new Event('play'))
    await flushUi()
    await selectWatchChallenge(root)
    ;(root.querySelector('[data-testid="elearning-watch-challenge-confirm"]') as HTMLButtonElement).click()
    await flushUntil(() => play.mock.calls.length === 1)

    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUntil(() => h.startWatch.mock.calls.length === 2)
    settlePlay?.()
    await flushUi()

    expect(h.heartbeat).toHaveBeenCalledTimes(1)
    expect(h.heartbeat.mock.calls[0]?.[0]).toBe(SESSION)
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? '')
      .not.toContain('视频已继续播放')
  })

  it('shows a locally expired challenged prompt as timed out and resumable', async () => {
    h.startWatch.mockResolvedValue(watchState({
      challenge: watchChallenge(CHALLENGE, {
        deadlineAt: new Date(Date.now() - 1000).toISOString(),
      }),
    }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-watch-challenge-message"]')?.textContent)
      .toContain('未验证的观看时长不会计入')
    expect(root.querySelector('[data-testid="elearning-watch-challenge-countdown"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-watch-challenge-confirm"]')?.textContent)
      .toContain('确认并继续')
  })

  it('does not enable exam from client ended; enables only after server list says video completed', async () => {
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    video.dispatchEvent(new Event('play'))
    await flushUi()
    video.dispatchEvent(new Event('ended'))
    await flushUi()
    expect((root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).disabled).toBe(true)

    h.heartbeat.mockImplementation(async (_session: string, body: { sequence: number }) => watchState({
      lastSequence: body.sequence,
      status: 'completed',
    }))
    h.list.mockResolvedValue({
      courses: [course({
        video: {
          itemId: VIDEO,
          durationMs: 5000,
          status: 'completed',
          effectiveMs: 4500,
          maxPositionMs: 5000,
          completedAt: '2026-01-03T04:05:06.000Z',
        },
      })],
    })
    video.dispatchEvent(new Event('play'))
    await flushUi()
    expect((root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).disabled).toBe(false)
  })

  it('renders only the public paper, submits answers, and shows server autoScore/totalScore/pass', async () => {
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    h.startExam.mockResolvedValue({
      attemptId: ATTEMPT,
      attemptNo: 1,
      status: 'started',
      duplicate: false,
      paper: {
        domain: 'elearning.exam.paper.v1',
        version: 1,
        questions: [{
          position: 1,
          questionRevisionId: Q1,
          questionType: 'single_choice',
          prompt: 'Pick one',
          options: [
            { id: 'a', text: 'alpha' },
            { id: 'b', text: 'beta' },
          ],
          points: 10,
          answerKey: { correct: ['a'] },
          explanation: 'secret-explanation',
          storageKey: 'elearning-media/secret.mp4',
        }],
      },
      answers: { [Q1]: [] },
    })
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).click()
    await flushUi()
    const text = root.textContent ?? ''
    expect(text).toContain('Pick one')
    expect(text).toContain('alpha')
    expect(text).not.toContain('secret-explanation')
    expect(text).not.toContain('answerKey')
    expect(text).not.toContain('elearning-media/secret.mp4')
    expect(text).not.toContain('storageKey')
    const progress = root.querySelector('[data-testid="elearning-exam-answer-progress"]') as HTMLElement
    expect(progress.getAttribute('aria-live')).toBe('polite')
    expect(progress.textContent).toBe('已答 0 / 1')
    expect((root.querySelector('[data-testid="elearning-submit-exam"]') as HTMLButtonElement).disabled).toBe(true)
    selectOption(root, 'a')
    await flushUi()
    expect(progress.textContent).toBe('已答 1 / 1')
    ;(root.querySelector('[data-testid="elearning-submit-exam"]') as HTMLButtonElement).click()
    await confirmSubmit(root)
    await flushUi()
    expect(h.submitExam).toHaveBeenCalledWith(ATTEMPT, { [Q1]: ['a'] }, expect.any(Function))
    expect(root.querySelector('[data-testid="elearning-exam-form"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-exam-answer-progress"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-exam-result"]')?.textContent).toContain('得分 10 / 10')
    expect(root.querySelector('[data-testid="elearning-exam-result"]')?.textContent).toContain('通过')
  })

  it.each([null, ATTEMPT, 'abababab-abab-4bab-8bab-abababababab'])('reconciles a mixed submission with graded attempt %s', async (gradedAttemptId) => {
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    if (gradedAttemptId) {
      h.list.mockResolvedValueOnce({ courses: [completedVideoCourse()] })
        .mockResolvedValueOnce({ courses: [gradedCourse({
          attemptId: gradedAttemptId, autoScore: 10, totalScore: 20, earnedScore: 20,
        })] })
    }
    h.startExam.mockResolvedValue({
      attemptId: ATTEMPT,
      attemptNo: 1,
      status: 'started',
      duplicate: false,
      paper: {
        domain: 'elearning.exam.paper.v1',
        version: 2,
        questions: [
          {
            position: 1,
            questionRevisionId: Q1,
            questionType: 'single_choice',
            prompt: 'Pick one',
            options: [
              { id: 'a', text: 'alpha' },
              { id: 'b', text: 'beta' },
            ],
            points: 10,
          },
          {
            position: 2,
            questionRevisionId: Q2,
            questionType: 'short_answer',
            prompt: 'Explain briefly',
            options: [],
            points: 10,
          },
        ],
      },
      answers: { [Q1]: [], [Q2]: '' },
    })
    h.submitExam.mockResolvedValue({
      attemptId: ATTEMPT,
      attemptNo: 1,
      status: 'awaiting_manual',
      autoScore: 10,
      totalScore: 20,
      passed: null,
      duplicate: false,
    })

    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).click()
    await flushUi()

    selectOption(root, 'a')
    root.querySelector<HTMLButtonElement>('[data-testid="elearning-next-question"]')!.click()
    await nextTick()
    const shortAnswer = root.querySelector(
      '[data-testid="elearning-short-answer"]',
    ) as HTMLTextAreaElement
    shortAnswer.value = 'manual answer'
    shortAnswer.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    expect(root.querySelector('[data-testid="elearning-exam-answer-progress"]')?.textContent)
      .toBe('已答 2 / 2')
    const submit = root.querySelector(
      '[data-testid="elearning-submit-exam"]',
    ) as HTMLButtonElement
    expect(submit.disabled).toBe(false)
    submit.click()
    await confirmSubmit(root)
    await flushUi()

    expect(h.submitExam).toHaveBeenCalledWith(ATTEMPT, {
      [Q1]: ['a'],
      [Q2]: 'manual answer',
    }, expect.any(Function))
    expect(root.querySelector('[data-testid="elearning-exam-form"]')).toBeNull()
    expect(h.list).toHaveBeenCalledTimes(2)
    const receipt = root.querySelector('[data-testid="elearning-result-page"] [data-testid="elearning-exam-result"]')
    expect(receipt?.textContent).toBe(gradedAttemptId === ATTEMPT ? '得分 20 / 20 · 通过' : '已提交，等待人工阅卷。')
    if (gradedAttemptId) {
      expect(courseQuery(root, COURSE, 'elearning-latest-attempt').textContent).toBe('最近成绩：20 / 20 · 通过')
    }
  })

  it.each([
    { autoScore: 2, earnedScore: 8, passed: true, label: '最近成绩：8 / 10 · 通过' },
    { autoScore: 0, earnedScore: 0, passed: false, label: '最近成绩：0 / 10 · 未通过' },
    { autoScore: 2, passed: true, label: '最近考试：通过' },
    { autoScore: 2, passed: false, label: '最近考试：未通过' },
  ])('shows the released final grade when a learner reopens a course ($label)', async ({ label, ...attempt }) => {
    h.list.mockResolvedValue({ courses: [gradedCourse({ totalScore: 10, ...attempt })] })
    const root = mountView()
    await flushUi()
    expect(courseQuery(root, COURSE, 'elearning-latest-attempt').textContent).toBe(label)
    if (!attempt.passed) expect(courseQuery(root, COURSE, 'elearning-start-exam').textContent).toContain('参加补考')
  })

  it('keeps awaiting-manual visible and disables retakes after refresh', async () => {
    h.list.mockResolvedValue({
      courses: [completedVideoCourse({
        exam: {
          itemId: EXAM_ITEM,
          latestAttempt: {
            attemptId: ATTEMPT,
            attemptNo: 1,
            status: 'awaiting_manual',
            autoScore: 10,
            totalScore: null,
            passed: null,
            startedAt: '2026-01-04T05:06:07.000Z',
            submittedAt: '2026-01-04T05:10:00.000Z',
            gradedAt: null,
          },
        },
      })],
    })

    const root = mountView()
    await flushUi()

    const start = root.querySelector(
      '[data-testid="elearning-start-exam"]',
    ) as HTMLButtonElement
    expect(start.disabled).toBe(true)
    expect(start.textContent).toContain('等待人工阅卷')
    expect(root.querySelector('[data-testid="elearning-latest-attempt"]')?.textContent)
      .toContain('等待人工阅卷')
    start.click()
    await flushUi()
    expect(h.startExam).not.toHaveBeenCalled()
  })

  it('tracks answered progress, blocks incomplete submit, and never double-counts radio changes', async () => {
    expect(elearningExamAnswerProgress(0, 2, false)).toBe('Answered 0 of 2')
    expect(elearningExamAnswerProgress(1, 2, true)).toBe('已答 1 / 2')

    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    h.startExam.mockResolvedValue({
      attemptId: ATTEMPT,
      attemptNo: 1,
      status: 'started',
      duplicate: false,
      paper: {
        domain: 'elearning.exam.paper.v1',
        version: 1,
        questions: [
          {
            position: 1,
            questionRevisionId: Q1,
            questionType: 'single_choice',
            prompt: 'Pick one',
            options: [
              { id: 'a', text: 'alpha' },
              { id: 'b', text: 'beta' },
            ],
            points: 5,
          },
          {
            position: 2,
            questionRevisionId: Q2,
            questionType: 'multiple_choice',
            prompt: 'Pick any',
            options: [
              { id: 'c', text: 'gamma' },
              { id: 'd', text: 'delta' },
            ],
            points: 5,
          },
        ],
      },
      answers: { [Q1]: [], [Q2]: [] },
    })

    useLocale().setLocale('en')
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).click()
    await flushUi()

    const progress = root.querySelector('[data-testid="elearning-exam-answer-progress"]') as HTMLElement
    const submit = root.querySelector('[data-testid="elearning-submit-exam"]') as HTMLButtonElement
    const form = root.querySelector('[data-testid="elearning-exam-form"]') as HTMLFormElement
    expect(progress.getAttribute('aria-live')).toBe('polite')
    expect(progress.textContent).toBe('Answered 0 of 2')
    expect(submit.disabled).toBe(true)

    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()
    expect(h.submitExam).not.toHaveBeenCalled()

    selectOption(root, 'a')
    await flushUi()
    expect(progress.textContent).toBe('Answered 1 of 2')
    expect(submit.disabled).toBe(true)
    selectOption(root, 'b')
    await flushUi()
    expect(progress.textContent).toBe('Answered 1 of 2')

    selectOption(root, 'c')
    await flushUi()
    expect(progress.textContent).toBe('Answered 2 of 2')
    expect(submit.disabled).toBe(false)
    selectOption(root, 'd')
    await flushUi()
    expect(progress.textContent).toBe('Answered 2 of 2')
    selectOption(root, 'c', false)
    await flushUi()
    expect(progress.textContent).toBe('Answered 2 of 2')
    selectOption(root, 'd', false)
    await flushUi()
    expect(progress.textContent).toBe('Answered 1 of 2')
    expect(submit.disabled).toBe(true)

    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()
    expect(h.submitExam).not.toHaveBeenCalled()

    useLocale().setLocale('zh-CN')
    await nextTick()
    expect(progress.textContent).toBe('已答 1 / 2')

    selectOption(root, 'c')
    await flushUi()
    expect(progress.textContent).toBe('已答 2 / 2')
    submit.click()
    await confirmSubmit(root)
    await flushUi()
    expect(h.submitExam).toHaveBeenCalledTimes(1)
    expect(h.submitExam).toHaveBeenCalledWith(ATTEMPT, { [Q1]: ['b'], [Q2]: ['c'] }, expect.any(Function))
    expect(root.querySelector('[data-testid="elearning-exam-form"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-exam-answer-progress"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-exam-result"]')?.textContent).toContain('得分 10 / 10')
  })

  it('cleans heartbeat timers on unmount', async () => {
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    video.dispatchEvent(new Event('play'))
    await flushUi()
    h.heartbeat.mockClear()
    app?.unmount()
    app = null
    vi.advanceTimersByTime(ELEARNING_WATCH_HEARTBEAT_INTERVAL_MS * 3)
    await flushUi()
    expect(h.heartbeat).not.toHaveBeenCalled()
  })

  it('serializes an ended playing=true beat behind an in-flight heartbeat with unique sequences', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let inFlight = 0
    let maxInFlight = 0
    h.heartbeat.mockImplementation(async (_session: string, body: { sequence: number; positionMs: number; playing: boolean }) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        if (h.heartbeat.mock.calls.length === 1) await gate
        return watchState({
          lastSequence: body.sequence,
          lastClientPositionMs: body.positionMs,
          status: 'in_progress',
        })
      } finally {
        inFlight -= 1
      }
    })

    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 0 })
    video.dispatchEvent(new Event('play'))
    await flushUntil(() => h.heartbeat.mock.calls.length === 1)
    expect(h.heartbeat).toHaveBeenCalledTimes(1)

    video.currentTime = 5
    video.dispatchEvent(new Event('ended'))
    await flushUi()
    expect(h.heartbeat).toHaveBeenCalledTimes(1)
    expect(maxInFlight).toBe(1)

    release()
    await flushUntil(() => h.heartbeat.mock.calls.length === 2)
    expect(maxInFlight).toBe(1)
    const bodies = heartbeatBodies()
    expect(bodies.map((body) => body.sequence)).toEqual([2, 3])
    expect(new Set(bodies.map((body) => body.sequence)).size).toBe(2)
    expect(bodies[1]).toEqual({ sequence: 3, positionMs: 5000, playing: true })
  })

  it('enqueues pause and seeking as zero-credit beats and resumes the timer after seeked while playing', async () => {
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 0 })
    Object.defineProperty(video, 'paused', { configurable: true, value: false })
    Object.defineProperty(video, 'ended', { configurable: true, value: false })
    video.dispatchEvent(new Event('play'))
    await flushUi()
    expect(heartbeatBodies()).toEqual([{ sequence: 2, positionMs: 0, playing: true }])

    video.currentTime = 2
    video.dispatchEvent(new Event('pause'))
    await flushUi()
    expect(heartbeatBodies().at(-1)).toEqual({ sequence: 3, positionMs: 2000, playing: false })
    h.heartbeat.mockClear()
    vi.advanceTimersByTime(ELEARNING_WATCH_HEARTBEAT_INTERVAL_MS * 3)
    await flushUi()
    expect(h.heartbeat).not.toHaveBeenCalled()

    video.currentTime = 4
    video.dispatchEvent(new Event('seeking'))
    await flushUi()
    expect(heartbeatBodies().at(-1)).toEqual({ sequence: 4, positionMs: 4000, playing: false })

    Object.defineProperty(video, 'paused', { configurable: true, value: false })
    video.dispatchEvent(new Event('seeked'))
    await flushUi()
    h.heartbeat.mockClear()
    vi.advanceTimersByTime(ELEARNING_WATCH_HEARTBEAT_INTERVAL_MS)
    await flushUi()
    expect(heartbeatBodies()).toEqual([{ sequence: 5, positionMs: 4000, playing: true }])
  })

  it('does not let an ended pause preempt the final playing=true beat', async () => {
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 0 })
    Object.defineProperty(video, 'ended', { configurable: true, value: false })
    video.dispatchEvent(new Event('play'))
    await flushUi()

    video.currentTime = 5
    Object.defineProperty(video, 'ended', { configurable: true, value: true })
    video.dispatchEvent(new Event('pause'))
    video.dispatchEvent(new Event('ended'))
    await flushUi()
    const bodies = heartbeatBodies()
    expect(bodies.some((body) => body.playing === false)).toBe(false)
    expect(bodies.at(-1)).toEqual({ sequence: 3, positionMs: 5000, playing: true })
  })

  it('invalidates queued heartbeats on unmount and does not leak them after the in-flight beat resolves', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.heartbeat.mockImplementation(async (_session: string, body: { sequence: number; positionMs: number; playing: boolean }) => {
      if (h.heartbeat.mock.calls.length === 1) await gate
      return watchState({
        lastSequence: body.sequence,
        lastClientPositionMs: body.positionMs,
        status: 'in_progress',
      })
    })

    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 0 })
    video.dispatchEvent(new Event('play'))
    await flushUntil(() => h.heartbeat.mock.calls.length === 1)
    video.currentTime = 5
    video.dispatchEvent(new Event('ended'))
    await flushUi()
    expect(h.heartbeat).toHaveBeenCalledTimes(1)

    app?.unmount()
    app = null
    release()
    await flushUi(20)
    expect(h.heartbeat).toHaveBeenCalledTimes(1)
  })

  it('does not enqueue pause=false when currentTime has reached duration before ended', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let inFlight = 0
    let maxInFlight = 0
    h.heartbeat.mockImplementation(async (_session: string, body: { sequence: number; positionMs: number; playing: boolean }) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        if (h.heartbeat.mock.calls.length === 1) await gate
        return watchState({
          lastSequence: body.sequence,
          lastClientPositionMs: body.positionMs,
          status: 'in_progress',
        })
      } finally {
        inFlight -= 1
      }
    })

    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 0 })
    Object.defineProperty(video, 'ended', { configurable: true, writable: true, value: false })
    Object.defineProperty(video, 'duration', { configurable: true, value: 5 })
    video.dispatchEvent(new Event('play'))
    await flushUntil(() => h.heartbeat.mock.calls.length === 1)
    expect(h.heartbeat).toHaveBeenCalledTimes(1)

    video.currentTime = 5
    video.dispatchEvent(new Event('pause'))
    video.dispatchEvent(new Event('ended'))
    await flushUi()
    expect(h.heartbeat).toHaveBeenCalledTimes(1)
    expect(maxInFlight).toBe(1)

    release()
    await flushUntil(() => h.heartbeat.mock.calls.length === 2)
    expect(maxInFlight).toBe(1)
    const bodies = heartbeatBodies()
    expect(bodies.some((body) => body.playing === false)).toBe(false)
    expect(bodies.map((body) => body.sequence)).toEqual([2, 3])
    expect(bodies[1]).toEqual({ sequence: 3, positionMs: 5000, playing: true })
  })

  it('fetches capabilities before listing and does not require parked incentive/analytics', async () => {
    const root = mountView()
    await flushUi()
    expect(h.capabilities).toHaveBeenCalledTimes(1)
    expect(h.list).toHaveBeenCalledTimes(1)
    expect(h.capabilities.mock.invocationCallOrder[0]).toBeLessThan(h.list.mock.invocationCallOrder[0])
    expect(root.textContent).toContain('示范课')
    expect(h.startWatch).not.toHaveBeenCalled()
    expect(h.startExam).not.toHaveBeenCalled()
  })

  it('dispatches a content-only course without media/assessment and refreshes after authoritative open', async () => {
    h.capabilities.mockResolvedValue(v01Capabilities({}, { assessment: false, media: false }))
    h.list
      .mockResolvedValueOnce({ courses: [contentCourse()] })
      .mockResolvedValueOnce({ courses: [contentCourse(true)] })
    const root = mountView()
    await flushUi()
    expect(root.textContent).toContain('阅读课程')
    expect(root.querySelector('[data-testid="elearning-start-watch"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-start-exam"]')).toBeNull()
    ;(root.querySelector('[data-testid="elearning-content-open-0"]') as HTMLButtonElement).click()
    await flushUi(16)
    expect(h.openContent).toHaveBeenCalledTimes(1)
    expect(h.list).toHaveBeenCalledTimes(2)
    expect(root.textContent).toContain('已完成')
  })

  it('words the subtitle from the media capability: no exam promise on a no-video deployment (F11)', async () => {
    const subtitle = (root: HTMLElement) => root.querySelector('[data-testid="elearning-learner-subtitle"]')?.textContent?.trim()
    h.capabilities.mockResolvedValue(v01Capabilities())
    const on = mountView()
    await flushUi()
    expect(subtitle(on)).toBe('学习必修或可见自学课程。考试仅在服务端确认视频完成后开放。')

    app?.unmount()
    container?.remove()
    h.capabilities.mockResolvedValue(v01Capabilities({}, { assessment: true, media: false }))
    const off = mountView()
    await flushUi()
    expect(subtitle(off)).toBe('本部署未开启视频，暂无正式考试；可学习文章 / 外链课程并做练习。')
    expect(subtitle(off)).not.toContain('视频完成后开放')
    useLocale().setLocale('en')
    await nextTick()
    expect(subtitle(off)).toBe('Video is not enabled on this deployment, so there are no formal exams yet. You can study article / external-link courses and do practice.')

    app?.unmount()
    container?.remove()
    useLocale().setLocale('zh-CN')
    // A failed capabilities check (here: master flag off) keeps the original wording.
    h.capabilities.mockResolvedValue(v01Capabilities({ enabled: false }, { media: false }))
    const disabled = mountView()
    await flushUi()
    expect(disabled.querySelector('[data-testid="elearning-learner-status"]')?.textContent).toContain('feature_disabled')
    expect(subtitle(disabled)).toBe('学习必修或可见自学课程。考试仅在服务端确认视频完成后开放。')
  })

  it.each([
    { content: true, assessment: true, zh: '本部署未开启视频，暂无正式考试；可学习文章 / 外链课程并做练习。' },
    { content: true, assessment: false, zh: '本部署未开启视频，暂无正式考试；可学习文章 / 外链课程。' },
    { content: false, assessment: true, zh: '本部署未开启视频，暂无正式考试；可做练习。' },
    { content: false, assessment: false, zh: '本部署未开启视频，暂无正式考试。' },
  ])('names only the enabled no-video surfaces in the subtitle (content=$content, practice=$assessment)', async ({ content, assessment, zh }) => {
    // Practice is gated by isElearningPracticeReady (master + assessment); incentive keeps the
    // all-off case mounted without a feature_disabled failure.
    h.capabilities.mockResolvedValue(v01Capabilities({}, { content, assessment, media: false, incentive: true }))
    h.list.mockResolvedValue({ courses: [] })
    const root = mountView()
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-learner-status"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-learner-subtitle"]')?.textContent?.trim()).toBe(zh)
    expect(root.querySelector('[data-testid="elearning-practice-learner-section"]') !== null).toBe(assessment)
  })

  it('filters assessment variants only when assessment capability is unavailable', async () => {
    h.capabilities.mockResolvedValue(v01Capabilities({}, { assessment: false, media: false }))
    h.list.mockResolvedValue({ courses: [course(), contentCourse()] })
    const contentMode = mountView()
    await flushUi()
    expect(contentMode.querySelector(`[data-testid="elearning-course-${COURSE}"]`)).toBeNull()
    expect(contentMode.querySelector(`[data-testid="elearning-course-${COURSE_DONE}"]`)).not.toBeNull()
    expect(contentMode.querySelector('[data-testid="elearning-learner-status"]')).toBeNull()

    app?.unmount()
    container?.remove()
    h.capabilities.mockResolvedValue(v01Capabilities())
    h.list.mockResolvedValue({ courses: [course(), contentCourse()] })
    const assessmentMode = mountView()
    await flushUi()
    expect([...assessmentMode.querySelectorAll('[data-testid^="elearning-course-"]')].map(
      (element) => element.getAttribute('data-testid'),
    )).toEqual([
      `elearning-course-${COURSE}`,
      `elearning-course-${COURSE_DONE}`,
    ])
    expect(assessmentMode.querySelector('[data-testid="elearning-learner-status"]')).toBeNull()
  })

  it('filters assessment-only responses in content mode and fails closed on a disabled master flag', async () => {
    h.capabilities.mockResolvedValue(v01Capabilities({}, { media: false, incentive: true, analytics: true }))
    const root = mountView()
    await flushUi()
    expect(h.list).toHaveBeenCalledTimes(1)
    expect(h.startWatch).not.toHaveBeenCalled()
    expect(h.startExam).not.toHaveBeenCalled()
    expect(root.querySelector('[data-testid="elearning-learner-status"]')).toBeNull()
    expect(root.querySelector(`[data-testid="elearning-course-${COURSE}"]`)).toBeNull()
    expect(root.textContent).toContain('暂无可学习课程')

    app?.unmount()
    container?.remove()
    h.capabilities.mockResolvedValue(v01Capabilities({ enabled: false }))
    const disabled = mountView()
    await flushUi()
    expect(h.list).toHaveBeenCalledTimes(1)
    expect(h.startWatch).not.toHaveBeenCalled()
    expect(h.startExam).not.toHaveBeenCalled()
    expect(disabled.querySelector('[data-testid="elearning-learner-status"]')?.textContent).toContain('feature_disabled')
  })

  it('keeps an incentive-only wallet available without requesting course content', async () => {
    h.capabilities.mockResolvedValue(v01Capabilities({}, {
      content: false,
      assignment: false,
      assessment: false,
      incentive: true,
      media: false,
    }))
    const root = mountView()
    await flushUi()

    expect(root.querySelector('[data-testid="elearning-credit-wallet-balance"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="elearning-profile-summary"]')).not.toBeNull()
    expect(h.getProfile).toHaveBeenCalledWith(null, undefined, expect.any(Function))
    expect(root.querySelector('[data-testid="elearning-learner-status"]')).toBeNull()
    expect(h.list).not.toHaveBeenCalled()
    expect(h.startWatch).not.toHaveBeenCalled()
    expect(h.startExam).not.toHaveBeenCalled()
    expect(root.querySelector('[data-testid^="elearning-course-"]')).toBeNull()
  })

  it('mounts objective practice with assessment only without requesting media courses', async () => {
    h.capabilities.mockResolvedValue(v01Capabilities({}, {
      content: false,
      assignment: false,
      assessment: true,
      incentive: false,
      analytics: false,
      media: false,
    }))
    const root = mountView()
    await flushUi()

    expect(root.querySelector('[data-testid="elearning-practice-learner-section"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="elearning-learner-status"]')).toBeNull()
    expect(root.querySelector('[data-testid^="elearning-course-"]')).toBeNull()
    expect(h.list).not.toHaveBeenCalled()
    expect(h.listPractice).toHaveBeenCalledTimes(1)
  })

  it('does not leak stale queued beats from a stopped session into a new session', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.startWatch.mockImplementation(async () => {
      if (h.startWatch.mock.calls.length === 1) return watchState()
      return watchState({ sessionId: SESSION_B, lastSequence: 7 })
    })
    h.heartbeat.mockImplementation(async (_session: string, body: { sequence: number; positionMs: number; playing: boolean }) => {
      if (h.heartbeat.mock.calls.length === 1) await gate
      return watchState({
        lastSequence: body.sequence,
        lastClientPositionMs: body.positionMs,
        status: 'in_progress',
      })
    })

    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const firstVideo = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    Object.defineProperty(firstVideo, 'currentTime', { configurable: true, writable: true, value: 1 })
    firstVideo.dispatchEvent(new Event('play'))
    await flushUntil(() => h.heartbeat.mock.calls.length === 1)
    firstVideo.currentTime = 5
    firstVideo.dispatchEvent(new Event('ended'))
    await flushUi()
    expect(h.heartbeat).toHaveBeenCalledTimes(1)

    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    release()
    await flushUi(20)
    expect(h.heartbeat).toHaveBeenCalledTimes(1)
    expect(h.heartbeat.mock.calls[0]?.[0]).toBe(SESSION)

    const secondVideo = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    Object.defineProperty(secondVideo, 'currentTime', { configurable: true, writable: true, value: 0 })
    secondVideo.dispatchEvent(new Event('play'))
    await flushUntil(() => h.heartbeat.mock.calls.length === 2)
    expect(h.heartbeat.mock.calls[1]?.[0]).toBe(SESSION_B)
    expect(h.heartbeat.mock.calls[1]?.[1]).toEqual({ sequence: 8, positionMs: 0, playing: true })
    expect(h.heartbeat).toHaveBeenCalledTimes(2)
  })

  it('renders server-grounded 0..99 progress and keeps explicit not_started/completed labels', async () => {
    expect(elearningWatchProgressPercent(0, 5000)).toBe(0)
    expect(elearningWatchProgressPercent(1000, 5000)).toBe(20)
    expect(elearningWatchProgressPercent(5000, 5000)).toBe(99)
    expect(elearningLearnerVideoProgressLabel('not_started', 0, 5000, false)).toBe('Not started')
    expect(elearningLearnerVideoProgressLabel('in_progress', 0, 5000, true)).toBe('学习中 0%')
    expect(elearningLearnerVideoProgressLabel('in_progress', 5000, 5000, false)).toBe('In progress 99%')
    expect(elearningLearnerVideoProgressLabel('completed', 4500, 5000, false)).toBe('Completed')

    useLocale().setLocale('en')
    h.list.mockResolvedValue({
      courses: [
        course(),
        course({ courseId: COURSE_PROGRESS, video: vid({ status: 'in_progress', effectiveMs: 0 }) }),
        course({
          courseId: COURSE_DONE,
          video: vid({ status: 'completed', effectiveMs: 4500, maxPositionMs: 5000, completedAt: '2026-01-03T04:05:06.000Z' }),
        }),
      ],
    })
    const root = mountView()
    await flushUi()
    expect(progressText(root, COURSE)).toBe('Not started')
    expect(progressText(root, COURSE_PROGRESS)).toBe('In progress 0%')
    expect(progressText(root, COURSE_DONE)).toBe('Completed')
    expect(courseQuery<HTMLButtonElement>(root, COURSE_PROGRESS, 'elearning-start-exam').disabled).toBe(true)
    expect(courseQuery<HTMLButtonElement>(root, COURSE_DONE, 'elearning-start-exam').disabled).toBe(false)
    useLocale().setLocale('zh-CN')
    await nextTick()
    expect(progressText(root, COURSE_PROGRESS)).toBe('学习中 0%')
  })

  it('resumes from maxPositionMs without heartbeats, then updates only the active course from server state', async () => {
    h.list.mockResolvedValue({
      courses: [
        course(),
        course({ courseId: COURSE_PROGRESS, video: vid({ status: 'in_progress', effectiveMs: 1000, maxPositionMs: 1000 }) }),
      ],
    })
    h.startWatch.mockResolvedValue(watchState({
      lastClientPositionMs: 4000,
      effectiveMs: 1500,
      maxPositionMs: 1500,
    }))
    h.heartbeat.mockImplementation(async (_session: string, body: { sequence: number; positionMs: number; playing: boolean }) => watchState({
      lastSequence: body.sequence,
      lastClientPositionMs: body.positionMs,
      status: 'in_progress',
      effectiveMs: body.positionMs >= 5000 ? 5000 : 2000,
      maxPositionMs: body.positionMs >= 5000 ? 5000 : 2500,
    }))
    const root = mountView()
    await flushUi()
    expect(progressText(root, COURSE)).toBe('未开始')
    expect(progressText(root, COURSE_PROGRESS)).toBe('学习中 20%')
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-watch').click()
    await flushUi()

    const video = prepareVideo(courseQuery<HTMLVideoElement>(root, COURSE, 'elearning-learner-video'), Number.NaN, 0)
    video.dispatchEvent(new Event('loadedmetadata'))
    await flushUi()
    expect(video.currentTime).toBe(0)
    expect(h.heartbeat).not.toHaveBeenCalled()
    video.duration = 5
    dispatchSeekCycle(video, 'durationchange')
    await flushUi()
    expect(video.currentTime).toBe(1.5)
    expect(h.heartbeat).not.toHaveBeenCalled()
    expect(courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').disabled).toBe(true)

    video.dispatchEvent(new Event('play'))
    await flushUi()
    expect(progressText(root, COURSE)).toBe('学习中 40%')
    expect(progressText(root, COURSE_PROGRESS)).toBe('学习中 20%')
    h.heartbeat.mockClear()
    video.currentTime = 2
    video.dispatchEvent(new Event('seeking'))
    await flushUi()
    expect(heartbeatBodies()).toEqual([{ sequence: 3, positionMs: 2000, playing: false }])

    h.heartbeat.mockClear()
    h.startWatch.mockResolvedValue(watchState({
      sessionId: SESSION_B,
      lastSequence: 7,
      lastClientPositionMs: 12000,
      effectiveMs: 2000,
      maxPositionMs: 9000,
    }))
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-watch').click()
    await flushUi()
    const clamped = prepareVideo(courseQuery<HTMLVideoElement>(root, COURSE, 'elearning-learner-video'), 5, 0)
    dispatchSeekCycle(clamped, 'loadedmetadata')
    await flushUi()
    expect(clamped.currentTime).toBe(5)
    expect(h.heartbeat).not.toHaveBeenCalled()
    expect(courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').disabled).toBe(true)

    clamped.currentTime = 5
    clamped.dispatchEvent(new Event('ended'))
    await flushUi()
    expect(progressText(root, COURSE)).toBe('学习中 99%')
    expect(progressText(root, COURSE_PROGRESS)).toBe('学习中 20%')
    expect(progressText(root, COURSE)).not.toContain('已完成')
    expect(courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').disabled).toBe(true)
    expect(h.list).toHaveBeenCalledTimes(1)
  })

  it('shows Continue exam for a latest started attempt, hydrates server answers, and restores controls', async () => {
    expect(elearningLabel('learner.continueExam', false)).toBe('Continue exam')
    expect(elearningLabel('learner.continueExam', true)).toBe('继续考试')
    h.list.mockResolvedValue({
      courses: [completedVideoCourse({
        exam: {
          itemId: EXAM_ITEM,
          latestAttempt: {
            attemptId: ATTEMPT,
            attemptNo: 1,
            status: 'started',
            autoScore: null,
            totalScore: null,
            passed: null,
            startedAt: '2026-01-04T05:06:07.000Z',
            submittedAt: null,
            gradedAt: null,
          },
        },
      })],
    })
    h.startExam.mockResolvedValue({
      attemptId: ATTEMPT,
      attemptNo: 1,
      status: 'started',
      duplicate: true,
      paper: {
        domain: 'elearning.exam.paper.v1',
        version: 1,
        questions: [
          {
            position: 1,
            questionRevisionId: Q1,
            questionType: 'single_choice',
            prompt: 'Pick one',
            options: [
              { id: 'a', text: 'alpha' },
              { id: 'b', text: 'beta' },
            ],
            points: 5,
          },
          {
            position: 2,
            questionRevisionId: Q2,
            questionType: 'multiple_choice',
            prompt: 'Pick any',
            options: [
              { id: 'c', text: 'gamma' },
              { id: 'd', text: 'delta' },
            ],
            points: 5,
          },
        ],
      },
      answers: { [Q1]: ['a'], [Q2]: ['c'] },
    })
    useLocale().setLocale('en')
    const root = mountView()
    await flushUi()
    const examBtn = root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement
    expect(examBtn.textContent).toContain('Continue exam')
    expect(examBtn.textContent).not.toContain('Start exam')
    examBtn.click()
    await flushUi()
    expect(h.startExam).toHaveBeenCalledWith(EXAM_ITEM, expect.any(Function))
    expect(root.querySelector('[data-testid="elearning-exam-answer-progress"]')?.textContent).toBe('Answered 2 of 2')
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).checked).toBe(true)
    expect((root.querySelector('input[value="c"]') as HTMLInputElement).checked).toBe(true)
    expect((root.querySelector('[data-testid="elearning-submit-exam"]') as HTMLButtonElement).disabled).toBe(false)
  })

  it('renders an accessible countdown while keeping local zero display-only', async () => {
    const now = new Date('2026-08-26T09:00:00.000Z')
    const deadlineAt = new Date(now.getTime() + 65_000).toISOString()
    vi.setSystemTime(now)
    expect(elearningExamCountdown(65_000, false)).toBe('Time remaining 00:01:05')
    expect(elearningExamCountdown(-1, true)).toBe('剩余时间 00:00:00')
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    h.startExam.mockResolvedValue(examStartResult({ deadlineAt }))
    h.saveExam.mockImplementation(async (_attempt: string, savedAnswers: Record<string, string[]>) => (
      examStartResult({ deadlineAt, answers: savedAnswers })
    ))

    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi()

    const countdown = () => root.querySelector('[data-testid="elearning-exam-countdown"]') as HTMLElement | null
    expect(countdown()?.textContent).toBe('剩余时间 00:01:05')
    expect(countdown()?.getAttribute('role')).toBe('timer')
    expect(countdown()?.getAttribute('aria-live')).toBe('polite')
    expect(countdown()?.getAttribute('aria-label')).toBe('剩余时间 00:01:05')

    await vi.advanceTimersByTimeAsync(1000)
    await flushUi()
    expect(countdown()?.textContent).toBe('剩余时间 00:01:04')
    await vi.advanceTimersByTimeAsync(64_000)
    await flushUi()
    expect(countdown()?.textContent).toBe('剩余时间 00:00:00')
    expect(h.submitExam).not.toHaveBeenCalled()
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).disabled).toBe(false)

    selectOption(root, 'a')
    await flushUntil(() => h.saveExam.mock.calls.length === 1)
    const submit = root.querySelector('[data-testid="elearning-submit-exam"]') as HTMLButtonElement
    expect(submit.disabled).toBe(false)
    expect(h.submitExam).not.toHaveBeenCalled()
    submit.click()
    await confirmSubmit(root)
    await flushUntil(() => h.submitExam.mock.calls.length === 1)
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-exam-countdown"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-exam-result"]')).not.toBeNull()
  })

  it('does not render or schedule a countdown for an untimed attempt', async () => {
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-exam-countdown"]')).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('replaces the prior exam timer and clears it on unmount', async () => {
    const now = new Date('2026-08-26T09:00:00.000Z')
    vi.setSystemTime(now)
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    h.startExam
      .mockResolvedValueOnce(examStartResult({
        deadlineAt: new Date(now.getTime() + 60_000).toISOString(),
      }))
      .mockResolvedValueOnce(examStartResult({
        attemptId: ATTEMPT_B,
        deadlineAt: new Date(now.getTime() + 120_000).toISOString(),
      }))
    const root = mountView()
    await flushUi()
    const start = courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam')
    start.click()
    await flushUi()
    expect(vi.getTimerCount()).toBe(1)
    start.click()
    await flushUi()
    expect(h.startExam).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(1)
    expect(root.querySelector('[data-testid="elearning-exam-countdown"]')?.textContent)
      .toBe('剩余时间 00:02:00')

    app?.unmount()
    app = null
    expect(vi.getTimerCount()).toBe(0)
  })

  it('locks the attempt, drops a queued draft, and preserves the server-expiry message', async () => {
    let rejectSave!: (error: unknown) => void
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    h.startExam.mockResolvedValue(examStartResult({
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    h.saveExam.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectSave = reject
    }))

    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi()
    selectOption(root, 'a')
    await flushUntil(() => h.saveExam.mock.calls.length === 1)
    selectOption(root, 'b')
    await flushUi()
    expect(h.saveExam).toHaveBeenCalledTimes(1)

    rejectSave(new ElearningApiError('attempt_expired', 409))
    await flushUntil(() => (
      root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? ''
    ).includes('服务端已结束本次限时考试'))
    await flushUi()
    expect(h.saveExam).toHaveBeenCalledTimes(1)
    expect(h.list).toHaveBeenCalledTimes(2)
    expect(root.querySelector('[data-testid="elearning-exam-countdown"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent)
      .toBe('服务端已结束本次限时考试，答卷已锁定。')
    expect((root.querySelector('input[value="b"]') as HTMLInputElement).disabled).toBe(true)
    expect((root.querySelector('[data-testid="elearning-submit-exam"]') as HTMLButtonElement).disabled).toBe(true)

    h.startExam.mockResolvedValueOnce(examStartResult({
      attemptId: ATTEMPT_B,
      attemptNo: 2,
    }))
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUntil(() => h.startExam.mock.calls.length === 2)
    await flushUi()
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).disabled).toBe(false)
    expect((root.querySelector('[data-testid="elearning-submit-exam"]') as HTMLButtonElement).disabled).toBe(true)
  })

  it('aborts switching exams when the drained draft expires on the server', async () => {
    const examItemB = '45454545-4545-4454-8454-454545454545'
    let rejectSave!: (error: unknown) => void
    h.list.mockResolvedValue({
      courses: [
        completedVideoCourse(),
        completedVideoCourse({
          courseId: COURSE_DONE,
          exam: { itemId: examItemB, latestAttempt: null },
        }),
      ],
    })
    h.startExam.mockResolvedValue(examStartResult({
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    h.saveExam.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectSave = reject
    }))

    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi()
    selectOption(root, 'a')
    await flushUntil(() => h.saveExam.mock.calls.length === 1)
    courseQuery<HTMLButtonElement>(root, COURSE_DONE, 'elearning-start-exam').click()
    await flushUi()
    expect(h.startExam).toHaveBeenCalledTimes(1)

    rejectSave(new ElearningApiError('attempt_expired', 409))
    await flushUntil(() => h.list.mock.calls.length === 2)
    await flushUi()
    expect(h.startExam).toHaveBeenCalledTimes(1)
    expect(root.querySelector(`[data-version="${VERSION}"] [data-testid="elearning-exam-form"]`)).not.toBeNull()
    expect(root.querySelector(`[data-version="${COURSE_DONE}"] [data-testid="elearning-exam-form"]`)).toBeNull()
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).disabled).toBe(true)
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent)
      .toBe('服务端已结束本次限时考试，答卷已锁定。')
  })

  it('treats submit expiry as authoritative and refreshes without exposing raw error data', async () => {
    const deadlineAt = new Date(Date.now() + 60_000).toISOString()
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    h.startExam.mockResolvedValue(examStartResult({ deadlineAt }))
    h.saveExam.mockImplementation(async (_attempt: string, savedAnswers: Record<string, string[]>) => (
      examStartResult({ deadlineAt, answers: savedAnswers })
    ))
    h.submitExam.mockRejectedValue(new ElearningApiError('attempt_expired', 409))

    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi()
    selectOption(root, 'a')
    await flushUntil(() => h.saveExam.mock.calls.length === 1)
    const submit = root.querySelector('[data-testid="elearning-submit-exam"]') as HTMLButtonElement
    submit.click()
    await confirmSubmit(root)
    await flushUntil(() => h.submitExam.mock.calls.length === 1)
    await flushUi()

    expect(h.list).toHaveBeenCalledTimes(2)
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent)
      .toBe('服务端已结束本次限时考试，答卷已锁定。')
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent)
      .not.toContain('attempt_expired')
    expect(root.querySelector('[data-testid="elearning-exam-countdown"]')).toBeNull()
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).disabled).toBe(true)
    expect(submit.disabled).toBe(true)
  })

  it('shows a localized expiry from start and refreshes only when a listed attempt exists', async () => {
    h.list.mockResolvedValue({
      courses: [completedVideoCourse({
        exam: {
          itemId: EXAM_ITEM,
          latestAttempt: {
            attemptId: ATTEMPT,
            attemptNo: 1,
            status: 'started',
            autoScore: null,
            totalScore: null,
            passed: null,
            startedAt: '2026-08-26T09:00:00.000Z',
            submittedAt: null,
            gradedAt: null,
          },
        },
      })],
    })
    h.startExam.mockRejectedValue(new ElearningApiError('attempt_expired', 409))
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUntil(() => h.list.mock.calls.length === 2)
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent)
      .toBe('服务端已结束本次限时考试，答卷已锁定。')
    expect(root.querySelector('[data-testid="elearning-exam-form"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-exam-countdown"]')).toBeNull()
  })

  it('serializes slow draft saves so an older request cannot overwrite a newer change', async () => {
    const releases: Array<() => void> = []
    h.saveExam.mockImplementation(async (_attemptId: string, answers: Record<string, string[]>) => {
      await new Promise<void>((resolve) => {
        releases.push(resolve)
      })
      return {
        attemptId: ATTEMPT,
        attemptNo: 1,
        status: 'started',
        duplicate: false,
        paper: {
          domain: 'elearning.exam.paper.v1',
          version: 1,
          questions: [{
            position: 1,
            questionRevisionId: Q1,
            questionType: 'single_choice',
            prompt: 'Pick one',
            options: [
              { id: 'a', text: 'alpha' },
              { id: 'b', text: 'beta' },
            ],
            points: 10,
          }],
        },
        answers,
      }
    })
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).click()
    await flushUi()
    selectOption(root, 'a')
    await flushUntil(() => h.saveExam.mock.calls.length === 1)
    selectOption(root, 'b')
    await flushUi()
    expect(h.saveExam).toHaveBeenCalledTimes(1)
    expect(h.saveExam.mock.calls[0]?.[1]).toEqual({ [Q1]: ['a'] })
    releases[0]?.()
    await flushUntil(() => h.saveExam.mock.calls.length === 2)
    expect(h.saveExam.mock.calls[1]?.[1]).toEqual({ [Q1]: ['b'] })
    releases[1]?.()
    await flushUi()
    expect(h.saveExam.mock.calls.map((call) => call[1])).toEqual([{ [Q1]: ['a'] }, { [Q1]: ['b'] }])
  })

  it('waits for queued draft saves before submit and still posts the current answer map', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.saveExam.mockImplementation(async (_attemptId: string, answers: Record<string, string[]>) => {
      if (h.saveExam.mock.calls.length === 1) await gate
      return {
        attemptId: ATTEMPT,
        attemptNo: 1,
        status: 'started',
        duplicate: false,
        paper: {
          domain: 'elearning.exam.paper.v1',
          version: 1,
          questions: [{
            position: 1,
            questionRevisionId: Q1,
            questionType: 'single_choice',
            prompt: 'Pick one',
            options: [
              { id: 'a', text: 'alpha' },
              { id: 'b', text: 'beta' },
            ],
            points: 10,
          }],
        },
        answers,
      }
    })
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).click()
    await flushUi()
    selectOption(root, 'a')
    await flushUntil(() => h.saveExam.mock.calls.length === 1)
    ;(root.querySelector('[data-testid="elearning-submit-exam"]') as HTMLButtonElement).click()
    await confirmSubmit(root)
    await flushUi()
    expect(h.submitExam).not.toHaveBeenCalled()
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).disabled).toBe(true)
    release()
    await flushUntil(() => h.submitExam.mock.calls.length === 1)
    expect(h.saveExam).toHaveBeenCalledWith(ATTEMPT, { [Q1]: ['a'] }, expect.any(Function))
    expect(h.submitExam).toHaveBeenCalledWith(ATTEMPT, { [Q1]: ['a'] }, expect.any(Function))
  })

  it('keeps local selections after a save failure, shows a values-free error, and retries later', async () => {
    h.saveExam
      .mockRejectedValueOnce(new ElearningApiError('unavailable', 503))
      .mockResolvedValue({
        attemptId: ATTEMPT,
        attemptNo: 1,
        status: 'started',
        duplicate: false,
        paper: {
          domain: 'elearning.exam.paper.v1',
          version: 1,
          questions: [{
            position: 1,
            questionRevisionId: Q1,
            questionType: 'single_choice',
            prompt: 'Pick one',
            options: [
              { id: 'a', text: 'alpha' },
              { id: 'b', text: 'beta' },
            ],
            points: 10,
          }],
        },
        answers: { [Q1]: ['b'] },
      })
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).click()
    await flushUi()
    selectOption(root, 'a')
    await flushUntil(() => (root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? '').includes('unavailable'))
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).checked).toBe(true)
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent).toBe('失败：unavailable（503）')
    expect(root.querySelector('[data-testid="elearning-exam-form"]')).not.toBeNull()
    selectOption(root, 'b')
    await flushUntil(() => h.saveExam.mock.calls.length === 2)
    await flushUi()
    expect(h.saveExam.mock.calls[1]?.[1]).toEqual({ [Q1]: ['b'] })
    expect((root.querySelector('input[value="b"]') as HTMLInputElement).checked).toBe(true)
    expect(root.querySelector('[data-testid="elearning-learner-status"]')).toBeNull()
  })

  it('does not surface a delayed save failure from a previous attempt', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.saveExam.mockImplementation(async (attempt: string, answers: Record<string, string[]>) => {
      if (h.saveExam.mock.calls.length === 1) await gate
      return {
        attemptId: attempt,
        attemptNo: 1,
        status: 'started',
        duplicate: false,
        paper: {
          domain: 'elearning.exam.paper.v1',
          version: 1,
          questions: [{
            position: 1,
            questionRevisionId: Q1,
            questionType: 'single_choice',
            prompt: 'Pick one',
            options: [
              { id: 'a', text: 'alpha' },
              { id: 'b', text: 'beta' },
            ],
            points: 10,
          }],
        },
        answers,
      }
    })
    h.startExam
      .mockResolvedValueOnce({
        attemptId: ATTEMPT,
        attemptNo: 1,
        status: 'started',
        duplicate: false,
        paper: {
          domain: 'elearning.exam.paper.v1',
          version: 1,
          questions: [{
            position: 1,
            questionRevisionId: Q1,
            questionType: 'single_choice',
            prompt: 'Pick one',
            options: [
              { id: 'a', text: 'alpha' },
              { id: 'b', text: 'beta' },
            ],
            points: 10,
          }],
        },
        answers: { [Q1]: [] },
      })
      .mockResolvedValueOnce({
        attemptId: ATTEMPT_B,
        attemptNo: 2,
        status: 'started',
        duplicate: false,
        paper: {
          domain: 'elearning.exam.paper.v1',
          version: 1,
          questions: [{
            position: 1,
            questionRevisionId: Q1,
            questionType: 'single_choice',
            prompt: 'Pick one',
            options: [
              { id: 'a', text: 'alpha' },
              { id: 'b', text: 'beta' },
            ],
            points: 10,
          }],
        },
        answers: { [Q1]: [] },
      })
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).click()
    await flushUi()
    selectOption(root, 'a')
    await flushUntil(() => h.saveExam.mock.calls.length === 1)
    ;(root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).click()
    await flushUi()
    expect(h.startExam).toHaveBeenCalledTimes(1)
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).checked).toBe(true)
    release()
    await flushUntil(() => h.startExam.mock.calls.length === 2)
    await flushUi()
    expect(h.startExam.mock.calls[1]?.[0]).toBe(EXAM_ITEM)
    expect(h.saveExam.mock.calls[0]?.[0]).toBe(ATTEMPT)
    expect(root.querySelector('[data-testid="elearning-learner-status"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-exam-form"]')).not.toBeNull()
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).checked).toBe(false)
  })

  it('clears a stale autosave error after a successful submit of the current local answers', async () => {
    h.saveExam.mockRejectedValue(new ElearningApiError('unavailable', 503))
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).click()
    await flushUi()
    selectOption(root, 'a')
    await flushUntil(() => (root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? '').includes('unavailable'))
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).checked).toBe(true)
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent).toBe('失败：unavailable（503）')
    expect((root.querySelector('[data-testid="elearning-submit-exam"]') as HTMLButtonElement).disabled).toBe(false)
    ;(root.querySelector('[data-testid="elearning-submit-exam"]') as HTMLButtonElement).click()
    await confirmSubmit(root)
    await flushUntil(() => h.submitExam.mock.calls.length === 1)
    await flushUi()
    expect(h.saveExam).toHaveBeenCalledWith(ATTEMPT, { [Q1]: ['a'] }, expect.any(Function))
    expect(h.submitExam).toHaveBeenCalledWith(ATTEMPT, { [Q1]: ['a'] }, expect.any(Function))
    expect(root.querySelector('[data-testid="elearning-exam-form"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-exam-result"]')?.textContent).toContain('得分 10 / 10')
    expect(root.querySelector('[data-testid="elearning-learner-status"]')).toBeNull()
  })

  it('flushes a coalesced newer draft before starting another exam', async () => {
    const EXAM_ITEM_B = '45454545-4545-4454-8454-454545454545'
    const releases: Array<() => void> = []
    h.saveExam.mockImplementation(async (_attemptId: string, answers: Record<string, string[]>) => {
      await new Promise<void>((resolve) => {
        releases.push(resolve)
      })
      return {
        attemptId: ATTEMPT,
        attemptNo: 1,
        status: 'started',
        duplicate: false,
        paper: {
          domain: 'elearning.exam.paper.v1',
          version: 1,
          questions: [{
            position: 1,
            questionRevisionId: Q1,
            questionType: 'single_choice',
            prompt: 'Pick one',
            options: [
              { id: 'a', text: 'alpha' },
              { id: 'b', text: 'beta' },
            ],
            points: 10,
          }],
        },
        answers,
      }
    })
    h.startExam
      .mockResolvedValueOnce({
        attemptId: ATTEMPT,
        attemptNo: 1,
        status: 'started',
        duplicate: false,
        paper: {
          domain: 'elearning.exam.paper.v1',
          version: 1,
          questions: [{
            position: 1,
            questionRevisionId: Q1,
            questionType: 'single_choice',
            prompt: 'Pick one',
            options: [
              { id: 'a', text: 'alpha' },
              { id: 'b', text: 'beta' },
            ],
            points: 10,
          }],
        },
        answers: { [Q1]: [] },
      })
      .mockResolvedValueOnce({
        attemptId: ATTEMPT_B,
        attemptNo: 1,
        status: 'started',
        duplicate: false,
        paper: {
          domain: 'elearning.exam.paper.v1',
          version: 1,
          questions: [{
            position: 1,
            questionRevisionId: Q1,
            questionType: 'single_choice',
            prompt: 'Pick one',
            options: [
              { id: 'a', text: 'alpha' },
              { id: 'b', text: 'beta' },
            ],
            points: 10,
          }],
        },
        answers: { [Q1]: [] },
      })
    h.list.mockResolvedValue({
      courses: [
        completedVideoCourse(),
        completedVideoCourse({
          courseId: COURSE_DONE,
          exam: { itemId: EXAM_ITEM_B, latestAttempt: null },
        }),
      ],
    })
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi()
    selectOption(root, 'a')
    await flushUntil(() => h.saveExam.mock.calls.length === 1)
    selectOption(root, 'b')
    await flushUi()
    expect(h.saveExam).toHaveBeenCalledTimes(1)
    expect(h.startExam).toHaveBeenCalledTimes(1)
    courseQuery<HTMLButtonElement>(root, COURSE_DONE, 'elearning-start-exam').click()
    await flushUi()
    expect(h.startExam).toHaveBeenCalledTimes(1)
    expect(courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').disabled).toBe(true)
    expect(courseQuery<HTMLButtonElement>(root, COURSE_DONE, 'elearning-start-exam').disabled).toBe(true)
    expect((root.querySelector('input[value="b"]') as HTMLInputElement).disabled).toBe(true)
    expect((root.querySelector('input[value="b"]') as HTMLInputElement).checked).toBe(true)
    expect(root.querySelector(`[data-version="${VERSION}"] [data-testid="elearning-exam-form"]`)).not.toBeNull()
    releases[0]?.()
    await flushUntil(() => h.saveExam.mock.calls.length === 2)
    expect(h.startExam).toHaveBeenCalledTimes(1)
    expect(h.saveExam.mock.calls[1]?.[0]).toBe(ATTEMPT)
    expect(h.saveExam.mock.calls[1]?.[1]).toEqual({ [Q1]: ['b'] })
    releases[1]?.()
    await flushUntil(() => h.startExam.mock.calls.length === 2)
    await flushUi()
    expect(h.saveExam.mock.calls.map((call) => [call[0], call[1]])).toEqual([
      [ATTEMPT, { [Q1]: ['a'] }],
      [ATTEMPT, { [Q1]: ['b'] }],
    ])
    expect(h.startExam.mock.calls[1]?.[0]).toBe(EXAM_ITEM_B)
    expect(h.saveExam.mock.invocationCallOrder[1]).toBeLessThan(h.startExam.mock.invocationCallOrder[1])
    expect(root.querySelector(`[data-version="${VERSION}"] [data-testid="elearning-exam-form"]`)).toBeNull()
    expect(root.querySelector(`[data-version="${COURSE_DONE}"] [data-testid="elearning-exam-form"]`)).not.toBeNull()
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).checked).toBe(false)
    expect((root.querySelector('input[value="b"]') as HTMLInputElement).checked).toBe(false)
    expect(root.querySelector('[data-testid="elearning-learner-status"]')).toBeNull()
  })

  it('aborts starting another exam when the queued draft save fails', async () => {
    const EXAM_ITEM_B = '45454545-4545-4454-8454-454545454545'
    let release!: (error: unknown) => void
    const gate = new Promise<void>((_resolve, reject) => {
      release = reject
    })
    h.saveExam.mockImplementation(async (_attemptId: string, answers: Record<string, string[]>) => {
      await gate
      return {
        attemptId: ATTEMPT,
        attemptNo: 1,
        status: 'started',
        duplicate: false,
        paper: {
          domain: 'elearning.exam.paper.v1',
          version: 1,
          questions: [{
            position: 1,
            questionRevisionId: Q1,
            questionType: 'single_choice',
            prompt: 'Pick one',
            options: [
              { id: 'a', text: 'alpha' },
              { id: 'b', text: 'beta' },
            ],
            points: 10,
          }],
        },
        answers,
      }
    })
    h.list.mockResolvedValue({
      courses: [
        completedVideoCourse(),
        completedVideoCourse({
          courseId: COURSE_DONE,
          exam: { itemId: EXAM_ITEM_B, latestAttempt: null },
        }),
      ],
    })
    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-exam').click()
    await flushUi()
    selectOption(root, 'a')
    await flushUntil(() => h.saveExam.mock.calls.length === 1)
    courseQuery<HTMLButtonElement>(root, COURSE_DONE, 'elearning-start-exam').click()
    await flushUi()
    expect(h.startExam).toHaveBeenCalledTimes(1)
    expect(courseQuery<HTMLButtonElement>(root, COURSE_DONE, 'elearning-start-exam').disabled).toBe(true)
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).disabled).toBe(true)
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).checked).toBe(true)
    release(new ElearningApiError('unavailable', 503))
    await flushUntil(() => (root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? '').includes('unavailable'))
    await flushUi()
    expect(h.startExam).toHaveBeenCalledTimes(1)
    expect(h.startExam.mock.calls[0]?.[0]).toBe(EXAM_ITEM)
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent).toBe('失败：unavailable（503）')
    expect(root.querySelector(`[data-version="${VERSION}"] [data-testid="elearning-exam-form"]`)).not.toBeNull()
    expect(root.querySelector(`[data-version="${COURSE_DONE}"] [data-testid="elearning-exam-form"]`)).toBeNull()
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).checked).toBe(true)
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).disabled).toBe(false)
    courseQuery<HTMLButtonElement>(root, COURSE_DONE, 'elearning-start-exam').click()
    await flushUi()
    expect(h.startExam).toHaveBeenCalledTimes(1)
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent).toBe('失败：unavailable（503）')
    expect((root.querySelector('input[value="a"]') as HTMLInputElement).checked).toBe(true)
  })

  it('renews the playback ticket before expiry', async () => {
    h.ticket
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token', ttlSeconds: 60 }))
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token.renewed', ttlSeconds: 60 }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    expect(videoSrc(video)).toContain(elearningPlaybackSourceUrl('play.token'))
    expect(h.ticket).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(TICKET_RENEWAL_LEAD_MS - 1000)
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1000)
    await flushUntil(() => videoSrc(video).includes(elearningPlaybackSourceUrl('play.token.renewed')))
    expect(h.ticket).toHaveBeenCalledTimes(2)
    expect(h.ticket.mock.calls[1]?.[0]).toBe(VIDEO)
  })

  it('does not install or renew a ticket at or below the min renewal delay', async () => {
    h.ticket.mockResolvedValue(playbackTicket({
      token: 'play.token.short',
      ttlSeconds: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUntil(() => (root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? '').includes('request_failed'))
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent).toBe('失败：request_failed（0）')
    expect(root.querySelector('[data-testid="elearning-learner-video"]')).toBeNull()
    await vi.advanceTimersByTimeAsync(TICKET_RENEWAL_MIN_DELAY_MS * 2)
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(1)
    expect(h.heartbeat).not.toHaveBeenCalled()
  })

  it('does not install a renewed short-ttl ticket or keep renewing', async () => {
    h.ticket
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token', ttlSeconds: 60 }))
      .mockResolvedValueOnce(playbackTicket({
        token: 'play.token.short',
        ttlSeconds: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    expect(videoSrc(video)).toContain(elearningPlaybackSourceUrl('play.token'))
    await vi.advanceTimersByTimeAsync(TICKET_RENEWAL_LEAD_MS)
    await flushUntil(() => (root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? '').includes('request_failed'))
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent).toBe('失败：request_failed（0）')
    expect(videoSrc(video)).toContain(elearningPlaybackSourceUrl('play.token'))
    expect(videoSrc(video)).not.toContain('play.token.short')
    await vi.advanceTimersByTimeAsync(TICKET_RENEWAL_LEAD_MS + TICKET_RENEWAL_MIN_DELAY_MS * 3)
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(2)
  })

  it('does not install a ticket whose remaining expiresAt lifetime is at or below the min delay', async () => {
    h.ticket.mockResolvedValue(playbackTicket({
      token: 'play.token.short-remaining',
      ttlSeconds: 60,
      expiresAt: new Date(Date.now() + TICKET_RENEWAL_MIN_DELAY_MS).toISOString(),
    }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUntil(() => (root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? '').includes('request_failed'))
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent).toBe('失败：request_failed（0）')
    expect(root.querySelector('[data-testid="elearning-learner-video"]')).toBeNull()
    await vi.advanceTimersByTimeAsync(TICKET_RENEWAL_MIN_DELAY_MS * 2)
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(1)
    expect(h.heartbeat).not.toHaveBeenCalled()
  })

  it('renews a six-second ticket at 5s and not at 4s', async () => {
    h.ticket.mockImplementation(async () => playbackTicket({
      token: `play.token.${h.ticket.mock.calls.length}`,
      ttlSeconds: 6,
      expiresAt: new Date(Date.now() + 6_000).toISOString(),
    }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    expect(videoSrc(video)).toContain(elearningPlaybackSourceUrl('play.token.1'))
    expect(h.ticket).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(TICKET_RENEWAL_MIN_DELAY_MS - 1000)
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    await flushUntil(() => h.ticket.mock.calls.length === 2)
    await flushUi()
    expect(videoSrc(video)).toContain(elearningPlaybackSourceUrl('play.token.2'))
    expect(h.ticket).toHaveBeenCalledTimes(2)
  })

  it('preserves playing position across ticket renewal without synthetic heartbeat credit', async () => {
    h.ticket
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token', ttlSeconds: 60 }))
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token.renewed', ttlSeconds: 60 }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = prepareVideo(
      root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement,
      5,
      0,
    )
    Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: false })
    Object.defineProperty(video, 'ended', { configurable: true, writable: true, value: false })
    vi.spyOn(video, 'play').mockResolvedValue(undefined as void)
    video.dispatchEvent(new Event('play'))
    await flushUi()
    expect(heartbeatBodies()).toEqual([{ sequence: 2, positionMs: 0, playing: true }])

    video.currentTime = 2
    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS)
    await flushUntil(() => videoSrc(video).includes(elearningPlaybackSourceUrl('play.token.renewed')))
    expect(h.ticket).toHaveBeenCalledTimes(2)
    await drainHeartbeats()
    await flushUi(20)

    h.heartbeat.mockClear()
    simulateTicketSrcReload(video)
    await flushUi(20)
    expect(h.heartbeat).not.toHaveBeenCalled()
    expect(video.currentTime).toBe(2)

    vi.advanceTimersByTime(ELEARNING_WATCH_HEARTBEAT_INTERVAL_MS)
    await flushUi()
    expect(heartbeatBodies()).toEqual([expect.objectContaining({ positionMs: 2000, playing: true })])
  })

  it('preserves paused intent across ticket renewal without a pause beat', async () => {
    h.ticket
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token', ttlSeconds: 60 }))
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token.renewed', ttlSeconds: 60 }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = prepareVideo(
      root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement,
      5,
      0,
    )
    Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: false })
    Object.defineProperty(video, 'ended', { configurable: true, writable: true, value: false })
    video.dispatchEvent(new Event('play'))
    await flushUi()
    video.currentTime = 2
    Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: true })
    video.dispatchEvent(new Event('pause'))
    await flushUi()
    expect(heartbeatBodies().at(-1)).toEqual({ sequence: 3, positionMs: 2000, playing: false })

    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS)
    await flushUntil(() => videoSrc(video).includes(elearningPlaybackSourceUrl('play.token.renewed')))
    h.heartbeat.mockClear()
    simulateTicketSrcReload(video)
    await flushUi()
    expect(h.heartbeat).not.toHaveBeenCalled()
    expect(video.currentTime).toBe(2)

    vi.advanceTimersByTime(ELEARNING_WATCH_HEARTBEAT_INTERVAL_MS * 3)
    await flushUi()
    expect(h.heartbeat).not.toHaveBeenCalled()
  })

  it('discards a stale in-flight renewal after switching courses and clears the prior timer', async () => {
    let releaseRenewal!: () => void
    const renewalGate = new Promise<void>((resolve) => {
      releaseRenewal = resolve
    })
    h.list.mockResolvedValue({
      courses: [
        course(),
        course({ courseId: COURSE_PROGRESS, video: vid({ itemId: VIDEO_B }) }),
      ],
    })
    h.startWatch.mockImplementation(async (itemId: string) => {
      if (itemId === VIDEO_B) return watchState({ sessionId: SESSION_B, lastSequence: 7 })
      return watchState()
    })
    h.ticket.mockImplementation(async (itemId: string) => {
      if (itemId === VIDEO_B) return playbackTicket({ token: 'play.token.b', itemId: VIDEO_B, ttlSeconds: 60 })
      if (h.ticket.mock.calls.filter((call) => call[0] === VIDEO).length === 1) {
        return playbackTicket({ token: 'play.token.a', ttlSeconds: 60 })
      }
      await renewalGate
      return playbackTicket({ token: 'play.token.a-stale', ttlSeconds: 60 })
    })

    const root = mountView()
    await flushUi()
    courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-watch').click()
    await flushUi()
    const firstVideo = courseQuery<HTMLVideoElement>(root, COURSE, 'elearning-learner-video')
    expect(videoSrc(firstVideo)).toContain(elearningPlaybackSourceUrl('play.token.a'))

    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS)
    await flushUntil(() => h.ticket.mock.calls.length === 2)

    courseQuery<HTMLButtonElement>(root, COURSE_PROGRESS, 'elearning-start-watch').click()
    await flushUi()
    const secondVideo = courseQuery<HTMLVideoElement>(root, COURSE_PROGRESS, 'elearning-learner-video')
    expect(videoSrc(secondVideo)).toContain(elearningPlaybackSourceUrl('play.token.b'))
    expect(courseEl(root, COURSE).querySelector('[data-testid="elearning-learner-video"]')).toBeNull()

    releaseRenewal()
    await flushUi(20)
    expect(videoSrc(secondVideo)).toContain(elearningPlaybackSourceUrl('play.token.b'))
    expect(videoSrc(secondVideo)).not.toContain('play.token.a-stale')
    expect(h.ticket.mock.calls.map((call) => call[0])).toEqual([VIDEO, VIDEO, VIDEO_B])

    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS)
    await flushUntil(() => h.ticket.mock.calls.length === 4)
    expect(h.ticket.mock.calls[3]?.[0]).toBe(VIDEO_B)
    expect(videoSrc(secondVideo)).toContain(elearningPlaybackSourceUrl('play.token.b'))
  })

  it('invalidates in-flight ticket renewal and clears timers on unmount', async () => {
    let releaseRenewal!: () => void
    const renewalGate = new Promise<void>((resolve) => {
      releaseRenewal = resolve
    })
    h.ticket.mockImplementation(async () => {
      if (h.ticket.mock.calls.length === 1) return playbackTicket({ token: 'play.token', ttlSeconds: 60 })
      await renewalGate
      return playbackTicket({ token: 'play.token.unmounted', ttlSeconds: 60 })
    })
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    video.dispatchEvent(new Event('play'))
    await flushUi()

    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS)
    await flushUntil(() => h.ticket.mock.calls.length === 2)
    h.heartbeat.mockClear()
    app?.unmount()
    app = null
    releaseRenewal()
    await flushUi(20)
    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS * 2)
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(2)
    expect(h.heartbeat).not.toHaveBeenCalled()
  })

  it('stops renewal and background heartbeats after a values-free ticket failure', async () => {
    h.ticket
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token', ttlSeconds: 60 }))
      .mockRejectedValueOnce(new ElearningApiError('unavailable', 503))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = prepareVideo(
      root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement,
      5,
      0,
    )
    Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: false })
    video.dispatchEvent(new Event('play'))
    await flushUi()

    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS)
    await flushUntil(() => (root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? '').includes('unavailable'))
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent).toBe('失败：unavailable（503）')
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent).not.toMatch(/\d{1,3}(?:\.\d{1,3}){3}/)

    h.heartbeat.mockClear()
    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS + ELEARNING_WATCH_HEARTBEAT_INTERVAL_MS * 3)
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(2)
    expect(h.heartbeat).not.toHaveBeenCalled()
  })

  it('fails closed when a current-context renewal returns a mismatched itemId and stops heartbeats', async () => {
    h.ticket
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token', ttlSeconds: 60 }))
      .mockResolvedValueOnce(playbackTicket({
        token: 'play.token.mismatch',
        ttlSeconds: 60,
        itemId: VIDEO_B,
      }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = prepareVideo(
      root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement,
      5,
      0,
    )
    Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: false })
    video.dispatchEvent(new Event('play'))
    await flushUi()

    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS)
    await flushUntil(() => (root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? '').includes('request_failed'))
    const statusText = root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? ''
    expect(statusText).toBe('失败：request_failed（0）')
    expect(statusText).not.toContain(VIDEO)
    expect(statusText).not.toContain(VIDEO_B)
    expect(videoSrc(video)).toContain(elearningPlaybackSourceUrl('play.token'))
    expect(videoSrc(video)).not.toContain('play.token.mismatch')

    h.heartbeat.mockClear()
    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS + ELEARNING_WATCH_HEARTBEAT_INTERVAL_MS * 3)
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(2)
    expect(h.heartbeat).not.toHaveBeenCalled()
  })

  it('renews completed-course replay tickets without sending heartbeat credit', async () => {
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    h.startWatch.mockResolvedValue(watchState({
      sessionId: null,
      status: 'completed',
      lastSequence: 9,
      lastClientPositionMs: 5000,
      effectiveMs: 4500,
      maxPositionMs: 5000,
    }))
    h.ticket
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token', ttlSeconds: 60 }))
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token.renewed', ttlSeconds: 60 }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = prepareVideo(
      root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement,
      5,
      0,
    )
    Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: false })
    Object.defineProperty(video, 'ended', { configurable: true, writable: true, value: false })
    vi.spyOn(video, 'play').mockResolvedValue(undefined as void)
    video.dispatchEvent(new Event('play'))
    await flushUi()
    expect(h.heartbeat).not.toHaveBeenCalled()
    expect(videoSrc(video)).toContain(elearningPlaybackSourceUrl('play.token'))

    video.currentTime = 2
    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS)
    await flushUntil(() => videoSrc(video).includes(elearningPlaybackSourceUrl('play.token.renewed')))
    expect(h.ticket).toHaveBeenCalledTimes(2)
    simulateTicketSrcReload(video)
    await flushUi(20)
    expect(video.currentTime).toBe(2)
    vi.advanceTimersByTime(ELEARNING_WATCH_HEARTBEAT_INTERVAL_MS * 3)
    await flushUi()
    expect(h.heartbeat).not.toHaveBeenCalled()
  })

  it('does not issue a ticket after unmounting a late initial watch', async () => {
    let releaseWatch!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseWatch = resolve
    })
    h.startWatch.mockImplementation(async () => {
      await gate
      return watchState()
    })
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUntil(() => h.startWatch.mock.calls.length === 1)
    app?.unmount()
    app = null
    releaseWatch()
    await flushUi(20)
    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS * 2)
    await flushUi()
    expect(h.ticket).not.toHaveBeenCalled()
    expect(h.heartbeat).not.toHaveBeenCalled()
  })

  it('does not install a late initial ticket or schedule renewal after unmount', async () => {
    let releaseTicket!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseTicket = resolve
    })
    h.ticket.mockImplementation(async () => {
      await gate
      return playbackTicket({ token: 'play.token.late' })
    })
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUntil(() => h.ticket.mock.calls.length === 1)
    expect(root.querySelector('[data-testid="elearning-learner-video"]')).toBeNull()
    app?.unmount()
    app = null
    releaseTicket()
    await flushUi(20)
    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS * 2)
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(1)
    expect(h.heartbeat).not.toHaveBeenCalled()
  })

  it('does not start watch while an exam start is in flight', async () => {
    let releaseExam!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseExam = resolve
    })
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    h.startExam.mockImplementation(async () => {
      await gate
      return {
        attemptId: ATTEMPT,
        attemptNo: 1,
        status: 'started',
        duplicate: false,
        paper: {
          domain: 'elearning.exam.paper.v1',
          version: 1,
          questions: [{
            position: 1,
            questionRevisionId: Q1,
            questionType: 'single_choice',
            prompt: 'Pick one',
            options: [
              { id: 'a', text: 'alpha' },
              { id: 'b', text: 'beta' },
            ],
            points: 10,
          }],
        },
        answers: { [Q1]: [] },
      }
    })
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).click()
    await flushUntil(() => h.startExam.mock.calls.length === 1)
    const watchBtn = root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement
    watchBtn.disabled = false
    watchBtn.click()
    await flushUi()
    expect(h.startWatch).not.toHaveBeenCalled()
    expect(h.ticket).not.toHaveBeenCalled()
    releaseExam()
    await flushUntil(() => root.querySelector('[data-testid="elearning-exam-form"]') != null)
    expect(h.startWatch).not.toHaveBeenCalled()
  })

  it('keeps the original exam answers when another tab switches enterprise before the submit result is delivered', async () => {
    const token = (tenantId: string) => `header.${btoa(JSON.stringify({ sub: 'learner', tenantId }))}.signature`
    localStorage.setItem('auth_token', token('org-a'))
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    h.submitExam.mockImplementationOnce(async () => {
      await gate
      return { attemptId: ATTEMPT, attemptNo: 1, status: 'graded', autoScore: 10, totalScore: 10, passed: true, duplicate: false }
    })
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).click()
    await flushUi()
    selectOption(root, 'a')
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-submit-exam"]') as HTMLButtonElement).click()
    await confirmSubmit(root)
    await flushUntil(() => h.submitExam.mock.calls.length === 1)
    const reads = h.list.mock.calls.length
    localStorage.setItem('auth_token', token('org-b'))
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    release()
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-session-org-stale"]')).not.toBeNull()
    expect(root.querySelector<HTMLElement>('[data-testid="elearning-exam-page"]')?.style.display).toBe('none')
    expect(root.querySelector<HTMLElement>('.elearning-learner')?.style.display).toBe('none')
    expect(root.querySelector<HTMLInputElement>('[data-testid="elearning-exam-form"] input[value="a"]')?.checked).toBe(true)
    expect(root.querySelector('[data-testid="elearning-exam-result"]')).toBeNull()
    expect(h.list).toHaveBeenCalledTimes(reads)
  })

  it('does not start watch while exam submit is in flight', async () => {
    let releaseSubmit!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseSubmit = resolve
    })
    h.list.mockResolvedValue({ courses: [completedVideoCourse()] })
    h.submitExam.mockImplementation(async () => {
      await gate
      return {
        attemptId: ATTEMPT,
        attemptNo: 1,
        status: 'graded',
        autoScore: 10,
        totalScore: 10,
        passed: true,
        duplicate: false,
      }
    })
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-exam"]') as HTMLButtonElement).click()
    await flushUi()
    selectOption(root, 'a')
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-submit-exam"]') as HTMLButtonElement).click()
    await confirmSubmit(root)
    await flushUntil(() => h.submitExam.mock.calls.length === 1)
    const watchBtn = root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement
    watchBtn.disabled = false
    watchBtn.click()
    await flushUi()
    expect(h.startWatch).not.toHaveBeenCalled()
    expect(h.ticket).not.toHaveBeenCalled()
    releaseSubmit()
    await flushUntil(() => root.querySelector('[data-testid="elearning-exam-result"]') != null)
    expect(h.startWatch).not.toHaveBeenCalled()
  })

  it('does not let a late initial ticket from a previous course install after a switch', async () => {
    let releaseTicket!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseTicket = resolve
    })
    h.list.mockResolvedValue({
      courses: [
        course(),
        course({ courseId: COURSE_PROGRESS, video: vid({ itemId: VIDEO_B }) }),
      ],
    })
    h.startWatch.mockImplementation(async (itemId: string) => {
      if (itemId === VIDEO_B) return watchState({ sessionId: SESSION_B, lastSequence: 7 })
      return watchState()
    })
    h.ticket.mockImplementation(async (itemId: string) => {
      if (itemId === VIDEO_B) return playbackTicket({ token: 'play.token.b', itemId: VIDEO_B, ttlSeconds: 60 })
      await gate
      return playbackTicket({ token: 'play.token.a-late', ttlSeconds: 60 })
    })
    const root = mountView()
    await flushUi()
    const firstStart = courseQuery<HTMLButtonElement>(root, COURSE, 'elearning-start-watch')
    firstStart.click()
    await flushUntil(() => h.ticket.mock.calls.length === 1)
    expect(courseEl(root, COURSE).querySelector('[data-testid="elearning-learner-video"]')).toBeNull()

    const secondStart = courseQuery<HTMLButtonElement>(root, COURSE_PROGRESS, 'elearning-start-watch')
    secondStart.disabled = false
    secondStart.click()
    await flushUi()
    expect(h.startWatch.mock.calls.map((call) => call[0])).toEqual([VIDEO, VIDEO_B])
    expect(videoSrc(courseQuery<HTMLVideoElement>(root, COURSE_PROGRESS, 'elearning-learner-video')))
      .toContain(elearningPlaybackSourceUrl('play.token.b'))
    expect(courseEl(root, COURSE).querySelector('[data-testid="elearning-learner-video"]')).toBeNull()

    releaseTicket()
    await flushUi(20)
    const secondVideo = courseQuery<HTMLVideoElement>(root, COURSE_PROGRESS, 'elearning-learner-video')
    expect(videoSrc(secondVideo)).toContain(elearningPlaybackSourceUrl('play.token.b'))
    expect(videoSrc(secondVideo)).not.toContain('play.token.a-late')
    expect(h.ticket.mock.calls.map((call) => call[0])).toEqual([VIDEO, VIDEO_B])
    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS)
    await flushUntil(() => h.ticket.mock.calls.length === 3)
    expect(h.ticket.mock.calls[2]?.[0]).toBe(VIDEO_B)
  })

  it('fails closed when the initial ticket itemId does not match the requested item', async () => {
    h.ticket.mockResolvedValue(playbackTicket({
      token: 'play.token.mismatch',
      itemId: VIDEO_B,
    }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUntil(() => (root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? '').includes('request_failed'))
    const statusText = root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? ''
    expect(statusText).toBe('失败：request_failed（0）')
    expect(statusText).not.toContain(VIDEO)
    expect(statusText).not.toContain(VIDEO_B)
    expect(root.querySelector('[data-testid="elearning-learner-video"]')).toBeNull()
    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS * 2)
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(1)
    expect(h.heartbeat).not.toHaveBeenCalled()
  })

  it('never installs an already-expired initial ticket', async () => {
    h.ticket.mockResolvedValue(playbackTicket({
      token: 'play.token.expired',
      ttlSeconds: 60,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUntil(() => (root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? '').includes('request_failed'))
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent).toBe('失败：request_failed（0）')
    expect(root.querySelector('[data-testid="elearning-learner-video"]')).toBeNull()
    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS * 2)
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(1)
    expect(h.heartbeat).not.toHaveBeenCalled()
  })

  it('never installs an expired renewed ticket and stops further renewal', async () => {
    h.ticket
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token', ttlSeconds: 60 }))
      .mockResolvedValueOnce(playbackTicket({
        token: 'play.token.expired',
        ttlSeconds: 60,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement
    expect(videoSrc(video)).toContain(elearningPlaybackSourceUrl('play.token'))
    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS)
    await flushUntil(() => (root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? '').includes('request_failed'))
    expect(root.querySelector('[data-testid="elearning-learner-status"]')?.textContent).toBe('失败：request_failed（0）')
    expect(videoSrc(video)).toContain(elearningPlaybackSourceUrl('play.token'))
    expect(videoSrc(video)).not.toContain('play.token.expired')
    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS + TICKET_RENEWAL_MIN_DELAY_MS * 3)
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(2)
  })

  it('renews no later than the local ttl boundary when expiresAt is skewed far ahead', async () => {
    h.ticket.mockImplementation(async () => playbackTicket({
      token: `play.token.${h.ticket.mock.calls.length}`,
      ttlSeconds: 60,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS - 1000)
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(2000)
    await flushUntil(() => h.ticket.mock.calls.length === 2)
    expect(h.ticket).toHaveBeenCalledTimes(2)
  })

  it('clears renewal suppression after a values-free playback src error', async () => {
    h.ticket
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token', ttlSeconds: 60 }))
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token.renewed', ttlSeconds: 60 }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = prepareVideo(
      root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement,
      5,
      0,
    )
    Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: false })
    Object.defineProperty(video, 'ended', { configurable: true, writable: true, value: false })
    video.dispatchEvent(new Event('play'))
    await flushUi()

    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS)
    await flushUntil(() => videoSrc(video).includes(elearningPlaybackSourceUrl('play.token.renewed')))
    h.heartbeat.mockClear()
    video.dispatchEvent(new Event('error'))
    await flushUi()
    const statusText = root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? ''
    expect(statusText).toBe('失败：request_failed（0）')
    expect(statusText).not.toMatch(/\d{1,3}(?:\.\d{1,3}){3}/)
    expect(root.querySelector('[data-testid="elearning-learner-video"]')).toBeNull()

    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS + ELEARNING_WATCH_HEARTBEAT_INTERVAL_MS * 3)
    await flushUi()
    expect(h.ticket).toHaveBeenCalledTimes(2)
    expect(h.heartbeat).not.toHaveBeenCalled()
  })

  it('keeps play intent when renewal arrives during seeking without synthetic credit', async () => {
    h.ticket
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token', ttlSeconds: 60 }))
      .mockResolvedValueOnce(playbackTicket({ token: 'play.token.renewed', ttlSeconds: 60 }))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    const video = prepareVideo(
      root.querySelector('[data-testid="elearning-learner-video"]') as HTMLVideoElement,
      5,
      0,
    )
    Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: false })
    Object.defineProperty(video, 'ended', { configurable: true, writable: true, value: false })
    vi.spyOn(video, 'play').mockResolvedValue(undefined as void)
    video.dispatchEvent(new Event('play'))
    await flushUi()
    expect(heartbeatBodies()).toEqual([{ sequence: 2, positionMs: 0, playing: true }])

    video.currentTime = 2
    video.dispatchEvent(new Event('seeking'))
    await flushUi()
    expect(heartbeatBodies().at(-1)).toEqual({ sequence: 3, positionMs: 2000, playing: false })

    h.heartbeat.mockClear()
    vi.advanceTimersByTime(TICKET_RENEWAL_LEAD_MS)
    await flushUntil(() => videoSrc(video).includes(elearningPlaybackSourceUrl('play.token.renewed')))
    await drainHeartbeats()
    expect(h.heartbeat).not.toHaveBeenCalled()
    simulateTicketSrcReload(video)
    await flushUi(20)
    expect(h.heartbeat).not.toHaveBeenCalled()
    expect(video.currentTime).toBe(2)
    expect(video.play).toHaveBeenCalled()

    vi.advanceTimersByTime(ELEARNING_WATCH_HEARTBEAT_INTERVAL_MS)
    await flushUi()
    expect(heartbeatBodies()).toEqual([expect.objectContaining({ positionMs: 2000, playing: true })])
  })
})

describe('ElearningLearnerView organization context', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null
  const realReload = elearningSessionOrgPage.reload
  const reload = vi.fn()

  function mountView() {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(ElearningLearnerView)
    app.mount(container)
    return container
  }

  function statusText(root: HTMLElement): string {
    return root.querySelector('[data-testid="elearning-learner-status"]')?.textContent ?? ''
  }

  beforeEach(() => {
    useLocale().setLocale('zh-CN')
    elearningSessionOrgPage.reload = reload
    reload.mockReset()
    sessionOrgFake.load.mockReset()
    sessionOrgFake.switch.mockReset()
    h.capabilities.mockReset()
    h.list.mockReset()
    h.capabilities.mockRejectedValue(new ElearningApiError('ORG_CONTEXT_REQUIRED', 403))
  })

  afterEach(() => {
    app?.unmount()
    container?.remove()
    app = null
    container = null
    elearningSessionOrgPage.reload = realReload
    sessionOrgFake.orgs = []
    sessionOrgFake.currentOrgId = null
    useLocale().setLocale('en')
    vi.clearAllMocks()
  })

  it('explains a 403 ORG_CONTEXT_REQUIRED in Chinese instead of printing the raw code', async () => {
    const root = mountView()
    await flushUntil(() => statusText(root).length > 0)
    expect(statusText(root)).toBe('当前账号没有唯一的有效组织：没有组织请联系管理员加入组织；属于多个组织请先在上方选择组织。')
    expect(statusText(root)).not.toContain('ORG_CONTEXT_REQUIRED')
    expect(root.querySelector('.elearning-status--error')).not.toBeNull()
    expect(h.list).not.toHaveBeenCalled()
  })

  it('keeps the generic failure text for any other 403 code and for the org code on another status', async () => {
    h.capabilities.mockReset().mockRejectedValue(new ElearningApiError('forbidden', 403))
    const root = mountView()
    await flushUntil(() => statusText(root).length > 0)
    expect(statusText(root)).toBe('失败：forbidden（403）')
    app?.unmount()
    container?.remove()
    h.capabilities.mockReset().mockRejectedValue(new ElearningApiError('ORG_CONTEXT_REQUIRED', 400))
    const second = mountView()
    await flushUntil(() => statusText(second).length > 0)
    expect(statusText(second)).toBe('失败：ORG_CONTEXT_REQUIRED（400）')
  })

  it('renders the English explanation under the English locale', async () => {
    useLocale().setLocale('en')
    const root = mountView()
    await flushUntil(() => statusText(root).length > 0)
    expect(statusText(root)).toContain('does not have exactly one active organization')
  })

  it('shows no organization selector to a single-organization member', async () => {
    sessionOrgFake.orgs = ['org-a']
    sessionOrgFake.currentOrgId = 'org-a'
    const root = mountView()
    await flushUi()
    expect(sessionOrgFake.load).toHaveBeenCalledTimes(1)
    expect(root.querySelector('[data-testid="session-org-switcher"]')).toBeNull()
    expect(root.querySelector('select[name="sessionOrgId"]')).toBeNull()
  })

  it('lets a multi-organization member pick an organization and reloads only after an accepted switch', async () => {
    sessionOrgFake.orgs = ['org-a', 'org-b']
    const root = mountView()
    await flushUntil(() => statusText(root).length > 0)
    const switcher = root.querySelector('[data-testid="session-org-switcher"]') as HTMLElement
    expect(switcher).not.toBeNull()
    expect(switcher.textContent).toContain('请选择组织')
    // The selector sits above the status line the 403 message points at ("在上方选择组织").
    const status = root.querySelector('[data-testid="elearning-learner-status"]') as HTMLElement
    expect(switcher.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const select = switcher.querySelector('select') as HTMLSelectElement
    expect(Array.from(select.options).map((option) => option.value)).toEqual(['', 'org-a', 'org-b'])

    sessionOrgFake.switch.mockResolvedValueOnce(false)
    select.value = 'org-b'
    select.dispatchEvent(new Event('change'))
    await flushUi()
    expect(sessionOrgFake.switch).toHaveBeenLastCalledWith('org-b')
    expect(reload).not.toHaveBeenCalled()

    expect(root.querySelector('[data-testid="elearning-session-org-stale"]')).toBeNull()

    sessionOrgFake.switch.mockResolvedValueOnce(true)
    select.value = 'org-a'
    select.dispatchEvent(new Event('change'))
    await flushUi()
    expect(sessionOrgFake.switch).toHaveBeenLastCalledWith('org-a')
    // Accepted switch: nothing is discarded automatically. The page is marked stale (inert)
    // and only the banner's button reloads — exam answer drafts may still be on screen.
    expect(reload).not.toHaveBeenCalled()
    const banner = document.querySelector('[data-testid="elearning-session-org-stale"]') as HTMLElement
    expect(banner?.textContent).toContain('放弃未保存内容并重新加载')
    expect(root.querySelector('.elearning-learner')?.hasAttribute('inert')).toBe(true)
    ;(banner.querySelector('[data-testid="elearning-session-org-reload"]') as HTMLButtonElement).click()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('tells a single-organization member with a pre-membership token to sign in again', async () => {
    sessionOrgFake.orgs = ['org-a']
    const root = mountView()
    await flushUntil(() => statusText(root).length > 0)
    expect(statusText(root)).toBe('您的登录状态早于组织归属，请退出后重新登录。')
    expect(root.querySelector('[data-testid="session-org-switcher"]')).toBeNull()
  })

  it('disables the organization selector while a learner action is in flight', async () => {
    sessionOrgFake.orgs = ['org-a', 'org-b']
    sessionOrgFake.currentOrgId = 'org-a'
    h.capabilities.mockReset().mockResolvedValue(v01Capabilities())
    h.list.mockReset().mockResolvedValue({ courses: [course()] })
    h.startWatch.mockReset().mockReturnValue(new Promise(() => {}))
    const root = mountView()
    await flushUi()
    const select = root.querySelector('[data-testid="session-org-switcher"] select') as HTMLSelectElement
    expect(select.disabled).toBe(false)
    ;(root.querySelector('[data-testid="elearning-start-watch"]') as HTMLButtonElement).click()
    await flushUi()
    expect(h.startWatch).toHaveBeenCalledTimes(1)
    expect(select.disabled).toBe(true)
  })
})

describe('formatElearningDate (F13)', () => {
  it('formats an ISO instant in local time as YYYY-MM-DD HH:mm for zh', () => {
    expect(formatElearningDate(new Date(2026, 0, 2, 3, 4, 59).toISOString(), true)).toBe('2026-01-02 03:04')
    expect(formatElearningDate(new Date(2026, 11, 31, 23, 59).toISOString(), true)).toBe('2026-12-31 23:59')
  })

  it('uses the en medium date + short time when the viewer is not zh', () => {
    const text = formatElearningDate(new Date(2026, 7, 25, 9, 5).toISOString(), false)
    expect(text).toContain('Aug 25, 2026')
    expect(text).not.toContain('T')
  })

  it('is null-safe and returns unparseable values unchanged', () => {
    expect(formatElearningDate(null, true)).toBe('')
    expect(formatElearningDate(undefined, true)).toBe('')
    expect(formatElearningDate('', true)).toBe('')
    expect(formatElearningDate('   ', false)).toBe('')
    expect(formatElearningDate('not-a-date', true)).toBe('not-a-date')
    expect(formatElearningDate('2026-13-45T99:00:00Z', false)).toBe('2026-13-45T99:00:00Z')
  })
})
