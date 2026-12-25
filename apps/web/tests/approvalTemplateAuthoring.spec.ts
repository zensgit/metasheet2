/* eslint-disable vue/one-component-per-file, vue/require-default-prop */
import { reactive } from 'vue'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, createApp, defineComponent, h, inject, nextTick, provide, ref, type App as VueApp, type InjectionKey } from 'vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import TemplateAuthoringView from '../src/views/approval/TemplateAuthoringView.vue'
import type { ApprovalNodeConfig, ApprovalTemplateDetailDTO, AutoApprovalPolicy, RuntimePolicy } from '../src/types/approval'
import { APPROVAL_ROLE_CONFIGURE_SENTINEL } from '../src/types/approval'
import {
  APPROVAL_STEP_HIDDEN_BLOCK_NEUTRALIZERS,
  approvalNodeEditHiddenBlockLiveErrors,
  buildApprovalGraph,
  buildCreateTemplatePayload,
  buildFormSchema,
  buildUpdateTemplatePayload,
  createEmptyStepDraft,
  createEmptyTemplateDraft,
  draftFromTemplate,
  graphReadOnlyReason,
  setStepSamePersonChoice,
  stepHiddenBlockLiveErrors,
  stepOmitsAssigneeSources,
  stepSamePersonControlState,
  unsupportedTemplateAuthoringReason,
  validateTemplateApprovalFlow,
  validateTemplateDraft,
  validateTemplateFormFields,
  validateTemplateBasicInfo,
  buildVisibilityRule,
  visibilityDraftForDependencyChange,
  visibilityDraftWithListText,
  visibilityDraftWithOperator,
  visibilityDraftWithScalar,
  visibilityDraftWithScalarText,
  type FieldVisibilityDraft,
} from '../src/approvals/templateAuthoring'
import { CONDITION_VALUE_COPY_EN, STALE_OPTION_KEY, conditionValueIssueText } from '../src/approvals/conditionValueTyping'
import { getVisibleFormFields } from '../src/approvals/fieldVisibility'
import { describeRoutePreviewError, ROUTE_PREVIEW_REQUIRED_COPY_EN } from '../src/approvals/routePreviewErrors'
import { useLocale } from '../src/composables/useLocale'

const pushSpy = vi.fn().mockResolvedValue(undefined)
const replaceSpy = vi.fn().mockResolvedValue(undefined)
// REACTIVE route params (external round 4): the view now watches route.params.id to reload on
// in-place navigation, so the mock must be a reactive source or the watcher can never fire in
// tests. Plain assignments below go through the same reactive object.
const routeMock = reactive({ params: {} as Record<string, string>, query: {}, path: '/approval-templates/new' })
function setRouteParams(next: Record<string, string>): void {
  routeMock.params = next
  routeMock.path = next.id ? `/approval-templates/${next.id}/edit` : '/approval-templates/new'
}

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return {
    ...actual,
    useRouter: () => ({
      push: pushSpy,
      replace: replaceSpy,
      back: vi.fn(),
    }),
    useRoute: () => routeMock,
  }
})

const canManageTemplates = ref(true)
vi.mock('../src/approvals/permissions', () => ({
  useApprovalPermissions: () => ({
    canManageTemplates,
    canRead: ref(true),
    canWrite: ref(true),
    canAct: ref(true),
  }),
}))

const approvalCanvasV2 = ref(false)
vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({
    features: computed(() => ({ approvalCanvasV2: approvalCanvasV2.value })),
  }),
}))

const createTemplateSpy = vi.fn()
const updateTemplateSpy = vi.fn()
const publishTemplateSpy = vi.fn()
const getTemplateSpy = vi.fn()
const dryRunApprovalConditionFormulaSpy = vi.fn()
// approval-form-ux-slice1 remedy (gate condition 4 / addendum P2-3; lazy-fetch corrected round 3,
// gate 2 P1-1): CategoryCandidateInput.vue calls this lazily, on the field's first focus/open —
// never on mount (see the component's own doc comment for why). The mock module previously omitted
// this export entirely, so any mounted instance that DID reach the fetch had its bare `catch {}`
// silently swallow a vitest "no export defined on mock" error and the dropdown always rendered zero
// candidates. Default resolves to a small non-empty list so tests that focus/open the field can
// observe both "the endpoint was called" (C1 first conjunct) and "a fetched candidate renders"
// without each test having to configure it individually.
const listTemplateCategoriesSpy = vi.fn()
// R-43 follow-up (a): the 试运行 button calls previewTemplateRoute; the mock module previously had
// no such export (no test here clicked the button).
const previewTemplateRouteSpy = vi.fn()
const searchApprovalDirectoryUsersSpy = vi.fn()

vi.mock('../src/approvals/api', () => ({
  // The real class, not a stand-in: templateAuthoringErrors.ts does `instanceof ApprovalApiError`
  // inside the view's load-failure catch — a mock module without this export makes that catch
  // itself throw, which escapes onMounted as an unhandled rejection and reds the whole lane run
  // (rc=1 with every test green: exactly the shape the E-round3 negative first surfaced).
  ApprovalApiError: class ApprovalApiError extends Error {
    status: number
    code?: string
    // T5b: mirrors the real class's optional values-free `details` (4th constructor argument).
    details?: Record<string, unknown>
    constructor(message: string, status = 0, code?: string, details?: Record<string, unknown>) {
      super(message)
      this.name = 'ApprovalApiError'
      this.status = status
      this.code = code
      this.details = details
    }
  },
  createTemplate: (payload: unknown) => createTemplateSpy(payload),
  updateTemplate: (id: string, payload: unknown) => updateTemplateSpy(id, payload),
  publishTemplate: (id: string, payload: unknown) => publishTemplateSpy(id, payload),
  // Server-faithful (round 4): the real GET /templates/:id returns a template whose id IS the
  // requested id. Fixtures via buildTemplate() default to 'tpl_1' while tests route to
  // 'tpl_gap_options' etc. — harmless under the old presence-only gate, fatal under the equality
  // gate (which is the FIX, not the bug). Align at the seam: a resolved fixture still carrying
  // the default id inherits the requested one; a fixture that PINNED a non-default id keeps it,
  // so genuine-mismatch tests stay constructible.
  getTemplate: async (id: string) => {
    const template = await getTemplateSpy(id)
    if (template && typeof template === 'object' && (template as { id?: string }).id === 'tpl_1' && id !== 'tpl_1') {
      return { ...(template as object), id } as typeof template
    }
    return template
  },
  dryRunApprovalConditionFormula: (payload: unknown) => dryRunApprovalConditionFormulaSpy(payload),
  listTemplateCategories: () => listTemplateCategoriesSpy(),
  previewTemplateRoute: (id: string, body: unknown) => previewTemplateRouteSpy(id, body),
  searchApprovalDirectoryUsers: (query: string) => searchApprovalDirectoryUsersSpy(query),
}))

// T2 (record-link target pickers on the default Designer 2.0 surface): the record-link catalog is
// the ONE network dependency the authoring view owns for record-link fields (F0 gate #2). Control
// it deterministically instead of letting the real MultitableApiClient hit the network. Only a draft
// that contains a record-link field ever reaches it, so every other test in this file is unaffected.
const listBasesSpy = vi.fn()
const listSheetsSpy = vi.fn()
vi.mock('../src/multitable/api/client', () => ({
  multitableClient: {
    listBases: (...args: unknown[]) => listBasesSpy(...args),
    listSheets: (...args: unknown[]) => listSheetsSpy(...args),
  },
}))

vi.mock('../src/approvals/components/ApprovalDateTimeInput.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      name: 'ApprovalDateTimeInput',
      props: { modelValue: { type: null, default: null }, defaultTime: Date, placeholder: String },
      emits: ['update:modelValue', 'invalid'],
      render() {
        return h('el-date-picker', {
          type: 'datetime',
          format: 'YYYY-MM-DD HH:mm',
          'default-time': this.defaultTime?.toISOString(),
          placeholder: this.placeholder,
        })
      },
    }),
  }
})

vi.mock('element-plus', () => ({
  ElMessage: {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
  ElMessageBox: {
    confirm: vi.fn().mockResolvedValue(undefined),
  },
}))

const ElButton = defineComponent({
  name: 'ElButton',
  props: { disabled: Boolean, loading: Boolean, type: String, text: Boolean, size: String },
  emits: ['click'],
  render() {
    return h('button', {
      type: 'button',
      disabled: this.disabled || this.loading,
      'data-testid': (this.$attrs as any)?.['data-testid'],
      onClick: (event: Event) => this.$emit('click', event),
    }, this.$slots.default?.())
  },
})

const ElInput = defineComponent({
  name: 'ElInput',
  props: { modelValue: [String, Number], disabled: Boolean, type: String, rows: Number, placeholder: String, size: String },
  emits: ['update:modelValue'],
  render() {
    // R-43 (B) stub fidelity: a real `type="textarea"` el-input renders a <textarea>, which keeps
    // newlines (a jsdom <input> strips them). Placeholder is rendered so a test can find an
    // otherwise unlabelled textarea; reads/writes still go through `.value` + `input`.
    return h(this.type === 'textarea' ? 'textarea' : 'input', {
      placeholder: this.placeholder,
      value: this.modelValue ?? '',
      disabled: this.disabled,
      'data-testid': (this.$attrs as any)?.['data-testid'],
      // R-43 gate r3 (F3-1) stub fidelity: Element Plus 2.11.8 `ElInput.handleInput` emits nothing
      // when the typed text equals the text it already shows (`String(modelValue ?? '')`), so
      // re-entering a value exactly as displayed is NOT an edit. The stub must not paper over that.
      onInput: (event: Event) => {
        const text = (event.target as HTMLInputElement).value
        if (text === String(this.modelValue ?? '')) return
        this.$emit('update:modelValue', text)
      },
    })
  },
})

const ElInputNumber = defineComponent({
  name: 'ElInputNumber',
  props: { modelValue: Number, disabled: Boolean, min: Number, max: Number, step: Number },
  emits: ['update:modelValue'],
  render() {
    return h('input', {
      type: 'number',
      value: this.modelValue ?? '',
      disabled: this.disabled,
      'data-testid': (this.$attrs as any)?.['data-testid'],
      // Gate r1 P3-8 stub fidelity: a cleared real el-input-number emits null (not Number('') = 0).
      onInput: (event: Event) => {
        const raw = (event.target as HTMLInputElement).value
        this.$emit('update:modelValue', raw.trim() === '' ? null : Number(raw))
      },
    })
  },
})

const ElSelect = defineComponent({
  name: 'ElSelect',
  props: { modelValue: [String, Array], disabled: Boolean },
  emits: ['update:modelValue', 'change'],
  render() {
    return h('select', {
      value: this.modelValue ?? '',
      disabled: this.disabled,
      'data-testid': (this.$attrs as any)?.['data-testid'],
      // R-43 (B): a `multiple` select's DOM selection does not survive re-render (the stub patches
      // `value` with the array's string form), so tests read the bound model back from here.
      'data-model-value': JSON.stringify(this.modelValue ?? null),
      onChange: (event: Event) => {
        const target = event.target as HTMLSelectElement
        // W1-1a stub fidelity (test-only; mirrors approval-template-authoring-canvas-inspector.spec.ts's
        // P1-B/P2(b) fix): a real el-select `multiple` emits an ARRAY via `update:model-value`, not the
        // native single string. Gated on the `multiple` DOM attribute (fallthrough from the real
        // template binding), so every single-value select in this file is unaffected. No test in this
        // file drove a multi-select's change event before (the linear setters would have thrown on a
        // string), so no prior assertion depended on the old single-string behavior.
        const value = target.multiple ? Array.from(target.selectedOptions).map((option) => option.value) : target.value
        this.$emit('update:modelValue', value)
        this.$emit('change', value)
      },
    }, this.$slots.default?.())
  },
})

const ElOption = defineComponent({
  name: 'ElOption',
  props: { label: String, value: String, disabled: Boolean },
  render() {
    return h('option', { value: this.value, disabled: this.disabled }, this.label)
  },
})

const ElCheckbox = defineComponent({
  name: 'ElCheckbox',
  inheritAttrs: false,
  props: { modelValue: Boolean, disabled: Boolean },
  emits: ['update:modelValue'],
  render() {
    return h('label', [
      h('input', {
        type: 'checkbox',
        checked: this.modelValue,
        disabled: this.disabled,
        'data-testid': (this.$attrs as any)?.['data-testid'],
        onChange: (event: Event) => this.$emit('update:modelValue', (event.target as HTMLInputElement).checked),
      }),
      this.$slots.default?.(),
    ])
  },
})

// P3-B (docs/development/approval-lock6-requester-global-policy-20260817.md §1 L6-A) — the
// dedup-tier control uses <el-radio-group>/<el-radio>, previously unused (and unstubbed) anywhere
// in this authoring view. Mirrors real Element Plus's provide/inject wiring closely enough for
// tests: the group provides its modelValue + updater, each radio reads/writes through it.
const RADIO_GROUP_KEY: InjectionKey<{
  modelValue: () => unknown
  update: (value: unknown) => void
  disabled: () => boolean
}> = Symbol('RadioGroup')

const ElRadioGroup = defineComponent({
  name: 'ElRadioGroup',
  inheritAttrs: false,
  props: { modelValue: [String, Number, Boolean], disabled: Boolean },
  emits: ['update:modelValue'],
  setup(props, { emit, attrs, slots }) {
    provide(RADIO_GROUP_KEY, {
      modelValue: () => props.modelValue,
      update: (value: unknown) => emit('update:modelValue', value),
      disabled: () => Boolean(props.disabled),
    })
    return () => h('div', {
      'data-testid': (attrs as any)?.['data-testid'],
      role: 'radiogroup',
    }, slots.default?.())
  },
})

const ElRadio = defineComponent({
  name: 'ElRadio',
  inheritAttrs: false,
  props: { value: [String, Number, Boolean], disabled: Boolean },
  setup(props, { attrs, slots }) {
    const group = inject(RADIO_GROUP_KEY, null)
    return () => h('label', [
      h('input', {
        type: 'radio',
        checked: group ? group.modelValue() === props.value : false,
        disabled: Boolean(props.disabled) || Boolean(group?.disabled()),
        'data-testid': (attrs as any)?.['data-testid'],
        onChange: () => group?.update(props.value),
      }),
      slots.default?.(),
    ])
  },
})

const ElTable = defineComponent({
  name: 'ElTable',
  props: { data: Array },
  render() {
    return h('div', {
      'data-testid': (this.$attrs as any)?.['data-testid'],
    }, this.$slots.default?.())
  },
})

const ElTableColumn = defineComponent({
  name: 'ElTableColumn',
  props: { label: String },
  render() {
    return h('div')
  },
})

const passthrough = (name: string, tag = 'div') => defineComponent({
  name,
  render() {
    return h(tag, {
      'data-testid': (this.$attrs as any)?.['data-testid'],
    }, this.$slots.default?.())
  },
})

const ElAlert = defineComponent({
  name: 'ElAlert',
  props: { title: String, description: String },
  render() {
    return h('div', {
      'data-testid': (this.$attrs as any)?.['data-testid'],
    }, [
      h('strong', this.title),
      this.description ? h('p', this.description) : null,
      this.$slots.default?.(),
    ])
  },
})

// B2-03: publish pre-flight checklist dialog. Mirrors the real component's v-model visibility gate
// (only rendered while `modelValue` is true) so tests can assert the dialog opens/closes.
const ElDialog = defineComponent({
  name: 'ElDialog',
  props: { modelValue: Boolean, title: String, width: String },
  emits: ['update:modelValue'],
  render() {
    if (!this.modelValue) return null
    return h('div', {
      'data-testid': (this.$attrs as any)?.['data-testid'],
    }, [this.$slots.default?.(), this.$slots.footer?.()])
  },
})

function installStubs(app: VueApp<Element>) {
  app.directive('loading', {})
  app.component('ElButton', ElButton)
  app.component('ElInput', ElInput)
  app.component('ElInputNumber', ElInputNumber)
  app.component('ElSelect', ElSelect)
  app.component('ElOption', ElOption)
  app.component('ElCheckbox', ElCheckbox)
  app.component('ElRadioGroup', ElRadioGroup)
  app.component('ElRadio', ElRadio)
  app.component('ElAlert', ElAlert)
  app.component('ElDialog', ElDialog)
  app.component('ElTable', ElTable)
  app.component('ElTableColumn', ElTableColumn)
  app.component('ElCard', passthrough('ElCard', 'section'))
  app.component('ElForm', passthrough('ElForm', 'form'))
  app.component('ElFormItem', passthrough('ElFormItem', 'label'))
  app.component('ElIcon', passthrough('ElIcon', 'span'))
  app.component('ElCollapse', passthrough('ElCollapse'))
  app.component('ElCollapseItem', passthrough('ElCollapseItem'))
}

function buildTemplate(overrides: Partial<ApprovalTemplateDetailDTO> = {}): ApprovalTemplateDetailDTO {
  return {
    id: 'tpl_1',
    key: 'expense',
    name: '费用审批',
    description: null,
    category: null,
    visibilityScope: { type: 'all', ids: [] },
    slaHours: null,
    status: 'draft',
    activeVersionId: null,
    latestVersionId: 'ver_1',
    createdAt: '2026-06-04T00:00:00Z',
    updatedAt: '2026-06-04T00:00:00Z',
    formSchema: {
      fields: [
        { id: 'amount', type: 'number', label: '金额', required: true },
        {
          id: 'reviewer',
          type: 'user',
          label: '审批人',
          required: true,
        },
      ],
    },
    approvalGraph: {
      nodes: [
        { key: 'start', type: 'start', name: '发起', config: {} },
        {
          key: 'approval_1',
          type: 'approval',
          name: '审批人 1',
          config: {
            assigneeSources: [{ kind: 'form_field_user', fieldId: 'reviewer' }],
            approvalMode: 'single',
            emptyAssigneePolicy: 'error',
          },
        },
        { key: 'end', type: 'end', name: '结束', config: {} },
      ],
      edges: [
        { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
        { key: 'edge-approval_1-end', source: 'approval_1', target: 'end' },
      ],
    },
    ...overrides,
  }
}

function buildVisibilityTemplate(): ApprovalTemplateDetailDTO {
  return buildTemplate({
    formSchema: {
      fields: [
        { id: 'amount', type: 'number', label: '金额', required: true },
        {
          id: 'note',
          type: 'text',
          label: '备注',
          visibilityRule: { fieldId: 'amount', operator: 'notEmpty' },
        },
        { id: 'reviewer', type: 'user', label: '审批人', required: true },
      ],
    },
  })
}

let container: HTMLDivElement | null = null
let app: VueApp<Element> | null = null
let scrollIntoViewSpy: ReturnType<typeof vi.fn>
let scrolledElements: HTMLElement[] = []
const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')

async function mountView() {
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp(TemplateAuthoringView)
  installStubs(app)
  app.mount(container)
  await nextTick()
  await Promise.resolve()
  // One extra microtask hop: the server-faithful getTemplate seam (round 4) awaits the spy before
  // aligning the id, so template hydration lands one tick later than the bare-spy shape the
  // original waits were tuned to.
  await Promise.resolve()
  await nextTick()
}

async function flushUi() {
  for (let i = 0; i < 6; i += 1) {
    await nextTick()
    await Promise.resolve()
  }
}

function setInput(testId: string, value: string) {
  const input = container!.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement
  input.value = value
  input.dispatchEvent(new Event('input'))
}

// W1-1a gate r2 (P2-1 / P2-2) — the directory seam for the typed fallback pickers.
// `useApprovalDirectory` is NOT mocked in this file, so its loaders reach the real `apiFetch` and
// then the global `fetch`. `searchUsers` REPLACES the shared user list only on a successful
// response; a failed fetch leaves the list untouched, so a "a search dropped the chip" pin would
// pass against nothing. These helpers stub `fetch` and route by URL: the users page is served
// verbatim, the roles list only when a test asks for it, and every other directory loader gets a
// non-ok response, so a late mount-time load cannot replace a list under the test. The response is
// the minimal ok/status/json shape (as in approvalTemplateCenterCategory.spec.ts). The shared
// afterEach of the view suite undoes the stub.
// W1-1a gate r2 P3-1 — the transfer hint, restated verbatim (Lock-4 L4:130-132: 空审批人策略 applies
// only if the node then has no assignee at all).
const W11A_SAME_PERSON_TRANSFER_HINT_TEXT =
  '若发起人没有直属上级/部门负责人（或该负责人就是发起人本人），本节点不会生成这位审批人；若本节点因此没有任何审批人，按「空审批人策略」处理，不会退回由发起人本人审批。'

const DIRECTORY_USERS_PATH = '/api/approval-templates/directory/users'
function stubDirectoryFetch(options: {
  users: Array<{ id: string; name: string; email: string }>
  roles?: Array<{ id: string; name: string }>
}) {
  const fetchSpy = vi.fn(async (input: unknown) => {
    const url = String(input)
    if (url.includes(DIRECTORY_USERS_PATH)) {
      return { ok: true, status: 200, json: async () => ({ users: options.users }) }
    }
    if (options.roles && /\/api\/approval-templates\/directory\/roles(?:\?|$)/.test(url)) {
      return { ok: true, status: 200, json: async () => ({ roles: options.roles }) }
    }
    return { ok: false, status: 503, json: async () => null }
  })
  vi.stubGlobal('fetch', fetchSpy)
  return fetchSpy
}

function directoryUserSearchCount(fetchSpy: ReturnType<typeof stubDirectoryFetch>): number {
  return fetchSpy.mock.calls.filter(([input]) => String(input).includes(DIRECTORY_USERS_PATH)).length
}

// Opening a real el-select dropdown emits `visible-change(true)`, which the view's pickers answer with
// `onUserSearch('')`. The ElSelect stub above does not declare that event, so the view's listener falls
// through to the native <select> as a DOM listener of the same name; dispatching it runs the view's own
// handler (the Event object is truthy). The fetch spy's call count is the positive control that it did.
function openUserPicker(select: HTMLSelectElement): void {
  select.dispatchEvent(new Event('visible-change'))
}

/** Text of the picker's `<option value=…>`, or null when the picker has no option for that value. */
function optionText(select: HTMLSelectElement, value: string): string | null {
  const option = Array.from(select.options).find((candidate) => candidate.value === value)
  return option ? option.textContent : null
}

/** Pick exactly `values` in a `multiple` stub select (the stub emits the selected values as an array). */
function pickOptions(select: HTMLSelectElement, values: string[]): void {
  for (const option of Array.from(select.options)) option.selected = values.includes(option.value)
  select.dispatchEvent(new Event('change'))
}

// P1-A0 — typed basic-info issue model (master §4 UI-0; Lock-0 L0-3 typed-issue-record delta,
// basic-info-step scope only). `validateTemplateBasicInfo` is a NEW typed extraction of the SAME
// five checks `validateTemplateFormFields` has always run first; these pin (a) the typed shape and
// derivable count, and (b) that the extraction did not change the combined string-validator output
// — order, text, and set all byte-identical to before this slice.
describe('validateTemplateBasicInfo (P1-A0 typed issue model)', () => {
  it('positive control: a fully valid basic-info draft yields zero typed issues', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'travel'
    draft.name = '出差审批'

    const issues = validateTemplateBasicInfo(draft, null)

    expect(issues).toEqual([])
  })

  it('returns one typed {code, message, severity, target} issue per missing required field, in the SAME order as the string validator', () => {
    const draft = createEmptyTemplateDraft()
    // key/name left blank on purpose; visibilityType defaults to 'all' (no id requirement);
    // slaHoursText defaults to '' (unset, not invalid) — only key/name should fire here.

    const issues = validateTemplateBasicInfo(draft, null)

    expect(issues).toEqual([
      { code: 'key', message: '模板 Key 必填', severity: 'error', target: { kind: 'field', key: 'key' } },
      { code: 'name', message: '模板名称必填', severity: 'error', target: { kind: 'field', key: 'name' } },
    ])
  })

  // Documentation pin, not a discriminating mutation guard: `severity` is a declared-but-currently-
  // single-valued field (see the `AuthoringValidationSeverity` doc comment in templateAuthoring.ts)
  // — every existing basic-info rule is a hard "must fix", so this can only ever observe 'error'
  // today. It exists so a future PR that adds a real 'warning' rule updates this assertion
  // deliberately instead of silently drifting past it; it does NOT prove a severity taxonomy is
  // exercised yet, and a hardcoded `severity: 'error'` in the implementation would still pass it.
  it('every basic-info issue is severity "error" today (declared-but-single-valued field; see comment)', () => {
    const draft = createEmptyTemplateDraft()
    draft.slaHoursText = 'abc'

    const issues = validateTemplateBasicInfo(draft, 'unsupported-x')

    expect(issues.length).toBeGreaterThan(0)
    expect(issues.every((issue) => issue.severity === 'error')).toBe(true)
  })

  it('attributes unsupportedReason to the basic-info section (mirrors the existing firstInvalidAuthoringSection routing, not a new classification)', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'travel'
    draft.name = '出差审批'

    const issues = validateTemplateBasicInfo(draft, '该模板包含当前 MVP 不支持编辑的结构')

    expect(issues).toEqual([{
      code: 'unsupported',
      message: '该模板包含当前 MVP 不支持编辑的结构',
      severity: 'error',
      target: { kind: 'section', key: 'basic' },
    }])
  })

  it('typed issue count derivation: N basic-info problems → N-length array, for 0/1/several — never a hand-maintained number', () => {
    const zero = createEmptyTemplateDraft()
    zero.key = 'travel'
    zero.name = '出差审批'
    expect(validateTemplateBasicInfo(zero, null)).toHaveLength(0)

    const one = createEmptyTemplateDraft()
    one.key = 'travel'
    one.name = '出差审批'
    one.slaHoursText = 'abc'
    expect(validateTemplateBasicInfo(one, null)).toHaveLength(1)

    const several = createEmptyTemplateDraft()
    several.slaHoursText = 'abc'
    several.visibilityType = 'dept'
    // key/name left blank + bad SLA + unresolved visibility scope = 4 issues.
    expect(validateTemplateBasicInfo(several, null)).toHaveLength(4)
  })

  it('does NOT change the combined string-validator output: same messages, same order, for a multi-failure draft (regression pin for the extraction)', () => {
    const draft = createEmptyTemplateDraft()
    draft.visibilityType = 'dept'
    draft.slaHoursText = 'abc'
    // key/name left blank.
    draft.fields = [] // avoid unrelated form-field errors interleaving with the basic-info block

    const errors = validateTemplateFormFields(draft, '结构不受支持', null)

    expect(errors).toEqual([
      '结构不受支持',
      '模板 Key 必填',
      '模板名称必填',
      '非全员可见范围至少需要一个 id',
      'SLA 必须是正整数小时或留空',
    ])
  })

  it('does NOT change the combined string-validator output when a REAL field error interleaves with basic-info issues (the extraction boundary the fields=[] fixture above cannot exercise)', () => {
    const draft = createEmptyTemplateDraft()
    draft.name = '出差审批' // key still blank; name filled — asserts partial basic-info failure too
    draft.fields[0].label = '' // triggers a genuine per-field error from the untouched downstream loop

    const errors = validateTemplateFormFields(draft, null, null)

    // Basic-info issues (from validateTemplateBasicInfo) must still precede the field-loop error,
    // in the same relative order as before this extraction — this is the boundary a reordering bug
    // in the split would live at, which the all-blank/fields=[] fixture above cannot see.
    expect(errors).toEqual([
      '模板 Key 必填',
      '第 1 个字段的名称必填',
    ])
  })
})

describe('approval template authoring helpers', () => {
  it('preserves visibilityRule metadata while rebuilding supported fields', () => {
    const template = buildVisibilityTemplate()
    const draft = draftFromTemplate(template)
    draft.fields[0].label = '报销金额'

    const schema = buildFormSchema(draft)

    expect(schema.fields[1]?.visibilityRule).toEqual({ fieldId: 'amount', operator: 'notEmpty' })
    expect(schema.fields[0]?.label).toBe('报销金额')
  })

  it('G-1: load-PRESERVES a complex (parallel) graph instead of flattening — graph read-only, save-able, byte-identical round-trip', () => {
    // Behaviour CHANGED at G-1: cc/condition/parallel are no longer "unsupported" (which blocked
    // save). They are load-preserved verbatim — the graph renders read-only, the form stays
    // editable, and save re-emits the SAME graph (no flatten). See the dedicated round-trip suite
    // in approval-template-authoring-graph-preserve.test.ts.
    const template = buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          { key: 'fork', type: 'parallel', name: '并行', config: { branches: ['a', 'b'], joinMode: 'all', joinNodeKey: 'join' } },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'edge-start-fork', source: 'start', target: 'fork' },
          { key: 'edge-fork-end', source: 'fork', target: 'end' },
        ],
      },
    })

    // no longer unsupported (save NOT blocked) — but the graph is flagged read-only.
    expect(unsupportedTemplateAuthoringReason(template)).toBeNull()
    expect(graphReadOnlyReason(template)).not.toBeNull()
    // anti-flatten: save re-emits the parallel graph byte-identical, never the linear projection.
    const rebuilt = buildApprovalGraph(draftFromTemplate(template))
    expect(rebuilt).toEqual(template.approvalGraph)
    expect(rebuilt.nodes.some((node) => node.type === 'parallel')).toBe(true)
  })

  it('authors + round-trips fieldPermissions on a linear node (T1-4 — no longer fail-closed)', () => {
    // T1-4: the linear editor now AUTHORS node-level field permissions, so a linear approval node
    // carrying `fieldPermissions` is supported (not read-only) and its hidden/readonly config
    // round-trips through hydrate→build unchanged (never flattened).
    const template = buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          {
            key: 'approval_1',
            type: 'approval',
            name: '审批人 1',
            config: {
              assigneeSources: [{ kind: 'form_field_user', fieldId: 'reviewer' }],
              approvalMode: 'single',
              emptyAssigneePolicy: 'error',
              fieldPermissions: [{ fieldId: 'amount', access: 'hidden' }],
            } as never,
          },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
          { key: 'edge-approval_1-end', source: 'approval_1', target: 'end' },
        ],
      },
    })

    expect(unsupportedTemplateAuthoringReason(template)).toBeNull()
    const rebuilt = buildApprovalGraph(draftFromTemplate(template))
    const node = rebuilt.nodes.find((candidate) => candidate.key === 'approval_1')!
    expect((node.config as ApprovalNodeConfig).fieldPermissions).toEqual([{ fieldId: 'amount', access: 'hidden' }])
  })

  it('blocks existing attachment fields because the MVP has no upload runtime', () => {
    const reason = unsupportedTemplateAuthoringReason(buildTemplate({
      formSchema: {
        fields: [
          { id: 'file', type: 'attachment', label: '附件' },
        ],
      },
    }))

    expect(reason).toContain('暂不支持编辑的字段类型')
  })

  it('keeps raw field and node identifiers out of author-facing refusal and validation messages', () => {
    const fieldReason = unsupportedTemplateAuthoringReason(buildTemplate({
      formSchema: { fields: [{ id: 'secret_field_identifier', type: 'signature' as any, label: '' }] },
    }))
    expect(fieldReason).toContain('未命名字段')
    expect(fieldReason).not.toContain('secret_field_identifier')

    const nodeReason = unsupportedTemplateAuthoringReason(buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'secret_node_identifier', type: 'unsupported' as any, name: '', config: {} },
        ],
        edges: [],
      },
    }))
    expect(nodeReason).toContain('未命名节点')
    expect(nodeReason).not.toContain('secret_node_identifier')

    const draft = createEmptyTemplateDraft()
    draft.key = 'identifier-hygiene'
    draft.name = '标识卫生'
    draft.fields[0].id = 'secret_validation_identifier'
    draft.fields[0].label = ''
    const validationText = validateTemplateDraft(draft).join(' ')
    expect(validationText).toContain('第 1 个字段的名称必填')
    expect(validationText).not.toContain('secret_validation_identifier')
  })

  it('validates duplicate field ids, select options, and form-field-user sources', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'bad'
    draft.name = '坏模板'
    draft.fields = [
      { ...draft.fields[0], id: 'dup', label: '字段 A', type: 'select', optionsText: '' },
      { ...draft.fields[0], localId: 'field_2', id: 'dup', label: '字段 B', type: 'text' },
    ]
    draft.steps[0].sourceKind = 'form_field_user'
    draft.steps[0].fieldId = 'missing_user_field'

    const errors = validateTemplateDraft(draft)

    expect(errors).toContain('字段 id 不能重复')
    expect(errors.some((error) => error.includes('需要至少一个选项'))).toBe(true)
    expect(errors.some((error) => error.includes('表单用户字段无效'))).toBe(true)
  })

  it('emits an editable visibility rule (eq / in / isEmpty) from the draft', () => {
    const draft = createEmptyTemplateDraft()
    draft.fields = [
      { ...draft.fields[0], id: 'kind', label: '类型', type: 'select', optionsText: 'A:a\nB:b' },
      { ...draft.fields[0], localId: 'field_2', id: 'reason', label: '原因', type: 'text',
        visibility: { dependsOnFieldId: 'kind', operator: 'eq', valueText: 'a' } },
    ]
    expect(buildFormSchema(draft).fields[1]?.visibilityRule).toEqual({ fieldId: 'kind', operator: 'eq', value: 'a' })

    draft.fields[1].visibility = { dependsOnFieldId: 'kind', operator: 'in', valueText: 'a\nb\n' }
    expect(buildFormSchema(draft).fields[1]?.visibilityRule).toEqual({ fieldId: 'kind', operator: 'in', values: ['a', 'b'] })

    draft.fields[1].visibility = { dependsOnFieldId: 'kind', operator: 'isEmpty', valueText: 'ignored' }
    expect(buildFormSchema(draft).fields[1]?.visibilityRule).toEqual({ fieldId: 'kind', operator: 'isEmpty' })
  })

  it('is authoritative: clearing the rule removes it instead of leaking the original', () => {
    const draft = draftFromTemplate(buildVisibilityTemplate())
    expect(draft.fields[1].visibility.dependsOnFieldId).toBe('amount')
    draft.fields[1].visibility = { dependsOnFieldId: '', operator: 'eq', valueText: '' }
    expect(buildFormSchema(draft).fields[1]?.visibilityRule).toBeUndefined()
  })

  it('mirrors the server visibility reject-set (existing / self / in-empty / cycle)', () => {
    const base = () => {
      const draft = createEmptyTemplateDraft()
      draft.key = 'k'
      draft.name = 'n'
      draft.fields = [
        { ...draft.fields[0], id: 'a', label: 'A', type: 'text' },
        { ...draft.fields[0], localId: 'field_2', id: 'b', label: 'B', type: 'text' },
      ]
      return draft
    }

    const missing = base()
    missing.fields[1].visibility = { dependsOnFieldId: 'nope', operator: 'eq', valueText: 'x' }
    expect(validateTemplateDraft(missing).some((e) => e.includes('显隐依赖字段不存在'))).toBe(true)

    const self = base()
    self.fields[1].visibility = { dependsOnFieldId: 'b', operator: 'eq', valueText: 'x' }
    expect(validateTemplateDraft(self).some((e) => e.includes('不能依赖自身'))).toBe(true)

    const inEmpty = base()
    inEmpty.fields[1].visibility = { dependsOnFieldId: 'a', operator: 'in', valueText: '  \n ' }
    expect(validateTemplateDraft(inEmpty).some((e) => e.includes('需要至少一个值'))).toBe(true)

    const cycle = base()
    cycle.fields[0].visibility = { dependsOnFieldId: 'b', operator: 'eq', valueText: 'x' }
    cycle.fields[1].visibility = { dependsOnFieldId: 'a', operator: 'eq', valueText: 'y' }
    expect(validateTemplateDraft(cycle).some((e) => e.includes('循环依赖'))).toBe(true)

    const valid = base()
    valid.fields[1].visibility = { dependsOnFieldId: 'a', operator: 'eq', valueText: 'x' }
    expect(validateTemplateDraft(valid).some((e) => e.includes('显隐'))).toBe(false)
  })

  it('builds a create payload with C1 assigneeSources and a deterministic linear graph', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'leave'
    draft.name = '请假审批'
    draft.fields[0].id = 'reviewer'
    draft.fields[0].label = '审批人'
    draft.fields[0].type = 'user'
    draft.steps[0].sourceKind = 'form_field_user'
    draft.steps[0].fieldId = 'reviewer'

    const payload = buildCreateTemplatePayload(draft)

    expect(payload.approvalGraph.nodes.map((node) => node.key)).toEqual(['start', 'approval_1', 'end'])
    expect((payload.approvalGraph.nodes[1]?.config as any).assigneeSources).toEqual([
      { kind: 'form_field_user', fieldId: 'reviewer' },
    ])
  })

  // P1-A0 publish-payload-shape pin — basic-info fields never travel through `publishTemplate`
  // (which sends only `{ policy }`, see `approval-template-authoring-policy-carrier.test.ts`); they
  // serialize through `buildCreateTemplatePayload`/`buildUpdateTemplatePayload` (`templateAuthoring.ts`)
  // at save time. This slice touches no basic-info persistence code — this pin exists to prove that
  // stays true. A mutation renaming/dropping/reshaping a basic-info payload key reds either
  // assertion below. NOTE for future authors: the `Object.keys(...).sort()` assertion is a full
  // shape pin, so it also reds on a legitimate ADDITIVE key from an unrelated later slice (e.g. a
  // new top-level payload field) — that is expected; update the expected key list rather than
  // assume this test caught a regression.
  //
  // Correction (remedy round 3, gate 2 P3-3): the two builders are NOT "an identical function" —
  // since approval-form-ux-slice1 §1.2, `buildUpdateTemplatePayload` is `buildCreateTemplatePayload`
  // with `key` destructured off (`templateAuthoring.ts:2573-2574`). The two pins below are
  // therefore separate tests: the CREATE pin (full shape, key included) and the UPDATE pin (full
  // shape, key absent) — the update pin is a full-shape assertion, not only the key-absence check
  // that existed before this round (a mutation that added an unrelated field to the update payload,
  // e.g. `category` staying an extra un-omitted field, previously reds nothing here).
  it('P1-A0: pins the exact basic-info shape of the CREATE payload (no key renamed, dropped, or reshaped)', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'travel'
    draft.name = '出差审批'
    draft.category = '差旅'
    draft.description = '跨部门出差需要审批'
    draft.slaHoursText = '24'
    draft.visibilityType = 'dept'
    draft.visibilityIdsText = 'dept_a, dept_b'

    const payload = buildCreateTemplatePayload(draft)

    expect(Object.keys(payload).sort()).toEqual([
      'approvalGraph',
      'category',
      'description',
      'formSchema',
      'key',
      'name',
      'slaHours',
      'visibilityScope',
    ])
    expect({
      key: payload.key,
      name: payload.name,
      category: payload.category,
      description: payload.description,
      slaHours: payload.slaHours,
      visibilityScope: payload.visibilityScope,
    }).toEqual({
      key: 'travel',
      name: '出差审批',
      category: '差旅',
      description: '跨部门出差需要审批',
      slaHours: 24,
      visibilityScope: { type: 'dept', ids: ['dept_a', 'dept_b'] },
    })
  })

  it('P1-A0: pins the exact basic-info shape of the UPDATE payload (identical to CREATE minus key)', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'travel'
    draft.name = '出差审批'
    draft.category = '差旅'
    draft.description = '跨部门出差需要审批'
    draft.slaHoursText = '24'
    draft.visibilityType = 'dept'
    draft.visibilityIdsText = 'dept_a, dept_b'

    const payload = buildUpdateTemplatePayload(draft)

    expect(Object.keys(payload).sort()).toEqual([
      'approvalGraph',
      'category',
      'description',
      'formSchema',
      'name',
      'slaHours',
      'visibilityScope',
    ])
    expect(Object.prototype.hasOwnProperty.call(payload, 'key')).toBe(false)
    expect({
      name: payload.name,
      category: payload.category,
      description: payload.description,
      slaHours: payload.slaHours,
      visibilityScope: payload.visibilityScope,
    }).toEqual({
      name: '出差审批',
      category: '差旅',
      description: '跨部门出差需要审批',
      slaHours: 24,
      visibilityScope: { type: 'dept', ids: ['dept_a', 'dept_b'] },
    })
  })

  it('round-trips a direct_manager assignee source (save emits {kind} + hydrate restores sourceKind)', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'mgr'
    draft.name = '经理审批'
    draft.steps[0].sourceKind = 'direct_manager'

    const payload = buildCreateTemplatePayload(draft)
    expect((payload.approvalGraph.nodes[1]?.config as any).assigneeSources).toEqual([{ kind: 'direct_manager' }])

    const rehydrated = draftFromTemplate(buildTemplate({ approvalGraph: payload.approvalGraph }))
    expect(rehydrated.steps[0].sourceKind).toBe('direct_manager')
  })

  it('round-trips a dept_head assignee source (save emits {kind} + hydrate restores sourceKind)', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'dh'
    draft.name = '部门主管审批'
    draft.steps[0].sourceKind = 'dept_head'

    const payload = buildCreateTemplatePayload(draft)
    expect((payload.approvalGraph.nodes[1]?.config as any).assigneeSources).toEqual([{ kind: 'dept_head' }])

    const rehydrated = draftFromTemplate(buildTemplate({ approvalGraph: payload.approvalGraph }))
    expect(rehydrated.steps[0].sourceKind).toBe('dept_head')
  })

  it('round-trips a continuous_managers source incl. levels (save emits {kind, levels}; levels survives the real wire)', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'cm'
    draft.name = '多级上级审批'
    draft.steps[0].sourceKind = 'continuous_managers'
    draft.steps[0].levels = 3

    const payload = buildCreateTemplatePayload(draft)
    expect((payload.approvalGraph.nodes[1]?.config as any).assigneeSources).toEqual([{ kind: 'continuous_managers', levels: 3 }])

    // wire-vs-fixture trap: assert `levels` survives the real serialize→parse, not a hand-built chip.
    const rehydrated = draftFromTemplate(buildTemplate({ approvalGraph: payload.approvalGraph }))
    expect(rehydrated.steps[0].sourceKind).toBe('continuous_managers')
    expect(rehydrated.steps[0].levels).toBe(3)
  })

  it('Lock-1 §K4: round-trips a continuous_dept_heads source incl. levels (save emits {kind, levels}; levels survives the real wire) — the linear editor accepted-kind list mirror site', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'dh'
    draft.name = '连续多级部门负责人审批'
    draft.steps[0].sourceKind = 'continuous_dept_heads'
    draft.steps[0].levels = 2

    const payload = buildCreateTemplatePayload(draft)
    expect((payload.approvalGraph.nodes[1]?.config as any).assigneeSources).toEqual([{ kind: 'continuous_dept_heads', levels: 2 }])

    // wire-vs-fixture trap: assert `levels` survives the real serialize→parse, not a hand-built chip.
    const rehydrated = draftFromTemplate(buildTemplate({ approvalGraph: payload.approvalGraph }))
    expect(rehydrated.steps[0].sourceKind).toBe('continuous_dept_heads')
    expect(rehydrated.steps[0].levels).toBe(2)
    // And the rebuilt graph is byte-identical to the first emit (no hydrate flatten).
    expect(buildCreateTemplatePayload(rehydrated).approvalGraph.nodes[1]?.config).toEqual(
      payload.approvalGraph.nodes[1]?.config,
    )
  })

  it('Lock-1 §K1: round-trips a user_group source incl. groupIds (save emits {kind, groupIds}; the array survives the real wire) — the linear editor accepted-kind list mirror site', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'ug'
    draft.name = '用户组审批'
    draft.steps[0].sourceKind = 'user_group'
    draft.steps[0].groupIds = ['grp-1', 'grp-2']

    const payload = buildCreateTemplatePayload(draft)
    expect((payload.approvalGraph.nodes[1]?.config as any).assigneeSources).toEqual([{ kind: 'user_group', groupIds: ['grp-1', 'grp-2'] }])

    // wire-vs-fixture trap: assert `groupIds` survives the real serialize→parse, not a hand-built chip.
    const rehydrated = draftFromTemplate(buildTemplate({ approvalGraph: payload.approvalGraph }))
    expect(rehydrated.steps[0].sourceKind).toBe('user_group')
    expect(rehydrated.steps[0].groupIds).toEqual(['grp-1', 'grp-2'])
    // And the rebuilt graph is byte-identical to the first emit (no hydrate flatten).
    expect(buildCreateTemplatePayload(rehydrated).approvalGraph.nodes[1]?.config).toEqual(
      payload.approvalGraph.nodes[1]?.config,
    )
  })

  it('round-trips a manager_at_level source incl. level (save emits {kind, level}; level survives the real wire)', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'mal'
    draft.name = '逐级上级审批'
    draft.steps[0].sourceKind = 'manager_at_level'
    draft.steps[0].level = 2

    const payload = buildCreateTemplatePayload(draft)
    expect((payload.approvalGraph.nodes[1]?.config as any).assigneeSources).toEqual([{ kind: 'manager_at_level', level: 2 }])

    // wire-vs-fixture trap: assert `level` survives the real serialize→parse, not a hand-built chip.
    const rehydrated = draftFromTemplate(buildTemplate({ approvalGraph: payload.approvalGraph }))
    expect(rehydrated.steps[0].sourceKind).toBe('manager_at_level')
    expect(rehydrated.steps[0].level).toBe(2)
  })

  it('Lock-1 §K5-b: round-trips a dept_head_at_level source incl. level (save emits {kind, level}; level survives the real wire) — the linear editor accepted-kind list mirror site', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'dhal'
    draft.name = '指定层级部门负责人审批'
    draft.steps[0].sourceKind = 'dept_head_at_level'
    draft.steps[0].level = 2

    const payload = buildCreateTemplatePayload(draft)
    expect((payload.approvalGraph.nodes[1]?.config as any).assigneeSources).toEqual([{ kind: 'dept_head_at_level', level: 2 }])

    // wire-vs-fixture trap: assert `level` survives the real serialize→parse, not a hand-built chip.
    const rehydrated = draftFromTemplate(buildTemplate({ approvalGraph: payload.approvalGraph }))
    expect(rehydrated.steps[0].sourceKind).toBe('dept_head_at_level')
    expect(rehydrated.steps[0].level).toBe(2)
    // And the rebuilt graph is byte-identical to the first emit (no hydrate flatten).
    expect(buildCreateTemplatePayload(rehydrated).approvalGraph.nodes[1]?.config).toEqual(
      payload.approvalGraph.nodes[1]?.config,
    )
  })

  it('Lock-2 §L2-C: round-trips a form_field_user_manager source incl. fieldId + level (save emits {kind, fieldId, level}; both survive the real wire) — the linear editor accepted-kind list mirror site', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'ffum'
    draft.name = '表单内联系人上级审批'
    draft.fields[0].id = 'contact'
    draft.fields[0].type = 'user'
    draft.fields[0].label = '联系人'
    draft.fields[0].required = true
    draft.steps[0].sourceKind = 'form_field_user_manager'
    draft.steps[0].fieldId = 'contact'
    draft.steps[0].level = 2

    const payload = buildCreateTemplatePayload(draft)
    expect((payload.approvalGraph.nodes[1]?.config as any).assigneeSources).toEqual([{ kind: 'form_field_user_manager', fieldId: 'contact', level: 2 }])

    // wire-vs-fixture trap: assert fieldId AND level survive the real serialize→parse.
    const rehydrated = draftFromTemplate(buildTemplate({ approvalGraph: payload.approvalGraph }))
    expect(rehydrated.steps[0].sourceKind).toBe('form_field_user_manager')
    expect(rehydrated.steps[0].fieldId).toBe('contact')
    expect(rehydrated.steps[0].level).toBe(2)
    // And the rebuilt graph is byte-identical to the first emit (no hydrate flatten).
    expect(buildCreateTemplatePayload(rehydrated).approvalGraph.nodes[1]?.config).toEqual(
      payload.approvalGraph.nodes[1]?.config,
    )
  })

  it('Lock-2 §L2-C: round-trips a form_field_user_dept_head source incl. fieldId + level (pointer-distinct kind, same draft shape)', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'ffudh'
    draft.name = '表单内联系人部门负责人审批'
    draft.fields[0].id = 'contact'
    draft.fields[0].type = 'user'
    draft.fields[0].label = '联系人'
    draft.fields[0].required = true
    draft.steps[0].sourceKind = 'form_field_user_dept_head'
    draft.steps[0].fieldId = 'contact'
    draft.steps[0].level = 1

    const payload = buildCreateTemplatePayload(draft)
    expect((payload.approvalGraph.nodes[1]?.config as any).assigneeSources).toEqual([{ kind: 'form_field_user_dept_head', fieldId: 'contact', level: 1 }])
    const rehydrated = draftFromTemplate(buildTemplate({ approvalGraph: payload.approvalGraph }))
    expect(rehydrated.steps[0].sourceKind).toBe('form_field_user_dept_head')
    expect(rehydrated.steps[0].fieldId).toBe('contact')
    expect(rehydrated.steps[0].level).toBe(1)
    expect(buildCreateTemplatePayload(rehydrated).approvalGraph.nodes[1]?.config).toEqual(
      payload.approvalGraph.nodes[1]?.config,
    )
  })

  it('Lock-1 §K3: round-trips a prior_node_approver source (localId reference → the referenced step CURRENT positional key on save; the stored key re-resolves to the SAME step) — the linear editor accepted-kind list mirror site', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'k3'
    draft.name = '节点审批人审批'
    draft.steps[0].name = '一审'
    const second = createEmptyStepDraft(2)
    second.sourceKind = 'prior_node_approver'
    second.priorStepLocalId = draft.steps[0].localId
    draft.steps.push(second)

    const payload = buildCreateTemplatePayload(draft)
    expect((payload.approvalGraph.nodes[2]?.config as any).assigneeSources).toEqual([{ kind: 'prior_node_approver', nodeKey: 'approval_1' }])

    // wire-vs-fixture trap: the stored nodeKey survives the real serialize→parse and re-resolves
    // to the FIRST step's fresh localId (a localId is session-scoped, so hydrate must re-derive
    // the reference from the stored key + ordered chain, not carry the old localId).
    const rehydrated = draftFromTemplate(buildTemplate({ approvalGraph: payload.approvalGraph }))
    expect(rehydrated.steps[1].sourceKind).toBe('prior_node_approver')
    expect(rehydrated.steps[1].priorStepLocalId).toBe(rehydrated.steps[0].localId)
    // And the rebuilt graph is byte-identical to the first emit (no hydrate flatten).
    expect(buildCreateTemplatePayload(rehydrated).approvalGraph.nodes[2]?.config).toEqual(
      payload.approvalGraph.nodes[2]?.config,
    )
  })

  it('Lock-1 §K3 retarget-safety: inserting a step ABOVE the referenced step re-emits the reference at the step NEW positional key — the reference follows the STEP, never the stale key', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'k3-retarget'
    draft.name = '节点审批人审批'
    draft.steps[0].name = '一审'
    const second = createEmptyStepDraft(2)
    second.sourceKind = 'prior_node_approver'
    second.priorStepLocalId = draft.steps[0].localId
    draft.steps.push(second)
    expect((buildCreateTemplatePayload(draft).approvalGraph.nodes[2]?.config as any).assigneeSources)
      .toEqual([{ kind: 'prior_node_approver', nodeKey: 'approval_1' }])

    // Insert a NEW first step: the referenced 一审 step shifts to position 2 (key approval_2).
    // Under a raw-key carrier the reference would still say approval_1 — now the NEW step, a
    // silent wrong-approver retarget. The localId carrier re-emits the moved step's current key.
    draft.steps.unshift(createEmptyStepDraft(1))
    const shifted = buildCreateTemplatePayload(draft)
    expect((shifted.approvalGraph.nodes[3]?.config as any).assigneeSources)
      .toEqual([{ kind: 'prior_node_approver', nodeKey: 'approval_2' }])
  })

  it('Lock-1 §K1 validation: a user_group step with zero selected groups is flagged; ≥1 selected group passes (positive control)', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'ug-validate'
    draft.name = '用户组审批'
    draft.steps[0].sourceKind = 'user_group'
    draft.steps[0].groupIds = []
    expect(validateTemplateApprovalFlow(draft).some((e) => e.includes('用户组'))).toBe(true)
    draft.steps[0].groupIds = ['grp-1']
    expect(validateTemplateApprovalFlow(draft).filter((e) => e.includes('用户组'))).toEqual([])
  })

  it('Lock-1 §K3 validation: a prior_node_approver step with no chosen reference — or referencing a NON-earlier step — is flagged; a valid earlier reference passes (positive control)', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'k3-validate'
    draft.name = '节点审批人审批'
    const second = createEmptyStepDraft(2)
    second.sourceKind = 'prior_node_approver'
    draft.steps.push(second)
    // No reference chosen.
    expect(validateTemplateApprovalFlow(draft).some((e) => e.includes('节点审批人'))).toBe(true)
    // Self/later reference (its own localId — index not strictly earlier).
    second.priorStepLocalId = second.localId
    expect(validateTemplateApprovalFlow(draft).some((e) => e.includes('节点审批人'))).toBe(true)
    // Positive control: a strictly-earlier reference passes.
    second.priorStepLocalId = draft.steps[0].localId
    expect(validateTemplateApprovalFlow(draft).filter((e) => e.includes('节点审批人'))).toEqual([])
  })

  it('Lock-1 §K3 fail-closed hydrate: a LINEAR graph whose prior_node_approver references a NON-earlier node (self/dangling) opens read-only — never silently re-referenced on save', () => {
    // Self-reference (illegal — publish would reject; a hand-crafted/stale row could carry it).
    const selfRef = buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          { key: 'approval_1', type: 'approval', name: '一审', config: { assigneeSources: [{ kind: 'prior_node_approver', nodeKey: 'approval_1' }] } },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'e1', source: 'start', target: 'approval_1' },
          { key: 'e2', source: 'approval_1', target: 'end' },
        ],
      } as any,
    })
    expect(unsupportedTemplateAuthoringReason(selfRef)).not.toBeNull()
    // Positive control: the same shape referencing a genuinely EARLIER node is editable.
    const legal = buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          { key: 'approval_1', type: 'approval', name: '一审', config: { assigneeSources: [{ kind: 'requester' }] } },
          { key: 'approval_2', type: 'approval', name: '二审', config: { assigneeSources: [{ kind: 'prior_node_approver', nodeKey: 'approval_1' }] } },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'e1', source: 'start', target: 'approval_1' },
          { key: 'e2', source: 'approval_1', target: 'approval_2' },
          { key: 'e3', source: 'approval_2', target: 'end' },
        ],
      } as any,
    })
    expect(unsupportedTemplateAuthoringReason(legal)).toBeNull()
  })

  it('Lock-1 §K2: round-trips a requester_choice source incl. mode + role scope (idsText is the scope-id carrier)', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'rc'
    draft.name = '提交人自选审批'
    draft.steps[0].sourceKind = 'requester_choice'
    draft.steps[0].requesterChoiceMode = 'multi'
    draft.steps[0].requesterChoiceScopeType = 'role'
    draft.steps[0].idsText = 'role_fin, role_legal'

    const payload = buildCreateTemplatePayload(draft)
    expect((payload.approvalGraph.nodes[1]?.config as any).assigneeSources).toEqual([
      { kind: 'requester_choice', mode: 'multi', scope: { type: 'role', roleIds: ['role_fin', 'role_legal'] } },
    ])

    // wire-vs-fixture trap: mode/scope survive the real serialize→parse, not a hand-built chip.
    const rehydrated = draftFromTemplate(buildTemplate({ approvalGraph: payload.approvalGraph }))
    expect(rehydrated.steps[0].sourceKind).toBe('requester_choice')
    expect(rehydrated.steps[0].requesterChoiceMode).toBe('multi')
    expect(rehydrated.steps[0].requesterChoiceScopeType).toBe('role')
    expect(rehydrated.steps[0].idsText).toBe('role_fin, role_legal')
    // And the rebuilt graph is byte-identical to the first emit (no hydrate flatten).
    expect(buildCreateTemplatePayload(rehydrated).approvalGraph.nodes[1]?.config).toEqual(
      payload.approvalGraph.nodes[1]?.config,
    )
  })

  it('Lock-1 §K2: round-trips a members-scope requester_choice (single mode, userIds carrier)', () => {
    const draft = createEmptyTemplateDraft()
    draft.key = 'rc2'
    draft.name = '提交人自选成员'
    draft.steps[0].sourceKind = 'requester_choice'
    draft.steps[0].requesterChoiceMode = 'single'
    draft.steps[0].requesterChoiceScopeType = 'members'
    draft.steps[0].idsText = 'u_alpha'

    const payload = buildCreateTemplatePayload(draft)
    expect((payload.approvalGraph.nodes[1]?.config as any).assigneeSources).toEqual([
      { kind: 'requester_choice', mode: 'single', scope: { type: 'members', userIds: ['u_alpha'] } },
    ])
    const rehydrated = draftFromTemplate(buildTemplate({ approvalGraph: payload.approvalGraph }))
    expect(rehydrated.steps[0].requesterChoiceScopeType).toBe('members')
    expect(rehydrated.steps[0].idsText).toBe('u_alpha')
  })

  // Lane E — self-approver authoring (autoApprovalPolicy.mergeWithRequester).
  function buildAutoApprovalTemplate(
    policy: AutoApprovalPolicy,
    extraConfig: Record<string, unknown> = {},
  ): ApprovalTemplateDetailDTO {
    return buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          {
            key: 'approval_1',
            type: 'approval',
            name: '审批人 1',
            config: {
              assigneeSources: [{ kind: 'requester' }],
              approvalMode: 'single',
              emptyAssigneePolicy: 'error',
              autoApprovalPolicy: policy,
              ...extraConfig,
            },
          },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
          { key: 'edge-approval_1-end', source: 'approval_1', target: 'end' },
        ],
      },
    })
  }

  it('T1: hydrates mergeWithRequester and captures the full policy carrier', () => {
    const draft = draftFromTemplate(buildAutoApprovalTemplate({ mergeWithRequester: true }))
    expect(draft.steps[0].mergeWithRequester).toBe(true)
    expect(draft.steps[0].originalAutoApprovalPolicy).toEqual({ mergeWithRequester: true })
  })

  it('T2: round-trips merge-on through buildApprovalGraph', () => {
    const draft = draftFromTemplate(buildAutoApprovalTemplate({ mergeWithRequester: true }))
    const graph = buildApprovalGraph(draft)
    const config = graph.nodes[1]?.config as ApprovalNodeConfig
    expect(config.autoApprovalPolicy).toEqual({ mergeWithRequester: true })
  })

  it('T3: a node carrying only allowed keys + autoApprovalPolicy is editable (not read-only)', () => {
    const reason = unsupportedTemplateAuthoringReason(buildAutoApprovalTemplate({ mergeWithRequester: true }))
    expect(reason).toBeNull()
  })

  it('T4: omits autoApprovalPolicy entirely when off with no preserved policy (not {})', () => {
    const draft = createEmptyTemplateDraft()
    draft.steps[0].mergeWithRequester = false
    const config = buildApprovalGraph(draft).nodes[1]?.config as ApprovalNodeConfig
    expect('autoApprovalPolicy' in config).toBe(false)
  })

  it('T5: preserves non-merge policy siblings across a toggle off-then-on', () => {
    const draft = draftFromTemplate(buildAutoApprovalTemplate({
      mergeWithRequester: true,
      mergeAdjacentApprover: true,
      actorMode: 'system',
    }))
    // toggle off: siblings survive, merge flag dropped
    draft.steps[0].mergeWithRequester = false
    const offConfig = buildApprovalGraph(draft).nodes[1]?.config as ApprovalNodeConfig
    expect(offConfig.autoApprovalPolicy).toEqual({ mergeAdjacentApprover: true, actorMode: 'system' })
    // toggle back on: merge flag returns, siblings still present
    draft.steps[0].mergeWithRequester = true
    const onConfig = buildApprovalGraph(draft).nodes[1]?.config as ApprovalNodeConfig
    expect(onConfig.autoApprovalPolicy).toEqual({
      mergeWithRequester: true,
      mergeAdjacentApprover: true,
      actorMode: 'system',
    })
  })

  it('T6: keeps fail-closed read-only for any OTHER unsupported config key', () => {
    const reason = unsupportedTemplateAuthoringReason(
      buildAutoApprovalTemplate({ mergeWithRequester: true }, { bogusKey: 'x' }),
    )
    expect(reason).not.toBeNull()
    expect(reason).toContain('暂不支持')
  })

  // T7/T8 — history: the P2-1 fix made a linear node carrying `autoApprovalPolicy.samePersonPolicy`
  // READ-ONLY, because the shipped 自审合并 checkbox owned only `mergeWithRequester` and could not
  // clear a persisted `auto_skip`/`transfer_*` (backend `normalizeAutoApprovalPolicy` re-synthesizes
  // `mergeWithRequester:true` from 'auto_skip' on every save — the self-revert class). W1-1a
  // (Lock-4 F4-C, RATIFIED) INVERTS T7: the four-value control now owns BOTH carriers, so the key
  // joins the nested allowlist and such a template opens EDITABLE. Only an OFF-ENUM value stays
  // read-only (T7b, gate X-3). T8 stays as the bare-carrier control.
  it('T7 (inverted by W1-1a): a samePersonPolicy carrier opens the linear editor EDITABLE for every ratified value', () => {
    for (const policy of [
      { mergeWithRequester: true, samePersonPolicy: 'auto_skip' },
      { samePersonPolicy: 'self_approve' },
      { samePersonPolicy: 'transfer_direct_manager' },
      { samePersonPolicy: 'transfer_dept_head', actorMode: 'system' },
    ] as AutoApprovalPolicy[]) {
      expect(unsupportedTemplateAuthoringReason(buildAutoApprovalTemplate(policy)), JSON.stringify(policy)).toBeNull()
    }
  })

  it('T7b (gate X-3): an OFF-ENUM samePersonPolicy still forces the linear editor read-only — positive control: T7 above, same fixture, known value', () => {
    const reason = unsupportedTemplateAuthoringReason(
      buildAutoApprovalTemplate({ samePersonPolicy: 'transfer_to_ceo' } as unknown as AutoApprovalPolicy),
    )
    expect(reason).not.toBeNull()
    expect(reason).toContain('暂不支持')
  })

  it('T8: a bare mergeWithRequester carrier (no samePersonPolicy) stays editable — negative control for T7', () => {
    // Guards against a T7 fix that over-widens hasKeyOutside and traps the T3 baseline too.
    const reason = unsupportedTemplateAuthoringReason(buildAutoApprovalTemplate({ mergeWithRequester: true }))
    expect(reason).toBeNull()
  })

  // ── W1-1a (Lock-4 §2 F4-C) — the LINEAR half of the four-value control. ──────────────────────
  function rebuiltPolicy(draft: ReturnType<typeof draftFromTemplate>): AutoApprovalPolicy | undefined {
    return (buildApprovalGraph(draft).nodes[1]?.config as ApprovalNodeConfig).autoApprovalPolicy
  }

  it('T9: hydrate keeps BOTH raw carriers and the displayed choice is derived from them (runtime-faithful)', () => {
    const cases: Array<[AutoApprovalPolicy, string]> = [
      [{ mergeWithRequester: true }, 'auto_skip'],
      [{ mergeWithRequester: true, samePersonPolicy: 'auto_skip' }, 'auto_skip'],
      [{ samePersonPolicy: 'self_approve' }, 'self_approve'],
      [{ samePersonPolicy: 'transfer_direct_manager' }, 'transfer_direct_manager'],
      [{ samePersonPolicy: 'transfer_dept_head' }, 'transfer_dept_head'],
      [{ samePersonPolicy: 'self_approve', mergeWithRequester: true }, 'auto_skip'],
      [{ mergeAdjacentApprover: true }, 'default'],
    ]
    for (const [policy, expected] of cases) {
      const step = draftFromTemplate(buildAutoApprovalTemplate(policy)).steps[0]
      expect(step.mergeWithRequester, JSON.stringify(policy)).toBe(policy.mergeWithRequester === true)
      expect(step.samePersonPolicy, JSON.stringify(policy)).toBe(policy.samePersonPolicy)
      expect(stepSamePersonControlState(step), JSON.stringify(policy)).toEqual({ kind: 'editable', choice: expected })
    }
  })

  it('T10: an UNTOUCHED step re-saves byte-identical for every shape — a bare legacy carrier never gains samePersonPolicy (lock: "no existing graph changes shape")', () => {
    for (const policy of [
      { mergeWithRequester: true },
      { mergeWithRequester: true, samePersonPolicy: 'auto_skip' },
      { samePersonPolicy: 'self_approve' },
      { samePersonPolicy: 'transfer_direct_manager', mergeAdjacentApprover: true, actorMode: 'system' },
      { samePersonPolicy: 'self_approve', mergeWithRequester: true },
    ] as AutoApprovalPolicy[]) {
      expect(rebuiltPolicy(draftFromTemplate(buildAutoApprovalTemplate(policy))), JSON.stringify(policy)).toEqual(policy)
    }
  })

  it("T11: picks write BOTH carriers — 'auto_skip' adds samePersonPolicy + mergeWithRequester (default (a)); leaving it DELETES mergeWithRequester", () => {
    const draft = draftFromTemplate(buildAutoApprovalTemplate({ mergeWithRequester: true }))
    setStepSamePersonChoice(draft.steps[0], 'self_approve')
    // The discriminating case: with only `samePersonPolicy` written, the backend would keep
    // mergeWithRequester:true and the merge cascade would still auto-skip while the UI says 本人审批.
    expect(rebuiltPolicy(draft)).toEqual({ samePersonPolicy: 'self_approve' })
    setStepSamePersonChoice(draft.steps[0], 'transfer_dept_head')
    expect(rebuiltPolicy(draft)).toEqual({ samePersonPolicy: 'transfer_dept_head' })
    setStepSamePersonChoice(draft.steps[0], 'auto_skip')
    expect(rebuiltPolicy(draft)).toEqual({ mergeWithRequester: true, samePersonPolicy: 'auto_skip' })
  })

  it("T12: '默认' OMITS both keys (default (b)) — the whole autoApprovalPolicy is dropped when nothing else is left, siblings survive otherwise", () => {
    const bare = draftFromTemplate(buildAutoApprovalTemplate({ mergeWithRequester: true, samePersonPolicy: 'auto_skip' }))
    setStepSamePersonChoice(bare.steps[0], 'default')
    expect(bare.steps[0].samePersonPolicy).toBeUndefined()
    expect(bare.steps[0].mergeWithRequester).toBe(false)
    expect('autoApprovalPolicy' in (buildApprovalGraph(bare).nodes[1]?.config as ApprovalNodeConfig)).toBe(false)

    const withSiblings = draftFromTemplate(buildAutoApprovalTemplate({ samePersonPolicy: 'transfer_direct_manager', mergeAdjacentApprover: true, actorMode: 'system' }))
    setStepSamePersonChoice(withSiblings.steps[0], 'default')
    expect(rebuiltPolicy(withSiblings)).toEqual({ mergeAdjacentApprover: true, actorMode: 'system' })
  })

  it("T13: an explicit 'self_approve' is written ONLY when picked — a fresh step stays absent (no node policy, so the template-level policy still applies there)", () => {
    const draft = createEmptyTemplateDraft()
    expect(stepSamePersonControlState(draft.steps[0])).toEqual({ kind: 'editable', choice: 'default' })
    expect('autoApprovalPolicy' in (buildApprovalGraph(draft).nodes[1]?.config as ApprovalNodeConfig)).toBe(false)
    setStepSamePersonChoice(draft.steps[0], 'self_approve')
    expect((buildApprovalGraph(draft).nodes[1]?.config as ApprovalNodeConfig).autoApprovalPolicy).toEqual({ samePersonPolicy: 'self_approve' })
  })

  it('T14: re-picking the current projection is a no-op, and an off-enum persisted value is never overwritten by the setter (X-3)', () => {
    const legacy = draftFromTemplate(buildAutoApprovalTemplate({ mergeWithRequester: true }))
    setStepSamePersonChoice(legacy.steps[0], 'auto_skip')
    expect(rebuiltPolicy(legacy)).toEqual({ mergeWithRequester: true })

    const unknown = draftFromTemplate(buildAutoApprovalTemplate({ samePersonPolicy: 'transfer_to_ceo' } as unknown as AutoApprovalPolicy))
    expect(stepSamePersonControlState(unknown.steps[0])).toEqual({ kind: 'unknown' })
    setStepSamePersonChoice(unknown.steps[0], 'default')
    expect(unknown.steps[0].samePersonPolicy).toBe('transfer_to_ceo')
  })
})

describe('TemplateAuthoringView', () => {
  beforeEach(() => {
    setRouteParams({})
    canManageTemplates.value = true
    approvalCanvasV2.value = false
    createTemplateSpy.mockReset()
    updateTemplateSpy.mockReset()
    publishTemplateSpy.mockReset()
    getTemplateSpy.mockReset()
    dryRunApprovalConditionFormulaSpy.mockReset()
    listTemplateCategoriesSpy.mockReset()
    previewTemplateRouteSpy.mockReset()
    searchApprovalDirectoryUsersSpy.mockReset()
    listTemplateCategoriesSpy.mockResolvedValue(['差旅', '采购'])
    searchApprovalDirectoryUsersSpy.mockResolvedValue([])
    pushSpy.mockClear()
    replaceSpy.mockClear()
    createTemplateSpy.mockImplementation(async (payload) => ({
      ...buildTemplate({ id: 'tpl_created' }),
      key: payload.key,
      name: payload.name,
      formSchema: payload.formSchema,
      approvalGraph: payload.approvalGraph,
    }))
    updateTemplateSpy.mockImplementation(async (id, payload) => ({
      ...buildTemplate({ id }),
      ...payload,
    }))
    publishTemplateSpy.mockResolvedValue({})
    dryRunApprovalConditionFormulaSpy.mockResolvedValue({ success: true, result: true })
    scrolledElements = []
    scrollIntoViewSpy = vi.fn(function (this: HTMLElement) {
      scrolledElements.push(this)
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoViewSpy,
    })
  })

  afterEach(() => {
    app?.unmount()
    container?.remove()
    app = null
    container = null
    // W1-1a gate r2: undo `stubDirectoryFetch` (a no-op for every test that did not stub).
    vi.unstubAllGlobals()
    if (originalScrollIntoView) {
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
    } else {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
  })

  it('scrolls every section navigation path to the workspace start and exposes the active step', async () => {
    await mountView()

    const content = container!.querySelector('[data-testid="approval-template-workspace-content"]')
    const basic = container!.querySelector('[data-testid="approval-template-section-basic"]')
    const fields = container!.querySelector('[data-testid="approval-template-section-fields"]')
    const review = container!.querySelector('[data-testid="approval-template-section-review"]')
    expect(basic?.getAttribute('aria-current')).toBe('step')

    ;(container!.querySelector('[data-testid="approval-template-section-next"]') as HTMLButtonElement).click()
    await flushUi()
    expect(fields?.getAttribute('aria-current')).toBe('step')
    expect(scrolledElements.at(-1)).toBe(content)

    ;(container!.querySelector('[data-testid="approval-template-section-previous"]') as HTMLButtonElement).click()
    await flushUi()
    expect(basic?.getAttribute('aria-current')).toBe('step')
    expect(scrolledElements.at(-1)).toBe(content)

    ;(review as HTMLButtonElement).click()
    await flushUi()
    expect(review?.getAttribute('aria-current')).toBe('step')
    expect(scrolledElements.at(-1)).toBe(content)
    expect(scrollIntoViewSpy).toHaveBeenLastCalledWith({ behavior: 'smooth', block: 'start' })
  })

  it('reveals and focuses field validation errors when saving from another section', async () => {
    await mountView()

    setInput('approval-template-name', '出差审批')
    ;(container!.querySelector('[data-testid="approval-template-section-fields"]') as HTMLButtonElement).click()
    await flushUi()

    // D1: field-id input is gone; the first field control is 字段名称 — clear it to surface validation.
    const fieldName = container!.querySelector('[data-testid="approval-template-field-row"] input') as HTMLInputElement
    fieldName.value = ''
    fieldName.dispatchEvent(new Event('input'))
    ;(container!.querySelector('[data-testid="approval-template-section-review"]') as HTMLButtonElement).click()
    await flushUi()
    scrollIntoViewSpy.mockClear()
    scrolledElements = []

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    const fieldsStep = container!.querySelector('[data-testid="approval-template-section-fields"]')
    const summary = container!.querySelector('[data-testid="approval-template-validation-summary"]')
    expect(createTemplateSpy).not.toHaveBeenCalled()
    expect(fieldsStep?.getAttribute('aria-current')).toBe('step')
    expect(summary?.textContent).toContain('名称必填')
    expect(document.activeElement).toBe(summary)
    expect(scrolledElements.at(-1)).toBe(summary)
  })

  it('creates a draft through the existing backend endpoint wrapper path', async () => {
    await mountView()

    // approval-form-ux-slice1 (20260916 design §1.2): `key` is read-only and already seeded at
    // draft-creation time — re-pinned from a hand-typed literal to the seeded/displayed value, same
    // discriminating power (POST still round-trips whatever key the form currently holds).
    const seededKey = (container!.querySelector('[data-testid="approval-template-key"]') as HTMLInputElement).value
    expect(seededKey).toBeTruthy()
    setInput('approval-template-name', '出差审批')
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    expect(createTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = createTemplateSpy.mock.calls[0]?.[0] as any
    expect(payload.key).toBe(seededKey)
    expect(payload.name).toBe('出差审批')
    expect(payload.approvalGraph.nodes.map((node: any) => node.key)).toEqual(['start', 'approval_1', 'end'])
    expect(replaceSpy).toHaveBeenCalledWith({ path: '/approval-templates/tpl_created/edit' })
  })

  // P1-A0 typed-control test — each basic-info control commits its typed value onto the draft and
  // survives to the save payload. `key`/`name` are already covered by the test above; this covers
  // the remaining controls (category/SLA/description/visibility type+ids), which previously had no
  // stable `data-testid` to target. Positive control: every field's value round-trips unaltered.
  it('P1-A0: every basic-info control commits its typed value through to the save payload (positive control)', async () => {
    await mountView()

    // key is read-only/seeded at creation (approval-form-ux-slice1) — capture it instead of typing.
    const seededKey = (container!.querySelector('[data-testid="approval-template-key"]') as HTMLInputElement).value
    setInput('approval-template-name', '出差审批')
    setInput('approval-template-category', '差旅')
    setInput('approval-template-sla-hours', '24')
    setInput('approval-template-description', '跨部门出差需要审批')
    const visibilityType = container!.querySelector('[data-testid="approval-template-visibility-type"]') as HTMLSelectElement
    visibilityType.value = 'dept'
    visibilityType.dispatchEvent(new Event('change'))
    await flushUi()
    setInput('approval-template-visibility-ids', 'dept_a, dept_b')

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    expect(createTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = createTemplateSpy.mock.calls[0]?.[0] as any
    expect(payload.key).toBe(seededKey)
    expect(payload.name).toBe('出差审批')
    expect(payload.category).toBe('差旅')
    expect(payload.slaHours).toBe(24)
    expect(payload.description).toBe('跨部门出差需要审批')
    expect(payload.visibilityScope).toEqual({ type: 'dept', ids: ['dept_a', 'dept_b'] })
  })

  // C1 first conjunct (approval-form-ux-slice1 design §3.3, gate condition 4; lazy-fetch corrected
  // round 3, gate 2 P1-1): the category field must actually be wired to
  // `GET /api/approval-templates/categories`, not merely still work as a free-text input if the
  // wiring is ripped out (a plain `<el-input>` renders identically and passes every OTHER test in
  // this file — see the gate's G-M6 mutation, which reverted both call sites to `<el-input>` and
  // found zero red tests before this pin existed). The fetch must NOT fire on mount (a mount-time
  // fetch reds the required `approval-browser-verify` Playwright lane — see
  // CategoryCandidateInput.vue's own doc comment); it fires on the field's first focus. This
  // observes both: no call right after mount, then a call on focus, then confirms a fetched
  // candidate actually reaches the rendered dropdown (proving the round-trip end-to-end, not just
  // that SOME function got invoked at import time).
  it('C1: the category field does not fetch on mount, fetches from listTemplateCategories on first focus, and renders one', async () => {
    await mountView()
    await flushUi()
    expect(listTemplateCategoriesSpy).not.toHaveBeenCalled()

    const categoryInput = container!.querySelector('[data-testid="approval-template-category"]') as HTMLInputElement
    categoryInput.dispatchEvent(new Event('focus'))
    await flushUi()
    expect(listTemplateCategoriesSpy).toHaveBeenCalledTimes(1)
    const list = container!.querySelector('[data-testid="category-candidate-list"]')
    expect(list?.textContent).toContain('差旅')
  })

  // P1-A0 validation-count derivation — the 基础信息 step-nav badge reads `.length` off
  // `validateTemplateBasicInfo(draft, unsupportedReason)` (`TemplateAuthoringView.vue`
  // `basicInfoIssueCount`). This exercises the LIVE component derivation (not the pure helper in
  // isolation — a helper-only test would pass even if the view's binding were broken/hardcoded), at
  // three states: 2 known issues, 0 issues, 1 different known issue. A mutation that hardcodes the
  // badge number, clamps it, or drops `.length` fails at least one of these three assertions.
  //
  // Re-pinned (approval-form-ux-slice1, 20260916 design §1.2/A4): `key` is now seeded at
  // draft-creation time, so a brand-new draft no longer carries the 模板 Key 必填 issue — this is
  // the same badge this slice's A4 acceptance requires to NOT show that issue for an unsaved new
  // draft. That alone would leave State 1 at a single typed issue (blank `name`), which is
  // insufficient to distinguish a genuinely-derived `.length` from a hand-counted/clamped constant
  // (e.g. `Math.min(basicInfoIssues.value.length, 1)` reads identically to a real 1-issue count).
  // Re-pinned again (remedy round 1, gate condition 3, 20260916): State 1 additionally types an
  // invalid SLA before the first read, so it observes TWO simultaneous issues (blank name + bad
  // SLA text) — a count that a `Math.min(..., 1)` clamp cannot reproduce. State 2 now clears both
  // issues (fills name AND repairs the SLA text) to reach 0, and State 3 reintroduces the SLA
  // issue alone to prove the count still tracks the CURRENT typed array, not a first-seen value.
  it('P1-A0: the 基础信息 step-nav issue count is DERIVED from typed issues, not hand-counted', async () => {
    await mountView()

    // State 1 (A4 + discriminating power): brand-new draft — key is pre-seeded (non-blank), name
    // is empty, and SLA is typed as invalid text → exactly 2 typed issues, neither of them the key
    // one. A clamp/hand-count that caps at 1 cannot reproduce '2 项不完善'.
    setInput('approval-template-sla-hours', 'abc')
    await flushUi()
    let badge = container!.querySelector('[data-testid="approval-template-section-basic-issue-count"]')
    expect(badge?.textContent?.trim()).toBe('2 项不完善')
    // The count also folds into the step button's aria-label (it OVERRIDES inner text for
    // assistive tech, so a visual-only badge would be silently unannounced — see P1-A0 view diff).
    const basicStepButton = container!.querySelector('[data-testid="approval-template-section-basic"]')
    expect(basicStepButton?.getAttribute('aria-label')).toContain('2 项不完善')

    // State 2: fill the name AND repair the SLA text → count derives to 0, badge disappears
    // entirely (not "0 项不完善" theater — matches the D0/M7 "no inert/empty control" grammar for
    // a zero state).
    setInput('approval-template-name', '出差审批')
    setInput('approval-template-sla-hours', '24')
    await flushUi()
    badge = container!.querySelector('[data-testid="approval-template-section-basic-issue-count"]')
    expect(badge).toBeNull()
    expect(basicStepButton?.getAttribute('aria-label')).not.toContain('项不完善')

    // State 3: introduce exactly ONE different issue (bad SLA text again) → count derives to 1,
    // proving the badge tracks the CURRENT typed array rather than being stuck at its first-seen
    // value (and rules out a badge that merely never goes back below 2 once it has been there).
    setInput('approval-template-sla-hours', 'abc')
    await flushUi()
    badge = container!.querySelector('[data-testid="approval-template-section-basic-issue-count"]')
    expect(badge?.textContent?.trim()).toBe('1 项不完善')
  })

  // ── B0 (owner-approved draft-save UX slice, 20260824) ──────────────────────────────────────────
  it('B0: 保存草稿 on a brand-new, untouched draft succeeds — auto-seeds a placeholder key/name instead of blocking (the owner\'s exact repro: publish-grade validation used to block this)', async () => {
    await mountView()

    // Nothing typed at all — key/name are both blank, exactly the state that used to render
    // "模板 Key 必填 / 模板名称必填" and refuse to save.
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    expect(createTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = createTemplateSpy.mock.calls[0]?.[0] as any
    expect(payload.key).toBeTruthy()
    expect(payload.name).toBe('未命名审批')
    // No blocking validation summary — this is a genuine SUCCESS path, not a suppressed error.
    expect(container!.querySelector('[data-testid="approval-template-validation-summary"]')).toBeNull()
    // The seeded values round-trip back into the visible Key/Name inputs.
    const keyInput = container!.querySelector('[data-testid="approval-template-key"]') as HTMLInputElement
    const nameInput = container!.querySelector('[data-testid="approval-template-name"]') as HTMLInputElement
    expect(keyInput.value).toBe(payload.key)
    expect(nameInput.value).toBe('未命名审批')
  })

  it('E-round3 P2: an EDIT route whose template failed to load can neither save nor create — the poisoned no-templateId draft is fenced at BOTH layers', async () => {
    // Reproduced by the external review on the real mounted path: getTemplate rejects, the draft
    // stays the empty no-templateId fallback, canSave stayed true, and save fell through
    // persistDraft's CREATE branch — minting a fresh 未命名审批 template from an edit URL.
    setRouteParams({ id: 'tpl_load_fails' })
    getTemplateSpy.mockRejectedValue(new Error('boom'))
    await mountView()
    await flushUi()

    // Load error surfaced; the save button is disabled (UI gate).
    const saveBtn = container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)

    // BELT: force-enable the DOM button and click — handleSave re-checks canSave reactively, so
    // even a DOM-attribute drift cannot reach the write path while layer 1 stands. (Measured:
    // layer 2 is UNREACHABLE through the mounted surface while layer 1 stands — handleSave's own
    // canSave check blocks first — so layer 2 is pinned STRUCTURALLY in the companion test below,
    // the same impossible-by-design situation as the E-P3 helper pin.)
    saveBtn.disabled = false
    saveBtn.click()
    await flushUi()
    expect(createTemplateSpy).toHaveBeenCalledTimes(0)
    expect(updateTemplateSpy).toHaveBeenCalledTimes(0)
  })

  it('E-round3 P2 layer 2 (structural): persistDraft refuses the edit-route→create branch BEFORE validate — executable lines only', () => {
    // Behavioural pinning of this defence is impossible by design: handleSave re-checks canSave
    // inside the handler, so no mounted interaction can reach persistDraft while layer 1 stands —
    // and with layer 1 removed, this defence is what stops the create. Executable-lines source
    // pin (the #5140/#5161 saga idiom): comments stripped, the refusal must precede validate().
    const source = readFileSync(
      join(__dirname, '../src/views/approval/TemplateAuthoringView.vue'),
      'utf8',
    )
    const startIdx = source.indexOf('async function persistDraft(')
    expect(startIdx).toBeGreaterThan(0)
    const body = source.slice(startIdx, source.indexOf('\n}', startIdx))
    const executable = body
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n')
    const refusalIdx = executable.search(/if \(isEditMode\.value && draft\.value\.templateId !== templateId\.value\) \{/)
    const validateIdx = executable.indexOf('await validate()')
    expect(refusalIdx).toBeGreaterThan(-1)
    expect(validateIdx).toBeGreaterThan(-1)
    expect(refusalIdx).toBeLessThan(validateIdx)
    expect(executable).toMatch(/表单尚未加载成功/)
    // …and the refusal actually RETURNS (gate NIT-8 on 696c7459a3, measured: dropping only the
    // `return null` kept this pin green at 137/137 while the defence stopped defending — the if
    // fired, set the message, and fell straight through into the create branch anyway).
    expect(executable.slice(refusalIdx, validateIdx)).toMatch(/return null/)
  })

  it('E-round4 P2: switching /:id/edit params on a reused instance reloads, and the stale-template window can neither update the OLD id nor create', async () => {
    // Reproduced by the external review: Vue Router reuses the component across param changes;
    // the load ran only in onMounted, so after /tpl_a/edit -> /tpl_b/edit the draft still held
    // tpl_a and 保存 called updateTemplate('tpl_a', …) from tpl_b's URL.
    setRouteParams({ id: 'tpl_a' })
    let releaseB: (value: unknown) => void = () => {}
    getTemplateSpy.mockImplementation((id: string) => {
      if (id === 'tpl_b') return new Promise((resolve) => { releaseB = resolve })
      return Promise.resolve(buildTemplate({ id, key: `k_${id}`, name: `模板 ${id}` }))
    })
    await mountView()
    await flushUi()
    expect((container!.querySelector('[data-testid="approval-template-key"]') as HTMLInputElement).value).toBe('k_tpl_a')

    // Route param switches in place; tpl_b's fetch is IN FLIGHT (never resolves yet).
    setRouteParams({ id: 'tpl_b' })
    await flushUi()

    // THE WINDOW: draft still holds tpl_a under tpl_b's URL. Layer 1 — save disabled.
    const saveBtn = container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    // Layer 2 belt — even force-enabled, nothing may write: not update (wrong id), not create.
    saveBtn.disabled = false
    saveBtn.click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(0)
    expect(createTemplateSpy).toHaveBeenCalledTimes(0)

    // Reload lands -> the gate reopens on the RIGHT template.
    releaseB(buildTemplate({ id: 'tpl_b', key: 'k_tpl_b', name: '模板 tpl_b' }))
    await flushUi()
    await flushUi()
    expect((container!.querySelector('[data-testid="approval-template-key"]') as HTMLInputElement).value).toBe('k_tpl_b')
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    expect(updateTemplateSpy.mock.calls[0]?.[0]).toBe('tpl_b')
  })

  it('E-round4 P2 (failed reload — the UNSHIELDED window): tpl_b fetch rejects, loading clears, and the tpl_a draft under the tpl_b URL still cannot save', async () => {
    // The in-flight window above is shielded by `loading` (canSave already blocks on it), which
    // MASKS the equality gates — measured: weakening either gate back to presence stayed green
    // against that case alone. The discriminating window is a FAILED reload: loading is false
    // again, the draft still holds tpl_a, the route says tpl_b — only the equality predicates
    // stand between this state and updateTemplate('tpl_a', …) from tpl_b's URL.
    getTemplateSpy.mockImplementation((id: string) => {
      if (id === 'tpl_b') return Promise.reject(new Error('boom'))
      return Promise.resolve(buildTemplate({ id, key: `k_${id}`, name: `模板 ${id}` }))
    })
    setRouteParams({ id: 'tpl_a' })
    await mountView()
    await flushUi()
    expect((container!.querySelector('[data-testid="approval-template-key"]') as HTMLInputElement).value).toBe('k_tpl_a')

    setRouteParams({ id: 'tpl_b' })
    await flushUi()
    await flushUi()

    // Layer 1: equality gate (loading is false now — only the id mismatch disables).
    const saveBtn = container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    // Layer 2: force-enabled click must refuse — not update tpl_a, not create.
    saveBtn.disabled = false
    saveBtn.click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(0)
    expect(createTemplateSpy).toHaveBeenCalledTimes(0)
  })

  it('P3-4 (gate on 6d6c6013cd): an edit->new transition arriving MID-LOAD does not strand loading — the new-template page stays saveable', async () => {
    // Reproduced by the gate: the !isEditMode branch returned before the try/finally, so the
    // in-flight edit load's finally deferred to the newer ticket and NOBODY cleared loading —
    // /new rendered permanently unsaveable with no error. Unreachable today (/new always
    // remounts), but one router.push from this view would have made it live.
    let releaseA: (value: unknown) => void = () => {}
    getTemplateSpy.mockImplementation(() => new Promise((resolve) => { releaseA = resolve }))
    setRouteParams({ id: 'tpl_a' })
    await mountView()
    await flushUi()

    // Switch to /new while tpl_a's fetch is still in flight.
    setRouteParams({})
    await flushUi()
    releaseA(buildTemplate({ id: 'tpl_a' })) // superseded response lands late; must change nothing
    await flushUi()
    await flushUi()

    const saveBtn = container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(false)
    saveBtn.click()
    await flushUi()
    expect(createTemplateSpy).toHaveBeenCalledTimes(1)
  })

  it('E-round5 P2 (Canvas V2 ON): switching /tpl_a/edit -> /tpl_b/edit re-seeds the form builder — B fields display, edit, and SAVE as B', async () => {
    // Reproduced by the external review: ApprovalFormBuilder reads the draft ONCE per epoch by
    // design; the route reload replaced the parent draft but never bumped formBuilderSessionEpoch,
    // so basic info showed B while the form designer still showed A's fields. Becomes an ordinary
    // path once #5141 defaults the canvas ON.
    approvalCanvasV2.value = true
    getTemplateSpy.mockImplementation((id: string) => Promise.resolve(buildTemplate({
      id, key: `k_${id}`, name: `模板 ${id}`,
      // `reviewer` retained: the default approvalGraph's form_user assignee references it, and
      // that shape check is save-BLOCKING in B0's minimal set (dropping it red the save with
      // 审批人 1 的表单用户字段无效 — the minimal gate doing its job, caught during authoring).
      formSchema: { fields: [
        { id: 'reviewer', type: 'user', label: '审批人', required: true },
        { id: `field_${id}`, type: 'text', label: `字段 ${id}`, required: false },
      ] },
    })))
    setRouteParams({ id: 'tpl_a' })
    await mountView()
    await flushUi()
    expect(container!.textContent).toContain('字段 tpl_a')

    setRouteParams({ id: 'tpl_b' })
    await flushUi()
    await flushUi()
    await flushUi()

    // The builder shows B's fields — and A's are GONE (the reviewer's exact symptom).
    const builder = container!.querySelector('[data-testid="approval-form-builder"]') as HTMLElement
    expect(builder).not.toBeNull()
    expect(builder.textContent).toContain('字段 tpl_b')
    expect(builder.textContent).not.toContain('字段 tpl_a')

    // …and what SAVES is B: field list from B's schema, update targeted at tpl_b.
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    expect(updateTemplateSpy.mock.calls[0]?.[0]).toBe('tpl_b')
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    expect(payload.formSchema.fields.map((f: any) => f.id)).toEqual(['reviewer', 'field_tpl_b'])
  })

  it('E-round5 P2 (Canvas V2 ON): switching /tpl_a/edit -> /new re-seeds the builder to the empty starter', async () => {
    approvalCanvasV2.value = true
    getTemplateSpy.mockImplementation((id: string) => Promise.resolve(buildTemplate({
      id, key: `k_${id}`, name: `模板 ${id}`,
      // `reviewer` retained: the default approvalGraph's form_user assignee references it, and
      // that shape check is save-BLOCKING in B0's minimal set (dropping it red the save with
      // 审批人 1 的表单用户字段无效 — the minimal gate doing its job, caught during authoring).
      formSchema: { fields: [
        { id: 'reviewer', type: 'user', label: '审批人', required: true },
        { id: `field_${id}`, type: 'text', label: `字段 ${id}`, required: false },
      ] },
    })))
    setRouteParams({ id: 'tpl_a' })
    await mountView()
    await flushUi()
    expect(container!.textContent).toContain('字段 tpl_a')

    setRouteParams({})
    await flushUi()
    await flushUi()

    const builder = container!.querySelector('[data-testid="approval-form-builder"]') as HTMLElement
    expect(builder).not.toBeNull()
    expect(builder.textContent).not.toContain('字段 tpl_a')
    // New-route positive control through the V2 surface: the empty starter saves via CREATE.
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(createTemplateSpy).toHaveBeenCalledTimes(1)
  })

  it('E-round4 P2 (stale response): a SLOW previous route\'s fetch resolving LAST cannot overwrite the current route\'s draft', async () => {
    // The sequence-ticket guard: tpl_a's fetch is slow, the user switches to tpl_b, tpl_b
    // resolves first — then tpl_a's response finally arrives and must be DROPPED.
    let releaseA: (value: unknown) => void = () => {}
    getTemplateSpy.mockImplementation((id: string) => {
      if (id === 'tpl_a') return new Promise((resolve) => { releaseA = resolve })
      return Promise.resolve(buildTemplate({ id, key: `k_${id}`, name: `模板 ${id}` }))
    })
    setRouteParams({ id: 'tpl_a' })
    await mountView()
    await flushUi()

    setRouteParams({ id: 'tpl_b' })
    await flushUi()
    await flushUi()
    expect((container!.querySelector('[data-testid="approval-template-key"]') as HTMLInputElement).value).toBe('k_tpl_b')

    // The OLD route's response lands late — draft must stay tpl_b, and saving must update tpl_b.
    releaseA(buildTemplate({ id: 'tpl_a', key: 'k_tpl_a', name: '模板 tpl_a' }))
    await flushUi()
    await flushUi()
    expect((container!.querySelector('[data-testid="approval-template-key"]') as HTMLInputElement).value).toBe('k_tpl_b')
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    expect(updateTemplateSpy.mock.calls[0]?.[0]).toBe('tpl_b')
  })

  it('E-round3 P2 positive controls: a NEW route still creates; a LOADED edit route still updates', async () => {
    // Control 1 — new-template route: the gate must not break creation.
    setRouteParams({})
    await mountView()
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(createTemplateSpy).toHaveBeenCalledTimes(1)
    app?.unmount()
    container?.remove()

    // Control 2 — edit route that loads successfully: still updates, never creates.
    setRouteParams({ id: 'tpl_ok' })
    getTemplateSpy.mockResolvedValue(buildTemplate({}))
    await mountView()
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    expect(createTemplateSpy).toHaveBeenCalledTimes(1) // unchanged from control 1
  })

  it('B0 (gate P2-1 on 9948f3be5a; re-pinned onto approval-form-ux-slice1 §1.2 for A6): saving an EXISTING template never sends `key` in the PATCH body, AND cleared key/name still BLOCKS with 必填 — it must never be silently re-keyed', async () => {
    // The ungated seeder silently re-keyed an existing template to a draft_* placeholder and
    // renamed it 未命名审批 on save — and template.key is the business_key stamped on every
    // initiated instance. Proven by the gate with an old-implementation control; pinned here:
    // seeding is for NEW drafts only, existing templates block exactly as they did before B0.
    //
    // approval-form-ux-slice1 (20260916 design §1.2/§5-D1): the key input is now read-only, so a
    // real user cannot reproduce "cleared key" through the UI any more — the invariant this gate
    // protects ("an existing template's key is never silently replaced by a save") is now ALSO
    // enforced structurally: PATCH never carries `key` at all (buildUpdateTemplatePayload), so the
    // column cannot change regardless of what `draft.key` holds. The block below pins THAT
    // mechanism first (mutation M1: reintroducing `key` in the update payload reds this). The
    // original clearing scenario is kept AFTER it, unmodified — the pure-validator invariant
    // ('模板 Key 必填'/'模板名称必填' still block an existing template's save) is untouched by this
    // slice and remains a valid defense-in-depth regression pin even though the key half of it is
    // no longer keyboard-reachable.
    setRouteParams({ id: 'tpl_seed_gate' })
    getTemplateSpy.mockResolvedValue(buildTemplate({}))
    await mountView()
    await flushUi()

    const keyInput = container!.querySelector('[data-testid="approval-template-key"]') as HTMLInputElement
    const nameInput = container!.querySelector('[data-testid="approval-template-name"]') as HTMLInputElement
    expect(keyInput.value).not.toBe('')
    expect(keyInput.readOnly).toBe(true)

    // C1 second conjunct (approval-form-ux-slice1 design §3.3, gate condition 4): type an
    // off-list category — NOT one of the fetched candidates — before the ordinary save below, to
    // pin that (a) the candidate wiring is genuinely allow-create (never degrades to a closed
    // set), and (b) `buildUpdateTemplatePayload`'s new omit-destructure carries `category` through
    // to the PATCH body rather than silently dropping it (see the gate's G-M5 mutation, which
    // added `category` to that destructure's omit list and found zero red tests before this pin
    // existed — a newly-typed category would then vanish from every save with no error).
    setInput('approval-template-category', '临时借款')

    // NEW mechanism (A6/A1): an ordinary, untouched save of an existing template — PATCH must not
    // carry `key` at all, not merely carry the same value.
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const normalSavePayload = updateTemplateSpy.mock.calls[0]?.[1] as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(normalSavePayload, 'key')).toBe(false)
    expect(normalSavePayload.category).toBe('临时借款')
    updateTemplateSpy.mockClear()

    // ORIGINAL mechanism (pre-slice1 gate P2-1), kept verbatim: the pure validator still blocks a
    // genuinely blank key/name on an existing template, even though a real user can no longer
    // reach a blank key through this readonly input (this exercises the model layer directly, the
    // same way the 445-505 unit tests exercise validateTemplateBasicInfo directly).
    for (const input of [keyInput, nameInput]) {
      input.value = ''
      input.dispatchEvent(new Event('input'))
    }
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    // Blocked, loudly — and NOTHING was sent to the server.
    expect(updateTemplateSpy).toHaveBeenCalledTimes(0)
    const summary = container!.querySelector('[data-testid="approval-template-validation-summary"]')
    expect(summary).not.toBeNull()
    expect(summary!.textContent).toContain('模板 Key 必填')
    expect(summary!.textContent).toContain('模板名称必填')
    // And the inputs were NOT quietly refilled with placeholders.
    expect((container!.querySelector('[data-testid="approval-template-key"]') as HTMLInputElement).value).toBe('')
  })

  it('B0: an option-less select field no longer blocks 保存草稿 (server accepts `options: []`) — the SAME draft still fails the PUBLISH checklist', async () => {
    setRouteParams({ id: 'tpl_gap_options' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: {
        fields: [
          { id: 'amount', type: 'number', label: '金额', required: true },
          {
            id: 'reviewer',
            type: 'user',
            label: '审批人',
            required: true,
          },
          { id: 'priority', type: 'select', label: '优先级', options: [] },
        ],
      },
    }))
    await mountView()
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    expect(container!.querySelector('[data-testid="approval-template-validation-summary"]')).toBeNull()

    // Publish stays strict: the checklist's "表单字段" bucket still fails on the SAME gap.
    ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
    await flushUi()
    const fieldsItem = container!.querySelector('[data-testid="approval-publish-checklist-item-fields"]')
    expect(fieldsItem?.getAttribute('data-ok')).toBe('false')
    expect(fieldsItem?.textContent).toContain('需要至少一个选项')
  })

  it('B0: the header "N项不完善" affordance counts the SAME gaps the publish checklist does, is clickable, and reveals the list via the existing validationErrors/scroll machinery', async () => {
    setRouteParams({ id: 'tpl_gap_counter' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: {
        fields: [
          { id: 'amount', type: 'number', label: '金额', required: true },
          {
            id: 'reviewer',
            type: 'user',
            label: '审批人',
            required: true,
          },
          { id: 'priority', type: 'select', label: '优先级', options: [] },
        ],
      },
    }))
    await mountView()
    await flushUi()

    const counter = container!.querySelector('[data-testid="approval-template-incomplete-count"]') as HTMLButtonElement
    expect(counter).not.toBeNull()
    expect(counter.textContent?.trim()).toBe('1 项不完善')

    counter.click()
    await flushUi()
    const summary = container!.querySelector('[data-testid="approval-template-validation-summary"]')
    expect(summary).not.toBeNull()
    expect(summary?.textContent).toContain('需要至少一个选项')
    // Same DOM node the blocked-save path already uses to scroll+focus (mutation-provable: if the
    // click stopped calling scrollAuthoringTarget, this assertion catches it as well as the
    // existing "reveals and focuses field validation errors" test does for the save path).
    expect(document.activeElement).toBe(summary)
  })

  it('B0: once every gap is resolved, the counter disappears entirely (no "0 项不完善" theater, matching the existing basic-info badge convention)', async () => {
    setRouteParams({ id: 'tpl_gap_resolved' })
    getTemplateSpy.mockResolvedValue(buildTemplate())
    await mountView()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-template-incomplete-count"]')).toBeNull()
  })

  it('creates a common purchase template as a draft without publishing', async () => {
    await mountView()

    const button = container!.querySelector('[data-testid="approval-template-preset-purchase"]') as HTMLButtonElement
    expect(button).not.toBeNull()
    button.click()
    await flushUi()

    expect(createTemplateSpy).toHaveBeenCalledTimes(1)
    expect(publishTemplateSpy).not.toHaveBeenCalled()
    const payload = createTemplateSpy.mock.calls[0]?.[0] as any
    expect(payload.key).toMatch(/^purchase-approval-/)
    expect(payload.name).toBe('采购审批')
    expect(payload.category).toBe('采购')
    expect(payload.formSchema.fields.some((field: any) => field.id === 'purchase_items' && field.type === 'detail')).toBe(true)
    expect(payload.approvalGraph.nodes.filter((node: any) => node.type === 'approval')).toHaveLength(3)
    expect(replaceSpy).toHaveBeenCalledWith({ path: '/approval-templates/tpl_created/edit' })
  })

  // POST-GATE combined-view acceptance (runbook Stage A1/A2): A picker + E self-approver
  // coexist editable on one template; the same shape carrying B fieldPermissions is now ALSO
  // editable (T1-4 ships the node field-permissions editor) and renders the per-field access selector.
  function buildComboGraph(node1Config: Record<string, unknown>) {
    return {
      nodes: [
        { key: 'start', type: 'start', name: '发起', config: {} },
        { key: 'approval_1', type: 'approval', name: '审批人 1', config: node1Config },
        { key: 'end', type: 'end', name: '结束', config: {} },
      ],
      edges: [
        { key: 'e1', source: 'start', target: 'approval_1' },
        { key: 'e2', source: 'approval_1', target: 'end' },
      ],
    }
  }

  it('combined view A1: a static_user + self-approver step renders the directory picker (A) and the same-person control (E) together, editable', async () => {
    setRouteParams({ id: 'tpl_combo' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildComboGraph({ assigneeSources: [{ kind: 'static_user', userIds: ['u1'] }], approvalMode: 'single', emptyAssigneePolicy: 'error', autoApprovalPolicy: { mergeWithRequester: true } }),
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-step-user-picker"]')).not.toBeNull() // A renders
    // E renders, same step — W1-1a: the four-value control replaced the 自审合并 checkbox and projects
    // the persisted bare carrier { mergeWithRequester: true } as 自动通过 ('auto_skip').
    const samePerson = container!.querySelector('[data-testid="approval-step-same-person-policy"]') as HTMLSelectElement
    expect(samePerson).not.toBeNull()
    expect(samePerson.value).toBe('auto_skip')
    expect(samePerson.disabled).toBe(false)
    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull() // editable, not fail-closed
    expect((container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).disabled).toBe(false)
  })

  it('combined view A2: the same template carrying fieldPermissions is editable (T1-4) — no unsupported alert, save enabled, per-field access selector renders the hidden value', async () => {
    setRouteParams({ id: 'tpl_combo_fp' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildComboGraph({ assigneeSources: [{ kind: 'static_user', userIds: ['u1'] }], approvalMode: 'single', emptyAssigneePolicy: 'error', autoApprovalPolicy: { mergeWithRequester: true }, fieldPermissions: [{ fieldId: 'amount', access: 'hidden' }] }),
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull() // B now editable, not fail-closed
    expect((container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).disabled).toBe(false) // save enabled
    expect(container!.querySelector('[data-testid="approval-step-field-permissions"]')).not.toBeNull() // the per-field access editor renders
    const amountAccess = container!.querySelector('[data-testid="approval-step-field-access-amount"]') as HTMLSelectElement
    expect(amountAccess).not.toBeNull()
    expect(amountAccess.value).toBe('hidden') // hydrated from the stored fieldPermission
  })

  it('T1-4 write wire (Lock-7 G-13): selecting readonly through the SFC control writes {fieldId,access:readonly} to the save payload; the retired readonly hint never renders', async () => {
    // The default template is LINEAR (fields amount + reviewer) so the field-permissions editor is
    // live. This drives the @update:model-value → onStepFieldAccessChange → setStepFieldPermission →
    // save-payload wire that a pure-helper test can't see (wire-vs-fixture discipline).
    setRouteParams({ id: 'tpl_t14_write' })
    getTemplateSpy.mockResolvedValue(buildTemplate())
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-step-field-readonly-hint"]')).toBeNull() // retired (G-13)

    const amountAccess = container!.querySelector('[data-testid="approval-step-field-access-amount"]') as HTMLSelectElement
    expect(amountAccess).not.toBeNull()
    amountAccess.value = 'readonly'
    amountAccess.dispatchEvent(new Event('change'))
    await flushUi()

    // Lock-7 G-13: readonly is now enforced server-side, so the "not-yet-enforced" hint is retired —
    // selecting readonly renders NO hint (still persists to the payload below, so the control is live).
    expect(container!.querySelector('[data-testid="approval-step-field-readonly-hint"]')).toBeNull()

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    const node = payload.approvalGraph.nodes.find((candidate: any) => candidate.key === 'approval_1')
    expect(node.config.fieldPermissions).toEqual([{ fieldId: 'amount', access: 'readonly' }]) // WRITTEN via the control
  })

  it('T1-4 routing hint: hiding a form_field_user routing-driver field renders the routing hint and does NOT block save (non-blocking)', async () => {
    // The default template's approval step resolves its approver from the `reviewer` form field
    // (form_field_user), so `reviewer` is a routing driver.
    setRouteParams({ id: 'tpl_t14_routing' })
    getTemplateSpy.mockResolvedValue(buildTemplate())
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-step-field-routing-hint"]')).toBeNull() // reviewer editable → no hint

    const reviewerAccess = container!.querySelector('[data-testid="approval-step-field-access-reviewer"]') as HTMLSelectElement
    expect(reviewerAccess).not.toBeNull()
    reviewerAccess.value = 'hidden'
    reviewerAccess.dispatchEvent(new Event('change'))
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-step-field-routing-hint"]')).not.toBeNull() // driver hidden → hint
    expect((container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).disabled).toBe(false) // non-blocking
  })

  it('direct_manager reads back editable: a saved direct_manager template is NOT fail-closed (no unsupported alert, save enabled, sourceKind hydrated)', async () => {
    setRouteParams({ id: 'tpl_dm' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildComboGraph({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' }),
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull() // in the allowlist → not fail-closed
    expect((container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).disabled).toBe(false) // editable
    expect((container!.querySelector('[data-testid="approval-step-source-kind"]') as HTMLSelectElement).value).toBe('direct_manager') // hydrated back
  })

  // G-5 wiring (mounted SFC): helper tests prove the edit logic; these prove the COMPLEX-graph
  // approval-node SOURCE control actually writes the changed source through @update:model-value →
  // edit model → save payload (the wire a pure-helper test can't see), and that a legacy node shows
  // no editor. cc node forces the preserved-graph (complex) path so the structured editor renders.
  function buildG5ComplexGraph(approval1Config: Record<string, unknown>) {
    return {
      nodes: [
        { key: 'start', type: 'start', name: '发起', config: {} },
        { key: 'approval_1', type: 'approval', name: '主管', config: approval1Config },
        { key: 'cc_1', type: 'cc', name: '抄送', config: { targetType: 'role', targetIds: ['finance'] } },
        { key: 'end', type: 'end', name: '结束', config: {} },
      ],
      edges: [
        { key: 'e1', source: 'start', target: 'approval_1' },
        { key: 'e2', source: 'approval_1', target: 'cc_1' },
        { key: 'e3', source: 'cc_1', target: 'end' },
      ],
    }
  }

  it('G-5 wiring: changing an approval-node source via the SFC control writes it to the save payload; mode/policy/autoApprovalPolicy + cc + edges preserved', async () => {
    setRouteParams({ id: 'tpl_g5' })
    const graph = buildG5ComplexGraph({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error', autoApprovalPolicy: { mergeWithRequester: true } })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: graph }))
    await mountView()
    await flushUi()

    // editor renders for the seeded approval node, hydrated to its current source
    expect(container!.querySelector('[data-approval-node="approval_1"]')).not.toBeNull()
    const currentKindRadio = container!.querySelector(
      '[data-testid="approval-node-source-kind-direct_manager"]',
    ) as HTMLInputElement
    expect(currentKindRadio).not.toBeNull()
    expect(currentKindRadio.checked).toBe(true)

    // change the source kind through the REAL control (direct_manager → dept_head — both valid
    // no-ID kinds; a static_* target would need IDs the multi-select stub can't drive, and that ID
    // logic is helper-covered. Note: switching to an EMPTY static_role correctly BLOCKS save via the
    // validation preview — proving validation is wired too), then save.
    ;(container!.querySelector('[data-testid="approval-node-source-kind-dept_head"]') as HTMLInputElement).click()
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    const approval1 = payload.approvalGraph.nodes.find((n: any) => n.key === 'approval_1')
    expect(approval1.config.assigneeSources).toEqual([{ kind: 'dept_head' }]) // CHANGED via the control
    expect(approval1.config.approvalMode).toBe('single') // preserved on the edited node
    expect(approval1.config.emptyAssigneePolicy).toBe('error') // preserved
    expect(approval1.config.autoApprovalPolicy).toEqual({ mergeWithRequester: true }) // preserved
    // cc node + ALL edges byte-identical
    expect(payload.approvalGraph.nodes.find((n: any) => n.key === 'cc_1').config).toEqual({ targetType: 'role', targetIds: ['finance'] })
    expect(payload.approvalGraph.edges).toEqual(graph.edges)
  })

  // P1-B — master §P1-B / approval-parity-master-design-lock-20260817.md: multi-source assignee
  // cards, full SFC mount (not the direct-component stub harness). Proves the REAL production
  // TemplateAuthoringView wiring — the ＋添加审批人 button through to draft.approvalNodeEdits
  // through to the save payload — for the exact scenario the task names: add a 2nd source card →
  // model has 2 sources → publish payload has 2; remove one → back to 1. The FE-only claim (engine
  // unchanged) is proven by ApprovalAssigneeResolver.ts's unmodified `sources.forEach` + dedup
  // (verified by source read, not re-tested here — this file only covers the FE authoring surface).
  it('P1-B: add a 2nd source card via the REAL "＋添加审批人" control → save payload carries 2 sources; remove one → save payload carries 1 (both survive the SAME node, edges/cc byte-identical)', async () => {
    setRouteParams({ id: 'tpl_p1b_multicard' })
    const graph = buildG5ComplexGraph({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: graph }))
    await mountView()
    await flushUi()

    // starts with exactly 1 card; add appends a 2nd.
    expect(container!.querySelectorAll('[data-testid="approval-node-source-card"]')).toHaveLength(1)
    ;(container!.querySelector('[data-testid="approval-node-source-add"]') as HTMLButtonElement).click()
    await flushUi()
    let cards = container!.querySelectorAll('[data-testid="approval-node-source-card"]')
    expect(cards).toHaveLength(2)
    // card 0 stays direct_manager (untouched by the add); configure card 1 to a distinguishable
    // kind (dept_head) so a later removal can prove WHICH card survived, not just the count.
    expect((cards[0].querySelector('[data-testid="approval-node-source-kind-direct_manager"]') as HTMLInputElement).checked).toBe(true)
    ;(cards[1].querySelector('[data-testid="approval-node-source-kind-dept_head"]') as HTMLInputElement).click()
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    let approval1 = (updateTemplateSpy.mock.calls[0]?.[1] as any).approvalGraph.nodes.find((n: any) => n.key === 'approval_1')
    expect(approval1.config.assigneeSources).toEqual([{ kind: 'direct_manager' }, { kind: 'dept_head' }]) // BOTH sources serialize
    expect(approval1.config.approvalMode).toBe('single') // node-level fields untouched by the card add/edit
    expect(approval1.config.emptyAssigneePolicy).toBe('error')

    // remove card 0 (direct_manager) — the SURVIVOR is dept_head, not a stale re-render.
    cards = container!.querySelectorAll('[data-testid="approval-node-source-card"]')
    ;(cards[0].querySelector('[data-testid="approval-node-source-remove"]') as HTMLButtonElement).click()
    await flushUi()
    cards = container!.querySelectorAll('[data-testid="approval-node-source-card"]')
    expect(cards).toHaveLength(1)
    expect((cards[0].querySelector('[data-testid="approval-node-source-kind-dept_head"]') as HTMLInputElement).checked).toBe(true)
    // remove is disabled again at exactly 1 card — the "keep ≥1" invariant's UX signal.
    expect((cards[0].querySelector('[data-testid="approval-node-source-remove"]') as HTMLButtonElement).disabled).toBe(true)

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(2)
    approval1 = (updateTemplateSpy.mock.calls[1]?.[1] as any).approvalGraph.nodes.find((n: any) => n.key === 'approval_1')
    expect(approval1.config.assigneeSources).toEqual([{ kind: 'dept_head' }]) // exactly the survivor
    // topology + the untouched cc node stay byte-identical across both saves.
    expect((updateTemplateSpy.mock.calls[1]?.[1] as any).approvalGraph.edges).toEqual(graph.edges)
    expect((updateTemplateSpy.mock.calls[1]?.[1] as any).approvalGraph.nodes.find((n: any) => n.key === 'cc_1').config)
      .toEqual({ targetType: 'role', targetIds: ['finance'] })
  })

  // P1-B regression: the new-card default kind must be VALID with zero further configuration.
  // The registry roster's raw first entry for `approval` is `static_user`, whose zero-config shape
  // (`{ kind: 'static_user', userIds: [] }`) FAILS `isAssigneeSourceValid`/`validateApprovalNodeEdits`
  // (empty `userIds`) — defaulting to it would mean clicking "＋添加审批人" on a perfectly valid
  // template, without touching the new card at all, immediately creates an unconfigured/invalid
  // source. This proves the default is `requester` (valid unconditionally) by driving the FULL save
  // path with the new card COMPLETELY untouched — not just inspecting the model.
  it('P1-B: clicking "＋添加审批人" alone (no further configuration) keeps the template save-able — the new card defaults to a VALID zero-config kind, not the roster\'s raw first entry', async () => {
    setRouteParams({ id: 'tpl_p1b_add_default_valid' })
    const graph = buildG5ComplexGraph({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: graph }))
    await mountView()
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-node-source-add"]') as HTMLButtonElement).click()
    await flushUi()
    // save button itself is not gated on assignee validity (that gate is the publish checklist), but
    // the SAVE must actually go through cleanly with the new card AS-IS — that's the real proof.
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const approval1 = (updateTemplateSpy.mock.calls[0]?.[1] as any).approvalGraph.nodes.find((n: any) => n.key === 'approval_1')
    expect(approval1.config.assigneeSources).toEqual([{ kind: 'direct_manager' }, { kind: 'requester' }])
    // and the PUBLISH checklist's flow item stays green too — a `requester` source is unconditionally
    // valid, unlike the roster's raw first entry would have been.
    expect(container!.querySelector('[data-testid="approval-node-source-kind-unknown"]')).toBeNull()
  })

  // G-B2-18 + D1: complex-graph static_user/static_role uses typed directory pickers only
  // (manual-ID ordinary path removed). cc forces the preserved-graph (complex) path.
  describe('G-B2-18: complex-node assignee picker', () => {
    it('renders the user picker (not the role picker) for static_user; no ordinary manual-ID control', async () => {
      setRouteParams({ id: 'tpl_g5_static_user' })
      getTemplateSpy.mockResolvedValue(buildTemplate({
        approvalGraph: buildG5ComplexGraph({ assigneeSources: [{ kind: 'static_user', userIds: ['legacy-user-1'] }], approvalMode: 'single', emptyAssigneePolicy: 'error' }),
      }))
      await mountView()
      await flushUi()

      expect(container!.querySelector('[data-testid="approval-node-source-user-picker"]')).not.toBeNull()
      expect(container!.querySelector('[data-testid="approval-node-source-role-picker"]')).toBeNull()
      expect(container!.querySelector('[data-testid="approval-node-source-ids-text"]')).toBeNull()
      expect(container!.querySelector('[data-testid="approval-step-ids-text"]')).toBeNull()
      // Stored legacy id still round-trips on an untouched save (picker preserves selection).
      ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
      await flushUi()
      const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
      const approval1 = payload.approvalGraph.nodes.find((n: any) => n.key === 'approval_1')
      expect(approval1.config.assigneeSources).toEqual([{ kind: 'static_user', userIds: ['legacy-user-1'] }])
    })

    it('renders the role picker for static_role; no ordinary manual-ID control', async () => {
      setRouteParams({ id: 'tpl_g5_static_role' })
      getTemplateSpy.mockResolvedValue(buildTemplate({
        approvalGraph: buildG5ComplexGraph({ assigneeSources: [{ kind: 'static_role', roleIds: ['mgr'] }], approvalMode: 'single', emptyAssigneePolicy: 'error' }),
      }))
      await mountView()
      await flushUi()

      expect(container!.querySelector('[data-testid="approval-node-source-role-picker"]')).not.toBeNull()
      expect(container!.querySelector('[data-testid="approval-node-source-user-picker"]')).toBeNull()
      expect(container!.querySelector('[data-testid="approval-node-source-ids-text"]')).toBeNull()
      ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
      await flushUi()
      const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
      const approval1 = payload.approvalGraph.nodes.find((n: any) => n.key === 'approval_1')
      expect(approval1.config.assigneeSources).toEqual([{ kind: 'static_role', roleIds: ['mgr'] }])
    })

    it('multi-id static_user selection preserved through save without a manual-ID control', async () => {
      setRouteParams({ id: 'tpl_g5_multi_user' })
      getTemplateSpy.mockResolvedValue(buildTemplate({
        approvalGraph: buildG5ComplexGraph({ assigneeSources: [{ kind: 'static_user', userIds: ['u1', 'u2'] }], approvalMode: 'single', emptyAssigneePolicy: 'error' }),
      }))
      await mountView()
      await flushUi()

      expect(container!.querySelector('[data-testid="approval-node-source-user-picker"]')).not.toBeNull()
      expect(container!.querySelector('[data-testid="approval-node-source-ids-text"]')).toBeNull()
      ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
      await flushUi()
      const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
      const approval1 = payload.approvalGraph.nodes.find((n: any) => n.key === 'approval_1')
      expect(approval1.config.assigneeSources).toEqual([{ kind: 'static_user', userIds: ['u1', 'u2'] }])
    })

    it('switching source kind swaps typed pickers (no manual-ID surface)', async () => {
      setRouteParams({ id: 'tpl_g5_kind_switch' })
      getTemplateSpy.mockResolvedValue(buildTemplate({
        approvalGraph: buildG5ComplexGraph({ assigneeSources: [{ kind: 'static_role', roleIds: ['mgr'] }], approvalMode: 'single', emptyAssigneePolicy: 'error' }),
      }))
      await mountView()
      await flushUi()
      expect(container!.querySelector('[data-testid="approval-node-source-role-picker"]')).not.toBeNull()
      expect(container!.querySelector('[data-testid="approval-node-source-ids-text"]')).toBeNull()

      ;(container!.querySelector('[data-testid="approval-node-source-kind-static_user"]') as HTMLInputElement).click()
      await flushUi()

      expect(container!.querySelector('[data-testid="approval-node-source-user-picker"]')).not.toBeNull()
      expect(container!.querySelector('[data-testid="approval-node-source-role-picker"]')).toBeNull()
      expect(container!.querySelector('[data-testid="approval-node-source-ids-text"]')).toBeNull()
    })
  })

  // #3161 §1 — FE authoring preserve. The editor does not author amountConsistencyCheck, so the
  // load→rebuild it runs on every save must carry it through verbatim or a preset-shipped control
  // (#3183) is silently dropped on the first authoring-page save.
  const amtFields = [
    { id: 'amount', type: 'number', label: '总额', required: true },
    { id: 'expense_items', type: 'detail', label: '明细', required: false, columns: [{ id: 'amount', type: 'number', label: '金额', required: true }] },
  ]
  const amtMapping = { totalFieldId: 'amount', detailFieldId: 'expense_items', amountColumnId: 'amount' }
  // A graph consistent with amtFields (direct_manager — references no form field), so the mounted
  // template is valid + editable + saveable (the default buildTemplate graph references a `reviewer`
  // field amtFields omits).
  const amtGraph = {
    nodes: [
      { key: 'start', type: 'start', name: '发起', config: {} },
      { key: 'approval_1', type: 'approval', name: '审批', config: { assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
      { key: 'end', type: 'end', name: '结束', config: {} },
    ],
    edges: [
      { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
      { key: 'edge-approval_1-end', source: 'approval_1', target: 'end' },
    ],
  }

  it('§1 round-trip (unit): draftFromTemplate→buildFormSchema preserves amountConsistencyCheck; absent stays absent', () => {
    const mapped = buildTemplate({ formSchema: { fields: amtFields, amountConsistencyCheck: amtMapping } as any })
    expect(buildFormSchema(draftFromTemplate(mapped)).amountConsistencyCheck).toEqual(amtMapping)
    const plain = buildTemplate({ formSchema: { fields: amtFields } as any })
    expect(buildFormSchema(draftFromTemplate(plain)).amountConsistencyCheck).toBeUndefined()
  })

  it('§1 active-exposure guard (mounted): opening a mapped (preset-shipped) template and saving keeps amountConsistencyCheck in the payload', async () => {
    setRouteParams({ id: 'tpl_amt' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ formSchema: { fields: amtFields, amountConsistencyCheck: amtMapping } as any, approvalGraph: amtGraph as any }))
    await mountView()
    await flushUi()
    // No edits — just the load→save an admin does. Before the fix, buildFormSchema dropped the mapping.
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    expect(payload.formSchema.amountConsistencyCheck).toEqual(amtMapping)
  })

  it('G-5 wiring: a LEGACY approval node (assigneeType/assigneeIds, no assigneeSources) shows NO source editor but still renders read-only', async () => {
    setRouteParams({ id: 'tpl_g5_legacy' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildG5ComplexGraph({ assigneeType: 'role', assigneeIds: ['legacy_role'], approvalMode: 'single' }),
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-approval-node="approval_1"]')).toBeNull() // no editor for a legacy node
    expect(container!.querySelector('[data-testid="approval-graph-readonly-list"]')).not.toBeNull() // graph still renders (legacy keys are allowlisted)
    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull() // not fail-closed
  })

  it('G-5 sentinel hint: an approval node whose static_role carries the placeholder sentinel shows the in-editor hint', async () => {
    setRouteParams({ id: 'tpl_sentinel' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildG5ComplexGraph({ assigneeSources: [{ kind: 'static_role', roleIds: [APPROVAL_ROLE_CONFIGURE_SENTINEL] }], approvalMode: 'single', emptyAssigneePolicy: 'error' }),
    }))
    await mountView()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-node-placeholder-hint"]')).not.toBeNull() // surfaced in the editor, before publish
  })

  it('G-5 sentinel hint: a normal static_role (real role id) shows NO placeholder hint', async () => {
    setRouteParams({ id: 'tpl_realrole' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildG5ComplexGraph({ assigneeSources: [{ kind: 'static_role', roleIds: ['finance-approvers'] }], approvalMode: 'single', emptyAssigneePolicy: 'error' }),
    }))
    await mountView()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-node-placeholder-hint"]')).toBeNull()
  })

  it('D-3 topology: clicking "add condition branch" grows the condition graph and saves the new structure', async () => {
    setRouteParams({ id: 'tpl_topo' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          { key: 'cond_1', type: 'condition', name: '判断', config: { branches: [{ edgeKey: 'e-high', rules: [{ fieldId: 'amount', operator: 'gte', value: 1000 }] }], defaultEdgeKey: 'e-low' } },
          { key: 'app_high', type: 'approval', name: '高', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'e-start-c', source: 'start', target: 'cond_1' },
          { key: 'e-high', source: 'cond_1', target: 'app_high' },
          { key: 'e-low', source: 'cond_1', target: 'end' },
          { key: 'e-high-end', source: 'app_high', target: 'end' },
        ],
      },
    }))
    await mountView()
    await flushUi()
    const rowsBefore = container!.querySelectorAll('[data-testid="approval-graph-node-row"]').length
    ;(container!.querySelector('[data-testid="approval-topology-add-condition-branch-cond_1"]') as HTMLButtonElement).click()
    await flushUi()
    expect(container!.querySelectorAll('[data-testid="approval-graph-node-row"]').length).toBe(rowsBefore + 1) // a new approval node appeared

    // P1 fix (review #4433 F1): the added branch seeds an INCOMPLETE starter rule — saving as-is
    // is BLOCKED (an empty/unconfigured branch must never publish and capture all traffic).
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).not.toHaveBeenCalled()

    // Configure the new branch's rule field, then save persists the new structure.
    const ruleFields = container!.querySelectorAll('[data-testid="approval-condition-rule-field"]')
    const newRuleField = ruleFields[ruleFields.length - 1] as HTMLSelectElement
    newRuleField.value = 'amount'
    newRuleField.dispatchEvent(new Event('change'))
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    const branches = payload.approvalGraph.nodes.find((n: any) => n.key === 'cond_1').config.branches
    expect(branches).toHaveLength(2) // the added branch is saved
    expect(branches[1].rules[0].fieldId).toBe('amount') // …with its configured rule, never rules: []
  })

  // P1-D (docs/development/approval-parity-master-design-lock-20260817.md §4 P1-D; D0 §4.1):
  // condition branch cards get a "优先级 N" priority chip (branch ARRAY ORDER — never the edge key),
  // and the default (fall-through) branch gets an explanatory copy card. P1-D itself mounted no
  // branch delete; T5a (test report 2026-10-08) adds it on the Canvas only — see the T5a test below.
  function buildThreeBranchConditionGraph() {
    return {
      nodes: [
        { key: 'start', type: 'start', name: '发起', config: {} },
        {
          key: 'cond_1',
          type: 'condition',
          name: '判断',
          config: {
            branches: [
              { edgeKey: 'e-a', rules: [{ fieldId: 'amount', operator: 'gte', value: 3000 }] },
              { edgeKey: 'e-b', rules: [{ fieldId: 'reviewer', operator: 'isEmpty' }] },
              { edgeKey: 'e-c', rules: [{ fieldId: 'amount', operator: 'lt', value: 100 }] },
            ],
            defaultEdgeKey: 'e-low',
          },
        },
        { key: 'app_a', type: 'approval', name: 'A', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'app_b', type: 'approval', name: 'B', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'app_c', type: 'approval', name: 'C', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'end', type: 'end', name: '结束', config: {} },
      ],
      edges: [
        { key: 'e-start-c', source: 'start', target: 'cond_1' },
        { key: 'e-a', source: 'cond_1', target: 'app_a' },
        { key: 'e-b', source: 'cond_1', target: 'app_b' },
        { key: 'e-c', source: 'cond_1', target: 'app_c' },
        { key: 'e-low', source: 'cond_1', target: 'end' },
        { key: 'e-a-end', source: 'app_a', target: 'end' },
        { key: 'e-b-end', source: 'app_b', target: 'end' },
        { key: 'e-c-end', source: 'app_c', target: 'end' },
      ],
    }
  }

  it('P1-D: condition branch cards show 优先级 N chips matching configured branch order (3-branch fixture)', async () => {
    setRouteParams({ id: 'tpl_priority' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildThreeBranchConditionGraph() }))
    await mountView()
    await flushUi()

    const branchCards = Array.from(container!.querySelectorAll('[data-testid="approval-condition-branch"]'))
    expect(branchCards).toHaveLength(3)
    const chipTexts = branchCards.map(
      (card) => card.querySelector('[data-testid="approval-condition-branch-priority"]')?.textContent?.trim(),
    )
    expect(chipTexts).toEqual(['优先级 1 最高', '优先级 2', '优先级 3']) // reversing the fixture's branch order must flip this

    // Ties chip 2 to ITS OWN branch — branch 2 is the only one whose rule field is 'reviewer', so
    // this fails if the chip renders against the wrong card (not just "the string set exists").
    const branch2FieldSelect = branchCards[1].querySelector('[data-testid="approval-condition-rule-field"]') as HTMLSelectElement
    expect(branch2FieldSelect.value).toBe('reviewer')
    expect(branchCards[1].textContent).toContain('优先级 2')

    // Branches 1 and 3 BOTH use fieldId 'amount' (only their operator/value differ) — a naive
    // "chip text is index+1" implementation would still look right after swapping cards 1↔3 (a
    // 3-element reversal leaves the middle element in place), so the operator is the assertion that
    // actually catches a reversed branch order.
    const branch1Operator = (branchCards[0].querySelector('[data-testid="approval-condition-rule-operator"]') as HTMLSelectElement).value
    const branch3Operator = (branchCards[2].querySelector('[data-testid="approval-condition-rule-operator"]') as HTMLSelectElement).value
    expect(branch1Operator).toBe('gte')
    expect(branch3Operator).toBe('lt')
  })

  // T5a (test report 2026-10-08): 「删除分支」 returns — on the CANVAS only, where it joins the unified
  // undo history. The flag-off structured rollback list mounts the SAME config editor but has no
  // Canvas undo control, so it must never offer the delete (negative half); the Canvas offers it on
  // every non-default branch card and never on the default card (positive half — not vacuous).
  it('T5a: 「删除分支」 is Canvas-only — absent from the flag-off rollback list, present on non-default Canvas branch cards, never on the default card', async () => {
    setRouteParams({ id: 'tpl_t5a_rollback' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildThreeBranchConditionGraph() }))
    await mountView()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-graph-readonly-list"]')).not.toBeNull()
    expect(container!.querySelectorAll('[data-testid="approval-condition-branch"]')).toHaveLength(3)
    expect(container!.querySelector('[data-testid="approval-condition-branch-remove"]')).toBeNull()
    app?.unmount()
    container?.remove()

    approvalCanvasV2.value = true
    setRouteParams({ id: 'tpl_t5a_canvas' })
    await mountView()
    await flushUi()
    const condNode = container!.querySelector('[data-canvas-node="cond_1"] [data-testid="approval-canvas-node-select"]') as HTMLElement
    condNode.click()
    await flushUi()
    const cards = Array.from(container!.querySelectorAll(
      '[data-testid="approval-canvas-inspector"] [data-testid="approval-condition-branch"]',
    ))
    expect(cards).toHaveLength(3)
    for (const card of cards) {
      expect(card.querySelector('[data-testid="approval-condition-branch-remove"]')).not.toBeNull()
    }
    expect(container!.querySelector(
      '[data-testid="approval-condition-default-branch"] [data-testid="approval-condition-branch-remove"]',
    )).toBeNull()
  })

  // P1-2 (adversarial gate, M8 honesty): the default-card copy must never assert a default flow
  // that doesn't exist. `conditionEdit.ts` maps an absent `config.defaultEdgeKey` to `''`, and
  // `ApprovalGraphExecutor.resolveConditionTarget` falls through to the FIRST outgoing edge when
  // no default is designated — never an undefined "default flow". Positive control: a real
  // `defaultEdgeKey` renders the default-flow copy.
  // Same predicate also gates the condition-inspector header hint (advisor-caught follow-on: the
  // header's verbatim "...全部不满足时走默认分支。" is the SAME false claim when no default is
  // configured, so it must be gated identically — visibility, not the verbatim string, is gated).
  it('P1-D/P1-2: default branch card AND header hint render the default-flow claim when defaultEdgeKey is set (positive control)', async () => {
    setRouteParams({ id: 'tpl_default_copy' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildThreeBranchConditionGraph() }))
    await mountView()
    await flushUi()

    const defaultCard = container!.querySelector('[data-testid="approval-condition-default-branch"]') as HTMLElement
    expect(defaultCard).not.toBeNull()
    const copy = defaultCard.querySelector('[data-testid="approval-condition-default-copy"]')
    expect(copy?.textContent?.trim()).toBe('未满足其他条件时进入默认流程')
    expect(defaultCard.querySelector('[data-testid="approval-condition-default-copy-empty"]')).toBeNull()

    const hints = container!.querySelectorAll('[data-testid="approval-condition-order-hint"]')
    expect(hints).toHaveLength(1) // "lives once" — D0 §4.1
    expect(hints[0].textContent?.trim()).toBe('分支按优先级从上到下依次判断，全部不满足时走默认分支。')
  })

  // Negative test: no `defaultEdgeKey` configured must NOT claim a default flow exists ANYWHERE in
  // this panel — neither the default card nor the header hint — it must render the honest
  // empty-state line instead, matching real executor routing (first outgoing edge, i.e. 优先级 1's
  // branch, not an undefined "default").
  it('P1-D/P1-2: default branch card renders the honest empty-state line AND the header hint is absent when no defaultEdgeKey is set (negative test)', async () => {
    setRouteParams({ id: 'tpl_no_default' })
    const graph = buildThreeBranchConditionGraph()
    const cond = graph.nodes.find((n: any) => n.key === 'cond_1') as any
    delete cond.config.defaultEdgeKey
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: graph }))
    await mountView()
    await flushUi()

    const defaultCard = container!.querySelector('[data-testid="approval-condition-default-branch"]') as HTMLElement
    expect(defaultCard).not.toBeNull()
    expect(defaultCard.querySelector('[data-testid="approval-condition-default-copy"]')).toBeNull() // NOT the default-flow claim
    const emptyCopy = defaultCard.querySelector('[data-testid="approval-condition-default-copy-empty"]')
    expect(emptyCopy?.textContent?.trim()).toBe(
      '未指定默认分支：所有条件都不满足时，流程走向不确定，请指定默认分支。',
    )
    // The header hint asserts the SAME "...走默认分支" fact — must not render it either.
    expect(container!.querySelectorAll('[data-testid="approval-condition-order-hint"]')).toHaveLength(0)
  })

  // P2-6 (D0 §4.1, verbatim): priority chips must convey evaluation direction, and the condition
  // inspector header carries the mandated evaluation-order hint exactly once.
  it('P1-D/P2-6: priority-1 chip carries the "最高" direction cue and the header hint is the verbatim D0 §4.1 string', async () => {
    setRouteParams({ id: 'tpl_priority_direction' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildThreeBranchConditionGraph() }))
    await mountView()
    await flushUi()

    const branchCards = Array.from(container!.querySelectorAll('[data-testid="approval-condition-branch"]'))
    const chipTexts = branchCards.map(
      (card) => card.querySelector('[data-testid="approval-condition-branch-priority"]')?.textContent?.trim(),
    )
    expect(chipTexts).toEqual(['优先级 1 最高', '优先级 2', '优先级 3'])

    const hints = container!.querySelectorAll('[data-testid="approval-condition-order-hint"]')
    expect(hints).toHaveLength(1) // "lives once" — D0 §4.1
    expect(hints[0].textContent?.trim()).toBe('分支按优先级从上到下依次判断，全部不满足时走默认分支。')
  })

  // P1-D (master §4 UI-3/UI-9, parent-lock §9/:276 gap): a compact 版本历史 navigation entry in the
  // authoring header, linking to the existing TemplateDetailView.vue version-history section. No new
  // version storage — pure navigation, gated on "saved template WITH at least one recorded version".
  it('P1-D: header 版本历史 link renders for a saved template with recorded history and navigates to the detail view', async () => {
    setRouteParams({ id: 'tpl_version_link' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ id: 'tpl_version_link', latestVersionId: 'ver_9' }))
    await mountView()
    await flushUi()

    const link = container!.querySelector('[data-testid="approval-template-version-history-link"]') as HTMLButtonElement
    expect(link).not.toBeNull()
    link.click()
    expect(pushSpy).toHaveBeenCalledWith({ path: '/approval-templates/tpl_version_link' })
  })

  it('P1-D: header 版本历史 link is absent for a brand-new (unsaved) template', async () => {
    setRouteParams({})
    await mountView()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-template-version-history-link"]')).toBeNull()
  })

  it('P1-D: header 版本历史 link is absent for a saved template with no recorded version yet', async () => {
    setRouteParams({ id: 'tpl_no_history' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ id: 'tpl_no_history', latestVersionId: null }))
    await mountView()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-template-version-history-link"]')).toBeNull()
  })

  it('promotes a blank linear template into graph authoring when a condition gateway is inserted', async () => {
    approvalCanvasV2.value = true
    await mountView()
    const insert = container!.querySelector('[data-testid^="approval-step-insert-condition-after-"]') as HTMLButtonElement
    insert.click()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-graph-view-toggle"]')).toBeNull()
    expect(container!.querySelectorAll('[data-testid="approval-canvas-node"]')).toHaveLength(6)
    const conditionNode = container!.querySelector(
      '[data-testid="approval-canvas-node"][data-node-type="condition"] [data-testid="approval-canvas-node-select"]',
    ) as HTMLButtonElement
    expect(conditionNode).not.toBeNull()
    conditionNode.click()
    await flushUi()
    const field = container!.querySelector(
      '[data-testid="approval-canvas-inspector"] [data-testid="approval-condition-rule-field"]',
    ) as HTMLSelectElement
    field.value = 'field_1'
    field.dispatchEvent(new Event('change'))
    setInput('approval-template-name', '条件审批')
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(createTemplateSpy).toHaveBeenCalledTimes(1)
    const graph = (createTemplateSpy.mock.calls[0]?.[0] as any).approvalGraph
    const condition = graph.nodes.find((candidate: any) => candidate.type === 'condition')
    expect(condition.config.branches[0].rules[0].fieldId).toBe('field_1')
    expect(graph.edges.some((edge: any) => edge.key === condition.config.defaultEdgeKey)).toBe(true)
  })

  it('promotes a blank linear template into a two-branch parallel graph and edits its join mode', async () => {
    approvalCanvasV2.value = true
    await mountView()
    const insert = container!.querySelector('[data-testid^="approval-step-insert-parallel-after-"]') as HTMLButtonElement
    insert.click()
    await flushUi()
    expect(container!.querySelectorAll('[data-testid="approval-canvas-node"]')).toHaveLength(6)
    const parallelNode = container!.querySelector(
      '[data-testid="approval-canvas-node"][data-node-type="parallel"] [data-testid="approval-canvas-node-select"]',
    ) as HTMLButtonElement
    expect(parallelNode).not.toBeNull()
    parallelNode.click()
    await flushUi()
    const joinMode = container!.querySelector(
      '[data-testid="approval-canvas-inspector"] [data-testid="approval-parallel-join-mode"]',
    ) as HTMLSelectElement
    joinMode.value = 'any'
    joinMode.dispatchEvent(new Event('change'))
    setInput('approval-template-name', '并行审批')
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    const graph = (createTemplateSpy.mock.calls[0]?.[0] as any).approvalGraph
    const parallel = graph.nodes.find((candidate: any) => candidate.type === 'parallel')
    expect(parallel.config.joinMode).toBe('any')
    expect(parallel.config.branches).toHaveLength(2)
    expect(graph.edges.filter((edge: any) => edge.source === parallel.key)).toHaveLength(2)
  })

  it('keeps approval mode, self-approval, and field permissions editable in graph authoring', async () => {
    setRouteParams({ id: 'tpl_graph_policy' })
    getTemplateSpy.mockResolvedValue(
      buildTemplate({
        approvalGraph: buildG5ComplexGraph({
          assigneeSources: [{ kind: 'direct_manager' }],
          approvalMode: 'single',
          emptyAssigneePolicy: 'error',
        }),
      }),
    )
    await mountView()
    await flushUi()
    const mode = container!.querySelector('[data-testid="approval-node-mode"]') as HTMLSelectElement
    mode.value = 'all'
    mode.dispatchEvent(new Event('change'))
    // W1-1a: the four-value same-person control replaced the 自审合并 checkbox on the canvas path too.
    const samePerson = container!.querySelector('[data-testid="approval-node-same-person-policy"]') as HTMLSelectElement
    expect(samePerson.value).toBe('default')
    samePerson.value = 'auto_skip'
    samePerson.dispatchEvent(new Event('change'))
    const fieldAccess = container!.querySelector('[data-testid="approval-node-field-access-amount"]') as HTMLSelectElement
    fieldAccess.value = 'hidden'
    fieldAccess.dispatchEvent(new Event('change'))
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    const graph = (updateTemplateSpy.mock.calls[0]?.[1] as any).approvalGraph
    const approval = graph.nodes.find((candidate: any) => candidate.key === 'approval_1')
    expect(approval.config.approvalMode).toBe('all')
    // Implementer default (a): 'auto_skip' writes samePersonPolicy AND keeps the shipped carrier in sync.
    expect(approval.config.autoApprovalPolicy).toEqual({ mergeWithRequester: true, samePersonPolicy: 'auto_skip' })
    expect(approval.config.fieldPermissions).toEqual([{ fieldId: 'amount', access: 'hidden' }])
  })

  // ── W1-1a (Lock-4 F4-B / F4-C) — the CANVAS-path node config editor (flag-off structured list
  // mounts the same ApprovalGraphNodeConfigEditor the Canvas inspector hosts). Directory fetches are
  // not mocked in this file, so picker options come from the view's own placeholder synthesis for the
  // persisted ids (`ensure*OptionVisible`) — the same mechanism the shipped static_role picker uses.
  it('W1-1a canvas: designated targets + the four-value same-person control hydrate, edit and save through the node config editor', async () => {
    setRouteParams({ id: 'tpl_w11a_canvas' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildG5ComplexGraph({
        assigneeSources: [{ kind: 'direct_manager' }],
        approvalMode: 'single',
        emptyAssigneePolicy: 'designated',
        emptyAssigneeFallback: { userIds: ['u-fallback'], roleIds: ['approval-admin'] },
        autoApprovalPolicy: { mergeWithRequester: true },
      }),
    }))
    await mountView()
    await flushUi()

    const emptyPolicy = container!.querySelector('[data-testid="approval-node-empty-policy"]') as HTMLSelectElement
    expect(emptyPolicy.value).toBe('designated')
    expect(Array.from(emptyPolicy.options).map((option) => option.value)).toEqual(['error', 'auto-approve', 'designated'])
    const userPicker = container!.querySelector('[data-testid="approval-node-empty-fallback-user-picker"]') as HTMLSelectElement
    const rolePicker = container!.querySelector('[data-testid="approval-node-empty-fallback-role-picker"]') as HTMLSelectElement
    expect(userPicker.value).toBe('u-fallback')
    expect(rolePicker.value).toBe('approval-admin')
    // C7 raw-id census spirit: a hydrated target the directory page has not loaded renders a business
    // placeholder label, never the raw id.
    expect(userPicker.textContent).not.toContain('u-fallback')
    expect(rolePicker.textContent).not.toContain('approval-admin')
    expect(container!.querySelector('[data-testid="approval-node-empty-fallback-hint"]')).not.toBeNull()

    const samePerson = container!.querySelector('[data-testid="approval-node-same-person-policy"]') as HTMLSelectElement
    expect(samePerson.value).toBe('auto_skip')
    expect(container!.querySelector('[data-testid="approval-node-same-person-transfer-hint"]')).toBeNull()
    samePerson.value = 'transfer_direct_manager'
    samePerson.dispatchEvent(new Event('change'))
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-node-same-person-transfer-hint"]')!.textContent)
      .toBe(W11A_SAME_PERSON_TRANSFER_HINT_TEXT)

    // Drop the user target, keep the role (one side at a time).
    for (const option of Array.from(userPicker.options)) option.selected = false
    userPicker.dispatchEvent(new Event('change'))
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const graph = (updateTemplateSpy.mock.calls[0]?.[1] as any).approvalGraph
    const approval = graph.nodes.find((candidate: any) => candidate.key === 'approval_1')
    expect(approval.config.emptyAssigneePolicy).toBe('designated')
    expect(approval.config.emptyAssigneeFallback).toEqual({ roleIds: ['approval-admin'] })
    // INVARIANT (default (a)): leaving 自动通过 deleted the shipped carrier — no co-present merge flag.
    expect(approval.config.autoApprovalPolicy).toEqual({ samePersonPolicy: 'transfer_direct_manager' })
  })

  it('W1-1a canvas: clearing every designated target blocks 保存草稿 with the B-s10 preview (nothing reaches the server)', async () => {
    setRouteParams({ id: 'tpl_w11a_canvas_bs10' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildG5ComplexGraph({
        assigneeSources: [{ kind: 'direct_manager' }],
        approvalMode: 'single',
        emptyAssigneePolicy: 'designated',
        emptyAssigneeFallback: { roleIds: ['approval-admin'] },
      }),
    }))
    await mountView()
    await flushUi()

    const rolePicker = container!.querySelector('[data-testid="approval-node-empty-fallback-role-picker"]') as HTMLSelectElement
    for (const option of Array.from(rolePicker.options)) option.selected = false
    rolePicker.dispatchEvent(new Event('change'))
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(0)
    const summary = container!.querySelector('[data-testid="approval-template-validation-summary"]')
    expect(summary).not.toBeNull()
    expect(summary!.textContent).toContain('转交指定人员')
    expect(summary!.textContent).not.toContain('approval-admin')
  })

  // ── W1-1a — the LINEAR step editor (flag off, linear template). ─────────────────────────────
  it('W1-1a linear: a persisted designated role + transfer_dept_head hydrate; 默认 drops the node policy; the fallback re-saves verbatim', async () => {
    setRouteParams({ id: 'tpl_w11a_linear' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          {
            key: 'approval_1',
            type: 'approval',
            name: '审批人 1',
            config: {
              assigneeSources: [{ kind: 'form_field_user', fieldId: 'reviewer' }],
              approvalMode: 'single',
              emptyAssigneePolicy: 'designated',
              emptyAssigneeFallback: { userIds: ['u-fallback'], roleIds: ['approval-admin'] },
              autoApprovalPolicy: { samePersonPolicy: 'transfer_dept_head' },
            },
          },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
          { key: 'edge-approval_1-end', source: 'approval_1', target: 'end' },
        ],
      },
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull()
    const emptyPolicy = container!.querySelector('[data-testid="approval-step-empty-policy"]') as HTMLSelectElement
    expect(emptyPolicy.value).toBe('designated')
    const rolePicker = container!.querySelector('[data-testid="approval-step-empty-fallback-role-picker"]') as HTMLSelectElement
    expect(rolePicker.value).toBe('approval-admin')
    const userPicker = container!.querySelector('[data-testid="approval-step-empty-fallback-user-picker"]') as HTMLSelectElement
    expect(userPicker.value).toBe('u-fallback')
    // C7 raw-id census spirit (the lexical census does not scan `:label` bindings): hydrated targets
    // the directory page has not loaded render a business placeholder label, never the raw id.
    expect(userPicker.textContent).not.toContain('u-fallback')
    expect(rolePicker.textContent).not.toContain('approval-admin')
    const samePerson = container!.querySelector('[data-testid="approval-step-same-person-policy"]') as HTMLSelectElement
    expect(samePerson.value).toBe('transfer_dept_head')
    expect(Array.from(samePerson.options).map((option) => option.value))
      .toEqual(['default', 'self_approve', 'auto_skip', 'transfer_direct_manager', 'transfer_dept_head'])
    // Gate r2 P3-1 (Lock-4 L4:130-132): the empty-assignee fallback is CONDITIONAL on the node having no
    // assignee left. Restated here, not imported, so reverting the copy reddens this pin.
    expect(container!.querySelector('[data-testid="approval-step-same-person-transfer-hint"]')!.textContent)
      .toBe(W11A_SAME_PERSON_TRANSFER_HINT_TEXT)

    samePerson.value = 'default'
    samePerson.dispatchEvent(new Event('change'))
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-step-same-person-transfer-hint"]')).toBeNull()

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const config = (updateTemplateSpy.mock.calls[0]?.[1] as any).approvalGraph.nodes[1].config
    expect('autoApprovalPolicy' in config).toBe(false)
    expect(config.emptyAssigneePolicy).toBe('designated')
    expect(config.emptyAssigneeFallback).toEqual({ userIds: ['u-fallback'], roleIds: ['approval-admin'] })
  })

  // Gate r2 P2-2: the blocked half alone was an absence assertion without a positive control (Lock-4
  // §3, L4:285-286), and it stayed green with the linear picker write-through removed (mutation E1e).
  // The test now also CHOOSES a role and a user through the typed pickers and asserts the save goes
  // through carrying exactly those targets. The directory is served through the fetch seam: roles by
  // the mount-time load, users by the picker's own search.
  it("W1-1a linear: choosing 转交指定人员 renders the typed pickers and blocks save until a target is chosen", async () => {
    const fetchSpy = stubDirectoryFetch({
      users: [{ id: 'u-pick', name: '目录用户', email: '' }],
      roles: [{ id: 'role-pick', name: '审批管理员' }],
    })
    await mountView()
    setInput('approval-template-name', '报销审批')
    const emptyPolicy = container!.querySelector('[data-testid="approval-step-empty-policy"]') as HTMLSelectElement
    expect(container!.querySelector('[data-testid="approval-step-empty-fallback-role-picker"]')).toBeNull()
    emptyPolicy.value = 'designated'
    emptyPolicy.dispatchEvent(new Event('change'))
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-step-empty-fallback-user-picker"]')).not.toBeNull()
    expect(container!.querySelector('[data-testid="approval-step-empty-fallback-role-picker"]')).not.toBeNull()
    expect(container!.querySelector('[data-testid="approval-step-empty-fallback-hint"]')).not.toBeNull()

    const saveButton = container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement
    saveButton.click()
    await flushUi()
    expect(createTemplateSpy).toHaveBeenCalledTimes(0)
    expect(container!.querySelector('[data-testid="approval-template-validation-summary"]')!.textContent).toContain('转交指定人员')

    // Positive control: choose a role and a user through the typed pickers, then save again.
    const rolePicker = container!.querySelector('[data-testid="approval-step-empty-fallback-role-picker"]') as HTMLSelectElement
    await vi.waitFor(() => expect(optionText(rolePicker, 'role-pick')).toBe('审批管理员'))
    pickOptions(rolePicker, ['role-pick'])
    await flushUi()
    const userPicker = container!.querySelector('[data-testid="approval-step-empty-fallback-user-picker"]') as HTMLSelectElement
    openUserPicker(userPicker)
    await vi.waitFor(() => expect(optionText(userPicker, 'u-pick')).toBe('目录用户'))
    expect(directoryUserSearchCount(fetchSpy)).toBe(1)
    pickOptions(userPicker, ['u-pick'])
    await flushUi()

    saveButton.click()
    await flushUi()
    expect(createTemplateSpy).toHaveBeenCalledTimes(1)
    const config = (createTemplateSpy.mock.calls[0]?.[0] as any).approvalGraph.nodes
      .find((node: any) => node.key === 'approval_1').config
    expect({ emptyAssigneePolicy: config.emptyAssigneePolicy, emptyAssigneeFallback: config.emptyAssigneeFallback })
      .toStrictEqual({ emptyAssigneePolicy: 'designated', emptyAssigneeFallback: { userIds: ['u-pick'], roleIds: ['role-pick'] } })
  })

  // ── W1-1a gate r2 P2-1 (C7: a fallback chip never shows a raw id). `searchUsers` REPLACES the shared
  // user list with the new page, and Element Plus labels a selected value that has no option with the
  // raw value (`useSelect.getOption`). The fallback ids are re-ensured into the list only while the
  // policy is 'designated': after a search (`onUserSearch`), on hydrate / pick (`syncStepOptions`,
  // `syncApprovalNodeOptions`), and, since this round, on every empty-assignee-policy change. The stub
  // renders NOTHING for an option-less value, so these pins assert that the `<option value=id>` is
  // present and reads 未知用户 — never the mere absence of the id from the picker text.
  function buildW11aLinearTemplate(config: Record<string, unknown>) {
    return buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          { key: 'approval_1', type: 'approval', name: '审批人 1', config: config as ApprovalNodeConfig },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
          { key: 'edge-approval_1-end', source: 'approval_1', target: 'end' },
        ],
      },
    })
  }

  // Pins the `onUserSearch` designated loop (mutation X7c): the picker stays mounted, so only that loop
  // can put the hydrated target back after the page replaced the list.
  it('W1-1a linear (gate r2 P2-1): a user search while 转交指定人员 stays selected keeps the hydrated fallback target as a 未知用户 option', async () => {
    const fetchSpy = stubDirectoryFetch({ users: [{ id: 'u-page', name: '页面用户', email: '' }] })
    setRouteParams({ id: 'tpl_w11a_c7_linear_search' })
    getTemplateSpy.mockResolvedValue(buildW11aLinearTemplate({
      assigneeSources: [{ kind: 'form_field_user', fieldId: 'reviewer' }],
      approvalMode: 'single',
      emptyAssigneePolicy: 'designated',
      emptyAssigneeFallback: { userIds: ['u-fallback'] },
    }))
    await mountView()
    await flushUi()
    const userPicker = () => container!.querySelector('[data-testid="approval-step-empty-fallback-user-picker"]') as HTMLSelectElement
    expect(optionText(userPicker(), 'u-fallback')).toBe('未知用户')

    openUserPicker(userPicker())
    // Positive control: the search ran and its page replaced the list (the page user is labelled).
    await vi.waitFor(() => expect(optionText(userPicker(), 'u-page')).toBe('页面用户'))
    expect(directoryUserSearchCount(fetchSpy)).toBe(1)
    expect(optionText(userPicker(), 'u-fallback')).toBe('未知用户')
  })

  // Pins the policy-change re-sync (the linear select's @change): switching away unmounts the pickers
  // while the draft keeps the target (default (g)); a search in between drops its placeholder option;
  // only a re-sync on the switch back restores it.
  it('W1-1a linear (gate r2 P2-1): switching 空审批人策略 away, searching, and back re-syncs the retained fallback target as a 未知用户 option', async () => {
    const fetchSpy = stubDirectoryFetch({ users: [{ id: 'u-page', name: '页面用户', email: '' }] })
    setRouteParams({ id: 'tpl_w11a_c7_linear_switch' })
    getTemplateSpy.mockResolvedValue(buildW11aLinearTemplate({
      assigneeSources: [{ kind: 'static_user', userIds: ['u-page'] }],
      approvalMode: 'single',
      emptyAssigneePolicy: 'designated',
      emptyAssigneeFallback: { userIds: ['u-fallback'] },
    }))
    await mountView()
    await flushUi()
    const fallbackPicker = () => container!.querySelector('[data-testid="approval-step-empty-fallback-user-picker"]') as HTMLSelectElement | null
    const emptyPolicy = () => container!.querySelector('[data-testid="approval-step-empty-policy"]') as HTMLSelectElement
    expect(optionText(fallbackPicker()!, 'u-fallback')).toBe('未知用户')

    emptyPolicy().value = 'error'
    emptyPolicy().dispatchEvent(new Event('change'))
    await flushUi()
    expect(fallbackPicker()).toBeNull()

    // A search through the step's own source picker; the page omits the retained target.
    const sourcePicker = container!.querySelector('[data-testid="approval-step-user-picker"]') as HTMLSelectElement
    openUserPicker(sourcePicker)
    await vi.waitFor(() => expect(optionText(sourcePicker, 'u-page')).toBe('页面用户'))
    expect(directoryUserSearchCount(fetchSpy)).toBe(1)
    // Precondition that makes the last assertion discriminating: the search really dropped the
    // retained target's option (it is re-ensured only while the policy is 'designated').
    expect(optionText(sourcePicker, 'u-fallback')).toBeNull()

    emptyPolicy().value = 'designated'
    emptyPolicy().dispatchEvent(new Event('change'))
    await flushUi()
    expect(fallbackPicker()).not.toBeNull()
    expect(optionText(fallbackPicker()!, 'u-fallback')).toBe('未知用户')
  })

  // Canvas twin of the search pin: `onUserSearch` re-syncs every approval node through
  // `syncApprovalNodeOptions`, whose designated branch puts the hydrated target back.
  it('W1-1a canvas (gate r2 P2-1): a user search while 转交指定人员 stays selected keeps the hydrated fallback target as a 未知用户 option', async () => {
    const fetchSpy = stubDirectoryFetch({ users: [{ id: 'u-page', name: '页面用户', email: '' }] })
    setRouteParams({ id: 'tpl_w11a_c7_canvas_search' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildG5ComplexGraph({
        assigneeSources: [{ kind: 'direct_manager' }],
        approvalMode: 'single',
        emptyAssigneePolicy: 'designated',
        emptyAssigneeFallback: { userIds: ['u-fallback'] },
      }),
    }))
    await mountView()
    await flushUi()
    const userPicker = () => container!.querySelector('[data-testid="approval-node-empty-fallback-user-picker"]') as HTMLSelectElement
    expect(optionText(userPicker(), 'u-fallback')).toBe('未知用户')

    openUserPicker(userPicker())
    await vi.waitFor(() => expect(optionText(userPicker(), 'u-page')).toBe('页面用户'))
    expect(directoryUserSearchCount(fetchSpy)).toBe(1)
    expect(optionText(userPicker(), 'u-fallback')).toBe('未知用户')
  })

  // Pins the canvas policy-change re-sync (`setApprovalNodeEmptyPolicy` → `syncApprovalNodeOptions`).
  it('W1-1a canvas (gate r2 P2-1): switching 空审批人策略 away, searching, and back re-syncs the retained fallback target as a 未知用户 option', async () => {
    const fetchSpy = stubDirectoryFetch({ users: [{ id: 'u-page', name: '页面用户', email: '' }] })
    setRouteParams({ id: 'tpl_w11a_c7_canvas_switch' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildG5ComplexGraph({
        assigneeSources: [{ kind: 'static_user', userIds: ['u-page'] }],
        approvalMode: 'single',
        emptyAssigneePolicy: 'designated',
        emptyAssigneeFallback: { userIds: ['u-fallback'] },
      }),
    }))
    await mountView()
    await flushUi()
    const fallbackPicker = () => container!.querySelector('[data-testid="approval-node-empty-fallback-user-picker"]') as HTMLSelectElement | null
    const emptyPolicy = () => container!.querySelector('[data-testid="approval-node-empty-policy"]') as HTMLSelectElement
    expect(optionText(fallbackPicker()!, 'u-fallback')).toBe('未知用户')

    emptyPolicy().value = 'error'
    emptyPolicy().dispatchEvent(new Event('change'))
    await flushUi()
    expect(fallbackPicker()).toBeNull()

    const sourcePicker = container!.querySelector('[data-testid="approval-node-source-user-picker"]') as HTMLSelectElement
    openUserPicker(sourcePicker)
    await vi.waitFor(() => expect(optionText(sourcePicker, 'u-page')).toBe('页面用户'))
    expect(directoryUserSearchCount(fetchSpy)).toBe(1)
    expect(optionText(sourcePicker, 'u-fallback')).toBeNull()

    emptyPolicy().value = 'designated'
    emptyPolicy().dispatchEvent(new Event('change'))
    await flushUi()
    expect(fallbackPicker()).not.toBeNull()
    expect(optionText(fallbackPicker()!, 'u-fallback')).toBe('未知用户')
  })

  it('W1-1a linear (gate X-3): an off-enum persisted samePersonPolicy opens read-only, the control shows an honest label — never the raw value', async () => {
    setRouteParams({ id: 'tpl_w11a_x3' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          {
            key: 'approval_1',
            type: 'approval',
            name: '审批人 1',
            config: {
              assigneeSources: [{ kind: 'form_field_user', fieldId: 'reviewer' }],
              approvalMode: 'single',
              emptyAssigneePolicy: 'error',
              autoApprovalPolicy: { samePersonPolicy: 'transfer_to_ceo' },
            },
          },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
          { key: 'edge-approval_1-end', source: 'approval_1', target: 'end' },
        ],
      },
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).not.toBeNull()
    const samePerson = container!.querySelector('[data-testid="approval-step-same-person-policy"]') as HTMLSelectElement
    expect(samePerson.disabled).toBe(true)
    expect(samePerson.value).toBe('__unknown__')
    expect(samePerson.textContent).not.toContain('transfer_to_ceo')
    expect((container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).disabled).toBe(true)
  })

  // Gate r1 P3-1 — X-3 says read-only "on BOTH the linear and canvas paths"; the linear test above is
  // the mounted linear pin, this is the mounted CANVAS pin (flag-off structured list hosting the same
  // ApprovalGraphNodeConfigEditor the Canvas inspector hosts). The component's own belt (an unknown
  // value disables the control even under an editable host) is pinned separately by a direct mount
  // with `readOnly: false` in approval-template-authoring-canvas-inspector.spec.ts.
  it('W1-1a canvas (gate X-3): an off-enum persisted samePersonPolicy opens the complex template read-only, the node control shows an honest label — never the raw value', async () => {
    setRouteParams({ id: 'tpl_w11a_canvas_x3' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildG5ComplexGraph({
        assigneeSources: [{ kind: 'direct_manager' }],
        approvalMode: 'single',
        emptyAssigneePolicy: 'error',
        autoApprovalPolicy: { samePersonPolicy: 'transfer_to_ceo' },
      }),
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).not.toBeNull()
    const samePerson = container!.querySelector('[data-testid="approval-node-same-person-policy"]') as HTMLSelectElement
    expect(samePerson).not.toBeNull()
    expect(samePerson.disabled).toBe(true)
    expect(samePerson.value).toBe('__unknown__')
    expect(samePerson.textContent).not.toContain('transfer_to_ceo')
    expect((container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).disabled).toBe(true)
  })

  it('W1-1a canvas (gate X-3 positive control): the same complex fixture with a KNOWN samePersonPolicy opens editable', async () => {
    setRouteParams({ id: 'tpl_w11a_canvas_x3_known' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildG5ComplexGraph({
        assigneeSources: [{ kind: 'direct_manager' }],
        approvalMode: 'single',
        emptyAssigneePolicy: 'error',
        autoApprovalPolicy: { samePersonPolicy: 'transfer_dept_head' },
      }),
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull()
    const samePerson = container!.querySelector('[data-testid="approval-node-same-person-policy"]') as HTMLSelectElement
    expect(samePerson.disabled).toBe(false)
    expect(samePerson.value).toBe('transfer_dept_head')
    expect((container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).disabled).toBe(false)
  })

  // Gate r1 NIT-1 / NIT-2 on the LINEAR path: a node that already carries another node-level
  // auto-approval key (API-authored; allowlisted, so the template stays editable) overrides the
  // template tier whatever the same-person control shows — the 默认 label and the hint say so, and
  // an untouched save keeps the sibling (no flatten).
  it('W1-1a linear (gate r1 NIT-1/NIT-2): a node with a sibling auto-approval key shows the neutral 默认 label + the already-overrides hint, and re-saves the sibling untouched', async () => {
    setRouteParams({ id: 'tpl_w11a_linear_sibling' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          {
            key: 'approval_1',
            type: 'approval',
            name: '审批人 1',
            config: {
              assigneeSources: [{ kind: 'form_field_user', fieldId: 'reviewer' }],
              approvalMode: 'single',
              emptyAssigneePolicy: 'error',
              autoApprovalPolicy: { dedupeHistoricalApprover: true },
            },
          },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
          { key: 'edge-approval_1-end', source: 'approval_1', target: 'end' },
        ],
      },
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull()
    const samePerson = container!.querySelector('[data-testid="approval-step-same-person-policy"]') as HTMLSelectElement
    expect(samePerson.disabled).toBe(false)
    expect(samePerson.value).toBe('default')
    expect(samePerson.options[0]!.textContent).toBe('默认（本节点已有单独的自动审批设置）')
    expect(container!.querySelector('[data-testid="approval-step-same-person-hint"]')!.textContent)
      .toBe('本节点已有单独的自动审批设置，模板级「审批人去重」不作用于本节点。')

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const config = (updateTemplateSpy.mock.calls[0]?.[1] as any).approvalGraph.nodes[1].config
    expect(config.autoApprovalPolicy).toEqual({ dedupeHistoricalApprover: true })
  })

  it('FC-2 wiring: switching a condition branch to formula writes formula to the save payload while topology stays byte-identical', async () => {
    setRouteParams({ id: 'tpl_formula_condition' })
    const graph = {
      nodes: [
        { key: 'start', type: 'start', name: '发起', config: {} },
        { key: 'cond_1', type: 'condition', name: '金额判断', config: { branches: [{ edgeKey: 'e-high', rules: [{ fieldId: 'amount', operator: 'gte', value: 1000 }] }], defaultEdgeKey: 'e-low' } },
        { key: 'approval_high', type: 'approval', name: '高额审批', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'end', type: 'end', name: '结束', config: {} },
      ],
      edges: [
        { key: 'e-start-c', source: 'start', target: 'cond_1' },
        { key: 'e-high', source: 'cond_1', target: 'approval_high' },
        { key: 'e-low', source: 'cond_1', target: 'end' },
        { key: 'e-high-end', source: 'approval_high', target: 'end' },
      ],
    }
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: graph }))
    await mountView()
    await flushUi()

    const modeSelect = container!.querySelector('[data-testid="approval-condition-predicate-mode"]') as HTMLSelectElement
    expect(modeSelect.value).toBe('rules')
    modeSelect.value = 'formula'
    modeSelect.dispatchEvent(new Event('change'))
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-condition-formula-insert-sum"]')).not.toBeNull()
    const expression = container!.querySelector('[data-testid="approval-condition-formula-expression"]') as HTMLInputElement
    expression.value = '{amount} >= 5000'
    expression.dispatchEvent(new Event('input'))
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    const conditionNode = payload.approvalGraph.nodes.find((node: any) => node.key === 'cond_1')
    expect(conditionNode.config).toEqual({
      branches: [{ edgeKey: 'e-high', rules: [], formula: { expression: '{amount} >= 5000' } }],
      defaultEdgeKey: 'e-low',
    })
    expect(payload.approvalGraph.nodes.find((node: any) => node.key === 'approval_high')).toEqual(graph.nodes[2])
    expect(payload.approvalGraph.edges).toEqual(graph.edges)
  })

  // Test report 2026-10-08, T4a (+E1): the 试运行 form's shared date/datetime inputs keep the
  // original format, default-time and placeholder wiring. The datetime adapter is doubled at its
  // contract boundary; the real MsDatePicker and ApprovalRangeInput stay mounted in this spec.
  it('T4a: the 试运行 date picker binds YYYY-MM-DD and the datetime picker binds minute format, a minute-truncated default time and a date-and-time placeholder', async () => {
    setRouteParams({ id: 'tpl_tryrun_dates' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: {
        fields: [
          { id: 'trip_day', type: 'date', label: '出发日期' },
          { id: 'meet_at', type: 'datetime', label: '会议时间' },
          { id: 'land_at', type: 'datetime', label: '落地时间', placeholder: '请填写航班落地时间' },
        ],
      } as any,
    }))
    await mountView()
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-template-section-review"]') as HTMLButtonElement).click()
    await flushUi()

    const panel = container!.querySelector('[data-testid="approval-template-tryrun-panel"]')
    expect(panel).not.toBeNull()
    const pickers = Array.from(panel!.querySelectorAll('el-date-picker, .ms-date__input'))
    const datePicker = pickers.find((el) => el.getAttribute('value-format') === 'YYYY-MM-DD')
    const datetimePickers = pickers.filter((el) => el.getAttribute('type') === 'datetime')
    expect(datePicker).toBeTruthy()
    expect(datetimePickers).toHaveLength(2)

    expect(datePicker!.getAttribute('value-format')).toBe('YYYY-MM-DD')
    for (const picker of datetimePickers) {
      expect(picker.getAttribute('format')).toBe('YYYY-MM-DD HH:mm')
      const defaultTime = new Date(picker.getAttribute('default-time') ?? '')
      expect(Number.isNaN(defaultTime.getTime())).toBe(false)
      expect(defaultTime.getSeconds()).toBe(0)
    }
    expect(datetimePickers[0].getAttribute('placeholder')).toBe('请选择日期和时间')
    // An author-written placeholder still wins.
    expect(datetimePickers[1].getAttribute('placeholder')).toBe('请填写航班落地时间')
  })

  function tryRunButton(): HTMLButtonElement {
    return container!.querySelector('button[data-testid="approval-template-tryrun-button"]') as HTMLButtonElement
  }

  async function openTryRun(): Promise<void> {
    ;(container!.querySelector('[data-testid="approval-template-section-review"]') as HTMLButtonElement).click()
    await flushUi()
  }

  function rangeOnlyTemplate(dateType: string): ApprovalTemplateDetailDTO {
    return buildTemplate({
      formSchema: {
        fields: [{
          id: 'trip',
          type: 'date_range',
          label: '行程日期',
          props: { dateType, startLabel: '离开', endLabel: '返回', durationLabel: '行程时长' },
        }],
      } as any,
    })
  }

  it('D5: clearing both ends omits the optional range from the template try-run', async () => {
    const template = rangeOnlyTemplate('date')
    setRouteParams({ id: template.id })
    getTemplateSpy.mockResolvedValue(template)
    previewTemplateRouteSpy.mockResolvedValue({ route: [], truncated: false })
    await mountView()
    await openTryRun()

    setInput('approval-date-range-start', '2026-12-20')
    await flushUi()
    setInput('approval-date-range-end', '2026-12-22')
    await flushUi()
    expect(tryRunButton().disabled).toBe(false)
    setInput('approval-date-range-start', '')
    await flushUi()
    expect(tryRunButton().disabled).toBe(true)
    setInput('approval-date-range-end', '')
    await flushUi()
    expect(tryRunButton().disabled).toBe(false)
    tryRunButton().click()
    await flushUi()
    expect(previewTemplateRouteSpy.mock.calls).toStrictEqual([[template.id, { sampleFormData: {} }]])
  })

  it('D5: whole-day range try-run submits civil endpoints, derives display-only duration, and invalidates stale previews on every edit', async () => {
    const { setLocale } = useLocale()
    setLocale('zh-CN')
    try {
      setRouteParams({ id: 'tpl_tryrun_date_range' })
      getTemplateSpy.mockResolvedValue(rangeOnlyTemplate('date'))
      previewTemplateRouteSpy.mockResolvedValue({ route: [], truncated: false })
      await mountView()
      await openTryRun()

      expect(container!.querySelector('[data-testid="approval-date-range-duration"]')?.textContent).toContain('行程时长')
      expect(container!.querySelector('[data-testid="approval-date-range-duration-value"]')?.textContent).toBe('-')
      setInput('approval-date-range-start', '2026-12-20')
      setInput('approval-date-range-end', '2026-12-22')
      await flushUi()
      expect(container!.querySelector('[data-testid="approval-date-range-duration-value"]')?.textContent).toBe('2 天')
      expect(tryRunButton().disabled).toBe(false)

      tryRunButton().click()
      await flushUi()
      expect(previewTemplateRouteSpy).toHaveBeenCalledTimes(1)
      expect(previewTemplateRouteSpy).toHaveBeenLastCalledWith('tpl_tryrun_date_range', {
        sampleFormData: { trip: { start: '2026-12-20', end: '2026-12-22' } },
      })
      expect(container!.querySelector('[data-testid="approval-template-tryrun-result"]')).not.toBeNull()
      expect(createTemplateSpy).not.toHaveBeenCalled()
      expect(updateTemplateSpy).not.toHaveBeenCalled()

      setInput('approval-date-range-end', '2026-12-23')
      await flushUi()
      expect(container!.querySelector('[data-testid="approval-template-tryrun-result"]')).toBeNull()
      tryRunButton().click()
      await flushUi()
      expect(previewTemplateRouteSpy).toHaveBeenCalledTimes(2)

      setInput('approval-date-range-end', '2027-02-29')
      await flushUi()
      expect(tryRunButton().disabled).toBe(true)
      expect(container!.querySelector('[data-testid="approval-template-tryrun-result"]')).toBeNull()
      tryRunButton().click()
      await flushUi()
      expect(previewTemplateRouteSpy).toHaveBeenCalledTimes(2)

      setInput('approval-date-range-end', '')
      await flushUi()
      expect(tryRunButton().disabled).toBe(true)
      tryRunButton().click()
      await flushUi()
      expect(previewTemplateRouteSpy).toHaveBeenCalledTimes(2)

      setInput('approval-date-range-end', '2026-12-24')
      await flushUi()
      expect(tryRunButton().disabled).toBe(false)
      tryRunButton().click()
      await flushUi()
      expect(previewTemplateRouteSpy).toHaveBeenCalledTimes(3)
      expect(previewTemplateRouteSpy).toHaveBeenLastCalledWith('tpl_tryrun_date_range', {
        sampleFormData: { trip: { start: '2026-12-20', end: '2026-12-24' } },
      })
    } finally {
      setLocale('en')
    }
  })

  it.each(['date_half_day', 'date_minute'])('offset-free spring gap %s preview keeps wall clock order', async (dateType) => {
    setRouteParams({ id: `tpl_tryrun_${dateType}` })
    getTemplateSpy.mockResolvedValue(rangeOnlyTemplate(dateType))
    previewTemplateRouteSpy.mockResolvedValue({ route: [], truncated: false })
    await mountView()
    await openTryRun()

    const start = container!.querySelector('[data-testid="approval-date-range-start"]') as HTMLInputElement
    const end = container!.querySelector('[data-testid="approval-date-range-end"]') as HTMLInputElement
    expect(start.placeholder).toBe('离开')
    expect(end.placeholder).toBe('返回')
    setInput('approval-date-range-start', '2026-03-08')
    setInput('approval-date-range-end', '2026-03-08')
    await flushUi()
    expect(tryRunButton().disabled).toBe(true)
    tryRunButton().click()
    await flushUi()
    expect(previewTemplateRouteSpy).not.toHaveBeenCalled()

    setInput('approval-date-range-start-time', '02:30')
    setInput('approval-date-range-end-time', '03:15')
    await flushUi()

    expect(tryRunButton().disabled).toBe(false)
    expect.soft(container!.querySelector('[data-testid="approval-date-range-duration-value"]')?.textContent).toMatch(/45 (分钟|min)/)
    tryRunButton().click()
    await flushUi()
    expect(previewTemplateRouteSpy).toHaveBeenCalledWith(`tpl_tryrun_${dateType}`, {
      sampleFormData: { trip: { start: '2026-03-08T02:30:00', end: '2026-03-08T03:15:00' } },
    })
  })

  it.each(['date_half_day', 'date_minute'])('D5: %s range try-run uses two real datetime groups and keeps offset-free seconds', async (dateType) => {
    setRouteParams({ id: `tpl_tryrun_${dateType}` })
    getTemplateSpy.mockResolvedValue(rangeOnlyTemplate(dateType))
    previewTemplateRouteSpy.mockResolvedValue({ route: [], truncated: false })
    await mountView()
    await openTryRun()

    const start = container!.querySelector('[data-testid="approval-date-range-start"]') as HTMLInputElement
    const end = container!.querySelector('[data-testid="approval-date-range-end"]') as HTMLInputElement
    expect(start.placeholder).toBe('离开')
    expect(end.placeholder).toBe('返回')
    setInput('approval-date-range-start', '2026-12-20')
    setInput('approval-date-range-end', '2026-12-20')
    await flushUi()
    expect(tryRunButton().disabled).toBe(true)
    tryRunButton().click()
    await flushUi()
    expect(previewTemplateRouteSpy).not.toHaveBeenCalled()

    setInput('approval-date-range-start-time', '09:00')
    setInput('approval-date-range-end-time', '10:30')
    await flushUi()

    expect(tryRunButton().disabled).toBe(false)
    expect(container!.querySelector('[data-testid="approval-date-range-duration-value"]')?.textContent).toMatch(/1 (小时 30 分钟|h 30 min)/)
    tryRunButton().click()
    await flushUi()
    expect(previewTemplateRouteSpy).toHaveBeenCalledTimes(1)
    expect(previewTemplateRouteSpy).toHaveBeenCalledWith(`tpl_tryrun_${dateType}`, {
      sampleFormData: {
        trip: { start: '2026-12-20T09:00:00', end: '2026-12-20T10:30:00' },
      },
    })
  })

  it('D5: a hidden invalid range does not block unrelated try-run fields, and blocks again when revealed', async () => {
    setRouteParams({ id: 'tpl_tryrun_hidden_range' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: {
        fields: [
          { id: 'show', type: 'text', label: '显示范围', placeholder: 'toggle-visibility' },
          {
            id: 'trip',
            type: 'date_range',
            label: '行程日期',
            props: { dateType: 'date', startLabel: '开始', endLabel: '结束' },
            visibilityRule: { fieldId: 'show', operator: 'eq', value: 'yes' },
          },
          { id: 'note', type: 'text', label: '备注' },
        ],
      } as any,
    }))
    previewTemplateRouteSpy.mockResolvedValue({ route: [], truncated: false })
    await mountView()
    await openTryRun()

    const toggle = container!.querySelector('input[placeholder="toggle-visibility"]') as HTMLInputElement
    toggle.value = 'yes'
    toggle.dispatchEvent(new Event('input'))
    await flushUi()
    setInput('approval-date-range-start', '2026-12-20')
    await flushUi()
    expect(tryRunButton().disabled).toBe(true)

    toggle.value = 'no'
    toggle.dispatchEvent(new Event('input'))
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-date-range-start"]')).toBeNull()
    expect(container!.querySelector('[data-testid="approval-template-tryrun-hidden-field"]')?.textContent).toContain('行程日期')
    expect(tryRunButton().disabled).toBe(false)
    tryRunButton().click()
    await flushUi()
    expect(previewTemplateRouteSpy).toHaveBeenCalledTimes(1)

    toggle.value = 'yes'
    toggle.dispatchEvent(new Event('input'))
    await flushUi()
    expect(tryRunButton().disabled).toBe(true)
  })

  it('D5: switching templates clears range drafts and invalid state instead of carrying them to the same field key', async () => {
    getTemplateSpy.mockImplementation(async (_id: string) => rangeOnlyTemplate('date'))
    setRouteParams({ id: 'tpl_range_a' })
    await mountView()
    await openTryRun()
    setInput('approval-date-range-start', '2026-12-20')
    await flushUi()
    expect(tryRunButton().disabled).toBe(true)

    setRouteParams({ id: 'tpl_range_b' })
    await flushUi()
    const start = container!.querySelector('[data-testid="approval-date-range-start"]') as HTMLInputElement
    expect(start.value).toBe('')
    expect(tryRunButton().disabled).toBe(false)
    expect(previewTemplateRouteSpy).not.toHaveBeenCalled()
  })

  it('D5: resetTryRunSample remounts an identical date field to clear an invalid draft and open panel', async () => {
    getTemplateSpy.mockImplementation(async (_id: string) => buildTemplate({
      formSchema: { fields: [{ id: 'day', type: 'date', label: '日期' }] } as any,
    }))
    setRouteParams({ id: 'tpl_date_reset_a' })
    await mountView()
    await openTryRun()

    const input = container!.querySelector('[data-testid="approval-template-tryrun-panel"] .ms-date__input') as HTMLInputElement
    input.value = '2027-02-29'
    input.dispatchEvent(new Event('input'))
    await flushUi()
    expect(tryRunButton().disabled).toBe(true)
    input.dispatchEvent(new Event('click'))
    await flushUi()
    expect(container!.querySelector('[data-ms-date-popup]')).not.toBeNull()

    setRouteParams({ id: 'tpl_date_reset_b' })
    await flushUi()
    const remounted = container!.querySelector('[data-testid="approval-template-tryrun-panel"] .ms-date__input') as HTMLInputElement
    expect(remounted.value).toBe('')
    expect(remounted.getAttribute('aria-invalid')).not.toBe('true')
    expect(container!.querySelector('[data-ms-date-popup]')).toBeNull()
    expect(tryRunButton().disabled).toBe(false)
  })

  const writeSession = (sub: string, tenantId: string) => {
    const token = `header.${btoa(JSON.stringify({ sub, tenantId }))}.signature`
    window.localStorage.setItem('auth_token', token)
    window.localStorage.setItem('jwt', token)
  }
  const requesterPicker = () => container!.querySelector(
    '[data-testid="approval-template-tryrun-requester-picker"]',
  ) as HTMLSelectElement

  it('D5: session switches clear try-run drafts, old errors and requester while a permission refresh keeps the draft', async () => {
    const announceSession = async (sub: string, tenantId: string) => {
      writeSession(sub, tenantId)
      notifyAuthPrincipalChange()
      await Promise.resolve()
      await flushUi()
    }
    const dateInput = () => container!.querySelector(
      '[data-testid="approval-template-tryrun-panel"] .ms-date__input',
    ) as HTMLInputElement
    const runWithDraft = async (day: string) => {
      requesterPicker().value = 'requester-a'
      requesterPicker().dispatchEvent(new Event('change'))
      dateInput().value = day
      dateInput().dispatchEvent(new Event('input'))
      await flushUi()
      tryRunButton().click()
      await flushUi()
      expect(previewTemplateRouteSpy).toHaveBeenLastCalledWith('tpl_tryrun_session', {
        sampleFormData: { day },
        sampleRequesterId: 'requester-a',
      })
      expect(container!.querySelector('[data-testid="approval-template-tryrun-error"]')?.textContent)
        .toContain('旧主体试运行错误')
    }
    const expectCleared = () => {
      expect(dateInput().value).toBe('')
      expect(requesterPicker().value).toBe('')
      expect(container!.querySelector('[data-testid="approval-template-tryrun-error"]')).toBeNull()
      expect(tryRunButton().disabled).toBe(false)
    }

    window.localStorage.clear()
    try {
      writeSession('user-a', 'org-a')
      setRouteParams({ id: 'tpl_tryrun_session' })
      getTemplateSpy.mockResolvedValue(buildTemplate({
        formSchema: { fields: [{ id: 'day', type: 'date', label: '日期' }] } as any,
      }))
      searchApprovalDirectoryUsersSpy.mockResolvedValue([
        { id: 'requester-a', name: '发起人甲', email: 'requester-a@example.test' },
      ])
      previewTemplateRouteSpy.mockRejectedValue(new Error('旧主体试运行错误'))
      await mountView()
      await openTryRun()
      await runWithDraft('2026-12-25')

      window.localStorage.setItem('user_permissions', JSON.stringify(['approval-templates:manage']))
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'user_permissions',
        newValue: window.localStorage.getItem('user_permissions'),
      }))
      notifyAuthPrincipalChange()
      await Promise.resolve()
      await flushUi()
      expect(dateInput().value).toBe('2026-12-25')

      await announceSession('user-b', 'org-a')
      expectCleared()

      await runWithDraft('2026-12-26')
      await announceSession('user-b', 'org-b')
      expectCleared()
      expect(previewTemplateRouteSpy).toHaveBeenCalledTimes(2)
    } finally {
      window.localStorage.clear()
    }
  })

  it('D5: restoring template permission after an invalid try-run date lets the author edit and run again', async () => {
    setRouteParams({ id: 'tpl_tryrun_permission_date' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: { fields: [{ id: 'day', type: 'date', label: '日期', required: false }] },
    }))
    previewTemplateRouteSpy.mockResolvedValue({ route: [], truncated: false })
    await mountView()
    await openTryRun()
    const dateInput = () => container!.querySelector(
      '[data-testid="approval-template-tryrun-panel"] .ms-date__input',
    ) as HTMLInputElement

    dateInput().value = '2026-12-25'
    dateInput().dispatchEvent(new Event('input'))
    await flushUi()
    expect(tryRunButton().disabled).toBe(false)

    dateInput().value = '2027-02-29'
    dateInput().dispatchEvent(new Event('input'))
    await flushUi()
    expect(tryRunButton().disabled).toBe(true)
    expect(dateInput().getAttribute('aria-invalid')).toBe('true')

    canManageTemplates.value = false
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-template-tryrun-panel"]')).toBeNull()

    canManageTemplates.value = true
    await flushUi()
    expect(dateInput().getAttribute('aria-invalid')).not.toBe('true')
    expect(container!.querySelector('[data-ms-date-error]')).toBeNull()
    expect(tryRunButton().disabled).toBe(false)
    dateInput().value = '2026-12-26'
    dateInput().dispatchEvent(new Event('input'))
    await flushUi()
    tryRunButton().click()
    await flushUi()
    expect(previewTemplateRouteSpy).toHaveBeenLastCalledWith('tpl_tryrun_permission_date', {
      sampleFormData: { day: '2026-12-26' },
    })
  })

  it.each(['before sending', 'before returning'])('discards a sample when the session changes %s without a notification', async stage => {
    let releasePreview!: (value: { route: unknown[]; truncated: boolean }) => void
    previewTemplateRouteSpy.mockImplementationOnce(() => new Promise(resolve => { releasePreview = resolve }))
    window.localStorage.clear()
    try {
      writeSession('user-a', 'org-a')
      setRouteParams({ id: 'tpl_tryrun_session_gap' })
      getTemplateSpy.mockResolvedValue(buildTemplate({
        formSchema: { fields: [{ id: 'day', type: 'date', label: '日期', required: false }] },
      }))
      await mountView()
      await openTryRun()
      const input = container!.querySelector<HTMLInputElement>('[data-testid="approval-template-tryrun-panel"] .ms-date__input')!
      input.value = '2026-12-25'
      input.dispatchEvent(new Event('input'))
      await flushUi()
      expect(tryRunButton().disabled).toBe(false)

      if (stage === 'before sending') writeSession('user-b', 'org-b')
      tryRunButton().click()
      await flushUi()
      if (stage === 'before sending') {
        expect(previewTemplateRouteSpy).not.toHaveBeenCalled()
      } else {
        expect(previewTemplateRouteSpy).toHaveBeenCalledWith('tpl_tryrun_session_gap', {
          sampleFormData: { day: '2026-12-25' },
        })
        writeSession('user-b', 'org-b')
        releasePreview({ route: [], truncated: false })
        await flushUi()
        expect(container!.querySelector('[data-testid="approval-template-tryrun-result"]')).toBeNull()
      }
    } finally {
      window.localStorage.clear()
    }
  })

  it('D5: a late requester directory response cannot replace options after an account/org switch', async () => {
    type DirectoryUser = { id: string; name: string; email: string }
    let releaseA!: (users: DirectoryUser[]) => void
    const pendingA = new Promise<DirectoryUser[]>((resolve) => {
      releaseA = resolve
    })
    let session: 'a' | 'b' = 'a'
    searchApprovalDirectoryUsersSpy.mockImplementation(() => session === 'a'
      ? pendingA
      : Promise.resolve([{ id: 'requester-b', name: '发起人乙', email: 'requester-b@example.test' }]))
    const expectOnlyB = () => {
      expect(Array.from(requesterPicker().options).map((option) => [option.value, option.textContent]))
        .toEqual([['requester-b', '发起人乙 · requester-b@example.test']])
    }

    window.localStorage.clear()
    try {
      writeSession('user-a', 'org-a')
      setRouteParams({ id: 'tpl_tryrun_picker_session' })
      getTemplateSpy.mockResolvedValue(buildTemplate())
      await mountView()
      await openTryRun()
      expect(searchApprovalDirectoryUsersSpy).toHaveBeenCalled()

      session = 'b'
      writeSession('user-b', 'org-b')
      notifyAuthPrincipalChange()
      await Promise.resolve()
      await flushUi()
      requesterPicker().dispatchEvent(new CustomEvent('visible-change'))
      await flushUi()
      expectOnlyB()

      releaseA([{ id: 'requester-a', name: '发起人甲', email: 'requester-a@example.test' }])
      await flushUi()
      expectOnlyB()
    } finally {
      window.localStorage.clear()
    }
  })

  it('D5: hiding a conditionally invalid date clears its stale error so revealing it does not block try-run', async () => {
    setRouteParams({ id: 'tpl_tryrun_hidden_invalid_date' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: {
        fields: [
          { id: 'show', type: 'text', label: '显示日期', placeholder: 'toggle-date-visibility' },
          {
            id: 'day',
            type: 'date',
            label: '日期',
            visibilityRule: { fieldId: 'show', operator: 'eq', value: 'yes' },
          },
          { id: 'note', type: 'text', label: '备注' },
        ],
      } as any,
    }))
    previewTemplateRouteSpy.mockResolvedValue({ route: [], truncated: false })
    await mountView()
    await openTryRun()

    const toggle = container!.querySelector('input[placeholder="toggle-date-visibility"]') as HTMLInputElement
    toggle.value = 'yes'
    toggle.dispatchEvent(new Event('input'))
    await flushUi()
    const input = container!.querySelector('[data-testid="approval-template-tryrun-panel"] .ms-date__input') as HTMLInputElement
    input.value = '2027-02-29'
    input.dispatchEvent(new Event('input'))
    await flushUi()
    expect(tryRunButton().disabled).toBe(true)

    toggle.value = 'no'
    toggle.dispatchEvent(new Event('input'))
    await flushUi()
    expect(tryRunButton().disabled).toBe(false)
    tryRunButton().click()
    await flushUi()
    expect(previewTemplateRouteSpy).toHaveBeenCalledTimes(1)

    toggle.value = 'yes'
    toggle.dispatchEvent(new Event('input'))
    await flushUi()
    expect(tryRunButton().disabled).toBe(false)
    tryRunButton().click()
    await flushUi()
    expect(previewTemplateRouteSpy).toHaveBeenCalledTimes(2)
  })

  // R-43 follow-up (a): the server validates the 试运行 sample against the WHOLE form. A visible
  // required field left empty used to surface as the raw English "Approval form data is invalid";
  // it now gets the localized hint naming the field (name only — no value, no raw id). Any other
  // validation failure keeps its text. The test locale is en unless a case switches it (and restores en).
  async function runTryRunWithRejection(error: unknown): Promise<string> {
    setRouteParams({ id: 'tpl_tryrun_required' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: {
        fields: [
          { id: 'amount', type: 'number', label: '金额', required: true },
          { id: 'reviewer', type: 'user', label: '审批人', required: true },
          { id: 'remark_field', type: 'text', label: '备注', required: true },
        ],
      } as any,
    }))
    previewTemplateRouteSpy.mockRejectedValue(error)
    await mountView()
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-template-section-review"]') as HTMLButtonElement).click()
    await flushUi()
    const amountSample = container!.querySelector(
      '[data-testid="approval-template-tryrun-panel"] input[type="number"]',
    ) as HTMLInputElement
    expect(amountSample).not.toBeNull()
    amountSample.value = '6000'
    amountSample.dispatchEvent(new Event('input'))
    await flushUi()
    const button = container!.querySelector('button[data-testid="approval-template-tryrun-button"]') as HTMLButtonElement
    expect(button).not.toBeNull()
    expect(button.disabled).toBe(false)
    button.click()
    await flushUi()
    expect(previewTemplateRouteSpy).toHaveBeenCalledTimes(1)
    expect(previewTemplateRouteSpy.mock.calls[0]?.[0]).toBe('tpl_tryrun_required')
    return (container!.querySelector('[data-testid="approval-template-tryrun-error"]')?.textContent ?? '').trim()
  }

  it('follow-up (a): an empty required sample field shows the localized hint with the field NAME (no server English, no id, no value)', async () => {
    const { ApprovalApiError } = await import('../src/approvals/api')
    const error = new ApprovalApiError('Approval form data is invalid', 400, 'VALIDATION_ERROR', { errors: ['remark_field is required'] })
    const text = await runTryRunWithRejection(error)
    expect(text).toBe(describeRoutePreviewError(error, undefined, { isZh: false, fieldLabel: (id) => (id === 'remark_field' ? '备注' : null) }))
    expect(text).toContain('"备注"')
    expect(text).toContain(ROUTE_PREVIEW_REQUIRED_COPY_EN.cannotFillHint)
    expect(text).not.toContain('Approval form data is invalid')
    expect(text).not.toContain('remark_field')
    expect(text).not.toContain('6000')
  })

  // FU gate r1 P2-1: the zh side of the view wiring (`isZh: tryRunIsZh.value`) is otherwise only
  // locked through the pure function; a constant `isZh: false` would pass every other case.
  it('follow-up (a): under zh-CN the try-run hint is Chinese', async () => {
    const { setLocale } = useLocale()
    setLocale('zh-CN')
    try {
      const { ApprovalApiError } = await import('../src/approvals/api')
      const error = new ApprovalApiError('Approval form data is invalid', 400, 'VALIDATION_ERROR', { errors: ['remark_field is required'] })
      const text = await runTryRunWithRejection(error)
      expect(text).toBe(describeRoutePreviewError(error, undefined, { isZh: true, fieldLabel: (id) => (id === 'remark_field' ? '备注' : null) }))
      expect(text).toContain('「备注」')
      expect(text).not.toContain('Approval form data is invalid')
      expect(text).not.toContain('remark_field')
      expect(text).not.toContain('6000')
    } finally {
      setLocale('en')
    }
  })

  it('follow-up (a): any other validation failure keeps the server message', async () => {
    const { ApprovalApiError } = await import('../src/approvals/api')
    const error = new ApprovalApiError('Approval form data is invalid', 400, 'VALIDATION_ERROR', { errors: ['amount must be a number'] })
    expect(await runTryRunWithRejection(error)).toBe('Approval form data is invalid')
  })

  it('FC-5 wiring: formula dry-run calls the dry-run endpoint with typed 试运行 sample values and does not change the saved graph payload', async () => {
    setRouteParams({ id: 'tpl_formula_dry_run' })
    const graph = {
      nodes: [
        { key: 'start', type: 'start', name: '发起', config: {} },
        { key: 'cond_1', type: 'condition', name: '金额判断', config: { branches: [{ edgeKey: 'e-high', rules: [{ fieldId: 'amount', operator: 'gte', value: 1000 }] }], defaultEdgeKey: 'e-low' } },
        { key: 'approval_high', type: 'approval', name: '高额审批', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'end', type: 'end', name: '结束', config: {} },
      ],
      edges: [
        { key: 'e-start-c', source: 'start', target: 'cond_1' },
        { key: 'e-high', source: 'cond_1', target: 'approval_high' },
        { key: 'e-low', source: 'cond_1', target: 'end' },
        { key: 'e-high-end', source: 'approval_high', target: 'end' },
      ],
    }
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: graph }))
    await mountView()
    await flushUi()

    const modeSelect = container!.querySelector('[data-testid="approval-condition-predicate-mode"]') as HTMLSelectElement
    modeSelect.value = 'formula'
    modeSelect.dispatchEvent(new Event('change'))
    await flushUi()

    const expression = container!.querySelector('[data-testid="approval-condition-formula-expression"]') as HTMLInputElement
    expression.value = '{amount} >= 5000'
    expression.dispatchEvent(new Event('input'))
    await flushUi()

    // D1 values-first: no JSON sample textarea — typed 试运行 sampleFormData drives dry-run.
    expect(container!.querySelector('[data-testid="approval-condition-formula-dry-run-sample"]')).toBeNull()
    expect(container!.querySelector('[data-testid="approval-condition-formula-dry-run-sample-hint"]')?.textContent).toContain('试运行样例值')
    expect(container!.textContent || '').not.toMatch(/JSON/i)

    // Fill the shared 试运行 sample amount via the review panel, then return to flow to dry-run.
    ;(container!.querySelector('[data-testid="approval-template-section-review"]') as HTMLButtonElement).click()
    await flushUi()
    const amountSample = container!.querySelector(
      '[data-testid="approval-template-tryrun-panel"] input[type="number"]',
    ) as HTMLInputElement
    expect(amountSample).not.toBeNull()
    amountSample.value = '6000'
    amountSample.dispatchEvent(new Event('input'))
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-section-flow"]') as HTMLButtonElement).click()
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-condition-formula-dry-run-button"]') as HTMLButtonElement).click()
    await flushUi()

    expect(dryRunApprovalConditionFormulaSpy).toHaveBeenCalledTimes(1)
    expect(dryRunApprovalConditionFormulaSpy).toHaveBeenCalledWith({
      formSchema: expect.objectContaining({
        fields: expect.arrayContaining([expect.objectContaining({ id: 'amount', type: 'number' })]),
      }),
      expression: '{amount} >= 5000',
      formData: { amount: 6000 },
    })
    expect(container!.querySelector('[data-testid="approval-condition-formula-dry-run-result"]')?.textContent).toContain('true')

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    const conditionNode = payload.approvalGraph.nodes.find((node: any) => node.key === 'cond_1')
    expect(conditionNode.config).toEqual({
      branches: [{ edgeKey: 'e-high', rules: [], formula: { expression: '{amount} >= 5000' } }],
      defaultEdgeKey: 'e-low',
    })
    expect(JSON.stringify(payload)).not.toContain('6000')
    expect(payload.approvalGraph.edges).toEqual(graph.edges)
  })

  function buildCanvasConditionGraph(): NonNullable<ApprovalTemplateDetailDTO['approvalGraph']> {
    return {
      nodes: [
        { key: 'start', type: 'start', name: '发起', config: {} },
        { key: 'cond_1', type: 'condition', name: '判断', config: { branches: [{ edgeKey: 'e-high', rules: [{ fieldId: 'amount', operator: 'gte', value: 1000 }] }], defaultEdgeKey: 'e-low' } },
        { key: 'app_high', type: 'approval', name: '高', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'end', type: 'end', name: '结束', config: {} },
      ],
      edges: [
        { key: 'e-start-c', source: 'start', target: 'cond_1' },
        { key: 'e-high', source: 'cond_1', target: 'app_high' },
        { key: 'e-low', source: 'cond_1', target: 'end' },
        { key: 'e-high-end', source: 'app_high', target: 'end' },
      ],
    }
  }

  it('D5-C: formula dry-run rejects invalid visible dates and hides stale or late results after date edits', async () => {
    setRouteParams({ id: 'tpl_formula_dry_run_invalid_date' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: {
        fields: [
          { id: 'day', type: 'date', label: '日期', required: false },
          { id: 'amount', type: 'number', label: '金额', required: true },
        ],
      },
      approvalGraph: buildCanvasConditionGraph(),
    }))
    await mountView()
    await flushUi()

    const modeSelect = container!.querySelector('[data-testid="approval-condition-predicate-mode"]') as HTMLSelectElement
    modeSelect.value = 'formula'
    modeSelect.dispatchEvent(new Event('change'))
    await flushUi()
    const expression = container!.querySelector('[data-testid="approval-condition-formula-expression"]') as HTMLInputElement
    expression.value = '{day} != ""'
    expression.dispatchEvent(new Event('input'))
    await flushUi()

    const openFlow = async () => {
      ;(container!.querySelector('[data-testid="approval-template-section-flow"]') as HTMLButtonElement).click()
      await flushUi()
    }
    const dateInput = () => container!.querySelector('[data-testid="approval-template-tryrun-panel"] .ms-date__input') as HTMLInputElement
    const formulaResult = () => container!.querySelector('[data-testid="approval-condition-formula-dry-run-result"]')
    const runFormula = async () => {
      ;(container!.querySelector('[data-testid="approval-condition-formula-dry-run-button"]') as HTMLButtonElement).click()
      await flushUi()
    }
    const editDate = async (value: string) => {
      await openTryRun()
      dateInput().value = value
      dateInput().dispatchEvent(new Event('input'))
      await flushUi()
    }

    await editDate('2026-12-20')
    await openFlow()
    await runFormula()
    expect(dryRunApprovalConditionFormulaSpy).toHaveBeenCalledTimes(1)
    expect(dryRunApprovalConditionFormulaSpy).toHaveBeenNthCalledWith(1, expect.objectContaining({
      expression: '{day} != ""',
      formData: { day: '2026-12-20' },
    }))
    expect(formulaResult()?.textContent).toContain('true')
    expect(updateTemplateSpy).not.toHaveBeenCalled()

    await editDate('2027-02-29')
    expect(tryRunButton().disabled).toBe(true)
    await openFlow()
    expect(formulaResult()).toBeNull()
    await runFormula()
    expect(dryRunApprovalConditionFormulaSpy).toHaveBeenCalledTimes(1)
    expect(formulaResult()?.textContent).toContain('Correct the sample dates or times first')

    let resolveSecond!: (value: { success: boolean; result: boolean }) => void
    dryRunApprovalConditionFormulaSpy.mockImplementationOnce(() => new Promise((resolve) => {
      resolveSecond = resolve
    }))
    await editDate('2026-12-21')
    await openFlow()
    await runFormula()
    expect(dryRunApprovalConditionFormulaSpy).toHaveBeenCalledTimes(2)
    await editDate('2026-12-22')
    await openFlow()
    expect(formulaResult()).toBeNull()
    resolveSecond({ success: true, result: true })
    await flushUi()
    expect(formulaResult()).toBeNull()

    let rejectThird!: (error: Error) => void
    dryRunApprovalConditionFormulaSpy.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectThird = reject
    }))
    await runFormula()
    expect(dryRunApprovalConditionFormulaSpy).toHaveBeenCalledTimes(3)
    await editDate('2027-02-29')
    await openFlow()
    rejectThird(new Error('late failure'))
    await flushUi()
    expect(formulaResult()).toBeNull()

    // A tab can receive a response after another tab changes the account but before its storage event.
    try {
      await editDate('2026-12-23')
      await openFlow()
      let resolveLast!: (result: { success: true; result: boolean }) => void
      dryRunApprovalConditionFormulaSpy.mockImplementationOnce(() => new Promise(resolve => { resolveLast = resolve }))
      await runFormula()
      expect(dryRunApprovalConditionFormulaSpy).toHaveBeenCalledTimes(4)
      writeSession('user-b', 'org-b')
      resolveLast({ success: true, result: true })
      await flushUi()
      expect.soft(formulaResult()).toBeNull()
      writeSession('user-c', 'org-c')
      await runFormula()
      expect(dryRunApprovalConditionFormulaSpy).toHaveBeenCalledTimes(4)
    } finally {
      window.localStorage.clear()
    }
  })

  it('keeps the experimental Canvas V2 surface absent while its explicit feature flag is off', async () => {
    setRouteParams({ id: 'tpl_canvas_off' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildCanvasConditionGraph() }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-graph-view-toggle"]')).toBeNull()
    expect(container!.querySelector('[data-testid="approval-graph-canvas"]')).toBeNull()
    expect(container!.querySelector('[data-testid="approval-graph-readonly-list"]')).not.toBeNull()
  })

  it('D-1 canvas: renders the graph directly with no legacy view toggle or false validity warning', async () => {
    approvalCanvasV2.value = true
    setRouteParams({ id: 'tpl_canvas' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildCanvasConditionGraph() }))
    await mountView()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-graph-view-toggle"]')).toBeNull()
    expect(container!.querySelector('[data-testid="approval-graph-readonly-list"]')).toBeNull()
    expect(container!.querySelectorAll('[data-testid="approval-canvas-node"]').length).toBe(4) // 4 nodes rendered
    expect(container!.querySelectorAll('[data-testid="approval-canvas-edge"]').length).toBe(4) // 4 edges rendered
    expect(container!.querySelector('[data-testid="approval-canvas-validity"]')).toBeNull() // a valid graph → no warning
  })

  it('D-1/D-3 canvas: adding a condition branch ON THE CANVAS grows it and saves the new structure', async () => {
    approvalCanvasV2.value = true
    setRouteParams({ id: 'tpl_canvas2' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildCanvasConditionGraph() }))
    await mountView()
    await flushUi()
    const before = container!.querySelectorAll('[data-testid="approval-canvas-node"]').length
    // D0: topology actions live on the selected-node inspector (no node button clusters).
    const condNode = container!.querySelector('[data-canvas-node="cond_1"] [data-testid="approval-canvas-node-select"]') as HTMLElement
    expect(condNode).not.toBeNull()
    condNode.click()
    await flushUi()
    const addBranch = container!.querySelector('[data-testid="approval-canvas-add-condition-cond_1"]') as HTMLButtonElement
    expect(addBranch).not.toBeNull()
    addBranch.click()
    await flushUi()
    expect(container!.querySelectorAll('[data-testid="approval-canvas-node"]').length).toBe(before + 1) // new node on canvas
    // P1 fix (review #4433 F1): the canvas-added branch seeds an INCOMPLETE starter rule too —
    // configure it in the inspector before the save can go through (empty branch never saves clean).
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).not.toHaveBeenCalled()
    const ruleFields = container!.querySelectorAll(
      '[data-testid="approval-canvas-inspector"] [data-testid="approval-condition-rule-field"]',
    )
    const newRuleField = ruleFields[ruleFields.length - 1] as HTMLSelectElement
    newRuleField.value = 'amount'
    newRuleField.dispatchEvent(new Event('change'))
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    expect(payload.approvalGraph.nodes.find((n: any) => n.key === 'cond_1').config.branches).toHaveLength(2) // saved
  })

  // ── T5b (test report 2026-10-08): adding a 3rd+ parallel lane must be reachable and savable ──
  function buildCcChainGraph() {
    return {
      nodes: [
        { key: 'start', type: 'start', name: '发起', config: {} },
        { key: 'approval_1', type: 'approval', name: '主管审批', config: { assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'cc_1', type: 'cc', name: '抄送', config: { targetType: 'user', targetIds: ['u_1'] } },
        { key: 'end', type: 'end', name: '结束', config: {} },
      ],
      edges: [
        { key: 'e-s-a', source: 'start', target: 'approval_1' },
        { key: 'e-a-c', source: 'approval_1', target: 'cc_1' },
        { key: 'e-c-e', source: 'cc_1', target: 'end' },
      ],
    }
  }

  it('T5b: inserting a parallel gateway from an edge 「+」 selects the NEW gateway (D0 §3.4); its 「+添加分支」 grows a 3rd lane and the card states the lane count', async () => {
    approvalCanvasV2.value = true
    setRouteParams({ id: 'tpl_t5b_parallel' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildCcChainGraph() }))
    await mountView()
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-canvas-edge-insert-e-a-c"]') as HTMLButtonElement).click()
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-canvas-edge-insert-parallel"]') as HTMLButtonElement).click()
    await flushUi()

    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector, 'the new gateway opens in the inspector').not.toBeNull()
    expect(inspector.getAttribute('data-inspector-type')).toBe('parallel')
    const gatewayKey = inspector.getAttribute('data-inspector-node')!
    expect(gatewayKey).not.toBe('approval_1') // never the source node
    const summary = () => container!.querySelector(
      `[data-canvas-node="${gatewayKey}"] .template-authoring__canvas-node-summary`,
    )?.textContent?.trim()
    expect(summary()).toBe('2 个并行分支 · 全部完成后合并')

    const addLane = inspector.querySelector(`[data-testid="approval-canvas-add-parallel-${gatewayKey}"]`) as HTMLButtonElement
    expect(addLane.textContent?.trim()).toBe('+添加分支')
    addLane.click()
    await flushUi()
    expect(summary()).toBe('3 个并行分支 · 全部完成后合并')
    expect(container!.querySelector('[data-testid="approval-parallel-add-branch-hint"]')?.textContent).toContain('共 3 个并行分支')

    // The untouched 3-lane draft (two placeholder lanes) reaches the save endpoint — the FE never
    // blocked it; the backend half of the fix lets the server accept it too.
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    expect(payload.approvalGraph.nodes.find((n: any) => n.key === gatewayKey).config.branches).toHaveLength(3)
  })

  // Gate r1 P2-1: the CONDITION half of 「select the NEW gateway after insert」 (D0 §3.4) — the image4
  // path the tester actually walked. Reverting `onInsertConditionAfter`'s selectionAfter to the
  // SOURCE node (the pre-fix behaviour) must fail here, as the parallel twin above fails for its half.
  it('T5b: inserting a CONDITION gateway from an edge 「+」 selects the NEW gateway (D0 §3.4); its toolbar offers 「+添加分支」 and grows a 2nd rule branch', async () => {
    approvalCanvasV2.value = true
    setRouteParams({ id: 'tpl_t5b_condition' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildCcChainGraph() }))
    await mountView()
    await flushUi()
    const keysBefore = new Set(Array.from(container!.querySelectorAll('[data-testid="approval-canvas-node"]'))
      .map((card) => card.getAttribute('data-canvas-node')))
    ;(container!.querySelector('[data-testid="approval-canvas-edge-insert-e-a-c"]') as HTMLButtonElement).click()
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-canvas-edge-insert-condition"]') as HTMLButtonElement).click()
    await flushUi()

    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector, 'the new gateway opens in the inspector').not.toBeNull()
    expect(inspector.getAttribute('data-inspector-type')).toBe('condition')
    const gatewayKey = inspector.getAttribute('data-inspector-node')!
    expect(gatewayKey).not.toBe('approval_1') // never the source node
    expect(keysBefore.has(gatewayKey)).toBe(false) // the node the insert just created
    expect(container!.querySelector(`[data-canvas-node="${gatewayKey}"]`)).not.toBeNull()

    // NIT-4 (gate r1): the condition gateway's add-a-branch control reads 「+添加分支」 too.
    const addBranch = inspector.querySelector(`[data-testid="approval-canvas-add-condition-${gatewayKey}"]`) as HTMLButtonElement
    expect(addBranch).not.toBeNull()
    expect(addBranch.textContent?.trim()).toBe('+添加分支')
    const ruleBranchCards = () => container!.querySelectorAll(
      '[data-testid="approval-canvas-inspector"] [data-testid="approval-condition-branch"]',
    )
    expect(ruleBranchCards()).toHaveLength(1)
    addBranch.click()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-canvas-inspector"]')?.getAttribute('data-inspector-node')).toBe(gatewayKey)
    expect(ruleBranchCards()).toHaveLength(2)
  })

  it('T5b: a gateway fork edge carries NO insertion 「+」 (no insert command is valid there, D0 §3.4/§15); ordinary edges keep theirs', async () => {
    approvalCanvasV2.value = true
    setRouteParams({ id: 'tpl_t5b_fork_edges' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildCcChainGraph() }))
    await mountView()
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-canvas-edge-insert-e-a-c"]') as HTMLButtonElement).click()
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-canvas-edge-insert-parallel"]') as HTMLButtonElement).click()
    await flushUi()
    // insertParallelGateway is deterministic: fork edges edge_1/edge_2 (gateway → lanes), join edges
    // edge_3/edge_4 (lanes → cc_1); `e-a-c` keeps its key and now enters the gateway.
    expect(container!.querySelectorAll('[data-testid="approval-canvas-edge"]')).toHaveLength(7)
    const controlled = Array.from(container!.querySelectorAll('[data-testid="approval-canvas-edge-insert"]'))
      .map((control) => control.getAttribute('data-edge-key'))
      .sort()
    expect(controlled).toEqual(['e-a-c', 'e-c-e', 'e-s-a', 'edge_3', 'edge_4'])
  })

  it('T5b: a save the server rejects because two parallel branches share an approver names BOTH branches — never the opaque 「保存表单失败」 or a node key', async () => {
    approvalCanvasV2.value = true
    setRouteParams({ id: 'tpl_t5b_dup' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          { key: 'fork_1', type: 'parallel', name: '会签', config: { branches: ['e-f-a', 'e-f-b'], joinMode: 'all', joinNodeKey: 'end' } },
          { key: 'lane_a', type: 'approval', name: '财务甲', config: { assigneeSources: [{ kind: 'static_role', roleIds: ['finance'] }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
          { key: 'lane_b', type: 'approval', name: '财务乙', config: { assigneeSources: [{ kind: 'static_role', roleIds: ['finance'] }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'e-s-f', source: 'start', target: 'fork_1' },
          { key: 'e-f-a', source: 'fork_1', target: 'lane_a' },
          { key: 'e-f-b', source: 'fork_1', target: 'lane_b' },
          { key: 'e-a-e', source: 'lane_a', target: 'end' },
          { key: 'e-b-e', source: 'lane_b', target: 'end' },
        ],
      },
    }))
    const { ApprovalApiError } = await import('../src/approvals/api')
    updateTemplateSpy.mockRejectedValue(new ApprovalApiError(
      'approvalGraph parallel branches must not contain the same approver',
      400,
      'VALIDATION_ERROR',
      { reason: 'parallel_duplicate_approver', nodeKey: 'fork_1', conflictingNodeKeys: ['lane_a', 'lane_b'] },
    ))
    await mountView()
    await flushUi()
    scrolledElements = []
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    const summary = container!.querySelector('[data-testid="approval-template-validation-summary"]') as HTMLElement
    expect(summary).not.toBeNull()
    expect(summary.textContent).toContain('并行分支「会签」中「财务甲」与「财务乙」的审批人相同')
    expect(summary.textContent).not.toContain('保存表单失败')
    for (const key of ['fork_1', 'lane_a', 'lane_b', 'finance', 'same approver']) {
      expect(summary.textContent).not.toContain(key)
    }
    expect(scrolledElements.at(-1)).toBe(summary) // brought into view, not left above the canvas
  })

  // Gate r1 P3-5: the PUBLISH half of the attribution + reveal. The server's placeholder gate names
  // the node in its values-free details; the banner must name it by its business label, never by its
  // key, never the opaque 「发布表单失败」, and must be brought into view like the save path's banner.
  // (The draft itself is placeholder-free, so the client-side checklist lets confirm through — this
  // is the server-side gate's copy, e.g. for a client whose checklist is behind the server.)
  it('T5b: a publish the server rejects with the placeholder code names the node in the banner and brings it into view', async () => {
    setRouteParams({ id: 'tpl_t5b_publish_placeholder' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ id: 'tpl_t5b_publish_placeholder' }))
    const { ApprovalApiError } = await import('../src/approvals/api')
    publishTemplateSpy.mockRejectedValue(new ApprovalApiError(
      'server-side placeholder message',
      400,
      'APPROVAL_ROLE_PLACEHOLDER_NOT_CONFIGURED',
      { nodeKey: 'approval_1' },
    ))
    await mountView()
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
    await flushUi()
    const confirmButton = container!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement
    expect(confirmButton.disabled).toBe(false)
    scrolledElements = []
    confirmButton.click()
    await flushUi()

    expect(updateTemplateSpy).toHaveBeenCalledTimes(1) // the save half succeeded
    expect(publishTemplateSpy).toHaveBeenCalledTimes(1)
    const summary = container!.querySelector('[data-testid="approval-template-validation-summary"]') as HTMLElement
    expect(summary).not.toBeNull()
    expect(summary.textContent).toContain('审批节点「审批人 1」仍为占位审批角色，请先替换为真实审批人后再发布')
    for (const forbidden of ['approval_1', '发布表单失败', 'server-side placeholder message']) {
      expect(summary.textContent).not.toContain(forbidden)
    }
    expect(scrolledElements.at(-1)).toBe(summary)
  })

  it('F4: no +并行 affordance INSIDE a parallel branch (backend rejects nested parallel), while +条件 stays offered', async () => {
    setRouteParams({ id: 'tpl_nested_guard' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          { key: 'fork_1', type: 'parallel', name: '并行', config: { branches: ['e-fork-a', 'e-fork-b'], joinMode: 'all', joinNodeKey: 'join_1' } },
          { key: 'app_a', type: 'approval', name: 'A', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
          { key: 'app_b', type: 'approval', name: 'B', config: { assigneeSources: [{ kind: 'static_role', roleIds: ['legal'] }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
          { key: 'join_1', type: 'approval', name: '汇聚', config: { assigneeSources: [{ kind: 'requester' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'e-start-fork', source: 'start', target: 'fork_1' },
          { key: 'e-fork-a', source: 'fork_1', target: 'app_a' },
          { key: 'e-fork-b', source: 'fork_1', target: 'app_b' },
          { key: 'e-a-join', source: 'app_a', target: 'join_1' },
          { key: 'e-b-join', source: 'app_b', target: 'join_1' },
          { key: 'e-join-end', source: 'join_1', target: 'end' },
        ],
      },
    }))
    await mountView()
    await flushUi()
    // In-region branch node: parallel insert HIDDEN, condition insert still offered.
    expect(container!.querySelector('[data-testid="approval-topology-insert-parallel-after-app_a"]')).toBeNull()
    expect(container!.querySelector('[data-testid="approval-topology-insert-condition-after-app_a"]')).not.toBeNull()
    // Out-of-region single-out nodes (start / the join) keep the parallel insert.
    expect(container!.querySelector('[data-testid="approval-topology-insert-parallel-after-start"]')).not.toBeNull()
    expect(container!.querySelector('[data-testid="approval-topology-insert-parallel-after-join_1"]')).not.toBeNull()
  })

  it('dept_head reads back editable: a saved dept_head template is NOT fail-closed (no unsupported alert, save enabled, sourceKind hydrated)', async () => {
    setRouteParams({ id: 'tpl_dh' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildComboGraph({ assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' }),
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull() // in the allowlist → not fail-closed
    expect((container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).disabled).toBe(false) // editable
    expect((container!.querySelector('[data-testid="approval-step-source-kind"]') as HTMLSelectElement).value).toBe('dept_head') // hydrated back
  })

  it('continuous_managers reads back editable: a saved continuous_managers template is NOT fail-closed (sourceKind + levels input hydrated)', async () => {
    setRouteParams({ id: 'tpl_cm' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildComboGraph({ assigneeSources: [{ kind: 'continuous_managers', levels: 3 }], approvalMode: 'all', emptyAssigneePolicy: 'error' }),
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull() // in the allowlist → not fail-closed
    expect((container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).disabled).toBe(false) // editable
    expect((container!.querySelector('[data-testid="approval-step-source-kind"]') as HTMLSelectElement).value).toBe('continuous_managers') // hydrated back
    expect(container!.querySelector('[data-testid="approval-step-levels"]')).not.toBeNull() // the levels input renders for this kind
  })

  it('Lock-1 §K4: continuous_dept_heads reads back editable: a saved continuous_dept_heads template is NOT fail-closed (sourceKind + levels input hydrated, registry-admitted)', async () => {
    setRouteParams({ id: 'tpl_dh' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildComboGraph({ assigneeSources: [{ kind: 'continuous_dept_heads', levels: 2 }], approvalMode: 'all', emptyAssigneePolicy: 'error' }),
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull() // in the allowlist → not fail-closed
    expect((container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).disabled).toBe(false) // editable
    expect((container!.querySelector('[data-testid="approval-step-source-kind"]') as HTMLSelectElement).value).toBe('continuous_dept_heads') // hydrated back
    expect((container!.querySelector('[data-testid="approval-step-dept-head-levels"]') as HTMLInputElement)).not.toBeNull() // the levels input renders for this kind
  })

  it('Lock-1 §K5-b: dept_head_at_level reads back editable: a saved dept_head_at_level template is NOT fail-closed (sourceKind + level input hydrated, registry-admitted)', async () => {
    setRouteParams({ id: 'tpl_dhal' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildComboGraph({ assigneeSources: [{ kind: 'dept_head_at_level', level: 2 }], approvalMode: 'single', emptyAssigneePolicy: 'error' }),
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull() // in the allowlist → not fail-closed
    expect((container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).disabled).toBe(false) // editable
    expect((container!.querySelector('[data-testid="approval-step-source-kind"]') as HTMLSelectElement).value).toBe('dept_head_at_level') // hydrated back
    expect((container!.querySelector('[data-testid="approval-step-dept-head-level"]') as HTMLInputElement)).not.toBeNull() // the level input renders for this kind
  })

  it('Lock-1 §K1: user_group reads back editable: a saved user_group template is NOT fail-closed (sourceKind + typed group multi-select hydrated, registry-admitted)', async () => {
    setRouteParams({ id: 'tpl_ug' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildComboGraph({ assigneeSources: [{ kind: 'user_group', groupIds: ['grp-1'] }], approvalMode: 'single', emptyAssigneePolicy: 'error' }),
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull() // in the allowlist → not fail-closed
    expect((container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).disabled).toBe(false) // editable
    expect((container!.querySelector('[data-testid="approval-step-source-kind"]') as HTMLSelectElement).value).toBe('user_group') // hydrated back
    expect((container!.querySelector('[data-testid="approval-step-group-picker"]') as HTMLElement)).not.toBeNull() // the typed group multi-select renders for this kind
  })

  it('Lock-1 §K3: prior_node_approver reads back editable on a 2-step linear graph: sourceKind + the TYPED prior-step picker hydrated (registry-admitted, reference resolved to the earlier step)', async () => {
    setRouteParams({ id: 'tpl_k3' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          { key: 'approval_1', type: 'approval', name: '一审', config: { assigneeSources: [{ kind: 'requester' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
          { key: 'approval_2', type: 'approval', name: '二审', config: { assigneeSources: [{ kind: 'prior_node_approver', nodeKey: 'approval_1' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'e1', source: 'start', target: 'approval_1' },
          { key: 'e2', source: 'approval_1', target: 'approval_2' },
          { key: 'e3', source: 'approval_2', target: 'end' },
        ],
      } as any,
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull() // legal upstream reference → not fail-closed
    expect((container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).disabled).toBe(false) // editable
    const kindSelects = container!.querySelectorAll('[data-testid="approval-step-source-kind"]')
    expect((kindSelects[1] as HTMLSelectElement).value).toBe('prior_node_approver') // hydrated back on step 2
    expect(container!.querySelector('[data-testid="approval-step-prior-node"]')).not.toBeNull() // the TYPED prior-step picker renders
  })

  it('updates an existing supported template without replacing it through create', async () => {
    setRouteParams({ id: 'tpl_1' })
    getTemplateSpy.mockResolvedValue(buildTemplate())
    await mountView()

    setInput('approval-template-name', '费用审批 v2')
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    expect(createTemplateSpy).not.toHaveBeenCalled()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    expect(updateTemplateSpy.mock.calls[0]?.[0]).toBe('tpl_1')
    expect((updateTemplateSpy.mock.calls[0]?.[1] as any).name).toBe('费用审批 v2')
  })

  it('wires the visibility subform through the mounted view into the saved payload', async () => {
    setRouteParams({ id: 'tpl_1' })
    getTemplateSpy.mockResolvedValue(buildVisibilityTemplate()) // fields[1] note depends on `amount` (notEmpty)
    await mountView()
    await flushUi()

    const reviewerRow = () => container!.querySelectorAll('[data-testid="approval-template-field-row"]')[1] as HTMLElement
    const inRow = (testId: string) => reviewerRow().querySelector(`[data-testid="${testId}"]`)

    // hydrated wiring: the depends-on select reflects the stored rule.
    expect((inRow('approval-field-visibility-depends') as HTMLSelectElement).value).toBe('amount')
    // there is no value input yet because the stored operator is notEmpty.
    expect(inRow('approval-field-visibility-value')).toBeNull()

    // switch operator notEmpty -> eq (reveals the value input), then enter a value.
    const operatorSelect = inRow('approval-field-visibility-operator') as HTMLSelectElement
    operatorSelect.value = 'eq'
    operatorSelect.dispatchEvent(new Event('change'))
    await flushUi()
    // R-43 (B): `amount` is a NUMBER field, so the value control is the number input and the saved
    // rule value is the number 1000. (This test used to pin `value: '1000'` — a string the
    // evaluator's `===` never matches against the number the requester submits.)
    expect(inRow('approval-field-visibility-value')).toBeNull()
    const valueInput = inRow('approval-field-visibility-number-value') as HTMLInputElement
    valueInput.value = '1000'
    valueInput.dispatchEvent(new Event('input'))
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    expect(payload.formSchema.fields[1].visibilityRule).toStrictEqual({ fieldId: 'amount', operator: 'eq', value: 1000 })
  })

  it('clearing the dependency in the mounted view drops the rule from the saved payload', async () => {
    setRouteParams({ id: 'tpl_1' })
    getTemplateSpy.mockResolvedValue(buildVisibilityTemplate())
    await mountView()
    await flushUi()

    const reviewerRow = container!.querySelectorAll('[data-testid="approval-template-field-row"]')[1] as HTMLElement
    const dependsSelect = reviewerRow.querySelector('[data-testid="approval-field-visibility-depends"]') as HTMLSelectElement
    dependsSelect.value = ''
    dependsSelect.dispatchEvent(new Event('change'))
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    expect(payload.formSchema.fields[1].visibilityRule).toBeUndefined()
  })

  it('publishes with an explicit allowRevoke policy after saving', async () => {
    await mountView()

    setInput('approval-template-name', '采购审批')
    // B2-03: publish now opens the pre-flight checklist FIRST; the real persist/publish sequence
    // only runs once the dialog's own confirm button is clicked (a fresh linear draft with just
    // key+name filled is all-green, so the confirm button is enabled).
    ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(createTemplateSpy).not.toHaveBeenCalled()
    const dialog = container!.querySelector('[data-testid="approval-publish-checklist"]')
    expect(dialog).not.toBeNull()
    // all-green: every checklist item ✓, confirm enabled.
    for (const key of ['fields', 'flow', 'placeholder']) {
      const item = dialog!.querySelector(`[data-testid="approval-publish-checklist-item-${key}"]`)
      expect(item).not.toBeNull()
      expect(item!.getAttribute('data-ok')).toBe('true')
      expect(item!.textContent).toContain('✓')
    }
    const confirmButton = dialog!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement
    expect(confirmButton.disabled).toBe(false)

    confirmButton.click()
    await flushUi()

    expect(createTemplateSpy).toHaveBeenCalledTimes(1)
    expect(publishTemplateSpy).toHaveBeenCalledWith('tpl_created', { policy: { allowRevoke: true } })
    expect(pushSpy).toHaveBeenCalledWith({ path: '/approval-templates/tpl_created' })
  })

  // Publish-sequencing fix (Lock-6 L6-P1 gate F3 finding). `confirmPublish()` used to read
  // `draft.value` for the publish payload AFTER `persistDraft()` had already REPLACED it via
  // `draftFromTemplate(saved)` — and since `policy` is publish-only (never part of the create/
  // update payload or response), that rebuild always re-derives `allowRevoke` from whatever was
  // LAST published (or the default, for a template that never has), discarding any in-progress
  // edit the admin just made. The checkbox was fully interactive and its DOM state was correct;
  // the edit simply never reached the server. These two tests reproduce the discriminating case
  // BOTH prior tests in this file miss: they interact with the checkbox and immediately publish in
  // the SAME sitting (every prior test either never touches the control, or asserts against a pure
  // `draftFromTemplate`/`buildPublishPolicy` call outside the component, never through the full
  // click -> persistDraft -> publish sequence).
  it('CREATE mode: unchecking allowRevoke and publishing in the SAME sitting reaches the server (was silently discarded)', async () => {
    await mountView()
    setInput('approval-template-name', '采购审批')

    const checkbox = container!.querySelector('[data-testid="approval-template-allow-revoke"]') as HTMLInputElement
    expect(checkbox.checked).toBe(true) // create-time default
    checkbox.checked = false
    checkbox.dispatchEvent(new Event('change'))
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
    await flushUi()
    const confirmButton = container!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement
    confirmButton.click()
    await flushUi()

    expect(publishTemplateSpy).toHaveBeenCalledWith('tpl_created', { policy: { allowRevoke: false } })
  })

  it('UPDATE mode: unchecking allowRevoke on an EXISTING published template and publishing in the SAME sitting reaches the server (was silently discarded)', async () => {
    setRouteParams({ id: 'tpl_seq' })
    // The REAL backend's PATCH response carries the active published policy forward unchanged
    // (Lock-6 L6-P1) — this override matches that contract; the shared beforeEach default omits
    // `policy` entirely, which would mask this exact bug behind an unrealistic mock.
    updateTemplateSpy.mockImplementation(async (id: string, payload: Record<string, unknown>) => ({
      ...buildTemplate({ id, status: 'published', activeVersionId: 'ver_1', policy: { allowRevoke: true } }),
      ...payload,
    }))
    getTemplateSpy.mockResolvedValue(buildTemplate({ id: 'tpl_seq', status: 'published', activeVersionId: 'ver_1', policy: { allowRevoke: true } }))
    await mountView()
    await flushUi()

    const checkbox = container!.querySelector('[data-testid="approval-template-allow-revoke"]') as HTMLInputElement
    expect(checkbox.checked).toBe(true)
    checkbox.checked = false
    checkbox.dispatchEvent(new Event('change'))
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
    await flushUi()
    const confirmButton = container!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement
    confirmButton.click()
    await flushUi()

    expect(publishTemplateSpy).toHaveBeenCalledWith('tpl_seq', { policy: { allowRevoke: false } })
  })

  it('positive control: republishing WITHOUT touching allowRevoke still carries the persisted value unchanged (the fix does not disturb the untouched round trip, gate P-1)', async () => {
    setRouteParams({ id: 'tpl_seq_untouched' })
    updateTemplateSpy.mockImplementation(async (id: string, payload: Record<string, unknown>) => ({
      ...buildTemplate({ id, status: 'published', activeVersionId: 'ver_1', policy: { allowRevoke: false } }),
      ...payload,
    }))
    getTemplateSpy.mockResolvedValue(buildTemplate({ id: 'tpl_seq_untouched', status: 'published', activeVersionId: 'ver_1', policy: { allowRevoke: false } }))
    await mountView()
    await flushUi()

    const checkbox = container!.querySelector('[data-testid="approval-template-allow-revoke"]') as HTMLInputElement
    expect(checkbox.checked).toBe(false) // hydrated, untouched

    ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
    await flushUi()
    const confirmButton = container!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement
    confirmButton.click()
    await flushUi()

    expect(publishTemplateSpy).toHaveBeenCalledWith('tpl_seq_untouched', { policy: { allowRevoke: false } })
  })

  // B3-09 (模板治理 — 发布说明): the checklist dialog carries an OPTIONAL note; typed → trimmed and
  // sent, untyped/whitespace-only → the payload has NO note key (byte-identical to pre-B3-09 wire).
  it('B3-09: publishes with a trimmed note when one is typed in the checklist dialog', async () => {
    await mountView()

    setInput('approval-template-name', '采购审批')
    ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
    await flushUi()

    setInput('approval-publish-note-input', '  上调金额上限至 5000  ')
    const confirmButton = container!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement
    confirmButton.click()
    await flushUi()

    expect(publishTemplateSpy).toHaveBeenCalledWith('tpl_created', {
      policy: { allowRevoke: true },
      note: '上调金额上限至 5000',
    })
  })

  it('B3-09: reopening the publish dialog clears the previous note; whitespace-only sends no note key', async () => {
    await mountView()

    setInput('approval-template-name', '采购审批')

    // First open: type a note, then close WITHOUT publishing.
    ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
    await flushUi()
    setInput('approval-publish-note-input', '第一次的说明')
    const dialog = container!.querySelector('[data-testid="approval-publish-checklist"]')!
    const cancelButton = Array.from(dialog.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('取消'),
    ) as HTMLButtonElement
    cancelButton.click()
    await flushUi()
    expect(publishTemplateSpy).not.toHaveBeenCalled()

    // Reopen: the previous note must NOT carry over (a note describes ONE publish action).
    ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
    await flushUi()
    const noteInput = container!.querySelector('[data-testid="approval-publish-note-input"]') as HTMLInputElement
    expect(noteInput.value).toBe('')

    // Whitespace-only note → payload carries no note key at all.
    setInput('approval-publish-note-input', '   ')
    ;(container!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement).click()
    await flushUi()

    expect(publishTemplateSpy).toHaveBeenCalledWith('tpl_created', { policy: { allowRevoke: true } })
  })

  it('B2-03: an invalid draft (blank name) opens the publish checklist with a failing "表单字段" item and disables the confirm button', async () => {
    await mountView()
    // approval-form-ux-slice1 (20260916 design §1.2): `key` is now seeded at DRAFT-CREATION time
    // (createSeededTemplateDraft), so a fresh draft's key is never blank — only `name` is left
    // blank, which still fails validateTemplateFormFields ('模板名称必填'). Re-pinned from the
    // pre-slice1 blank-key/blank-name premise onto the ONE field that can still be blank on a
    // fresh draft; the checklist-item-fails-and-blocks-confirm mechanism under test is unchanged.

    ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
    await flushUi()

    const dialog = container!.querySelector('[data-testid="approval-publish-checklist"]')
    expect(dialog).not.toBeNull()
    const fieldsItem = dialog!.querySelector('[data-testid="approval-publish-checklist-item-fields"]')
    expect(fieldsItem).not.toBeNull()
    expect(fieldsItem!.getAttribute('data-ok')).toBe('false')
    expect(fieldsItem!.textContent).toContain('✗')
    expect(fieldsItem!.textContent).not.toContain('模板 Key 必填')
    expect(fieldsItem!.textContent).toContain('模板名称必填')

    const confirmButton = dialog!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement
    expect(confirmButton.disabled).toBe(true)

    confirmButton.click()
    await flushUi()
    expect(createTemplateSpy).not.toHaveBeenCalled()
    expect(publishTemplateSpy).not.toHaveBeenCalled()
  })

  it('B2-03: a starter-preset placeholder role fails ONLY the "审批人占位" checklist item (fields/flow stay ✓) and disables the confirm button', async () => {
    setRouteParams({ id: 'tpl_sentinel_publish' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: buildG5ComplexGraph({
        assigneeSources: [{ kind: 'static_role', roleIds: [APPROVAL_ROLE_CONFIGURE_SENTINEL] }],
        approvalMode: 'single',
        emptyAssigneePolicy: 'error',
      }),
    }))
    await mountView()
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
    await flushUi()

    const dialog = container!.querySelector('[data-testid="approval-publish-checklist"]')
    expect(dialog).not.toBeNull()
    expect(dialog!.querySelector('[data-testid="approval-publish-checklist-item-fields"]')!.getAttribute('data-ok')).toBe('true')
    expect(dialog!.querySelector('[data-testid="approval-publish-checklist-item-flow"]')!.getAttribute('data-ok')).toBe('true')
    const placeholderItem = dialog!.querySelector('[data-testid="approval-publish-checklist-item-placeholder"]')
    expect(placeholderItem).not.toBeNull()
    expect(placeholderItem!.getAttribute('data-ok')).toBe('false')
    expect(placeholderItem!.textContent).toContain('✗')
    expect(placeholderItem!.textContent).toContain('主管') // the placeholder node's name, so the admin can find it
    expect(placeholderItem!.textContent).toContain('占位')

    const confirmButton = dialog!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement
    expect(confirmButton.disabled).toBe(true)

    confirmButton.click()
    await flushUi()
    expect(publishTemplateSpy).not.toHaveBeenCalled()
  })

  // P3-B / Lock-6 L6-A (docs/development/approval-lock6-requester-global-policy-20260817.md §1,
  // §2.7). Master M7 (§4 P3-B exit): the fifth wizard step is authorized ONLY because it carries a
  // REAL, server-enforced control (Lock-4 §2.6's dedup arms — already enforced by the backend; this
  // PR adds only the authoring surface). These tests assert the census (M-2: no inert control), the
  // structural activation (Lock-0 L0-4 / Lock-6 §2.7: 5 steps, 测试发布 last), and the round-trip
  // through hydrate -> edit -> publish (including the locked both-true state, gate X-1).
  describe('P3-B More-settings step — L6-A dedup tier (master M7, Lock-6 §1/§2.7/X-1)', () => {
    it('activates exactly 5 steps: 更多设置 as step 4, 测试发布 last', async () => {
      await mountView()
      const stepIds = Array.from(container!.querySelectorAll('[data-testid^="approval-template-section-"]'))
        .map((el) => el.getAttribute('data-testid'))
        .filter((id): id is string => /^approval-template-section-(basic|fields|flow|more-settings|review)$/.test(id ?? ''))
      expect(stepIds).toEqual([
        'approval-template-section-basic',
        'approval-template-section-fields',
        'approval-template-section-flow',
        'approval-template-section-more-settings',
        'approval-template-section-review',
      ])
    })

    it('M7/M-2 census: 更多设置 is NOT an empty shell — it renders the dedup-tier radio group with 3 real, distinct, ENABLED options', async () => {
      await mountView()
      ;(container!.querySelector('[data-testid="approval-template-section-more-settings"]') as HTMLButtonElement).click()
      await flushUi()

      const group = container!.querySelector('[data-testid="approval-template-dedup-tier"]')
      expect(group).not.toBeNull()
      const radios = Array.from(group!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[]
      expect(radios.length).toBe(3)
      expect(container!.querySelector('[data-testid="approval-template-dedup-tier-none"]')).not.toBeNull()
      expect(container!.querySelector('[data-testid="approval-template-dedup-tier-dedupe-historical"]')).not.toBeNull()
      expect(container!.querySelector('[data-testid="approval-template-dedup-tier-merge-adjacent"]')).not.toBeNull()
      // Adversarial-gate P2 (PR #4967): renders-but-inert is a different failure than absent — a
      // brand-new/non-locked template's control must actually be ENABLED, not permanently disabled
      // theater that happens to still fire jsdom's change handler. This is the ONLY assertion that
      // distinguishes "editable" from "renders disabled".
      radios.forEach((radio) => expect(radio.disabled).toBe(false))
    })

    // Gate r1 P3-2: the W1-1a slice corrected this sentence (the old copy said the tier applied to
    // nodes without their own DEDUP rule; the backend `getEffectiveAutoApprovalPolicy` skips the
    // template tier at ANY node carrying a node-level `autoApprovalPolicy` key). Pinned verbatim so the
    // precedence copy cannot silently regress; whether it ships in this slice stays an owner call.
    it('M8: the dedup-tier hint states the node-over-template precedence exactly', async () => {
      await mountView()
      ;(container!.querySelector('[data-testid="approval-template-section-more-settings"]') as HTMLButtonElement).click()
      await flushUi()
      const hint = container!.querySelector('[data-testid="approval-template-dedup-tier-hint"]')
      expect(hint).not.toBeNull()
      expect(hint!.textContent!.trim()).toBe('同一审批人在流程中再次出现时按所选规则自动通过该节点，无需重复处理；审批节点单独设置了自动审批规则（例如「审批人与发起人为同一人时」选择了默认以外的选项）时，该节点不再沿用本设置；返回上一节点后该节点重新计入本轮去重历史。')
    })

    it('defaults to 不去重 (none) for a brand-new template — §2.2 no shipped default may change', async () => {
      await mountView()
      ;(container!.querySelector('[data-testid="approval-template-section-more-settings"]') as HTMLButtonElement).click()
      await flushUi()
      const noneInput = container!.querySelector('[data-testid="approval-template-dedup-tier-none"]') as HTMLInputElement
      expect(noneInput.checked).toBe(true)
    })

    // M8 honesty (adversarial-gate P3-1, PR #4967): mergeAdjacentApprover also exempts a parallel
    // gateway from two publish-time duplicate-assignee checks (ApprovalProductService.ts:4595,
    // :4623-4625) — a real side effect that must be disclosed, and disclosed ONLY while that tier
    // is actually selected (it does not apply to 不去重 / 仅一次全自动同意).
    it('M8: selecting 仅连续节点自动同意 discloses the parallel-branch publish-check relaxation; other tiers do not', async () => {
      await mountView()
      ;(container!.querySelector('[data-testid="approval-template-section-more-settings"]') as HTMLButtonElement).click()
      await flushUi()

      expect(container!.querySelector('[data-testid="approval-template-dedup-tier-merge-adjacent-hint"]')).toBeNull()

      const dedupeInput = container!.querySelector('[data-testid="approval-template-dedup-tier-dedupe-historical"]') as HTMLInputElement
      dedupeInput.checked = true
      dedupeInput.dispatchEvent(new Event('change'))
      await flushUi()
      expect(container!.querySelector('[data-testid="approval-template-dedup-tier-merge-adjacent-hint"]')).toBeNull()

      const mergeAdjacentInput = container!.querySelector('[data-testid="approval-template-dedup-tier-merge-adjacent"]') as HTMLInputElement
      mergeAdjacentInput.checked = true
      mergeAdjacentInput.dispatchEvent(new Event('change'))
      await flushUi()
      const hint = container!.querySelector('[data-testid="approval-template-dedup-tier-merge-adjacent-hint"]')
      expect(hint).not.toBeNull()
      expect(hint!.textContent).toContain('并行')
    })

    it('selecting a tier (immediate-apply, no separate save transaction) and publishing carries autoApproval alongside allowRevoke', async () => {
      await mountView()
      setInput('approval-template-name', '采购审批')
      ;(container!.querySelector('[data-testid="approval-template-section-more-settings"]') as HTMLButtonElement).click()
      await flushUi()

      const dedupeInput = container!.querySelector('[data-testid="approval-template-dedup-tier-dedupe-historical"]') as HTMLInputElement
      dedupeInput.checked = true
      dedupeInput.dispatchEvent(new Event('change'))
      await flushUi()

      ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
      await flushUi()
      const confirmButton = container!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement
      confirmButton.click()
      await flushUi()

      expect(publishTemplateSpy).toHaveBeenCalledWith('tpl_created', {
        policy: { allowRevoke: true, autoApproval: { dedupeHistoricalApprover: true } },
      })
    })

    it('hydrating a template with a persisted tier pre-selects the matching radio, and republishing WITHOUT touching it round-trips unchanged', async () => {
      setRouteParams({ id: 'tpl_dedup_hydrate' })
      const persistedPolicy = { allowRevoke: true, autoApproval: { mergeAdjacentApprover: true } }
      getTemplateSpy.mockResolvedValue(buildTemplate({ id: 'tpl_dedup_hydrate', status: 'published', activeVersionId: 'ver_1', policy: persistedPolicy }))
      // L6-P1 (docs/development/approval-lock6-requester-global-policy-20260817.md §1): the REAL
      // backend's PATCH response carries the active published definition's policy forward
      // unchanged (persistDraft() rebuilds `draft.value` from this response before publish reads
      // it). The shared default mock in this file's beforeEach omits `policy` entirely — faithful
      // for a template that has never been published, but NOT for this hydrate-from-published
      // scenario, so this test overrides it to match the real, already-fixed contract.
      updateTemplateSpy.mockImplementation(async (id: string, payload: Record<string, unknown>) => ({
        ...buildTemplate({ id, status: 'published', activeVersionId: 'ver_1', policy: persistedPolicy }),
        ...payload,
      }))
      await mountView()
      await flushUi()
      ;(container!.querySelector('[data-testid="approval-template-section-more-settings"]') as HTMLButtonElement).click()
      await flushUi()

      const mergeInput = container!.querySelector('[data-testid="approval-template-dedup-tier-merge-adjacent"]') as HTMLInputElement
      expect(mergeInput.checked).toBe(true)

      ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
      await flushUi()
      const confirmButton = container!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement
      confirmButton.click()
      await flushUi()

      expect(publishTemplateSpy).toHaveBeenCalledWith('tpl_dedup_hydrate', {
        policy: { allowRevoke: true, autoApproval: { mergeAdjacentApprover: true } },
      })
    })

    it('gate X-1: a locked (both-true) persisted combination disables the radio group and republishing preserves it byte-unchanged', async () => {
      setRouteParams({ id: 'tpl_dedup_locked' })
      const persistedPolicy = { allowRevoke: true, autoApproval: { dedupeHistoricalApprover: true, mergeAdjacentApprover: true } }
      getTemplateSpy.mockResolvedValue(buildTemplate({ id: 'tpl_dedup_locked', status: 'published', activeVersionId: 'ver_1', policy: persistedPolicy }))
      // See the sibling hydrate test above for why this override is needed (L6-P1 §1 PATCH-response
      // contract; the shared beforeEach default omits policy).
      updateTemplateSpy.mockImplementation(async (id: string, payload: Record<string, unknown>) => ({
        ...buildTemplate({ id, status: 'published', activeVersionId: 'ver_1', policy: persistedPolicy }),
        ...payload,
      }))
      await mountView()
      await flushUi()
      ;(container!.querySelector('[data-testid="approval-template-section-more-settings"]') as HTMLButtonElement).click()
      await flushUi()

      const group = container!.querySelector('[data-testid="approval-template-dedup-tier"]')!
      const radios = Array.from(group.querySelectorAll('input[type="radio"]')) as HTMLInputElement[]
      expect(radios.length).toBe(3)
      radios.forEach((radio) => expect(radio.disabled).toBe(true))
      expect(container!.querySelector('[data-testid="approval-template-dedup-tier-locked-hint"]')).not.toBeNull()

      ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
      await flushUi()
      const confirmButton = container!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement
      confirmButton.click()
      await flushUi()

      expect(publishTemplateSpy).toHaveBeenCalledWith('tpl_dedup_locked', {
        policy: { allowRevoke: true, autoApproval: { dedupeHistoricalApprover: true, mergeAdjacentApprover: true } },
      })
    })

    it('M8 honesty: the control never touches a node-level policy field — switching tiers never clears mergeWithRequester on any step (gate A-4 spirit at the FE boundary)', async () => {
      setRouteParams({ id: 'tpl_dedup_a4' })
      const a4Graph = {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          {
            key: 'approval_1',
            type: 'approval',
            name: '审批人 1',
            config: {
              assigneeSources: [{ kind: 'form_field_user', fieldId: 'reviewer' }],
              approvalMode: 'single',
              emptyAssigneePolicy: 'error',
              autoApprovalPolicy: { mergeWithRequester: true },
            },
          },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
          { key: 'edge-approval_1-end', source: 'approval_1', target: 'end' },
        ],
      }
      getTemplateSpy.mockResolvedValue(buildTemplate({
        id: 'tpl_dedup_a4',
        status: 'published',
        activeVersionId: 'ver_1',
        policy: { allowRevoke: true },
        approvalGraph: a4Graph,
      }))
      // See the hydrate test above for why this override is needed.
      updateTemplateSpy.mockImplementation(async (id: string, payload: Record<string, unknown>) => ({
        ...buildTemplate({ id, status: 'published', activeVersionId: 'ver_1', policy: { allowRevoke: true }, approvalGraph: a4Graph }),
        ...payload,
      }))
      await mountView()
      await flushUi()
      ;(container!.querySelector('[data-testid="approval-template-section-more-settings"]') as HTMLButtonElement).click()
      await flushUi()

      const mergeAdjacentInput = container!.querySelector('[data-testid="approval-template-dedup-tier-merge-adjacent"]') as HTMLInputElement
      mergeAdjacentInput.checked = true
      mergeAdjacentInput.dispatchEvent(new Event('change'))
      await flushUi()

      ;(container!.querySelector('[data-testid="approval-template-section-flow"]') as HTMLButtonElement).click()
      await flushUi()
      // W1-1a: the node-level four-value control still projects the untouched bare carrier as 自动通过.
      const nodeSamePersonControl = container!.querySelector('[data-testid="approval-step-same-person-policy"]') as HTMLSelectElement
      expect(nodeSamePersonControl).not.toBeNull()
      expect(nodeSamePersonControl.value).toBe('auto_skip')

      ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
      await flushUi()
      const confirmButton = container!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement
      confirmButton.click()
      await flushUi()

      const payload = publishTemplateSpy.mock.calls.at(-1)?.[1] as { policy: { autoApproval?: Record<string, unknown> } }
      expect(payload.policy.autoApproval).toEqual({ mergeAdjacentApprover: true })
      // The template-level tier switch must never have written into the node's own config.
      // W1-1a (Lock-4 F4-C: "no existing graph changes shape"): the persisted bare carrier reaches
      // the server EXACTLY as it was — the four-value control never adds samePersonPolicy to an
      // untouched node (publish persists the draft through updateTemplate first).
      const saved = updateTemplateSpy.mock.calls.at(-1)?.[1] as { approvalGraph: { nodes: Array<{ key: string; config: Record<string, unknown> }> } }
      expect(saved.approvalGraph.nodes.find((node) => node.key === 'approval_1')?.config.autoApprovalPolicy).toEqual({ mergeWithRequester: true })
    })
  })

  describe('More-settings handler deduplication', () => {
    it('offers three enabled choices in its own group and publishes the independently selected settings', async () => {
      await mountView()
      setInput('approval-template-name', '办理去重配置')
      ;(container!.querySelector('[data-testid="approval-template-section-more-settings"]') as HTMLButtonElement).click()
      await flushUi()
      const group = container!.querySelector('[data-testid="approval-template-handler-dedup"]')!
      expect(group.closest('[style]')?.getAttribute('style')).not.toContain('display: none')
      const radios = Array.from(group.querySelectorAll('input[type="radio"]')) as HTMLInputElement[]
      expect(radios.map((radio) => radio.disabled)).toEqual([false, false, false])
      expect(group.textContent).toContain('每步分别办理')
      expect(group.textContent).toContain('仅连续节点办理一次')
      expect(group.textContent).toContain('同一人仅办理一次')
      expect((container!.querySelector('[data-testid="approval-template-handler-dedup-none"]') as HTMLInputElement).checked).toBe(true)

      const pick = async (testid: string) => {
        const input = container!.querySelector(`[data-testid="${testid}"]`) as HTMLInputElement
        input.checked = true
        input.dispatchEvent(new Event('change'))
        await flushUi()
      }
      await pick('approval-template-dedup-tier-merge-adjacent')
      await pick('approval-template-handler-dedup-adjacent')
      await pick('approval-template-handler-dedup-historical')
      expect((container!.querySelector('[data-testid="approval-template-dedup-tier-merge-adjacent"]') as HTMLInputElement).checked).toBe(true)
      ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
      await flushUi()
      ;(container!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement).click()
      await flushUi()
      expect(publishTemplateSpy).toHaveBeenCalledWith('tpl_created', {
        policy: { allowRevoke: true, autoApproval: { mergeAdjacentApprover: true }, handlerDedup: 'historical' },
      })
    })

    it.each(['none', 'adjacent', 'historical'] as const)('hydrates the saved %s handler setting', async (handlerDedup) => {
      setRouteParams({ id: 'tpl_handler_hydrate' })
      getTemplateSpy.mockResolvedValue(buildTemplate({
        id: 'tpl_handler_hydrate',
        policy: { allowRevoke: true, handlerDedup },
      }))
      await mountView()
      const selected = container!.querySelector(`[data-testid="approval-template-handler-dedup-${handlerDedup}"]`) as HTMLInputElement
      expect(selected.checked).toBe(true)
      expect(selected.disabled).toBe(false)
    })

    it('keeps an unknown saved handler setting read-only and preserves it on publish', async () => {
      setRouteParams({ id: 'tpl_handler_unknown' })
      const policy = { allowRevoke: true, handlerDedup: 'future-mode' } as unknown as RuntimePolicy
      getTemplateSpy.mockResolvedValue(buildTemplate({ id: 'tpl_handler_unknown', policy }))
      updateTemplateSpy.mockImplementation(async (id: string, payload: Record<string, unknown>) => ({
        ...buildTemplate({ id, policy }),
        ...payload,
      }))
      await mountView()
      const group = container!.querySelector('[data-testid="approval-template-handler-dedup"]')!
      const radios = Array.from(group.querySelectorAll('input[type="radio"]')) as HTMLInputElement[]
      expect(radios.every((radio) => radio.disabled)).toBe(true)
      expect(container!.querySelector('[data-testid="approval-template-handler-dedup-locked-hint"]')).not.toBeNull()
      expect((container!.querySelector('[data-testid="approval-template-dedup-tier-none"]') as HTMLInputElement).disabled).toBe(false)
      ;(container!.querySelector('[data-testid="approval-template-publish-button"]') as HTMLButtonElement).click()
      await flushUi()
      ;(container!.querySelector('[data-testid="approval-publish-checklist-confirm"]') as HTMLButtonElement).click()
      await flushUi()
      expect(publishTemplateSpy).toHaveBeenCalledWith('tpl_handler_unknown', { policy })
    })
  })

  it('T7: wires the same-person control (自动通过) through the mounted view into the saved payload', async () => {
    await mountView()

    setInput('approval-template-name', '请假审批')
    const samePerson = container!.querySelector('[data-testid="approval-step-same-person-policy"]') as HTMLSelectElement
    expect(samePerson.value).toBe('default')
    samePerson.value = 'auto_skip'
    samePerson.dispatchEvent(new Event('change'))
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()

    expect(createTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = createTemplateSpy.mock.calls[0]?.[0] as any
    // Implementer default (a): both carriers, exactly the shape the backend persists for 'auto_skip'.
    expect(payload.approvalGraph.nodes[1].config.autoApprovalPolicy).toEqual({ mergeWithRequester: true, samePersonPolicy: 'auto_skip' })
  })

  it('G-1: opens a complex (parallel) graph READ-ONLY but save-able — preserves the graph on save, never flattens', async () => {
    // Behaviour CHANGED at G-1: a complex graph is no longer fail-closed (save disabled). It opens
    // with the form editable + the graph rendered read-only (structured node list), and SAVE is
    // enabled — the save re-emits the SAME graph (anti-flatten), it does not project to a linear
    // start→approval→end chain.
    setRouteParams({ id: 'tpl_parallel' })
    const parallelGraph = {
      nodes: [
        { key: 'start', type: 'start', name: '发起', config: {} },
        { key: 'parallel_1', type: 'parallel', name: '并行审批', config: { branches: ['a', 'b'], joinMode: 'all', joinNodeKey: 'join_1' } },
        { key: 'approval_a', type: 'approval', name: '财务', config: { assigneeSources: [{ kind: 'requester' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'approval_b', type: 'approval', name: '法务', config: { assigneeSources: [{ kind: 'requester' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'join_1', type: 'approval', name: '汇聚', config: { assigneeSources: [{ kind: 'requester' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'end', type: 'end', name: '结束', config: {} },
      ],
      edges: [
        { key: 'edge-start-parallel_1', source: 'start', target: 'parallel_1' },
        { key: 'edge-parallel_1-a', source: 'parallel_1', target: 'approval_a' },
        { key: 'edge-parallel_1-b', source: 'parallel_1', target: 'approval_b' },
        { key: 'edge-approval_a-join', source: 'approval_a', target: 'join_1' },
        { key: 'edge-approval_b-join', source: 'approval_b', target: 'join_1' },
        { key: 'edge-join_1-end', source: 'join_1', target: 'end' },
      ],
    }
    getTemplateSpy.mockResolvedValue(buildTemplate({ id: 'tpl_parallel', approvalGraph: parallelGraph }))

    await mountView()
    await flushUi()

    // NOT fail-closed: no unsupported alert; the informational graph-read-only alert shows instead.
    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull()
    expect(container!.querySelector('[data-testid="approval-template-graph-readonly-alert"]')).not.toBeNull()
    // the linear steps editor is hidden; the read-only structured node list renders the parallel node.
    expect(container!.querySelector('[data-testid="approval-template-add-step"]')).toBeNull()
    const nodeRows = container!.querySelectorAll('[data-testid="approval-graph-node-row"]')
    expect(nodeRows.length).toBe(parallelGraph.nodes.length)
    expect(container!.querySelector('[data-node-type="parallel"]')).not.toBeNull()

    // save is ENABLED and preserves the graph byte-identical (anti-flatten through the real wire).
    const saveButton = container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement
    expect(saveButton.disabled).toBe(false)
    saveButton.click()
    await flushUi()

    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    expect(payload.approvalGraph).toEqual(parallelGraph)
    expect(payload.approvalGraph.nodes.some((node: any) => node.type === 'parallel')).toBe(true)
  })

  it('T8: disables the self-approver toggle when the template opens read-only', async () => {
    setRouteParams({ id: 'tpl_locked' })
    // A bogus config key forces fail-closed read-only while the approval step row
    // (and its merge checkbox) still renders.
    getTemplateSpy.mockResolvedValue(buildTemplate({
      id: 'tpl_locked',
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          {
            key: 'approval_1',
            type: 'approval',
            name: '审批人 1',
            config: {
              assigneeSources: [{ kind: 'requester' }],
              approvalMode: 'single',
              emptyAssigneePolicy: 'error',
              bogusKey: 'x',
            },
          },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
          { key: 'edge-approval_1-end', source: 'approval_1', target: 'end' },
        ],
      },
    }))

    await mountView()

    const samePerson = container!.querySelector('[data-testid="approval-step-same-person-policy"]') as HTMLSelectElement
    expect(samePerson).not.toBeNull()
    expect(samePerson.disabled).toBe(true)
  })

  it('B1-07: dirty-draft tracking arms the browser leave protection, and only when dirty', async () => {
    window.onbeforeunload = null
    await mountView()
    await flushUi()

    // pristine draft → no protection
    expect(window.onbeforeunload).toBeNull()

    setInput('approval-template-name', '出差审批')
    await flushUi()
    // dirty → beforeunload armed (route-leaves confirm through the same isDraftDirty source)
    expect(window.onbeforeunload).not.toBeNull()
    window.onbeforeunload = null
  })

  // ── Approval Canvas V2 D1: ordinary-user authoring hygiene ─────────────────
  // Populated complex graph + multi-field form (incl. blank-label + legacy stored IDs).
  // Negatives: no fixture raw IDs / 字段 ID / 子字段 ID / 手动输入 ID / any "JSON" in ordinary
  // visible text (incl. formula dry-run). Positives: typed user, role, field, CC pickers + save.
  function buildD1HygieneComplexGraph() {
    return {
      nodes: [
        { key: 'start', type: 'start', name: '发起', config: {} },
        {
          key: 'cond_1',
          type: 'condition',
          name: '金额判断',
          config: {
            branches: [{ edgeKey: 'edge-cond_1-high', rules: [{ fieldId: 'amount', operator: 'gte', value: 5000 }], conjunction: 'and' }],
            defaultEdgeKey: 'edge-cond_1-low',
          },
        },
        {
          key: 'approval_high',
          type: 'approval',
          name: '高额审批',
          config: {
            assigneeSources: [{ kind: 'static_user', userIds: ['legacy-user-1'] }],
            approvalMode: 'single',
            emptyAssigneePolicy: 'error',
          },
        },
        {
          key: 'parallel_1',
          type: 'parallel',
          name: '并行会签',
          config: {
            branches: ['edge-parallel_1-a', 'edge-parallel_1-b'],
            joinMode: 'all',
            joinNodeKey: 'join_1',
          },
        },
        {
          key: 'approval_a',
          type: 'approval',
          name: '财务审批',
          config: {
            assigneeSources: [{ kind: 'static_role', roleIds: ['legacy-role-finance'] }],
            approvalMode: 'single',
            emptyAssigneePolicy: 'error',
          },
        },
        {
          key: 'approval_b',
          type: 'approval',
          name: '法务审批',
          config: {
            assigneeSources: [{ kind: 'form_field_user', fieldId: 'reviewer' }],
            approvalMode: 'single',
            emptyAssigneePolicy: 'error',
          },
        },
        {
          key: 'join_1',
          type: 'approval',
          name: '汇聚审批',
          config: {
            assigneeSources: [{ kind: 'direct_manager' }],
            approvalMode: 'single',
            emptyAssigneePolicy: 'error',
          },
        },
        {
          key: 'cc_1',
          type: 'cc',
          name: '抄送归档',
          config: { targetType: 'role', targetIds: ['finance-role-id'] },
        },
        { key: 'end', type: 'end', name: '结束', config: {} },
      ],
      edges: [
        { key: 'edge-start-cond', source: 'start', target: 'cond_1' },
        { key: 'edge-cond_1-high', source: 'cond_1', target: 'approval_high' },
        { key: 'edge-cond_1-low', source: 'cond_1', target: 'parallel_1' },
        { key: 'edge-high-end', source: 'approval_high', target: 'end' },
        { key: 'edge-parallel_1-a', source: 'parallel_1', target: 'approval_a' },
        { key: 'edge-parallel_1-b', source: 'parallel_1', target: 'approval_b' },
        { key: 'edge-a-join', source: 'approval_a', target: 'join_1' },
        { key: 'edge-b-join', source: 'approval_b', target: 'join_1' },
        { key: 'edge-join-cc', source: 'join_1', target: 'cc_1' },
        { key: 'edge-cc-end', source: 'cc_1', target: 'end' },
      ],
    }
  }

  // Blank-label user field forces 未命名字段 in ordinary labels (negatives). Positives use a
  // labeled variant so validateTemplateDraft allows save (name required for publish/save).
  const d1HygieneFormSchemaBlank = {
    fields: [
      { id: 'amount', type: 'number', label: '报销金额', required: true },
      { id: 'reviewer', type: 'user', label: '', required: true },
      { id: 'reason', type: 'textarea', label: '事由', required: true },
      {
        id: 'expense_items',
        type: 'detail',
        label: '费用明细',
        required: false,
        columns: [
          { id: 'line_amount', type: 'number', label: '', required: true },
          { id: 'line_note', type: 'text', label: '备注', required: false },
        ],
      },
    ],
  }
  const d1HygieneFormSchemaLabeled = {
    fields: [
      { id: 'amount', type: 'number', label: '报销金额', required: true },
      { id: 'reviewer', type: 'user', label: '指定审批人', required: true },
      { id: 'reason', type: 'textarea', label: '事由', required: true },
      {
        id: 'expense_items',
        type: 'detail',
        label: '费用明细',
        required: false,
        columns: [
          { id: 'line_amount', type: 'number', label: '行金额', required: true },
          { id: 'line_note', type: 'text', label: '备注', required: false },
        ],
      },
    ],
  }

  const d1FixtureRawIds = [
    'amount',
    'reviewer',
    'reason',
    'expense_items',
    'line_amount',
    'line_note',
    'legacy-user-1',
    'legacy-role-finance',
    'finance-role-id',
    'edge-cond_1-high',
    'edge-cond_1-low',
    'edge-parallel_1-a',
    'edge-parallel_1-b',
    'join_1',
    'cond_1',
    'approval_high',
    'approval_a',
    'approval_b',
    'cc_1',
  ]

  function ordinaryVisibleText(): string {
    return container!.textContent || ''
  }

  it('D1 hygiene negatives: ordinary visible text has no fixture raw IDs, field-id editors, manual-ID, or JSON', async () => {
    setRouteParams({ id: 'tpl_d1_hygiene' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: d1HygieneFormSchemaBlank as any,
      approvalGraph: buildD1HygieneComplexGraph() as any,
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-graph-readonly-list"]')).not.toBeNull()
    let visible = ordinaryVisibleText()
    for (const raw of d1FixtureRawIds) {
      expect(visible, `flow list must not show raw id ${raw}`).not.toContain(raw)
    }
    expect(visible).not.toContain('字段 ID')
    expect(visible).not.toContain('子字段 ID')
    expect(visible).not.toContain('手动输入 ID')
    expect(visible).not.toMatch(/JSON/i)
    expect(visible).toContain('报销金额')
    expect(visible).toContain('未命名字段')
    expect(visible).toContain('财务审批')
    expect(visible).toContain('法务审批')

    // Formula dry-run: no JSON textarea/wording; values-first hint only.
    const formulaMode = container!.querySelector('[data-testid="approval-condition-predicate-mode"]') as HTMLSelectElement
    expect(formulaMode).not.toBeNull()
    formulaMode.value = 'formula'
    formulaMode.dispatchEvent(new Event('change'))
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-condition-formula-dry-run-sample"]')).toBeNull()
    const dryRunHint = container!.querySelector('[data-testid="approval-condition-formula-dry-run-sample-hint"]') as HTMLElement
    expect(dryRunHint).not.toBeNull()
    expect(dryRunHint.textContent || '').toContain('试运行样例值')
    expect(dryRunHint.textContent || '').not.toMatch(/JSON/i)
    const formulaPanel = container!.querySelector('[data-testid="approval-condition-formula"]') as HTMLElement
    expect(formulaPanel).not.toBeNull()
    // Ordinary dry-run surface itself must not mention JSON (expression tokens may use field paths).
    expect((formulaPanel.querySelector('[data-testid="approval-condition-formula-dry-run-sample-hint"]')?.textContent || '')
      + (formulaPanel.querySelector('.template-authoring__condition-formula-dryrun')?.textContent || '')).not.toMatch(/JSON/i)

    // Return to rules so formula insert tokens do not pollute later full-DOM scans.
    formulaMode.value = 'rules'
    formulaMode.dispatchEvent(new Event('change'))
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-section-fields"]') as HTMLButtonElement).click()
    await flushUi()
    visible = ordinaryVisibleText()
    expect(visible).not.toContain('字段 ID')
    expect(visible).not.toContain('子字段 ID')
    expect(visible).not.toMatch(/JSON/i)
    for (const raw of ['amount', 'reviewer', 'reason', 'expense_items', 'line_amount', 'line_note']) {
      expect(visible, `fields section must not show raw id ${raw}`).not.toContain(raw)
    }
    expect(container!.querySelector('[data-testid="approval-detail-config"]')).not.toBeNull()

    ;(container!.querySelector('[data-testid="approval-template-section-review"]') as HTMLButtonElement).click()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-template-form-preview"]')).toBeNull()
    expect(container!.querySelector('[data-testid="approval-template-graph-preview"]')).toBeNull()
    visible = ordinaryVisibleText()
    expect(visible).not.toMatch(/JSON/i)
    expect(visible).not.toContain('手动输入 ID')
    for (const raw of d1FixtureRawIds) {
      expect(visible, `review must not show raw id ${raw}`).not.toContain(raw)
    }
    expect(container!.querySelector('[data-testid="approval-template-tryrun-panel"]')).not.toBeNull()
  })

  it('D1 hygiene positives: typed user/role/field/CC pickers mounted; untouched save payload unchanged', async () => {
    setRouteParams({ id: 'tpl_d1_hygiene_save' })
    const graph = buildD1HygieneComplexGraph()
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: d1HygieneFormSchemaLabeled as any,
      approvalGraph: graph as any,
    }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-node-source-user-picker"]')).not.toBeNull()
    expect(container!.querySelector('[data-testid="approval-node-source-role-picker"]')).not.toBeNull()
    expect(container!.querySelector('[data-testid="approval-node-source-field"]')).not.toBeNull()
    expect(container!.querySelector('[data-testid="approval-cc-target-ids"]')).not.toBeNull()
    expect(container!.querySelector('[data-testid="approval-cc-editor"]')).not.toBeNull()
    expect(container!.querySelector('[data-testid="approval-node-source-ids-text"]')).toBeNull()
    expect(container!.querySelector('[data-testid="approval-step-ids-text"]')).toBeNull()

    const formFieldPicker = container!.querySelector('[data-testid="approval-node-source-field"]') as HTMLSelectElement
    expect(formFieldPicker.value).toBe('reviewer')
    const fieldLabels = Array.from(formFieldPicker.querySelectorAll('option')).map((opt) => opt.textContent || '')
    expect(fieldLabels).toContain('指定审批人')
    expect(fieldLabels.every((label) => !label.includes('reviewer'))).toBe(true)

    const ccPicker = container!.querySelector('[data-testid="approval-cc-target-ids"]') as HTMLSelectElement
    expect(ccPicker.tagName.toLowerCase()).toBe('select')
    const ccOptionLabels = Array.from(ccPicker.querySelectorAll('option')).map((opt) => opt.textContent || '')
    expect(ccOptionLabels.every((label) => !label.includes('finance-role-id'))).toBe(true)

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    expect(payload.approvalGraph.edges).toEqual(graph.edges)
    expect(payload.approvalGraph.nodes).toEqual(graph.nodes)
    expect(payload.formSchema.fields.map((f: any) => f.id)).toEqual([
      'amount',
      'reviewer',
      'reason',
      'expense_items',
    ])
    const detail = payload.formSchema.fields.find((f: any) => f.id === 'expense_items')
    expect(detail.columns.map((c: any) => c.id)).toEqual(['line_amount', 'line_note'])
    expect(detail.columns[0].label).toBe('行金额')
    const high = payload.approvalGraph.nodes.find((n: any) => n.key === 'approval_high')
    expect(high.config.assigneeSources).toEqual([{ kind: 'static_user', userIds: ['legacy-user-1'] }])
    const finance = payload.approvalGraph.nodes.find((n: any) => n.key === 'approval_a')
    expect(finance.config.assigneeSources).toEqual([{ kind: 'static_role', roleIds: ['legacy-role-finance'] }])
    const legal = payload.approvalGraph.nodes.find((n: any) => n.key === 'approval_b')
    expect(legal.config.assigneeSources).toEqual([{ kind: 'form_field_user', fieldId: 'reviewer' }])
    const cc = payload.approvalGraph.nodes.find((n: any) => n.key === 'cc_1')
    expect(cc.config).toEqual({ targetType: 'role', targetIds: ['finance-role-id'] })
  })

  // Lock-8 L8-B (docs/development/approval-lock8-field-vocabulary-20260817.md §1.2, OD-L8-5(a)):
  // date_range is never offered as a single bare visibility dependency (its `{start,end}` value is
  // non-scalar — server rejects it, matching record-link/detail) but its two ENDPOINTS are
  // separately selectable via `visibilityFieldOptions` in TemplateAuthoringView.vue, each producing
  // the dotted `${fieldId}.start`/`.end` address the resolver (fieldVisibility.ts /
  // ApprovalGraphExecutor.ts) and `validateFormFieldVisibilityRules` (publish) both understand. This
  // is the M7 affordance that makes the endpoint predicate REACHABLE from the mounted authoring UI —
  // without it, selecting a date_range field here would either be impossible (silently narrowing to
  // OD-L8-5(c)) or offer a bare option that always fails publish (an inert control).
  it('OD-L8-5(a): the visibility depends-on picker offers a date_range field ONLY as two endpoint options, and the chosen endpoint reaches the saved payload', async () => {
    setRouteParams({ id: 'tpl_1' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: {
        fields: [
          { id: 'trip', type: 'date_range', label: '行程日期', props: { dateType: 'date', startLabel: '开始', endLabel: '结束' } },
          { id: 'reason', type: 'text', label: '事由' },
        ],
      } as any,
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          { key: 'approval_1', type: 'approval', name: '审批人 1', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
          { key: 'edge-approval_1-end', source: 'approval_1', target: 'end' },
        ],
      },
    }))
    await mountView()
    await flushUi()

    const reasonRow = () => container!.querySelectorAll('[data-testid="approval-template-field-row"]')[1] as HTMLElement
    const dependsSelect = reasonRow().querySelector('[data-testid="approval-field-visibility-depends"]') as HTMLSelectElement
    const optionEntries = Array.from(dependsSelect.options).map((o) => ({ value: o.value, label: o.textContent }))
    expect(optionEntries.some((o) => o.value === 'trip')).toBe(false)
    expect(optionEntries).toContainEqual({ value: 'trip.start', label: '行程日期(起始)' })
    expect(optionEntries).toContainEqual({ value: 'trip.end', label: '行程日期(结束)' })

    dependsSelect.value = 'trip.start'
    dependsSelect.dispatchEvent(new Event('change'))
    await flushUi()
    // Ground-truth: a <select> silently coerces `.value` to '' if no matching <option> exists (the
    // same false-positive trap the "(j) invalidate-record-link-deps" test above documents) —
    // reading it back confirms the option genuinely exists, not merely that assignment threw no error.
    expect(dependsSelect.value).toBe('trip.start')

    const operatorSelect = reasonRow().querySelector('[data-testid="approval-field-visibility-operator"]') as HTMLSelectElement
    operatorSelect.value = 'notEmpty'
    operatorSelect.dispatchEvent(new Event('change'))
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    // Load-bearing: the dotted address the option construction produced survived selection AND
    // buildFormSchema's serialization into the real update payload — proof across the whole chain,
    // not just that two <option> elements rendered (source-text/markup assertions are not behavior).
    expect(payload.formSchema.fields[1].visibilityRule).toEqual({ fieldId: 'trip.start', operator: 'notEmpty' })
  })

  // OD-L8-5(c) [accepted residual]: unlike visibility rules (MS-8, endpoints admitted above), graph
  // condition rules (MS-9) exclude date_range ENTIRELY in this slice — `validateConditionEdits`
  // (conditionEdit.ts) rejects any condition rule referencing one, so offering it in the picker
  // would be an M7 inert control (always selectable, never publishable). The number-field leg is a
  // mandatory positive control: without it, an accidentally-emptied options list would also pass.
  it('OD-L8-5(c): the condition rule field picker excludes date_range entirely while a sibling number field remains selectable', async () => {
    setRouteParams({ id: 'tpl_1' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: {
        fields: [
          { id: 'amount', type: 'number', label: '金额' },
          { id: 'trip', type: 'date_range', label: '行程日期', props: { dateType: 'date', startLabel: '开始', endLabel: '结束' } },
        ],
      } as any,
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          { key: 'cond_1', type: 'condition', name: '判断', config: { branches: [{ edgeKey: 'e-a', rules: [{ fieldId: 'amount', operator: 'gte', value: 100 }] }], defaultEdgeKey: 'e-b' } },
          { key: 'app_a', type: 'approval', name: 'A', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'e-start-c', source: 'start', target: 'cond_1' },
          { key: 'e-a', source: 'cond_1', target: 'app_a' },
          { key: 'e-b', source: 'cond_1', target: 'end' },
          { key: 'e-a-end', source: 'app_a', target: 'end' },
        ],
      },
    }))
    await mountView()
    await flushUi()

    const fieldSelect = container!.querySelector('[data-testid="approval-condition-rule-field"]') as HTMLSelectElement
    expect(fieldSelect).not.toBeNull()
    const optionValues = Array.from(fieldSelect.options).map((o) => o.value)
    // Positive control FIRST — proves the options list is non-trivial, not accidentally emptied.
    expect(optionValues).toContain('amount')
    expect(optionValues).not.toContain('trip')
  })

  // Lock-8 L8-B: date_range needs a REVERSE-direction stale-dependency sweep record-link/detail
  // never needed — nothing could validly have depended on a record-link/detail field (the picker
  // always excluded them), but a date_range field's endpoints ARE validly selectable while it IS
  // date_range, so retyping AWAY can orphan a dotted `${id}.start`/`.end` dependency mid-session.
  it('retyping a date_range field AWAY clears a dependent visibility rule pointing at its dotted endpoint (reverse-direction stale sweep)', async () => {
    setRouteParams({ id: 'tpl_1' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: {
        fields: [
          { id: 'trip', type: 'date_range', label: '行程日期', props: { dateType: 'date', startLabel: '开始', endLabel: '结束' } },
          { id: 'reason', type: 'text', label: '事由', visibilityRule: { fieldId: 'trip.start', operator: 'notEmpty' } },
        ],
      } as any,
    }))
    await mountView()
    await flushUi()

    const rows = () => container!.querySelectorAll('[data-testid="approval-template-field-row"]')
    const tripRow = rows()[0] as HTMLElement
    const reasonRow = () => rows()[1] as HTMLElement
    // Sanity: the dotted dependency hydrated correctly before the retype (the operator select only
    // renders when `field.visibility.dependsOnFieldId` is truthy).
    const operatorSelect = () => reasonRow().querySelector('[data-testid="approval-field-visibility-operator"]')
    expect(operatorSelect()).not.toBeNull()

    const typeSelect = tripRow.querySelector('[data-testid="approval-field-type"]') as HTMLSelectElement
    typeSelect.value = 'text'
    typeSelect.dispatchEvent(new Event('change'))
    await flushUi()

    // Ground-truth signal (same trap as the "(j)" test documents): the operator select's v-if is
    // the proof, not the depends <select>'s own `.value` getter, which silently coerces to '' once
    // the matching <option> disappears regardless of whether the reactive string was actually cleared.
    expect(operatorSelect()).toBeNull()
  })

  // Lock-8 L8-A (§1.1) gate P2-1 hardening: explanation carries no value at all, so
  // `visibilityFieldOptions` excludes it TOTALLY (no bare option, and — unlike date_range — no
  // dotted endpoint options either, since it has none). Until now nothing distinguished the
  // `if (field.type === 'explanation') continue` guard from a no-op: deleting it alone left every
  // reachable spec green. The number-field leg is a mandatory positive control.
  it('Lock-8 L8-A: the visibility depends-on picker excludes an explanation field entirely (no bare option, no endpoint options), while a sibling number field remains selectable', async () => {
    setRouteParams({ id: 'tpl_1' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: {
        fields: [
          { id: 'amount', type: 'number', label: '金额' },
          { id: 'note', type: 'explanation', label: '说明', props: { text: '请仔细阅读' } },
          { id: 'reason', type: 'text', label: '事由' },
        ],
      } as any,
    }))
    await mountView()
    await flushUi()

    const reasonRow = () => container!.querySelectorAll('[data-testid="approval-template-field-row"]')[2] as HTMLElement
    const dependsSelect = reasonRow().querySelector('[data-testid="approval-field-visibility-depends"]') as HTMLSelectElement
    const optionValues = Array.from(dependsSelect.options).map((o) => o.value)
    // Positive control FIRST — proves the options list is non-trivial, not accidentally emptied.
    expect(optionValues).toContain('amount')
    expect(optionValues).not.toContain('note')
    expect(optionValues.some((v) => v.startsWith('note.'))).toBe(false)
  })

  // Lock-8 L8-A (§1.1) gate P2-1 hardening: `conditionFieldOptions` (graph condition rule field
  // picker) also excludes explanation entirely — `validateConditionEdits` rejects any rule
  // referencing a valueless field, so offering it here would be an M7 inert control. Until now
  // nothing distinguished this PR's `&& field.type !== 'explanation'` guard from a no-op: deleting
  // it alone left every reachable spec green.
  it('Lock-8 L8-A: the condition rule field picker excludes an explanation field entirely while a sibling number field remains selectable', async () => {
    setRouteParams({ id: 'tpl_1' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: {
        fields: [
          { id: 'amount', type: 'number', label: '金额' },
          { id: 'note', type: 'explanation', label: '说明', props: { text: '请仔细阅读' } },
        ],
      } as any,
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          { key: 'cond_1', type: 'condition', name: '判断', config: { branches: [{ edgeKey: 'e-a', rules: [{ fieldId: 'amount', operator: 'gte', value: 100 }] }], defaultEdgeKey: 'e-b' } },
          { key: 'app_a', type: 'approval', name: 'A', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'e-start-c', source: 'start', target: 'cond_1' },
          { key: 'e-a', source: 'cond_1', target: 'app_a' },
          { key: 'e-b', source: 'cond_1', target: 'end' },
          { key: 'e-a-end', source: 'app_a', target: 'end' },
        ],
      },
    }))
    await mountView()
    await flushUi()

    const fieldSelect = container!.querySelector('[data-testid="approval-condition-rule-field"]') as HTMLSelectElement
    expect(fieldSelect).not.toBeNull()
    const optionValues = Array.from(fieldSelect.options).map((o) => o.value)
    // Positive control FIRST — proves the options list is non-trivial, not accidentally emptied.
    expect(optionValues).toContain('amount')
    expect(optionValues).not.toContain('note')
  })

  it('Lock-2 L2-A: legacy visibility and condition pickers exclude department while scalar fields stay selectable', async () => {
    setRouteParams({ id: 'tpl_1' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      formSchema: {
        fields: [
          { id: 'amount', type: 'number', label: '金额' },
          { id: 'department', type: 'department', label: '部门', props: { selection: 'single', display: 'full_path' } },
          { id: 'reason', type: 'text', label: '事由' },
        ],
      } as any,
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          { key: 'cond_1', type: 'condition', name: '判断', config: { branches: [{ edgeKey: 'e-a', rules: [{ fieldId: 'amount', operator: 'gte', value: 100 }] }], defaultEdgeKey: 'e-b' } },
          { key: 'app_a', type: 'approval', name: 'A', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'e-start-c', source: 'start', target: 'cond_1' },
          { key: 'e-a', source: 'cond_1', target: 'app_a' },
          { key: 'e-b', source: 'cond_1', target: 'end' },
          { key: 'e-a-end', source: 'app_a', target: 'end' },
        ],
      },
    }))
    await mountView()
    await flushUi()

    const reasonRow = container!.querySelectorAll('[data-testid="approval-template-field-row"]')[2] as HTMLElement
    const visibilityValues = Array.from(
      (reasonRow.querySelector('[data-testid="approval-field-visibility-depends"]') as HTMLSelectElement).options,
    ).map((option) => option.value)
    expect(visibilityValues).toContain('amount')
    expect(visibilityValues).not.toContain('department')

    const conditionValues = Array.from(
      (container!.querySelector('[data-testid="approval-condition-rule-field"]') as HTMLSelectElement).options,
    ).map((option) => option.value)
    expect(conditionValues).toContain('amount')
    expect(conditionValues).not.toContain('department')
  })

  // ── F4 production mount (delta §5 F4 / §10 FB-D8) ──
  describe('F4 production mount: flag-gated Designer 2.0 (approvalCanvasV2)', () => {
    it('flag OFF: only the legacy inline editor renders — Designer 2.0 (palette/builder/inspector) is entirely absent from the DOM, and the legacy click-append path still works (positive control, byte-identical fallback)', async () => {
      approvalCanvasV2.value = false
      await mountView()

      expect(container!.querySelector('[data-testid="approval-form-designer"]')).not.toBeNull()
      expect(container!.querySelector('[data-testid="approval-form-designer-v2"]')).toBeNull()
      expect(container!.querySelector('[data-testid="approval-form-palette"]')).toBeNull()
      expect(container!.querySelector('[data-testid="approval-form-builder"]')).toBeNull()
      expect(container!.querySelector('[data-testid="approval-form-field-inspector"]')).toBeNull()

      // Positive control: the legacy palette's click-to-append chip is present and still appends a
      // field — proving "absent" above is guard-selected, not a broken mount. (The toolbar's
      // 添加字段 button lives in the ElCard `#header` slot, which this file's ElCard stub does not
      // render — https://.../installStubs `passthrough` only forwards `$slots.default` — so it is
      // unreachable through THIS mounted harness regardless of F4; the palette chip below lives in
      // the default slot and is reachable.)
      const before = container!.querySelectorAll('[id^="approval-field-row-"]').length
      const chip = container!.querySelector('[data-testid="approval-field-palette-text"]') as HTMLElement
      expect(chip).not.toBeNull()
      chip.click()
      await flushUi()
      const after = container!.querySelectorAll('[id^="approval-field-row-"]').length
      expect(after).toBe(before + 1)
    })

    it('flag ON + hydrated: Designer 2.0 mounts (exactly one palette, one builder, one inspector); the legacy inline editor is absent (M7: no duplicate surface)', async () => {
      approvalCanvasV2.value = true
      await mountView()

      expect(container!.querySelector('[data-testid="approval-form-designer"]')).toBeNull()
      expect(container!.querySelector('[data-testid="approval-form-designer-v2"]')).not.toBeNull()
      expect(container!.querySelectorAll('[data-testid="approval-form-palette"]')).toHaveLength(1)
      expect(container!.querySelectorAll('[data-testid="approval-form-builder"]')).toHaveLength(1)
      expect(container!.querySelectorAll('[data-testid="approval-form-field-inspector"]')).toHaveLength(1)
      // The legacy palette's click-to-append chip is gone with the rest of ApprovalFormInlineEditor
      // — Designer 2.0's own palette (asserted above) is the only add-field path left (M7).
      expect(container!.querySelector('[data-testid="approval-field-palette-text"]')).toBeNull()
    })

    it('hydration gate: while an edit-mode template fetch is in flight, the legacy fallback renders (never an empty Designer 2.0 shell); once hydration resolves, the builder mounts seeded with the REAL fetched fields, not the empty placeholder', async () => {
      approvalCanvasV2.value = true
      setRouteParams({ id: 'tpl_1' })
      let resolveFetch: ((value: unknown) => void) | null = null
      getTemplateSpy.mockImplementation(
        () => new Promise((resolve) => { resolveFetch = resolve }),
      )
      await mountView()

      // In flight: the flag is ON but the session has not hydrated — the legacy fallback is the
      // safe transient default, NOT an empty Designer 2.0 shell.
      expect(container!.querySelector('[data-testid="approval-form-designer-v2"]')).toBeNull()
      expect(container!.querySelector('[data-testid="approval-form-designer"]')).not.toBeNull()

      resolveFetch!(buildTemplate({ id: 'tpl_1' }))
      await flushUi()

      expect(container!.querySelector('[data-testid="approval-form-designer-v2"]')).not.toBeNull()
      // buildTemplate()'s fixture carries 2 fields (amount, reviewer) — the session must reflect
      // the REAL fetched draft, proving it did not seed early from the empty placeholder.
      const cards = container!.querySelectorAll('[data-testid="approval-form-builder-card"]')
      expect(cards).toHaveLength(2)
    })

    it('hydration single-seed: re-entering the "fields" section (switch away, switch back) does NOT reseed the builder session — an edit made through the builder survives the round trip', async () => {
      approvalCanvasV2.value = true
      await mountView()

      const before = container!.querySelectorAll('[data-testid="approval-form-builder-card"]').length
      const chip = container!.querySelector('[data-testid="approval-form-palette-chip-text"]') as HTMLElement
      expect(chip).not.toBeNull()
      chip.click()
      await flushUi()
      const afterAdd = container!.querySelectorAll('[data-testid="approval-form-builder-card"]').length
      expect(afterAdd).toBe(before + 1)

      // A field list count comparison alone is NOT discriminating here: the field list is mirrored
      // into `draft.value` on every commit (`@draft-change`), so even a REMOUNTED builder would
      // reseed from a draft that already carries the new field, and the counts would still match.
      // A remount is only detectable through state the mirrored draft does NOT carry — selection.
      // §3.5: "After add: focus/select the new field" — assert the SELECTED card is the appended
      // one (last in the list) before re-entry.
      function selectedLocalId(): string | null {
        return (
          container!.querySelector('[data-testid="approval-form-builder-card"][data-selected="true"]')
            ?.getAttribute('data-field-local-id') ?? null
        )
      }
      const lastCardLocalId = () => {
        const cards = container!.querySelectorAll('[data-testid="approval-form-builder-card"]')
        return cards[cards.length - 1]?.getAttribute('data-field-local-id') ?? null
      }
      expect(selectedLocalId()).toBe(lastCardLocalId())
      const selectedBeforeReentry = selectedLocalId()

      // Re-entry: leave the "fields" section and come back (v-show step chrome, not v-if — the
      // builder must stay the SAME mounted instance, per the module doc in TemplateAuthoringView.vue).
      // A remounted instance re-seeds `selectedLocalId` to `draft.fields[0]` (the FIRST field,
      // never the appended one) — this is what a "reseed on re-entry" bug would flip.
      const flowTab = container!.querySelector('[data-testid="approval-template-section-flow"]') as HTMLElement
      flowTab.click()
      await flushUi()
      const fieldsTab = container!.querySelector('[data-testid="approval-template-section-fields"]') as HTMLElement
      fieldsTab.click()
      await flushUi()

      const afterReentry = container!.querySelectorAll('[data-testid="approval-form-builder-card"]').length
      expect(afterReentry).toBe(afterAdd)
      expect(selectedLocalId()).toBe(selectedBeforeReentry)
    })

    it('post-save resync: a successful "保存草稿" deliberately reseeds the v2 session from the server response — NOT a routine re-seed (this is the ONE explicit resync path, distinct from the re-entry case above)', async () => {
      approvalCanvasV2.value = true
      await mountView()

      const chip = container!.querySelector('[data-testid="approval-form-palette-chip-text"]') as HTMLElement
      chip.click()
      await flushUi()
      setInput('approval-template-name', '费用审批')
      await flushUi()

      const beforeSave = container!.querySelectorAll('[data-testid="approval-form-builder-card"]').length
      const saveButton = container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLElement
      saveButton.click()
      await flushUi()
      await flushUi()

      // Proves the save actually reached the API (not a validation-blocked no-op that would make
      // the length assertion below vacuous).
      expect(createTemplateSpy).toHaveBeenCalledTimes(1)
      // The server's echoed response is what the session now reflects (createTemplateSpy's mock
      // returns the SAME formSchema it was sent, so the field count is preserved through the
      // deliberate resync, not silently reset to some OTHER count).
      const cards = container!.querySelectorAll('[data-testid="approval-form-builder-card"]')
      expect(cards.length).toBe(beforeSave)
    })

    // ── T2 (test report 2026-10-08): on the DEFAULT surface (flag ON) a record-link field had no
    // target picker anywhere — only the flag-OFF inline editor carried one — so 保存草稿 and 发布
    // were both blocked by「需要选择目标空间与目标表」. Delta §3.4 + parity ledger deferral (3):
    // the inspector carries the typed base/sheet pickers over the PARENT-OWNED catalog.
    describe('record-link target base/sheet pickers in the Designer 2.0 inspector (delta §3.4)', () => {
      const BASE_SELECT = 'approval-form-field-inspector-record-link-base'
      const SHEET_SELECT = 'approval-form-field-inspector-record-link-sheet'

      beforeEach(() => {
        approvalCanvasV2.value = true
        listBasesSpy.mockReset()
        listSheetsSpy.mockReset()
        listBasesSpy.mockResolvedValue({
          bases: [
            { id: 'base_alpha', name: '销售空间' },
            { id: 'base_beta', name: '客服空间' },
          ],
        })
        listSheetsSpy.mockResolvedValue({
          sheets: [
            { id: 'sheet_alpha_1', name: '订单表', baseId: 'base_alpha' },
            { id: 'sheet_beta_1', name: '工单表', baseId: 'base_beta' },
          ],
        })
      })

      function byTestId<T extends HTMLElement = HTMLElement>(testid: string): T | null {
        return container!.querySelector(`[data-testid="${testid}"]`) as T | null
      }

      function optionTexts(testid: string): string[] {
        const select = byTestId<HTMLSelectElement>(testid)
        return select ? Array.from(select.options).map((option) => option.textContent?.trim() ?? '') : []
      }

      async function changeSelect(testid: string, value: string): Promise<void> {
        const select = byTestId<HTMLSelectElement>(testid)
        expect(select, `${testid} must be rendered`).not.toBeNull()
        select!.value = value
        select!.dispatchEvent(new Event('change', { bubbles: true }))
        await flushUi()
      }

      async function publishFieldsCheck(): Promise<{ ok: string | null; text: string }> {
        byTestId<HTMLButtonElement>('approval-template-publish-button')!.click()
        await flushUi()
        const dialog = byTestId('approval-publish-checklist')
        expect(dialog).not.toBeNull()
        const item = dialog!.querySelector('[data-testid="approval-publish-checklist-item-fields"]')!
        const result = { ok: item.getAttribute('data-ok'), text: item.textContent ?? '' }
        const cancel = Array.from(dialog!.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === '取消',
        )
        cancel!.click()
        await flushUi()
        return result
      }

      it('palette add → pick base and sheet in the inspector → the 表单字段 publish check passes and 保存草稿 pins exactly { baseId, sheetId }', async () => {
        await mountView()
        setInput('approval-template-name', '关联记录审批')
        await flushUi()
        byTestId('approval-form-palette-chip-record-link')!.click()
        await flushUi()

        const linkCard = container!.querySelector(
          '[data-testid="approval-form-builder-card"][data-field-type="record-link"]',
        )
        expect(linkCard?.getAttribute('data-selected')).toBe('true')
        expect(listBasesSpy).toHaveBeenCalledTimes(1)

        // The tester's screenshot state: the 表单字段 item fails on the missing target.
        const before = await publishFieldsCheck()
        expect(before.ok).toBe('false')
        expect(before.text).toContain('需要选择目标空间与目标表')

        // The default surface now carries the typed pickers (business names only).
        expect(optionTexts(BASE_SELECT)).toEqual(['请选择目标空间', '销售空间', '客服空间'])
        await changeSelect(BASE_SELECT, 'base_alpha')
        expect(optionTexts(SHEET_SELECT)).toEqual(['请选择目标表', '订单表'])
        await changeSelect(SHEET_SELECT, 'sheet_alpha_1')

        const after = await publishFieldsCheck()
        expect(after.ok).toBe('true')

        byTestId<HTMLButtonElement>('approval-template-save-button')!.click()
        await flushUi()
        await flushUi()
        expect(createTemplateSpy).toHaveBeenCalledTimes(1)
        const payload = createTemplateSpy.mock.calls[0][0] as {
          formSchema: { fields: Array<{ type: string; props?: unknown }> }
        }
        const linkField = payload.formSchema.fields.find((entry) => entry.type === 'record-link')
        expect(linkField?.props).toEqual({ baseId: 'base_alpha', sheetId: 'sheet_alpha_1' })
      })

      it('retyping an existing field INTO record-link in the inspector reaches the same pickers (no configuration dead-end)', async () => {
        await mountView()
        setInput('approval-template-name', '改类型为关联记录')
        await flushUi()
        expect(byTestId(BASE_SELECT)).toBeNull()

        await changeSelect('approval-form-field-inspector-type', 'record-link')
        const retyped = container!.querySelector(
          '[data-testid="approval-form-builder-card"][data-field-type="record-link"]',
        )
        expect(retyped).not.toBeNull()
        expect(listBasesSpy).toHaveBeenCalledTimes(1)

        await changeSelect(BASE_SELECT, 'base_beta')
        await changeSelect(SHEET_SELECT, 'sheet_beta_1')
        const check = await publishFieldsCheck()
        expect(check.ok).toBe('true')
      })

      it('an edit-mode template whose saved target is no longer in the catalog shows 目标不可用 and the publish check names it; re-picking in the inspector repairs it and the update payload carries the new pins', async () => {
        setRouteParams({ id: 'tpl_record_link' })
        getTemplateSpy.mockResolvedValue(buildTemplate({
          formSchema: {
            fields: [
              { id: 'amount', type: 'number', label: '金额', required: true },
              { id: 'reviewer', type: 'user', label: '审批人', required: true },
              {
                id: 'linked',
                type: 'record-link',
                label: '客户关联',
                props: { baseId: 'base_gone', sheetId: 'sheet_gone' },
              },
            ],
          },
        }))
        await mountView()
        await flushUi()

        const linkCard = container!.querySelector(
          '[data-testid="approval-form-builder-card"][data-field-type="record-link"]',
        ) as HTMLElement
        expect(linkCard).not.toBeNull()
        linkCard.click()
        await flushUi()

        const base = byTestId<HTMLSelectElement>(BASE_SELECT)!
        expect(base.value).toBe('base_gone')
        expect(base.options[base.selectedIndex]?.textContent?.trim()).toBe('目标不可用')
        expect(container!.textContent).not.toMatch(/base_gone|sheet_gone/)

        const stale = await publishFieldsCheck()
        expect(stale.ok).toBe('false')
        expect(stale.text).toContain('目标不可用，请重新选择目标空间与目标表')

        await changeSelect(BASE_SELECT, 'base_alpha')
        await changeSelect(SHEET_SELECT, 'sheet_alpha_1')
        const repaired = await publishFieldsCheck()
        expect(repaired.ok).toBe('true')

        byTestId<HTMLButtonElement>('approval-template-save-button')!.click()
        await flushUi()
        await flushUi()
        expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
        const payload = updateTemplateSpy.mock.calls[0][1] as {
          formSchema: { fields: Array<{ id: string; props?: unknown }> }
        }
        expect(payload.formSchema.fields.find((entry) => entry.id === 'linked')?.props).toEqual({
          baseId: 'base_alpha',
          sheetId: 'sheet_alpha_1',
        })
      })

      it('a catalog failure shows the parent-owned error with 重试 inside the inspector; retry refetches through the view and fills the pickers', async () => {
        listBasesSpy.mockRejectedValue(new Error('catalog unavailable'))
        listSheetsSpy.mockRejectedValue(new Error('catalog unavailable'))
        await mountView()
        byTestId('approval-form-palette-chip-record-link')!.click()
        await flushUi()

        const error = byTestId('approval-form-field-inspector-record-link-catalog-error')
        expect(error?.textContent).toContain('关联表目录加载失败，请重试')
        expect(optionTexts(BASE_SELECT)).toEqual(['请选择目标空间'])

        listBasesSpy.mockResolvedValue({ bases: [{ id: 'base_alpha', name: '销售空间' }] })
        listSheetsSpy.mockResolvedValue({
          sheets: [{ id: 'sheet_alpha_1', name: '订单表', baseId: 'base_alpha' }],
        })
        byTestId<HTMLButtonElement>('approval-form-field-inspector-record-link-catalog-retry')!.click()
        await flushUi()
        await flushUi()

        expect(listBasesSpy).toHaveBeenCalledTimes(2)
        expect(byTestId('approval-form-field-inspector-record-link-catalog-error')).toBeNull()
        expect(optionTexts(BASE_SELECT)).toEqual(['请选择目标空间', '销售空间'])
      })
    })
  })

  // ── Lock-4 §1 F4-A — 审批类型 (approvalType) through the REAL mounted view ───────────────────────
  // docs/development/approval-lock4-flow-policies-20260817.md §1 F4-A / §2.3 / OD-L4-2(a). The
  // template is LOADED THROUGH THE API SEAM (getTemplate) and SAVED through the real button, so
  // these also exercise the read-only door and the save gating the pure helpers cannot see. Before
  // this slice every one of these templates opened read-only with save disabled. `JSON.stringify`
  // equality pins key order (`toEqual` would not); fixtures are in the backend-normalized shape.
  describe('Lock-4 §1 F4-A — 审批类型 authoring and the via-API round-trip (mounted)', () => {
    const f4aLinear = (config: Record<string, unknown>) => ({
      nodes: [
        { key: 'start', type: 'start', name: '发起', config: {} },
        { key: 'approval_1', type: 'approval', name: '审批人 1', config },
        { key: 'end', type: 'end', name: '结束', config: {} },
      ],
      edges: [
        { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
        { key: 'edge-approval_1-end', source: 'approval_1', target: 'end' },
      ],
    })
    // The cc node forces the preserved-graph path (the canvas edit model; flag OFF renders it in the
    // structured list with the SAME ApprovalGraphNodeConfigEditor the canvas inspector hosts).
    const f4aComplex = (config: Record<string, unknown>) => ({
      nodes: [
        { key: 'start', type: 'start', name: '发起', config: {} },
        { key: 'approval_1', type: 'approval', name: '主管', config },
        { key: 'cc_1', type: 'cc', name: '抄送', config: { targetType: 'role', targetIds: ['finance'] } },
        { key: 'end', type: 'end', name: '结束', config: {} },
      ],
      edges: [
        { key: 'e1', source: 'start', target: 'approval_1' },
        { key: 'e2', source: 'approval_1', target: 'cc_1' },
        { key: 'e3', source: 'cc_1', target: 'end' },
      ],
    })
    const SOURCELESS_AUTO = { approvalMode: 'single', approvalType: 'auto_approve', emptyAssigneePolicy: 'error' }
    const AUTO_WITH_SOURCE = { assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', approvalType: 'auto_approve', emptyAssigneePolicy: 'error' }
    const EXPLICIT_MANUAL = { assigneeSources: [{ kind: 'requester' }], approvalMode: 'single', approvalType: 'manual', emptyAssigneePolicy: 'error' }
    const CASES: Array<[string, string, Record<string, unknown>]> = [
      ['sourceless', 'a sourceless auto_approve node', SOURCELESS_AUTO],
      ['withsource', 'an auto_approve node that still carries a source', AUTO_WITH_SOURCE],
      ['manual', "an explicit 'manual' node", EXPLICIT_MANUAL],
    ]
    const q = <T extends Element = HTMLElement>(testId: string) => container!.querySelector(`[data-testid="${testId}"]`) as T | null

    async function loadEditable(id: string, graph: unknown): Promise<void> {
      setRouteParams({ id })
      getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: graph as any }))
      await mountView()
      await flushUi()
      expect(q('approval-template-unsupported-alert')).toBeNull()
      expect(q<HTMLButtonElement>('approval-template-save-button')!.disabled).toBe(false)
    }

    async function saveAndTakePayload(callIndex: number): Promise<any> {
      q<HTMLButtonElement>('approval-template-save-button')!.click()
      await flushUi()
      expect(updateTemplateSpy).toHaveBeenCalledTimes(callIndex + 1)
      return updateTemplateSpy.mock.calls[callIndex]?.[1]
    }

    for (const [slug, label, config] of CASES) {
      it(`LINEAR editor: ${label}, loaded through the API, is editable and saves its approvalGraph byte-for-byte`, async () => {
        const graph = f4aLinear(config)
        await loadEditable(`tpl_f4a_linear_${slug}`, graph)
        expect(container!.querySelectorAll('[data-testid="approval-template-step-row"]')).toHaveLength(1)
        const payload = await saveAndTakePayload(0)
        expect(JSON.stringify(payload.approvalGraph)).toBe(JSON.stringify(graph))
      })

      it(`CANVAS edit model: ${label}, loaded through the API, is editable and saves its approvalGraph byte-for-byte`, async () => {
        const graph = f4aComplex(config)
        await loadEditable(`tpl_f4a_complex_${slug}`, graph)
        expect(container!.querySelector('[data-approval-node="approval_1"]')).not.toBeNull()
        const payload = await saveAndTakePayload(0)
        expect(JSON.stringify(payload.approvalGraph)).toBe(JSON.stringify(graph))
      })
    }

    it('LINEAR: each step gets a two-option 审批类型 radiogroup (人工审批 / 自动通过, no 自动拒绝 — OD-L4-2(a)) with a per-step radio name', async () => {
      const graph = f4aLinear({ assigneeSources: [{ kind: 'requester' }], approvalMode: 'single', emptyAssigneePolicy: 'error' })
      graph.nodes.splice(2, 0, { key: 'approval_2', type: 'approval', name: '审批人 2', config: { assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } })
      graph.edges = [
        { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
        { key: 'edge-approval_1-approval_2', source: 'approval_1', target: 'approval_2' },
        { key: 'edge-approval_2-end', source: 'approval_2', target: 'end' },
      ]
      await loadEditable('tpl_f4a_linear_two_steps', graph)
      const groups = Array.from(container!.querySelectorAll('[data-testid="approval-step-approval-type"]'))
      expect(groups).toHaveLength(2)
      const names = groups.map((group) => {
        const radios = Array.from(group.querySelectorAll('input[type="radio"]')) as HTMLInputElement[]
        expect(radios.map((radio) => radio.value)).toEqual(['manual', 'auto_approve'])
        expect(Array.from(group.querySelectorAll('label')).map((labelEl) => labelEl.textContent?.trim())).toEqual(['人工审批', '自动通过'])
        expect(radios[0]!.checked).toBe(true)
        expect(new Set(radios.map((radio) => radio.name)).size).toBe(1)
        return radios[0]!.name
      })
      expect(new Set(names).size).toBe(2)
      expect(container!.textContent).not.toContain('自动拒绝')
    })

    it('LINEAR: 自动通过 hides the person-only controls and saves approvalType with NO assigneeSources', async () => {
      const graph = f4aLinear({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'all', emptyAssigneePolicy: 'error' })
      await loadEditable('tpl_f4a_linear_toggle', graph)
      expect(q('approval-step-source-kind')).not.toBeNull()
      expect(q('approval-step-timeout-section')).not.toBeNull()

      q<HTMLInputElement>('approval-step-approval-type-auto-approve')!.click()
      await flushUi()
      expect(q<HTMLInputElement>('approval-step-approval-type-auto-approve')!.checked).toBe(true)
      expect(q('approval-step-source-kind')).toBeNull()
      expect(q('approval-step-same-person-policy')).toBeNull()
      expect(q('approval-step-timeout-section')).toBeNull()
      expect(q('approval-step-approval-type-auto-hint')).not.toBeNull()
      expect(q('approval-step-approval-type-live-sources-hint')).toBeNull()
      expect(Array.from(container!.querySelectorAll('[data-testid="approval-spine-chip-step"]')).map((chip) => chip.textContent)).toEqual([
        expect.stringContaining('自动通过'),
      ])
      let payload = await saveAndTakePayload(0)
      expect(JSON.stringify(payload.approvalGraph.nodes[1].config)).toBe(
        JSON.stringify({ approvalMode: 'all', approvalType: 'auto_approve', emptyAssigneePolicy: 'error' }),
      )

      // The save re-hydrates the draft from the server response, which carries NO source: the scratch
      // lived only in the unsaved session, so 人工审批 now starts from the zero-config requester
      // default (owner-visible consequence, recorded in the slice note).
      q<HTMLInputElement>('approval-step-approval-type-manual')!.click()
      await flushUi()
      expect(q('approval-step-source-kind')).not.toBeNull()
      payload = await saveAndTakePayload(1)
      expect(JSON.stringify(payload.approvalGraph.nodes[1].config)).toBe(
        JSON.stringify({ assigneeSources: [{ kind: 'requester' }], approvalMode: 'all', emptyAssigneePolicy: 'error' }),
      )
    })

    it('LINEAR: 自动通过 then 人工审批 BEFORE saving restores the configured source — the traversal is lossless and the save is byte-for-byte the original', async () => {
      const graph = f4aLinear({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'all', emptyAssigneePolicy: 'error' })
      await loadEditable('tpl_f4a_linear_traversal', graph)
      q<HTMLInputElement>('approval-step-approval-type-auto-approve')!.click()
      await flushUi()
      expect(q('approval-step-source-kind')).toBeNull()
      q<HTMLInputElement>('approval-step-approval-type-manual')!.click()
      await flushUi()
      expect(q('approval-step-source-kind')).not.toBeNull()
      expect(q('approval-step-timeout-section')).not.toBeNull()
      const payload = await saveAndTakePayload(0)
      expect(JSON.stringify(payload.approvalGraph)).toBe(JSON.stringify(graph))
    })

    it('LINEAR: an auto_approve step that still carries a source keeps it VISIBLE with a notice (it is saved); the notice action drops it', async () => {
      await loadEditable('tpl_f4a_linear_live_source', f4aLinear(AUTO_WITH_SOURCE))
      expect(q<HTMLInputElement>('approval-step-approval-type-auto-approve')!.checked).toBe(true)
      expect(q('approval-step-source-kind')).not.toBeNull()
      expect(q('approval-step-approval-type-live-sources-hint')).not.toBeNull()

      q<HTMLButtonElement>('approval-step-approval-type-drop-sources')!.click()
      await flushUi()
      expect(q('approval-step-source-kind')).toBeNull()
      expect(q('approval-step-approval-type-live-sources-hint')).toBeNull()
      const payload = await saveAndTakePayload(0)
      expect(JSON.stringify(payload.approvalGraph.nodes[1].config)).toBe(JSON.stringify(SOURCELESS_AUTO))
    })

    it('CANVAS edit model: a sourceless auto_approve node renders an editor (seeded) with 自动通过 checked and no cards / policy / timeout; 人工审批 lands on one requester card and saves it', async () => {
      await loadEditable('tpl_f4a_complex_seeded', f4aComplex(SOURCELESS_AUTO))
      const editor = container!.querySelector('[data-approval-node="approval_1"]') as HTMLElement
      expect(editor).not.toBeNull()
      expect((editor.querySelector('[data-testid="approval-node-approval-type-auto-approve"]') as HTMLInputElement).checked).toBe(true)
      expect(editor.querySelectorAll('[data-testid="approval-node-source-card"]')).toHaveLength(0)
      expect(editor.querySelector('[data-testid="approval-node-source-add"]')).toBeNull()
      expect(editor.querySelector('[data-testid="approval-node-mode"]')).toBeNull()
      expect(editor.querySelector('[data-testid="approval-node-timeout-section"]')).toBeNull()
      expect(editor.querySelector('[data-testid="approval-node-approval-type-auto-hint"]')).not.toBeNull()

      ;(editor.querySelector('[data-testid="approval-node-approval-type-manual"]') as HTMLInputElement).click()
      await flushUi()
      const cards = editor.querySelectorAll('[data-testid="approval-node-source-card"]')
      expect(cards).toHaveLength(1)
      expect((cards[0]!.querySelector('[data-testid="approval-node-source-kind-requester"]') as HTMLInputElement).checked).toBe(true)
      expect(editor.querySelector('[data-testid="approval-node-mode"]')).not.toBeNull()
      const payload = await saveAndTakePayload(0)
      const config = payload.approvalGraph.nodes.find((n: any) => n.key === 'approval_1').config
      expect(config).toEqual({ approvalMode: 'single', emptyAssigneePolicy: 'error', assigneeSources: [{ kind: 'requester' }] })
    })

    // ── Lock-4 §1 F4-A HIDDEN-BLOCK GUARD — a hidden block that is saved AND validated must not stay
    // hidden while it fails: the block is rendered again with a notice naming the error, the author
    // can fix or clear it, and then the save proceeds. Both editors, one mechanism.
    const select = (el: HTMLSelectElement | null, value: string) => {
      el!.value = value
      el!.dispatchEvent(new Event('change'))
    }
    const hiddenErrors = (testId: string) =>
      Array.from(container!.querySelectorAll(`[data-testid="${testId}"]`)).map((item) => item.textContent?.trim())

    it('HIDDEN-BLOCK GUARD (LINEAR): an enabled-but-empty timeout switched to 自动通过 stays VISIBLE with a notice naming the errors and blocks save; filling it clears the notice, the section stays until the save completes', async () => {
      await loadEditable('tpl_f4a_linear_hidden_timeout', f4aLinear({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' }))
      const enable = q<HTMLInputElement>('approval-step-timeout-enabled')!
      enable.checked = true
      enable.dispatchEvent(new Event('change'))
      await flushUi()
      q<HTMLInputElement>('approval-step-approval-type-auto-approve')!.click()
      await flushUi()

      expect(q('approval-step-source-kind')).toBeNull()
      expect(q('approval-step-timeout-section')).not.toBeNull()
      expect(q('approval-step-timeout-after-minutes')).not.toBeNull()
      expect(q('approval-step-approval-type-hidden-errors-hint')).not.toBeNull()
      expect(hiddenErrors('approval-step-approval-type-hidden-error')).toEqual([
        expect.stringContaining('超时时长'),
        expect.stringContaining('超时后的处理方式'),
      ])
      q<HTMLButtonElement>('approval-template-save-button')!.click()
      await flushUi()
      expect(updateTemplateSpy).not.toHaveBeenCalled()
      const summary = q('approval-template-validation-summary')!.textContent ?? ''
      for (const message of hiddenErrors('approval-step-approval-type-hidden-error')) expect(summary).toContain(message)

      const minutes = q<HTMLInputElement>('approval-step-timeout-after-minutes')!
      minutes.value = '30'
      minutes.dispatchEvent(new Event('input'))
      await flushUi()
      // Still failing (no effect yet) ⇒ still visible.
      expect(q('approval-step-timeout-section')).not.toBeNull()
      expect(hiddenErrors('approval-step-approval-type-hidden-error')).toEqual([expect.stringContaining('超时后的处理方式')])
      select(q<HTMLSelectElement>('approval-step-timeout-effect'), 'remind')
      await flushUi()
      // Valid ⇒ the notice goes, but the revealed section STAYS (sticky reveal, gate r2 P3-1) so the
      // author is never unmounted mid-edit; the value is preserved verbatim.
      expect(q('approval-step-approval-type-hidden-errors-hint')).toBeNull()
      expect(q('approval-step-timeout-section')).not.toBeNull()
      const payload = await saveAndTakePayload(0)
      const config = payload.approvalGraph.nodes[1].config
      expect(config.approvalType).toBe('auto_approve')
      expect(Object.prototype.hasOwnProperty.call(config, 'assigneeSources')).toBe(false)
      expect(config.timeout).toEqual({ afterMinutes: 30, effect: 'remind' })
      // Save completed ⇒ re-baselined ⇒ the valid hidden timeout (inert: an auto_approve step never
      // waits) is hidden again.
      expect(q('approval-step-timeout-section')).toBeNull()
    })

    it('HIDDEN-BLOCK GUARD (LINEAR): 关闭超时 on the notice is the one-click author action — the section hides and the save carries no timeout', async () => {
      await loadEditable('tpl_f4a_linear_hidden_timeout_clear', f4aLinear({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' }))
      const enable = q<HTMLInputElement>('approval-step-timeout-enabled')!
      enable.checked = true
      enable.dispatchEvent(new Event('change'))
      await flushUi()
      q<HTMLInputElement>('approval-step-approval-type-auto-approve')!.click()
      await flushUi()
      q<HTMLButtonElement>('approval-step-approval-type-clear-timeout')!.click()
      await flushUi()
      expect(q('approval-step-timeout-section')).toBeNull()
      expect(q('approval-step-approval-type-hidden-errors-hint')).toBeNull()
      const payload = await saveAndTakePayload(0)
      expect(JSON.stringify(payload.approvalGraph.nodes[1].config)).toBe(JSON.stringify(SOURCELESS_AUTO))
    })

    it('HIDDEN-BLOCK GUARD (LINEAR policy rows): a failing hidden threshold reveals ONLY the policy rows (the source rows stay hidden — they are really omitted); a valid N clears the notice and the rows stay until the save completes', async () => {
      // Reached here through the input stub (Element Plus clamps to min=1 in a real browser); this pins
      // the policy block's wiring and the source/policy split, which a later policy rule (e.g. a
      // designated empty-assignee fallback) will rely on.
      await loadEditable('tpl_f4a_linear_hidden_policy', f4aLinear({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'threshold', approvalThreshold: 3, emptyAssigneePolicy: 'error' }))
      const threshold = q<HTMLInputElement>('approval-step-threshold')!
      threshold.value = '0'
      threshold.dispatchEvent(new Event('input'))
      await flushUi()
      q<HTMLInputElement>('approval-step-approval-type-auto-approve')!.click()
      await flushUi()

      expect(q('approval-step-source-kind')).toBeNull()
      expect(q('approval-step-threshold')).not.toBeNull()
      expect(q('approval-step-same-person-policy')).not.toBeNull()
      expect(q('approval-step-timeout-section')).toBeNull()
      expect(hiddenErrors('approval-step-approval-type-hidden-error')).toEqual([expect.stringContaining('门槛会签人数')])
      expect(q('approval-step-approval-type-clear-timeout')).toBeNull()

      const fixed = q<HTMLInputElement>('approval-step-threshold')!
      fixed.value = '2'
      fixed.dispatchEvent(new Event('input'))
      await flushUi()
      // Sticky reveal (gate r2 P3-1): notice gone, rows still mounted, source rows still hidden.
      expect(q('approval-step-approval-type-hidden-errors-hint')).toBeNull()
      expect(q('approval-step-threshold')).toBe(fixed)
      expect(q('approval-step-source-kind')).toBeNull()
      const payload = await saveAndTakePayload(0)
      expect(JSON.stringify(payload.approvalGraph.nodes[1].config)).toBe(
        JSON.stringify({ approvalMode: 'threshold', approvalThreshold: 2, approvalType: 'auto_approve', emptyAssigneePolicy: 'error' }),
      )
      expect(q('approval-step-threshold')).toBeNull()
    })

    // Shared setup for the sticky / read-only / duplicate pins below: tick 启用超时处理 (left empty) on
    // every linear step, then switch every step to 自动通过 ⇒ each step's hidden timeout is failing.
    async function brokenTimeoutAutoSteps(): Promise<void> {
      for (const enable of Array.from(container!.querySelectorAll<HTMLInputElement>('[data-testid="approval-step-timeout-enabled"]'))) {
        enable.checked = true
        enable.dispatchEvent(new Event('change'))
      }
      await flushUi()
      for (const radio of Array.from(container!.querySelectorAll<HTMLInputElement>('[data-testid="approval-step-approval-type-auto-approve"]'))) radio.click()
      await flushUi()
    }

    it('HIDDEN-BLOCK GUARD (LINEAR) STICKY REVEAL (gate r2 P3-1): typing into the revealed minutes field never unmounts it — the keystroke that makes the step valid keeps the field, the save carries the full value', async () => {
      await loadEditable('tpl_f4a_linear_sticky_typing', f4aLinear({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' }))
      await brokenTimeoutAutoSteps()
      // 提醒 first (the order that used to unmount), then type 6 … 60 into the SAME input element.
      select(q<HTMLSelectElement>('approval-step-timeout-effect'), 'remind')
      await flushUi()
      const minutes = q<HTMLInputElement>('approval-step-timeout-after-minutes')!
      minutes.value = '6'
      minutes.dispatchEvent(new Event('input'))
      await flushUi()
      // The step is valid now (notice gone) — the field the author is typing in is still mounted.
      expect(q('approval-step-approval-type-hidden-errors-hint')).toBeNull()
      expect(q('approval-step-timeout-section')).not.toBeNull()
      expect(q('approval-step-timeout-after-minutes')).toBe(minutes)
      minutes.value = '60'
      minutes.dispatchEvent(new Event('input'))
      await flushUi()
      expect(q('approval-step-timeout-after-minutes')).toBe(minutes)
      const payload = await saveAndTakePayload(0)
      expect(payload.approvalGraph.nodes[1].config.timeout).toEqual({ afterMinutes: 60, effect: 'remind' })
      expect(q('approval-step-timeout-section')).toBeNull()
    })

    it('HIDDEN-BLOCK GUARD (LINEAR) STICKY REVEAL releases on a 审批类型 change: 人工审批 then back to 自动通过 with valid values hides the timeout section again', async () => {
      await loadEditable('tpl_f4a_linear_sticky_release', f4aLinear({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' }))
      await brokenTimeoutAutoSteps()
      select(q<HTMLSelectElement>('approval-step-timeout-effect'), 'remind')
      await flushUi()
      const minutes = q<HTMLInputElement>('approval-step-timeout-after-minutes')!
      minutes.value = '45'
      minutes.dispatchEvent(new Event('input'))
      await flushUi()
      expect(q('approval-step-timeout-section')).not.toBeNull() // sticky
      q<HTMLInputElement>('approval-step-approval-type-manual')!.click()
      await flushUi()
      // While the radio says 人工审批 the step keeps its sources ⇒ the section renders anyway.
      expect(q('approval-step-timeout-section')).not.toBeNull()
      q<HTMLInputElement>('approval-step-approval-type-auto-approve')!.click()
      await flushUi()
      // Back on 自动通过 with a VALID timeout ⇒ released, not re-revealed.
      expect(q('approval-step-source-kind')).toBeNull()
      expect(q('approval-step-timeout-section')).toBeNull()
      expect(q('approval-step-approval-type-hidden-errors-hint')).toBeNull()
    })

    it('HIDDEN-BLOCK GUARD (LINEAR) two SAME-NAMED sourceless auto steps with broken timeouts are BOTH revealed (call-site multiset, gate r2 P2-1)', async () => {
      const node = (key: string) => ({ key, type: 'approval', name: '审批', config: { assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } })
      await loadEditable('tpl_f4a_dup_names', {
        nodes: [{ key: 'start', type: 'start', name: '发起', config: {} }, node('approval_1'), node('approval_2'), { key: 'end', type: 'end', name: '结束', config: {} }],
        edges: [
          { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
          { key: 'edge-approval_1-approval_2', source: 'approval_1', target: 'approval_2' },
          { key: 'edge-approval_2-end', source: 'approval_2', target: 'end' },
        ],
      })
      await brokenTimeoutAutoSteps()
      expect(container!.querySelectorAll('[data-testid="approval-step-timeout-section"]')).toHaveLength(2)
      expect(container!.querySelectorAll('[data-testid="approval-step-approval-type-hidden-errors-hint"]')).toHaveLength(2)
      expect(container!.querySelectorAll('[data-testid="approval-step-approval-type-hidden-error"]')).toHaveLength(4)
    })

    it('HIDDEN-BLOCK GUARD (LINEAR) 关闭超时 is inert when read-only (gate r2 P3-2): disabled, and a forced click leaves the draft untouched', async () => {
      await loadEditable('tpl_f4a_linear_hidden_timeout_readonly', f4aLinear({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' }))
      await brokenTimeoutAutoSteps()
      canManageTemplates.value = false
      await flushUi()
      const clear = q<HTMLButtonElement>('approval-step-approval-type-clear-timeout')!
      expect(clear.disabled).toBe(true)
      // Simulate a neutered :disabled — the handler's own readOnly guard must still refuse.
      clear.removeAttribute('disabled')
      clear.click()
      await flushUi()
      expect(q<HTMLInputElement>('approval-step-timeout-enabled')!.checked).toBe(true)
      expect(hiddenErrors('approval-step-approval-type-hidden-error')).toHaveLength(2)
    })

    it('HIDDEN-BLOCK GUARD (CANVAS edit model): a 转交他人 timeout with no target switched to 自动通过 stays VISIBLE with a notice and blocks save; choosing 提醒 hides it and the save proceeds', async () => {
      await loadEditable('tpl_f4a_complex_hidden_timeout', f4aComplex({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' }))
      const editor = () => container!.querySelector('[data-approval-node="approval_1"]') as HTMLElement
      const enable = editor().querySelector('[data-testid="approval-node-timeout-enabled"]') as HTMLInputElement
      enable.checked = true
      enable.dispatchEvent(new Event('change'))
      await flushUi()
      select(editor().querySelector('[data-testid="approval-node-timeout-effect"]'), 'transfer')
      await flushUi()
      ;(editor().querySelector('[data-testid="approval-node-approval-type-auto-approve"]') as HTMLInputElement).click()
      await flushUi()

      expect(editor().querySelectorAll('[data-testid="approval-node-source-card"]')).toHaveLength(0)
      expect(editor().querySelector('[data-testid="approval-node-mode"]')).toBeNull()
      expect(editor().querySelector('[data-testid="approval-node-timeout-section"]')).not.toBeNull()
      expect(editor().querySelector('[data-testid="approval-node-timeout-transfer-target"]')).not.toBeNull()
      expect(editor().querySelector('[data-testid="approval-node-approval-type-hidden-errors-hint"]')).not.toBeNull()
      expect(hiddenErrors('approval-node-approval-type-hidden-error')).toEqual(['审批节点 approval_1 的超时转交需要选择接收人'])
      q<HTMLButtonElement>('approval-template-save-button')!.click()
      await flushUi()
      expect(updateTemplateSpy).not.toHaveBeenCalled()
      expect(q('approval-template-validation-summary')!.textContent).toContain('审批节点 approval_1 的超时转交需要选择接收人')

      select(editor().querySelector('[data-testid="approval-node-timeout-effect"]'), 'remind')
      await flushUi()
      expect(editor().querySelector('[data-testid="approval-node-timeout-section"]')).toBeNull()
      expect(editor().querySelector('[data-testid="approval-node-approval-type-hidden-errors-hint"]')).toBeNull()
      const payload = await saveAndTakePayload(0)
      const config = payload.approvalGraph.nodes.find((n: any) => n.key === 'approval_1').config
      expect(config.approvalType).toBe('auto_approve')
      expect(Object.prototype.hasOwnProperty.call(config, 'assigneeSources')).toBe(false)
      expect(config.timeout).toEqual({ afterMinutes: 60, effect: 'remind' })
    })

    it('HIDDEN-BLOCK GUARD (CANVAS edit model): 关闭超时 on the notice clears the timeout (author action) and the save carries none', async () => {
      await loadEditable('tpl_f4a_complex_hidden_timeout_clear', f4aComplex({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' }))
      const editor = () => container!.querySelector('[data-approval-node="approval_1"]') as HTMLElement
      const enable = editor().querySelector('[data-testid="approval-node-timeout-enabled"]') as HTMLInputElement
      enable.checked = true
      enable.dispatchEvent(new Event('change'))
      await flushUi()
      select(editor().querySelector('[data-testid="approval-node-timeout-effect"]'), 'transfer')
      await flushUi()
      ;(editor().querySelector('[data-testid="approval-node-approval-type-auto-approve"]') as HTMLInputElement).click()
      await flushUi()
      ;(editor().querySelector('[data-testid="approval-node-approval-type-clear-timeout"]') as HTMLButtonElement).click()
      await flushUi()
      expect(editor().querySelector('[data-testid="approval-node-timeout-section"]')).toBeNull()
      expect(editor().querySelector('[data-testid="approval-node-approval-type-hidden-errors-hint"]')).toBeNull()
      const payload = await saveAndTakePayload(0)
      const config = payload.approvalGraph.nodes.find((n: any) => n.key === 'approval_1').config
      expect(Object.prototype.hasOwnProperty.call(config, 'timeout')).toBe(false)
      expect(config.approvalType).toBe('auto_approve')
      expect(Object.prototype.hasOwnProperty.call(config, 'assigneeSources')).toBe(false)
    })

    it("an approvalType outside the FE union ('auto_reject') opens READ-ONLY with save disabled — never silently dropped (gate X-3 analog)", async () => {
      setRouteParams({ id: 'tpl_f4a_auto_reject' })
      getTemplateSpy.mockResolvedValue(buildTemplate({
        approvalGraph: f4aLinear({ assigneeSources: [{ kind: 'requester' }], approvalMode: 'single', approvalType: 'auto_reject', emptyAssigneePolicy: 'error' }) as any,
      }))
      await mountView()
      await flushUi()
      expect(q('approval-template-unsupported-alert')).not.toBeNull()
      const save = q<HTMLButtonElement>('approval-template-save-button')!
      expect(save.disabled).toBe(true)
      save.click()
      await flushUi()
      expect(updateTemplateSpy).not.toHaveBeenCalled()
    })

    // Gate r3 P3-1: the linear sticky reveal is per step and per block. X1/X2 pin step isolation
    // (a reveal or a 审批类型 change on one step never touches another); X3 pins that 关闭超时 releases only `timeout`.
    const gateR3TwoSteps = () => ({
      nodes: [
        { key: 'start', type: 'start', name: '发起', config: {} },
        { key: 'approval_1', type: 'approval', name: '审批人 1', config: { assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'approval_2', type: 'approval', name: '审批人 2', config: { approvalMode: 'single', approvalType: 'auto_approve', emptyAssigneePolicy: 'error', timeout: { afterMinutes: 30, effect: 'remind' } } },
        { key: 'end', type: 'end', name: '结束', config: {} },
      ],
      edges: [
        { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
        { key: 'edge-approval_1-approval_2', source: 'approval_1', target: 'approval_2' },
        { key: 'edge-approval_2-end', source: 'approval_2', target: 'end' },
      ],
    })
    const gateR3Rows = () => Array.from(container!.querySelectorAll<HTMLElement>('[data-testid="approval-template-step-row"]'))
    const gateR3In = <T extends Element = HTMLElement>(row: HTMLElement | undefined, testId: string) => row!.querySelector(`[data-testid="${testId}"]`) as T | null

    async function gateR3BreakThenFixStep1(): Promise<HTMLInputElement> {
      expect(gateR3Rows()).toHaveLength(2)
      expect(gateR3In(gateR3Rows()[0], 'approval-step-timeout-section')).not.toBeNull()
      expect(gateR3In(gateR3Rows()[1], 'approval-step-timeout-section')).toBeNull()
      const enable = gateR3In<HTMLInputElement>(gateR3Rows()[0], 'approval-step-timeout-enabled')!
      enable.checked = true
      enable.dispatchEvent(new Event('change'))
      await flushUi()
      gateR3In<HTMLInputElement>(gateR3Rows()[0], 'approval-step-approval-type-auto-approve')!.click()
      await flushUi()
      expect(gateR3In(gateR3Rows()[0], 'approval-step-approval-type-hidden-errors-hint')).not.toBeNull()
      expect(gateR3In(gateR3Rows()[0], 'approval-step-timeout-section')).not.toBeNull()
      expect(gateR3In(gateR3Rows()[1], 'approval-step-timeout-section')).toBeNull()
      select(gateR3In<HTMLSelectElement>(gateR3Rows()[0], 'approval-step-timeout-effect'), 'remind')
      await flushUi()
      const minutes = gateR3In<HTMLInputElement>(gateR3Rows()[0], 'approval-step-timeout-after-minutes')!
      minutes.value = '45'
      minutes.dispatchEvent(new Event('input'))
      await flushUi()
      expect(gateR3In(gateR3Rows()[0], 'approval-step-approval-type-hidden-errors-hint')).toBeNull()
      expect(gateR3In(gateR3Rows()[0], 'approval-step-timeout-after-minutes')).toBe(minutes)
      return minutes
    }

    it('GATE-R3 X1: a sticky reveal on step 1 never reveals step 2 (valid hidden timeout stays hidden)', async () => {
      await loadEditable('tpl_gate_r3_x1', gateR3TwoSteps())
      await gateR3BreakThenFixStep1()
      expect(container!.querySelectorAll('[data-testid="approval-step-timeout-section"]')).toHaveLength(1)
      expect(gateR3In(gateR3Rows()[0], 'approval-step-timeout-section')).not.toBeNull()
      expect(gateR3In(gateR3Rows()[1], 'approval-step-timeout-section')).toBeNull()
    })

    it('GATE-R3 X2: a 审批类型 change on step 2 never releases step 1 (the field being edited stays mounted)', async () => {
      await loadEditable('tpl_gate_r3_x2', gateR3TwoSteps())
      const minutes = await gateR3BreakThenFixStep1()
      gateR3In<HTMLInputElement>(gateR3Rows()[1], 'approval-step-approval-type-manual')!.click()
      await flushUi()
      expect(gateR3In(gateR3Rows()[0], 'approval-step-timeout-after-minutes')).toBe(minutes)
      gateR3In<HTMLInputElement>(gateR3Rows()[1], 'approval-step-approval-type-auto-approve')!.click()
      await flushUi()
      expect(gateR3In(gateR3Rows()[0], 'approval-step-timeout-after-minutes')).toBe(minutes)
      expect(gateR3In(gateR3Rows()[1], 'approval-step-timeout-section')).toBeNull()
      const payload = await saveAndTakePayload(0)
      const approvals = payload.approvalGraph.nodes.filter((n: any) => n.type === 'approval')
      expect(approvals.map((n: any) => n.config.timeout)).toEqual([{ afterMinutes: 45, effect: 'remind' }, { afterMinutes: 30, effect: 'remind' }])
      expect(container!.querySelectorAll('[data-testid="approval-step-timeout-section"]')).toHaveLength(0)
    })

    it('GATE-R3 X3: 关闭超时 releases only the timeout block; a sticky policy block stays mounted', async () => {
      await loadEditable('tpl_gate_r3_x3', f4aLinear({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'threshold', approvalThreshold: 3, emptyAssigneePolicy: 'error' }))
      const threshold = q<HTMLInputElement>('approval-step-threshold')!
      threshold.value = '0'
      threshold.dispatchEvent(new Event('input'))
      await flushUi()
      const enable = q<HTMLInputElement>('approval-step-timeout-enabled')!
      enable.checked = true
      enable.dispatchEvent(new Event('change'))
      await flushUi()
      q<HTMLInputElement>('approval-step-approval-type-auto-approve')!.click()
      await flushUi()
      expect(q('approval-step-threshold')).not.toBeNull()
      expect(q('approval-step-timeout-section')).not.toBeNull()
      const fixed = q<HTMLInputElement>('approval-step-threshold')!
      fixed.value = '2'
      fixed.dispatchEvent(new Event('input'))
      await flushUi()
      expect(q('approval-step-threshold')).toBe(fixed)
      q<HTMLButtonElement>('approval-step-approval-type-clear-timeout')!.click()
      await flushUi()
      expect(q('approval-step-timeout-section')).toBeNull()
      expect(q('approval-step-threshold')).toBe(fixed)
    })

    // ── W1-1a × F4-A, owner ruling 2026-10-10 「F1 选 b」: 转交指定人员 with no target on a sourceless
    // auto_approve step / node is covered by the HIDDEN-BLOCK GUARD. The error is attributed to the
    // `policy` block, that block is revealed WITH the fallback pickers inside it, and the save is blocked
    // with a named cause; picking a target unblocks it and the save carries the fallback with NO assignee
    // sources. The backend B-s10 rejects the untargeted state on every write, so the block is required.
    const F1B_LINEAR_MSG = '审批人 1 的空审批人策略为「转交指定人员」，需要至少指定一位用户或一个角色'
    const F1B_CANVAS_MSG = '审批节点 approval_1 的空审批人策略为「转交指定人员」，需要至少指定一位用户或一个角色'

    it('W1-1a F1(b) pure: designated-without-target on a sourceless auto_approve step / node is attributed to the POLICY block only; the linear policy neutralizer also resets samePersonPolicy (B1)', () => {
      const linear = draftFromTemplate(buildTemplate({
        approvalGraph: f4aLinear({ approvalMode: 'single', approvalType: 'auto_approve', emptyAssigneePolicy: 'designated' }) as any,
      }))
      const step = linear.steps[0]!
      expect(stepOmitsAssigneeSources(step)).toBe(true)
      expect(step.emptyAssigneePolicy).toBe('designated')
      expect(validateTemplateApprovalFlow(linear)).toContain(F1B_LINEAR_MSG)
      expect(stepHiddenBlockLiveErrors(linear, step)).toEqual({ policy: [F1B_LINEAR_MSG] })

      const complex = draftFromTemplate(buildTemplate({
        approvalGraph: f4aComplex({ approvalMode: 'single', approvalType: 'auto_approve', emptyAssigneePolicy: 'designated' }) as any,
      }))
      expect(validateTemplateApprovalFlow(complex)).toContain(F1B_CANVAS_MSG)
      expect(approvalNodeEditHiddenBlockLiveErrors(complex, 'approval_1')).toEqual({ policy: [F1B_CANVAS_MSG] })

      // B1: every policy-row draft field is reset by the policy neutralizer. Behaviourally inert today
      // (no validator rule reads samePersonPolicy), so the neutralizer's output is pinned directly.
      const neutral = APPROVAL_STEP_HIDDEN_BLOCK_NEUTRALIZERS.policy({ ...step, samePersonPolicy: 'auto_skip' })
      expect(neutral.samePersonPolicy).toBeUndefined()
      expect(neutral.emptyAssigneePolicy).toBe('error')
    })

    it('W1-1a F1(b) LINEAR: 转交指定人员 with no target, switched to 自动通过, REVEALS the policy rows with the pickers (source rows stay hidden), names the error and blocks save; a picked role clears the notice, the rows stay (sticky) and the save carries designated + fallback with NO assigneeSources', async () => {
      stubDirectoryFetch({ users: [], roles: [{ id: 'role-pick', name: '审批管理员' }] })
      await loadEditable('tpl_w11a_f1b_linear', f4aLinear({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' }))
      select(q<HTMLSelectElement>('approval-step-empty-policy'), 'designated')
      await flushUi()
      expect(q('approval-step-empty-fallback-role-picker')).not.toBeNull()
      expect(q('approval-step-approval-type-hidden-errors-hint')).toBeNull()
      q<HTMLInputElement>('approval-step-approval-type-auto-approve')!.click()
      await flushUi()

      expect(q('approval-step-source-kind')).toBeNull()
      expect(q<HTMLSelectElement>('approval-step-empty-policy')!.value).toBe('designated')
      expect(q('approval-step-empty-fallback-user-picker')).not.toBeNull()
      expect(q('approval-step-empty-fallback-role-picker')).not.toBeNull()
      expect(q('approval-step-same-person-policy')).not.toBeNull()
      expect(q('approval-step-timeout-section')).toBeNull()
      expect(q('approval-step-approval-type-hidden-errors-hint')).not.toBeNull()
      expect(hiddenErrors('approval-step-approval-type-hidden-error')).toEqual([F1B_LINEAR_MSG])
      expect(q('approval-step-approval-type-clear-timeout')).toBeNull()
      q<HTMLButtonElement>('approval-template-save-button')!.click()
      await flushUi()
      expect(updateTemplateSpy).not.toHaveBeenCalled()
      expect(q('approval-template-validation-summary')!.textContent).toContain(F1B_LINEAR_MSG)

      const rolePicker = q<HTMLSelectElement>('approval-step-empty-fallback-role-picker')!
      await vi.waitFor(() => expect(optionText(rolePicker, 'role-pick')).toBe('审批管理员'))
      pickOptions(rolePicker, ['role-pick'])
      await flushUi()
      expect(q('approval-step-approval-type-hidden-errors-hint')).toBeNull()
      expect(q('approval-step-empty-fallback-role-picker')).toBe(rolePicker)
      expect(q('approval-step-source-kind')).toBeNull()
      const payload = await saveAndTakePayload(0)
      const config = payload.approvalGraph.nodes.find((n: any) => n.type === 'approval').config
      expect(config.approvalType).toBe('auto_approve')
      expect(Object.prototype.hasOwnProperty.call(config, 'assigneeSources')).toBe(false)
      expect(config.emptyAssigneePolicy).toBe('designated')
      expect(config.emptyAssigneeFallback).toStrictEqual({ roleIds: ['role-pick'] })
      // The completed save re-baselines the draft: the sticky reveal is released and the rows hide again.
      expect(q('approval-step-empty-policy')).toBeNull()
    })

    it('W1-1a F1(b) CANVAS: 转交指定人员 with no target, switched to 自动通过, REVEALS the policy grid with the pickers (cards stay hidden), names the error and blocks save; a picked role clears the notice, the grid STAYS mounted (sticky, train r3 F9) and the save carries designated + fallback with NO assigneeSources', async () => {
      stubDirectoryFetch({ users: [], roles: [{ id: 'role-pick', name: '审批管理员' }] })
      await loadEditable('tpl_w11a_f1b_canvas', f4aComplex({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' }))
      const editor = () => container!.querySelector('[data-approval-node="approval_1"]') as HTMLElement
      const inEditor = <T extends Element = HTMLElement>(testId: string) => editor().querySelector(`[data-testid="${testId}"]`) as T | null
      select(inEditor<HTMLSelectElement>('approval-node-empty-policy'), 'designated')
      await flushUi()
      expect(inEditor('approval-node-empty-fallback-role-picker')).not.toBeNull()
      expect(inEditor('approval-node-approval-type-hidden-errors-hint')).toBeNull()
      inEditor<HTMLInputElement>('approval-node-approval-type-auto-approve')!.click()
      await flushUi()

      expect(editor().querySelectorAll('[data-testid="approval-node-source-card"]')).toHaveLength(0)
      expect(inEditor('approval-node-mode')).not.toBeNull()
      expect(inEditor<HTMLSelectElement>('approval-node-empty-policy')!.value).toBe('designated')
      expect(inEditor('approval-node-empty-fallback-user-picker')).not.toBeNull()
      expect(inEditor('approval-node-empty-fallback-role-picker')).not.toBeNull()
      expect(inEditor('approval-node-same-person-policy')).not.toBeNull()
      expect(inEditor('approval-node-timeout-section')).toBeNull()
      expect(inEditor('approval-node-approval-type-hidden-errors-hint')).not.toBeNull()
      expect(hiddenErrors('approval-node-approval-type-hidden-error')).toEqual([F1B_CANVAS_MSG])
      expect(inEditor('approval-node-approval-type-clear-timeout')).toBeNull()
      q<HTMLButtonElement>('approval-template-save-button')!.click()
      await flushUi()
      expect(updateTemplateSpy).not.toHaveBeenCalled()
      expect(q('approval-template-validation-summary')!.textContent).toContain(F1B_CANVAS_MSG)

      const rolePicker = inEditor<HTMLSelectElement>('approval-node-empty-fallback-role-picker')!
      await vi.waitFor(() => expect(optionText(rolePicker, 'role-pick')).toBe('审批管理员'))
      pickOptions(rolePicker, ['role-pick'])
      await flushUi()
      expect(inEditor('approval-node-approval-type-hidden-errors-hint')).toBeNull()
      // STICKY: the pick made the block valid, and the picker being edited stays mounted (same element).
      expect(inEditor('approval-node-empty-fallback-role-picker')).toBe(rolePicker)
      expect(editor().querySelectorAll('[data-testid="approval-node-source-card"]')).toHaveLength(0)
      const payload = await saveAndTakePayload(0)
      const config = payload.approvalGraph.nodes.find((n: any) => n.key === 'approval_1').config
      expect(config.approvalType).toBe('auto_approve')
      expect(Object.prototype.hasOwnProperty.call(config, 'assigneeSources')).toBe(false)
      expect(config.emptyAssigneePolicy).toBe('designated')
      expect(config.emptyAssigneeFallback).toStrictEqual({ roleIds: ['role-pick'] })
      // The completed save re-baselines the draft: the sticky reveal is released and the grid hides again.
      expect(inEditor('approval-node-empty-policy')).toBeNull()
    })
  })

  // R-43 (B) — condition values by field type, mounted. Branch rules are edited in BOTH hosts of the
  // shared condition editor (the flag-off structured list and the Canvas inspector); visibility rules
  // here go through the flag-off legacy inline editor (Designer 2.0 is covered by
  // approval-form-field-inspector.spec.ts). The test locale is en, so new copy is the EN table.
  describe('R-43 (B) typed condition values (mounted)', () => {
    type Rule = { fieldId: string; operator: string; value?: unknown }
    const OPTION_FIELDS = [
      { id: 'amount', type: 'number', label: '金额', required: true },
      { id: 'kind', type: 'select', label: '类型', options: [{ label: '出差', value: 'opt_trip' }, { label: '其他', value: 'opt_other' }] },
      { id: 'tags', type: 'multi-select', label: '标签', options: [{ label: '加急', value: 'opt_urgent' }, { label: '普通', value: 'opt_normal' }] },
      { id: 'reason', type: 'text', label: '事由' },
      { id: 'reviewer', type: 'user', label: '审批人', required: true },
    ]
    function typedTemplate(rules: Rule[], extraFields: unknown[] = []) {
      return buildTemplate({
        formSchema: { fields: [...OPTION_FIELDS, ...extraFields] } as any,
        approvalGraph: {
          nodes: [
            { key: 'start', type: 'start', name: '发起', config: {} },
            { key: 'cond_1', type: 'condition', name: '判断', config: { branches: [{ edgeKey: 'e-a', rules }], defaultEdgeKey: 'e-b' } },
            { key: 'app_a', type: 'approval', name: 'A', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
            { key: 'end', type: 'end', name: '结束', config: {} },
          ],
          edges: [
            { key: 'e-start-c', source: 'start', target: 'cond_1' },
            { key: 'e-a', source: 'cond_1', target: 'app_a' },
            { key: 'e-b', source: 'cond_1', target: 'end' },
            { key: 'e-a-end', source: 'app_a', target: 'end' },
          ],
        } as any,
      })
    }
    async function mountTyped(rules: Rule[], canvas = false, extraFields: unknown[] = []): Promise<ParentNode> {
      approvalCanvasV2.value = canvas
      setRouteParams({ id: 'tpl_typed' })
      getTemplateSpy.mockResolvedValue(typedTemplate(rules, extraFields))
      await mountView()
      await flushUi()
      if (!canvas) return container!
      ;(container!.querySelector(
        '[data-testid="approval-canvas-node"][data-node-type="condition"] [data-testid="approval-canvas-node-select"]',
      ) as HTMLButtonElement).click()
      await flushUi()
      const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]')
      expect(inspector).not.toBeNull()
      return inspector!
    }
    const rows = (scope: ParentNode) => Array.from(scope.querySelectorAll('[data-testid="approval-condition-rule"]')) as HTMLElement[]
    const inRule = (scope: ParentNode, index: number, testId: string) =>
      rows(scope)[index]?.querySelector(`[data-testid="${testId}"]`) as HTMLSelectElement & HTMLTextAreaElement | null
    async function choose(el: HTMLSelectElement | null, value: string) {
      expect(el).not.toBeNull()
      el!.value = value
      el!.dispatchEvent(new Event('change'))
      await flushUi()
    }
    async function type(el: HTMLInputElement | HTMLTextAreaElement | null, value: string) {
      expect(el).not.toBeNull()
      el!.value = value
      el!.dispatchEvent(new Event('input'))
      await flushUi()
    }
    async function saveRules(): Promise<Rule[]> {
      ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
      await flushUi()
      expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
      const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
      return payload.approvalGraph.nodes.find((node: any) => node.key === 'cond_1').config.branches[0].rules
    }
    async function saveFields(): Promise<any[]> {
      ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
      await flushUi()
      expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
      return (updateTemplateSpy.mock.calls[0]?.[1] as any).formSchema.fields
    }
    const branchHead = (scope: ParentNode) =>
      (scope.querySelector('[data-testid="approval-condition-branch"]')?.textContent ?? '')

    it('marks every rule that can never take effect, and an unedited save keeps all of them byte-identical (no rewrite, no blocker)', async () => {
      const rules: Rule[] = [
        { fieldId: 'kind', operator: 'eq', value: 'opt_gone' },
        { fieldId: 'tags', operator: 'eq', value: 'opt_urgent' },
        { fieldId: 'amount', operator: 'eq', value: '5000' },
        { fieldId: 'reason', operator: 'in', value: 'a' },
        { fieldId: 'amount', operator: 'gt', value: '5000' },
        // Gate r1 F1: a LIST under a single-value operator (eq never matches, neq always matches).
        { fieldId: 'kind', operator: 'eq', value: ['opt_trip'] },
        { fieldId: 'reason', operator: 'neq', value: ['a', 'b'] },
        { fieldId: 'amount', operator: 'gte', value: [1, 2] },
      ]
      const scope = await mountTyped(rules)
      const issue = (index: number) => inRule(scope, index, 'approval-condition-rule-issue')?.textContent ?? ''
      expect(issue(0)).toBe(conditionValueIssueText(['value-not-option'], false))
      expect(issue(1)).toBe(conditionValueIssueText(['operator-not-effective'], false))
      expect(issue(2)).toBe(conditionValueIssueText(['not-number'], false))
      expect(issue(3)).toBe(conditionValueIssueText(['in-not-list'], false))
      expect(inRule(scope, 4, 'approval-condition-rule-issue')).toBeNull() // gt normalises '5000': in effect today
      // …and its number box shows that number (display only), while eq's ineffective string shows empty.
      expect((inRule(scope, 4, 'approval-condition-rule-number-value') as unknown as HTMLInputElement).value).toBe('5000')
      expect((inRule(scope, 2, 'approval-condition-rule-number-value') as unknown as HTMLInputElement).value).toBe('')
      const tagOperator = inRule(scope, 1, 'approval-condition-rule-operator')!
      const eqChoice = Array.from(tagOperator.options).find((option) => option.value === 'eq')
      expect(eqChoice?.disabled).toBe(true)
      expect(eqChoice?.textContent).toContain(CONDITION_VALUE_COPY_EN.notApplicableSuffix.trim())
      for (const index of [5, 6, 7]) expect(issue(index)).toBe(conditionValueIssueText(['list-not-scalar'], false))
      // Gate r3 F3-1: a marked value in a free-text box shows EMPTY; the saved value is a read-only note.
      const storedNote = (index: number) => inRule(scope, index, 'approval-condition-rule-stored-value-text')?.textContent ?? null
      expect(inRule(scope, 3, 'approval-condition-rule-values')!.value).toBe('')
      expect(storedNote(3)).toBe('a')
      expect((inRule(scope, 6, 'approval-condition-rule-value') as unknown as HTMLInputElement).value).toBe('')
      expect(storedNote(6)).toBe('["a","b"]')
      // gate r4 NIT-f: the number box left empty by eq's string shows the saved value read-only too
      expect(storedNote(2)).toBe('5000')
      expect(storedNote(7)).toBe('[1,2]')
      // option pickers keep their own placeholders (no note); an unmarked rule has none
      for (const index of [0, 1, 4, 5]) expect(storedNote(index)).toBeNull()
      // The single-option picker shows the invalid placeholder for the list (never an option picked).
      const listPicker = inRule(scope, 5, 'approval-condition-rule-option-value')!
      expect(listPicker.getAttribute('data-model-value')).toBe(JSON.stringify(STALE_OPTION_KEY))
      expect(Array.from(listPicker.options).find((option) => option.value === STALE_OPTION_KEY)?.disabled).toBe(true)
      expect(await saveRules()).toStrictEqual(rules)
    })

    for (const canvas of [false, true]) {
      const host = canvas ? 'Canvas inspector' : 'structured list'
      it(`${host}: a select rule picks an option NAME and saves the option VALUE; the branch summary shows the name`, async () => {
        const scope = await mountTyped([{ fieldId: 'kind', operator: 'eq', value: 'opt_other' }], canvas)
        const select = inRule(scope, 0, 'approval-condition-rule-option-value')!
        expect(Array.from(select.options).map((option) => option.textContent)).toEqual(['出差', '其他'])
        expect(select.textContent).not.toContain('opt_')
        expect(inRule(scope, 0, 'approval-condition-rule-value')).toBeNull()
        await choose(select, 'opt_trip')
        expect(branchHead(scope)).toContain('出差')
        expect(branchHead(scope)).not.toContain('opt_trip')
        expect(await saveRules()).toStrictEqual([{ fieldId: 'kind', operator: 'eq', value: 'opt_trip' }])
      })

      it(`${host}: multi-select offers only in / isEmpty; in saves an ARRAY of option values in option order (select too)`, async () => {
        const scope = await mountTyped([
          { fieldId: 'tags', operator: 'eq', value: 'opt_urgent' },
          { fieldId: 'kind', operator: 'eq', value: 'opt_trip' },
        ], canvas)
        const operator = inRule(scope, 0, 'approval-condition-rule-operator')!
        expect(Array.from(operator.options).filter((option) => !option.disabled).map((option) => option.value)).toEqual(['in', 'isEmpty'])
        await choose(operator, 'in')
        const tagValues = inRule(scope, 0, 'approval-condition-rule-option-values')!
        expect(JSON.parse(tagValues.getAttribute('data-model-value')!)).toEqual(['opt_urgent'])
        pickOptions(tagValues, ['opt_normal', 'opt_urgent'])
        await flushUi()
        expect(JSON.parse(inRule(scope, 0, 'approval-condition-rule-option-values')!.getAttribute('data-model-value')!)).toEqual(['opt_urgent', 'opt_normal'])
        await choose(inRule(scope, 1, 'approval-condition-rule-operator'), 'in')
        pickOptions(inRule(scope, 1, 'approval-condition-rule-option-values')!, ['opt_trip', 'opt_other'])
        await flushUi()
        expect(await saveRules()).toStrictEqual([
          { fieldId: 'tags', operator: 'in', value: ['opt_urgent', 'opt_normal'] },
          { fieldId: 'kind', operator: 'in', value: ['opt_trip', 'opt_other'] },
        ])
      })

      it(`${host}: in → isEmpty → eq/gt keeps the FIRST entry (never a list under a single-value operator)`, async () => {
        const scope = await mountTyped([
          { fieldId: 'reason', operator: 'in', value: ['a', 'b'] },
          { fieldId: 'kind', operator: 'in', value: ['opt_trip', 'opt_other'] },
          { fieldId: 'amount', operator: 'in', value: [1, 2] },
          { fieldId: 'amount', operator: 'in', value: [3, 4] },
        ], canvas)
        for (const [index, next] of [[0, 'eq'], [1, 'eq'], [2, 'eq'], [3, 'gt']] as const) {
          await choose(inRule(scope, index, 'approval-condition-rule-operator'), 'isEmpty')
          await choose(inRule(scope, index, 'approval-condition-rule-operator'), next)
        }
        expect((inRule(scope, 0, 'approval-condition-rule-value') as unknown as HTMLInputElement).value).toBe('a')
        expect(inRule(scope, 1, 'approval-condition-rule-option-value')!.getAttribute('data-model-value')).toBe('"opt_trip"')
        expect((inRule(scope, 2, 'approval-condition-rule-number-value') as unknown as HTMLInputElement).value).toBe('1')
        expect(rows(scope).some((row) => row.querySelector('[data-testid="approval-condition-rule-issue"]'))).toBe(false)
        expect(branchHead(scope)).toContain('事由 = 「a」 且 类型 = 「出差」 且 金额 = 1 且 金额 > 3')
        expect(branchHead(scope)).not.toContain('、')
        expect(await saveRules()).toStrictEqual([
          { fieldId: 'reason', operator: 'eq', value: 'a' },
          { fieldId: 'kind', operator: 'eq', value: 'opt_trip' },
          { fieldId: 'amount', operator: 'eq', value: 1 },
          { fieldId: 'amount', operator: 'gt', value: 3 },
        ])
      })

      it(`${host}: in → isEmpty → in keeps the WHOLE list (isEmpty leaves the value untouched)`, async () => {
        const rules: Rule[] = [
          { fieldId: 'reason', operator: 'in', value: ['a', 'b'] },
          { fieldId: 'tags', operator: 'in', value: ['opt_urgent', 'opt_normal'] },
          { fieldId: 'amount', operator: 'in', value: [1, 2] },
        ]
        const scope = await mountTyped(rules.map((rule) => ({ ...rule })), canvas)
        for (const index of [0, 1, 2]) {
          await choose(inRule(scope, index, 'approval-condition-rule-operator'), 'isEmpty')
          await choose(inRule(scope, index, 'approval-condition-rule-operator'), 'in')
        }
        expect(inRule(scope, 0, 'approval-condition-rule-values')!.value).toBe('a\nb')
        expect(JSON.parse(inRule(scope, 1, 'approval-condition-rule-option-values')!.getAttribute('data-model-value')!)).toEqual(['opt_urgent', 'opt_normal'])
        expect(inRule(scope, 2, 'approval-condition-rule-values')!.value).toBe('1\n2')
        expect(await saveRules()).toStrictEqual(rules)
      })

      it(`${host}: number rules save NUMBERS (eq and in); text in saves a list and keeps the typed newlines`, async () => {
        const scope = await mountTyped([
          { fieldId: 'amount', operator: 'eq', value: 1 },
          { fieldId: 'amount', operator: 'in', value: [1] },
          { fieldId: 'reason', operator: 'in', value: ['x'] },
        ], canvas)
        expect(inRule(scope, 0, 'approval-condition-rule-value')).toBeNull()
        await type(inRule(scope, 0, 'approval-condition-rule-number-value'), '5000')
        const numbers = inRule(scope, 1, 'approval-condition-rule-values')!
        expect(numbers.tagName).toBe('TEXTAREA')
        await type(numbers, '1000\n2000\n')
        expect(inRule(scope, 1, 'approval-condition-rule-values')!.value).toBe('1000\n2000\n')
        await type(inRule(scope, 2, 'approval-condition-rule-values'), 'a\nb')
        expect(inRule(scope, 2, 'approval-condition-rule-values')!.value).toBe('a\nb')
        const saved = await saveRules()
        expect(saved).toStrictEqual([
          { fieldId: 'amount', operator: 'eq', value: 5000 },
          { fieldId: 'amount', operator: 'in', value: [1000, 2000] },
          { fieldId: 'reason', operator: 'in', value: ['a', 'b'] },
        ])
        expect(typeof saved[0].value).toBe('number')
      })

      // Gate r3 F3-1: Element Plus emits nothing when the typed text equals what the box shows (the
      // ElInput stub above is faithful to that), so a marked value is shown EMPTY — re-entering it
      // exactly as it was saved is then a real edit that stores the working shape.
      it(`${host}: gate r3 F3-1 — re-entering a marked value as it was saved corrects it (box empty, saved value shown read-only)`, async () => {
        const rules: Rule[] = [
          { fieldId: 'reason', operator: 'in', value: 'a' }, // scalar `in` (pre-R-43 shape)
          { fieldId: 'amount', operator: 'in', value: 5 }, // scalar `in` on a number field
          { fieldId: 'reason', operator: 'eq', value: ['a'] }, // one-entry list under eq
          { fieldId: 'reason', operator: 'eq', value: 5 }, // number on a text field
          { fieldId: 'reason', operator: 'in', value: [1, 2] }, // numbers in a text `in`
          { fieldId: 'reason', operator: 'gt', value: 3 }, // control: in effect, never marked
        ]
        const scope = await mountTyped(rules.map((rule) => ({ ...rule })), canvas)
        const box = (index: number) => (
          inRule(scope, index, 'approval-condition-rule-values') ?? inRule(scope, index, 'approval-condition-rule-value')
        ) as HTMLInputElement | HTMLTextAreaElement
        const storedNote = (index: number) => inRule(scope, index, 'approval-condition-rule-stored-value-text')?.textContent ?? null
        const issue = (index: number) => inRule(scope, index, 'approval-condition-rule-issue')?.textContent ?? null
        expect(issue(0)).toBe(conditionValueIssueText(['in-not-list'], false))
        expect(issue(1)).toBe(conditionValueIssueText(['in-not-list'], false))
        expect(issue(2)).toBe(conditionValueIssueText(['list-not-scalar'], false))
        expect(issue(3)).toBe(conditionValueIssueText(['not-text'], false))
        expect(issue(4)).toBe(conditionValueIssueText(['not-text'], false))
        expect(issue(5)).toBeNull()
        expect([0, 1, 2, 3, 4].map((index) => box(index).value)).toEqual(['', '', '', '', ''])
        expect([0, 1, 2, 3, 4].map(storedNote)).toEqual(['a', '5', '["a"]', '5', '[1,2]'])
        expect(inRule(scope, 0, 'approval-condition-rule-stored-value')!.textContent)
          .toBe(`${CONDITION_VALUE_COPY_EN.storedValuePrefix}a`)
        expect(box(5).value).toBe('3')
        expect(storedNote(5)).toBeNull()

        // re-enter each value exactly as it was saved
        for (const [index, text] of [[0, 'a'], [1, '5'], [2, 'a'], [3, '5'], [4, '1\n2'], [5, '3']] as const) {
          await type(box(index), text)
        }
        expect(rows(scope).some((row) => row.querySelector('[data-testid="approval-condition-rule-issue"]'))).toBe(false)
        expect(rows(scope).some((row) => row.querySelector('[data-testid="approval-condition-rule-stored-value"]'))).toBe(false)
        expect(await saveRules()).toStrictEqual([
          { fieldId: 'reason', operator: 'in', value: ['a'] },
          { fieldId: 'amount', operator: 'in', value: [5] },
          { fieldId: 'reason', operator: 'eq', value: 'a' },
          { fieldId: 'reason', operator: 'eq', value: '5' },
          { fieldId: 'reason', operator: 'in', value: ['1', '2'] },
          // the unmarked gt box showed '3': re-typing it is no edit, so the number stays as saved
          { fieldId: 'reason', operator: 'gt', value: 3 },
        ])
      })

      it(`${host}: gate r3 F3-1 — loading a marked rule never rewrites it (an untouched save is byte-identical)`, async () => {
        const rules: Rule[] = [
          { fieldId: 'reason', operator: 'in', value: 'a' },
          { fieldId: 'reason', operator: 'eq', value: ['a'] },
          { fieldId: 'reason', operator: 'eq', value: 5 },
        ]
        await mountTyped(rules.map((rule) => ({ ...rule })), canvas)
        expect(await saveRules()).toStrictEqual(rules)
      })

      // Gate r5 P3-j: the「saved value」note follows what the `in` textarea actually SHOWS — never
      // the author's unsaved lines, never a duplicate of text already in the box.
      it(`${host}: gate r5 P3-j — typing a non-number line into a valid number list marks it but shows no saved-value note`, async () => {
        const scope = await mountTyped([{ fieldId: 'amount', operator: 'in', value: [1, 2] }], canvas)
        const box = () => inRule(scope, 0, 'approval-condition-rule-values')!
        const issue = () => inRule(scope, 0, 'approval-condition-rule-issue')?.textContent ?? null
        const storedNote = () => inRule(scope, 0, 'approval-condition-rule-stored-value')
        expect(box().value).toBe('1\n2')
        expect(issue()).toBeNull()
        await type(box(), '1\nabc')
        // positive control: the line is kept in the box and marked
        expect(box().value).toBe('1\nabc')
        expect(issue()).toBe(conditionValueIssueText(['not-number'], false))
        expect(storedNote()).toBeNull()
        await type(box(), '1\n2')
        expect(issue()).toBeNull()
        expect(storedNote()).toBeNull()
        expect(await saveRules()).toStrictEqual([{ fieldId: 'amount', operator: 'in', value: [1, 2] }])
      })

      it(`${host}: gate r5 P3-j — a number list stored as digit STRINGS shows an empty box plus the saved value; untouched it saves unchanged`, async () => {
        const rules: Rule[] = [{ fieldId: 'amount', operator: 'in', value: ['1', '2'] }]
        const scope = await mountTyped(rules.map((rule) => ({ ...rule, value: [...(rule.value as string[])] })), canvas)
        expect(inRule(scope, 0, 'approval-condition-rule-values')!.value).toBe('')
        expect(inRule(scope, 0, 'approval-condition-rule-issue')?.textContent).toBe(conditionValueIssueText(['not-number'], false))
        expect(inRule(scope, 0, 'approval-condition-rule-stored-value-text')?.textContent).toBe('["1","2"]')
        expect(await saveRules()).toStrictEqual(rules)
      })

      // R-43 follow-up (b), owner Q2: single select drops gt/gte/lt/lte; a multi-person picker only
      // gets in / isEmpty. A stored rule using a removed operator is MARKED, never rewritten.
      const SIGNERS = { id: 'signers', type: 'user', label: '会签人', props: { selection: 'multi', maxSelections: 3 } }
      const enabledOperators = (el: HTMLSelectElement) =>
        Array.from(el.options).filter((option) => !option.disabled).map((option) => option.value)

      it(`${host}: follow-up (b) — a select rule offers only eq / neq / in / isEmpty; a stored gt is marked (advisory), shown disabled and saved unchanged`, async () => {
        const rules: Rule[] = [
          { fieldId: 'kind', operator: 'eq', value: 'opt_trip' },
          { fieldId: 'kind', operator: 'gt', value: 'opt_trip' },
        ]
        const scope = await mountTyped(rules.map((rule) => ({ ...rule })), canvas)
        expect(enabledOperators(inRule(scope, 0, 'approval-condition-rule-operator')!)).toEqual(['eq', 'neq', 'in', 'isEmpty'])
        expect(inRule(scope, 0, 'approval-condition-rule-issue')).toBeNull()
        const stored = inRule(scope, 1, 'approval-condition-rule-operator')!
        expect(stored.value).toBe('gt')
        expect(Array.from(stored.options).find((option) => option.value === 'gt')?.disabled).toBe(true)
        expect(enabledOperators(stored)).toEqual(['eq', 'neq', 'in', 'isEmpty'])
        expect(inRule(scope, 1, 'approval-condition-rule-issue')?.textContent).toBe(conditionValueIssueText(['operator-option-order'], false))
        expect(inRule(scope, 1, 'approval-condition-rule-option-value')!.getAttribute('data-model-value')).toBe('"opt_trip"')
        expect(await saveRules()).toStrictEqual(rules)
      })

      it(`${host}: follow-up (b) — a multi-person rule offers only in / isEmpty; a stored eq is marked, shown disabled and saved unchanged`, async () => {
        const rules: Rule[] = [
          { fieldId: 'signers', operator: 'eq', value: 'u1' },
          { fieldId: 'reviewer', operator: 'eq', value: 'u1' },
        ]
        const scope = await mountTyped(rules.map((rule) => ({ ...rule })), canvas, [SIGNERS])
        const stored = inRule(scope, 0, 'approval-condition-rule-operator')!
        expect(stored.value).toBe('eq')
        expect(Array.from(stored.options).find((option) => option.value === 'eq')?.disabled).toBe(true)
        expect(enabledOperators(stored)).toEqual(['in', 'isEmpty'])
        expect(inRule(scope, 0, 'approval-condition-rule-issue')?.textContent).toBe(conditionValueIssueText(['operator-multi-person'], false))
        // a single person keeps every operator and is not marked
        expect(enabledOperators(inRule(scope, 1, 'approval-condition-rule-operator')!)).toEqual(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'isEmpty'])
        expect(inRule(scope, 1, 'approval-condition-rule-issue')).toBeNull()
        expect(await saveRules()).toStrictEqual(rules)
      })

      it(`${host}: follow-up (b) — switching a single-person eq rule to the multi-person field moves it to in and keeps the person as a one-entry list`, async () => {
        const scope = await mountTyped([{ fieldId: 'reviewer', operator: 'eq', value: 'u1' }], canvas, [SIGNERS])
        await choose(inRule(scope, 0, 'approval-condition-rule-field'), 'signers')
        expect(inRule(scope, 0, 'approval-condition-rule-operator')!.value).toBe('in')
        expect(inRule(scope, 0, 'approval-condition-rule-issue')).toBeNull()
        expect(await saveRules()).toStrictEqual([{ fieldId: 'signers', operator: 'in', value: ['u1'] }])
      })
    }

    it('gate r3 F3-2: a scalar in on a MULTI-person field takes effect (not marked); on a single-person field it is', async () => {
      const rules: Rule[] = [
        { fieldId: 'signers', operator: 'in', value: 'u1' },
        { fieldId: 'reviewer', operator: 'in', value: 'u1' },
      ]
      const scope = await mountTyped(rules.map((rule) => ({ ...rule })), false, [
        { id: 'signers', type: 'user', label: '会签人', props: { selection: 'multi', maxSelections: 3 } },
      ])
      expect(inRule(scope, 0, 'approval-condition-rule-issue')).toBeNull()
      expect(inRule(scope, 0, 'approval-condition-rule-values')!.value).toBe('u1')
      expect(inRule(scope, 1, 'approval-condition-rule-issue')?.textContent).toBe(conditionValueIssueText(['in-not-list'], false))
      expect(inRule(scope, 1, 'approval-condition-rule-values')!.value).toBe('')
      expect(await saveRules()).toStrictEqual(rules)
    })

    it('gate r3 F3-3: gt on a DATE field with a non-date value is marked; re-typing the number keeps the mark, a date clears it', async () => {
      const scope = await mountTyped([
        { fieldId: 'due', operator: 'gt', value: 3 },
        { fieldId: 'due', operator: 'lte', value: '2026-01-01' },
      ], false, [{ id: 'due', type: 'date', label: '截止日期' }])
      const notDate = conditionValueIssueText(['not-date'], false)
      expect(inRule(scope, 0, 'approval-condition-rule-issue')?.textContent).toBe(notDate)
      expect(inRule(scope, 1, 'approval-condition-rule-issue')).toBeNull()
      const box = inRule(scope, 0, 'approval-condition-rule-value') as unknown as HTMLInputElement
      // not a shape problem: the box shows what is saved (no read-only note)
      expect(box.value).toBe('3')
      expect(inRule(scope, 0, 'approval-condition-rule-stored-value')).toBeNull()
      await type(box, '3')
      expect(inRule(scope, 0, 'approval-condition-rule-issue')?.textContent).toBe(notDate)
      await type(box, '20260101')
      expect(inRule(scope, 0, 'approval-condition-rule-issue')?.textContent).toBe(notDate)
      await type(box, '2026-01-01')
      expect(inRule(scope, 0, 'approval-condition-rule-issue')).toBeNull()
      expect(await saveRules()).toStrictEqual([
        { fieldId: 'due', operator: 'gt', value: '2026-01-01' },
        { fieldId: 'due', operator: 'lte', value: '2026-01-01' },
      ])
    })

    it('gate r2 P3-b: an EMPTY list stored under eq/neq is marked and saved unchanged', async () => {
      const rules: Rule[] = [
        { fieldId: 'kind', operator: 'neq', value: [] },
        { fieldId: 'reason', operator: 'eq', value: [] },
      ]
      const scope = await mountTyped(rules)
      for (const index of [0, 1]) {
        expect(inRule(scope, index, 'approval-condition-rule-issue')?.textContent).toBe(conditionValueIssueText(['list-not-scalar'], false))
      }
      expect(await saveRules()).toStrictEqual(rules)
    })

    it('switching the rule field clears a value that means nothing for the new field and picks an effective operator', async () => {
      const scope = await mountTyped([{ fieldId: 'amount', operator: 'eq', value: 5000 }])
      await choose(inRule(scope, 0, 'approval-condition-rule-field'), 'kind')
      expect(inRule(scope, 0, 'approval-condition-rule-option-value')!.getAttribute('data-model-value')).toBe('""')
      expect(inRule(scope, 0, 'approval-condition-rule-operator')!.value).toBe('eq')
      await choose(inRule(scope, 0, 'approval-condition-rule-field'), 'tags')
      expect(inRule(scope, 0, 'approval-condition-rule-operator')!.value).toBe('in')
      expect(await saveRules()).toStrictEqual([{ fieldId: 'tags', operator: 'in' }])
    })

    it('renaming an option shows the new name with the stored value unchanged; deleting it marks the rule', async () => {
      const scope = await mountTyped([{ fieldId: 'kind', operator: 'eq', value: 'opt_trip' }])
      const kindRow = container!.querySelectorAll('[data-testid="approval-template-field-row"]')[1] as HTMLElement
      const optionsBox = () => kindRow.querySelector('textarea[placeholder="每行一个选项，格式：显示名:值"]') as HTMLTextAreaElement
      await type(optionsBox(), '差旅:opt_trip\n其他:opt_other')
      const select = inRule(scope, 0, 'approval-condition-rule-option-value')!
      expect(Array.from(select.options).map((option) => option.textContent)).toEqual(['差旅', '其他'])
      expect(select.getAttribute('data-model-value')).toBe('"opt_trip"')
      expect(branchHead(scope)).toContain('差旅')
      expect(inRule(scope, 0, 'approval-condition-rule-issue')).toBeNull()
      await type(optionsBox(), '其他:opt_other')
      expect(inRule(scope, 0, 'approval-condition-rule-issue')?.textContent).toBe(conditionValueIssueText(['value-not-option'], false))
      expect(await saveRules()).toStrictEqual([{ fieldId: 'kind', operator: 'eq', value: 'opt_trip' }])
    })

    // ── default (flag-on) Designer 2.0 surface: the PRODUCTION builder wiring (ApprovalFormBuilder
    // passes the dependency's type + options to the inspector) and the live option names reaching
    // the Canvas branch editor ──
    it('Designer 2.0 (flag on): a select dependency picks an option name and saves the option value; renaming the option in the inspector renames it in the Canvas branch editor', async () => {
      const scope = await mountTyped([{ fieldId: 'kind', operator: 'eq', value: 'opt_trip' }], true, [{ id: 'note', type: 'text', label: '备注' }])
      const card = (fieldId: string) => {
        const index = [...OPTION_FIELDS.map((field) => field.id), 'note'].indexOf(fieldId)
        return container!.querySelectorAll('[data-testid="approval-form-builder-card"]')[index] as HTMLElement
      }
      const inInspector = (testId: string) =>
        container!.querySelector(`[data-testid="${testId}"]`) as HTMLSelectElement & HTMLInputElement | null
      card('note').click()
      await flushUi()
      await choose(inInspector('approval-form-field-inspector-visibility-depends'), 'kind')
      const valueSelect = inInspector('approval-form-field-inspector-visibility-option-value')!
      expect(Array.from(valueSelect.options).map((option) => option.textContent?.trim()))
        .toEqual([CONDITION_VALUE_COPY_EN.chooseOption, '出差', '其他'])
      expect(inInspector('approval-form-field-inspector-visibility-value')).toBeNull()
      await choose(valueSelect, 'opt_trip')

      card('kind').click()
      await flushUi()
      const label = inInspector('approval-form-field-inspector-option-label-0')!
      label.value = '差旅'
      label.dispatchEvent(new Event('input'))
      label.dispatchEvent(new Event('blur'))
      await flushUi()
      const branchSelect = inRule(scope, 0, 'approval-condition-rule-option-value')!
      expect(Array.from(branchSelect.options).map((option) => option.textContent)).toEqual(['差旅', '其他'])
      expect(branchSelect.getAttribute('data-model-value')).toBe('"opt_trip"')

      const fields = await saveFields()
      expect(fields.find((field: any) => field.id === 'note').visibilityRule).toStrictEqual({ fieldId: 'kind', operator: 'eq', value: 'opt_trip' })
      expect(fields.find((field: any) => field.id === 'kind').options).toEqual([
        { label: '差旅', value: 'opt_trip' },
        { label: '其他', value: 'opt_other' },
      ])
    })

    // ── legacy (flag-off) form designer: visibility rules ──
    const NOTE = { id: 'note', type: 'text', label: '备注' }
    const noteRow = () => {
      const rowsList = container!.querySelectorAll('[data-testid="approval-template-field-row"]')
      return rowsList[rowsList.length - 1] as HTMLElement
    }
    const inNote = (testId: string) => noteRow().querySelector(`[data-testid="${testId}"]`) as HTMLSelectElement & HTMLTextAreaElement | null
    const noteRule = (fields: any[]) => fields.find((field) => field.id === 'note').visibilityRule

    it('legacy designer: a select dependency picks an option name (eq) and several names (in); saved as option values', async () => {
      await mountTyped([{ fieldId: 'amount', operator: 'gte', value: 1 }], false, [NOTE])
      await choose(inNote('approval-field-visibility-depends'), 'kind')
      const single = inNote('approval-field-visibility-option-value')!
      expect(Array.from(single.options).map((option) => option.textContent)).toEqual(['出差', '其他'])
      expect(inNote('approval-field-visibility-value')).toBeNull()
      await choose(single, 'opt_trip')
      await choose(inNote('approval-field-visibility-operator'), 'in')
      const multiple = inNote('approval-field-visibility-option-values')!
      expect(JSON.parse(multiple.getAttribute('data-model-value')!)).toEqual(['opt_trip'])
      pickOptions(multiple, ['opt_other', 'opt_trip'])
      await flushUi()
      expect(JSON.parse(inNote('approval-field-visibility-option-values')!.getAttribute('data-model-value')!)).toEqual(['opt_trip', 'opt_other'])
      expect(noteRule(await saveFields())).toStrictEqual({ fieldId: 'kind', operator: 'in', values: ['opt_trip', 'opt_other'] })
    })

    it('legacy designer: a number dependency saves a NUMBER for eq and numbers for in; a text dependency in keeps one value per line', async () => {
      await mountTyped([{ fieldId: 'amount', operator: 'gte', value: 1 }], false, [NOTE, { ...NOTE, id: 'note_text', label: '说明' }])
      const rowsList = () => Array.from(container!.querySelectorAll('[data-testid="approval-template-field-row"]')) as HTMLElement[]
      const textRow = () => rowsList()[rowsList().length - 1]
      const numberRow = () => rowsList()[rowsList().length - 2]
      const inRow = (row: HTMLElement, testId: string) => row.querySelector(`[data-testid="${testId}"]`) as HTMLSelectElement & HTMLTextAreaElement | null
      await choose(inRow(numberRow(), 'approval-field-visibility-depends'), 'amount')
      await type(inRow(numberRow(), 'approval-field-visibility-number-value'), '1500')
      await choose(inRow(textRow(), 'approval-field-visibility-depends'), 'reason')
      await choose(inRow(textRow(), 'approval-field-visibility-operator'), 'in')
      await type(inRow(textRow(), 'approval-field-visibility-values'), 'a\nb\n')
      expect(inRow(textRow(), 'approval-field-visibility-values')!.value).toBe('a\nb\n')
      let fields = await saveFields()
      expect(noteRule(fields)).toStrictEqual({ fieldId: 'amount', operator: 'eq', value: 1500 })
      expect(fields.find((field: any) => field.id === 'note_text').visibilityRule).toStrictEqual({ fieldId: 'reason', operator: 'in', values: ['a', 'b'] })

      updateTemplateSpy.mockClear()
      await choose(inRow(numberRow(), 'approval-field-visibility-operator'), 'in')
      await type(inRow(numberRow(), 'approval-field-visibility-values'), '1\n2')
      expect(inRow(numberRow(), 'approval-field-visibility-values')!.value).toBe('1\n2')
      fields = await saveFields()
      expect(noteRule(fields)).toStrictEqual({ fieldId: 'amount', operator: 'in', values: [1, 2] })
    })

    it('legacy designer: a non-string value on a select dependency shows the invalid placeholder (not the look-alike option); re-picking fixes it', async () => {
      const LEVEL = { id: 'level', type: 'select', label: '级别', options: [{ label: '一级', value: '1' }, { label: '二级', value: '2' }] }
      await mountTyped([{ fieldId: 'amount', operator: 'gte', value: 1 }], false, [LEVEL, { ...NOTE, visibilityRule: { fieldId: 'level', operator: 'eq', value: 1 } }])
      const picker = inNote('approval-field-visibility-option-value')!
      expect(picker.getAttribute('data-model-value')).toBe(JSON.stringify(STALE_OPTION_KEY))
      expect(inNote('approval-field-visibility-issue')?.textContent).toBe(conditionValueIssueText(['value-not-option'], false))
      await choose(picker, '1')
      expect(inNote('approval-field-visibility-option-value')!.getAttribute('data-model-value')).toBe('"1"')
      expect(inNote('approval-field-visibility-issue')).toBeNull()
      expect(noteRule(await saveFields())).toStrictEqual({ fieldId: 'level', operator: 'eq', value: '1' })
    })

    it('gate r4 P3-h legacy designer: a LIST stored under eq on a select dependency is marked with the picker placeholder — never a raw option-code note', async () => {
      // API-only shape; the option picker has its own invalid-value placeholder, so no「stored value」note.
      const LEVEL = { id: 'level', type: 'select', label: '级别', options: [{ label: '一级', value: 'opt_lv_one' }, { label: '二级', value: 'opt_lv_two' }] }
      const visibilityRule = { fieldId: 'level', operator: 'eq', value: ['opt_lv_one'] }
      await mountTyped([{ fieldId: 'amount', operator: 'gte', value: 1 }], false, [LEVEL, { ...NOTE, visibilityRule }])
      // positive controls first: the rule loaded, is marked, and the picker shows the placeholder
      expect(inNote('approval-field-visibility-issue')?.textContent).toBe(conditionValueIssueText(['list-not-scalar'], false))
      expect(inNote('approval-field-visibility-option-value')!.getAttribute('data-model-value')).toBe(JSON.stringify(STALE_OPTION_KEY))
      expect(inNote('approval-field-visibility-stored-value')).toBeNull()
      expect(noteRow().textContent).not.toContain('opt_lv_one')
      // loading never rewrites it
      expect(noteRule(await saveFields())).toStrictEqual(visibilityRule)
    })

    it('gate r4 NIT-f legacy designer: a numeric STRING under eq on a number dependency shows an empty box plus the saved value; entering the number fixes it', async () => {
      const visibilityRule = { fieldId: 'amount', operator: 'eq', value: '5000' }
      await mountTyped([{ fieldId: 'amount', operator: 'gte', value: 1 }], false, [{ ...NOTE, visibilityRule }])
      expect(inNote('approval-field-visibility-issue')?.textContent).toBe(conditionValueIssueText(['not-number'], false))
      expect((inNote('approval-field-visibility-number-value') as unknown as HTMLInputElement).value).toBe('')
      expect(inNote('approval-field-visibility-stored-value-text')?.textContent).toBe('5000')
      expect(noteRule(await saveFields())).toStrictEqual(visibilityRule)
      updateTemplateSpy.mockClear()
      await type(inNote('approval-field-visibility-number-value') as unknown as HTMLInputElement, '5000')
      expect(inNote('approval-field-visibility-issue')).toBeNull()
      expect(inNote('approval-field-visibility-stored-value')).toBeNull()
      expect(noteRule(await saveFields())).toStrictEqual({ fieldId: 'amount', operator: 'eq', value: 5000 })
    })

    it('gate r5 P3-j legacy designer: typing a non-number line into a valid number list marks it but shows no saved-value note', async () => {
      const visibilityRule = { fieldId: 'amount', operator: 'in', values: [1, 2] }
      await mountTyped([{ fieldId: 'amount', operator: 'gte', value: 1 }], false, [{ ...NOTE, visibilityRule }])
      expect(inNote('approval-field-visibility-values')!.value).toBe('1\n2')
      expect(inNote('approval-field-visibility-issue')).toBeNull()
      await type(inNote('approval-field-visibility-values'), '1\nabc')
      // positive control: the line is kept in the box and marked
      expect(inNote('approval-field-visibility-values')!.value).toBe('1\nabc')
      expect(inNote('approval-field-visibility-issue')?.textContent).toBe(conditionValueIssueText(['not-number'], false))
      expect(inNote('approval-field-visibility-stored-value')).toBeNull()
      await type(inNote('approval-field-visibility-values'), '1\n2')
      expect(inNote('approval-field-visibility-issue')).toBeNull()
      expect(inNote('approval-field-visibility-stored-value')).toBeNull()
      expect(noteRule(await saveFields())).toStrictEqual(visibilityRule)
    })

    it('gate r5 P3-j legacy designer: a number list stored as digit STRINGS shows an empty box plus the saved value; untouched it saves unchanged', async () => {
      const visibilityRule = { fieldId: 'amount', operator: 'in', values: ['1', '2'] }
      await mountTyped([{ fieldId: 'amount', operator: 'gte', value: 1 }], false, [{ ...NOTE, visibilityRule: { ...visibilityRule, values: [...visibilityRule.values] } }])
      expect(inNote('approval-field-visibility-values')!.value).toBe('')
      expect(inNote('approval-field-visibility-issue')?.textContent).toBe(conditionValueIssueText(['not-number'], false))
      expect(inNote('approval-field-visibility-stored-value-text')?.textContent).toBe('["1","2"]')
      expect(noteRule(await saveFields())).toStrictEqual(visibilityRule)
    })

    it('legacy designer: in → isEmpty → eq on a text dependency keeps the first line (never the joined list)', async () => {
      await mountTyped([{ fieldId: 'amount', operator: 'gte', value: 1 }], false, [{ ...NOTE, visibilityRule: { fieldId: 'reason', operator: 'in', values: ['a', 'b'] } }])
      await choose(inNote('approval-field-visibility-operator'), 'isEmpty')
      await choose(inNote('approval-field-visibility-operator'), 'eq')
      expect(inNote('approval-field-visibility-issue')).toBeNull()
      expect(noteRule(await saveFields())).toStrictEqual({ fieldId: 'reason', operator: 'eq', value: 'a' })
    })

    it('gate r2 F2-1 legacy designer: retyping a referenced NUMBER field to text marks the number values (visibility + branch), saves them unchanged, and re-entering saves strings that match', async () => {
      const branchRules: Rule[] = [
        { fieldId: 'amount', operator: 'eq', value: 5 },
        { fieldId: 'amount', operator: 'in', value: [1, 2] },
        { fieldId: 'amount', operator: 'gt', value: 3 },
      ]
      const visibilityRule = { fieldId: 'amount', operator: 'eq', value: 5 }
      const scope = await mountTyped(branchRules.map((rule) => ({ ...rule })), false, [{ ...NOTE, visibilityRule }])
      expect(inNote('approval-field-visibility-issue')).toBeNull()
      const amountRow = container!.querySelectorAll('[data-testid="approval-template-field-row"]')[0] as HTMLElement
      await choose(amountRow.querySelector('[data-testid="approval-field-type"]') as HTMLSelectElement, 'text')

      const notText = conditionValueIssueText(['not-text'], false)
      expect(inNote('approval-field-visibility-issue')?.textContent).toBe(notText)
      // shown empty (like a non-number on a number field): what is stored never matches a text value
      expect((inNote('approval-field-visibility-value') as unknown as HTMLInputElement).value).toBe('')
      expect(inRule(scope, 0, 'approval-condition-rule-issue')?.textContent).toBe(notText)
      expect(inRule(scope, 1, 'approval-condition-rule-issue')?.textContent).toBe(notText)
      // gt/gte/lt/lte normalise both sides in the executor — still in effect, never marked
      expect(inRule(scope, 2, 'approval-condition-rule-issue')).toBeNull()
      // Gate r3 F3-1 / NIT-e: the branch boxes show EMPTY too (aligned with the visibility box), and
      // every marked value is shown read-only next to its box.
      expect((inRule(scope, 0, 'approval-condition-rule-value') as unknown as HTMLInputElement).value).toBe('')
      expect(inRule(scope, 1, 'approval-condition-rule-values')!.value).toBe('')
      expect(inRule(scope, 0, 'approval-condition-rule-stored-value-text')?.textContent).toBe('5')
      expect(inRule(scope, 1, 'approval-condition-rule-stored-value-text')?.textContent).toBe('[1,2]')
      expect((inRule(scope, 2, 'approval-condition-rule-value') as unknown as HTMLInputElement).value).toBe('3')
      expect(inRule(scope, 2, 'approval-condition-rule-stored-value')).toBeNull()
      expect(inNote('approval-field-visibility-stored-value-text')?.textContent).toBe('5')
      // Gate r3 NIT-c: no 「比较值留空表示等于空值」 while the empty box stands for a marked saved value.
      expect(noteRow().textContent).not.toContain('比较值留空')

      let fields = await saveFields()
      expect(fields.find((field: any) => field.id === 'amount').type).toBe('text')
      expect(noteRule(fields)).toStrictEqual(visibilityRule)
      let payload = updateTemplateSpy.mock.calls[0]?.[1] as any
      expect(payload.approvalGraph.nodes.find((node: any) => node.key === 'cond_1').config.branches[0].rules).toStrictEqual(branchRules)
      // negative control: the unchanged number rule never shows the field for the text value '5'
      expect(getVisibleFormFields({ fields } as any, { amount: '5' }).map((field) => field.id)).not.toContain('note')

      updateTemplateSpy.mockClear()
      await type(inNote('approval-field-visibility-value') as unknown as HTMLInputElement, '5')
      await type(inRule(scope, 0, 'approval-condition-rule-value') as unknown as HTMLInputElement, '5')
      await type(inRule(scope, 1, 'approval-condition-rule-values'), '1\n2')
      expect(inNote('approval-field-visibility-issue')).toBeNull()
      expect(rows(scope).some((row) => row.querySelector('[data-testid="approval-condition-rule-issue"]'))).toBe(false)
      expect(container!.querySelector('[data-testid="approval-condition-rule-stored-value"]')).toBeNull()
      expect(inNote('approval-field-visibility-stored-value')).toBeNull()
      // NIT-c control: the hint is back once the rule is a working text comparison
      expect(noteRow().textContent).toContain('比较值留空')
      fields = await saveFields()
      expect(noteRule(fields)).toStrictEqual({ fieldId: 'amount', operator: 'eq', value: '5' })
      payload = updateTemplateSpy.mock.calls[0]?.[1] as any
      expect(payload.approvalGraph.nodes.find((node: any) => node.key === 'cond_1').config.branches[0].rules).toStrictEqual([
        { fieldId: 'amount', operator: 'eq', value: '5' },
        { fieldId: 'amount', operator: 'in', value: ['1', '2'] },
        { fieldId: 'amount', operator: 'gt', value: 3 },
      ])
      // positive control: the re-entered string rule now shows the field
      expect(getVisibleFormFields({ fields } as any, { amount: '5' }).map((field) => field.id)).toContain('note')
    })

    it('legacy designer: a stored multi-select eq rule is marked (operator shown disabled) and saved unchanged; retyping the dependency marks instead of clearing', async () => {
      const legacyRule = { fieldId: 'tags', operator: 'eq', value: 'opt_urgent' }
      const kindRule = { fieldId: 'kind', operator: 'eq', value: 'opt_trip' }
      await mountTyped([{ fieldId: 'amount', operator: 'gte', value: 1 }], false, [
        { ...NOTE, id: 'note_kind', visibilityRule: kindRule },
        { ...NOTE, visibilityRule: legacyRule },
      ])
      const operator = inNote('approval-field-visibility-operator')!
      expect(operator.value).toBe('eq')
      expect(Array.from(operator.options).find((option) => option.value === 'eq')?.disabled).toBe(true)
      expect(inNote('approval-field-visibility-issue')?.textContent).toBe(conditionValueIssueText(['operator-not-effective'], false))

      const kindRow = container!.querySelectorAll('[data-testid="approval-template-field-row"]')[1] as HTMLElement
      await choose(kindRow.querySelector('[data-testid="approval-field-type"]') as HTMLSelectElement, 'number')
      const rowsList = Array.from(container!.querySelectorAll('[data-testid="approval-template-field-row"]')) as HTMLElement[]
      const kindDependent = rowsList[rowsList.length - 2]
      expect(kindDependent.querySelector('[data-testid="approval-field-visibility-issue"]')?.textContent)
        .toBe(conditionValueIssueText(['not-number'], false))
      const fields = await saveFields()
      expect(noteRule(fields)).toStrictEqual(legacyRule)
      expect(fields.find((field: any) => field.id === 'note_kind').visibilityRule).toStrictEqual(kindRule)
    })

    it('follow-up (b) legacy designer: a multi-person dependency offers only in / isEmpty / notEmpty; a stored eq is marked (operator shown disabled) and saved unchanged', async () => {
      const legacyRule = { fieldId: 'signers', operator: 'eq', value: 'u1' }
      await mountTyped([{ fieldId: 'amount', operator: 'gte', value: 1 }], false, [
        { id: 'signers', type: 'user', label: '会签人', props: { selection: 'multi', maxSelections: 3 } },
        { ...NOTE, visibilityRule: legacyRule },
      ])
      const operator = inNote('approval-field-visibility-operator')!
      expect(operator.value).toBe('eq')
      expect(Array.from(operator.options).find((option) => option.value === 'eq')?.disabled).toBe(true)
      expect(Array.from(operator.options).filter((option) => !option.disabled).map((option) => option.value)).toEqual(['in', 'isEmpty', 'notEmpty'])
      expect(inNote('approval-field-visibility-issue')?.textContent).toBe(conditionValueIssueText(['operator-multi-person'], false))
      expect(noteRule(await saveFields())).toStrictEqual(legacyRule)
    })

    // FU gate r2 P2-1: the default Designer 2.0 surface narrows through the PRODUCTION builder
    // (ApprovalFormBuilder passes `listValued` with the dependency descriptor) — not a test-built prop.
    it('follow-up (b) Designer 2.0 (flag on): through the PRODUCTION builder a multi-person dependency offers only in / isEmpty / notEmpty; a stored eq is marked and saved unchanged', async () => {
      const legacyRule = { fieldId: 'signers', operator: 'eq', value: 'u1' }
      await mountTyped([{ fieldId: 'amount', operator: 'gte', value: 1 }], true, [
        { id: 'signers', type: 'user', label: '会签人', props: { selection: 'multi', maxSelections: 3 } },
        { ...NOTE, visibilityRule: legacyRule },
      ])
      const cards = container!.querySelectorAll('[data-testid="approval-form-builder-card"]')
      ;(cards[cards.length - 1] as HTMLElement).click()
      await flushUi()
      const operator = container!.querySelector('[data-testid="approval-form-field-inspector-visibility-operator"]') as HTMLSelectElement | null
      expect(operator).not.toBeNull()
      expect(operator!.value).toBe('eq')
      expect(Array.from(operator!.options).find((option) => option.value === 'eq')?.disabled).toBe(true)
      expect(Array.from(operator!.options).filter((option) => !option.disabled).map((option) => option.value)).toEqual(['in', 'isEmpty', 'notEmpty'])
      expect(container!.querySelector('[data-testid="approval-form-field-inspector-visibility-issue"]')?.textContent?.trim())
        .toBe(conditionValueIssueText(['operator-multi-person'], false))
      const fields = await saveFields()
      expect(fields.find((field: any) => field.id === 'note').visibilityRule).toStrictEqual(legacyRule)
    })
  })
  })

describe('L8-C: formatted-number authoring (docs/development/approval-lock8-field-vocabulary-20260817.md §1.3, OD-L8-6)', () => {
  it('fieldDraftFromField hydrates the three display keys from props, typed and default-safe', () => {
    const withProps = buildTemplate({
      formSchema: {
        fields: [
          {
            id: 'amount', type: 'number', label: '金额',
            props: { min: 0, currencySymbol: '¥', thousandsSeparator: true, uppercaseCny: true },
          },
        ],
      } as any,
    })
    const draft = draftFromTemplate(withProps).fields[0]
    expect(draft.numberCurrencySymbol).toBe('¥')
    expect(draft.numberThousandsSeparator).toBe(true)
    expect(draft.numberUppercaseCny).toBe(true)

    // Absent props -> unset defaults, not thrown.
    const plain = buildTemplate({
      formSchema: { fields: [{ id: 'amount', type: 'number', label: '金额' }] } as any,
    })
    const plainDraft = draftFromTemplate(plain).fields[0]
    expect(plainDraft.numberCurrencySymbol).toBe('')
    expect(plainDraft.numberThousandsSeparator).toBe(false)
    expect(plainDraft.numberUppercaseCny).toBe(false)

    // Malformed stored value (wrong type — pre-publish-gate legacy data) hydrates to the unset
    // default rather than being coerced to truthy.
    const malformed = buildTemplate({
      formSchema: {
        fields: [{ id: 'amount', type: 'number', label: '金额', props: { uppercaseCny: 'true' } }],
      } as any,
    })
    expect(draftFromTemplate(malformed).fields[0].numberUppercaseCny).toBe(false)
  })

  it('buildFormSchema emits the three display keys alongside preserved min/precision (unauthorable keys pass through unchanged, §0.4)', () => {
    const template = buildTemplate({
      formSchema: {
        fields: [{ id: 'amount', type: 'number', label: '金额', props: { min: 0, precision: 2 } }],
      } as any,
    })
    const draft = draftFromTemplate(template)
    draft.fields[0].numberCurrencySymbol = '¥'
    draft.fields[0].numberThousandsSeparator = true
    draft.fields[0].numberUppercaseCny = true
    const schema = buildFormSchema(draft)
    expect(schema.fields[0].props).toEqual({
      min: 0, precision: 2, currencySymbol: '¥', thousandsSeparator: true, uppercaseCny: true,
    })
  })

  it('buildFormSchema is editor-authoritative for the three display keys: clearing them drops the keys, never resurrected from `original`', () => {
    const template = buildTemplate({
      formSchema: {
        fields: [{
          id: 'amount', type: 'number', label: '金额',
          props: { currencySymbol: '¥', thousandsSeparator: true, uppercaseCny: true },
        }],
      } as any,
    })
    const draft = draftFromTemplate(template)
    draft.fields[0].numberCurrencySymbol = ''
    draft.fields[0].numberThousandsSeparator = false
    draft.fields[0].numberUppercaseCny = false
    const schema = buildFormSchema(draft)
    expect(schema.fields[0].props).toBeUndefined()
  })

  it('retyping a number field AWAY drops the three L8-C display keys (no stale currencySymbol resurrected on a text field)', () => {
    const template = buildTemplate({
      formSchema: {
        fields: [{ id: 'amount', type: 'number', label: '金额', props: { currencySymbol: '¥', uppercaseCny: true } }],
      } as any,
    })
    const draft = draftFromTemplate(template)
    draft.fields[0].type = 'text'
    const schema = buildFormSchema(draft)
    expect(schema.fields[0].props).toBeUndefined()
  })

  it('a detail column carrying the shipped derivedFrom shape (commonTemplatePresets subtotal) survives buildFormSchema untouched — L8-C authoring is top-level only', () => {
    const template = buildTemplate({
      formSchema: {
        fields: [{
          id: 'items', type: 'detail', label: '明细',
          columns: [
            { id: 'qty', type: 'number', label: '数量', props: { min: 1 } },
            { id: 'price', type: 'number', label: '单价', props: { min: 0 } },
            {
              id: 'subtotal', type: 'number', label: '小计',
              props: { min: 0, derivedFrom: { operandColumnIds: ['qty', 'price'], operation: 'product' } },
            },
          ],
        }],
      } as any,
    })
    const schema = buildFormSchema(draftFromTemplate(template))
    const detail = schema.fields.find((f: any) => f.id === 'items') as any
    expect(detail.columns.find((c: any) => c.id === 'subtotal').props).toEqual({
      min: 0, derivedFrom: { operandColumnIds: ['qty', 'price'], operation: 'product' },
    })
  })

  it('gate C-1: a template carrying all L8-C display props stays EDITABLE — paired with the positive control (an unauthorable field type still locks the template read-only, §2.2)', () => {
    // `unsupportedTemplateAuthoringReason` is the single production gate that decides whole-
    // template read-only (§2.2, :718-722) — TemplateAuthoringView.vue's `readOnly`/`!canSave`
    // both derive from it, regardless of which form surface is mounted: the legacy inline editor
    // (flag OFF, default) or Designer 2.0 / ApprovalFormFieldInspector.vue (flag ON, F4 production
    // mount behind `approvalCanvasV2` — see approval-form-builder-parity-delta-design-20260811.md
    // §5 F4). Both surfaces read the same `readOnly` computed; neither has its own gate.
    const propped = unsupportedTemplateAuthoringReason(buildTemplate({
      formSchema: {
        fields: [{
          id: 'amount', type: 'number', label: '金额',
          props: { min: 0, precision: 2, currencySymbol: '¥', thousandsSeparator: true, uppercaseCny: true },
        }],
      } as any,
    }))
    expect(propped).toBeNull()

    // Positive control (Lock-5 A-3's shape, reused per this file's own precedent at :398-408):
    // an UNAUTHORABLE field type on the SAME kind of template DOES lock it read-only — proving
    // "stays editable" above is guard-selected, not vacuous because no guard exists on this path.
    const unauthorable = unsupportedTemplateAuthoringReason(buildTemplate({
      formSchema: {
        fields: [
          {
            id: 'amount', type: 'number', label: '金额',
            props: { min: 0, precision: 2, currencySymbol: '¥', thousandsSeparator: true, uppercaseCny: true },
          },
          { id: 'file', type: 'attachment', label: '附件' },
        ],
      } as any,
    }))
    expect(unauthorable).not.toBeNull()
  })
})

// R-43 (B) — typed visibility drafts. The draft keeps the three-key text shape for any value a
// trimmed string expresses losslessly, and carries a typed value otherwise, so a number-field rule
// saves a NUMBER and an API-authored typed rule survives an edit-and-save round trip.
describe('R-43 (B) typed visibility drafts', () => {
  const visibilityTemplate = (rules: Record<string, unknown>) => buildTemplate({
    formSchema: {
      fields: [
        { id: 'amount', type: 'number', label: '金额' },
        { id: 'kind', type: 'select', label: '类型', options: [{ label: '出差', value: 'opt_trip' }] },
        ...Object.entries(rules).map(([id, visibilityRule]) => ({ id, type: 'text', label: id, visibilityRule })),
      ],
    } as any,
  })

  it('round-trips typed and string rules verbatim through draft → formSchema', () => {
    const rules = {
      n_eq: { fieldId: 'amount', operator: 'eq', value: 5000 },
      n_in: { fieldId: 'amount', operator: 'in', values: [1, 2] },
      null_eq: { fieldId: 'amount', operator: 'eq', value: null },
      s_eq: { fieldId: 'kind', operator: 'eq', value: 'opt_trip' },
      s_in: { fieldId: 'kind', operator: 'in', values: ['a', 'b'] },
      padded: { fieldId: 'kind', operator: 'neq', value: ' a' },
    }
    const schema = buildFormSchema(draftFromTemplate(visibilityTemplate(rules)))
    for (const [id, rule] of Object.entries(rules)) {
      expect(schema.fields.find((field) => field.id === id)?.visibilityRule).toStrictEqual(rule)
    }
  })

  it('a plain string rule hydrates to the three-key draft (no carrier keys)', () => {
    const draft = draftFromTemplate(visibilityTemplate({
      s_eq: { fieldId: 'kind', operator: 'eq', value: 'opt_trip' },
      s_in: { fieldId: 'kind', operator: 'in', values: ['a', 'b'] },
    }))
    expect(draft.fields[2].visibility).toStrictEqual({ dependsOnFieldId: 'kind', operator: 'eq', valueText: 'opt_trip' })
    expect(draft.fields[3].visibility).toStrictEqual({ dependsOnFieldId: 'kind', operator: 'in', valueText: 'a\nb' })
  })

  it('writers: list text parses numbers for a number dependency; scalar writes keep the type; text writes drop the carrier', () => {
    const base: FieldVisibilityDraft = { dependsOnFieldId: 'amount', operator: 'in', valueText: '' }
    expect(buildVisibilityRule(visibilityDraftWithListText(base, '1\n2\n', 'number'))).toEqual({ fieldId: 'amount', operator: 'in', values: [1, 2] })
    expect(buildVisibilityRule(visibilityDraftWithListText(base, 'a\nb', 'text'))).toEqual({ fieldId: 'amount', operator: 'in', values: ['a', 'b'] })
    const eq: FieldVisibilityDraft = { dependsOnFieldId: 'amount', operator: 'eq', valueText: '' }
    expect(buildVisibilityRule(visibilityDraftWithScalar(eq, 1500))).toStrictEqual({ fieldId: 'amount', operator: 'eq', value: 1500 })
    const typed = visibilityDraftWithScalar(eq, 5)
    expect(buildVisibilityRule(visibilityDraftWithScalarText(typed, 'x'))).toStrictEqual({ fieldId: 'amount', operator: 'eq', value: 'x' })
  })

  it('operator and dependency changes carry or clear the value sensibly', () => {
    const eqOption: FieldVisibilityDraft = { dependsOnFieldId: 'kind', operator: 'eq', valueText: 'opt_a' }
    expect(buildVisibilityRule(visibilityDraftWithOperator(eqOption, 'in'))).toEqual({ fieldId: 'kind', operator: 'in', values: ['opt_a'] })
    const inNumbers: FieldVisibilityDraft = { dependsOnFieldId: 'amount', operator: 'in', valueText: '1\n2', values: [1, 2] }
    expect(buildVisibilityRule(visibilityDraftWithOperator(inNumbers, 'eq'))).toStrictEqual({ fieldId: 'amount', operator: 'eq', value: 1 })
    const toEmpty = visibilityDraftWithOperator(eqOption, 'isEmpty')
    expect(toEmpty.valueText).toBe('opt_a')
    expect(buildVisibilityRule(toEmpty)).toStrictEqual({ fieldId: 'kind', operator: 'isEmpty' })

    // Gate r1 P3-1: coming BACK from isEmpty/notEmpty shapes the kept value for the new operator —
    // `in → isEmpty → eq` keeps the first entry (never the newline-joined list `===` cannot match).
    const via = (draft: FieldVisibilityDraft, ...ops: FieldVisibilityDraft['operator'][]) =>
      ops.reduce((acc, op) => visibilityDraftWithOperator(acc, op), draft)
    const inText: FieldVisibilityDraft = { dependsOnFieldId: 'reason', operator: 'in', valueText: 'a\nb' }
    expect(buildVisibilityRule(via(inText, 'isEmpty', 'eq'))).toStrictEqual({ fieldId: 'reason', operator: 'eq', value: 'a' })
    expect(buildVisibilityRule(via(inText, 'notEmpty', 'neq'))).toStrictEqual({ fieldId: 'reason', operator: 'neq', value: 'a' })
    expect(buildVisibilityRule(via(inNumbers, 'isEmpty', 'eq'))).toStrictEqual({ fieldId: 'amount', operator: 'eq', value: 1 })
    const inOptions: FieldVisibilityDraft = { dependsOnFieldId: 'kind', operator: 'in', valueText: 'opt_a\nopt_b' }
    expect(buildVisibilityRule(via(inOptions, 'isEmpty', 'eq'))).toStrictEqual({ fieldId: 'kind', operator: 'eq', value: 'opt_a' })
    // …while a single value is untouched (a padded text keeps its padding; a number stays a number)…
    const padded = visibilityDraftWithScalar({ dependsOnFieldId: 'reason', operator: 'neq', valueText: '' }, ' a')
    expect(buildVisibilityRule(via(padded, 'isEmpty', 'neq'))).toStrictEqual({ fieldId: 'reason', operator: 'neq', value: ' a' })
    const eqNumber = visibilityDraftWithScalar({ dependsOnFieldId: 'amount', operator: 'eq', valueText: '' }, 5)
    expect(buildVisibilityRule(via(eqNumber, 'isEmpty', 'eq'))).toStrictEqual({ fieldId: 'amount', operator: 'eq', value: 5 })
    // …and `eq → isEmpty → in` wraps the kept value (a number carrier is no longer dropped).
    expect(buildVisibilityRule(via(eqNumber, 'isEmpty', 'in'))).toStrictEqual({ fieldId: 'amount', operator: 'in', values: [5] })
    expect(buildVisibilityRule(via(eqOption, 'isEmpty', 'in'))).toStrictEqual({ fieldId: 'kind', operator: 'in', values: ['opt_a'] })
    expect(buildVisibilityRule(via(inText, 'isEmpty', 'in'))).toStrictEqual({ fieldId: 'reason', operator: 'in', values: ['a', 'b'] })
    // Gate r2 NIT-a: a stored eq value that itself contains a newline rides the carrier, so the
    // isEmpty round trip never mistakes it for an `in` list and truncates it.
    const multiline = draftFromTemplate(visibilityTemplate({ ml: { fieldId: 'kind', operator: 'eq', value: 'line1\nline2' } })).fields[2].visibility
    expect(multiline.value).toBe('line1\nline2')
    expect(buildVisibilityRule(via(multiline, 'isEmpty', 'eq'))).toStrictEqual({ fieldId: 'kind', operator: 'eq', value: 'line1\nline2' })

    const text = { type: 'text' as const, options: [] }
    const select = { type: 'select' as const, options: [{ label: '甲', value: 'opt_a' }] }
    const multi = { type: 'multi-select' as const, options: [{ label: '甲', value: 'opt_a' }] }
    const eqText: FieldVisibilityDraft = { dependsOnFieldId: 'a', operator: 'eq', valueText: 'keep' }
    expect(visibilityDraftForDependencyChange(eqText, 'b', text, text)).toStrictEqual({ dependsOnFieldId: 'b', operator: 'eq', valueText: 'keep' })
    expect(visibilityDraftForDependencyChange(eqText, 'b', text, select)).toStrictEqual({ dependsOnFieldId: 'b', operator: 'eq', valueText: '' })
    expect(visibilityDraftForDependencyChange(eqText, 'b', text, multi)).toStrictEqual({ dependsOnFieldId: 'b', operator: 'in', valueText: '' })
    expect(visibilityDraftForDependencyChange(eqText, '', text, null)).toStrictEqual({ dependsOnFieldId: '', operator: 'eq', valueText: '' })
    // Follow-up (b): single person → multi-person picker forces eq ⇒ in, and the eq scalar does not
    // ride along into the `in` rule (both are text kind, but the operator changed).
    const person = { type: 'user' as const, options: [] }
    const multiPerson = { type: 'user' as const, options: [], listValued: true }
    const eqPerson: FieldVisibilityDraft = { dependsOnFieldId: 'a', operator: 'eq', valueText: 'u1', value: 'u1' }
    expect(visibilityDraftForDependencyChange(eqPerson, 'b', person, multiPerson)).toStrictEqual({ dependsOnFieldId: 'b', operator: 'in', valueText: '' })
    // an operator the multi-person picker offers keeps the text → text value
    const inPerson: FieldVisibilityDraft = { dependsOnFieldId: 'a', operator: 'in', valueText: 'u1\nu2', values: ['u1', 'u2'] }
    expect(visibilityDraftForDependencyChange(inPerson, 'b', person, multiPerson)).toStrictEqual({ dependsOnFieldId: 'b', operator: 'in', valueText: 'u1\nu2', values: ['u1', 'u2'] })
    // back to a single person keeps eq-free `in` as it is
    expect(visibilityDraftForDependencyChange(inPerson, 'b', multiPerson, person)).toStrictEqual({ dependsOnFieldId: 'b', operator: 'in', valueText: 'u1\nu2', values: ['u1', 'u2'] })
  })

  it('the "in needs a value" check reads the typed carrier (no new blocker added)', () => {
    const draft = draftFromTemplate(visibilityTemplate({}))
    const field = { ...draft.fields[0], id: 'dependent', visibility: { dependsOnFieldId: 'kind', operator: 'in' as const, valueText: '', values: [1] } }
    const withCarrier = validateTemplateFormFields({ ...draft, fields: [...draft.fields, field] }, null, null)
    expect(withCarrier.some((message) => message.includes('包含'))).toBe(false)
    const emptyCarrier = { ...field, visibility: { ...field.visibility, values: [] } }
    const withEmpty = validateTemplateFormFields({ ...draft, fields: [...draft.fields, emptyCarrier] }, null, null)
    expect(withEmpty.some((message) => message.includes('包含'))).toBe(true)
  })
})
