import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLocale } from '../src/composables/useLocale'
import { createPinia, setActivePinia } from 'pinia'
import { createApp, defineComponent, h, nextTick, reactive, ref, type App as VueApp } from 'vue'
import ApprovalDetailView from '../src/views/approval/ApprovalDetailView.vue'
import { ApprovalApiError } from '../src/approvals/api'

const pushSpy = vi.fn().mockResolvedValue(undefined)
const mockRouteParams = reactive<{ id: string }>({ id: 'apv_a' })

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return {
    ...actual,
    useRouter: () => ({ push: pushSpy, back: vi.fn() }),
    useRoute: () => ({
      params: mockRouteParams,
      query: {},
      get path() { return `/approvals/${mockRouteParams.id}` },
      meta: {},
    }),
  }
})

const mockHasFeature = vi.fn().mockReturnValue(false)
const mockIsMobile = ref(false)
const mockProductFeatures = ref<Record<string, unknown>>({})
vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({ hasFeature: (flag: string) => mockHasFeature(flag), features: mockProductFeatures }),
}))
vi.mock('../src/composables/useMobileViewport', () => ({
  useMobileViewport: () => ({ isMobile: mockIsMobile, updateMobileState: () => {} }),
}))

const mockCanAct = ref(true)
const mockAccess = ref({ isAdmin: false, permissions: [] as string[] })
vi.mock('../src/approvals/permissions', () => ({
  useApprovalPermissions: () => ({ canAct: mockCanAct, permissions: mockAccess }),
}))

const elMessage = vi.hoisted(() => ({
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}))
vi.mock('element-plus', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('element-plus').catch(() => ({}))
  return { ...actual, ElMessage: elMessage }
})

const getApprovalMock = vi.fn()
const getApprovalHistoryMock = vi.fn()
const dispatchActionMock = vi.fn()
const remindApprovalMock = vi.fn()
const markApprovalReadMock = vi.fn().mockResolvedValue({ ok: true })

vi.mock('../src/approvals/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/approvals/api')>()
  return {
    ...actual,
    getApproval: (...args: unknown[]) => getApprovalMock(...args),
    getApprovalHistory: (...args: unknown[]) => getApprovalHistoryMock(...args),
    dispatchAction: (...args: unknown[]) => dispatchActionMock(...args),
    markApprovalRead: (...args: unknown[]) => markApprovalReadMock(...args),
    remindApproval: (...args: unknown[]) => remindApprovalMock(...args),
    searchApprovalDirectoryUsers: vi.fn().mockResolvedValue([]),
  }
})

vi.mock('../src/approvals/directoryResolve', () => ({
  ensureUserNamesResolved: vi.fn(),
  getResolvedUserName: () => null,
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getCurrentUser: () => ({ id: 'user_99' }),
    getCurrentUserId: vi.fn().mockResolvedValue('user_99'),
  }),
}))

vi.mock('../src/approvals/templateStore', () => ({
  useApprovalTemplateStore: () => ({
    activeTemplate: null,
    activeVersion: null,
    loadTemplate: vi.fn().mockResolvedValue(undefined),
    loadVersion: vi.fn().mockResolvedValue(undefined),
  }),
}))

function stub(name: string, tag = 'div') {
  return defineComponent({
    name,
    props: { modelValue: {}, type: String, label: String, title: String },
    emits: ['update:modelValue', 'click', 'confirm', 'change'],
    render() {
      return h(tag, { 'data-stub': name }, this.$slots.default?.())
    },
  })
}

