import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App as VueApp } from 'vue'
import { useLocale } from '../src/composables/useLocale'

const h = vi.hoisted(() => ({
  capabilities: vi.fn(),
  onboarding: vi.fn(),
  upload: vi.fn(),
  listPublishedExams: vi.fn(),
  publish: vi.fn(),
  assign: vi.fn(),
  listScopeCourses: vi.fn(),
  getScope: vi.fn(),
  setScope: vi.fn(),
  createBank: vi.fn(),
  listBanks: vi.fn(),
  listQuestions: vi.fn(),
  importQuestions: vi.fn(),
  createQuestion: vi.fn(),
  publishPaper: vi.fn(),
  publishExam: vi.fn(),
  createPractice: vi.fn(),
  listPractice: vi.fn(),
  searchAssignees: vi.fn(),
  searchScopeOptions: vi.fn(),
}))

vi.mock('../src/services/elearningOnboarding', () => ({ getOnboardingOverview: h.onboarding }))

vi.mock('../src/services/elearning', async () => {
  const actual = await vi.importActual<typeof import('../src/services/elearning')>('../src/services/elearning')
  return {
    ...actual,
    getElearningCapabilities: h.capabilities,
    uploadElearningMedia: h.upload,
    publishElearningCourse: h.publish,
    listElearningPublishedExams: h.listPublishedExams,
    assignElearningDirect: h.assign,
    listElearningScopeCourses: h.listScopeCourses,
    getElearningCourseScope: h.getScope,
    setElearningCourseScope: h.setScope,
    searchElearningScopeOptions: h.searchScopeOptions,
  }
})

vi.mock('../src/services/elearningAssessmentAdmin', async () => {
  const actual = await vi.importActual<typeof import('../src/services/elearningAssessmentAdmin')>(
    '../src/services/elearningAssessmentAdmin',
  )
  return {
    ...actual,
    createElearningQuestionBank: h.createBank,
    listElearningQuestionBanks: h.listBanks,
    listElearningBankQuestions: h.listQuestions,
    importElearningQuestionBankXlsx: h.importQuestions,
    createElearningBankQuestion: h.createQuestion,
    publishElearningFixedPaper: h.publishPaper,
    publishElearningPaperExam: h.publishExam,
  }
})

vi.mock('../src/services/elearningContent', async () => {
  const actual = await vi.importActual<typeof import('../src/services/elearningContent')>(
    '../src/services/elearningContent',
  )
  return { ...actual, searchElearningAssignees: h.searchAssignees }
})

