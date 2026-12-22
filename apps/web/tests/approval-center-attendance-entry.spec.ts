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
import { formatApprovalInstant } from '../src/approvals/instantDisplay'

const pushSpy = vi.fn().mockResolvedValue(undefined)

// The entry's one probe. `apiFetch` is replaced; everything else in utils/api stays real.
const apiFetchSpy = vi.fn()
vi.mock('../src/utils/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../src/utils/api')
  return { ...actual, apiFetch: (...args: unknown[]) => apiFetchSpy(...args) }
})

// Company-zone display (2026-12-17): the viewer's device zone, pinned so the fallback text does not
// follow the host zone.
const deviceZone = vi.hoisted(() => ({ value: 'America/New_York' as string | null }))
vi.mock('../src/views/attendance/attendanceCompanyZoneDisplay', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/views/attendance/attendanceCompanyZoneDisplay')>(),
  readDeviceTimezone: () => deviceZone.value,
}))

// The session's platform-admin flag, controllable per test. The entry must NOT follow it.
const canOpenAttendanceAdmin = ref(true)
// The mobile card layout needs this flag plus a narrow viewport.
const approvalMobileFlag = ref(false)
vi.mock('../src/stores/featureFlags', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/stores/featureFlags')>()
  return {
    ...actual,
    useFeatureFlags: () => {
      const flags = actual.useFeatureFlags()
      return {
        ...flags,
        hasFeature: (key: Parameters<typeof flags.hasFeature>[0]) =>
          key === 'attendanceAdmin' ? canOpenAttendanceAdmin.value
            : key === 'approvalMobile' ? approvalMobileFlag.value : flags.hasFeature(key),
      }
    },
  }
})

let sessionIsPlatformAdmin = false
vi.mock('../src/composables/useAuth', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../src/composables/useAuth')
  const realUseAuth = actual.useAuth as () => Record<string, unknown>
  return {
    ...actual,
    useAuth: () => ({ ...realUseAuth(), hasAdminAccess: () => sessionIsPlatformAdmin }),
  }
})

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

const ENTRY = '[data-testid="approval-attendance-flows-entry"]'
const FILTER = '[data-testid="approval-attendance-filter"]'

function probeAnswers(status: number): void {
  apiFetchSpy.mockResolvedValue({ status, ok: status >= 200 && status < 300 })
}