const ElButton = defineComponent({
  name: 'ElButton',
  props: { type: String, loading: Boolean, disabled: Boolean, text: Boolean, plain: Boolean, link: Boolean },
  emits: ['click'],
  render() {
    const isDisabled = this.disabled || this.loading
    return h('button', {
      'data-el-button': this.type || 'default',
      disabled: isDisabled,
      onClick: (e: Event) => {
        if (isDisabled) return
        this.$emit('click', e)
      },
    }, this.$slots.default?.())
  },
})
const ElAlert = defineComponent({
  name: 'ElAlert',
  props: { title: String, type: String, closable: Boolean, showIcon: Boolean },
  emits: ['close'],
  render() {
    return h('div', { 'data-el-alert': this.type || 'default' }, [this.title, this.$slots.default?.()] as any)
  },
})
const ElPopconfirm = defineComponent({
  name: 'ElPopconfirm',
  props: { title: String, confirmButtonText: String, cancelButtonText: String },
  emits: ['confirm'],
  render() {
    return h('div', { 'data-el-popconfirm': this.title }, [this.$slots.reference?.()])
  },
})
const ElTableColumn = defineComponent({
  name: 'ElTableColumn',
  props: { prop: String, label: String },
  render() { return h('div', { 'data-column': this.prop || this.label }) },
})
const ElDialog = defineComponent({
  name: 'ElDialog',
  props: { modelValue: Boolean, title: String, width: String },
  emits: ['update:modelValue'],
  render() {
    return h('div', { 'data-el-dialog': this.title, 'data-open': this.modelValue ? 'true' : 'false' }, [
      this.$slots.default?.(),
      this.$slots.footer?.(),
    ])
  },
})
const ElInput = defineComponent({
  name: 'ElInput',
  props: { modelValue: String, type: String, rows: Number, placeholder: String, disabled: Boolean },
  emits: ['update:modelValue'],
  render() {
    return h('textarea', {
      value: this.modelValue,
      disabled: this.disabled,
      onInput: (e: Event) => this.$emit('update:modelValue', (e.target as HTMLTextAreaElement).value),
    })
  },
})

const stubDirective = { mounted() {}, updated() {} }

async function flushUi(cycles = 6): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function deferred<T>() {
  let resolvePromise!: (value: T) => void
  const promise = new Promise<T>((res) => { resolvePromise = res })
  return { promise, resolve: resolvePromise }
}

/**
 * The reader is a seat holder at the current node with an add-signed colleague beside them, and the
 * instance has already visited another node — the shape in which ALL SIX verbs are otherwise
 * eligible, so a missing button in these tests is this field talking and nothing else.
 */
function instance(id: string, overrides: Record<string, unknown> = {}): any {
  return {
    id,
    title: `审批 ${id}`,
    status: 'pending',
    templateId: null,
    requester: { id: 'user_requester', name: '张三' },
    requestNo: `AP-${id.toUpperCase()}`,
    currentStep: 2,
    totalSteps: 2,
    currentNodeKey: 'approval_2',
    createdAt: '2026-09-01T10:00:00.000Z',
    updatedAt: '2026-09-01T10:00:00.000Z',
    formSnapshot: {},
    policy: { rejectCommentRequired: true, allowRevoke: true, sourceOfTruth: 'platform' },
    assignments: [
      { id: 'as_1', type: 'user', assigneeId: 'user_99', nodeKey: 'approval_2', isActive: true, metadata: {} },
      { id: 'as_2', type: 'user', assigneeId: 'user_co', nodeKey: 'approval_2', isActive: true, metadata: { addSign: true } },
    ],
    ...overrides,
  }
}

const HISTORY = [
  {
    id: 'h_1',
    action: 'approve',
    actorId: 'user_prev',
    actorName: '前一位',
    comment: null,
    fromStatus: 'pending',
    toStatus: 'pending',
    occurredAt: '2026-09-01T10:05:00.000Z',
    metadata: { nodeKey: 'approval_1' },
  },
]

/** Every decision verb the server gates with the same seat predicate and the view renders here. */
const DECISION_BUTTONS = [
  'approval-approve-button',
  'approval-reject-button',
  'approval-return-button',
  'approval-transfer-button',
  'approval-add-sign-button',
  'approval-reduce-sign-button',
] as const

function q(container: HTMLElement, testid: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${testid}"]`)
}

function renderedDecisionButtons(container: HTMLElement): string[] {
  return DECISION_BUTTONS.filter((testid) => q(container, testid) !== null)
}