vi.mock('../src/services/elearningPractice', async () => {
  const actual = await vi.importActual<typeof import('../src/services/elearningPractice')>(
    '../src/services/elearningPractice',
  )
  return {
    ...actual,
    createElearningPracticeSet: h.createPractice,
    listElearningPracticeSets: h.listPractice,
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

import { ElearningApiError } from '../src/services/elearning'
import { elearningSessionOrgPage } from '../src/composables/useElearningSessionOrg'
import ElearningAdminView from '../src/views/ElearningAdminView.vue'

const REQUEST = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const SOURCE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const LOCAL = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const LOCAL_SECOND = '14141414-1414-4141-8141-141414141414'
const VERSION = '22222222-2222-4222-8222-222222222222'
const VIDEO = '33333333-3333-4333-8333-333333333333'
const EXAM_ITEM = '44444444-4444-4444-8444-444444444444'
const EXAM = '55555555-5555-4555-8555-555555555555'
const MEDIA = '66666666-6666-4666-8666-666666666666'
const COURSE = '11111111-1111-4111-8111-111111111111'
const ASSIGNMENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const MEMBER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const SHA256 = 'ab'.repeat(32)
const BANK = '71717171-7171-4171-8171-717171717171'
const SECOND_BANK = '72727272-7272-4272-8272-727272727272'
const QUESTION_REVISION = '81818181-8181-4181-8181-818181818181'
const SECOND_QUESTION_REVISION = '82828282-8282-4282-8282-828282828282'
const PAPER = '91919191-9191-4191-8191-919191919191'

async function flushUi(cycles = 8): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function fillInput(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  el.value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function operationStageText(root: HTMLElement): string | null {
  return root.querySelector('[data-testid="elearning-admin-operation-stage"]')?.textContent?.trim() ?? null
}

function selectedFileText(root: HTMLElement): string | null {
  return root.querySelector('[data-testid="elearning-admin-selected-file"]')?.textContent?.trim() ?? null
}

describe('ElearningAdminView', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null
  let uuidSpy: ReturnType<typeof vi.spyOn> | null = null

  function mountView() {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(ElearningAdminView)
    app.mount(container)
    return container
  }

  beforeEach(() => {
    useLocale().setLocale('zh-CN')
    h.capabilities.mockReset()
    h.onboarding.mockReset().mockRejectedValue(new ElearningApiError('feature_disabled', 404))
    h.upload.mockReset()
    h.listPublishedExams.mockReset()
    h.createQuestion.mockReset()
    h.publish.mockReset()
    h.assign.mockReset()
    h.listScopeCourses.mockReset().mockResolvedValue([{ courseId: COURSE, title: '示范课' }])
    h.searchScopeOptions.mockReset().mockResolvedValue({ items: [], hasMore: false })
    h.getScope.mockReset().mockResolvedValue({ courseId: COURSE, revision: 0, rules: [] })
    h.setScope.mockReset().mockResolvedValue({
      courseId: COURSE, scopeId: SOURCE, revisionId: LOCAL, revision: 1, ruleIds: [MEMBER],
    })
    h.createBank.mockReset()
    h.listBanks.mockReset()
    h.listQuestions.mockReset()
    h.importQuestions.mockReset()
    h.publishPaper.mockReset()
    h.publishExam.mockReset()
    h.createPractice.mockReset()
    h.listPractice.mockReset()
    h.listPractice.mockResolvedValue({ practiceSets: [] })
    h.capabilities.mockResolvedValue({
      enabled: true,
      capabilities: {
        content: true,
        assignment: true,
        assessment: true,
        incentive: false,
        analytics: false,
        media: true,
      },
    })
    let n = 0
    const ids = [LOCAL, REQUEST, SOURCE, LOCAL_SECOND]
    uuidSpy = vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => ids[n++] ?? LOCAL_SECOND)
    h.upload.mockResolvedValue({
      id: MEDIA,
      status: 'ready',
      durationMs: 4500,
      sizeBytes: 12,
      sha256: SHA256,
    })
    h.publish.mockResolvedValue({
      courseId: COURSE,
      courseVersionId: VERSION,
      videoItemId: VIDEO,
      examItemId: EXAM_ITEM,
      examId: EXAM,
      status: 'published',
      questionCount: 1,
      totalScore: 1,
    })
    h.assign.mockResolvedValue({
      assignmentId: ASSIGNMENT,
      memberId: MEMBER,
      duplicate: false,
    })
    h.createBank.mockResolvedValue({ bankId: SECOND_BANK })
    h.listBanks.mockResolvedValue({
      items: [{
        bankId: BANK,
        title: '安全题库',
        questionCount: 1,
        createdAt: '2026-08-26T00:00:00.000Z',
        updatedAt: '2026-08-26T00:00:00.000Z',
      }],
      page: 1,
      pageSize: 50,
      total: 1,
    })
    h.listQuestions.mockResolvedValue({
      bank: { bankId: BANK, title: '安全题库' },
      items: [{
        questionId: COURSE,
        questionRevisionId: QUESTION_REVISION,
        revision: 2,
        questionType: 'single_choice',
        prompt: '请选择安全做法',
        options: [
          { id: 'a', text: '佩戴护具' },
          { id: 'b', text: '忽略警示' },
        ],
        correctOptionIds: ['a'],
        points: 5,
        explanation: '按作业规范佩戴护具。',
        createdAt: '2026-08-26T00:00:00.000Z',
      }],
      page: 1,
      pageSize: 100,
      total: 1,
    })
    h.importQuestions.mockResolvedValue({ importedCount: 1 })
    h.publishPaper.mockResolvedValue({
      paperId: PAPER,
      status: 'published',
      itemCount: 1,
      totalPoints: 5,
    })
    h.publishExam.mockResolvedValue({
      examId: EXAM,
      paperId: PAPER,
      status: 'published',
      totalPoints: 5,
    })
  })

  afterEach(() => {
    app?.unmount()
    container?.remove()
    app = null
    container = null
    uuidSpy?.mockRestore()
    useLocale().setLocale('en')
    vi.clearAllMocks()
  })

  async function fillMinimum(root: HTMLDivElement, assignee: string | null = 'user-1'): Promise<void> {
    await flushUi()
    const fileInput = root.querySelector('[data-testid="elearning-admin-file"]') as HTMLInputElement
    const file = new File([new Uint8Array([1, 2, 3])], 'demo.mp4', { type: 'video/mp4' })
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] })
    fileInput.dispatchEvent(new Event('change'))
    fillInput(root.querySelector('[data-testid="elearning-admin-title-input"]') as HTMLInputElement, '示范课')
    fillInput(root.querySelector('[data-testid="elearning-admin-prompt-0"]') as HTMLTextAreaElement, '选择正确项')
    const optionTexts = root.querySelectorAll('.elearning-option input[type="text"]')
    fillInput(optionTexts[0] as HTMLInputElement, '是')
    fillInput(optionTexts[1] as HTMLInputElement, '否')
    const correct = root.querySelector('.elearning-option input[type="radio"]') as HTMLInputElement
    correct.checked = true
    correct.dispatchEvent(new Event('change', { bubbles: true }))
    fillInput(root.querySelector('[data-testid="elearning-admin-pass-score"]') as HTMLInputElement, '1')
    fillInput(root.querySelector('[data-testid="elearning-admin-max-attempts"]') as HTMLInputElement, '2')
    if (assignee !== null) {
      fillInput(root.querySelector('[data-testid="elearning-admin-target"]') as HTMLInputElement, assignee)
    }
    await flushUi()
  }

  function expectParkedSurfacesAbsent(text: string): void {
    expect(text).not.toContain('班级')
    expect(text).not.toContain('排课')
    expect(text).not.toContain('教室')
    expect(text).not.toContain('Class schedule')
  }

  it('renders English admin chrome when locale is en and excludes parked surfaces', async () => {
    useLocale().setLocale('en')
    const root = mountView()
    await flushUi()
    const text = root.textContent ?? ''
    expect(text).toContain('Cloud Classroom Admin')
    expect(text).toContain('Course title')
    expect(text).toContain('Objective questions')
    expect(text).toContain('Passing score')
    expect(text).toContain('Maximum attempts')
    expect(text).toContain('Assignee')
    expect(text).toContain('Publish and assign')
    expect(text).not.toContain('云课堂管理')
    expect(text).not.toContain('课程标题')
    expect(text).not.toContain('发布并指派')
    expect(root.querySelector('.elearning-option input[type="radio"]')?.getAttribute('aria-label')).toBe('Correct answer a')
    expect(root.querySelector('.elearning-option input[type="text"]')?.getAttribute('aria-label')).toBe('Option 1')
    expectParkedSurfacesAbsent(text)
  })

  it('renders Chinese admin chrome when locale is zh-CN and excludes parked surfaces', async () => {
    useLocale().setLocale('zh-CN')
    const root = mountView()
    await flushUi()
    const text = root.textContent ?? ''
    expect(text).toContain('云课堂管理')
    expect(text).toContain('课程标题')
    expect(text).toContain('客观题')
    expect(text).toContain('及格分')
    expect(text).toContain('最大尝试次数')
    expect(text).toContain('指派对象')
    expect(text).toContain('发布并指派')
    expect(text).not.toContain('Cloud Classroom Admin')
    expect(text).not.toContain('Course title')
    expect(text).not.toContain('Publish and assign')
    expect(root.querySelector('.elearning-option input[type="radio"]')?.getAttribute('aria-label')).toBe('正确答案 a')
    expect(root.querySelector('.elearning-option input[type="text"]')?.getAttribute('aria-label')).toBe('选项 1')
    expectParkedSurfacesAbsent(text)
  })

  it('switches admin chrome live when locale changes', async () => {
    useLocale().setLocale('en')
    const root = mountView()
    await flushUi()
    expect(root.textContent).toContain('Cloud Classroom Admin')
    expect(root.textContent).toContain('Publish and assign')
    expect(root.querySelector('.elearning-option input[type="radio"]')?.getAttribute('aria-label')).toBe('Correct answer a')

    useLocale().setLocale('zh-CN')
    await nextTick()
    expect(root.textContent).toContain('云课堂管理')
    expect(root.textContent).toContain('发布并指派')
    expect(root.textContent).not.toContain('Cloud Classroom Admin')
    expect(root.textContent).not.toContain('Publish and assign')
    expect(root.querySelector('.elearning-option input[type="radio"]')?.getAttribute('aria-label')).toBe('正确答案 a')
    expect(root.querySelector('.elearning-option input[type="text"]')?.getAttribute('aria-label')).toBe('选项 1')
  })

  it('surfaces English validation when the MP4 is missing', async () => {
    useLocale().setLocale('en')
    const root = mountView()
    await flushUi()
    fillInput(root.querySelector('[data-testid="elearning-admin-title-input"]') as HTMLInputElement, 'Demo')
    fillInput(root.querySelector('[data-testid="elearning-admin-prompt-0"]') as HTMLTextAreaElement, 'Pick')
    const optionTexts = root.querySelectorAll('.elearning-option input[type="text"]')
    fillInput(optionTexts[0] as HTMLInputElement, 'Yes')
    fillInput(optionTexts[1] as HTMLInputElement, 'No')
    const correct = root.querySelector('.elearning-option input[type="radio"]') as HTMLInputElement
    correct.checked = true
    correct.dispatchEvent(new Event('change', { bubbles: true }))
    fillInput(root.querySelector('[data-testid="elearning-admin-target"]') as HTMLInputElement, 'user-1')
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-admin-status"]')?.textContent).toBe('Please select an MP4 file.')
    expect(h.upload).not.toHaveBeenCalled()
    expect(h.publish).not.toHaveBeenCalled()
  })

  function questionOptionTexts(root: HTMLElement, qIndex: number): string[] {
    return [...root.querySelectorAll(`[data-testid="elearning-admin-question-${qIndex}"] .elearning-option input[type="text"]`)]
      .map((el) => (el as HTMLInputElement).value)
  }

  function switchQuestionType(root: HTMLElement, qIndex: number, value: string): void {
    fillInput(root.querySelector(`[data-testid="elearning-admin-question-${qIndex}"] select`) as HTMLSelectElement, value)
  }

  it('uses English True/False defaults on true_false switch, publishes them, and preserves other option text', async () => {
    useLocale().setLocale('en')
    const root = mountView()
    await fillMinimum(root)
    ;(root.querySelector('[data-testid="elearning-admin-add-question"]') as HTMLButtonElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-admin-question-1"]')).toBeTruthy()
    fillInput(root.querySelector('[data-testid="elearning-admin-prompt-1"]') as HTMLTextAreaElement, 'Second prompt')
    const secondOptions = root.querySelectorAll('[data-testid="elearning-admin-question-1"] .elearning-option input[type="text"]')
    fillInput(secondOptions[0] as HTMLInputElement, 'Alpha')
    fillInput(secondOptions[1] as HTMLInputElement, 'Beta')
    const secondCorrect = root.querySelector('[data-testid="elearning-admin-question-1"] input[type="radio"]') as HTMLInputElement
    secondCorrect.checked = true
    secondCorrect.dispatchEvent(new Event('change', { bubbles: true }))

    switchQuestionType(root, 0, 'true_false')
    await flushUi()
    expect(questionOptionTexts(root, 0)).toEqual(['True', 'False'])
    expect(questionOptionTexts(root, 1)).toEqual(['Alpha', 'Beta'])

    const trueCorrect = root.querySelector('[data-testid="elearning-admin-question-0"] input[value="true"]') as HTMLInputElement
    trueCorrect.checked = true
    trueCorrect.dispatchEvent(new Event('change', { bubbles: true }))
    ;(root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).click()
    await flushUi(12)

    const publishBody = h.publish.mock.calls[0]?.[0] as {
      questions: Array<{ questionType: string; options: Array<{ id: string; text: string }> }>
    }
    expect(publishBody.questions[0]).toMatchObject({
      questionType: 'true_false',
      options: [
        { id: 'true', text: 'True' },
        { id: 'false', text: 'False' },
      ],
    })
    expect(publishBody.questions[1]).toMatchObject({
      options: [
        { id: 'a', text: 'Alpha' },
        { id: 'b', text: 'Beta' },
      ],
    })
  })

  it('uses Chinese 正确/错误 defaults on true_false switch and publishes them', async () => {
    useLocale().setLocale('zh-CN')
    const root = mountView()
    await fillMinimum(root)
    switchQuestionType(root, 0, 'true_false')
    await flushUi()
    expect(questionOptionTexts(root, 0)).toEqual(['正确', '错误'])
    expect(questionOptionTexts(root, 0)).not.toEqual(['True', 'False'])

    const trueCorrect = root.querySelector('[data-testid="elearning-admin-question-0"] input[value="true"]') as HTMLInputElement
    trueCorrect.checked = true
    trueCorrect.dispatchEvent(new Event('change', { bubbles: true }))
    ;(root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).click()
    await flushUi(12)

    const publishBody = h.publish.mock.calls[0]?.[0] as {
      questions: Array<{ questionType: string; options: Array<{ id: string; text: string }> }>
    }
    expect(publishBody.questions[0]).toMatchObject({
      questionType: 'true_false',
      options: [
        { id: 'true', text: '正确' },
        { id: 'false', text: '错误' },
      ],
    })
  })

  it('shows selected-file summary from File.name and clears it when the input is cleared', async () => {
    useLocale().setLocale('en')
    const root = mountView()
    await flushUi()
    expect(selectedFileText(root)).toBeNull()

    const fileInput = root.querySelector('[data-testid="elearning-admin-file"]') as HTMLInputElement
    const file = new File([new Uint8Array([1, 2, 3])], 'lesson-one.mp4', { type: 'video/mp4' })
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] })
    fileInput.dispatchEvent(new Event('change'))
    await flushUi()
    expect(selectedFileText(root)).toBe('Selected: lesson-one.mp4')

    useLocale().setLocale('zh-CN')
    await nextTick()
    expect(selectedFileText(root)).toBe('已选择：lesson-one.mp4')

    Object.defineProperty(fileInput, 'files', { configurable: true, value: [] })
    fileInput.dispatchEvent(new Event('change'))
    await flushUi()
    expect(selectedFileText(root)).toBeNull()
  })

  it('advances aria-live operation stage only after each pipeline promise resolves', async () => {
    useLocale().setLocale('en')
    const uploadGate = deferred<{
      id: string
      status: string
      durationMs: number
      sizeBytes: number
      sha256: string
    }>()
    const publishGate = deferred<{
      courseId: string
      courseVersionId: string
      videoItemId: string
      examItemId: string
      examId: string
      status: string
      questionCount: number
      totalScore: number
    }>()
    const assignGate = deferred<{
      assignmentId: string
      memberId: string
      duplicate: boolean
    }>()
    h.upload.mockReturnValueOnce(uploadGate.promise)
    h.publish.mockReturnValueOnce(publishGate.promise)
    h.assign.mockReturnValueOnce(assignGate.promise)

    const root = mountView()
    await fillMinimum(root)
    expect(operationStageText(root)).toBeNull()
    ;(root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).click()
    await flushUi(12)

    expect(operationStageText(root)).toBe('Uploading video...')
    expect(root.querySelector('[data-testid="elearning-admin-publish"]')?.textContent?.trim()).toBe('Uploading video...')
    expect(h.upload).toHaveBeenCalledTimes(1)
    expect(h.publish).not.toHaveBeenCalled()
    expect(h.assign).not.toHaveBeenCalled()
    expect(root.textContent).not.toMatch(/\d+%/)

    uploadGate.resolve({
      id: MEDIA,
      status: 'ready',
      durationMs: 4500,
      sizeBytes: 12,
      sha256: SHA256,
    })
    await flushUi(12)
    expect(operationStageText(root)).toBe('Publishing course...')
    expect(root.querySelector('[data-testid="elearning-admin-publish"]')?.textContent?.trim()).toBe('Publishing course...')
    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.assign).not.toHaveBeenCalled()

    publishGate.resolve({
      courseId: COURSE,
      courseVersionId: VERSION,
      videoItemId: VIDEO,
      examItemId: EXAM_ITEM,
      examId: EXAM,
      status: 'published',
      questionCount: 1,
      totalScore: 1,
    })
    await flushUi(12)
    expect(operationStageText(root)).toBe('Assigning learner...')
    expect(h.assign).toHaveBeenCalledTimes(1)
    expect(root.querySelector('[data-testid="elearning-admin-status"]')).toBeNull()

    assignGate.resolve({
      assignmentId: ASSIGNMENT,
      memberId: MEMBER,
      duplicate: false,
    })
    await flushUi(12)
    expect(operationStageText(root)).toBeNull()
    expect(root.querySelector('[data-testid="elearning-admin-status"]')?.textContent).toContain(
      'The course was published and assigned.',
    )
    expect(root.querySelector('[data-testid="elearning-admin-publish"]')?.textContent?.trim()).toBe('Publish and assign')
    expect((root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).disabled).toBe(true)
  })

  it('resets operation stage after upload error and keeps controls governed by busy/ready rules', async () => {
    useLocale().setLocale('en')
    const uploadGate = deferred<never>()
    h.upload.mockReturnValueOnce(uploadGate.promise)
    const root = mountView()
    await fillMinimum(root)
    ;(root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(operationStageText(root)).toBe('Uploading video...')
    expect((root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).disabled).toBe(true)

    uploadGate.reject(new ElearningApiError('upload_failed', 500))
    await flushUi(12)
    expect(operationStageText(root)).toBeNull()
    expect(root.querySelector('[data-testid="elearning-admin-status"]')?.textContent).toBe('Failed: upload_failed (500)')
    expect((root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).disabled).toBe(false)
    expect(h.publish).not.toHaveBeenCalled()
    expect(h.assign).not.toHaveBeenCalled()
  })

  it('searches the published exams across pages and assigns the video course using only the selected exam', async () => {
    const first = { examId: PAPER, title: '工艺基础', questionCount: 2, totalScore: 10 }
    const mixed = { examId: EXAM, title: '混合考核', questionCount: 2, totalScore: 20 }
    h.listPublishedExams.mockResolvedValueOnce({ items: [first], page: 1, pageSize: 20, total: 21 })
      .mockResolvedValueOnce({ items: [mixed], page: 2, pageSize: 20, total: 21 })
      .mockResolvedValueOnce({ items: [mixed], page: 1, pageSize: 20, total: 1 })
    const root = mountView()
    await fillMinimum(root)
    const get = <T extends HTMLElement>(id: string) => root.querySelector<T>(`[data-testid="${id}"]`)!
    expect(h.listPublishedExams).not.toHaveBeenCalled()
    fillInput(get<HTMLSelectElement>('elearning-admin-exam-source'), 'existing')
    await flushUi()
    expect(get('elearning-admin-prompt-0')).toBeNull()
    expect(get('elearning-admin-pass-score')).toBeNull()
    expect(get('elearning-admin-max-attempts')).toBeNull()
    expect(get<HTMLButtonElement>('elearning-admin-publish').disabled).toBe(true)
    get<HTMLButtonElement>('elearning-exam-picker-next').click()
    await flushUi()
    expect(h.listPublishedExams.mock.calls.slice(0, 2)).toEqual([['', 1, expect.any(Function)], ['', 2, expect.any(Function)]])
    fillInput(get<HTMLInputElement>('elearning-exam-picker-query'), '混合')
    get<HTMLButtonElement>('elearning-exam-picker-search').click()
    await flushUi()
    expect(h.listPublishedExams).toHaveBeenLastCalledWith('混合', 1, expect.any(Function))
    const select = get<HTMLSelectElement>('elearning-exam-picker-select')
    expect(select.selectedIndex).toBe(0)
    expect(select.options[1]?.textContent).toContain('混合考核')
    fillInput(select, EXAM)
    await flushUi()
    get<HTMLButtonElement>('elearning-admin-publish').click()
    await flushUi()
    expect(h.publish.mock.calls).toEqual([[{ requestId: REQUEST, title: '示范课', mediaId: MEDIA, existingExamId: EXAM }, expect.any(Function)]])
    expect(h.assign).toHaveBeenCalledTimes(1)
    expect(get<HTMLSelectElement>('elearning-admin-exam-source').disabled).toBe(true)
  })

  it('prompts the teacher to reselect an exam that is no longer available', async () => {
    h.listPublishedExams.mockResolvedValue({
      items: [{ examId: EXAM, title: '质量管理', questionCount: 2, totalScore: 10 }],
      page: 1, pageSize: 20, total: 1,
    })
    h.publish.mockRejectedValueOnce(new ElearningApiError('exam_unavailable', 409))
    const root = mountView()
    await fillMinimum(root)
    fillInput(root.querySelector('[data-testid="elearning-admin-exam-source"]') as HTMLSelectElement, 'existing')
    await flushUi()
    fillInput(root.querySelector('[data-testid="elearning-exam-picker-select"]') as HTMLSelectElement, EXAM)
    await flushUi()
    const publish = root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement
    publish.click()
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-admin-status"]')?.textContent)
      .toBe('该考试已不可用，请重新搜索并选择已发布的考试。')
    expect(publish.disabled).toBe(true)
    expect(h.assign).not.toHaveBeenCalled()
  })

  it('keeps unique exam titles readable and disambiguates identical choices without entering an ID', async () => {
    const twin = { title: '年度考核', questionCount: 2, totalScore: 20 }
    const firstId = '12345678-2abc-4abc-8abc-aaaaaaaaaaaa'
    const secondId = '12345678-3abc-4abc-8abc-aaaaaaaaaaaa'
    h.listPublishedExams.mockResolvedValue({ items: [
      { examId: EXAM, ...twin, title: '公开课考试' },
      { examId: firstId, ...twin },
      { examId: secondId, ...twin },
    ], page: 1, pageSize: 20, total: 3 })
    const root = mountView()
    await flushUi()
    fillInput(root.querySelector('[data-testid="elearning-admin-exam-source"]') as HTMLSelectElement, 'existing')
    await flushUi()
    const select = root.querySelector('[data-testid="elearning-exam-picker-select"]') as HTMLSelectElement
    const labels = [...select.options].slice(1).map((option) => option.textContent?.trim())
    expect(labels[0]).toBe('公开课考试 · 2 题 · 20 分')
    expect(labels[1]).not.toBe(labels[2])
    expect(labels[1]).not.toContain(firstId)
    expect(labels[2]).not.toContain(secondId)
    expect([...select.options].slice(1).map((option) => option.value)).toEqual([EXAM, firstId, secondId])
  })

  it('invalidates a previous exam selection and ignores late search results when the title changes', async () => {
    const oldExam = { examId: PAPER, title: '旧卷', questionCount: 1, totalScore: 10 }
    const oldPage = { items: [oldExam], page: 1, pageSize: 20, total: 1 }
    const late = deferred<typeof oldPage>()
    h.listPublishedExams.mockResolvedValueOnce(oldPage).mockReturnValueOnce(late.promise)
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ ...oldPage, items: [{ ...oldExam, examId: EXAM, title: '新卷' }] })
    const root = mountView()
    await fillMinimum(root)
    const get = <T extends HTMLElement>(id: string) => root.querySelector<T>(`[data-testid="${id}"]`)!
    const source = get<HTMLSelectElement>('elearning-admin-exam-source')
    fillInput(source, 'existing')
    await flushUi()
    fillInput(get<HTMLSelectElement>('elearning-exam-picker-select'), PAPER)
    await flushUi()
    const publish = get<HTMLButtonElement>('elearning-admin-publish')
    expect(publish.disabled).toBe(false)
    const query = get<HTMLInputElement>('elearning-exam-picker-query')
    const search = get<HTMLButtonElement>('elearning-exam-picker-search')
    fillInput(query, '旧')
    await flushUi()
    expect(publish.disabled).toBe(true)
    search.click()
    fillInput(query, '新')
    search.click()
    await flushUi()
    expect(root.textContent).toContain('无法加载考试')
    search.click()
    await flushUi()
    late.resolve(oldPage)
    await flushUi()
    const choices = get<HTMLSelectElement>('elearning-exam-picker-select')
    expect([...choices.options].map((o) => o.value)).toEqual(['', EXAM])
    expect(publish.disabled).toBe(true)
    fillInput(choices, EXAM)
    fillInput(source, 'inline')
    await flushUi()
    publish.click()
    await flushUi()
    expect(h.publish.mock.calls[0]?.[0]).not.toHaveProperty('existingExamId')
    expect(h.publish.mock.calls[0]?.[0]).toHaveProperty('questions.0.prompt', '选择正确项')
  })

  it('publishes then direct-assigns with retained UUID request and source keys', async () => {
    const root = mountView()
    await fillMinimum(root)
    ;(root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).click()
    await flushUi(12)

    expect(h.upload).toHaveBeenCalledTimes(1)
    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.assign).toHaveBeenCalledTimes(1)
    expect(h.setScope).not.toHaveBeenCalled()
    const publishBody = h.publish.mock.calls[0]?.[0] as Record<string, unknown>
    expect(publishBody.requestId).toBe(REQUEST)
    expect(publishBody).toMatchObject({
      title: '示范课',
      mediaId: MEDIA,
      passScore: 1,
      maxAttempts: 2,
    })
    expect(publishBody).not.toHaveProperty('orgId')
    expect(publishBody).not.toHaveProperty('actorId')
    expect(publishBody).not.toHaveProperty('userId')
    const assignBody = h.assign.mock.calls[0]?.[0] as Record<string, unknown>
    expect(assignBody).toEqual({
      targetUserId: 'user-1',
      courseVersionId: VERSION,
      sourceKey: SOURCE,
    })
    expect(root.querySelector('[data-testid="elearning-admin-status"]')?.textContent).toContain('课程已发布并完成指派')
    expect(operationStageText(root)).toBeNull()
  })

  function enableSelfEnrollment(assignment: boolean): void {
    h.capabilities.mockResolvedValue({
      enabled: true,
      capabilities: {
        content: true, assessment: true, media: true, enrollment: true,
        assignment, incentive: false, analytics: false,
      },
    })
  }

  function control<T extends HTMLElement>(root: HTMLElement, id: string): T {
    const element = root.querySelector<T>(`[data-testid="${id}"]`)
    expect(element, id).toBeTruthy()
    return element!
  }

  it('offers a just-published video and exam for onboarding without directly assigning anyone', async () => {
    h.onboarding.mockResolvedValueOnce({ today: '2026-10-31', courses: [], rules: [] })
      .mockResolvedValueOnce({ today: '2026-11-01', courses: [{ courseVersionId: VERSION, title: '示范课' }], rules: [] })
    const root = mountView()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-admin-access-mode'), 'onboarding')
    await fillMinimum(root, null)
    control<HTMLButtonElement>(root, 'elearning-admin-publish').click()
    await flushUi()
    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.assign).not.toHaveBeenCalled()
    expect(h.onboarding).toHaveBeenCalledTimes(2)
    expect(control<HTMLSelectElement>(root, 'onboarding-course').value).toBe(VERSION)
    expect(control<HTMLInputElement>(root, 'onboarding-from').value).toBe('2026-11-01')
    expect(root.querySelector('[data-testid="onboarding-enable"]')).toBeNull()
  })

  it('does not offer a newly published course when the refreshed list excludes it', async () => {
    const other = { courseVersionId: LOCAL_SECOND, title: '已开放的课程' }
    h.onboarding.mockResolvedValue({ today: '2026-11-01', courses: [other], rules: [] })
    const root = mountView()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-admin-access-mode'), 'onboarding')
    await fillMinimum(root, null)
    control<HTMLButtonElement>(root, 'elearning-admin-publish').click()
    await flushUi()
    expect(h.onboarding).toHaveBeenCalledTimes(2)
    expect(h.assign).not.toHaveBeenCalled()
    for (let refresh = 0; refresh < 2; refresh++) {
      const chooser = control<HTMLSelectElement>(root, 'onboarding-course')
      expect(chooser.value).toBe('')
      expect(Array.from(chooser.options, option => option.value)).toEqual(['', LOCAL_SECOND])
      expect(control<HTMLButtonElement>(root, 'onboarding-preview').disabled).toBe(true)
      expect(control(root, 'onboarding-course-unavailable').textContent).toContain('考试可能尚未开放')
      control<HTMLButtonElement>(root, 'onboarding-refresh').click()
      await flushUi()
    }
  })

  it('links a published exam for self-enrollment without requiring or assigning a learner', async () => {
    enableSelfEnrollment(true)
    h.listPublishedExams.mockResolvedValue({
      items: [{ examId: EXAM, title: '混合考核', questionCount: 2, totalScore: 10 }],
      page: 1, pageSize: 20, total: 1,
    })
    const root = mountView()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-admin-access-mode'), 'enrollment')
    await flushUi()
    await fillMinimum(root, null)
    fillInput(control<HTMLSelectElement>(root, 'elearning-admin-exam-source'), 'existing')
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-exam-picker-select'), EXAM)
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-admin-publish').click()
    await flushUi()
    expect(h.publish.mock.calls).toEqual([[{
      requestId: REQUEST, title: '示范课', mediaId: MEDIA, existingExamId: EXAM,
    }, expect.any(Function)]])
    expect(h.assign).not.toHaveBeenCalled()
    expect(h.getScope).toHaveBeenCalledWith(COURSE, expect.any(Function))
    expect(h.setScope).not.toHaveBeenCalled()
  })

  it.each([true, false])('opens a video course for self-enrollment with direct assignment %s', async (assignment) => {
    enableSelfEnrollment(assignment)
    const root = mountView()
    await flushUi()
    if (assignment) {
      fillInput(control<HTMLSelectElement>(root, 'elearning-admin-access-mode'), 'enrollment')
      await flushUi()
    }
    expect(root.querySelector('[data-testid="elearning-admin-target"]')).toBeNull()
    await fillMinimum(root, null)
    control<HTMLButtonElement>(root, 'elearning-admin-publish').click()
    await flushUi()

    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.assign).not.toHaveBeenCalled()
    expect(h.getScope).toHaveBeenCalledWith(COURSE, expect.any(Function))
    expect(h.setScope).not.toHaveBeenCalled()
    control<HTMLButtonElement>(root, 'elearning-scope-add').click()
    await flushUi()
    expect(control<HTMLSelectElement>(root, 'elearning-scope-rule-type-0').value).toBe('user')
    h.searchScopeOptions.mockResolvedValue({ items: [{ id: MEMBER, label: '测试学员' }], hasMore: false })
    const search = control<HTMLInputElement>(root, 'elearning-scope-user-0-search')
    fillInput(search, 'csxy')
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushUi()
    expect(h.searchScopeOptions).toHaveBeenCalledWith(COURSE, 'user', 'csxy', 0, expect.any(Function))
    expect(h.searchAssignees).not.toHaveBeenCalled()
    control<HTMLButtonElement>(root, 'elearning-scope-user-0-option-0').click()
    fillInput(control<HTMLInputElement>(root, 'elearning-scope-reason'), '试点课程报名')
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-save').click()
    await flushUi()
    expect(h.setScope.mock.calls).toEqual([[COURSE, {
      expectedRevision: 0,
      reason: '试点课程报名',
      rules: [{ subjectType: 'user', subjectRef: MEMBER, includeChildren: false }],
    }, expect.any(Function)]])
    expect(h.assign).not.toHaveBeenCalled()
  })

  it.each([
    {
      locale: 'zh-CN',
      prompt: '课程已发布，请在下方保存可见范围以开放报名。',
      opened: '课程已发布，自主报名已开放。',
      closed: '课程已发布，自主报名已关闭。',
    },
    {
      locale: 'en',
      prompt: 'Course published. Save its audience below to open enrollment.',
      opened: 'Course published. Self-enrollment is open.',
      closed: 'Course published. Self-enrollment is closed.',
    },
  ] as const)('keeps the published course enrollment status synchronized in $locale', async ({
    locale, prompt, opened, closed,
  }) => {
    useLocale().setLocale(locale)
    enableSelfEnrollment(false)
    h.listScopeCourses.mockResolvedValue([
      { courseId: COURSE, title: '示范课' },
      { courseId: VIDEO, title: '其他课程' },
    ])
    h.getScope.mockImplementation(async (courseId: string) => ({ courseId, revision: 0, rules: [] }))
    h.setScope.mockImplementation(async (courseId: string, input: { expectedRevision: number }) => ({
      courseId,
      scopeId: SOURCE,
      revisionId: LOCAL,
      revision: input.expectedRevision + 1,
      ruleIds: [],
    }))
    const root = mountView()
    await fillMinimum(root, null)
    control<HTMLButtonElement>(root, 'elearning-admin-publish').click()
    await flushUi()
    const adminStatus = () => control<HTMLElement>(root, 'elearning-admin-status').textContent?.trim()
    expect(adminStatus()).toBe(prompt)

    control<HTMLButtonElement>(root, 'elearning-scope-add').click()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-rule-type-0'), 'all')
    fillInput(control<HTMLInputElement>(root, 'elearning-scope-reason'), '开放报名')
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-save').click()
    await flushUi()
    expect(h.setScope).toHaveBeenLastCalledWith(COURSE, {
      expectedRevision: 0,
      reason: '开放报名',
      rules: [{ subjectType: 'all', subjectRef: null, includeChildren: false }],
    }, expect.any(Function))
    expect(adminStatus()).toBe(opened)

    control<HTMLButtonElement>(root, 'elearning-scope-remove-0').click()
    fillInput(control<HTMLInputElement>(root, 'elearning-scope-reason'), '关闭报名')
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-save').click()
    await flushUi()
    expect(h.setScope).toHaveBeenLastCalledWith(COURSE, {
      expectedRevision: 1, reason: '关闭报名', rules: [],
    }, expect.any(Function))
    expect(adminStatus()).toBe(closed)

    control<HTMLButtonElement>(root, 'elearning-scope-find').click()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-course'), VIDEO)
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-add').click()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-rule-type-0'), 'all')
    fillInput(control<HTMLInputElement>(root, 'elearning-scope-reason'), '开放其他课程')
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-save').click()
    await flushUi()
    expect(h.setScope).toHaveBeenLastCalledWith(VIDEO, {
      expectedRevision: 0,
      reason: '开放其他课程',
      rules: [{ subjectType: 'all', subjectRef: null, includeChildren: false }],
    }, expect.any(Function))
    expect(adminStatus()).toBe(closed)
  })

  it('does not update the published enrollment status when an old-session scope save resolves', async () => {
    enableSelfEnrollment(false)
    localStorage.setItem('auth_token', OPAQUE_SESSION_A)
    const saveGate = deferred<{
      courseId: string
      scopeId: string
      revisionId: string
      revision: number
      ruleIds: string[]
    }>()
    h.setScope.mockReturnValueOnce(saveGate.promise)
    const root = mountView()
    await fillMinimum(root, null)
    control<HTMLButtonElement>(root, 'elearning-admin-publish').click()
    await flushUi()
    const prompt = '课程已发布，请在下方保存可见范围以开放报名。'
    expect(control<HTMLElement>(root, 'elearning-admin-status').textContent?.trim()).toBe(prompt)
    control<HTMLButtonElement>(root, 'elearning-scope-add').click()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-rule-type-0'), 'all')
    fillInput(control<HTMLInputElement>(root, 'elearning-scope-reason'), '开放报名')
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-save').click()
    await flushUi()

    localStorage.setItem('auth_token', OPAQUE_SESSION_B)
    window.dispatchEvent(new StorageEvent('storage', {
      key: 'auth_token', oldValue: OPAQUE_SESSION_A, newValue: OPAQUE_SESSION_B,
    }))
    saveGate.resolve({ courseId: COURSE, scopeId: SOURCE, revisionId: LOCAL, revision: 1, ruleIds: [] })
    await flushUi()
    expect(control<HTMLElement>(root, 'elearning-admin-status').textContent?.trim()).toBe(prompt)
  })

  it.each([
    ['user', '张三', '赵四', 'zs', MEMBER, SOURCE],
    ['department', '研发部', '运营部', 'yunying', LOCAL, VIDEO],
    ['position', '工程师', '经理', 'jl', '工程师', '经理'],
  ] as const)('shows saved and newly selected %s names and removes one without losing the other', async (
    type, firstLabel, nextLabel, term, firstId, nextId,
  ) => {
    enableSelfEnrollment(false)
    const includeChildren = type === 'department'
    h.getScope.mockResolvedValue({
      courseId: COURSE, revision: 4,
      rules: [{ subjectType: type, subjectRef: firstId, includeChildren }],
      labels: [{ subjectType: type, subjectRef: firstId, label: firstLabel }],
    })
    h.searchScopeOptions.mockResolvedValue({ items: [{ id: nextId, label: nextLabel }], hasMore: false })
    const root = mountView()
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-find').click()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-course'), COURSE)
    await flushUi()
    const prefix = `elearning-scope-${type}-0`
    const selected = () => control<HTMLElement>(root, `${prefix}-selected`).textContent
    expect(selected()).toContain(firstLabel)
    const input = control<HTMLInputElement>(root, `${prefix}-search`)
    input.focus()
    fillInput(input, term)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushUi()
    expect(h.searchScopeOptions).toHaveBeenCalledWith(COURSE, type, term, 0, expect.any(Function))
    control<HTMLButtonElement>(root, `${prefix}-option-0`).click()
    await flushUi()
    expect(selected()).toContain(firstLabel)
    expect(selected()).toContain(nextLabel)
    control<HTMLButtonElement>(root, `${prefix}-remove-0`).click()
    await flushUi()
    expect(selected()).not.toContain(firstLabel)
    expect(selected()).toContain(nextLabel)
    fillInput(control<HTMLInputElement>(root, 'elearning-scope-reason'), '调整报名范围')
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-save').click()
    await flushUi()
    expect(h.setScope.mock.calls).toEqual([[COURSE, {
      expectedRevision: 4, reason: '调整报名范围',
      rules: [{ subjectType: type, subjectRef: nextId, includeChildren }],
    }, expect.any(Function)]])
    expect(selected()).toContain(nextLabel)
  })

  it('ignores late audience search results after typing again or switching the audience type', async () => {
    enableSelfEnrollment(false)
    const first = deferred<{ items: { id: string; label: string }[]; hasMore: boolean }>()
    const second = deferred<{ items: { id: string; label: string }[]; hasMore: boolean }>()
    h.searchScopeOptions.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce({ items: [{ id: LOCAL, label: '研发部' }], hasMore: false })
    const root = mountView()
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-find').click()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-course'), COURSE)
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-add').click()
    await flushUi()
    const input = control<HTMLInputElement>(root, 'elearning-scope-user-0-search')
    fillInput(input, 'zs')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    fillInput(input, 'ls')
    first.resolve({ items: [{ id: MEMBER, label: '张三' }], hasMore: false })
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-scope-user-0-option-0"]')).toBeNull()

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-rule-type-0'), 'department')
    await flushUi()
    control<HTMLInputElement>(root, 'elearning-scope-department-0-search').focus()
    await flushUi()
    second.resolve({ items: [{ id: SOURCE, label: '李四' }], hasMore: false })
    await flushUi()
    expect(h.searchScopeOptions.mock.calls).toEqual([[COURSE, 'user', 'zs', 0, expect.any(Function)], [COURSE, 'user', 'ls', 0, expect.any(Function)], [COURSE, 'department', '', 0, expect.any(Function)]])
    expect(control<HTMLElement>(root, 'elearning-scope-department-0-option-0').textContent?.trim()).toBe(`研发部 ${LOCAL}`)
    expect(root.querySelector('[data-testid="elearning-scope-user-0-option-0"]')).toBeNull()
  })

  it.each([
    ['user', '张宁', 'east@example.test', 'west@example.test', 'zn', 'east@example.test', 'west@example.test'],
    ['department', '研发部', '东区/研发部', '西区/研发部', 'yfb', `东区/研发部 · ${MEMBER}`, `西区/研发部 · ${LOCAL}`],
    ['department', '研发部', '总部/研发部', '总部/研发部', 'yfb', `总部/研发部 · ${MEMBER}`, `总部/研发部 · ${LOCAL}`],
    ['user', '张宁', undefined, undefined, 'zn', MEMBER, LOCAL],
    ['department', '研发部', undefined, undefined, 'yfb', MEMBER, LOCAL],
  ] as const)('distinguishes same-name %s choices with details %s / %s / %s', async (
    type, label, east, west, term, firstDetail, secondDetail,
  ) => {
    enableSelfEnrollment(false)
    h.getScope.mockResolvedValue({ courseId: COURSE, revision: 1, rules: [{
      subjectType: type, subjectRef: MEMBER, includeChildren: false,
    }], labels: [{ subjectType: type, subjectRef: MEMBER, label, detail: east }] })
    h.searchScopeOptions.mockResolvedValue({ items: [{ id: MEMBER, label, detail: east }, { id: LOCAL, label, detail: west }], hasMore: false })
    const root = mountView()
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-find').click()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-course'), COURSE)
    await flushUi()
    const prefix = `elearning-scope-${type}-0`
    expect(control<HTMLElement>(root, `${prefix}-selected`).querySelector('small')?.textContent).toBe(firstDetail)
    const input = control<HTMLInputElement>(root, `${prefix}-search`)
    fillInput(input, term)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushUi()
    const first = control<HTMLElement>(root, `${prefix}-option-0`)
    const second = control<HTMLElement>(root, `${prefix}-option-1`)
    expect(control<HTMLButtonElement>(root, `${prefix}-remove-0`).getAttribute('aria-label')).toBe(`移除 ${label} ${firstDetail}`)
    expect(first.textContent).toContain(firstDetail)
    expect(first.getAttribute('aria-selected')).toBe('true')
    expect(second.textContent).toContain(secondDetail)
    expect(second.getAttribute('aria-selected')).toBe('false')
    second.click()
    await flushUi()
    const chips = () => [...control<HTMLElement>(root, `${prefix}-selected`).querySelectorAll('li')]
      .map(chip => [chip.querySelector('span')?.textContent, chip.querySelector('small')?.textContent])
    expect(chips()).toEqual([[label, firstDetail], [label, secondDetail]])
    expect(control<HTMLButtonElement>(root, `${prefix}-remove-1`).getAttribute('aria-label')).toBe(`移除 ${label} ${secondDetail}`)
    control<HTMLButtonElement>(root, `${prefix}-remove-0`).click()
    await flushUi()
    expect(chips()).toEqual([[label, secondDetail]])
    fillInput(control<HTMLInputElement>(root, 'elearning-scope-reason'), '调整报名范围')
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-save').click()
    await flushUi()
    expect(h.setScope.mock.calls).toEqual([[COURSE, {
      expectedRevision: 1, reason: '调整报名范围', rules: [{ subjectType: type, subjectRef: LOCAL, includeChildren: false }],
    }, expect.any(Function)]])
  })

  async function openScopeSearch() {
    enableSelfEnrollment(false)
    const root = mountView()
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-find').click()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-course'), COURSE)
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-add').click()
    await flushUi()
    return root
  }

  it('pages through namesakes, skips repeated IDs and selects a later candidate by keyboard', async () => {
    const root = await openScopeSearch()
    const prefix = 'elearning-scope-user-0'
    const items = Array.from({ length: 20 }, (_, i) => ({ id: `member-${i}`, label: '张宁' }))
    const next = deferred<{ items: typeof items; hasMore: boolean }>()
    h.searchScopeOptions.mockResolvedValueOnce({ items, hasMore: true }).mockReturnValueOnce(next.promise)
    const input = control<HTMLInputElement>(root, `${prefix}-search`)
    fillInput(input, 'zn')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushUi()
    control<HTMLElement>(root, `${prefix}-option-0`).click()
    await flushUi()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    const more = control<HTMLButtonElement>(root, `${prefix}-more`)
    more.focus()
    more.click()
    more.click()
    await flushUi()
    expect(more.getAttribute('aria-disabled')).toBe('true')
    expect(h.searchScopeOptions.mock.calls).toEqual([[COURSE, 'user', 'zn', 0, expect.any(Function)], [COURSE, 'user', 'zn', 20, expect.any(Function)]])
    next.resolve({ items: [items[19], { id: MEMBER, label: '张宁' }], hasMore: false })
    await flushUi()
    expect(root.querySelectorAll('[role="option"]')).toHaveLength(21)
    expect(root.querySelector(`[data-testid="${prefix}-more"]`)).toBeNull()
    expect(document.activeElement).toBe(input)
    expect(input.getAttribute('aria-activedescendant')).toBe(control<HTMLElement>(root, `${prefix}-option-20`).id)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushUi()
    expect([...control<HTMLElement>(root, `${prefix}-selected`).querySelectorAll('small')].map(el => el.textContent))
      .toEqual(['member-0', MEMBER])
  })

  it('retries a failed next page and ignores its stale results after another search', async () => {
    const root = await openScopeSearch()
    const prefix = 'elearning-scope-user-0'
    const late = deferred<{ items: { id: string; label: string }[]; hasMore: boolean }>()
    h.searchScopeOptions.mockResolvedValueOnce({ items: [{ id: MEMBER, label: '张宁' }], hasMore: true })
      .mockRejectedValueOnce(new ElearningApiError('unavailable', 503)).mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce({ items: [{ id: LOCAL, label: '李四' }], hasMore: false })
    const input = control<HTMLInputElement>(root, `${prefix}-search`)
    input.focus()
    await flushUi()
    const more = control<HTMLButtonElement>(root, `${prefix}-more`)
    more.click()
    await flushUi()
    expect(control<HTMLElement>(root, `${prefix}-status`).textContent).toContain('重试')
    more.click()
    fillInput(input, 'ls')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushUi()
    late.resolve({ items: [{ id: SOURCE, label: '张宁' }], hasMore: true })
    await flushUi()
    expect(h.searchScopeOptions.mock.calls).toEqual([
      [COURSE, 'user', '', 0, expect.any(Function)], [COURSE, 'user', '', 1, expect.any(Function)], [COURSE, 'user', '', 1, expect.any(Function)], [COURSE, 'user', 'ls', 0, expect.any(Function)],
    ])
    expect([...root.querySelectorAll('[role="option"]')].map(el => el.textContent?.trim())).toEqual([`李四 ${LOCAL}`])
    expect(root.querySelector(`[data-testid="${prefix}-more"]`)).toBeNull()
  })

  it('caps a multi-selection at 100 unique rules and saves the full selection', async () => {
    enableSelfEnrollment(false)
    const saved = Array.from({ length: 99 }, (_, i) => ({
      subjectType: 'user', subjectRef: `member-${i}`, includeChildren: false,
    }))
    h.getScope.mockResolvedValue({ courseId: COURSE, revision: 1, rules: saved })
    h.searchScopeOptions.mockResolvedValue({ items: [
      { id: 'member-0', label: '已选学员' }, { id: MEMBER, label: '张三' }, { id: LOCAL, label: '李四' },
    ], hasMore: false })
    const root = mountView()
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-find').click()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-course'), COURSE)
    await flushUi()
    control<HTMLInputElement>(root, 'elearning-scope-user-0-search').focus()
    await flushUi()
    const option = (index: number) => control<HTMLElement>(root, `elearning-scope-user-0-option-${index}`)
    option(0).click()
    option(1).click()
    await flushUi()
    option(2).click()
    expect(control<HTMLButtonElement>(root, 'elearning-scope-add').disabled).toBe(true)
    fillInput(control<HTMLInputElement>(root, 'elearning-scope-reason'), '更新名单')
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-save').click()
    await flushUi()
    expect(h.setScope.mock.calls).toEqual([[COURSE, {
      expectedRevision: 1, reason: '更新名单',
      rules: [...saved, { subjectType: 'user', subjectRef: MEMBER, includeChildren: false }],
    }, expect.any(Function)]])
  })

  it('keeps the options in place until a click on the next audience control completes', async () => {
    enableSelfEnrollment(false)
    h.searchScopeOptions.mockResolvedValue({ items: [{ id: MEMBER, label: '张宁' }], hasMore: false })
    const root = mountView()
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-find').click()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-course'), COURSE)
    await flushUi()
    const add = control<HTMLButtonElement>(root, 'elearning-scope-add')
    add.click()
    await flushUi()
    const search = control<HTMLInputElement>(root, 'elearning-scope-user-0-search')
    search.focus()
    await flushUi()
    add.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    add.focus()
    await flushUi()
    // The browser hit-tests mouseup against the layout left by the focus change.
    expect(search.getAttribute('aria-expanded')).toBe('true')
    add.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    add.click()
    await flushUi()
    expect(search.getAttribute('aria-expanded')).toBe('false')
    expect(control<HTMLSelectElement>(root, 'elearning-scope-rule-type-1').value).toBe('user')
    search.focus()
    await flushUi()
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    await flushUi()
    expect(search.getAttribute('aria-expanded')).toBe('false')
  })

  it('closes enrollment by removing the last saved selection', async () => {
    enableSelfEnrollment(false)
    h.getScope.mockResolvedValue({ courseId: COURSE, revision: 2, rules: [
      { subjectType: 'user', subjectRef: MEMBER, includeChildren: false },
    ] })
    const root = mountView()
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-find').click()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-course'), COURSE)
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-user-0-remove-0').click()
    fillInput(control<HTMLInputElement>(root, 'elearning-scope-reason'), '关闭报名')
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-save').click()
    await flushUi()
    expect(h.setScope.mock.calls).toEqual([[COURSE, { expectedRevision: 2, reason: '关闭报名', rules: [] }, expect.any(Function)]])
  })

  it('can reload a failed audience read after publishing without publishing the course again', async () => {
    enableSelfEnrollment(false)
    h.getScope.mockRejectedValueOnce(new ElearningApiError('unavailable', 503))
    const root = mountView()
    await fillMinimum(root, null)
    control<HTMLButtonElement>(root, 'elearning-admin-publish').click()
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-scope-save"]')).toBeNull()
    control<HTMLButtonElement>(root, 'elearning-scope-reload').click()
    await flushUi()
    expect(h.getScope.mock.calls).toEqual([[COURSE, expect.any(Function)], [COURSE, expect.any(Function)]])
    expect(control<HTMLButtonElement>(root, 'elearning-scope-add').disabled).toBe(false)
    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.assign).not.toHaveBeenCalled()
    expect(h.setScope).not.toHaveBeenCalled()
  })

  it('distinguishes same-title courses and keeps the selected audience changes for retry on scope_busy', async () => {
    useLocale().setLocale('en')
    enableSelfEnrollment(true)
    h.listScopeCourses.mockResolvedValue([
      { courseId: COURSE, title: 'Intro' },
      { courseId: VIDEO, title: 'Intro' },
      { courseId: EXAM, title: 'Advanced' },
    ])
    h.getScope.mockResolvedValue({ courseId: VIDEO, revision: 0, rules: [] })
    h.setScope.mockRejectedValueOnce(new ElearningApiError('scope_busy', 409)).mockResolvedValueOnce({
      courseId: VIDEO, scopeId: SOURCE, revisionId: LOCAL, revision: 1, ruleIds: [MEMBER],
    })
    const root = mountView()
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-find').click()
    await flushUi()
    const select = control<HTMLSelectElement>(root, 'elearning-scope-course')
    expect([...select.options].slice(1).map(opt => [opt.value, opt.text])).toEqual([
      [COURSE, `Intro (${COURSE})`], [VIDEO, `Intro (${VIDEO})`], [EXAM, 'Advanced'],
    ])
    fillInput(select, VIDEO)
    await flushUi()
    control<HTMLButtonElement>(root, 'elearning-scope-add').click()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-rule-type-0'), 'all')
    fillInput(control<HTMLInputElement>(root, 'elearning-scope-reason'), 'Open course')
    await flushUi()
    const save = control<HTMLButtonElement>(root, 'elearning-scope-save')
    save.click()
    await flushUi()
    expect(root.textContent).toContain('This course is being updated. Try saving again shortly.')
    expect(save.disabled).toBe(false)
    expect(root.querySelector('[data-testid="elearning-scope-reload"]')).toBeNull()
    const draft = { expectedRevision: 0, reason: 'Open course',
      rules: [{ subjectType: 'all', subjectRef: null, includeChildren: false }] }
    expect(h.setScope.mock.calls).toEqual([[VIDEO, draft, expect.any(Function)]])
    save.click()
    await flushUi()
    expect(h.setScope.mock.calls).toEqual([[VIDEO, draft, expect.any(Function)], [VIDEO, draft, expect.any(Function)]])
    expect(root.textContent).toContain('People in this audience can now enroll.')
  })

  it('loads existing rules and requires a fresh revision after a concurrent update', async () => {
    enableSelfEnrollment(true)
    const storedRule = { subjectType: 'department', subjectRef: MEMBER, includeChildren: true }
    h.getScope.mockResolvedValueOnce({ courseId: COURSE, revision: 4, rules: [storedRule] })
    h.getScope.mockResolvedValueOnce({ courseId: COURSE, revision: 5, rules: [] })
    h.setScope.mockRejectedValueOnce(new ElearningApiError('scope_conflict', 409))
    const root = mountView()
    await flushUi()
    fillInput(control<HTMLInputElement>(root, 'elearning-scope-search'), '示范')
    control<HTMLButtonElement>(root, 'elearning-scope-find').click()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-course'), COURSE)
    await flushUi()
    expect(h.getScope.mock.calls).toEqual([[COURSE, expect.any(Function)]])
    expect(control<HTMLSelectElement>(root, 'elearning-scope-rule-type-0').value).toBe('department')
    control<HTMLButtonElement>(root, 'elearning-scope-add').click()
    await flushUi()
    fillInput(control<HTMLSelectElement>(root, 'elearning-scope-rule-type-1'), 'all')
    fillInput(control<HTMLInputElement>(root, 'elearning-scope-reason'), '开放报名')
    await flushUi()
    const save = control<HTMLButtonElement>(root, 'elearning-scope-save')
    save.click()
    await flushUi()
    expect(h.setScope.mock.calls).toEqual([[COURSE, {
      expectedRevision: 4, reason: '开放报名',
      rules: [storedRule, { subjectType: 'all', subjectRef: null, includeChildren: false }],
    }, expect.any(Function)]])
    expect(save.disabled).toBe(true)
    expect(control<HTMLSelectElement>(root, 'elearning-scope-rule-type-1').value).toBe('all')
    control<HTMLButtonElement>(root, 'elearning-scope-reload').click()
    await flushUi()
    expect(h.getScope.mock.calls).toEqual([[COURSE, expect.any(Function)], [COURSE, expect.any(Function)]])
    expect(root.querySelector('[data-testid="elearning-scope-rule-type-0"]')).toBeNull()
    expect(h.setScope).toHaveBeenCalledTimes(1)
  })

  it('shows partial success and retries assignment without republishing', async () => {
    const retryAssignGate = deferred<{
      assignmentId: string
      memberId: string
      duplicate: boolean
    }>()
    h.assign
      .mockRejectedValueOnce(new ElearningApiError('target_unavailable', 409))
      .mockReturnValueOnce(retryAssignGate.promise)
    const root = mountView()
    await fillMinimum(root)
    ;(root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).click()
    await flushUi(12)

    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.assign).toHaveBeenCalledTimes(1)
    const status = root.querySelector('[data-testid="elearning-admin-status"]')
    expect(status?.textContent).toContain('课程已发布，指派未完成')
    expect(status?.textContent).toContain('target_unavailable')
    expect(status?.textContent).toContain('409')
    expect(operationStageText(root)).toBeNull()
    const retry = root.querySelector('[data-testid="elearning-admin-retry"]') as HTMLButtonElement
    expect(retry).toBeTruthy()
    retry.click()
    await flushUi(12)
    expect(operationStageText(root)).toBe('正在指派学员…')
    expect(root.textContent).not.toContain('正在上传视频')
    expect(root.textContent).not.toContain('正在发布课程')
    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.upload).toHaveBeenCalledTimes(1)
    expect(h.assign).toHaveBeenCalledTimes(2)
    expect(h.assign.mock.calls[1]?.[0]).toEqual({
      targetUserId: 'user-1',
      courseVersionId: VERSION,
      sourceKey: SOURCE,
    })

    retryAssignGate.resolve({
      assignmentId: ASSIGNMENT,
      memberId: MEMBER,
      duplicate: false,
    })
    await flushUi(12)
    expect(operationStageText(root)).toBeNull()
    expect(root.querySelector('[data-testid="elearning-admin-status"]')?.textContent).toContain('完成指派')
  })

  it('F13: the video form picks the assignee by name and sends the picked id, not the name', async () => {
    const picked = '12121212-1212-4121-8121-121212121212'
    h.searchAssignees.mockResolvedValue([{ id: picked, name: '王五', email: 'wangwu@example.test' }])
    const root = mountView()
    await fillMinimum(root)
    expect(root.textContent).toContain('指派对象')
    expect(root.textContent).not.toContain('指派对象（用户 ID）')
    const search = root.querySelector('[data-testid="elearning-admin-assignee-search"]') as HTMLInputElement
    fillInput(search, '王')
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushUi()
    expect(h.searchAssignees).toHaveBeenCalledWith('王', undefined, expect.any(Function))
    ;(root.querySelector('[data-testid="elearning-admin-assignee-option-0"]') as HTMLButtonElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-admin-assignee-selected"]')?.textContent).toContain('王五')
    expect((root.querySelector('[data-testid="elearning-admin-target"]') as HTMLInputElement).value).toBe(picked)

    ;(root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(h.assign).toHaveBeenCalledTimes(1)
    const payload = h.assign.mock.calls[0]?.[0] as Record<string, unknown>
    expect(payload).toEqual({ targetUserId: picked, courseVersionId: VERSION, sourceKey: SOURCE })
    // After publish the picker is frozen with the rest of the form.
    expect(search.disabled).toBe(true)
    expect((root.querySelector('[data-testid="elearning-admin-assignee-clear"]') as HTMLButtonElement).disabled).toBe(true)
  })

  it('freezes target/deadline after publish and retries only the original assignment payload', async () => {
    h.assign
      .mockRejectedValueOnce(new ElearningApiError('target_unavailable', 409))
      .mockResolvedValueOnce({
        assignmentId: ASSIGNMENT,
        memberId: MEMBER,
        duplicate: false,
      })
    const root = mountView()
    await fillMinimum(root)
    fillInput(root.querySelector('[data-testid="elearning-admin-deadline"]') as HTMLInputElement, '2026-08-25T12:00')
    ;(root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).click()
    await flushUi(12)

    expect(h.assign).toHaveBeenCalledTimes(1)
    const original = h.assign.mock.calls[0]?.[0] as Record<string, unknown>
    expect(original).toEqual({
      targetUserId: 'user-1',
      courseVersionId: VERSION,
      sourceKey: SOURCE,
      deadline: new Date('2026-08-25T12:00').toISOString(),
    })

    const target = root.querySelector('[data-testid="elearning-admin-target"]') as HTMLInputElement
    const deadline = root.querySelector('[data-testid="elearning-admin-deadline"]') as HTMLInputElement
    expect(target.disabled).toBe(true)
    expect(deadline.disabled).toBe(true)
    fillInput(target, 'user-2')
    fillInput(deadline, '2026-09-01T08:00')
    await flushUi()

    ;(root.querySelector('[data-testid="elearning-admin-retry"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.upload).toHaveBeenCalledTimes(1)
    expect(h.assign).toHaveBeenCalledTimes(2)
    expect(h.assign.mock.calls[1]?.[0]).toEqual(original)
    expect(h.assign.mock.calls[1]?.[0]).not.toEqual(expect.objectContaining({ targetUserId: 'user-2' }))
  })

  it('fetches capabilities before upload/publish/assign and does not require parked incentive/analytics', async () => {
    const root = mountView()
    await fillMinimum(root)
    ;(root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(h.capabilities).toHaveBeenCalledTimes(1)
    expect(h.upload).toHaveBeenCalledTimes(1)
    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.assign).toHaveBeenCalledTimes(1)
    expect(h.capabilities.mock.invocationCallOrder[0]).toBeLessThan(h.upload.mock.invocationCallOrder[0])
  })

  it('keeps incentive-only admin available while legacy publishing stays disabled', async () => {
    h.capabilities.mockResolvedValue({
      enabled: true,
      capabilities: {
        content: false,
        assignment: false,
        assessment: false,
        incentive: true,
        analytics: true,
        media: false,
      },
    })
    const root = mountView()
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-credit-rule-form"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="elearning-content-admin-section"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-admin-status"]')).toBeNull()
    // F11: media is off, so the legacy video form is not rendered at all (no greyed-out publish).
    expect(root.querySelector('[data-testid="elearning-admin-video-form"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-admin-publish"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-admin-video-unavailable"]')).not.toBeNull()
    expect(h.upload).not.toHaveBeenCalled()
    expect(h.publish).not.toHaveBeenCalled()
    expect(h.assign).not.toHaveBeenCalled()

    app?.unmount()
    container?.remove()
  })

  it('keeps all surfaces fail-closed when the master flag is disabled', async () => {
    h.capabilities.mockResolvedValue({
      enabled: false,
      capabilities: {
        content: true,
        assignment: true,
        assessment: true,
        incentive: false,
        analytics: false,
        media: true,
      },
    })
    const disabled = mountView()
    await flushUi()
    expect(disabled.querySelector('[data-testid="elearning-admin-status"]')?.textContent).toContain('feature_disabled')
    // F11: a failed capabilities check renders neither the video form nor the no-video notice.
    expect(disabled.querySelector('[data-testid="elearning-admin-video-form"]')).toBeNull()
    expect(disabled.querySelector('[data-testid="elearning-admin-publish"]')).toBeNull()
    expect(disabled.querySelector('[data-testid="elearning-admin-video-unavailable"]')).toBeNull()
    expect(h.upload).not.toHaveBeenCalled()
    expect(h.publish).not.toHaveBeenCalled()
    expect(h.assign).not.toHaveBeenCalled()
  })

  it('keeps option ids unique after delete then add and offers only MP4', async () => {
    const root = mountView()
    await fillMinimum(root)
    const fileInput = root.querySelector('[data-testid="elearning-admin-file"]') as HTMLInputElement
    expect(fileInput.accept).toBe('video/mp4,.mp4')
    expect(fileInput.accept).not.toContain('quicktime')

    const addOption = [...root.querySelectorAll('button')].find((button) => button.textContent?.trim() === '添加选项') as HTMLButtonElement
    addOption.click()
    addOption.click()
    await flushUi()
    const optionIds = () => [...root.querySelectorAll('.elearning-option input[type="radio"]')].map((el) => (el as HTMLInputElement).value)
    expect(optionIds()).toEqual(['a', 'b', 'o3', 'o4'])

    const deleteButtons = [...root.querySelectorAll('button')].filter((button) => button.textContent?.trim() === '删除选项')
    deleteButtons[2].click()
    await flushUi()
    expect(optionIds()).toEqual(['a', 'b', 'o4'])

    addOption.click()
    await flushUi()
    expect(optionIds()).toEqual(['a', 'b', 'o4', 'o5'])
    expect(new Set(optionIds()).size).toBe(optionIds().length)

    const optionTexts = root.querySelectorAll('.elearning-option input[type="text"]')
    fillInput(optionTexts[2] as HTMLInputElement, '丙')
    fillInput(optionTexts[3] as HTMLInputElement, '丁')
    ;(root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).click()
    await flushUi(12)
    const publishBody = h.publish.mock.calls[0]?.[0] as {
      questions: Array<{ options: Array<{ id: string }> }>
    }
    const publishedIds = publishBody.questions[0]?.options.map((option) => option.id) ?? []
    expect(publishedIds).toEqual(['a', 'b', 'o4', 'o5'])
    expect(new Set(publishedIds).size).toBe(4)
  })

  it('explains ORG_CONTEXT_REQUIRED inside the assessment resource section', async () => {
    h.listBanks.mockReset().mockRejectedValue(new ElearningApiError('ORG_CONTEXT_REQUIRED', 403))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-assessment-toggle"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(h.listBanks).toHaveBeenCalled()
    expect(root.querySelector('[data-testid="elearning-assessment-status"]')?.textContent?.trim())
      .toBe('当前账号没有唯一的有效组织：没有组织请联系管理员加入组织；属于多个组织请先在上方选择组织。')
  })

  it('creates single choice and short answer questions from the selected bank form', async () => {
    h.createQuestion.mockResolvedValue(undefined)
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-assessment-toggle"]') as HTMLButtonElement).click()
    await flushUi(12)
    const field = (id: string) => root.querySelector(`[data-testid="elearning-bank-question-${id}"]`) as HTMLInputElement
    fillInput(field('prompt'), 'Which movement?')
    fillInput(field('options'), 'Rotating\nStatic')
    await flushUi()
    fillInput(field('correct'), '1')
    fillInput(field('points'), '2')
    await flushUi()
    field('save').click()
    await flushUi(12)
    expect(h.createQuestion).toHaveBeenLastCalledWith(BANK, {
      questionType: 'single_choice', prompt: 'Which movement?', points: 2,
      options: [{ id: '1', text: 'Rotating' }, { id: '2', text: 'Static' }], correctOptionIds: ['1'],
    }, expect.any(Function))
    expect(field('prompt').value).toBe('')
    fillInput(field('type'), 'short_answer')
    fillInput(field('prompt'), 'Describe the pattern')
    fillInput(field('points'), '8')
    await flushUi()
    expect(field('options')).toBeNull()
    field('save').click()
    await flushUi(12)
    expect(h.createQuestion).toHaveBeenLastCalledWith(BANK, {
      questionType: 'short_answer', prompt: 'Describe the pattern', points: 8, options: [], correctOptionIds: [],
    }, expect.any(Function))
  })

  it('lazily opens the assessment resource section and creates a bank', async () => {
    const root = mountView()
    await flushUi()
    expect(h.listBanks).not.toHaveBeenCalled()
    expect(root.querySelector('[data-testid="elearning-assessment-bank-title"]')).toBeNull()

    ;(root.querySelector('[data-testid="elearning-assessment-toggle"]') as HTMLButtonElement).click()
    await flushUi(12)

    expect(h.capabilities).toHaveBeenCalledTimes(2)
    expect(h.listBanks).toHaveBeenCalledWith(1, 50, expect.any(Function))
    expect(h.listQuestions).toHaveBeenCalledWith(BANK, 1, 100, expect.any(Function))
    expect(root.textContent).toContain('题库与考试资源')
    expect(root.textContent).toContain('请选择安全做法')
    expect(root.textContent).toContain('正确答案: a')
    expect(root.textContent).toContain('a. 佩戴护具')
    expect(root.textContent).toContain('b. 忽略警示')
    expect(root.textContent).toContain('按作业规范佩戴护具。')

    fillInput(
      root.querySelector('[data-testid="elearning-assessment-bank-title"]') as HTMLInputElement,
      '新员工题库',
    )
    ;(root.querySelector('[data-testid="elearning-assessment-create-bank"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(h.createBank).toHaveBeenCalledWith('新员工题库', expect.any(Function))
    expect(h.listBanks).toHaveBeenCalledTimes(2)
  })

  it('imports XLSX, publishes a fixed paper, then publishes an explicitly unbound exam', async () => {
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-assessment-toggle"]') as HTMLButtonElement).click()
    await flushUi(12)

    const input = root.querySelector('[data-testid="elearning-assessment-xlsx"]') as HTMLInputElement
    const workbook = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'questions.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    Object.defineProperty(input, 'files', { configurable: true, value: [workbook] })
    input.dispatchEvent(new Event('change'))
    ;(root.querySelector('[data-testid="elearning-assessment-import"]') as HTMLButtonElement).click()
    await flushUi(12)

    expect(h.importQuestions).toHaveBeenCalledWith(BANK, workbook, expect.any(Function))
    expect(root.querySelector('[data-testid="elearning-assessment-status"]')?.textContent).toContain('已导入 1 道题')

    const selected = root.querySelector(
      `[data-testid="elearning-assessment-question-${QUESTION_REVISION}"] input[type="checkbox"]`,
    ) as HTMLInputElement
    selected.checked = true
    selected.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(selected.checked).toBe(true)
    fillInput(
      root.querySelector('[data-testid="elearning-assessment-paper-title"]') as HTMLInputElement,
      '安全固定卷',
    )
    const publishPaperButton = root.querySelector(
      '[data-testid="elearning-assessment-publish-paper"]',
    ) as HTMLButtonElement
    expect(publishPaperButton.disabled).toBe(false)
    publishPaperButton.click()
    await flushUi(12)

    expect(h.publishPaper).toHaveBeenCalledWith({
      title: '安全固定卷',
      items: [{ questionRevisionId: QUESTION_REVISION, points: 5 }],
    }, expect.any(Function))
    expect(root.querySelector('[data-testid="elearning-assessment-status"]')?.textContent).toContain('固定试卷已发布')

    fillInput(
      root.querySelector('[data-testid="elearning-assessment-exam-title"]') as HTMLInputElement,
      '安全独立考试',
    )
    fillInput(
      root.querySelector('[data-testid="elearning-assessment-pass-score"]') as HTMLInputElement,
      '4',
    )
    fillInput(
      root.querySelector('[data-testid="elearning-assessment-max-attempts"]') as HTMLInputElement,
      '2',
    )
    fillInput(
      root.querySelector('[data-testid="elearning-assessment-duration"]') as HTMLInputElement,
      '15',
    )
    fillInput(
      root.querySelector('[data-testid="elearning-assessment-disclosure"]') as HTMLSelectElement,
      'wrong_items_after_submit',
    )
    const toggles = root.querySelectorAll('.assessment-check input[type="checkbox"]')
    for (const toggle of toggles) {
      ;(toggle as HTMLInputElement).checked = true
      toggle.dispatchEvent(new Event('change', { bubbles: true }))
    }
    ;(root.querySelector('[data-testid="elearning-assessment-publish-exam"]') as HTMLButtonElement).click()
    await flushUi(12)

    expect(h.publishExam).toHaveBeenCalledWith({
      paperId: PAPER,
      title: '安全独立考试',
      passScore: 4,
      maxAttempts: 2,
      windowStartsAt: null,
      windowEndsAt: null,
      durationSeconds: 900,
      shuffleQuestions: true,
      shuffleOptions: true,
      disclosurePolicy: 'wrong_items_after_submit',
    }, expect.any(Function))
    expect(root.querySelector('[data-testid="elearning-assessment-unbound"]')?.textContent).toContain(
      '按名称找到这场考试即可关联课程',
    )
  })

  it('fails the lazy assessment section closed before any catalog request', async () => {
    h.capabilities.mockResolvedValue({
      enabled: true,
      capabilities: {
        content: true,
        assignment: true,
        assessment: false,
        incentive: false,
        analytics: false,
        media: true,
      },
    })
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-assessment-toggle"]') as HTMLButtonElement).click()
    await flushUi(12)

    expect(root.querySelector('[data-testid="elearning-assessment-status"]')?.textContent).toContain('feature_disabled')
    expect(h.listBanks).not.toHaveBeenCalled()
    expect(h.listQuestions).not.toHaveBeenCalled()
    expect(h.createBank).not.toHaveBeenCalled()
    expect(h.importQuestions).not.toHaveBeenCalled()
    expect(h.publishPaper).not.toHaveBeenCalled()
    expect(h.publishExam).not.toHaveBeenCalled()
  })

  it('requests later bank and question pages instead of silently truncating catalogs', async () => {
    h.listBanks.mockImplementation(async (page: number, pageSize: number) => ({
      items: [{
        bankId: BANK,
        title: `安全题库 ${page}`,
        questionCount: 101,
        createdAt: '2026-08-26T00:00:00.000Z',
        updatedAt: '2026-08-26T00:00:00.000Z',
      }],
      page,
      pageSize,
      total: 51,
    }))
    h.listQuestions.mockImplementation(async (_bankId: string, page: number, pageSize: number) => {
      const questionRevisionId = page === 1 ? QUESTION_REVISION : SECOND_QUESTION_REVISION
      return {
        bank: { bankId: BANK, title: '安全题库' },
        items: [{
          questionId: page === 1 ? COURSE : VERSION,
          questionRevisionId,
          revision: 1,
          questionType: 'single_choice',
          prompt: `第 ${page} 页题目`,
          options: [
            { id: 'a', text: '正确项' },
            { id: 'b', text: '错误项' },
          ],
          correctOptionIds: ['a'],
          points: page,
          explanation: null,
          createdAt: '2026-08-26T00:00:00.000Z',
        }],
        page,
        pageSize,
        total: 101,
      }
    })

    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-assessment-toggle"]') as HTMLButtonElement).click()
    await flushUi(12)

    const bankPrevious = root.querySelector(
      '[data-testid="elearning-assessment-bank-previous"]',
    ) as HTMLButtonElement
    const bankNext = root.querySelector(
      '[data-testid="elearning-assessment-bank-next"]',
    ) as HTMLButtonElement
    expect(bankPrevious.disabled).toBe(true)
    expect(bankNext.disabled).toBe(false)
    expect(root.textContent).toContain('第 1 / 2 页')

    const firstQuestion = root.querySelector(
      `[data-testid="elearning-assessment-question-${QUESTION_REVISION}"] input[type="checkbox"]`,
    ) as HTMLInputElement
    firstQuestion.click()
    await flushUi()

    ;(root.querySelector('[data-testid="elearning-assessment-question-next"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(h.listQuestions).toHaveBeenLastCalledWith(BANK, 2, 100, expect.any(Function))

    const questionPrevious = root.querySelector(
      '[data-testid="elearning-assessment-question-previous"]',
    ) as HTMLButtonElement
    const questionNext = root.querySelector(
      '[data-testid="elearning-assessment-question-next"]',
    ) as HTMLButtonElement
    expect(questionPrevious.disabled).toBe(false)
    expect(questionNext.disabled).toBe(true)
    const secondQuestion = root.querySelector(
      `[data-testid="elearning-assessment-question-${SECOND_QUESTION_REVISION}"] input[type="checkbox"]`,
    ) as HTMLInputElement
    secondQuestion.click()
    questionPrevious.click()
    await flushUi(12)
    expect(h.listQuestions).toHaveBeenLastCalledWith(BANK, 1, 100, expect.any(Function))
    expect((root.querySelector(
      `[data-testid="elearning-assessment-question-${QUESTION_REVISION}"] input[type="checkbox"]`,
    ) as HTMLInputElement).checked).toBe(true)

    bankNext.click()
    await flushUi(12)
    expect(h.listBanks).toHaveBeenLastCalledWith(2, 50, expect.any(Function))
    expect((root.querySelector(
      '[data-testid="elearning-assessment-bank-previous"]',
    ) as HTMLButtonElement).disabled).toBe(false)
    ;(root.querySelector('[data-testid="elearning-assessment-bank-previous"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(h.listBanks).toHaveBeenLastCalledWith(1, 50, expect.any(Function))

    fillInput(
      root.querySelector('[data-testid="elearning-assessment-paper-title"]') as HTMLInputElement,
      '跨页固定卷',
    )
    ;(root.querySelector('[data-testid="elearning-assessment-publish-paper"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(h.publishPaper).toHaveBeenCalledWith({
      title: '跨页固定卷',
      items: [
        { questionRevisionId: QUESTION_REVISION, points: 1 },
        { questionRevisionId: SECOND_QUESTION_REVISION, points: 2 },
      ],
    }, expect.any(Function))
  })

  it('clears hidden question selections when the selected bank changes', async () => {
    h.listBanks.mockImplementation(async (page: number, pageSize: number) => ({
      items: [{
        bankId: page === 1 ? BANK : SECOND_BANK,
        title: page === 1 ? '安全题库' : '质量题库',
        questionCount: 1,
        createdAt: '2026-08-26T00:00:00.000Z',
        updatedAt: '2026-08-26T00:00:00.000Z',
      }],
      page,
      pageSize,
      total: 51,
    }))
    h.listQuestions.mockImplementation(async (bankId: string, page: number, pageSize: number) => ({
      bank: { bankId, title: bankId === BANK ? '安全题库' : '质量题库' },
      items: [{
        questionId: bankId === BANK ? COURSE : VERSION,
        questionRevisionId: bankId === BANK ? QUESTION_REVISION : SECOND_QUESTION_REVISION,
        revision: 1,
        questionType: 'single_choice',
        prompt: bankId === BANK ? '安全题目' : '质量题目',
        options: [
          { id: 'a', text: '正确项' },
          { id: 'b', text: '错误项' },
        ],
        correctOptionIds: ['a'],
        points: 1,
        explanation: null,
        createdAt: '2026-08-26T00:00:00.000Z',
      }],
      page,
      pageSize,
      total: 1,
    }))

    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-assessment-toggle"]') as HTMLButtonElement).click()
    await flushUi(12)
    ;(root.querySelector(
      `[data-testid="elearning-assessment-question-${QUESTION_REVISION}"] input[type="checkbox"]`,
    ) as HTMLInputElement).click()
    await flushUi()
    expect((root.querySelector(
      '[data-testid="elearning-assessment-publish-paper"]',
    ) as HTMLButtonElement).disabled).toBe(false)

    ;(root.querySelector('[data-testid="elearning-assessment-bank-next"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(h.listQuestions).toHaveBeenLastCalledWith(SECOND_BANK, 1, 100, expect.any(Function))
    expect(root.textContent).toContain('质量题目')
    expect((root.querySelector(
      '[data-testid="elearning-assessment-publish-paper"]',
    ) as HTMLButtonElement).disabled).toBe(true)

    ;(root.querySelector('[data-testid="elearning-assessment-bank-previous"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect((root.querySelector(
      `[data-testid="elearning-assessment-question-${QUESTION_REVISION}"] input[type="checkbox"]`,
    ) as HTMLInputElement).checked).toBe(false)
  })

  it('falls back from an empty trailing catalog page after totals shrink', async () => {
    h.listBanks
      .mockResolvedValueOnce({
        items: [{
          bankId: BANK,
          title: '安全题库',
          questionCount: 101,
          createdAt: '2026-08-26T00:00:00.000Z',
          updatedAt: '2026-08-26T00:00:00.000Z',
        }],
        page: 1,
        pageSize: 50,
        total: 51,
      })
      .mockResolvedValueOnce({ items: [], page: 2, pageSize: 50, total: 1 })
      .mockResolvedValueOnce({
        items: [{
          bankId: BANK,
          title: '安全题库',
          questionCount: 1,
          createdAt: '2026-08-26T00:00:00.000Z',
          updatedAt: '2026-08-26T00:00:00.000Z',
        }],
        page: 1,
        pageSize: 50,
        total: 1,
      })
    const oneQuestion = [{
      questionId: COURSE,
      questionRevisionId: QUESTION_REVISION,
      revision: 1,
      questionType: 'single_choice',
      prompt: '安全题目',
      options: [
        { id: 'a', text: '正确项' },
        { id: 'b', text: '错误项' },
      ],
      correctOptionIds: ['a'],
      points: 1,
      explanation: null,
      createdAt: '2026-08-26T00:00:00.000Z',
    }]
    h.listQuestions
      .mockResolvedValueOnce({
        bank: { bankId: BANK, title: '安全题库' },
        items: oneQuestion,
        page: 1,
        pageSize: 100,
        total: 101,
      })
      .mockResolvedValueOnce({
        bank: { bankId: BANK, title: '安全题库' },
        items: [],
        page: 2,
        pageSize: 100,
        total: 1,
      })
      .mockResolvedValue({
        bank: { bankId: BANK, title: '安全题库' },
        items: oneQuestion,
        page: 1,
        pageSize: 100,
        total: 1,
      })

    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-assessment-toggle"]') as HTMLButtonElement).click()
    await flushUi(12)
    ;(root.querySelector('[data-testid="elearning-assessment-question-next"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(h.listQuestions.mock.calls.slice(-2)).toEqual([[BANK, 2, 100, expect.any(Function)], [BANK, 1, 100, expect.any(Function)]])
    expect(root.textContent).toContain('安全题目')
    expect(root.querySelector('[data-testid="elearning-assessment-question-next"]')).toBeNull()

    ;(root.querySelector('[data-testid="elearning-assessment-bank-next"]') as HTMLButtonElement).click()
    await flushUi(12)

    expect(h.listBanks.mock.calls.slice(-2)).toEqual([[2, 50, expect.any(Function)], [1, 50, expect.any(Function)]])
    expect(root.textContent).toContain('安全题库 (1)')
    expect(root.querySelector('[data-testid="elearning-assessment-bank-next"]')).toBeNull()
  })

  it('mounts the content-course sibling only when the master content capability is exact true', async () => {
    const enabled = mountView()
    await flushUi()
    expect(enabled.querySelector('[data-testid="elearning-content-admin-section"]')).not.toBeNull()

    app?.unmount()
    container?.remove()
    h.capabilities.mockResolvedValue({
      enabled: true,
      capabilities: {
        content: false,
        assignment: true,
        assessment: true,
        incentive: false,
        analytics: false,
        media: true,
      },
    })
    const disabled = mountView()
    await flushUi()
    expect(disabled.querySelector('[data-testid="elearning-content-admin-section"]')).toBeNull()
  })

  it('mounts analytics independently when analytics is the only enabled capability', async () => {
    h.capabilities.mockResolvedValueOnce({
      enabled: true,
      capabilities: {
        content: false,
        assignment: false,
        assessment: false,
        incentive: false,
        analytics: true,
        media: false,
      },
    })
    const root = mountView()
    await flushUi()

    expect(root.querySelector('[data-testid="elearning-analytics-admin-section"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="elearning-analytics-period-section"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="elearning-credit-rule-form"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-content-admin-section"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-admin-status"]')).toBeNull()
  })

  it('mounts objective practice with assessment only and does not surface legacy readiness failure', async () => {
    h.capabilities.mockResolvedValue({
      enabled: true,
      capabilities: {
        content: false,
        assignment: false,
        assessment: true,
        incentive: false,
        analytics: false,
        media: false,
      },
    })
    const root = mountView()
    await flushUi()

    expect(root.querySelector('[data-testid="elearning-practice-admin-section"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="elearning-content-admin-section"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-admin-status"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-admin-publish"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-admin-video-unavailable"]')).not.toBeNull()
  })

  it('keeps content-only and mixed content capabilities independent from legacy V0.1 readiness', async () => {
    h.capabilities.mockResolvedValue({
      enabled: true,
      capabilities: {
        content: true,
        assignment: false,
        assessment: false,
        incentive: false,
        analytics: false,
        media: false,
      },
    })
    const contentOnly = mountView()
    await flushUi()
    expect(contentOnly.querySelector('[data-testid="elearning-content-admin-section"]')).not.toBeNull()
    expect(contentOnly.querySelector('[data-testid="elearning-content-target-user"]')).toBeNull()
    expect(contentOnly.querySelector('[data-testid="elearning-admin-status"]')).toBeNull()
    expect(contentOnly.querySelector('[data-testid="elearning-admin-publish"]')).toBeNull()
    expect(contentOnly.querySelector('[data-testid="elearning-admin-video-unavailable"]')).not.toBeNull()

    app?.unmount()
    container?.remove()
    h.capabilities.mockResolvedValue({
      enabled: true,
      capabilities: {
        content: true,
        assignment: true,
        assessment: false,
        incentive: false,
        analytics: false,
        media: false,
      },
    })
    const mixed = mountView()
    await flushUi()
    expect(mixed.querySelector('[data-testid="elearning-content-admin-section"]')).not.toBeNull()
    expect(mixed.querySelector('[data-testid="elearning-content-target-user"]')).not.toBeNull()
    expect(mixed.querySelector('[data-testid="elearning-admin-status"]')).toBeNull()
    expect(mixed.querySelector('[data-testid="elearning-admin-publish"]')).toBeNull()
    expect(mixed.querySelector('[data-testid="elearning-admin-video-unavailable"]')).not.toBeNull()
  })

  it('renders the video-course form only when the capabilities response has media on (F11)', async () => {
    const on = mountView()
    await flushUi()
    expect(on.querySelector('[data-testid="elearning-admin-video-form"]')).not.toBeNull()
    expect(on.querySelector('[data-testid="elearning-admin-file"]')).not.toBeNull()
    expect(on.querySelector('[data-testid="elearning-admin-video-unavailable"]')).toBeNull()
    expect(on.querySelector('[data-testid="elearning-admin-subtitle"]')?.textContent?.trim())
      .toBe('上传一段 MP4、编写客观题后发布并直接指派给一名学员。')

    app?.unmount()
    container?.remove()
    h.capabilities.mockResolvedValue({
      enabled: true,
      capabilities: {
        content: true,
        assignment: true,
        assessment: true,
        incentive: false,
        analytics: false,
        media: false,
      },
    })
    const off = mountView()
    await flushUi()
    expect(off.querySelector('[data-testid="elearning-admin-video-form"]')).toBeNull()
    expect(off.querySelector('[data-testid="elearning-admin-file"]')).toBeNull()
    expect(off.querySelector('[data-testid="elearning-admin-publish"]')).toBeNull()
    expect(off.querySelector('[data-testid="elearning-admin-video-unavailable"]')?.textContent?.trim())
      .toBe('本部署未开启视频，视频课程不可用；学员端无正式考试入口；可发布文章 / 外链课程。')
    expect(off.querySelector('[data-testid="elearning-admin-subtitle"]')?.textContent).not.toContain('MP4')
    // The article / external-link course section stays available on a no-video deployment.
    expect(off.querySelector('[data-testid="elearning-content-admin-section"]')).not.toBeNull()
    expect(off.querySelector('[data-testid="elearning-admin-status"]')).toBeNull()

    useLocale().setLocale('en')
    await nextTick()
    expect(off.querySelector('[data-testid="elearning-admin-video-unavailable"]')?.textContent?.trim())
      .toBe('Video is not enabled on this deployment, so video courses are unavailable and learners have no formal exam entry. You can publish article / external-link courses.')
  })

  it.each([
    { content: true, zh: '本部署未开启视频，视频课程不可用；学员端无正式考试入口；可发布文章 / 外链课程。' },
    { content: false, zh: '本部署未开启视频，视频课程不可用；学员端无正式考试入口。' },
  ])('offers the article / link clause in the no-video notice only when content is on (content=$content)', async ({ content, zh }) => {
    h.capabilities.mockResolvedValue({
      enabled: true,
      capabilities: {
        content,
        assignment: false,
        assessment: true,
        incentive: false,
        analytics: false,
        media: false,
      },
    })
    const root = mountView()
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-admin-video-unavailable"]')?.textContent?.trim()).toBe(zh)
    expect(root.querySelector('[data-testid="elearning-admin-subtitle"]')?.textContent?.trim())
      .toBe('在下方管理本部署已开启的学习资源。')
    expect(root.querySelector('[data-testid="elearning-content-admin-section"]') !== null).toBe(content)
  })

  it('renders neither the video form nor the no-video notice before or after a failed capabilities check', async () => {
    const pending = deferred<never>()
    h.capabilities.mockReturnValueOnce(pending.promise)
    const root = mountView()
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-admin-video-form"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-admin-video-unavailable"]')).toBeNull()
    pending.reject(new ElearningApiError('request_failed', 500))
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-admin-status"]')?.textContent).toContain('request_failed')
    expect(root.querySelector('[data-testid="elearning-admin-video-form"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-admin-video-unavailable"]')).toBeNull()
  })

  // Another tab shares localStorage and does not call notifyAuthPrincipalChange.
  const OPAQUE_SESSION_A = 'opaque-auth-token-session-a'
  const OPAQUE_SESSION_B = 'opaque-auth-token-session-b'

  it('keeps the draft title and becomes inert with the reload banner after another tab changes the session', async () => {
    localStorage.setItem('auth_token', OPAQUE_SESSION_A)
    const root = mountView()
    await fillMinimum(root)
    localStorage.setItem('auth_token', OPAQUE_SESSION_B)
    window.dispatchEvent(new StorageEvent('storage', {
      key: 'auth_token',
      oldValue: OPAQUE_SESSION_A,
      newValue: OPAQUE_SESSION_B,
    }))
    await flushUi()
    const title = (root.querySelector('[data-testid="elearning-admin-title-input"]') as HTMLInputElement).value
    const inert = root.querySelector('.elearning-admin')?.hasAttribute('inert') === true
    const reload = root.querySelector('[data-testid="elearning-session-org-reload"]')?.textContent?.trim() ?? null
    expect({ title, inert, reload }).toEqual({
      title: '示范课',
      inert: true,
      reload: '放弃未保存内容并重新加载',
    })
  })

  it('discards pending pinyin results and refuses audience saves after a session switch', async () => {
    localStorage.setItem('auth_token', OPAQUE_SESSION_A)
    const root = await openScopeSearch()
    const pending = deferred<{ items: { id: string; label: string }[]; hasMore: boolean }>()
    h.searchScopeOptions.mockResolvedValueOnce({ items: [{ id: MEMBER, label: '已选择的学员' }], hasMore: false })
      .mockReturnValueOnce(pending.promise)
    const input = control<HTMLInputElement>(root, 'elearning-scope-user-0-search')
    input.focus()
    await flushUi()
    control<HTMLElement>(root, 'elearning-scope-user-0-option-0').click()
    fillInput(control<HTMLInputElement>(root, 'elearning-scope-reason'), '范围测试')
    await flushUi()
    const save = control<HTMLButtonElement>(root, 'elearning-scope-save')
    expect(save.disabled).toBe(false)
    fillInput(input, 'zs')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushUi()
    expect(h.searchScopeOptions).toHaveBeenCalledWith(COURSE, 'user', 'zs', 0, expect.any(Function))
    localStorage.setItem('auth_token', OPAQUE_SESSION_B)
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token', newValue: OPAQUE_SESSION_B }))
    pending.resolve({ items: [{ id: MEMBER, label: '旧组织成员' }], hasMore: false })
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-session-org-stale"]')).not.toBeNull()
    expect(root.textContent).not.toContain('旧组织成员')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(h.searchScopeOptions).toHaveBeenCalledTimes(2)
    save.form!.dispatchEvent(new Event('submit', { cancelable: true }))
    await flushUi()
    expect(h.setScope).not.toHaveBeenCalled()
  })

  it('keeps the question draft and skips refreshing its bank after a session change', async () => {
    localStorage.setItem('auth_token', OPAQUE_SESSION_A)
    const pending = deferred<void>()
    h.createQuestion.mockReturnValueOnce(pending.promise)
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="elearning-assessment-toggle"]') as HTMLButtonElement).click()
    await flushUi(12)
    const field = (id: string) => root.querySelector(`[data-testid="elearning-bank-question-${id}"]`) as HTMLInputElement
    fillInput(field('type'), 'short_answer')
    fillInput(field('prompt'), 'Describe the pattern')
    await flushUi()
    field('save').click()
    await flushUi()
    expect(h.createQuestion).toHaveBeenCalledTimes(1)
    localStorage.setItem('auth_token', OPAQUE_SESSION_B)
    pending.resolve()
    await flushUi(12)
    expect(h.listQuestions).toHaveBeenCalledTimes(1)
    expect(field('prompt').value).toBe('Describe the pattern')
  })

  it('discards a published exam page received after a session change', async () => {
    localStorage.setItem('auth_token', OPAQUE_SESSION_A)
    const page = { items: [{ examId: EXAM, title: '旧考试', questionCount: 2, totalScore: 10 }], page: 1, pageSize: 20, total: 1 }
    const delayed = deferred<typeof page>()
    h.listPublishedExams.mockReturnValueOnce(delayed.promise)
    const root = mountView()
    await fillMinimum(root)
    fillInput(root.querySelector('[data-testid="elearning-admin-exam-source"]') as HTMLSelectElement, 'existing')
    await flushUi()
    expect(h.listPublishedExams).toHaveBeenCalledTimes(1)
    localStorage.setItem('auth_token', OPAQUE_SESSION_B)
    delayed.resolve(page)
    await flushUi()
    expect(root.querySelector('[data-testid="elearning-exam-picker-select"]')).toBeNull()
    expect(root.textContent).not.toContain('旧考试')
  })

  it('does not publish or assign a delayed upload after another tab changes the session', async () => {
    useLocale().setLocale('en')
    localStorage.setItem('auth_token', OPAQUE_SESSION_A)
    const uploadGate = deferred<{ id: string }>()
    h.upload.mockReturnValueOnce(uploadGate.promise)
    const root = mountView()
    await fillMinimum(root)
    ;(root.querySelector('[data-testid="elearning-admin-publish"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(operationStageText(root)).toBe('Uploading video...')
    expect(h.publish).not.toHaveBeenCalled()
    expect(h.assign).not.toHaveBeenCalled()
    localStorage.setItem('auth_token', OPAQUE_SESSION_B)
    window.dispatchEvent(new StorageEvent('storage', {
      key: 'auth_token',
      oldValue: OPAQUE_SESSION_A,
      newValue: OPAQUE_SESSION_B,
    }))
    await flushUi()
    uploadGate.resolve({ id: MEDIA })
    await flushUi(12)
    expect({
      publish: h.publish.mock.calls.length,
      assign: h.assign.mock.calls.length,
    }).toEqual({ publish: 0, assign: 0 })
  })
})

describe('ElearningAdminView organization context', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  afterEach(() => {
    app?.unmount()
    container?.remove()
    app = null
    container = null
    useLocale().setLocale('en')
    vi.clearAllMocks()
  })

  it('explains a 403 ORG_CONTEXT_REQUIRED in Chinese and shows no selector without memberships', async () => {
    useLocale().setLocale('zh-CN')
    h.capabilities.mockReset().mockRejectedValue(new ElearningApiError('ORG_CONTEXT_REQUIRED', 403))
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(ElearningAdminView)
    app.mount(container)
    await flushUi()
    const status = container.querySelector('[data-testid="elearning-admin-status"]')?.textContent ?? ''
    expect(status).toBe('当前账号没有唯一的有效组织：没有组织请联系管理员加入组织；属于多个组织请先在上方选择组织。')
    expect(status).not.toContain('ORG_CONTEXT_REQUIRED')
    expect(container.querySelector('[data-testid="session-org-switcher"]')).toBeNull()
  })

  it('disables the organization selector while the admin page is busy', async () => {
    sessionOrgFake.orgs = ['org-a', 'org-b']
    sessionOrgFake.currentOrgId = 'org-a'
    try {
      h.capabilities.mockReset().mockReturnValue(new Promise(() => {}))
      container = document.createElement('div')
      document.body.appendChild(container)
      app = createApp(ElearningAdminView)
      app.mount(container)
      await flushUi()
      const select = container.querySelector('[data-testid="session-org-switcher"] select') as HTMLSelectElement
      expect(select).not.toBeNull()
      expect(select.disabled).toBe(true)
    } finally {
      sessionOrgFake.orgs = []
      sessionOrgFake.currentOrgId = null
    }
  })

  it('lets a multi-organization admin switch organization and reloads only from the stale banner', async () => {
    const realReload = elearningSessionOrgPage.reload
    const reload = vi.fn()
    elearningSessionOrgPage.reload = reload
    sessionOrgFake.orgs = ['org-a', 'org-b']
    sessionOrgFake.currentOrgId = 'org-a'
    sessionOrgFake.switch.mockReset().mockResolvedValue(true)
    try {
      useLocale().setLocale('zh-CN')
      h.capabilities.mockReset().mockRejectedValue(new ElearningApiError('ORG_CONTEXT_REQUIRED', 403))
      container = document.createElement('div')
      document.body.appendChild(container)
      app = createApp(ElearningAdminView)
      app.mount(container)
      await flushUi()
      const select = container.querySelector('[data-testid="session-org-switcher"] select') as HTMLSelectElement
      expect(select).not.toBeNull()
      expect(select.value).toBe('org-a')
      select.value = 'org-b'
      select.dispatchEvent(new Event('change'))
      await flushUi()
      expect(sessionOrgFake.switch).toHaveBeenCalledWith('org-b')
      // The admin form may hold unsaved input: no reload until the banner's button.
      expect(reload).not.toHaveBeenCalled()
      const banner = document.querySelector('[data-testid="elearning-session-org-stale"]') as HTMLElement
      expect(banner?.textContent).toContain('放弃未保存内容并重新加载')
      expect(container.querySelector('.elearning-admin')?.hasAttribute('inert')).toBe(true)
      ;(banner.querySelector('[data-testid="elearning-session-org-reload"]') as HTMLButtonElement).click()
      expect(reload).toHaveBeenCalledTimes(1)
    } finally {
      elearningSessionOrgPage.reload = realReload
      sessionOrgFake.orgs = []
      sessionOrgFake.currentOrgId = null
    }
  })
})