describe('ApprovalCenterView attendance entry (P1)', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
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
    getPendingCountSpy.mockClear()
    getPendingCountSpy.mockResolvedValue({ count: 0, unreadCount: 0 })
    getTemplateSpy.mockResolvedValue({ formSchema: { fields: [] } })
    listTemplatesSpy.mockResolvedValue({ data: [], total: 0 })
    exportApprovalsCsvSpy.mockReset()
    apiFetchSpy.mockReset()
    probeAnswers(403)
    canOpenAttendanceAdmin.value = true
    approvalMobileFlag.value = false
    sessionIsPlatformAdmin = false
    mockRoute.name = 'approval-list'
    mockRoute.query = {}
    localStorage.setItem('user_permissions', JSON.stringify(['approvals:act']))
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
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

  function changeSelect(selector: string, value: string): void {
    const select = container!.querySelector<HTMLSelectElement>(selector)
    expect(select, `${selector} renders`).toBeTruthy()
    select!.value = value
    select!.dispatchEvent(new Event('change'))
  }

  describe('entry visibility follows the endpoint probe', () => {
    it('probes the attendance approval-flow endpoint once on mount', async () => {
      probeAnswers(200)
      await mountView()
      expect(apiFetchSpy).toHaveBeenCalledTimes(1)
      expect(String(apiFetchSpy.mock.calls[0]![0])).toContain('/api/attendance/approval-flows')
    })

    it('the probe is sent with suppressUnauthorizedRedirect: true, so a 401 cannot sign the user out', async () => {
      probeAnswers(200)
      await mountView()
      expect(apiFetchSpy).toHaveBeenCalledTimes(1)
      const options = apiFetchSpy.mock.calls[0]![1] as Record<string, unknown>
      expect(options.suppressUnauthorizedRedirect).toBe(true)
      expect(options.method).toBe('GET')
    })

    it('200 shows the entry, with the zh label', async () => {
      probeAnswers(200)
      await mountView()
      const entry = container!.querySelector(ENTRY)
      expect(entry).toBeTruthy()
      expect(entry!.textContent?.trim()).toBe('考勤审批流程')
    })

    it('skips the endpoint probe when the destination is disabled', async () => {
      canOpenAttendanceAdmin.value = false
      probeAnswers(200)
      await mountView()
      expect(apiFetchSpy.mock.calls.some(([path]) => String(path).startsWith('/api/attendance/approval-flows'))).toBe(false)
      expect(container!.querySelector(ENTRY)).toBeNull()
    })

    it('403 hides the entry', async () => {
      probeAnswers(403)
      await mountView()
      expect(container!.querySelector(ENTRY)).toBeNull()
    })

    it('500 hides the entry', async () => {
      probeAnswers(500)
      await mountView()
      expect(container!.querySelector(ENTRY)).toBeNull()
    })

    it('401 hides the entry', async () => {
      probeAnswers(401)
      await mountView()
      expect(container!.querySelector(ENTRY)).toBeNull()
    })

    it('a network failure hides the entry and does not retry', async () => {
      apiFetchSpy.mockRejectedValue(new TypeError('network down'))
      await mountView()
      expect(container!.querySelector(ENTRY)).toBeNull()
      expect(apiFetchSpy).toHaveBeenCalledTimes(1)
    })

    it('session says platform admin but the probe answers 403: no entry', async () => {
      sessionIsPlatformAdmin = true
      probeAnswers(403)
      await mountView()
      expect(container!.querySelector(ENTRY)).toBeNull()
    })

    it('session is not a platform admin (delegated attendance admin) but the probe answers 200: entry shown', async () => {
      sessionIsPlatformAdmin = false
      probeAnswers(200)
      await mountView()
      expect(container!.querySelector(ENTRY)).toBeTruthy()
    })

    it('clicking the entry pushes the attendance route to the approval-flow admin section', async () => {
      probeAnswers(200)
      await mountView()
      container!.querySelector<HTMLButtonElement>(ENTRY)!.click()
      await flushUi()
      expect(pushSpy).toHaveBeenCalledWith({
        name: 'attendance',
        query: { tab: 'admin', section: 'attendance-admin-approval-flows' },
      })
    })
  })

  describe('考勤 filter', () => {
    it('the first load carries no workflowKey', async () => {
      await mountView()
      const first = loadPendingSpy.mock.calls[0]![0] as Record<string, unknown>
      expect(first.workflowKey).toBeUndefined()
    })

    it('selecting 考勤 reloads page 1 with workflowKey=attendance.request; clearing drops it', async () => {
      await mountView()
      changeSelect(FILTER, 'attendance')
      await flushUi()
      expect(loadPendingSpy).toHaveBeenLastCalledWith(expect.objectContaining({
        workflowKey: 'attendance.request',
        page: 1,
      }))

      changeSelect(FILTER, 'all')
      await flushUi()
      const last = loadPendingSpy.mock.calls.at(-1)![0] as Record<string, unknown>
      expect(last.workflowKey).toBeUndefined()
    })

    it('counts the filter as active and 清空筛选 resets it', async () => {
      await mountView()
      changeSelect(FILTER, 'attendance')
      await flushUi()
      expect(container!.querySelector('.approval-center__filter-summary')?.textContent).toContain('已启用 1 项筛选')

      const clear = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.includes('清空筛选'))
      expect(clear).toBeTruthy()
      clear!.click()
      await flushUi()
      const last = loadPendingSpy.mock.calls.at(-1)![0] as Record<string, unknown>
      expect(last.workflowKey).toBeUndefined()
      expect(container!.querySelector('.approval-center__filter-summary')).toBeNull()
      expect(container!.querySelector<HTMLSelectElement>(FILTER)).toBeTruthy()
    })

    it('the CSV export carries the filter: the export query has workflowKey=attendance.request', async () => {
      const originalCreate = (URL as { createObjectURL?: unknown }).createObjectURL
      const originalRevoke = (URL as { revokeObjectURL?: unknown }).revokeObjectURL
      ;(URL as { createObjectURL?: unknown }).createObjectURL = vi.fn(() => 'blob:x')
      ;(URL as { revokeObjectURL?: unknown }).revokeObjectURL = vi.fn()
      const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
      try {
        exportApprovalsCsvSpy.mockResolvedValue({
          blob: new Blob(['id\r\n'], { type: 'text/csv' }),
          fileName: 'approvals-export.csv',
          rowCount: 1,
          rowLimit: 500,
          rowCap: 500,
          capped: false,
        })
        await mountView()
        changeSelect(FILTER, 'attendance')
        await flushUi()
        container!.querySelector<HTMLButtonElement>('[data-testid="approval-export-csv"]')!.click()
        await flushUi(6)
        expect(exportApprovalsCsvSpy).toHaveBeenCalledTimes(1)
        const [exportQuery] = exportApprovalsCsvSpy.mock.calls[0] as [Record<string, unknown>]
        expect(exportQuery.workflowKey).toBe('attendance.request')
        await new Promise((resolve) => setTimeout(resolve, 0))
      } finally {
        anchorClick.mockRestore()
        ;(URL as { createObjectURL?: unknown }).createObjectURL = originalCreate
        ;(URL as { revokeObjectURL?: unknown }).revokeObjectURL = originalRevoke
      }
    })
  })

  describe('考勤行的类型与进度', () => {
    const baseRow = {
      status: 'pending',
      requester: { name: '王五' },
      createdAt: '2026-06-08T08:00:00Z',
      assignments: [],
    }
    const attendanceRow = (over: Record<string, unknown> = {}) => ({
      ...baseRow,
      id: 'apv_att',
      requestNo: 'ATT-1',
      title: '考勤审批 · 请假 · 2026-06-08',
      workflowKey: 'attendance.request',
      subject: { type: 'attendance_request', label: '请假' },
      formSnapshot: { attendanceRequestId: 'r1' },
      currentStep: 0,
      totalSteps: 2,
      ...over,
    })
    const nativeRow = {
      ...baseRow,
      id: 'apv_native',
      requestNo: 'AP-1',
      title: '采购申请',
      workflowKey: 'approval-product-template',
      currentStep: 1,
      totalSteps: 2,
    }

    function rowEl(id: string): HTMLElement {
      const el = container!.querySelector<HTMLElement>(`[data-tab-pane="pending"] [data-el-row="${id}"]`)
      expect(el, `row ${id} renders`).toBeTruthy()
      return el!
    }

    it('an attendance row shows 考勤 · <type> next to the title and 第 1/2 步 for step index 0 of 2', async () => {
      mockPendingApprovals.value = [attendanceRow()]
      await mountView()
      const row = rowEl('apv_att')
      expect(row.querySelector('[data-testid="approval-attendance-type-tag"]')?.textContent?.trim()).toBe('考勤 · 请假')
      expect(row.querySelector('.approval-center__wait-progress')?.textContent?.trim()).toBe('第 1/2 步')
    })

    it('an attendance row without a subject label shows just 考勤', async () => {
      mockPendingApprovals.value = [attendanceRow({ subject: {} })]
      await mountView()
      expect(rowEl('apv_att').querySelector('[data-testid="approval-attendance-type-tag"]')?.textContent?.trim()).toBe('考勤')
    })

    it('a platform-native row has no tag and its step text is unchanged (raw 1/2)', async () => {
      mockPendingApprovals.value = [nativeRow]
      await mountView()
      const row = rowEl('apv_native')
      expect(row.querySelector('[data-testid="approval-attendance-type-tag"]')).toBeNull()
      expect(row.querySelector('.approval-center__wait-progress')?.textContent?.trim()).toBe('第 1/2 步')
    })

    it('a platform-native row at step 0 keeps showing the raw 0', async () => {
      mockPendingApprovals.value = [{ ...nativeRow, currentStep: 0 }]
      await mountView()
      expect(rowEl('apv_native').querySelector('.approval-center__wait-progress')?.textContent?.trim()).toBe('第 0/2 步')
    })

    it('an attendance row for a flow-less request (the plugin floors the total at 1) shows 第 1/1 步', async () => {
      mockPendingApprovals.value = [attendanceRow({ currentStep: 0, totalSteps: 1 })]
      await mountView()
      const text = rowEl('apv_att').querySelector('.approval-center__wait-progress')?.textContent?.trim()
      expect(text).toBe('第 1/1 步')
    })

    it('a PLM row (neither attendance nor platform, 0 of 0 steps) shows 第 0/0 步 and no attendance tag', async () => {
      mockPendingApprovals.value = [{
        ...baseRow,
        id: 'apv_plm',
        requestNo: 'ECO-1',
        title: 'ECO 评审',
        workflowKey: 'plm-eco-review',
        currentStep: 0,
        totalSteps: 0,
      }]
      await mountView()
      const row = rowEl('apv_plm')
      expect(row.querySelector('.approval-center__wait-progress')?.textContent?.trim()).toBe('第 0/0 步')
      expect(row.querySelector('[data-testid="approval-attendance-type-tag"]')).toBeNull()
    })

    it('English locale: Step 1/2 and the Attendance · tag', async () => {
      useLocale().setLocale('en')
      mockPendingApprovals.value = [attendanceRow({
        subject: { requestType: 'leave', label: '请假' },
      })]
      await mountView()
      expect(rowEl('apv_att').querySelector('.approval-center__wait-progress')?.textContent?.trim()).toBe('Step 1/2')
      expect(rowEl('apv_att').querySelector('[data-testid="approval-attendance-type-tag"]')?.textContent?.trim()).toBe('Attendance · Leave')
    })

    it('preserves the stored label for an unknown request type', async () => {
      useLocale().setLocale('en')
      mockPendingApprovals.value = [attendanceRow({
        subject: { requestType: 'custom', label: 'Custom request' },
      })]
      await mountView()
      expect(rowEl('apv_att').querySelector('[data-testid="approval-attendance-type-tag"]')?.textContent?.trim()).toBe('Attendance · Custom request')
    })

    it('row click on an attendance row opens the original request in the approval center', async () => {
      mockPendingApprovals.value = [attendanceRow()]
      await mountView()
      rowEl('apv_att').click()
      await flushUi()
      expect(pushSpy).toHaveBeenCalledWith({
        name: 'approval-attendance',
        query: { tab: 'pending', requestId: 'r1' },
      })
    })
  })

  describe('手机卡片 ApprovalMobileList', () => {
    const mobileRow = (over: Record<string, unknown>) => ({
      status: 'pending',
      requester: { name: '王五' },
      createdAt: '2026-06-08T08:00:00Z',
      assignments: [],
      ...over,
    })

    async function mountMobile(rows: unknown[]) {
      const { default: ApprovalMobileList } = await import('../src/views/approval/ApprovalMobileList.vue')
      app = createApp({ render: () => h(ApprovalMobileList as any, { approvals: rows }) })
      app.mount(container!)
      await flushUi()
    }

    it('an attendance card shows the 考勤 · <type> tag; a platform card does not', async () => {
      await mountMobile([
        mobileRow({
          id: 'apv_att',
          requestNo: 'ATT-1',
          title: '考勤审批',
          workflowKey: 'attendance.request',
          subject: { type: 'attendance_request', label: '请假' },
        }),
        mobileRow({ id: 'apv_native', requestNo: 'AP-1', title: '采购申请', workflowKey: 'approval-product-template' }),
      ])
      const card = (id: string) => container!.querySelector<HTMLElement>(`[data-testid="approval-mobile-card"][data-approval-id="${id}"]`)!
      expect(card('apv_att').querySelector('[data-testid="approval-attendance-type-tag"]')?.textContent?.trim()).toBe('考勤 · 请假')
      expect(card('apv_native').querySelector('[data-testid="approval-attendance-type-tag"]')).toBeNull()
    })
  })

  describe('attendance rows in the company zone (owner ruling 2026-12-17)', () => {
    const CREATED = '2026-12-05T02:00:00.000Z'
    const rulesMe = (orgId = 'org-a', zone = 'Asia/Shanghai') => new Response(JSON.stringify({ ok: true, data: { orgId, attendanceTimeContext: {
      resolvedForInstant: CREATED, effectiveTimezone: zone, timezoneSource: 'system_default', mode: 'default_only',
      policyVersion: 1, referenceId: 'rule-a', version: 1, nextEffectiveBoundary: null,
      currentLocalDate: new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date(CREATED)),
    } } }), { status: 200 })
    const attendance = (orgId: string | null = 'org-a') => ({
      id: 'apv_att', requestNo: 'ATT-1', title: '考勤审批 · 请假', status: 'pending', requester: { name: '王五' },
      createdAt: CREATED, assignments: [], workflowKey: 'attendance.request', subject: { type: 'attendance_request', label: '请假' },
      formSnapshot: { attendanceRequestId: 'r1', ...(orgId ? { orgId } : {}) }, currentStep: 0, totalSteps: 1,
    })
    const native = {
      id: 'apv_native', requestNo: 'AP-1', title: '采购申请', status: 'pending', requester: { name: '李四' },
      createdAt: CREATED, assignments: [], workflowKey: 'approval-product-template', currentStep: 1, totalSteps: 1,
    }
    const cell = (id: string) => container!.querySelector(`[data-tab-pane="pending"] [data-el-row="${id}"] [data-el-cell="发起时间"]`)?.textContent?.trim()
    const rulesMeCalls = () => apiFetchSpy.mock.calls.filter(([path]) => String(path).startsWith('/api/attendance/rules/me'))
    function serve(reply: () => Response | Promise<Response>) {
      apiFetchSpy.mockImplementation(async (path: string) => String(path).startsWith('/api/attendance/rules/me')
        ? reply() : { status: 403, ok: false })
    }

    async function switchTab(name: string): Promise<void> {
      container!.querySelector<HTMLButtonElement>(`[data-testid="test-switch-tab-${name}"]`)!.click()
      await flushUi(20)
    }

    beforeEach(() => { deviceZone.value = 'America/New_York' })

    it('shows an attendance row of the reader\'s organization in the company zone; other rows keep the shared formatter', async () => {
      localStorage.setItem('user_permissions', JSON.stringify(['approvals:act', 'attendance:read']))
      serve(() => rulesMe())
      mockPendingApprovals.value = [attendance(), native]
      await mountView()
      await vi.waitFor(() => expect(cell('apv_att')).toBe('2026/12/5 10:00:00 (+08:00 · 北京)'))

      expect(cell('apv_native')).toBe(formatApprovalInstant(CREATED, 'zh-CN'))
      expect(cell('apv_native')).toMatch(/\(GMT/)
      expect(rulesMeCalls()).toHaveLength(1)
      expect(rulesMeCalls()[0]![1]).toEqual(expect.objectContaining({ omitHeaders: expect.arrayContaining(['x-tenant-id']) }))
    })

    it('English copy for an attendance row', async () => {
      useLocale().setLocale('en')
      localStorage.setItem('user_permissions', JSON.stringify(['approvals:act', 'attendance:read']))
      serve(() => rulesMe())
      mockPendingApprovals.value = [attendance()]
      await mountView()
      await vi.waitFor(() => expect(container!.querySelector('[data-tab-pane="pending"] [data-el-row="apv_att"] [data-el-cell="Submitted"]')?.textContent?.trim())
        .toBe('12/5/2026, 10:00:00 AM (+08:00 · Asia/Shanghai)'))
    })

    it.each([
      ['another organization', attendance('org-b')],
      ['a row without an organization', attendance(null)],
    ])('falls back to the labeled device zone, never GMT, for %s', async (_name, row) => {
      localStorage.setItem('user_permissions', JSON.stringify(['approvals:act', 'attendance:read']))
      serve(() => rulesMe())
      mockPendingApprovals.value = [row]
      await mountView()
      await vi.waitFor(() => expect(rulesMeCalls()).toHaveLength(1))
      await flushUi()
      expect(cell('apv_att')).toBe('2026/12/4 21:00:00 (-05:00 · 纽约)')
    })

    it('without attendance read: no company-zone read, and the attendance row uses the labeled device zone', async () => {
      serve(() => rulesMe())
      mockPendingApprovals.value = [attendance(), native]
      await mountView()

      expect(rulesMeCalls()).toHaveLength(0)
      expect(cell('apv_att')).toBe('2026/12/4 21:00:00 (-05:00 · 纽约)')
      expect(cell('apv_att')).not.toMatch(/GMT|UTC/)
    })

    it('a page without attendance rows sends no company-zone read', async () => {
      localStorage.setItem('user_permissions', JSON.stringify(['approvals:act', 'attendance:read']))
      serve(() => rulesMe())
      mockPendingApprovals.value = [native]
      await mountView()

      expect(rulesMeCalls()).toHaveLength(0)
      expect(cell('apv_native')).toBe(formatApprovalInstant(CREATED, 'zh-CN'))
    })

    it('shows a placeholder, never the device zone, while the company zone is loading', async () => {
      localStorage.setItem('user_permissions', JSON.stringify(['approvals:act', 'attendance:read']))
      let release!: (value: Response) => void
      const pending = new Promise<Response>((resolve) => { release = resolve })
      serve(() => pending)
      mockPendingApprovals.value = [attendance()]
      await mountView()

      expect(cell('apv_att')).toBe('…')
      release(rulesMe())
      await vi.waitFor(() => expect(cell('apv_att')).toBe('2026/12/5 10:00:00 (+08:00 · 北京)'))
    })

    it('a default rule saved as UTC is a company zone that is not set: the row uses the labeled device zone', async () => {
      localStorage.setItem('user_permissions', JSON.stringify(['approvals:act', 'attendance:read']))
      serve(() => rulesMe('org-a', 'UTC'))
      mockPendingApprovals.value = [attendance()]
      await mountView()
      await vi.waitFor(() => expect(rulesMeCalls()).toHaveLength(1))
      await flushUi()
      expect(cell('apv_att')).toBe('2026/12/4 21:00:00 (-05:00 · 纽约)')
      await switchTab('mine')
      expect(rulesMeCalls()).toHaveLength(1)
    })

    it('each list reload reads the zone again after a failed read, and stops once it is known', async () => {
      localStorage.setItem('user_permissions', JSON.stringify(['approvals:act', 'attendance:read']))
      let release!: (value: Response) => void
      const answers = [
        () => new Response('{}', { status: 503 }),
        () => new Response('{}', { status: 503 }),
        () => new Promise<Response>((resolve) => { release = resolve }),
      ]
      serve(() => answers.shift()!())
      mockPendingApprovals.value = [attendance()]
      await mountView()
      await vi.waitFor(() => expect(cell('apv_att')).toBe('2026/12/4 21:00:00 (-05:00 · 纽约)'))
      await flushUi()
      expect(rulesMeCalls()).toHaveLength(1)

      await switchTab('mine')
      expect(rulesMeCalls()).toHaveLength(2)
      await switchTab('pending')
      expect(rulesMeCalls()).toHaveLength(3)
      expect(cell('apv_att')).toBe('2026/12/4 21:00:00 (-05:00 · 纽约)')

      release(rulesMe())
      await vi.waitFor(() => expect(cell('apv_att')).toBe('2026/12/5 10:00:00 (+08:00 · 北京)'))
      await switchTab('mine')
      expect(rulesMeCalls()).toHaveLength(3)
    })

    it('a New York company: rows from both halves of the year each carry their own offset', async () => {
      localStorage.setItem('user_permissions', JSON.stringify(['approvals:act', 'attendance:read']))
      deviceZone.value = 'Asia/Kolkata'
      serve(() => rulesMe('org-a', 'America/New_York'))
      mockPendingApprovals.value = [attendance(), { ...attendance(), id: 'apv_july', createdAt: '2026-07-05T02:00:00.000Z' }]
      await mountView()
      await vi.waitFor(() => expect(cell('apv_att')).toBe('2026/12/4 21:00:00 (-05:00 · 纽约)'))
      expect(cell('apv_july')).toBe('2026/7/4 22:00:00 (-04:00 · 纽约)')
    })

    it('the zone label of an attendance row is one unit, so a long name moves to its own line whole', async () => {
      localStorage.setItem('user_permissions', JSON.stringify(['approvals:act', 'attendance:read']))
      serve(() => rulesMe('org-a', 'America/Argentina/Buenos_Aires'))
      mockPendingApprovals.value = [attendance(), native]
      await mountView()
      await vi.waitFor(() => expect(cell('apv_att')).toBe('2026/12/4 23:00:00 (-03:00 · 布宜诺斯艾利斯)'))
      const units = (id: string) => Array.from(container!.querySelectorAll(`[data-tab-pane="pending"] [data-el-row="${id}"] .approval-center__instant-part`))
        .map(part => part.textContent)
      expect(units('apv_att')).toEqual(['2026/12/4 23:00:00', '(-03:00 · 布宜诺斯艾利斯)'])
      expect(units('apv_native')).toEqual([])
    })

    // The center mounts one table and one card list per tab, each with its own formatter binding.
    describe.each([
      ['pending', mockPendingApprovals],
      ['mine', mockMyApprovals],
      ['cc', mockCcApprovals],
      ['completed', mockCompletedApprovals],
      ['processed', mockProcessedApprovals],
    ] as const)('%s tab', (tab, list) => {
      const originalMatchMedia = window.matchMedia
      afterEach(() => { window.matchMedia = originalMatchMedia })
      const pane = () => container!.querySelector<HTMLElement>(`[data-tab-pane="${tab}"]`)!

      beforeEach(() => {
        localStorage.setItem('user_permissions', JSON.stringify(['approvals:act', 'attendance:read']))
        serve(() => rulesMe())
        list.value = [attendance(), native]
      })

      it('desktop table: the attendance row is in the company zone, the native row is unchanged', async () => {
        await mountView()
        const created = (id: string) => pane().querySelector(`[data-el-row="${id}"] [data-el-cell="发起时间"]`)?.textContent?.trim()
        await vi.waitFor(() => expect(created('apv_att')).toBe('2026/12/5 10:00:00 (+08:00 · 北京)'))
        expect(created('apv_native')).toBe(formatApprovalInstant(CREATED, 'zh-CN'))
      })

      it('mobile cards: the attendance tooltip is in the company zone, the native one is unchanged', async () => {
        approvalMobileFlag.value = true
        window.matchMedia = ((query: string) => ({
          matches: query.includes('max-width'), media: query, addEventListener: () => {}, removeEventListener: () => {},
        })) as unknown as typeof window.matchMedia
        await mountView()
        const tooltip = (id: string) => pane()
          .querySelector(`[data-testid="approval-mobile-card"][data-approval-id="${id}"] .approval-mobile-list__date`)?.getAttribute('title')
        await vi.waitFor(() => expect(tooltip('apv_att')).toBe('2026/12/5 10:00:00 (+08:00 · 北京)'))
        expect(tooltip('apv_native')).toBe(formatApprovalInstant(CREATED, 'zh-CN'))
      })
    })

    it('the mobile card tooltip uses the attendance formatter for attendance rows only', async () => {
      const { default: ApprovalMobileList } = await import('../src/views/approval/ApprovalMobileList.vue')
      const attendanceInstant = (_row: unknown, value: string) => `company:${value}`
      app = createApp({ render: () => h(ApprovalMobileList as any, { approvals: [attendance(), native], attendanceInstant }) })
      app.mount(container!)
      await flushUi()
      const tooltip = (id: string) => container!.querySelector(`[data-testid="approval-mobile-card"][data-approval-id="${id}"] .approval-mobile-list__date`)?.getAttribute('title')
      expect(tooltip('apv_att')).toBe(`company:${CREATED}`)
      expect(tooltip('apv_native')).toBe(formatApprovalInstant(CREATED, 'zh-CN'))
    })
  })
})
