import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLocale } from '../src/composables/useLocale'
import {
  createApp,
  defineComponent,
  h,
  inject,
  nextTick,
  provide,
  reactive,
  ref,
  Teleport,
  type App as VueApp,
  type Slot,
} from 'vue'
import { NETWORK_UNREACHABLE_COPY } from '../src/utils/networkErrors'

const pushSpy = vi.fn().mockResolvedValue(undefined)

// ---------------------------------------------------------------------------
// element-plus — ElMessage spies. `ApprovalCenterView` imports `ElMessage` (a plain JS API,
// not a component — the `<el-table>`/`<el-button>` etc. tags below are resolved purely via the
// `app.component(...)` stub registrations in `mountView()`, unrelated to this mock) directly, so
// mocking the module lets B1-03's inline-approve/reject + batch-manifest tests assert on the
// exact toast copy without rendering real Element Plus notifications into `document.body`.
// ---------------------------------------------------------------------------
const elSuccessSpy = vi.fn()
const elWarningSpy = vi.fn()
const elErrorSpy = vi.fn()

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('element-plus').catch(() => ({}))
  return {
    ...actual,
    ElMessage: {
      success: elSuccessSpy,
      warning: elWarningSpy,
      error: elErrorSpy,
      info: vi.fn(),
    },
  }
})

// ---------------------------------------------------------------------------
// approvals/api — dispatchAction/getPendingCount/markAllApprovalsRead/remindApproval. B1-03's
// inline approve/reject and the batch failure manifest all go through `dispatchAction`
// (single-instance and, via `runApprovalBatchAction`'s `dispatch` callback, per-row in a batch),
// so this needs to be independently resolvable/rejectable per test rather than the real module's
// always-succeeds mock-mode fixture.
//
// B2-01: `getTemplate` backs the list row key-field summary (`useApprovalListFieldSummary`).
// Defaults to an empty-fields schema so any row that happens to carry a templateId in a test that
// isn't specifically about the summary still resolves harmlessly (no unhandled rejection, no
// summary rendered since there is nothing eligible in an empty `fields` array).
// ---------------------------------------------------------------------------
const dispatchActionSpy = vi.fn<[string, unknown], Promise<unknown>>().mockResolvedValue({})
const getPendingCountSpy = vi.fn().mockResolvedValue({ count: 0, unreadCount: 0 })
const markAllApprovalsReadSpy = vi.fn().mockResolvedValue({ markedCount: 0 })
const remindApprovalSpy = vi.fn().mockResolvedValue({ ok: true, data: {} })
const getTemplateSpy = vi.fn().mockResolvedValue({ formSchema: { fields: [] } })
// Test report 2026-10-08 T4b: the summary line resolves `user` (人员) values through the shared
// directory cache, whose batch fetch is `resolveApprovalDirectoryUsers`. Resolves immediately so the
// cache's retry backoff is never entered (see directoryResolve.ts on the cross-test timer hazard).
const resolveApprovalDirectoryUsersSpy = vi.fn().mockResolvedValue([])

// B3-03: the filter bar's template dropdown fetches options via listTemplates() on mount.
const listTemplatesSpy = vi.fn().mockResolvedValue({ data: [], total: 0 })

// #6524 N0-a: the 考勤审批 entry reads its 「考勤待审 N」 total from the shared pending list query
// filtered to the attendance workflow (`listApprovals`), never from the rows loaded on the page.
const listApprovalsSpy = vi.fn().mockResolvedValue({ data: [], total: 0 })

// F3-E1: the 导出 CSV button's one call. The view also imports the error class and the client-side
// "not a CSV" code from the same module to classify a failure, so both are part of this mock; the
// class is a structural stand-in (the real one's wire behaviour is covered in
// approvalApiErrorSurfacing.spec.ts).
const exportApprovalsCsvSpy = vi.fn()
const MOCK_EXPORT_UNEXPECTED_RESPONSE = 'APPROVAL_EXPORT_UNEXPECTED_RESPONSE'
class MockApprovalApiError extends Error {
  readonly status: number
  readonly code?: string
  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'ApprovalApiError'
    this.status = status
    this.code = code
  }
}

vi.mock('../src/approvals/api', () => ({
  dispatchAction: (...args: [string, unknown]) => dispatchActionSpy(...args),
  getPendingCount: (...args: unknown[]) => getPendingCountSpy(...args),
  markAllApprovalsRead: (...args: unknown[]) => markAllApprovalsReadSpy(...args),
  remindApproval: (...args: unknown[]) => remindApprovalSpy(...args),
  getTemplate: (...args: [string]) => getTemplateSpy(...args),
  resolveApprovalDirectoryUsers: (...args: unknown[]) => resolveApprovalDirectoryUsersSpy(...args),
  listTemplates: (...args: unknown[]) => listTemplatesSpy(...args),
  listApprovals: (...args: unknown[]) => listApprovalsSpy(...args),
  exportApprovalsCsv: (...args: unknown[]) => exportApprovalsCsvSpy(...args),
  ApprovalApiError: MockApprovalApiError,
  APPROVAL_EXPORT_UNEXPECTED_RESPONSE: MOCK_EXPORT_UNEXPECTED_RESPONSE,
}))

// B3-03: REACTIVE so a deep-link test can set `?templateId=...&createdFrom=...&createdTo=...`
// BEFORE mounting (mirrors landing here from an ApprovalMetricsView 看板钻取 link) AND mutate it
// AFTER mounting (mirrors a params-only navigation reusing the mounted instance — the view's
// `watch(() => route.query, ...)` must observe the change). `name` matches the real
// `approval-list` route because the view's watcher is route-name-guarded. Every other existing
// test leaves the query at its default {} from beforeEach, unchanged.
const mockRoute = reactive({
  name: 'approval-list' as string | undefined,
  params: {},
  query: {} as Record<string, string>,
  path: '/approvals',
  meta: {},
})

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return {
    ...actual,
    useRouter: () => ({
      push: pushSpy,
      back: vi.fn(),
    }),
    useRoute: () => mockRoute,
  }
})

// Mock the approval store
const mockPendingApprovals = ref<any[]>([])
const mockMyApprovals = ref<any[]>([])
const mockCcApprovals = ref<any[]>([])
const mockCompletedApprovals = ref<any[]>([])
// B3-01 (我已处理 5th tab)
const mockProcessedApprovals = ref<any[]>([])
const mockLoading = ref(false)
const mockError = ref<string | null>(null)
const loadPendingSpy = vi.fn().mockResolvedValue(undefined)
const loadMineSpy = vi.fn().mockResolvedValue(undefined)
const loadCcSpy = vi.fn().mockResolvedValue(undefined)
const loadCompletedSpy = vi.fn().mockResolvedValue(undefined)
const loadProcessedSpy = vi.fn().mockResolvedValue(undefined)

vi.mock('../src/approvals/store', () => ({
  useApprovalStore: () => ({
    get approvals() { return [] },
    get pendingApprovals() { return mockPendingApprovals.value },
    get myApprovals() { return mockMyApprovals.value },
    get ccApprovals() { return mockCcApprovals.value },
    get completedApprovals() { return mockCompletedApprovals.value },
    get processedApprovals() { return mockProcessedApprovals.value },
    get activeApproval() { return null },
    get history() { return [] },
    get loading() { return mockLoading.value },
    get error() { return mockError.value },
    get totalPending() { return mockPendingApprovals.value.length },
    get totalMine() { return mockMyApprovals.value.length },
    get totalCc() { return mockCcApprovals.value.length },
    get totalCompleted() { return mockCompletedApprovals.value.length },
    get totalProcessed() { return mockProcessedApprovals.value.length },
    get pendingCount() { return mockPendingApprovals.value.length },
    approvalById: () => undefined,
    loadPending: loadPendingSpy,
    loadMine: loadMineSpy,
    loadCc: loadCcSpy,
    loadCompleted: loadCompletedSpy,
    loadProcessed: loadProcessedSpy,
    loadDetail: vi.fn(),
    loadHistory: vi.fn(),
    submitApproval: vi.fn(),
    executeAction: vi.fn(),
  }),
}))

// Stub Element Plus components
const ElTabs = defineComponent({
  name: 'ElTabs',
  props: { modelValue: String },
  emits: ['update:modelValue', 'tab-change'],
  render() {
    return h('div', { 'data-el-tabs': this.modelValue }, [
      // F3-E1 test-only affordance (same idea as `test-select-all-rows` below): the real tab
      // header cannot be clicked through this stub, so expose a direct trigger that does what a
      // header click does — v-model update, then `tab-change`.
      ...['pending', 'mine', 'cc', 'completed', 'processed'].map((name) => h('button', {
        type: 'button',
        'data-testid': `test-switch-tab-${name}`,
        onClick: () => {
          this.$emit('update:modelValue', name)
          this.$emit('tab-change', name)
        },
      })),
      this.$slots.default?.(),
    ])
  },
})

const ElTabPane = defineComponent({
  name: 'ElTabPane',
  props: { label: String, name: String },
  render() {
    return h('div', { 'data-tab-pane': this.name, 'data-tab-label': this.label }, [
      this.$slots.label?.(),
      this.$slots.default?.(),
    ])
  },
})

// B1-03 needs to actually exercise per-row scoped-slot content (inline approve/reject buttons,
// the 已等待 cell) rather than just count table/column placeholders, so ElTable/ElTableColumn
// upgrade to the same registry pattern as `approvalTemplateCenterCategory.spec.ts`:
// ElTableColumn children register their `#default="{ row }"` slot into a shared registry via
// provide/inject; ElTable then walks `data` × registry to emit real per-row markup. The
// `test-select-all-rows` trigger (B1-04) and the `data-el-table` marker are both preserved.
type ColumnRegistryEntry = {
  key: string
  prop?: string
  label?: string
  defaultSlot?: Slot
}
type ColumnRegistry = {
  columns: ColumnRegistryEntry[]
  register: (entry: ColumnRegistryEntry) => void
}
const COLUMN_REGISTRY_KEY = Symbol('el-table-columns')

const ElTable = defineComponent({
  name: 'ElTable',
  props: {
    data: Array,
    loading: Boolean,
    stripe: Boolean,
    highlightCurrentRow: Boolean,
    maxHeight: [String, Number],
    rowKey: [String, Function],
  },
  emits: ['row-click', 'selection-change'],
  setup(props, { slots, emit }) {
    const registry = reactive<ColumnRegistry>({
      columns: [],
      register(entry) {
        registry.columns.push(entry)
      },
    })
    provide(COLUMN_REGISTRY_KEY, registry)
    return () => {
      // Instantiate the default slot once so each ElTableColumn child's setup() runs and
      // registers itself; rendered off-screen since the real per-row output is emitted below.
      const columnInstances = slots.default?.() ?? []
      const rows = (props.data as any[] | undefined) ?? []
      return h('div', { 'data-el-table': 'true' }, [
        // B1-04 test-only affordance: the real checkbox selection column can't be driven
        // headlessly here, so expose a direct trigger for "select every row currently bound to
        // `data`" — the SFC's own `handlePendingSelectionChange` still applies
        // `isRowBatchSelectable`, so this stays honest about what ends up selected.
        h('button', {
          type: 'button',
          'data-testid': 'test-select-all-rows',
          onClick: () => emit('selection-change', rows),
        }, 'select-all'),
        h('div', { style: 'display:none' }, columnInstances),
        ...rows.map((row, i) =>
          h(
            'div',
            {
              'data-el-row': (row?.id as string | undefined) ?? String(i),
              key: (row?.id as string | undefined) ?? String(i),
              // Bubble phase (the default): a descendant button's `.stop` (e.g. the inline
              // 通过/驳回 actions) correctly prevents this from firing, matching real
              // `@row-click` vs a row-scoped action button.
              onClick: () => emit('row-click', row),
            },
            registry.columns.map((col) =>
              col.defaultSlot
                ? h('div', { 'data-el-cell': col.prop || col.label || col.key }, col.defaultSlot({ row }))
                : h('div', { 'data-el-cell-header': col.prop || col.label }, ''),
            ),
          ),
        ),
      ])
    }
  },
})