const HANDLER = {
  version: 3, currentNodeType: 'handler', currentNodeKey: 'handle_1', canDecideCurrentNode: true,
  handlerOpinionRequired: true, fieldAccess: { note: 'required', locked: 'readonly', secret: 'hidden' },
  formSchema: { fields: [
    { id: 'note', type: 'text', label: 'Work performed' },
    { id: 'locked', type: 'text', label: 'Reference' },
    { id: 'secret', type: 'text', label: 'Hidden' },
    { id: 'count', type: 'number', label: 'Count', props: { min: 0, step: 1 } },
  ] },
  formSnapshot: { note: '', locked: 'Fixed reference', secret: 'Hidden value', count: 1 },
}

describe('ApprovalDetailView handler submission', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement
  beforeEach(() => {
    useLocale().setLocale('en-US'); setActivePinia(createPinia())
    mockRouteParams.id = 'apv_a'; mockCanAct.value = true
    mockAccess.value = { isAdmin: false, permissions: [] }; mockIsMobile.value = false
    mockHasFeature.mockReset().mockReturnValue(false); mockProductFeatures.value = {}
    getApprovalMock.mockReset()
    getApprovalHistoryMock.mockReset().mockResolvedValue(HISTORY)
    dispatchActionMock.mockReset().mockImplementation((id: string) => Promise.resolve(instance(id, { ...HANDLER, status: 'approved' })))
    vi.clearAllMocks()
    container = document.createElement('div'); document.body.appendChild(container)
  })
  afterEach(() => { app?.unmount(); container.remove(); app = null })
  async function mountView(overrides: Record<string, unknown> = {}) {
    getApprovalMock.mockImplementation((id: string) => Promise.resolve(instance(id, { ...HANDLER, ...overrides })))
    app = createApp(defineComponent({ setup: () => () => h(ApprovalDetailView) }))
    for (const name of ['ElDivider', 'ElEmpty', 'ElTable', 'ElTimeline', 'ElTimelineItem', 'ElForm', 'ElFormItem', 'ElSelect', 'ElOption', 'ElRadioGroup', 'ElRadio', 'ElIcon', 'ElTag', 'ElSkeleton', 'ElSkeletonItem', 'ElDatePicker']) app.component(name, stub(name))
    app.component('ElInput', ElInput)
    app.component('ElInputNumber', defineComponent({
      props: { modelValue: Number, disabled: Boolean }, emits: ['update:modelValue'],
      render() { return h('input', { type: 'number', value: this.modelValue, disabled: this.disabled, onInput: (e: Event) => this.$emit('update:modelValue', Number((e.target as HTMLInputElement).value)) }) },
    }))
    app.component('ElDialog', ElDialog); app.component('ElTableColumn', ElTableColumn)
    app.component('ElButton', ElButton); app.component('ElAlert', ElAlert); app.component('ElPopconfirm', ElPopconfirm)
    app.directive('loading', stubDirective); app.mount(container); await flushUi()
  }
  function query(id: string): HTMLElement | null { return q(container, id) }
  function confirm(): HTMLButtonElement { return query('approval-action-dialog-confirm') as HTMLButtonElement }
  async function openHandle() { query('approval-handle-button')!.click(); await flushUi() }
  async function fill(selector: string, value: string) {
    const input = container.querySelector(selector) as HTMLInputElement
    expect(input, selector).toBeTruthy()
    input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); await flushUi()
  }
  async function fillComment(value = 'Completed') {
    await fill('[data-testid="approval-action-dialog"] > [data-stub="ElForm"] > [data-stub="ElFormItem"] textarea', value)
  }
  async function fillRequired() { await fill('[data-testid="approval-handler-field-note"] textarea', 'Packed and checked'); await fillComment() }

  it.each([
    ['zh-CN', '自动办理', '系统自动办理', '办理'],
    ['en-US', 'Automatically handled', 'System automatic handling', 'Handled'],
  ])('distinguishes automatic and human handling in the %s timeline', async (locale, automaticLabel, systemLabel, manualLabel) => {
    useLocale().setLocale(locale as 'zh-CN' | 'en-US')
    getApprovalHistoryMock.mockResolvedValue([
      ...['handler-dedup-adjacent', 'handler-dedup-historical'].map((reason, index) => ({
        ...HISTORY[0],
        id: `automatic_${index}`,
        action: 'handle',
        actorId: 'system:auto-approval',
        actorName: 'system:auto-approval',
        metadata: { nodeKey: `handle_${index}`, reason },
      })),
      { ...HISTORY[0], id: 'manual', action: 'handle', metadata: { nodeKey: 'handle_manual' } },
    ])
    await mountView()
    const headers = Array.from(container.querySelectorAll('.approval-detail__timeline-header'))
    expect(headers).toHaveLength(3)
    for (const header of headers.slice(0, 2)) {
      expect(header.querySelector('strong')?.textContent).toBe(systemLabel)
      expect(header.querySelector('[data-stub="ElTag"]')?.textContent?.trim()).toBe(automaticLabel)
    }
    expect(headers[2]?.querySelector('strong')?.textContent).toBe('前一位')
    expect(headers[2]?.querySelector('[data-stub="ElTag"]')?.textContent?.trim()).toBe(manualLabel)
  })

  it('offers handling, honors field access, and posts only edited fields', async () => {
    await mountView()
    expect(query('approval-handle-button')).toBeTruthy()
    for (const id of ['approval-approve-button', 'approval-reject-button', 'approval-return-button', 'approval-add-sign-button', 'approval-reduce-sign-button']) expect(query(id), id).toBeNull()
    expect(query('approval-transfer-button')).toBeTruthy()
    await openHandle(); expect(confirm().disabled).toBe(true)
    expect(query('approval-handler-field-secret')).toBeNull()
    expect(query('approval-handler-readonly-locked')!.textContent).toContain('read-only')
    expect(query('approval-handler-readonly-locked')!.querySelector('textarea')).toBeNull()
    await fillRequired(); await fill('[data-testid="approval-handler-field-count"] input', '0')
    expect(confirm().disabled).toBe(false)
    getApprovalMock.mockResolvedValue(instance('apv_a', { ...HANDLER, status: 'approved' }))
    confirm().click(); await flushUi()
    expect(dispatchActionMock).toHaveBeenCalledWith('apv_a', { action: 'handle', expectedVersion: 3, comment: 'Completed', fieldWrites: { note: 'Packed and checked', count: 0 } })
    expect(elMessage.success).toHaveBeenCalledWith('Handling submitted')
    expect(query('approval-handle-button')).toBeNull(); expect(getApprovalMock).toHaveBeenCalledTimes(2)
  })
  it.each([{ canDecideCurrentNode: false }, { canDecideCurrentNode: undefined }, { status: 'approved' }])('requires a current authorized seat: %o', async overrides => {
    await mountView(overrides); expect(query('approval-handle-button')).toBeNull(); expect(query('approval-approve-button')).toBeNull()
  })
  it.each([undefined, null, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])('requires a nonnegative safe integer version: %s', async version => {
    await mountView({ version }); expect(query('approval-handle-button')).toBeNull()
  })
  it('shows personal submissions separately and requires a new answer even if the original field is populated', async () => {
    await mountView({
      handlerWorkMode: 'independent', handlerOpinionRequired: false, formSnapshot: { note: 'Submitted request' },
      independentHandlerResults: [{ actorId: 'peer', actorName: 'Other reviewer', nodeKey: 'handle_1', entryEpoch: 1, values: { note: 'Peer response' } }],
    })
    const results = query('approval-independent-results')!
    expect(results.textContent).toContain('Individual form responses')
    expect(results.textContent).toContain('Round 1')
    expect(results.textContent).toContain('Other reviewer')
    expect(results.textContent).toContain('Peer response')
    expect(results.textContent).not.toContain('Submitted request')
    await openHandle()
    expect(confirm().disabled).toBe(true)
    const selector = '[data-testid="approval-handler-field-note"] textarea'
    expect((container.querySelector(selector) as HTMLTextAreaElement).value).toBe('')
    await fill(selector, 'My review')
    expect(confirm().disabled).toBe(false)
    confirm().click()
    await flushUi()
    expect(dispatchActionMock).toHaveBeenCalledWith('apv_a', { action: 'handle', expectedVersion: 3, comment: undefined, fieldWrites: { note: 'My review' } })
  })
  it('accepts version zero and submits that exact version', async () => {
    await mountView({ version: 0, handlerOpinionRequired: false, fieldAccess: {} }); await openHandle()
    confirm().click(); await flushUi()
    expect(dispatchActionMock).toHaveBeenCalledWith('apv_a', { action: 'handle', expectedVersion: 0, comment: undefined })
  })
  it('invalidates the draft if only its server version changes', async () => {
    await mountView(); await openHandle(); await fillRequired()
    const { useApprovalStore } = await import('../src/approvals/store')
    useApprovalStore().activeApproval = instance('apv_a', { ...HANDLER, version: 4 })
    await flushUi(); expect(query('approval-handler-context-changed')).toBeTruthy()
    expect(confirm().disabled).toBe(true); confirm().click(); expect(dispatchActionMock).not.toHaveBeenCalled()
  })
  it('also requires the action grant', async () => { mockCanAct.value = false; await mountView(); expect(query('approval-handle-button')).toBeNull() })
  it('permits opinion-only handling without field access, but cannot edit fields', async () => {
    await mountView({ fieldAccess: undefined }); await openHandle()
    expect(query('approval-handler-access-unavailable')).toBeTruthy()
    expect(query('approval-handler-field-note')!.querySelector('textarea')).toBeNull()
    await fillComment('Checked'); confirm().click(); await flushUi()
    expect(dispatchActionMock).toHaveBeenCalledWith('apv_a', { action: 'handle', expectedVersion: 3, comment: 'Checked' })
  })
  it('uses an explicit empty access map as editable and permits no-op field submission', async () => {
    await mountView({ fieldAccess: {}, handlerOpinionRequired: false, nodeOperations: { commentRequired: 'always' } }); await openHandle()
    expect(query('approval-handler-field-note')!.querySelector('textarea')).toBeTruthy(); expect(confirm().disabled).toBe(false)
    confirm().click(); await flushUi()
    expect(dispatchActionMock).toHaveBeenCalledWith('apv_a', { action: 'handle', expectedVersion: 3, comment: undefined })
  })
  it('explains empty required unsupported fields and prevents an impossible submission', async () => {
    await mountView({ fieldAccess: { files: 'required' }, handlerOpinionRequired: false,
      formSchema: { fields: [{ id: 'files', type: 'attachment', label: 'Evidence' }] }, formSnapshot: {} })
    await openHandle()
    expect(query('approval-handler-readonly-files')!.textContent).toContain('not supported')
    expect(query('approval-handler-required-error')!.textContent).toContain('cannot be edited here')
    expect(confirm().disabled).toBe(true); confirm().click(); expect(dispatchActionMock).not.toHaveBeenCalled()
  })
  it('shows the same Chinese batch refusal in the dialog and banner', async () => {
    useLocale().setLocale('zh-CN')
    await mountView()
    await openHandle()
    await fillRequired()
    dispatchActionMock.mockRejectedValueOnce(new ApprovalApiError(
      'Save the results for every batch record before completing handling', 422, 'BATCH_RESULTS_INCOMPLETE',
    ))
    confirm().click()
    await flushUi()
    const message = '请先在“逐条办理结果”中保存本批所有记录，再完成办理。'
    expect(query('approval-action-dialog-error')?.textContent).toBe(message)
    expect(query('approval-detail-error-banner')?.textContent).toContain(message)
    expect(container.textContent).not.toContain('Save the results for every batch record')
  })
  it('preserves inputs and server failures, refuses double submits, and allows retry', async () => {
    await mountView(); await openHandle(); await fillRequired()
    let reject!: (error: Error) => void
    dispatchActionMock.mockReturnValueOnce(new Promise((_resolve, rejectPromise) => { reject = rejectPromise }))
    confirm().click(); confirm().click(); await flushUi(); expect(dispatchActionMock).toHaveBeenCalledTimes(1)
    reject(new Error('Could not complete this step')); await flushUi()
    expect(query('approval-action-dialog-error')!.textContent).toContain('Could not complete this step')
    expect((query('approval-handler-field-note')!.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Packed and checked')
    expect(confirm().disabled).toBe(false); confirm().click(); await flushUi(); expect(dispatchActionMock).toHaveBeenCalledTimes(2)
  })
  it('clears a draft on navigation and never announces a departed success', async () => {
    await mountView(); await openHandle(); await fillRequired()
    const request = deferred<unknown>(); dispatchActionMock.mockReturnValueOnce(request.promise)
    confirm().click(); await flushUi(); mockRouteParams.id = 'apv_b'; await flushUi()
    expect(query('approval-action-dialog')!.getAttribute('data-open')).toBe('false')
    request.resolve(instance('apv_a', { status: 'approved' })); await flushUi()
    expect(elMessage.success).not.toHaveBeenCalled()
    expect(getApprovalMock.mock.calls.map(call => call[0])).toEqual(['apv_a', 'apv_b'])
    await openHandle()
    expect((query('approval-handler-field-note')!.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')
    expect(confirm().disabled).toBe(true)
  })
  it('invalidates an open draft after a same-instance form or node refresh', async () => {
    await mountView(); await openHandle(); await fillRequired()
    const { useApprovalStore } = await import('../src/approvals/store')
    useApprovalStore().activeApproval = instance('apv_a', { ...HANDLER, updatedAt: '2026-09-02T00:00:00Z', currentNodeKey: 'handle_2' })
    await flushUi(); expect(query('approval-handler-context-changed')).toBeTruthy(); expect(query('approval-handler-fields')).toBeNull()
    expect(confirm().disabled).toBe(true); confirm().click(); expect(dispatchActionMock).not.toHaveBeenCalled()
  })
  it('does not announce a departed failure on the next instance', async () => {
    await mountView(); await openHandle(); await fillRequired()
    let reject!: (error: Error) => void
    dispatchActionMock.mockReturnValueOnce(new Promise((_resolve, rejectPromise) => { reject = rejectPromise }))
    confirm().click(); await flushUi(); mockRouteParams.id = 'apv_b'; await flushUi()
    reject(new Error('Outgoing handler failed')); await flushUi()
    expect(query('approval-action-dialog-error')).toBeNull()
    expect(container.textContent).not.toContain('Outgoing handler failed')
    expect(elMessage.error).not.toHaveBeenCalled()
  })
  it('keeps a required field fillable when another edit would hide it', async () => {
    await mountView({ handlerOpinionRequired: false, fieldAccess: { note: 'required' },
      formSchema: { fields: [
        { id: 'show', type: 'text', label: 'Show detail' },
        { id: 'note', type: 'text', label: 'Required detail', visibilityRule: { fieldId: 'show', operator: 'eq', value: 'yes' } },
      ] }, formSnapshot: { show: 'yes', note: '' } })
    await openHandle(); await fill('[data-testid="approval-handler-field-show"] textarea', 'no')
    expect(query('approval-handler-field-note')).toBeTruthy(); expect(confirm().disabled).toBe(true)
    await fill('[data-testid="approval-handler-field-note"] textarea', 'Required work')
    expect(confirm().disabled).toBe(false)
    confirm().click(); await flushUi()
    expect(dispatchActionMock).toHaveBeenCalledWith('apv_a', { action: 'handle', expectedVersion: 3, comment: undefined, fieldWrites: { show: 'no', note: 'Required work' } })
  })
  it('supports mobile and refreshes a stale rejection without a second action', async () => {
    mockIsMobile.value = true; mockHasFeature.mockReturnValue(true)
    await mountView(); await openHandle(); await fillRequired(); expect(query('approval-transfer-button')).toBeNull()
    dispatchActionMock.mockRejectedValue(Object.assign(new Error('Step already handled'), { status: 409 }))
    getApprovalMock.mockResolvedValue(instance('apv_a', { ...HANDLER, status: 'approved' }))
    confirm().click(); await flushUi()
    expect(dispatchActionMock).toHaveBeenCalledTimes(1); expect(getApprovalMock).toHaveBeenCalledTimes(2); expect(query('approval-handle-button')).toBeNull()
  })
})