let columnSeq = 0
const ElTableColumn = defineComponent({
  name: 'ElTableColumn',
  props: {
    prop: String,
    label: String,
    width: [String, Number],
    minWidth: [String, Number],
    fixed: String,
    type: String,
    selectable: Function,
  },
  setup(props, { slots }) {
    const registry = inject<ColumnRegistry | null>(COLUMN_REGISTRY_KEY, null)
    if (registry) {
      registry.register({
        key: `col-${columnSeq++}`,
        prop: props.prop,
        label: props.label,
        defaultSlot: slots.default,
      })
    }
    return () => null
  },
})

// B1-03: real popconfirm semantics are two clicks — the reference OPENS the popup (real
// Element Plus never dispatches anything on that click alone), and a SEPARATE 确认 button
// INSIDE the popup (which Element Plus renders in a teleported popper, OUTSIDE the reference's
// DOM subtree) actually emits `confirm`. Teleporting this test-only confirm trigger to
// `document.body` reproduces that structural guarantee — a click on it can never bubble to an
// ancestor row's `@row-click`, by construction, regardless of the reference's own `.stop` or any
// re-render timing. (An earlier `onClickCapture`-on-a-wrapping-span design tried to fake this via
// event-PHASE ordering instead of DOM structure; it raced against Vue's re-render scheduling —
// intermittently failing only when run alongside other spec files — so it was replaced with this
// unconditionally-robust Teleport.)
const ElPopconfirm = defineComponent({
  name: 'ElPopconfirm',
  props: { title: String, confirmButtonText: String, cancelButtonText: String },
  emits: ['confirm', 'cancel'],
  render() {
    return h('span', { 'data-el-popconfirm': this.title ?? '' }, [
      this.$slots.reference?.(),
      h(Teleport, { to: 'body' }, [
        h('button', {
          type: 'button',
          'data-el-popconfirm-confirm': this.title ?? '',
          onClick: () => this.$emit('confirm'),
        }, '确认'),
      ]),
    ])
  },
})

const ElTag = defineComponent({
  name: 'ElTag',
  props: { type: String, size: String },
  render() {
    return h('span', { 'data-el-tag': this.type, class: `el-tag--${this.type}` }, this.$slots.default?.())
  },
})

const ElInput = defineComponent({
  name: 'ElInput',
  props: { modelValue: String, placeholder: String, clearable: Boolean, type: String, rows: Number },
  emits: ['update:modelValue', 'clear'],
  render() {
    return h('input', {
      'data-el-input': 'true',
      value: this.modelValue ?? '',
      placeholder: this.placeholder,
      onInput: (e: Event) => this.$emit('update:modelValue', (e.target as HTMLInputElement).value),
    })
  },
})

const ElSelect = defineComponent({
  name: 'ElSelect',
  props: { modelValue: [String, Array], placeholder: String, clearable: Boolean, multiple: Boolean, filterable: Boolean },
  emits: ['update:modelValue', 'change'],
  render() {
    // B3-03: a native `change` drives v-model + @change (like the real component) so tests can
    // exercise the filter bar's own reload path, not just deep-link prefill.
    return h('select', {
      'data-el-select': 'true',
      onChange: (e: Event) => {
        const value = (e.target as HTMLSelectElement).value
        this.$emit('update:modelValue', value)
        this.$emit('change', value)
      },
    }, this.$slots.default?.())
  },
})

// B3-03: interactive stand-in for the created-range picker (same pattern as
// approvalMetricsView.spec.ts's set-date-range stub) — clicking commits a fixed
// YYYY-MM-DD day-boundary range through v-model + @change.
const ElDatePicker = defineComponent({
  name: 'ElDatePicker',
  props: { modelValue: { type: Array, default: null } },
  emits: ['update:modelValue', 'change'],
  render() {
    return h('button', {
      onClick: () => {
        const range = ['2026-05-01', '2026-06-30']
        this.$emit('update:modelValue', range)
        this.$emit('change', range)
      },
    }, 'created-range')
  },
})

const ElOption = defineComponent({
  name: 'ElOption',
  props: { label: String, value: String },
  render() {
    return h('option', { value: this.value }, this.label)
  },
})

const ElPagination = defineComponent({
  name: 'ElPagination',
  props: { background: Boolean, layout: String, total: Number, currentPage: Number, pageSize: Number },
  emits: ['update:currentPage'],
  render() {
    return h('div', { 'data-el-pagination': 'true' })
  },
})

const ElButton = defineComponent({
  name: 'ElButton',
  props: { type: String, text: Boolean, link: Boolean, plain: Boolean, size: String, loading: Boolean, disabled: Boolean },
  emits: ['click'],
  render() {
    // B1-04: reflect `disabled`/`loading` on the native button (matches real el-button, which
    // also treats `loading` as disabled) so the batch-reject pre-flight is actually testable — a
    // disabled button must not fire its click handler.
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

const ElDialog = defineComponent({
  name: 'ElDialog',
  props: { modelValue: Boolean, title: String, width: String },
  emits: ['update:modelValue'],
  render() {
    if (!this.modelValue) return null
    return h('div', { 'data-el-dialog': this.title }, [this.$slots.default?.(), this.$slots.footer?.()])
  },
})

const ElAlert = defineComponent({
  name: 'ElAlert',
  props: { title: String, type: String, showIcon: Boolean, closable: Boolean },
  render() {
    return h('div', { 'data-el-alert': this.type }, this.title)
  },
})

const ElEmpty = defineComponent({
  name: 'ElEmpty',
  props: { description: String, imageSize: Number },
  render() {
    return h('div', { 'data-el-empty': 'true' }, this.description)
  },
})

const stubDirective = { mounted() {}, updated() {} }

async function flushUi(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('ApprovalCenterView', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    // O-8 / F8-1: the center follows the shell locale; this suite asserts its zh-CN copy.
    useLocale().setLocale('zh-CN')
    mockPendingApprovals.value = []
    mockMyApprovals.value = []
    mockCcApprovals.value = []
    mockCompletedApprovals.value = []
    mockProcessedApprovals.value = []
    mockLoading.value = false
    mockError.value = null
    loadPendingSpy.mockClear()
    loadMineSpy.mockClear()
    loadCcSpy.mockClear()
    loadCompletedSpy.mockClear()
    loadProcessedSpy.mockClear()
    pushSpy.mockClear()

    elSuccessSpy.mockClear()
    elWarningSpy.mockClear()
    elErrorSpy.mockClear()
    dispatchActionSpy.mockClear()
    dispatchActionSpy.mockResolvedValue({})
    getPendingCountSpy.mockClear()
    getPendingCountSpy.mockResolvedValue({ count: 0, unreadCount: 0 })
    markAllApprovalsReadSpy.mockClear()
    markAllApprovalsReadSpy.mockResolvedValue({ markedCount: 0 })
    remindApprovalSpy.mockClear()
    remindApprovalSpy.mockResolvedValue({ ok: true, data: {} })
    getTemplateSpy.mockClear()
    getTemplateSpy.mockResolvedValue({ formSchema: { fields: [] } })
    listTemplatesSpy.mockClear()
    listTemplatesSpy.mockResolvedValue({ data: [], total: 0 })
    listApprovalsSpy.mockReset()
    listApprovalsSpy.mockResolvedValue({ data: [], total: 0 })
    exportApprovalsCsvSpy.mockReset()
    mockRoute.name = 'approval-list'
    mockRoute.query = {}
    // The center's 通过/驳回 affordances (inline, pane, batch) follow `approvals:act`, as the detail
    // view's do. This suite exercises them as an actor, so grant it; the reader cases live in
    // cancelRoundEntryCenterRoute.spec.ts and approval-center-master-detail.spec.ts.
    localStorage.setItem('user_permissions', JSON.stringify(['approvals:act']))

    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    vi.clearAllMocks()
    localStorage.removeItem('user_permissions')
  })

  async function mountView() {
    const { default: ApprovalCenterView } = await import('../src/views/approval/ApprovalCenterView.vue')
    const Host = defineComponent({
      setup() {
        return () => h(ApprovalCenterView as any)
      },
    })
    app = createApp(Host)
    app.component('ElTabs', ElTabs)
    app.component('ElTabPane', ElTabPane)
    app.component('ElTable', ElTable)
    app.component('ElTableColumn', ElTableColumn)
    app.component('ElTag', ElTag)
    app.component('ElInput', ElInput)
    app.component('ElSelect', ElSelect)
    app.component('ElOption', ElOption)
    app.component('ElDatePicker', ElDatePicker)
    app.component('ElPagination', ElPagination)
    app.component('ElButton', ElButton)
    app.component('ElAlert', ElAlert)
    app.component('ElDialog', ElDialog)
    app.component('ElEmpty', ElEmpty)
    app.component('ElPopconfirm', ElPopconfirm)
    app.directive('loading', stubDirective)
    app.mount(container!)
    await flushUi()
  }

  it('renders 5 tabs (B3-01 adds 我已处理)', async () => {
    await mountView()
    const panes = container!.querySelectorAll('[data-tab-pane]')
    expect(panes.length).toBe(5)

    const labels = Array.from(panes).map((p) => p.getAttribute('data-tab-label'))
    expect(labels).toContain('我发起的')
    expect(labels).toContain('抄送我的')
    expect(labels).toContain('已完成')
    expect(labels).toContain('我已处理')
    expect(container!.textContent).toContain('待我处理')
  })

  it('calls loadPending on mount', async () => {
    await mountView()
    expect(loadPendingSpy).toHaveBeenCalled()
  })

  it('B3-01: renders 我已处理 rows from store.processedApprovals and calls loadPending on mount (loadProcessed only fires once that tab is active)', async () => {
    mockProcessedApprovals.value = [
      {
        id: 'apv_processed_1',
        requestNo: 'AP-200001',
        title: '已处理的审批',
        status: 'approved',
        requester: { name: '李四' },
        createdAt: '2026-04-01T00:00:00Z',
      },
    ]
    await mountView()

    const processedPane = container!.querySelector('[data-tab-pane="processed"]')
    expect(processedPane).not.toBeNull()
    expect(processedPane?.textContent).toContain('已处理的审批')
    expect(processedPane?.textContent).toContain('李四')
    // Default mount stays on the 待我处理 tab (unchanged default) — loadProcessed is wired into
    // the same switch-case choke point as the other three non-default tabs, none of which fire on
    // an unrelated tab's mount either.
    expect(loadPendingSpy).toHaveBeenCalled()
    expect(loadProcessedSpy).not.toHaveBeenCalled()
  })

  // ---------------------------------------------------------------------------
  // B3-03 (模板/时间筛选 + 看板钻取): templateId + createdFrom/createdTo — additive filter-bar
  // params, and the ApprovalMetricsView deep-link pre-fill that lands here.
  // ---------------------------------------------------------------------------
  it('B3-03: a 看板钻取 deep link (templateId + createdFrom/createdTo query) pre-fills the filter bar before the first load', async () => {
    mockRoute.query = {
      templateId: 'tpl-88',
      createdFrom: '2026-05-01T00:00:00Z',
      createdTo: '2026-06-30T23:59:59Z',
    }
    await mountView()

    expect(loadPendingSpy).toHaveBeenCalledWith(expect.objectContaining({
      templateId: 'tpl-88',
      createdFrom: '2026-05-01T00:00:00Z',
      createdTo: '2026-06-30T23:59:59Z',
    }))
  })

  it('B3-03: fetches template options for the filter dropdown on mount', async () => {
    listTemplatesSpy.mockResolvedValue({ data: [{ id: 'tpl-1', name: '采购审批' }], total: 1 })
    await mountView()
    expect(listTemplatesSpy).toHaveBeenCalledWith({ pageSize: 200 })
  })

  it('B3-03: driving the filter bar (template select + created range) reloads with the server params — same day-boundary convention as the deep link', async () => {
    listTemplatesSpy.mockResolvedValue({ data: [{ id: 'tpl-7', name: '费用报销' }], total: 1 })
    await mountView()
    expect(loadPendingSpy).toHaveBeenCalledTimes(1)

    const select = container!.querySelector<HTMLSelectElement>('[data-testid="approval-template-filter"]')
    expect(select, 'the template filter select renders').toBeTruthy()
    select!.value = 'tpl-7'
    select!.dispatchEvent(new Event('change'))
    await flushUi()

    expect(loadPendingSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      templateId: 'tpl-7',
      page: 1,
    }))

    const picker = container!.querySelector<HTMLButtonElement>('[data-testid="approval-created-range-filter"]')
    expect(picker, 'the created-range picker renders').toBeTruthy()
    picker!.click()
    await flushUi()

    // Plain YYYY-MM-DD picker days widen to the inclusive day-start/day-end ISO window the
    // server's `created_at >= / <=` predicate expects — identical to the deep-link convention.
    expect(loadPendingSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      templateId: 'tpl-7',
      createdFrom: '2026-05-01T00:00:00Z',
      createdTo: '2026-06-30T23:59:59Z',
      page: 1,
    }))
  })

  it('B3-03: a params-only navigation (query change on the mounted instance) re-syncs the filters and explicitly reloads', async () => {
    await mountView()
    expect(loadPendingSpy).toHaveBeenCalledTimes(1)
    expect(loadPendingSpy).toHaveBeenCalledWith(expect.objectContaining({
      templateId: undefined,
      createdFrom: undefined,
      createdTo: undefined,
    }))

    // The router reuses this instance for /approvals?templateId=... — only the query changes.
    mockRoute.query = {
      templateId: 'tpl-42',
      createdFrom: '2026-05-01T00:00:00Z',
      createdTo: '2026-06-30T23:59:59Z',
    }
    await flushUi()

    expect(loadPendingSpy).toHaveBeenCalledTimes(2)
    expect(loadPendingSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      templateId: 'tpl-42',
      createdFrom: '2026-05-01T00:00:00Z',
      createdTo: '2026-06-30T23:59:59Z',
      page: 1,
    }))
  })

  it('B3-03: a params-nav to the BARE list (empty query) clears previously deep-linked filters — full sync, not merge', async () => {
    mockRoute.query = {
      templateId: 'tpl-88',
      createdFrom: '2026-05-01T00:00:00Z',
      createdTo: '2026-06-30T23:59:59Z',
    }
    await mountView()
    expect(loadPendingSpy).toHaveBeenLastCalledWith(expect.objectContaining({ templateId: 'tpl-88' }))

    // e.g. clicking the 审批中心 menu entry while already on the filtered list.
    mockRoute.query = {}
    await flushUi()

    expect(loadPendingSpy).toHaveBeenCalledTimes(2)
    expect(loadPendingSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      templateId: undefined,
      createdFrom: undefined,
      createdTo: undefined,
      page: 1,
    }))
  })

  it('B3-03: the query watcher stays inert while navigating AWAY from approval-list (route-name guard)', async () => {
    await mountView()
    expect(loadPendingSpy).toHaveBeenCalledTimes(1)

    // Navigation to another route mutates the global route object BEFORE this instance unmounts.
    mockRoute.name = 'attendance'
    mockRoute.query = { section: 'attendance-overview-requests' }
    await flushUi()

    expect(loadPendingSpy).toHaveBeenCalledTimes(1)
  })

  it('renders pending approvals with status tags', async () => {
    mockPendingApprovals.value = [
      {
        id: 'apv_1',
        requestNo: 'AP-100001',
        title: '出差报销',
        status: 'pending',
        requester: { name: '张三' },
        createdAt: '2026-04-10T08:00:00Z',
        assignments: [],
      },
      {
        id: 'apv_2',
        requestNo: 'AP-100002',
        title: '采购申请',
        status: 'approved',
        requester: { name: '李四' },
        createdAt: '2026-04-09T08:00:00Z',
        assignments: [],
      },
    ]
    await mountView()
    // The table should exist in the pending tab
    const tables = container!.querySelectorAll('[data-el-table]')
    expect(tables.length).toBeGreaterThanOrEqual(1)
  })

  it('renders the header with title', async () => {
    await mountView()
    const header = container!.querySelector('.approval-center__header h1')
    expect(header?.textContent).toBe('审批中心')
  })

  it('renders search input and status filter', async () => {
    await mountView()
    const search = container!.querySelector('[data-testid="approval-search-input"]') as HTMLInputElement
    expect(search).toBeTruthy()
    expect(search.placeholder).toBe('搜索标题或审批编号')
    expect(container!.querySelector('[data-el-select]')).toBeTruthy()
  })

  it('clears filters with one list reload and one pending-count refresh', async () => {
    await mountView()

    const source = container!.querySelector('[data-testid="approval-source-filter"]') as HTMLSelectElement
    source.value = 'platform'
    source.dispatchEvent(new Event('change'))
    await flushUi()

    loadPendingSpy.mockClear()
    getPendingCountSpy.mockClear()
    ;(container!.querySelector('[data-testid="approval-clear-filters"]') as HTMLButtonElement).click()
    await flushUi()

    expect(loadPendingSpy).toHaveBeenCalledTimes(1)
    expect(loadPendingSpy).toHaveBeenCalledWith(expect.objectContaining({ sourceSystem: 'all', page: 1 }))
    expect(getPendingCountSpy).toHaveBeenCalledTimes(1)
    expect(getPendingCountSpy).toHaveBeenCalledWith('all')
  })

  // ---------------------------------------------------------------------------
  // #6524 N0-a — the 考勤审批 entry on 待我处理. It used to look for an attendance row on the page
  // already loaded and, finding none, route to the attendance module with only the Summary
  // section — the employee's own request form. The entry now stays in the approval center: it
  // shows 「考勤待审 N」 from the shared pending query filtered to `workflowKey=attendance.request`
  // (independent of paging), narrows the center's own pending list to those rows on click, and is
  // disabled with a written reason when there is nothing to show or the total cannot be read.
  // Opening a row is unchanged (it still routes to that attendance request).
  // ---------------------------------------------------------------------------
  describe('attendance pending entry (#6524 N0-a)', () => {
    const ATTENDANCE_COUNT_QUERY = {
      tab: 'pending',
      sourceSystem: 'all',
      workflowKey: 'attendance.request',
      page: 1,
      pageSize: 1,
    }

    function attendanceRow(id: string, requestId: string) {
      return {
        id,
        requestNo: `ATT-${id}`,
        title: '考勤审批 · 漏打上班卡 · 2026-06-08',
        status: 'pending',
        requester: { name: '王五' },
        createdAt: '2026-06-08T08:00:00Z',
        workflowKey: 'attendance.request',
        formSnapshot: { attendanceRequestId: requestId },
        assignments: [],
      }
    }

    function platformRow(id: string) {
      return {
        id,
        requestNo: `AP-${id}`,
        title: '采购申请',
        status: 'pending',
        requester: { name: '张三' },
        createdAt: '2026-06-08T08:00:00Z',
        workflowKey: 'platform.template',
        assignments: [],
      }
    }

    const entry = () => container!.querySelector<HTMLElement>('[data-testid="attendance-approval-queue-entry"]')
    const filterButton = () => container!.querySelector<HTMLButtonElement>('[data-testid="attendance-approval-queue-filter"]')
    // The entry's own button, found without the new test id, so the routing / disabled assertions
    // below fail on the old entry for the behaviour itself (it routed and was always enabled),
    // not merely because a selector is missing.
    const entryButton = () => entry()!.querySelector<HTMLButtonElement>('button')!
    const reason = () => container!.querySelector<HTMLElement>('[data-testid="attendance-approval-queue-reason"]')
    const showAllButton = () => container!.querySelector<HTMLButtonElement>('[data-testid="attendance-approval-queue-show-all"]')
    const activeNote = () => container!.querySelector<HTMLElement>('[data-testid="attendance-approval-queue-active"]')

    function attendanceRouteCalls() {
      return pushSpy.mock.calls.filter((call) => (call[0] as { name?: string } | undefined)?.name === 'attendance')
    }

    it('reads 考勤待审 N from the attendance-filtered pending query, not from the rows on the page', async () => {
      // The loaded page holds no attendance row at all; the server total says 7.
      mockPendingApprovals.value = [platformRow('apv_p1'), platformRow('apv_p2')]
      listApprovalsSpy.mockResolvedValue({ data: [attendanceRow('apv_a1', 'req-a1')], total: 7 })

      await mountView()
      await flushUi()

      expect(listApprovalsSpy).toHaveBeenCalledWith(ATTENDANCE_COUNT_QUERY)
      expect(filterButton(), 'the 考勤待审 button renders').toBeTruthy()
      expect(filterButton()!.textContent).toContain('考勤待审 7')
      expect(filterButton()!.disabled).toBe(false)
    })

    it('counts beyond the loaded page: two attendance rows on screen, twelve pending in total', async () => {
      mockPendingApprovals.value = [attendanceRow('apv_a1', 'req-a1'), attendanceRow('apv_a2', 'req-a2')]
      listApprovalsSpy.mockResolvedValue({ data: [attendanceRow('apv_a1', 'req-a1')], total: 12 })

      await mountView()
      await flushUi()

      expect(filterButton()!.textContent).toContain('考勤待审 12')
    })

    it('never routes to the attendance module (no request form), even with an attendance row on the page', async () => {
      mockPendingApprovals.value = [attendanceRow('apv_a1', 'req-a1')]
      listApprovalsSpy.mockResolvedValue({ data: [attendanceRow('apv_a1', 'req-a1')], total: 3 })

      await mountView()
      await flushUi()
      // A non-default filter first: entering the attendance view resets it so the rows shown are
      // exactly the ones counted.
      const source = container!.querySelector('[data-testid="approval-source-filter"]') as HTMLSelectElement
      source.value = 'platform'
      source.dispatchEvent(new Event('change'))
      await flushUi()

      loadPendingSpy.mockClear()
      pushSpy.mockClear()
      entryButton().click()
      await flushUi()

      expect(pushSpy).not.toHaveBeenCalled()
      expect(loadPendingSpy).toHaveBeenCalledTimes(1)
      expect(loadPendingSpy).toHaveBeenLastCalledWith(expect.objectContaining({
        workflowKey: 'attendance.request',
        sourceSystem: 'all',
        page: 1,
      }))
      expect(activeNote()?.textContent).toContain('只看考勤待审')
      expect(activeNote()?.textContent).toContain('3')
    })

    it('never routes to the attendance module when the page has no attendance row (the reported case)', async () => {
      mockPendingApprovals.value = [platformRow('apv_p1')]
      const resultRow = attendanceRow('apv_a1', 'req-a1')
      listApprovalsSpy.mockResolvedValue({ data: [resultRow], total: 1 })

      await mountView()
      await flushUi()
      expect(container!.querySelector('[data-el-row="apv_p1"]')).not.toBeNull()
      expect(container!.querySelector('[data-el-row="apv_a1"]')).toBeNull()
      loadPendingSpy.mockClear()
      loadPendingSpy.mockImplementationOnce(async () => {
        mockPendingApprovals.value = [resultRow]
      })
      pushSpy.mockClear()
      entryButton().click()
      await flushUi()

      // A no-op button also avoids navigation; require the complete list request and its rows.
      expect(loadPendingSpy.mock.calls).toEqual([[{
        search: undefined,
        status: undefined,
        sourceSystem: 'all',
        templateId: undefined,
        createdFrom: undefined,
        createdTo: undefined,
        workflowKey: 'attendance.request',
        page: 1,
        pageSize: 10,
      }]])
      expect(container!.querySelector('[data-el-row="apv_p1"]')).toBeNull()
      expect(container!.querySelector('[data-el-row="apv_a1"]')).not.toBeNull()
      expect(activeNote()?.textContent?.trim()).toBe('正在只看考勤待审。考勤待审共 1 条。')
      expect(attendanceRouteCalls()).toHaveLength(0)
      expect(pushSpy).not.toHaveBeenCalled()
    })

    it('show-all leaves the attendance view and reloads the unfiltered pending list', async () => {
      listApprovalsSpy.mockResolvedValue({ data: [attendanceRow('apv_a1', 'req-a1')], total: 2 })

      await mountView()
      await flushUi()
      filterButton()!.click()
      await flushUi()
      expect(showAllButton(), 'show-all renders while the attendance view is on').toBeTruthy()

      loadPendingSpy.mockClear()
      showAllButton()!.click()
      await flushUi()

      expect(loadPendingSpy).toHaveBeenCalledTimes(1)
      expect(loadPendingSpy.mock.lastCall?.[0]).not.toHaveProperty('workflowKey')
      expect(showAllButton()).toBeNull()
      expect(filterButton()).toBeTruthy()
    })

    it('switching tabs leaves the attendance view', async () => {
      listApprovalsSpy.mockResolvedValue({ data: [attendanceRow('apv_a1', 'req-a1')], total: 2 })

      await mountView()
      await flushUi()
      filterButton()!.click()
      await flushUi()

      ;(container!.querySelector('[data-testid="test-switch-tab-mine"]') as HTMLButtonElement).click()
      await flushUi()
      loadPendingSpy.mockClear()
      ;(container!.querySelector('[data-testid="test-switch-tab-pending"]') as HTMLButtonElement).click()
      await flushUi()

      expect(loadPendingSpy).toHaveBeenCalledTimes(1)
      expect(loadPendingSpy.mock.lastCall?.[0]).not.toHaveProperty('workflowKey')
    })

    it('filtering inside the attendance view keeps it; clearing the filters then leaves it', async () => {
      listApprovalsSpy.mockResolvedValue({ data: [attendanceRow('apv_a1', 'req-a1')], total: 2 })

      await mountView()
      await flushUi()
      filterButton()!.click()
      await flushUi()

      // Entering the view resets the other filters, so 清空筛选 has nothing to clear until one is
      // set again inside the view.
      const source = container!.querySelector('[data-testid="approval-source-filter"]') as HTMLSelectElement
      source.value = 'platform'
      source.dispatchEvent(new Event('change'))
      await flushUi()
      expect(loadPendingSpy).toHaveBeenLastCalledWith(expect.objectContaining({
        workflowKey: 'attendance.request',
        sourceSystem: 'platform',
      }))
      expect(showAllButton(), 'still in the attendance view after filtering inside it').toBeTruthy()

      loadPendingSpy.mockClear()
      ;(container!.querySelector('[data-testid="approval-clear-filters"]') as HTMLButtonElement).click()
      await flushUi()

      expect(loadPendingSpy).toHaveBeenCalledTimes(1)
      expect(loadPendingSpy.mock.lastCall?.[0]).toMatchObject({ sourceSystem: 'all', page: 1 })
      expect(loadPendingSpy.mock.lastCall?.[0]).not.toHaveProperty('workflowKey')
      expect(showAllButton()).toBeNull()
      expect(filterButton()).toBeTruthy()
    })

    it('a deep link into the list (query change on the mounted view) leaves the attendance view', async () => {
      listApprovalsSpy.mockResolvedValue({ data: [attendanceRow('apv_a1', 'req-a1')], total: 2 })

      await mountView()
      await flushUi()
      filterButton()!.click()
      await flushUi()
      expect(showAllButton()).toBeTruthy()

      loadPendingSpy.mockClear()
      mockRoute.query = { templateId: 'tpl-42' }
      await flushUi()

      expect(loadPendingSpy).toHaveBeenCalledTimes(1)
      expect(loadPendingSpy.mock.lastCall?.[0]).toMatchObject({ templateId: 'tpl-42', page: 1 })
      expect(loadPendingSpy.mock.lastCall?.[0]).not.toHaveProperty('workflowKey')
      expect(showAllButton()).toBeNull()
    })

    it('the attendance-view note is one polite status region that stays in place; only its text changes', async () => {
      listApprovalsSpy.mockResolvedValue({ data: [attendanceRow('apv_a1', 'req-a1')], total: 2 })

      await mountView()
      await flushUi()

      const region = activeNote()
      expect(region, 'the status region is present before entering the attendance view').toBeTruthy()
      expect(region!.getAttribute('role')).toBe('status')
      expect(region!.getAttribute('aria-live')).toBe('polite')
      expect(region!.textContent?.trim(), 'empty before entering').toBe('')

      filterButton()!.click()
      await flushUi()
      expect(activeNote(), 'the same element, not a newly inserted one').toBe(region)
      expect(region!.textContent?.trim()).toContain('只看考勤待审')

      showAllButton()!.click()
      await flushUi()
      expect(activeNote(), 'still the same element after leaving').toBe(region)
      expect(region!.textContent?.trim(), 'empty again after leaving').toBe('')
      expect(region!.getAttribute('role')).toBe('status')
      expect(region!.getAttribute('aria-live')).toBe('polite')
    })

    it('a list reload keeps the last 考勤待审 number on screen while the total is re-read', async () => {
      listApprovalsSpy.mockResolvedValue({ data: [attendanceRow('apv_a1', 'req-a1')], total: 3 })

      await mountView()
      await flushUi()
      expect(filterButton()!.textContent).toContain('考勤待审 3')
      const countReadsBefore = listApprovalsSpy.mock.calls.length

      // The next read never answers: the button must neither drop the number nor turn disabled.
      listApprovalsSpy.mockReturnValue(new Promise(() => {}))
      const source = container!.querySelector('[data-testid="approval-source-filter"]') as HTMLSelectElement
      source.value = 'platform'
      source.dispatchEvent(new Event('change'))
      await flushUi()

      expect(listApprovalsSpy.mock.calls.length, 'the reload re-asks for the total').toBe(countReadsBefore + 1)
      expect(listApprovalsSpy).toHaveBeenLastCalledWith(ATTENDANCE_COUNT_QUERY)
      expect(filterButton()!.textContent).toContain('考勤待审 3')
      expect(filterButton()!.disabled).toBe(false)
      expect(reason()).toBeNull()
    })

    it('a late success from an older count read keeps the newer zero total and the button disabled', async () => {
      let resolveFirstCount: (value: unknown) => void = () => {}
      const firstCount = new Promise((resolve) => { resolveFirstCount = resolve })
      listApprovalsSpy.mockReturnValueOnce(firstCount)
      listApprovalsSpy.mockResolvedValue({ data: [], total: 0 })

      await mountView()
      await flushUi()
      expect(listApprovalsSpy).toHaveBeenCalledTimes(1)
      expect(listApprovalsSpy).toHaveBeenLastCalledWith(ATTENDANCE_COUNT_QUERY)

      const source = container!.querySelector('[data-testid="approval-source-filter"]') as HTMLSelectElement
      source.value = 'platform'
      source.dispatchEvent(new Event('change'))
      await flushUi()

      expect(listApprovalsSpy).toHaveBeenCalledTimes(2)
      expect(listApprovalsSpy).toHaveBeenLastCalledWith(ATTENDANCE_COUNT_QUERY)
      expect(filterButton()!.textContent).toContain('考勤待审 0')
      expect(filterButton()!.disabled).toBe(true)

      resolveFirstCount({ data: [attendanceRow('apv_a1', 'req-a1')], total: 5 })
      await flushUi()

      expect(filterButton()!.textContent).toContain('考勤待审 0')
      expect(filterButton()!.disabled).toBe(true)
    })

    it('a late failure from an older count read keeps the newer total and the button enabled', async () => {
      let rejectFirstCount: (reason: unknown) => void = () => {}
      const firstCount = new Promise((_resolve, reject) => { rejectFirstCount = reject })
      listApprovalsSpy.mockReturnValueOnce(firstCount)
      listApprovalsSpy.mockResolvedValue({ data: [attendanceRow('apv_a1', 'req-a1')], total: 3 })

      await mountView()
      await flushUi()
      expect(listApprovalsSpy).toHaveBeenCalledTimes(1)
      expect(listApprovalsSpy).toHaveBeenLastCalledWith(ATTENDANCE_COUNT_QUERY)

      const source = container!.querySelector('[data-testid="approval-source-filter"]') as HTMLSelectElement
      source.value = 'platform'
      source.dispatchEvent(new Event('change'))
      await flushUi()

      expect(listApprovalsSpy).toHaveBeenCalledTimes(2)
      expect(listApprovalsSpy).toHaveBeenLastCalledWith(ATTENDANCE_COUNT_QUERY)
      expect(filterButton()!.textContent).toContain('考勤待审 3')
      expect(filterButton()!.disabled).toBe(false)

      rejectFirstCount(new Error('API error: 403'))
      await flushUi()

      expect(filterButton()!.textContent).toContain('考勤待审 3')
      expect(filterButton()!.disabled).toBe(false)
      expect(reason()).toBeNull()
    })

    it('nothing pending: the button is disabled and says why', async () => {
      listApprovalsSpy.mockResolvedValue({ data: [], total: 0 })

      await mountView()
      await flushUi()

      expect(entryButton().disabled).toBe(true)
      expect(entryButton().textContent).toContain('考勤待审 0')
      expect(reason()?.textContent).toContain('目前没有轮到你审批的考勤申请')

      loadPendingSpy.mockClear()
      pushSpy.mockClear()
      entryButton().click()
      await flushUi()
      expect(pushSpy).not.toHaveBeenCalled()
      expect(loadPendingSpy).not.toHaveBeenCalled()
    })

    it('total not readable (e.g. refused): disabled with a reason, no number, no route', async () => {
      listApprovalsSpy.mockRejectedValue(new Error('API error: 403'))

      await mountView()
      await flushUi()

      expect(entryButton().disabled).toBe(true)
      expect(reason()?.textContent).toContain('暂时无法获取考勤待审数量')
      expect(entry()!.textContent).not.toMatch(/考勤待审 \d/)

      pushSpy.mockClear()
      entryButton().click()
      await flushUi()
      expect(pushSpy).not.toHaveBeenCalled()
    })

    it('while the total is loading the button is disabled and says so', async () => {
      listApprovalsSpy.mockReturnValue(new Promise(() => {}))

      await mountView()
      await flushUi()

      expect(entryButton().disabled).toBe(true)
      expect(reason()?.textContent).toContain('正在获取考勤待审数量')
    })

    it('banner tells the truth: attendance requests are already in 待我处理 (zh)', async () => {
      await mountView()
      const text = entry()!.textContent ?? ''
      expect(text).toContain('考勤审批')
      expect(text).toContain('「待我处理」已包含轮到你审批的考勤申请')
      expect(text).not.toContain('不计入')
      expect(text).not.toContain('待处理考勤审批')
    })

    it('banner and button copy follow the UI locale (en)', async () => {
      useLocale().setLocale('en')
      listApprovalsSpy.mockResolvedValue({ data: [], total: 0 })

      await mountView()
      await flushUi()

      const text = entry()!.textContent ?? ''
      expect(text).toContain('Attendance approvals')
      expect(text).toContain('already includes attendance requests waiting for your approval')
      expect(text).not.toContain('are not counted')
      expect(filterButton()!.textContent).toContain('Attendance pending 0')
      expect(reason()?.textContent).toContain('No attendance requests are waiting for your approval')
      expect(text).not.toMatch(/[一-鿿]/)
    })

    // Non-regression guard (green before and after N0-a): opening an attendance row keeps the
    // existing route into that attendance request.
    it('opening an attendance row still routes to that attendance request (unchanged)', async () => {
      mockPendingApprovals.value = [attendanceRow('apv_a1', 'req-a1')]
      listApprovalsSpy.mockResolvedValue({ data: [attendanceRow('apv_a1', 'req-a1')], total: 1 })

      await mountView()
      await flushUi()
      pushSpy.mockClear()
      ;(container!.querySelector('[data-el-row="apv_a1"]') as HTMLElement).click()
      await flushUi()

      expect(pushSpy).toHaveBeenCalledWith({
        name: 'attendance',
        query: {
          section: 'attendance-overview-requests',
          requestId: 'req-a1',
        },
      })
    })
  })

  // ---------------------------------------------------------------------------
  // B1-04 (宽恕型错误三件套 part 3) — batch reject pre-flight. List rows already carry `policy`
  // (UnifiedApprovalDTO.policy), so `ApprovalCenterView` mirrors the single-instance reject
  // dialog's conservative default: required unless EVERY selected row's policy explicitly opts
  // out with `false`.
  // ---------------------------------------------------------------------------
  function pendingRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 'apv_1',
      requestNo: 'AP-100001',
      title: '出差报销',
      status: 'pending',
      requester: { name: '张三' },
      createdAt: '2026-04-10T08:00:00Z',
      assignments: [],
      policy: null,
      ...overrides,
    }
  }

  function selectAllPendingRows(): void {
    const trigger = container!.querySelector('[data-testid="test-select-all-rows"]') as HTMLButtonElement
    trigger.click()
  }

  it('B1-04: batch reject confirm is disabled until a comment is entered (default/undefined policy = required)', async () => {
    mockPendingApprovals.value = [pendingRow()]
    await mountView()

    selectAllPendingRows()
    await flushUi()

    const openBtn = container!.querySelector('[data-testid="approval-batch-reject"]') as HTMLButtonElement
    expect(openBtn.disabled).toBe(false)
    openBtn.click()
    await flushUi()

    const confirmBtn = container!.querySelector('[data-testid="approval-batch-reject-confirm"]') as HTMLButtonElement
    expect(confirmBtn).toBeTruthy()
    expect(confirmBtn.disabled).toBe(true)

    const commentInput = container!.querySelector('[data-testid="approval-batch-reject-comment"]') as HTMLInputElement
    commentInput.value = '金额有误'
    commentInput.dispatchEvent(new Event('input'))
    await flushUi()

    expect(confirmBtn.disabled).toBe(false)
  })

  it('B1-04: batch reject confirm stays enabled with an empty comment when every selected row opts out', async () => {
    mockPendingApprovals.value = [
      pendingRow({ id: 'apv_1', policy: { rejectCommentRequired: false } }),
      pendingRow({ id: 'apv_2', policy: { rejectCommentRequired: false } }),
    ]
    await mountView()

    selectAllPendingRows()
    await flushUi()

    const openBtn = container!.querySelector('[data-testid="approval-batch-reject"]') as HTMLButtonElement
    openBtn.click()
    await flushUi()

    const confirmBtn = container!.querySelector('[data-testid="approval-batch-reject-confirm"]') as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(false)
  })

  it('B1-04: batch reject confirm stays disabled when only SOME selected rows opt out (conservative default)', async () => {
    mockPendingApprovals.value = [
      pendingRow({ id: 'apv_1', policy: { rejectCommentRequired: false } }),
      pendingRow({ id: 'apv_2', policy: null }),
    ]
    await mountView()

    selectAllPendingRows()
    await flushUi()

    const openBtn = container!.querySelector('[data-testid="approval-batch-reject"]') as HTMLButtonElement
    openBtn.click()
    await flushUi()

    const confirmBtn = container!.querySelector('[data-testid="approval-batch-reject-confirm"]') as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(true)
  })

  // ---------------------------------------------------------------------------
  // B1-03 (审批中心列表热路径包) — part 1: inline approve/reject on the pending list.
  // ---------------------------------------------------------------------------
  it('B1-03: inline 通过 popconfirm-confirm dispatches exactly one approve action; row-click is not triggered', async () => {
    mockPendingApprovals.value = [pendingRow({ id: 'apv_1', title: '出差报销' })]
    await mountView()

    const approveBtn = container!.querySelector('[data-testid="approval-row-approve-apv_1"]') as HTMLButtonElement
    expect(approveBtn).toBeTruthy()
    approveBtn.click()
    await flushUi()
    // The reference only OPENS the popup in real Element Plus — `.stop` must keep the row's own
    // navigation untouched, and nothing should have dispatched yet.
    expect(pushSpy).not.toHaveBeenCalled()
    expect(dispatchActionSpy).not.toHaveBeenCalled()

    const confirmBtn = document.querySelector('[data-el-popconfirm-confirm="确认通过「出差报销」？"]') as HTMLButtonElement
    expect(confirmBtn).toBeTruthy()
    confirmBtn.click()
    await flushUi()

    expect(dispatchActionSpy).toHaveBeenCalledTimes(1)
    expect(dispatchActionSpy).toHaveBeenCalledWith('apv_1', { action: 'approve' })
    expect(elSuccessSpy).toHaveBeenCalledWith('审批已通过')
    expect(pushSpy).not.toHaveBeenCalled()

    // Sanity: the row's OWN click handler (outside any action button) still navigates — proves
    // the absence of navigation above is because of `.stop`, not a broken row-click wire.
    const rowEl = container!.querySelector('[data-el-row="apv_1"]') as HTMLElement
    rowEl.click()
    await flushUi()
    expect(pushSpy).toHaveBeenCalledWith({ name: 'approval-detail', params: { id: 'apv_1' } })
  })

  it('B1-03: inline 通过 failure surfaces the server message as a toast (approve never opens a dialog)', async () => {
    mockPendingApprovals.value = [pendingRow({ id: 'apv_1', title: '出差报销' })]
    dispatchActionSpy.mockRejectedValueOnce(new Error('该审批已被他人处理'))
    await mountView()

    ;(container!.querySelector('[data-testid="approval-row-approve-apv_1"]') as HTMLButtonElement).click()
    await flushUi()
    ;(document.querySelector('[data-el-popconfirm-confirm="确认通过「出差报销」？"]') as HTMLButtonElement).click()
    await flushUi()

    expect(elErrorSpy).toHaveBeenCalledWith('该审批已被他人处理')
    expect(elSuccessSpy).not.toHaveBeenCalled()
  })

  it('B1-03: inline 驳回 dialog gates confirm on a required comment, then dispatches with it', async () => {
    mockPendingApprovals.value = [pendingRow({ id: 'apv_1', policy: null })]
    await mountView()

    const rejectBtn = container!.querySelector('[data-testid="approval-row-reject-apv_1"]') as HTMLButtonElement
    expect(rejectBtn).toBeTruthy()
    rejectBtn.click()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-row-reject-dialog"]')).toBeTruthy()
    const confirmBtn = container!.querySelector('[data-testid="approval-row-reject-confirm"]') as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(true)

    const commentInput = container!.querySelector('[data-testid="approval-row-reject-comment"]') as HTMLInputElement
    commentInput.value = '材料不全'
    commentInput.dispatchEvent(new Event('input'))
    await flushUi()
    expect(confirmBtn.disabled).toBe(false)

    confirmBtn.click()
    await flushUi()

    expect(dispatchActionSpy).toHaveBeenCalledWith('apv_1', { action: 'reject', comment: '材料不全' })
    expect(elSuccessSpy).toHaveBeenCalledWith('审批已驳回')
    expect(container!.querySelector('[data-testid="approval-row-reject-dialog"]')).toBeNull()
    expect(pushSpy).not.toHaveBeenCalled()
  })

  it('B1-03: inline 驳回 confirm stays enabled with an empty comment when the row opts out, and omits the comment key', async () => {
    mockPendingApprovals.value = [pendingRow({ id: 'apv_1', policy: { rejectCommentRequired: false } })]
    await mountView()

    ;(container!.querySelector('[data-testid="approval-row-reject-apv_1"]') as HTMLButtonElement).click()
    await flushUi()

    const confirmBtn = container!.querySelector('[data-testid="approval-row-reject-confirm"]') as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(false)

    confirmBtn.click()
    await flushUi()
    expect(dispatchActionSpy).toHaveBeenCalledWith('apv_1', { action: 'reject' })
  })

  it('B1-03: inline 驳回 failure keeps the dialog open and shows the server message inline (not a toast)', async () => {
    mockPendingApprovals.value = [pendingRow({ id: 'apv_1', policy: { rejectCommentRequired: false } })]
    dispatchActionSpy.mockRejectedValueOnce(new Error('该审批已被撤回'))
    await mountView()

    ;(container!.querySelector('[data-testid="approval-row-reject-apv_1"]') as HTMLButtonElement).click()
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-row-reject-confirm"]') as HTMLButtonElement).click()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-row-reject-dialog"]')).toBeTruthy()
    expect(container!.querySelector('[data-testid="approval-row-reject-error"]')?.textContent).toContain('该审批已被撤回')
    expect(elErrorSpy).not.toHaveBeenCalled()
  })

  // ---------------------------------------------------------------------------
  // B1-03 — part 2: 已等待 aging + progress glanceability.
  // ---------------------------------------------------------------------------
  it('B1-03: pending tab 已等待 column shows aging text, urgent severity class, and step progress', async () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
    mockPendingApprovals.value = [
      pendingRow({ id: 'apv_1', createdAt: eightDaysAgo, currentStep: 2, totalSteps: 3 }),
    ]
    await mountView()

    const cell = container!.querySelector('[data-el-row="apv_1"] [data-el-cell="已等待"]')
    expect(cell).toBeTruthy()
    expect(cell!.textContent).toContain('8 天')
    expect(cell!.textContent).toContain('第 2/3 步')
    expect(cell!.querySelector('.approval-center__wait--urgent')).toBeTruthy()
  })

  it('B1-03: mine tab shows 已等待 next to 催办 for pending rows', async () => {
    const fiveHoursAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString()
    mockMyApprovals.value = [pendingRow({ id: 'apv_mine_1', createdAt: fiveHoursAgo })]
    await mountView()

    const cell = container!.querySelector('[data-el-row="apv_mine_1"] [data-el-cell="操作"]')
    expect(cell).toBeTruthy()
    expect(cell!.textContent).toContain('已等待')
    expect(cell!.textContent).toContain('5 小时')
    expect(cell!.querySelector('[data-testid="approval-urge-apv_mine_1"]')).toBeTruthy()
  })

  // ---------------------------------------------------------------------------
  // B1-03 — part 3: batch failure manifest (replaces the old collapsed toast).
  // ---------------------------------------------------------------------------
  it('B1-03: a batch failure opens a manifest dialog listing failed rows; 重试失败项 re-dispatches only the failed ids', async () => {
    mockPendingApprovals.value = [
      pendingRow({ id: 'apv_a', title: 'AAA 报销', requestNo: 'AP-A' }),
      pendingRow({ id: 'apv_b', title: 'BBB 报销', requestNo: 'AP-B' }),
    ]
    dispatchActionSpy.mockImplementation((id: unknown) =>
      id === 'apv_b' ? Promise.reject(new Error('冲突：状态已变更')) : Promise.resolve({}),
    )
    await mountView()

    selectAllPendingRows()
    await flushUi()

    const approveBtn = container!.querySelector('[data-testid="approval-batch-approve"]') as HTMLButtonElement
    approveBtn.click()
    await flushUi(6)

    const dialog = container!.querySelector('[data-testid="approval-batch-result-dialog"]')
    expect(dialog).toBeTruthy()
    expect(dialog!.textContent).toContain('AP-B')
    expect(dialog!.textContent).toContain('BBB 报销')
    expect(dialog!.textContent).toContain('冲突：状态已变更')
    // The succeeded row never shows up in the manifest.
    expect(dialog!.textContent).not.toContain('AP-A')
    expect(dispatchActionSpy).toHaveBeenCalledTimes(2)

    // The retry succeeds this time.
    dispatchActionSpy.mockImplementation(() => Promise.resolve({}))
    const retryBtn = container!.querySelector('[data-testid="approval-batch-retry"]') as HTMLButtonElement
    retryBtn.click()
    await flushUi(6)

    // Only the still-failed id (apv_b) is retried — apv_a is never re-dispatched.
    expect(dispatchActionSpy).toHaveBeenCalledTimes(3)
    expect(dispatchActionSpy).toHaveBeenNthCalledWith(3, 'apv_b', { action: 'approve' })
    // Full success on retry closes the dialog.
    expect(container!.querySelector('[data-testid="approval-batch-result-dialog"]')).toBeNull()
  })

  // ---------------------------------------------------------------------------
  // Lock-3 §2.2 — a 办理 (handler) pending task must NOT render the approve/reject action surface
  // (M7: no inert control). The DTO carries `currentNodeType`; `isRowBatchSelectable` gates the
  // checkbox, the inline 通过/驳回, and the batch selection off it.
  // ---------------------------------------------------------------------------
  it('Lock-3 §2.2: a handler pending task renders NO inline/batch approve and is not batch-selectable; an approval task still is (positive control)', async () => {
    mockPendingApprovals.value = [
      pendingRow({ id: 'apv_1', title: '出差报销' }),
      pendingRow({ id: 'hdl_1', title: '打款办理', currentNodeType: 'handler' }),
    ]
    await mountView()

    // Inline surface: the approval row offers 通过; the handler row does NOT.
    expect(container!.querySelector('[data-testid="approval-row-approve-apv_1"]')).toBeTruthy()
    expect(container!.querySelector('[data-testid="approval-row-approve-hdl_1"]')).toBeNull()

    // Batch surface: select-all picks ONLY the approval row (handler excluded by isRowBatchSelectable),
    // so a batch approve dispatches for apv_1 exactly once and NEVER for the handler row.
    selectAllPendingRows()
    await flushUi()
    const approveBtn = container!.querySelector('[data-testid="approval-batch-approve"]') as HTMLButtonElement
    expect(approveBtn.disabled).toBe(false)
    approveBtn.click()
    await flushUi(6)
    expect(dispatchActionSpy).toHaveBeenCalledTimes(1)
    expect(dispatchActionSpy).toHaveBeenCalledWith('apv_1', { action: 'approve' })
    expect(dispatchActionSpy).not.toHaveBeenCalledWith('hdl_1', expect.anything())
  })

  // ---------------------------------------------------------------------------
  // B2-01 (待办列表关键字段摘要) — list row key-field summary line. The list DTO never carries
  // the frozen per-instance formSchema (only the detail endpoint does), so the summary is built
  // from the LIVE template schema fetched via `getTemplate` and cached per templateId.
  // ---------------------------------------------------------------------------
  describe('B2-01: list row key-field summary', () => {
    const leaveTemplateSchema = {
      fields: [
        {
          id: 'fld_leave_type',
          type: 'select',
          label: '请假类型',
          options: [{ label: '年假', value: 'annual' }, { label: '事假', value: 'personal' }],
        },
        { id: 'fld_duration', type: 'number', label: '时长' },
        { id: 'fld_reason', type: 'textarea', label: '事由' },
        { id: 'fld_attachment', type: 'attachment', label: '附件' },
      ],
    }

    it('a row whose template has fields renders the summary line with mapped labels/values', async () => {
      getTemplateSpy.mockResolvedValue({ formSchema: leaveTemplateSchema })
      mockPendingApprovals.value = [
        pendingRow({
          id: 'apv_1',
          templateId: 'tpl_leave',
          formSnapshot: {
            fld_leave_type: 'annual',
            fld_duration: 2,
            fld_reason: '家里有事',
            fld_attachment: ['file_1'],
          },
        }),
      ]
      await mountView()
      await flushUi(6)

      expect(getTemplateSpy).toHaveBeenCalledWith('tpl_leave')
      expect(getTemplateSpy).toHaveBeenCalledTimes(1)

      const cell = container!.querySelector('[data-el-row="apv_1"] [data-el-cell="标题"]')
      expect(cell).toBeTruthy()
      expect(cell!.textContent).toContain('出差报销')
      const summary = cell!.querySelector('.approval-center__row-summary')
      expect(summary).toBeTruthy()
      expect(summary!.textContent?.trim()).toBe('请假类型：年假 · 时长：2 · 事由：家里有事')
      // The attachment field is a schema field but never part of the summary.
      expect(summary!.textContent).not.toContain('附件')
    })

    // Test report 2026-10-08 T4b: a 人员 (user) field among the summary fields shows the resolved
    // name, never the stored member id.
    it('T4b: a user field in the summary renders the directory-resolved name, never the member id', async () => {
      const MEMBER_ID = '7d3e9a61-0c2f-4b85-9e14-a6f2c8d05b37'
      // Imported here, not at the top: a static import would evaluate the mocked api module before
      // this file's hoisted mock factory can see its own top-level class.
      const { __resetResolvedDirectoryNamesForTests } = await import('../src/approvals/directoryResolve')
      __resetResolvedDirectoryNamesForTests()
      resolveApprovalDirectoryUsersSpy.mockReset().mockResolvedValue([{ id: MEMBER_ID, name: '王五' }])
      getTemplateSpy.mockResolvedValue({
        formSchema: {
          fields: [
            { id: 'fld_owner', type: 'user', label: '人员' },
            { id: 'fld_reason', type: 'textarea', label: '事由' },
          ],
        },
      })
      mockPendingApprovals.value = [
        pendingRow({
          id: 'apv_1',
          templateId: 'tpl_owner',
          formSnapshot: { fld_owner: MEMBER_ID, fld_reason: '出差' },
        }),
      ]
      await mountView()
      await flushUi(12)

      expect(resolveApprovalDirectoryUsersSpy.mock.calls.flatMap((call) => call[0] as string[])).toContain(MEMBER_ID)
      const summary = container!.querySelector('[data-el-row="apv_1"] [data-el-cell="标题"] .approval-center__row-summary')
      expect(summary?.textContent?.trim()).toBe('人员：王五 · 事由：出差')
      expect(container!.textContent).not.toContain(MEMBER_ID)
    })

    it('a row without templateId renders no summary and never calls getTemplate', async () => {
      mockPendingApprovals.value = [
        pendingRow({ id: 'apv_1', templateId: null, formSnapshot: { fld_reason: '出差' } }),
      ]
      await mountView()
      await flushUi(6)

      expect(getTemplateSpy).not.toHaveBeenCalled()
      const cell = container!.querySelector('[data-el-row="apv_1"] [data-el-cell="标题"]')
      expect(cell).toBeTruthy()
      expect(cell!.textContent).toContain('出差报销')
      expect(cell!.querySelector('.approval-center__row-summary')).toBeNull()
    })

    it('a template-fetch failure leaves the row summary-less, without throwing', async () => {
      getTemplateSpy.mockRejectedValueOnce(new Error('模板不存在'))
      mockPendingApprovals.value = [
        pendingRow({ id: 'apv_1', templateId: 'tpl_missing', formSnapshot: { fld_reason: '出差' } }),
      ]
      await mountView()
      await flushUi(6)

      expect(getTemplateSpy).toHaveBeenCalledWith('tpl_missing')
      const cell = container!.querySelector('[data-el-row="apv_1"] [data-el-cell="标题"]')
      expect(cell).toBeTruthy()
      expect(cell!.textContent).toContain('出差报销')
      expect(cell!.querySelector('.approval-center__row-summary')).toBeNull()
      // Silent by design — no toast, no console-visible rejection reaching the view layer.
      expect(elErrorSpy).not.toHaveBeenCalled()
    })
  })

  // -------------------------------------------------------------------------
  // F3-E1 — 审批中心「导出 CSV」按钮. The button asks the SERVER for the CSV
  // (`GET /api/approvals?format=csv`, mocked here at the client function) and hands the returned
  // Blob to the browser; this view builds no CSV itself. Acceptance gates covered here: filter
  // pass-through, the truncation notice, the PLM-disabled state. The wire half (URL, headers,
  // refusals) lives in approvalApiErrorSurfacing.spec.ts; a real download is driven in the browser
  // lane (verification/approval-list-csv-download.spec.ts).
  // -------------------------------------------------------------------------
  describe('F3-E1: 导出 CSV', () => {
    const CJK_RE = /[㐀-鿿]/
    let createObjectUrlSpy: ReturnType<typeof vi.fn>
    let revokeObjectUrlSpy: ReturnType<typeof vi.fn>
    let anchorClickSpy: ReturnType<typeof vi.spyOn>
    let clickedAnchors: Array<{ href: string; download: string; attached: boolean }>
    const originalCreateObjectUrl = (URL as { createObjectURL?: unknown }).createObjectURL
    const originalRevokeObjectUrl = (URL as { revokeObjectURL?: unknown }).revokeObjectURL

    async function setLocale(locale: 'en' | 'zh-CN'): Promise<void> {
      const { useLocale } = await import('../src/composables/useLocale')
      useLocale().setLocale(locale)
    }

    function exportResult(overrides: Record<string, unknown> = {}) {
      return {
        blob: new Blob(['﻿id,title\r\napv_1,x\r\n'], { type: 'text/csv' }),
        fileName: 'approvals-export.csv',
        rowCount: 1,
        rowLimit: 500,
        rowCap: 500,
        capped: false,
        ...overrides,
      }
    }

    const exportButton = () => container!.querySelector<HTMLButtonElement>('[data-testid="approval-export-csv"]')
    const exportHint = () => container!.querySelector<HTMLElement>('[data-testid="approval-export-hint"]')
    const exportNotice = () => container!.querySelector<HTMLElement>('[data-testid="approval-export-notice"]')

    async function clickExport(): Promise<void> {
      exportButton()!.click()
      await flushUi(6)
    }

    function changeSelect(testId: string, value: string): void {
      const select = container!.querySelector<HTMLSelectElement>(`[data-testid="${testId}"]`)
      expect(select, `${testId} renders`).toBeTruthy()
      select!.value = value
      select!.dispatchEvent(new Event('change'))
    }

    beforeEach(async () => {
      await setLocale('en')
      clickedAnchors = []
      createObjectUrlSpy = vi.fn(() => 'blob:approval-export-test')
      revokeObjectUrlSpy = vi.fn()
      ;(URL as { createObjectURL?: unknown }).createObjectURL = createObjectUrlSpy
      ;(URL as { revokeObjectURL?: unknown }).revokeObjectURL = revokeObjectUrlSpy
      anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
        clickedAnchors.push({ href: this.href, download: this.download, attached: this.isConnected })
      })
    })

    afterEach(async () => {
      // saveExportFile revokes the object URL in a setTimeout(0). Let that timer fire while the stub is
      // still installed; restoring first leaves jsdom's URL (which has no revokeObjectURL) to take the
      // call and vitest records an unhandled TypeError that fails the whole lane (#6207).
      await new Promise((resolve) => setTimeout(resolve, 0))
      anchorClickSpy.mockRestore()
      ;(URL as { createObjectURL?: unknown }).createObjectURL = originalCreateObjectUrl
      ;(URL as { revokeObjectURL?: unknown }).revokeObjectURL = originalRevokeObjectUrl
      await setLocale('en')
    })

    it('renders the button and its scope hint in the filter bar, in the UI locale (en / zh, switchable at runtime)', async () => {
      await mountView()

      const filters = container!.querySelector('.approval-center__filters')
      expect(filters?.contains(exportButton())).toBe(true)
      expect(exportButton()!.textContent?.trim()).toBe('Export CSV')
      expect(exportButton()!.disabled).toBe(false)
      // The button points at the explanation that sits next to it.
      expect(exportButton()!.getAttribute('aria-describedby')).toBe(exportHint()!.id)
      // The hint is what tells the user the file can hold fewer rows than the list total.
      expect(exportHint()!.textContent).toContain('fewer rows than the total the list shows')
      expect(exportHint()!.textContent).toContain('that you can open')
      expect(CJK_RE.test(`${exportButton()!.textContent}${exportHint()!.textContent}`)).toBe(false)
      // Nothing exported yet ⇒ no result line.
      expect(exportNotice()).toBeNull()

      await setLocale('zh-CN')
      await flushUi()
      expect(exportButton()!.textContent?.trim()).toBe('导出 CSV')
      expect(exportHint()!.textContent).toContain('导出行数可能少于列表显示的总数')
      expect(exportHint()!.textContent).toContain('你可以打开详情的审批')
    })

    it('exports with the filters the list was LAST LOADED with (tab + filters, no paging) and saves the returned Blob as-is', async () => {
      listTemplatesSpy.mockResolvedValue({ data: [{ id: 'tpl-7', name: '费用报销' }], total: 1 })
      const result = exportResult({ rowCount: 37 })
      exportApprovalsCsvSpy.mockResolvedValue(result)
      await mountView()

      changeSelect('approval-source-filter', 'platform')
      await flushUi()
      changeSelect('approval-template-filter', 'tpl-7')
      await flushUi()
      container!.querySelector<HTMLButtonElement>('[data-testid="approval-created-range-filter"]')!.click()
      await flushUi()
      // The status dropdown carries no test id; it is the one select offering 已通过.
      expect(container!.querySelectorAll('select option[value="approved"]')).toHaveLength(1)
      const statusSelect = container!.querySelector<HTMLOptionElement>('select option[value="approved"]')!.closest('select')!
      statusSelect.value = 'approved'
      statusSelect.dispatchEvent(new Event('change'))
      await flushUi()

      await clickExport()

      expect(exportApprovalsCsvSpy).toHaveBeenCalledTimes(1)
      const [exportQuery] = exportApprovalsCsvSpy.mock.calls[0] as [Record<string, unknown>]
      expect(exportQuery).toEqual({
        tab: 'pending',
        search: undefined,
        status: 'approved',
        sourceSystem: 'platform',
        templateId: 'tpl-7',
        createdFrom: '2026-05-01T00:00:00Z',
        createdTo: '2026-06-30T23:59:59Z',
      })
      expect(exportQuery).not.toHaveProperty('page')
      expect(exportQuery).not.toHaveProperty('pageSize')
      // T1: header mode and language travel BESIDE the feed's filters (second argument), never inside
      // the snapshot — the snapshot is compared against the list's filters, and it is captured at
      // list-load time while the language is read when the button is clicked.
      expect(exportQuery).not.toHaveProperty('header')
      expect(exportQuery).not.toHaveProperty('lang')
      expect(exportApprovalsCsvSpy.mock.calls[0]![1]).toEqual({ header: 'label', lang: 'en' })

      // Same filters as the list request that produced the rows on screen — compared against the
      // real last list call, not against a second hand-written literal.
      const [lastListQuery] = loadPendingSpy.mock.calls.at(-1) as [Record<string, unknown>]
      const { page, pageSize, ...listFilters } = lastListQuery
      expect(page).toBe(1)
      expect(pageSize).toBe(10)
      // Pinned on its own: `toEqual` below ignores keys whose value is `undefined`, so it alone
      // would not notice a status that reached neither request.
      expect(listFilters.status).toBe('approved')
      const { tab, ...exportFilters } = exportQuery
      expect(tab).toBe('pending')
      expect(exportFilters).toEqual(listFilters)

      // Zero client-side CSV generation: the object handed to the browser is the very Blob the
      // client function returned, under the file name it reported.
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)
      expect(createObjectUrlSpy.mock.calls[0]![0]).toBe(result.blob)
      expect(clickedAnchors).toEqual([
        { href: 'blob:approval-export-test', download: 'approvals-export.csv', attached: true },
      ])
      // The temporary link does not stay in the page.
      expect(document.querySelector('a[download="approvals-export.csv"]')).toBeNull()

      expect(exportNotice()!.getAttribute('data-export-outcome')).toBe('complete')
      expect(exportNotice()!.textContent?.trim()).toBe('Exported 37 rows.')
    })

    it('T1: asks the server for labelled headers in the language the page shows WHEN THE BUTTON IS CLICKED (en, then zh after a runtime switch)', async () => {
      exportApprovalsCsvSpy.mockResolvedValue(exportResult())
      await mountView()

      await clickExport()
      expect(exportApprovalsCsvSpy).toHaveBeenCalledTimes(1)
      expect(exportApprovalsCsvSpy.mock.calls[0]![1]).toEqual({ header: 'label', lang: 'en' })

      // Switch the UI language WITHOUT reloading the list: the snapshot taken at list-load time is
      // the same one, yet the next export must follow the language the page shows now.
      const listLoadsBeforeSwitch = loadPendingSpy.mock.calls.length
      await setLocale('zh-CN')
      await flushUi()
      await clickExport()
      expect(exportApprovalsCsvSpy).toHaveBeenCalledTimes(2)
      expect(exportApprovalsCsvSpy.mock.calls[1]![1]).toEqual({ header: 'label', lang: 'zh' })
      expect(loadPendingSpy.mock.calls.length).toBe(listLoadsBeforeSwitch)
      expect(exportApprovalsCsvSpy.mock.calls[1]![0]).toBe(exportApprovalsCsvSpy.mock.calls[0]![0])

      // And back: the choice is not sticky.
      await setLocale('en')
      await flushUi()
      await clickExport()
      expect(exportApprovalsCsvSpy.mock.calls[2]![1]).toEqual({ header: 'label', lang: 'en' })
    })

    it('exports the ACTIVE tab, and a search term only once it has been applied to the list', async () => {
      exportApprovalsCsvSpy.mockResolvedValue(exportResult())
      await mountView()

      container!.querySelector<HTMLButtonElement>('[data-testid="test-switch-tab-mine"]')!.click()
      await flushUi()
      expect(loadMineSpy).toHaveBeenCalledTimes(1)

      // Typed but not submitted: the list on screen is still the unfiltered one, so is the export.
      const search = container!.querySelector<HTMLInputElement>('[data-testid="approval-search-input"]')!
      search.value = 'PO-2026'
      search.dispatchEvent(new Event('input'))
      await flushUi()
      await clickExport()
      expect(exportApprovalsCsvSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ tab: 'mine', search: undefined }),
        { header: 'label', lang: 'en' },
      )

      // Submitted (Enter) ⇒ the list reloads with it ⇒ the export carries it.
      search.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }))
      await flushUi()
      expect(loadMineSpy).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'PO-2026' }))
      await clickExport()
      expect(exportApprovalsCsvSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ tab: 'mine', search: 'PO-2026' }),
        { header: 'label', lang: 'en' },
      )
    })

    it('truncation: a capped export says the file is incomplete and names the limit (en / zh)', async () => {
      exportApprovalsCsvSpy.mockResolvedValue(exportResult({ rowCount: 412, rowLimit: 500, rowCap: 500, capped: true }))
      await mountView()
      await clickExport()

      const notice = exportNotice()!
      expect(notice.getAttribute('data-export-outcome')).toBe('capped')
      expect(notice.className).toContain('approval-center__export-notice--warning')
      expect(notice.textContent).toContain('Exported 412 rows, but the file is incomplete')
      expect(notice.textContent).toContain('per-export limit of 500 rows')
      expect(notice.textContent).toContain('Narrow the filters')
      expect(CJK_RE.test(notice.textContent ?? '')).toBe(false)
      // The file is still saved — truncated is not failed.
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)

      await setLocale('zh-CN')
      await flushUi()
      expect(exportNotice()!.textContent).toContain('已导出 412 行，但文件不完整')
      expect(exportNotice()!.textContent).toContain('单次导出上限（500 行）')
    })

    it('truncation: the limit shown is the one this request ran under, falling back to the server ceiling', async () => {
      exportApprovalsCsvSpy.mockResolvedValue(exportResult({ rowCount: 200, rowLimit: null, rowCap: 500, capped: true }))
      await mountView()
      await clickExport()
      expect(exportNotice()!.textContent).toContain('per-export limit of 500 rows')

      exportApprovalsCsvSpy.mockResolvedValue(exportResult({ rowCount: null, rowLimit: null, rowCap: null, capped: true }))
      await clickExport()
      expect(exportNotice()!.getAttribute('data-export-outcome')).toBe('capped')
      expect(exportNotice()!.textContent).toContain('is incomplete')
      expect(exportNotice()!.textContent).not.toMatch(/\d/)
    })

    it('unreadable export headers are reported as "cannot confirm", never as a complete export', async () => {
      exportApprovalsCsvSpy.mockResolvedValue(exportResult({ rowCount: null, rowLimit: null, rowCap: null, capped: null }))
      await mountView()
      await clickExport()

      const notice = exportNotice()!
      expect(notice.getAttribute('data-export-outcome')).toBe('unknown')
      expect(notice.className).toContain('approval-center__export-notice--warning')
      expect(notice.textContent).toContain('cannot be confirmed that the file is complete')
      expect(notice.textContent).not.toContain('Exported')
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)

      // A count without the capped flag is still not enough to call it complete.
      exportApprovalsCsvSpy.mockResolvedValue(exportResult({ rowCount: 12, capped: null }))
      await clickExport()
      expect(exportNotice()!.getAttribute('data-export-outcome')).toBe('unknown')
    })

    it('a zero-row export is reported as header-only, not as a failure', async () => {
      exportApprovalsCsvSpy.mockResolvedValue(exportResult({ rowCount: 0 }))
      await mountView()
      await clickExport()

      expect(exportNotice()!.getAttribute('data-export-outcome')).toBe('complete')
      expect(exportNotice()!.textContent).toContain('header row only')
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)
    })

    it('PLM source: the button is disabled with a visible reason, a click sends nothing, and leaving PLM re-enables it', async () => {
      exportApprovalsCsvSpy.mockResolvedValue(exportResult())
      await mountView()
      expect(exportButton()!.disabled).toBe(false)

      changeSelect('approval-source-filter', 'plm')
      await flushUi()

      expect(loadPendingSpy).toHaveBeenLastCalledWith(expect.objectContaining({ sourceSystem: 'plm' }))
      expect(exportButton()!.disabled).toBe(true)
      expect(exportHint()!.textContent).toContain('PLM-sourced approvals cannot be exported to CSV')
      // The ordinary scope hint is replaced, not shown alongside.
      expect(exportHint()!.textContent).not.toContain('fewer rows than the total')
      // Neither a native click nor a synthetic click event on the disabled button sends anything.
      exportButton()!.click()
      exportButton()!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi()
      expect(exportApprovalsCsvSpy).not.toHaveBeenCalled()
      expect(createObjectUrlSpy).not.toHaveBeenCalled()

      await setLocale('zh-CN')
      await flushUi()
      expect(exportHint()!.textContent).toContain('PLM 来源的审批不支持导出 CSV')
      await setLocale('en')

      changeSelect('approval-source-filter', 'all')
      await flushUi()
      expect(exportButton()!.disabled).toBe(false)
      expect(exportHint()!.textContent).toContain('fewer rows than the total the list shows')
      await clickExport()
      expect(exportApprovalsCsvSpy).toHaveBeenCalledTimes(1)
      expect(exportApprovalsCsvSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ sourceSystem: 'all' }),
        { header: 'label', lang: 'en' },
      )
    })

    it('a refused export saves nothing and says why (status / not-a-CSV / forbidden / PLM refusal)', async () => {
      await mountView()

      exportApprovalsCsvSpy.mockRejectedValueOnce(new MockApprovalApiError('degraded', 503, 'APPROVAL_EXPORT_DEGRADED'))
      await clickExport()
      expect(exportNotice()!.getAttribute('data-export-outcome')).toBe('failed')
      expect(exportNotice()!.getAttribute('role')).toBe('alert')
      expect(exportNotice()!.className).toContain('approval-center__export-notice--error')
      expect(exportNotice()!.textContent).toContain('Export failed (HTTP 503)')

      exportApprovalsCsvSpy.mockRejectedValueOnce(new MockApprovalApiError('x', 200, MOCK_EXPORT_UNEXPECTED_RESPONSE))
      await clickExport()
      expect(exportNotice()!.textContent).toContain('the server did not return a CSV file')

      exportApprovalsCsvSpy.mockRejectedValueOnce(new MockApprovalApiError('Insufficient permissions', 403, 'FORBIDDEN'))
      await clickExport()
      expect(exportNotice()!.textContent).toContain('not allowed to export approvals')

      exportApprovalsCsvSpy.mockRejectedValueOnce(new MockApprovalApiError('plm', 400, 'APPROVAL_EXPORT_SOURCE_SYSTEM_UNSUPPORTED'))
      await clickExport()
      expect(exportNotice()!.textContent).toContain('PLM-sourced approvals cannot be exported to CSV')

      exportApprovalsCsvSpy.mockRejectedValueOnce(new Error('boom'))
      await clickExport()
      expect(exportNotice()!.textContent?.trim()).toBe('Export failed. Nothing was saved; please try again later.')

      expect(exportApprovalsCsvSpy).toHaveBeenCalledTimes(5)
      expect(createObjectUrlSpy).not.toHaveBeenCalled()
      expect(clickedAnchors).toEqual([])
      // Failures use the inline line next to the button, not a toast.
      expect(elErrorSpy).not.toHaveBeenCalled()
      expect(CJK_RE.test(exportNotice()!.textContent ?? '')).toBe(false)
    })

    it('a refused export with no response at all (network unreachable) shows the shared no-response copy, in the UI locale', async () => {
      await mountView()

      // Shape the API client throws when fetch gets no HTTP response (utils/networkErrors).
      exportApprovalsCsvSpy.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'NETWORK_UNAVAILABLE', status: 0 }))
      await clickExport()

      expect(exportNotice()!.getAttribute('data-export-outcome')).toBe('failed')
      expect(exportNotice()!.getAttribute('role')).toBe('alert')
      expect(exportNotice()!.textContent?.trim()).toBe(NETWORK_UNREACHABLE_COPY.en)
      expect(CJK_RE.test(exportNotice()!.textContent ?? '')).toBe(false)
      expect(createObjectUrlSpy).not.toHaveBeenCalled()
      expect(clickedAnchors).toEqual([])
      expect(elErrorSpy).not.toHaveBeenCalled()

      await setLocale('zh-CN')
      await flushUi()
      expect(exportNotice()!.textContent?.trim()).toBe(NETWORK_UNREACHABLE_COPY.zh)
    })

    it('while an export is in flight the button is busy and a second click does not start another', async () => {
      let resolveExport: (value: unknown) => void = () => {}
      exportApprovalsCsvSpy.mockImplementation(() => new Promise((resolve) => { resolveExport = resolve }))
      await mountView()

      exportButton()!.click()
      await flushUi()
      expect(exportButton()!.disabled).toBe(true)
      exportButton()!.click()
      await flushUi()
      expect(exportApprovalsCsvSpy).toHaveBeenCalledTimes(1)
      expect(exportNotice()).toBeNull()

      resolveExport(exportResult({ rowCount: 3 }))
      await flushUi(6)
      expect(exportButton()!.disabled).toBe(false)
      expect(exportNotice()!.textContent?.trim()).toBe('Exported 3 rows.')
    })

    it('the result line is dropped once the list shows a different feed (filter or tab change)', async () => {
      exportApprovalsCsvSpy.mockResolvedValue(exportResult({ rowCount: 5 }))
      await mountView()
      await clickExport()
      expect(exportNotice()).toBeTruthy()

      changeSelect('approval-source-filter', 'platform')
      await flushUi()
      expect(exportNotice()).toBeNull()

      await clickExport()
      expect(exportNotice()).toBeTruthy()
      container!.querySelector<HTMLButtonElement>('[data-testid="test-switch-tab-cc"]')!.click()
      await flushUi()
      expect(exportNotice()).toBeNull()
    })

    it('an export still in flight when the list moves to another feed saves its file but posts no result line on the new list', async () => {
      let resolveExport: (value: unknown) => void = () => {}
      let rejectExport: (reason: unknown) => void = () => {}
      exportApprovalsCsvSpy.mockImplementation(() => new Promise((resolve, reject) => {
        resolveExport = resolve
        rejectExport = reject
      }))
      await mountView()

      // Success half: export on 待我处理, switch to 抄送我的 before the server answers.
      exportButton()!.click()
      await flushUi()
      container!.querySelector<HTMLButtonElement>('[data-testid="test-switch-tab-cc"]')!.click()
      await flushUi()
      expect(loadCcSpy).toHaveBeenCalledTimes(1)
      resolveExport(exportResult({ rowCount: 3 }))
      await flushUi(6)
      // The file matches the click-time feed, so it is still handed to the browser...
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)
      // ...but its result line does not appear under the 抄送我的 list.
      expect(exportNotice()).toBeNull()
      expect(exportButton()!.disabled).toBe(false)

      // Failure half: export on 抄送我的, switch to 我发起的, then the request fails.
      exportButton()!.click()
      await flushUi()
      container!.querySelector<HTMLButtonElement>('[data-testid="test-switch-tab-mine"]')!.click()
      await flushUi()
      expect(loadMineSpy).toHaveBeenCalledTimes(1)
      rejectExport(new MockApprovalApiError('degraded', 503, 'APPROVAL_EXPORT_DEGRADED'))
      await flushUi(6)
      expect(exportNotice()).toBeNull()
      expect(exportButton()!.disabled).toBe(false)
      expect(exportApprovalsCsvSpy).toHaveBeenCalledTimes(2)
    })

    it('an export still in flight across a FILTER change saves its file but posts no result line on the new list', async () => {
      let resolveExport: (value: unknown) => void = () => {}
      exportApprovalsCsvSpy.mockImplementation(() => new Promise((resolve) => { resolveExport = resolve }))
      await mountView()
      exportButton()!.click()
      await flushUi()
      changeSelect('approval-source-filter', 'platform')
      await flushUi()
      expect(loadPendingSpy).toHaveBeenLastCalledWith(expect.objectContaining({ sourceSystem: 'platform' }))
      resolveExport(exportResult({ rowCount: 3 }))
      await flushUi(6)
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)
      expect(exportNotice()).toBeNull()
    })

    it('an export still in flight across a SUBMITTED search posts no result line on the new list', async () => {
      let resolveExport: (value: unknown) => void = () => {}
      exportApprovalsCsvSpy.mockImplementation(() => new Promise((resolve) => { resolveExport = resolve }))
      await mountView()
      exportButton()!.click()
      await flushUi()
      const search = container!.querySelector<HTMLInputElement>('[data-testid="approval-search-input"]')!
      search.value = 'PO-2026'
      search.dispatchEvent(new Event('input'))
      await flushUi()
      search.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }))
      await flushUi()
      expect(loadPendingSpy).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'PO-2026' }))
      resolveExport(exportResult({ rowCount: 3 }))
      await flushUi(6)
      expect(exportNotice()).toBeNull()
    })

    it('an export still in flight across a reload of the SAME feed keeps its result line', async () => {
      let resolveExport: (value: unknown) => void = () => {}
      exportApprovalsCsvSpy.mockImplementation(() => new Promise((resolve) => { resolveExport = resolve }))
      await mountView()

      exportButton()!.click()
      await flushUi()
      // Enter on the (still empty) search box reloads the list with the same tab and filters.
      const pendingLoadsBefore = loadPendingSpy.mock.calls.length
      container!.querySelector<HTMLInputElement>('[data-testid="approval-search-input"]')!
        .dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }))
      await flushUi()
      expect(loadPendingSpy.mock.calls.length).toBe(pendingLoadsBefore + 1)

      resolveExport(exportResult({ rowCount: 3 }))
      await flushUi(6)
      expect(exportNotice()!.textContent?.trim()).toBe('Exported 3 rows.')
    })

    it('source tripwire: the view builds no CSV and no Blob of its own', async () => {
      const fs = await import('node:fs')
      const path = await import('node:path')
      const source = fs.readFileSync(
        path.resolve(__dirname, '../src/views/approval/ApprovalCenterView.vue'),
        'utf-8',
      )
      // Positive controls first, so an emptied read cannot pass the negatives vacuously.
      // T1: the call now passes the header options as a second argument (`exportApprovalsCsv(filters, { … })`).
      expect(source).toContain('exportApprovalsCsv(filters, ')
      expect(source).toContain('URL.createObjectURL(blob)')
      expect(source).not.toMatch(/new\s+Blob\s*\(/)
      expect(source).not.toMatch(/text\/csv/)
      // Known bypass this does not see: CSV text assembled in an imported helper. The behavioural
      // case above (identity of the Blob handed to createObjectURL) is the check that does.
    })
  })
})

// Preload after all eager mock dependencies initialize; keep mount imports unchanged.
await import('../src/views/approval/ApprovalCenterView.vue')
