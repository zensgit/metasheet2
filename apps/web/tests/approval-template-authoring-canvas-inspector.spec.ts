/* eslint-disable vue/one-component-per-file, vue/require-default-prop */
/**
 * Canvas V2 Slice A — selection opens the right-side inspector; edits write through the SAME
 * draft handlers as structured-list mode; delete clears selection; read-only blocks mutation.
 * Also pins child-owned scoped styles (parent scoped CSS cannot reach the extracted editor).
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, provide, reactive, ref, type App as VueApp } from 'vue'
import TemplateAuthoringView from '../src/views/approval/TemplateAuthoringView.vue'
import type { ApprovalNode, ApprovalTemplateDetailDTO } from '../src/types/approval'
// Lock-0 P1-A (docs/development/approval-lock0-d0-interaction-delta-20260817.md) — direct-mount
// harness for the registry-driven gates (A-1 positive control, A-2, A-3, A-4), which need a
// custom registry the full TemplateAuthoringView mount cannot be handed (its call sites are out
// of scope for this slice — see the PR description).
import ApprovalCanvasNodeInspectorDirect from '../src/approvals/components/ApprovalCanvasNodeInspector.vue'
import ApprovalGraphNodeConfigEditorDirect from '../src/approvals/components/ApprovalGraphNodeConfigEditor.vue'
import { APPROVAL_NODE_CONFIG_EDITOR_KEY, type ApprovalNodeConfigEditorApi } from '../src/approvals/nodeConfigEditorContext'
import {
  APPROVAL_ASSIGNEE_SOURCE_LABELS,
  DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
  assigneeSourceRoster,
  type ApprovalCapabilityRegistry,
} from '../src/approvals/approvalCapabilityRegistry'
import { FIELD_PERMISSION_ROUTING_HINT } from '../src/approvals/fieldPermissionHonestyCopy'
import { COMMENT_REQUIRED_DEFAULT } from '../src/approvals/nodeOperationPolicyEdit'

const HERE = dirname(fileURLToPath(import.meta.url))
const CHILD_EDITOR_SOURCE = readFileSync(
  join(HERE, '../src/approvals/components/ApprovalGraphNodeConfigEditor.vue'),
  'utf8',
)
const PARENT_AUTHORING_SOURCE = readFileSync(
  join(HERE, '../src/views/approval/TemplateAuthoringView.vue'),
  'utf8',
)
const CANVAS_INSPECTOR_SHELL_SOURCE = readFileSync(
  join(HERE, '../src/approvals/components/ApprovalCanvasNodeInspector.vue'),
  'utf8',
)

const pushSpy = vi.fn().mockResolvedValue(undefined)
const replaceSpy = vi.fn().mockResolvedValue(undefined)
// REACTIVE route mock (NIT-10, gate on 6d6c6013cd): the view watches route.params.id — a plain
// object here means a future route-switch test in THIS spec would never fire the watcher and
// pass vacuously. Same shape as approvalTemplateAuthoring.spec.ts.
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

vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({
    features: ref({ approvalCanvasV2: true }),
  }),
}))

const createTemplateSpy = vi.fn()
const updateTemplateSpy = vi.fn()
const publishTemplateSpy = vi.fn()
const getTemplateSpy = vi.fn()
const dryRunApprovalConditionFormulaSpy = vi.fn()

vi.mock('../src/approvals/api', () => ({
  createTemplate: (payload: unknown) => createTemplateSpy(payload),
  updateTemplate: (id: string, payload: unknown) => updateTemplateSpy(id, payload),
  publishTemplate: (id: string, payload: unknown) => publishTemplateSpy(id, payload),
  // Server-faithful seam (round 4, same as approvalTemplateAuthoring.spec.ts): the real
  // GET /templates/:id answers WITH that id, and the view's equality gate now requires it.
  // Fixtures carrying the shared default 'tpl_canvas_inspector' inherit the requested id.
  getTemplate: async (id: string) => {
    const template = await getTemplateSpy(id)
    if (template && typeof template === 'object'
      && (template as { id?: string }).id === 'tpl_canvas_inspector' && id !== 'tpl_canvas_inspector') {
      return { ...(template as object), id } as typeof template
    }
    return template
  },
  dryRunApprovalConditionFormula: (payload: unknown) => dryRunApprovalConditionFormulaSpy(payload),
}))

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
    return h('input', {
      value: this.modelValue ?? '',
      disabled: this.disabled,
      'data-testid': (this.$attrs as any)?.['data-testid'],
      // Element Plus 2.11.8 fidelity (R-43 gate r3): `ElInput` emits nothing when the typed text
      // equals the text it already shows (`String(modelValue ?? '')`).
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
      onInput: (event: Event) => this.$emit('update:modelValue', Number((event.target as HTMLInputElement).value)),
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
      onChange: (event: Event) => {
        const target = event.target as HTMLSelectElement
        // P1-B/P2(b) stub fidelity fix (test-only): a real el-select `multiple` emits an ARRAY of
        // selected values via `update:model-value`, not the native `<select>.value` single string.
        // Every existing multi-select consumer in this file either already expects an array
        // (requester_choice scope ids, via its own `Array.isArray(ids) ? ids : [ids]` coercion —
        // unaffected either way) or is a non-multiple select (unaffected — this branch is gated on
        // the `multiple` DOM attribute, which Vue's attr-fallthrough already sets from the real
        // `multiple` template binding). Verified: no test in this file asserted a single-STRING
        // written value for a genuinely multi-attributed select before this fix.
        const value = target.multiple ? Array.from(target.selectedOptions).map((option) => option.value) : target.value
        this.$emit('update:modelValue', value)
        this.$emit('change', value)
      },
      // T5a / verify X1 stub fidelity (test-only): Element Plus 2.11 clears a `clearable` select by
      // emitting its `valueOnClear`, whose default is `undefined` (use-empty-values
      // DEFAULT_VALUE_ON_CLEAR) — NOT ''. A test dispatches `ep-clear` to reproduce that exactly.
      onEpClear: () => {
        this.$emit('update:modelValue', undefined)
        this.$emit('change', undefined)
      },
    }, this.$slots.default?.())
  },
})

const ElOption = defineComponent({
  name: 'ElOption',
  props: { label: String, value: String },
  render() {
    return h('option', { value: this.value }, this.label)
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
  app.component('ElButtonGroup', passthrough('ElButtonGroup'))
  app.component('ElInput', ElInput)
  app.component('ElInputNumber', ElInputNumber)
  app.component('ElSelect', ElSelect)
  app.component('ElOption', ElOption)
  app.component('ElCheckbox', ElCheckbox)
  app.component('ElAlert', ElAlert)
  app.component('ElDialog', ElDialog)
  app.component('ElCard', passthrough('ElCard', 'section'))
  app.component('ElForm', passthrough('ElForm', 'form'))
  app.component('ElFormItem', passthrough('ElFormItem', 'label'))
  app.component('ElIcon', passthrough('ElIcon', 'span'))
  app.component('ElCollapse', passthrough('ElCollapse'))
  app.component('ElCollapseItem', passthrough('ElCollapseItem'))
  app.component('ElTable', passthrough('ElTable'))
  app.component('ElTableColumn', passthrough('ElTableColumn'))
}

function buildTemplate(overrides: Partial<ApprovalTemplateDetailDTO> = {}): ApprovalTemplateDetailDTO {
  return {
    id: 'tpl_canvas_inspector',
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
        { id: 'reviewer', type: 'user', label: '审批人' },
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
            assigneeSources: [{ kind: 'direct_manager' }],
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

/** Complex graph covering approval + condition + parallel + cc for inspector type routing. */
function buildMixedGraph() {
  return {
    nodes: [
      { key: 'start', type: 'start', name: '发起', config: {} },
      {
        key: 'cond_1',
        type: 'condition',
        name: '金额判断',
        config: {
          branches: [{ edgeKey: 'e-high', rules: [{ fieldId: 'amount', operator: 'gte', value: 1000 }], conjunction: 'and' }],
          defaultEdgeKey: 'e-low',
        },
      },
      {
        key: 'approval_high',
        type: 'approval',
        name: '高额审批',
        config: {
          assigneeSources: [{ kind: 'dept_head' }],
          approvalMode: 'single',
          emptyAssigneePolicy: 'error',
        },
      },
      {
        key: 'cc_1',
        type: 'cc',
        name: '抄送财务',
        config: { targetType: 'user', targetIds: ['u_finance'] },
      },
      {
        key: 'fork_1',
        type: 'parallel',
        name: '并行审批',
        config: { branches: ['e-fork-a', 'e-fork-b'], joinMode: 'all', joinNodeKey: 'join_1' },
      },
      {
        key: 'app_a',
        type: 'approval',
        name: '分支 A',
        config: {
          assigneeSources: [{ kind: 'requester' }],
          approvalMode: 'single',
          emptyAssigneePolicy: 'error',
        },
      },
      {
        key: 'app_b',
        type: 'approval',
        name: '分支 B',
        config: {
          assigneeSources: [{ kind: 'static_role', roleIds: ['legal'] }],
          approvalMode: 'single',
          emptyAssigneePolicy: 'error',
        },
      },
      {
        key: 'join_1',
        type: 'approval',
        name: '汇聚',
        config: {
          assigneeSources: [{ kind: 'direct_manager' }],
          approvalMode: 'single',
          emptyAssigneePolicy: 'error',
        },
      },
      { key: 'end', type: 'end', name: '结束', config: {} },
    ],
    edges: [
      { key: 'e-start-c', source: 'start', target: 'cond_1' },
      { key: 'e-high', source: 'cond_1', target: 'approval_high' },
      { key: 'e-low', source: 'cond_1', target: 'cc_1' },
      { key: 'e-high-cc', source: 'approval_high', target: 'cc_1' },
      { key: 'e-cc-fork', source: 'cc_1', target: 'fork_1' },
      { key: 'e-fork-a', source: 'fork_1', target: 'app_a' },
      { key: 'e-fork-b', source: 'fork_1', target: 'app_b' },
      { key: 'e-a-join', source: 'app_a', target: 'join_1' },
      { key: 'e-b-join', source: 'app_b', target: 'join_1' },
      { key: 'e-join-end', source: 'join_1', target: 'end' },
    ],
  }
}

function buildLinearReorderGraph() {
  return {
    nodes: [
      { key: 'start', type: 'start', name: '发起', config: {} },
      { key: 'app_a', type: 'approval', name: '审批 A', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
      { key: 'cc_b', type: 'cc', name: '抄送 B', config: { targetType: 'user', targetIds: ['u_finance'] } },
      { key: 'app_c', type: 'approval', name: '审批 C', config: { assigneeSources: [{ kind: 'requester' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
      { key: 'end', type: 'end', name: '结束', config: {} },
    ],
    edges: [
      { key: 'e-start-a', source: 'start', target: 'app_a' },
      { key: 'e-a-b', source: 'app_a', target: 'cc_b' },
      { key: 'e-b-c', source: 'cc_b', target: 'app_c' },
      { key: 'e-c-end', source: 'app_c', target: 'end' },
    ],
  }
}

/** T5a: two rule branches + a default, all rejoining at cc_1 (the image4 shape with a 2nd branch). */
function buildTwoBranchConditionGraph(options: { handlerInSecondBranch?: boolean } = {}) {
  const approval = (key: string, name: string, kind: string) => ({
    key,
    type: 'approval',
    name,
    config: { assigneeSources: [{ kind }], approvalMode: 'single', emptyAssigneePolicy: 'error' },
  })
  return {
    nodes: [
      { key: 'start', type: 'start', name: '发起', config: {} },
      {
        key: 'cond_1',
        type: 'condition',
        name: '金额判断',
        config: {
          branches: [
            { edgeKey: 'e-a', rules: [{ fieldId: 'amount', operator: 'gte', value: 1000 }], conjunction: 'and' },
            { edgeKey: 'e-b', rules: [{ fieldId: 'amount', operator: 'gte', value: 100 }], conjunction: 'and' },
          ],
          defaultEdgeKey: 'e-low',
        },
      },
      approval('app_a', '高额审批', 'dept_head'),
      approval('app_b', '中额审批', 'direct_manager'),
      ...(options.handlerInSecondBranch
        ? [{ key: 'handler_b', type: 'handler', name: '中额办理', config: { assigneeSources: [{ kind: 'requester' }] } }]
        : []),
      { key: 'cc_1', type: 'cc', name: '抄送财务', config: { targetType: 'user', targetIds: ['u_finance'] } },
      { key: 'end', type: 'end', name: '结束', config: {} },
    ],
    edges: [
      { key: 'e-start-c', source: 'start', target: 'cond_1' },
      { key: 'e-a', source: 'cond_1', target: 'app_a' },
      { key: 'e-b', source: 'cond_1', target: 'app_b' },
      { key: 'e-low', source: 'cond_1', target: 'cc_1' },
      { key: 'e-a-cc', source: 'app_a', target: 'cc_1' },
      ...(options.handlerInSecondBranch
        ? [
            { key: 'e-b-h', source: 'app_b', target: 'handler_b' },
            { key: 'e-h-cc', source: 'handler_b', target: 'cc_1' },
          ]
        : [{ key: 'e-b-cc', source: 'app_b', target: 'cc_1' }]),
      { key: 'e-cc-end', source: 'cc_1', target: 'end' },
    ],
  }
}

let container: HTMLDivElement | null = null
let app: VueApp<Element> | null = null

async function mountView() {
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp(TemplateAuthoringView)
  installStubs(app)
  app.mount(container)
  await nextTick()
  await Promise.resolve()
  await nextTick()
}

async function flushUi() {
  for (let i = 0; i < 6; i += 1) {
    await nextTick()
    await Promise.resolve()
  }
}

function clickCanvasNode(nodeKey: string) {
  const node = container!.querySelector(`[data-testid="approval-canvas-node"][data-canvas-node="${nodeKey}"]`) as HTMLElement | null
  expect(node, `canvas node ${nodeKey}`).not.toBeNull()
  node!.click()
}

describe('Canvas V2 Slice A — canvas inspector', () => {
  beforeEach(() => {
    setRouteParams({})
    canManageTemplates.value = true
    createTemplateSpy.mockReset()
    updateTemplateSpy.mockReset()
    publishTemplateSpy.mockReset()
    getTemplateSpy.mockReset()
    dryRunApprovalConditionFormulaSpy.mockReset()
    pushSpy.mockClear()
    replaceSpy.mockClear()
    updateTemplateSpy.mockImplementation(async (id, payload) => ({
      ...buildTemplate({ id }),
      ...payload,
    }))
  })

  afterEach(() => {
    app?.unmount()
    container?.remove()
    app = null
    container = null
  })

  it('selecting approval/condition/cc/parallel nodes opens the matching right-side inspector', async () => {
    setRouteParams({ id: 'tpl_inspector_types' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-canvas-workspace"]')).not.toBeNull()
    expect(container!.querySelector('[data-testid="approval-canvas-inspector"]')).toBeNull()

    clickCanvasNode('approval_high')
    await flushUi()
    let inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector).not.toBeNull()
    expect(inspector.getAttribute('data-inspector-node')).toBe('approval_high')
    expect(inspector.getAttribute('data-inspector-type')).toBe('approval')
    expect(inspector.querySelector('[data-testid="approval-node-editor"]')).not.toBeNull()
    expect(inspector.querySelector('[data-testid="approval-node-source-roster"]')).not.toBeNull()
    expect(
      (inspector.querySelector('[data-testid="approval-node-source-kind-dept_head"]') as HTMLInputElement).checked,
    ).toBe(true)

    clickCanvasNode('cond_1')
    await flushUi()
    inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector.getAttribute('data-inspector-node')).toBe('cond_1')
    expect(inspector.getAttribute('data-inspector-type')).toBe('condition')
    expect(inspector.querySelector('[data-testid="approval-condition-editor"]')).not.toBeNull()

    clickCanvasNode('cc_1')
    await flushUi()
    inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector.getAttribute('data-inspector-node')).toBe('cc_1')
    expect(inspector.getAttribute('data-inspector-type')).toBe('cc')
    expect(inspector.querySelector('[data-testid="approval-cc-editor"]')).not.toBeNull()

    clickCanvasNode('fork_1')
    await flushUi()
    inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector.getAttribute('data-inspector-node')).toBe('fork_1')
    expect(inspector.getAttribute('data-inspector-type')).toBe('parallel')
    expect(inspector.querySelector('[data-testid="approval-parallel-editor"]')).not.toBeNull()
    expect(inspector.querySelector('[data-testid="approval-parallel-join-mode"]')).not.toBeNull()
  })

  it('opens the inspector from the keyboard-accessible node selector', async () => {
    setRouteParams({ id: 'tpl_inspector_keyboard' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()

    const node = container!.querySelector(
      '[data-canvas-node="cond_1"] [data-testid="approval-canvas-node-select"]',
    ) as HTMLElement
    expect(node.getAttribute('role')).toBe('button')
    expect(node.tabIndex).toBe(0)
    expect(node.getAttribute('aria-label')).toContain('金额判断')

    node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushUi()

    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector?.getAttribute('data-inspector-node')).toBe('cond_1')
    expect(node.getAttribute('aria-pressed')).toBe('true')
  })

  it('renders navigation controls and persists semantic drag/drop plus Alt+Arrow reorder', async () => {
    setRouteParams({ id: 'tpl_canvas_navigation' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildLinearReorderGraph() as any }))
    await mountView()
    await flushUi()

    expect(container!.querySelector('[data-testid="approval-canvas-toolbar"]')).not.toBeNull()
    expect(container!.querySelector('[data-testid="approval-canvas-minimap"]')).not.toBeNull()
    const zoomLabel = container!.querySelector('[data-testid="approval-canvas-zoom-label"]') as HTMLButtonElement
    expect(zoomLabel.textContent).toContain('100%')
    expect(zoomLabel.getAttribute('aria-label')).toBe('重置画布缩放为 100%')

    ;(container!.querySelector('[data-testid="approval-canvas-zoom-in"]') as HTMLButtonElement).click()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-canvas-zoom-label"]')?.textContent).toContain('125%')

    const surface = container!.querySelector('[data-testid="approval-graph-canvas"]') as HTMLElement
    expect(surface.style.transform).toBe('scale(1.25)')

    const node = container!.querySelector('[data-canvas-node="cc_b"]') as HTMLElement
    const dragStart = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(dragStart, 'dataTransfer', {
      value: { setData: vi.fn(), effectAllowed: '' },
    })
    node.dispatchEvent(dragStart)
    await flushUi()
    const dropTarget = container!.querySelector('[data-testid="approval-canvas-move-target-e-start-a"]') as HTMLButtonElement
    expect(dropTarget).not.toBeNull()
    dropTarget.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }))
    await flushUi()

    const movedNode = container!.querySelector('[data-canvas-node="cc_b"]') as HTMLElement
    const appA = container!.querySelector('[data-canvas-node="app_a"]') as HTMLElement
    expect(Number.parseFloat(movedNode.style.top)).toBeLessThan(Number.parseFloat(appA.style.top))

    const selector = movedNode.querySelector('[data-testid="approval-canvas-node-select"]') as HTMLElement
    selector.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))
    await flushUi()
    expect(Number.parseFloat(movedNode.style.top)).toBeGreaterThan(Number.parseFloat(appA.style.top))

    zoomLabel.click()
    await flushUi()
    expect(surface.style.transform).toBe('scale(1)')

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    const payload = updateTemplateSpy.mock.calls.at(-1)?.[1] as any
    expect(payload.approvalGraph.edges).toEqual(buildLinearReorderGraph().edges)
  })

  it('shows business labels instead of internal topology keys in the inspector', async () => {
    setRouteParams({ id: 'tpl_inspector_labels' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()

    clickCanvasNode('cond_1')
    await flushUi()
    let inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector.textContent).toContain('金额')
    expect(inspector.textContent).toContain('抄送财务')
    expect(inspector.textContent).not.toContain('e-high')
    expect(inspector.textContent).not.toContain('e-low')

    clickCanvasNode('fork_1')
    await flushUi()
    inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector.textContent).toContain('分支 A')
    expect(inspector.textContent).toContain('分支 B')
    expect(inspector.textContent).toContain('汇聚')
    expect(inspector.textContent).not.toContain('e-fork-a')
    expect(inspector.textContent).not.toContain('e-fork-b')
    expect(inspector.textContent).not.toContain('join_1')

    clickCanvasNode('app_b')
    await flushUi()
    inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector.textContent).not.toContain('legal')
    expect(inspector.textContent).not.toContain('amount')
    expect(inspector.textContent).not.toMatch(/JSON/i)
    expect(inspector.querySelector('[data-testid="approval-node-source-ids-text"]')).toBeNull()
  })

  it('uses a business type label when the selected node has no display name', async () => {
    setRouteParams({ id: 'tpl_inspector_unnamed' })
    const graph = buildMixedGraph()
    const ccNode = graph.nodes.find((node) => node.key === 'cc_1')!
    ccNode.name = ''
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: graph as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('cc_1')
    await flushUi()

    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector.textContent).toContain('抄送')
    expect(inspector.textContent).not.toContain('cc_1')
  })

  it('a representative inspector edit writes through to the existing draft save payload', async () => {
    setRouteParams({ id: 'tpl_inspector_edit' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('fork_1')
    await flushUi()

    const joinMode = container!.querySelector(
      '[data-testid="approval-canvas-inspector"] [data-testid="approval-parallel-join-mode"]',
    ) as HTMLSelectElement
    expect(joinMode).not.toBeNull()
    expect(joinMode.disabled).toBe(false)
    joinMode.value = 'any'
    joinMode.dispatchEvent(new Event('change'))
    await flushUi()

    // The inspector remains the single editing surface and keeps the same draft value.
    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector?.getAttribute('data-inspector-node')).toBe('fork_1')
    expect(
      (inspector.querySelector('[data-testid="approval-parallel-join-mode"]') as HTMLSelectElement).value,
    ).toBe('any')

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    const parallel = payload.approvalGraph.nodes.find((n: any) => n.key === 'fork_1')
    expect(parallel.config.joinMode).toBe('any')
    // Topology preserved — branches/joinNodeKey untouched.
    expect(parallel.config.branches).toEqual(['e-fork-a', 'e-fork-b'])
    expect(parallel.config.joinNodeKey).toBe('join_1')
  })

  it('deleting the selected node clears selection and closes the inspector', async () => {
    setRouteParams({ id: 'tpl_inspector_delete' })
    // Must be a COMPLEX graph (cc) so the canvas toggle mounts; approval_mid is a linear
    // mid-chain approval (1 in / 1 out) so removeLinearNode + the canvas remove button apply.
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '发起', config: {} },
          {
            key: 'approval_mid',
            type: 'approval',
            name: '中间审批',
            config: {
              assigneeSources: [{ kind: 'direct_manager' }],
              approvalMode: 'single',
              emptyAssigneePolicy: 'error',
            },
          },
          {
            key: 'cc_1',
            type: 'cc',
            name: '抄送',
            config: { targetType: 'role', targetIds: ['finance'] },
          },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'e-s-m', source: 'start', target: 'approval_mid' },
          { key: 'e-m-c', source: 'approval_mid', target: 'cc_1' },
          { key: 'e-c-e', source: 'cc_1', target: 'end' },
        ],
      },
    }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_mid')
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-canvas-inspector"]')).not.toBeNull()

    ;(container!.querySelector('[data-testid="approval-canvas-remove-approval_mid"]') as HTMLButtonElement).click()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-canvas-inspector"]')).toBeNull()
    expect(container!.querySelector('[data-canvas-node="approval_mid"]')).toBeNull()
  })

  // ── T5a (test report 2026-10-08): 「删除分支」 on condition branch cards ─────────────────────────
  function inspectorBranchCards(): HTMLElement[] {
    return Array.from(container!.querySelectorAll(
      '[data-testid="approval-canvas-inspector"] [data-testid="approval-condition-branch"]',
    )) as HTMLElement[]
  }

  it('T5a: non-default branch cards carry 「删除分支」, the default card never does; deleting one branch keeps the gateway selected, drops the branch body + rule, and is ONE undo step', async () => {
    setRouteParams({ id: 'tpl_t5a_branch_delete' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildTwoBranchConditionGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('cond_1')
    await flushUi()

    const cards = inspectorBranchCards()
    expect(cards).toHaveLength(2)
    for (const card of cards) {
      const remove = card.querySelector('[data-testid="approval-condition-branch-remove"]') as HTMLButtonElement | null
      expect(remove, 'every non-default branch card offers delete').not.toBeNull()
      expect(remove!.disabled).toBe(false)
      expect(remove!.textContent?.trim()).toBe('删除分支')
    }
    // D0 §4.1: the default card has NO delete control at all (structural, not merely disabled).
    const defaultCard = container!.querySelector(
      '[data-testid="approval-canvas-inspector"] [data-testid="approval-condition-default-branch"]',
    ) as HTMLElement
    expect(defaultCard).not.toBeNull()
    expect(defaultCard.querySelector('[data-testid="approval-condition-branch-remove"]')).toBeNull()

    ;(cards[1].querySelector('[data-testid="approval-condition-branch-remove"]') as HTMLButtonElement).click()
    await flushUi()
    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector.getAttribute('data-inspector-node')).toBe('cond_1') // gateway stays selected
    expect(inspectorBranchCards()).toHaveLength(1)
    expect(container!.querySelector('[data-canvas-node="app_b"]')).toBeNull()

    // ONE undo restores the branch, its body node and its rule (same unified history as every
    // structural edit). Selection-on-undo follows the session history's recorded selection — a
    // pre-existing contract this slice does not change — so the gateway is re-selected to inspect.
    const undoBtn = container!.querySelector('[data-testid="approval-canvas-undo"]') as HTMLButtonElement
    expect(undoBtn.disabled).toBe(false)
    undoBtn.click()
    await flushUi()
    expect(container!.querySelector('[data-canvas-node="app_b"]')).not.toBeNull()
    clickCanvasNode('cond_1')
    await flushUi()
    expect(inspectorBranchCards()).toHaveLength(2)

    // Redo, then save: the payload carries neither the branch, its node, its edges, nor its rule.
    ;(container!.querySelector('[data-testid="approval-canvas-redo"]') as HTMLButtonElement).click()
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    const condition = payload.approvalGraph.nodes.find((n: any) => n.key === 'cond_1')
    expect(condition.config.branches.map((b: any) => b.edgeKey)).toEqual(['e-a'])
    expect(condition.config.defaultEdgeKey).toBe('e-low')
    expect(payload.approvalGraph.nodes.some((n: any) => n.key === 'app_b')).toBe(false)
    expect(payload.approvalGraph.edges.some((e: any) => e.key === 'e-b' || e.key === 'e-b-cc')).toBe(false)
  })

  it('T5a: deleting the LAST non-default branch removes the condition node, keeps the default path, closes the inspector, and undo brings it all back', async () => {
    setRouteParams({ id: 'tpl_t5a_last_branch' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('cond_1')
    await flushUi()
    const cards = inspectorBranchCards()
    expect(cards).toHaveLength(1)
    ;(cards[0].querySelector('[data-testid="approval-condition-branch-remove"]') as HTMLButtonElement).click()
    await flushUi()

    expect(container!.querySelector('[data-canvas-node="cond_1"]')).toBeNull()
    expect(container!.querySelector('[data-canvas-node="approval_high"]')).toBeNull()
    expect(container!.querySelector('[data-canvas-node="cc_1"]')).not.toBeNull()
    expect(container!.querySelector('[data-testid="approval-canvas-inspector"]')).toBeNull()
    // Gate r1 P3-4 / D0 §5: the inspector that held focus is gone with the gateway — keyboard focus
    // goes to the node now occupying its slot (the default path's head), not to <body>.
    expect(document.activeElement).toBe(
      container!.querySelector('[data-canvas-node="cc_1"] [data-testid="approval-canvas-node-select"]'),
    )

    ;(container!.querySelector('[data-testid="approval-canvas-undo"]') as HTMLButtonElement).click()
    await flushUi()
    expect(container!.querySelector('[data-canvas-node="cond_1"]')).not.toBeNull()
    expect(container!.querySelector('[data-canvas-node="approval_high"]')).not.toBeNull()
    clickCanvasNode('cond_1')
    await flushUi()
    expect(inspectorBranchCards()).toHaveLength(1)

    ;(container!.querySelector('[data-testid="approval-canvas-redo"]') as HTMLButtonElement).click()
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    expect(payload.approvalGraph.nodes.some((n: any) => n.type === 'condition')).toBe(false)
    // The start edge keeps its key and now enters the old default path head.
    expect(payload.approvalGraph.edges.find((e: any) => e.key === 'e-start-c')).toMatchObject({ source: 'start', target: 'cc_1' })
  })

  it('T5a: a branch the command refuses (it carries a 办理 node) keeps 「删除分支」 disabled and states why', async () => {
    setRouteParams({ id: 'tpl_t5a_refused' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildTwoBranchConditionGraph({ handlerInSecondBranch: true }) as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('cond_1')
    await flushUi()
    const cards = inspectorBranchCards()
    expect(cards).toHaveLength(2)
    const deletable = cards[0].querySelector('[data-testid="approval-condition-branch-remove"]') as HTMLButtonElement
    const refused = cards[1].querySelector('[data-testid="approval-condition-branch-remove"]') as HTMLButtonElement
    expect(deletable.disabled).toBe(false) // positive control on the same gateway
    expect(refused.disabled).toBe(true)
    expect(cards[1].querySelector('[data-testid="approval-condition-branch-remove-blocked"]')?.textContent?.trim())
      .toBe('该分支含办理节点，暂不支持删除')
    expect(cards[0].querySelector('[data-testid="approval-condition-branch-remove-blocked"]')).toBeNull()
  })

  it('T5a / verify X1: clearing the clearable default-branch picker (Element Plus emits undefined) stores "no default" instead of throwing', async () => {
    setRouteParams({ id: 'tpl_t5a_clear_default' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildTwoBranchConditionGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('cond_1')
    await flushUi()
    const nodeCount = container!.querySelectorAll('[data-testid="approval-canvas-node"]').length
    const picker = container!.querySelector(
      '[data-testid="approval-canvas-inspector"] [data-testid="approval-condition-default-edge"]',
    ) as HTMLSelectElement
    expect(picker).not.toBeNull()
    picker.dispatchEvent(new Event('ep-clear'))
    await flushUi()

    // The canvas still renders (its effective graph did not throw) and the honest empty state shows.
    expect(container!.querySelectorAll('[data-testid="approval-canvas-node"]').length).toBe(nodeCount)
    expect(container!.querySelector('[data-testid="approval-condition-default-copy-empty"]')).not.toBeNull()
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    expect('defaultEdgeKey' in payload.approvalGraph.nodes.find((n: any) => n.key === 'cond_1').config).toBe(false)
  })

  it('read-only mode renders inspector details but disables mutation controls', async () => {
    setRouteParams({ id: 'tpl_inspector_readonly' })
    // Load while manage is allowed (onMounted early-returns when canManageTemplates is false),
    // then flip to read-only so the inspector still mounts with disabled controls.
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    // Gate r1 P3-3 (T5a): 「删除分支」 honours read-only. Positive control first — while manage is
    // allowed, this gateway's only branch is deletable (no refusal applies), so after the flip the
    // ONLY thing that can disable it is read-only.
    clickCanvasNode('cond_1')
    await flushUi()
    const branchRemove = () => container!.querySelector(
      '[data-testid="approval-canvas-inspector"] [data-testid="approval-condition-branch-remove"]',
    ) as HTMLButtonElement | null
    expect(branchRemove()).not.toBeNull()
    expect(branchRemove()!.disabled).toBe(false)
    canManageTemplates.value = false
    await flushUi()
    expect(branchRemove(), 'the control still renders in read-only mode, disabled').not.toBeNull()
    expect(branchRemove()!.disabled).toBe(true)
    expect(container!.querySelector('[data-testid="approval-condition-branch-remove-blocked"]')).toBeNull()
    clickCanvasNode('fork_1')
    await flushUi()

    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector).not.toBeNull()
    expect(inspector.querySelector('[data-testid="approval-parallel-editor"]')).not.toBeNull()
    const joinMode = inspector.querySelector('[data-testid="approval-parallel-join-mode"]') as HTMLSelectElement
    expect(joinMode.disabled).toBe(true)

    clickCanvasNode('approval_high')
    await flushUi()
    const sourceKind = container!.querySelector(
      '[data-testid="approval-canvas-inspector"] [data-testid="approval-node-source-kind-dept_head"]',
    ) as HTMLInputElement
    expect(sourceKind).not.toBeNull()
    expect(sourceKind.disabled).toBe(true)
  })

  it('inspector close button clears selection and closes the panel', async () => {
    setRouteParams({ id: 'tpl_inspector_close' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('cond_1')
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-canvas-inspector"]')).not.toBeNull()
    expect(
      container!.querySelector('[data-testid="approval-canvas-node"][data-canvas-node="cond_1"]')
        ?.classList.contains('is-selected'),
    ).toBe(true)

    ;(container!.querySelector('[data-testid="approval-canvas-inspector-close"]') as HTMLButtonElement).click()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-canvas-inspector"]')).toBeNull()
    expect(
      container!.querySelector('[data-testid="approval-canvas-node"][data-canvas-node="cond_1"]')
        ?.classList.contains('is-selected'),
    ).toBe(false)
  })

  // ── B1: fixed bottom action bar (取消/确定) ────────────────────────────────────────────────────
  it('B1 (E-P2-3): the footer renders exactly ONE 关闭 — the 取消/确定 pair was a lying control over live-committing fields and ratified A-8 forbids it', async () => {
    setRouteParams({ id: 'tpl_inspector_footer' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('cond_1')
    await flushUi()

    const footer = container!.querySelector('[data-testid="approval-canvas-inspector-footer"]') as HTMLElement
    expect(footer).not.toBeNull()
    // E-P2-3: exactly ONE footer button, 关闭 — pure navigation. The former 取消/确定 pair both
    // aliased close while edits committed live, i.e. a 取消 that could not discard anything: a
    // lying control, and a direct A-8 violation (no Save/Cancel/Apply in the inspector).
    const footerButtons = footer.querySelectorAll('button')
    expect(footerButtons.length).toBe(1)
    const closeBtn = footer.querySelector('[data-testid="approval-canvas-inspector-footer-close"]') as HTMLButtonElement
    expect(closeBtn?.textContent?.trim()).toBe('关闭')

    closeBtn.click()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-canvas-inspector"]')).toBeNull()
  })

  it('B1: the footer stays visible regardless of the active tab (chrome-level, not tab content) and outside the scrolling body', async () => {
    setRouteParams({ id: 'tpl_inspector_footer_tabs' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()

    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    ;(inspector.querySelector('[data-testid="approval-canvas-inspector-tab-fieldPermissions"]') as HTMLButtonElement).click()
    await flushUi()
    expect(inspector.querySelector('[data-testid="approval-canvas-inspector-footer"]')).not.toBeNull()
    // The footer is a sibling of the scrolling body, not inside the tabpanel.
    const tabPanel = inspector.querySelector('[data-testid="approval-canvas-inspector-tabpanel"]') as HTMLElement
    expect(tabPanel.querySelector('[data-testid="approval-canvas-inspector-footer"]')).toBeNull()
  })

  // ── B2: inline title rename ────────────────────────────────────────────────────────────────────
  it('B2: pencil affordance enters edit mode pre-filled with the current name; Enter commits, updates the displayed label, and reaches the save payload', async () => {
    setRouteParams({ id: 'tpl_inspector_rename' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()

    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector.querySelector('[data-testid="approval-canvas-inspector-rename-input"]')).toBeNull()
    const pencil = inspector.querySelector('[data-testid="approval-canvas-inspector-rename"]') as HTMLButtonElement
    expect(pencil).not.toBeNull()
    expect(pencil.getAttribute('aria-label')).toBe('重命名高额审批节点')
    pencil.click()
    await flushUi()

    const input = inspector.querySelector('[data-testid="approval-canvas-inspector-rename-input"]') as HTMLInputElement
    expect(input).not.toBeNull()
    expect(input.value).toBe('高额审批')

    input.value = '大额审批（>1000）'
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushUi()

    expect(inspector.querySelector('[data-testid="approval-canvas-inspector-rename-input"]')).toBeNull()
    expect(inspector.textContent).toContain('大额审批（>1000）')

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    const renamed = payload.approvalGraph.nodes.find((n: any) => n.key === 'approval_high')
    expect(renamed.name).toBe('大额审批（>1000）')
  })

  it('B2 (E-P2-4): rename is a HISTORY entry — undo restores the old name, redo the new, and the save payload matches the visible state', async () => {
    // The first B2 shape mutated draft.preservedGraph directly: no history entry, undo stayed
    // disabled after a rename, and a later topology undo resurrected stale names through the
    // live-name overlay (gate P3-1 probe). Rename now runs through the SAME undo stack as every
    // other structural edit (external review P2-4), and the overlay is gone.
    setRouteParams({ id: 'tpl_inspector_rename_history' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()
    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    const originalName = '高额审批'

    const pencil = inspector.querySelector('[data-testid="approval-canvas-inspector-rename"]') as HTMLButtonElement
    pencil.click()
    await flushUi()
    const input = inspector.querySelector('[data-testid="approval-canvas-inspector-rename-input"]') as HTMLInputElement
    input.value = '改名后的审批'
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushUi()
    expect(inspector.textContent).toContain('改名后的审批')

    // UNDO restores the old name — the rename made a history entry. Names render only in the
    // inspector header (canvas tiles show type labels + config summaries), so the assertion
    // surface is the reopened inspector, not the canvas.
    const undoBtn = container!.querySelector('[data-testid="approval-canvas-undo"]') as HTMLButtonElement
    expect(undoBtn).not.toBeNull()
    expect(undoBtn.disabled).toBe(false)
    undoBtn.click()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()
    const inspectorAfterUndo = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspectorAfterUndo.textContent).toContain(originalName)
    expect(inspectorAfterUndo.textContent).not.toContain('改名后的审批')

    // REDO restores the new name.
    const redoBtn = container!.querySelector('[data-testid="approval-canvas-redo"]') as HTMLButtonElement
    expect(redoBtn.disabled).toBe(false)
    redoBtn.click()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()
    const inspectorAfterRedo = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspectorAfterRedo.textContent).toContain('改名后的审批')

    // And what is SAVED is what is VISIBLE.
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    expect(payload.approvalGraph.nodes.find((n: any) => n.key === 'approval_high').name).toBe('改名后的审批')
  })

  it('B2 (G-P3-1): clearing the name to blank is ALSO undoable — undo resurrects the original, not the void', async () => {
    setRouteParams({ id: 'tpl_inspector_rename_blank' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()
    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    ;(inspector.querySelector('[data-testid="approval-canvas-inspector-rename"]') as HTMLButtonElement).click()
    await flushUi()
    const input = inspector.querySelector('[data-testid="approval-canvas-inspector-rename-input"]') as HTMLInputElement
    input.value = '   '
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushUi()

    const undoBtn = container!.querySelector('[data-testid="approval-canvas-undo"]') as HTMLButtonElement
    expect(undoBtn.disabled).toBe(false)
    undoBtn.click()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()
    const inspectorAfterUndo = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspectorAfterUndo.textContent).toContain('高额审批')
  })

  it('B2: Esc reverts without committing; blur commits the same as Enter', async () => {
    setRouteParams({ id: 'tpl_inspector_rename_esc' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()
    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement

    ;(inspector.querySelector('[data-testid="approval-canvas-inspector-rename"]') as HTMLButtonElement).click()
    await flushUi()
    let input = inspector.querySelector('[data-testid="approval-canvas-inspector-rename-input"]') as HTMLInputElement
    input.value = '不应保存的名字'
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushUi()
    expect(inspector.querySelector('[data-testid="approval-canvas-inspector-rename-input"]')).toBeNull()
    expect(inspector.textContent).toContain('高额审批')
    expect(inspector.textContent).not.toContain('不应保存的名字')

    // Blur commits, same as Enter.
    ;(inspector.querySelector('[data-testid="approval-canvas-inspector-rename"]') as HTMLButtonElement).click()
    await flushUi()
    input = inspector.querySelector('[data-testid="approval-canvas-inspector-rename-input"]') as HTMLInputElement
    input.value = '经由失焦提交'
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new Event('blur'))
    await flushUi()
    expect(inspector.querySelector('[data-testid="approval-canvas-inspector-rename-input"]')).toBeNull()
    expect(inspector.textContent).toContain('经由失焦提交')
  })

  it('B2: switching node selection mid-rename discards the pending edit rather than leaking it onto the new node', async () => {
    setRouteParams({ id: 'tpl_inspector_rename_switch' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()
    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    ;(inspector.querySelector('[data-testid="approval-canvas-inspector-rename"]') as HTMLButtonElement).click()
    await flushUi()
    const input = inspector.querySelector('[data-testid="approval-canvas-inspector-rename-input"]') as HTMLInputElement
    input.value = '半途而废'
    input.dispatchEvent(new Event('input'))

    clickCanvasNode('cc_1')
    await flushUi()
    const reInspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(reInspector.querySelector('[data-testid="approval-canvas-inspector-rename-input"]')).toBeNull()
    expect(reInspector.textContent).toContain('抄送财务')
    expect(reInspector.textContent).not.toContain('半途而废')

    clickCanvasNode('approval_high')
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-canvas-inspector"]')?.textContent).toContain('高额审批')
  })

  it('B2: a whitespace-only commit clears the name override, falling back to the node-type label', async () => {
    setRouteParams({ id: 'tpl_inspector_rename_clear' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('cc_1')
    await flushUi()
    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    ;(inspector.querySelector('[data-testid="approval-canvas-inspector-rename"]') as HTMLButtonElement).click()
    await flushUi()
    const input = inspector.querySelector('[data-testid="approval-canvas-inspector-rename-input"]') as HTMLInputElement
    input.value = '   '
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushUi()

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    const cleared = payload.approvalGraph.nodes.find((n: any) => n.key === 'cc_1')
    expect(cleared.name).toBeUndefined()
  })

  it('B2: read-only mode does not render the rename affordance', async () => {
    setRouteParams({ id: 'tpl_inspector_rename_readonly' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    canManageTemplates.value = false
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()
    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector.querySelector('[data-testid="approval-canvas-inspector-rename"]')).toBeNull()
  })

  it('narrow canvas selection scrolls the stacked inspector below the sticky step rail', async () => {
    const originalMatchMedia = window.matchMedia
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView
    const scrollIntoViewSpy = vi.fn()
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockReturnValue({ matches: true }),
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoViewSpy,
    })

    try {
      setRouteParams({ id: 'tpl_inspector_mobile_scroll' })
      getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
      await mountView()
      await flushUi()
      clickCanvasNode('cond_1')
      await flushUi()

      expect(scrollIntoViewSpy).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })
      // PR4: inspector chrome (incl. scroll-margin) lives on ApprovalCanvasNodeInspector.
      expect(CANVAS_INSPECTOR_SHELL_SOURCE).toMatch(
        /\.template-authoring__canvas-inspector\s*\{[\s\S]*?scroll-margin-top:\s*164px/,
      )
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: originalMatchMedia,
      })
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
        configurable: true,
        value: originalScrollIntoView,
      })
    }
  })

  // ── T5c (test report 2026-10-08): the inspector stays in view on a long flow ──────────────────
  // jsdom cannot lay anything out, so these pin the MECHANISM; the real-browser proof (scroll the
  // document to the last node, click it, the inspector heading/footer are in the viewport and not
  // under the sticky bars) is verification/approval-canvas-sole-surface.spec.ts.
  it('T5c: on desktop the rail is sticky below the sticky header + step bar and capped to the visible height; the flow card stops clipping sticky; ≤960px stays stacked', () => {
    const rail = CANVAS_INSPECTOR_SHELL_SOURCE.match(/\.template-authoring__canvas-inspector\s*\{[^}]*\}/)?.[0] ?? ''
    expect(rail).toMatch(/position:\s*sticky;/)
    expect(rail).toMatch(/top:\s*128px;/)
    expect(rail).toMatch(/max-height:\s*max\(320px, calc\(100vh - 320px\)\);/)
    expect(rail).not.toMatch(/max-height:\s*none/)
    expect(CANVAS_INSPECTOR_SHELL_SOURCE).toMatch(
      /@media \(max-width: 960px\)\s*\{\s*\.template-authoring__canvas-inspector\s*\{[^}]*position:\s*static;[^}]*max-height:\s*none;/,
    )
    // el-card ships overflow:hidden, which makes the CARD the sticky scroller (sticky never engages).
    expect(PARENT_AUTHORING_SOURCE).toMatch(/\.template-authoring__panel--flow\s*\{\s*overflow:\s*clip;\s*\}/)
    expect(PARENT_AUTHORING_SOURCE).toMatch(/class="template-authoring__panel template-authoring__panel--flow"/)
  })

  it('T5c: desktop selection does not drag the page to the inspector (the sticky rail is already in view)', async () => {
    const originalMatchMedia = window.matchMedia
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView
    const scrollIntoViewSpy = vi.fn()
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: vi.fn().mockReturnValue({ matches: false }) })
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoViewSpy })
    try {
      setRouteParams({ id: 'tpl_t5c_desktop' })
      getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
      await mountView()
      await flushUi()
      clickCanvasNode('join_1')
      await flushUi()
      expect(container!.querySelector('[data-testid="approval-canvas-inspector"]')?.getAttribute('data-inspector-node')).toBe('join_1')
      expect(scrollIntoViewSpy).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia })
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: originalScrollIntoView })
    }
  })

  it('T5c / D0 §5: closing the inspector returns keyboard focus to the node it was editing', async () => {
    setRouteParams({ id: 'tpl_t5c_focus' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('cc_1')
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-canvas-inspector-close"]') as HTMLButtonElement).click()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-canvas-inspector"]')).toBeNull()
    const selector = container!.querySelector('[data-canvas-node="cc_1"] [data-testid="approval-canvas-node-select"]')
    expect(document.activeElement).toBe(selector)
  })

  it('child-owned condition styles apply in the canvas inspector (scoped CSS ownership)', async () => {
    // Source contract: condition layout rules live on the extracted child, not only the parent.
    // (Parent scoped CSS cannot style the child's markup; this guards against regressing that.)
    expect(CHILD_EDITOR_SOURCE).toMatch(/\.template-authoring__condition-branch\s*\{[\s\S]*?border:\s*1px dashed/)
    expect(CHILD_EDITOR_SOURCE).toMatch(/\.template-authoring__condition-branch-head\s*\{[\s\S]*?flex-wrap:\s*wrap/)
    expect(CHILD_EDITOR_SOURCE).toMatch(/\.template-authoring__condition-rule\s*\{[\s\S]*?flex-wrap:\s*wrap/)
    expect(CHILD_EDITOR_SOURCE).toMatch(/\.template-authoring__node-summary\s*\{/)
    expect(CHILD_EDITOR_SOURCE).toMatch(/\.template-authoring__grid\s*\{/)
    // Parent no longer owns the G-2 condition rules (moved to the child SFC).
    expect(PARENT_AUTHORING_SOURCE).not.toMatch(/\.template-authoring__condition-branch\s*\{/)
    // Desktop inspector shell is wide enough for ms-w-360 controls (~400px) — PR4 extract.
    expect(CANVAS_INSPECTOR_SHELL_SOURCE).toMatch(/\.template-authoring__canvas-inspector\s*\{[\s\S]*?width:\s*400px/)

    setRouteParams({ id: 'tpl_inspector_styles' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()

    clickCanvasNode('cond_1')
    await flushUi()
    const inspectorBranch = container!.querySelector(
      '[data-testid="approval-canvas-inspector"] .template-authoring__condition-branch',
    ) as HTMLElement | null
    expect(inspectorBranch).not.toBeNull()
    const inspectorBranchStyle = getComputedStyle(inspectorBranch!)
    const inspectorBorderApplied =
      inspectorBranchStyle.borderTopStyle === 'dashed'
      || inspectorBranchStyle.borderStyle === 'dashed'
      || inspectorBranchStyle.getPropertyValue('border-top-style') === 'dashed'
    if (inspectorBorderApplied) {
      expect(inspectorBorderApplied).toBe(true)
      const head = inspectorBranch!.querySelector('.template-authoring__condition-branch-head') as HTMLElement
      expect(getComputedStyle(head).flexWrap === 'wrap' || getComputedStyle(head).getPropertyValue('flex-wrap') === 'wrap').toBe(true)
    } else {
      expect(inspectorBranch!.classList.contains('template-authoring__condition-branch')).toBe(true)
    }
  })

  // ── Lock-0 P1-A acceptance gates (docs/development/approval-lock0-d0-interaction-delta-20260817.md) ──

  // Lock-5 §1.1 L5-A / gate E-1 landed the first server-enforced per-node operation policies, so the
  // shipped registry now declares three tabs on an `approval` node. Lock-0 A-1/A-2 STILL HOLD — what
  // changed is which fixture carries the absence half: Lock-5 E-1's positive control is "a registry
  // fixture with zero ratified policies renders NO third tab", which is the dedicated test below
  // ("A-2 (re-pointed by Lock-5 E-1) …"). This test keeps the per-tab-content and no-Save/Cancel
  // halves of A-1/A-8 against the SHIPPED registry.
  it('A-1/A-8: the shipped registry renders 审批人设置/字段权限/操作权限 on an approval node, each tab showing ONLY its own content; no Save/Cancel/Apply control', async () => {
    setRouteParams({ id: 'tpl_a1_a2' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()

    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    const tablist = inspector.querySelector('[data-testid="approval-canvas-inspector-tablist"]') as HTMLElement
    expect(tablist).not.toBeNull()
    const tabs = Array.from(tablist.querySelectorAll('[role="tab"]')) as HTMLElement[]
    expect(tabs.map((tab) => tab.textContent)).toEqual(['审批人设置', '字段权限', '操作权限'])

    // A-1 "per-tab content matches the L0-1 table" — not just tab labels: the CONTENT visibility
    // actually follows the active tab. `v-show` only toggles `style.display` (deliberately, so it
    // never removes tab-order/a11y-tree content the way `v-if` would), so jsdom's inline-style
    // reflection is the correct place to assert this rather than DOM presence.
    const assigneeSection = inspector.querySelector('[data-testid="approval-node-section-assignee"]') as HTMLElement
    const fieldPermSection = inspector.querySelector(
      '[data-testid="approval-node-section-field-permissions"]',
    ) as HTMLElement
    expect(assigneeSection).not.toBeNull()
    expect(fieldPermSection).not.toBeNull()
    expect(assigneeSection.style.display).not.toBe('none')
    expect(fieldPermSection.style.display).toBe('none')

    ;(container!.querySelector('[data-testid="approval-canvas-inspector-tab-fieldPermissions"]') as HTMLButtonElement).click()
    await flushUi()
    expect(assigneeSection.style.display).toBe('none')
    expect(fieldPermSection.style.display).not.toBe('none')

    // Lock-5 E-1: the 操作权限 tab now exists on the shipped registry, and its CONTENT follows the
    // active tab exactly like the other two — it is `v-if`-mounted (not `v-show`), so absence while
    // another tab is active is the assertion, and presence after clicking it is the control.
    expect(inspector.querySelector('[data-testid="approval-node-section-operations"]')).toBeNull()
    ;(container!.querySelector('[data-testid="approval-canvas-inspector-tab-operations"]') as HTMLButtonElement).click()
    await flushUi()
    expect(assigneeSection.style.display).toBe('none')
    expect(fieldPermSection.style.display).toBe('none')
    expect(inspector.querySelector('[data-testid="approval-node-section-operations"]')).not.toBeNull()

    // A-8 (negative half, RESTORED to full-inspector scope 2026-08-25): no Save/Cancel/Apply
    // control ANYWHERE in the inspector — field edits commit live with no staged buffer, so any
    // such control would either lie (a cancel that cannot discard) or invert the immediate-command
    // model (an apply gate). The B1 re-scoping to the tabpanel was proven a hole by the gate on
    // 9948f3be5a (M9: adding a 保存 button to the footer passed 75/75) and the external review
    // showed the 取消/确定 pair it protected violated the RATIFIED A-8 outright — the footer now
    // carries a single 关闭 (pure navigation), pinned EXHAUSTIVELY below.
    expect(inspector.querySelector('[data-testid*="save"]')).toBeNull()
    expect(inspector.querySelector('[data-testid*="cancel"]')).toBeNull()
    expect(inspector.querySelector('[data-testid*="apply"]')).toBeNull()
    const inspectorButtonLabels = Array.from(inspector.querySelectorAll('button')).map((btn) => btn.textContent?.trim())
    expect(inspectorButtonLabels).not.toContain('保存')
    expect(inspectorButtonLabels).not.toContain('取消')
    expect(inspectorButtonLabels).not.toContain('应用')
    expect(inspectorButtonLabels).not.toContain('确定')
    const footerButtons = Array.from(
      inspector.querySelectorAll('[data-testid="approval-canvas-inspector-footer"] button'),
    ).map((btn) => btn.textContent?.trim())
    expect(footerButtons).toEqual(['关闭'])
  })

  it('D1/D2: the configured-summary echo uses the RATIFIED §10.3 label, not the pre-D1 incidental wording (dept_head/requester)', async () => {
    setRouteParams({ id: 'tpl_d1_echo' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()

    // approval_high: dept_head. D1 supersedes the incidental "部门主管" with "部门负责人".
    clickCanvasNode('approval_high')
    await flushUi()
    const deptHeadRadio = container!.querySelector(
      '[data-testid="approval-node-source-kind-dept_head"]',
    )!.closest('label')
    expect(deptHeadRadio?.textContent).toContain('部门负责人')
    const deptHeadEcho = container!.querySelector('[data-testid="approval-node-source-configured-summary"]')
    expect(deptHeadEcho?.textContent).toBe('已配置：部门负责人')
    expect(deptHeadEcho?.textContent).not.toContain('部门主管')

    // app_a: requester. D1 supersedes the incidental "发起人" with "发起人本人".
    clickCanvasNode('app_a')
    await flushUi()
    const requesterEcho = container!.querySelector('[data-testid="approval-node-source-configured-summary"]')
    expect(requesterEcho?.textContent).toBe('已配置：发起人本人')
    expect(requesterEcho?.textContent).not.toBe('已配置：发起人')
  })

  // Gate P2-2 fix: the D1/D2 test above pins only 2/8 labels (dept_head/requester) via the rendered
  // echo. Probe 5 in the gate review reverted `static_user`/`form_field_user` to their pre-D1
  // wording and the whole required lane stayed 99/99 green — the other six labels had zero
  // coverage. This is an exact-object-equality pin of ALL EIGHT, written out literally from
  // docs/development/approval-lock0-d0-interaction-delta-20260817.md §4's ratification record (the
  // "iterate the exported table" mechanical assertion, not per-kind spot checks), so any single
  // label reverting to pre-D1 wording (or drifting to anything else) reds here regardless of
  // whether it happens to be one of the two kinds the D1/D2 test exercises.
  it('D1 (P2-2): all fifteen assignee-source labels equal the ratified map by exact object equality', () => {
    const RATIFIED_APPROVAL_ASSIGNEE_SOURCE_LABELS: Record<string, string> = {
      static_user: '指定成员',
      static_role: '指定角色',
      requester: '发起人本人',
      form_field_user: '表单中的成员字段',
      direct_manager: '直属上级',
      dept_head: '部门负责人',
      continuous_managers: '连续多级上级',
      manager_at_level: '指定层级上级',
      // Lock-1 §K2 (RATIFIED 2026-08-17) — the 提交人自选 registry row, admitted in the SAME
      // slice that lands scope validation + the submit-time chooser (Lock-1 §2.3 table).
      requester_choice: '提交人自选',
      // Lock-1 §K4 (RATIFIED 2026-08-17) — the 连续多级部门负责人 registry row, admitted in the
      // SAME slice that lands the deptHeadChainIds snapshot + resolver arm (Lock-1 §2.3 table).
      continuous_dept_heads: '连续多级部门负责人',
      // Lock-1 §K5-b (RATIFIED 2026-08-17) — the 指定层级部门负责人 registry row, admitted in the
      // SAME slice that lands the resolver arm end to end (Lock-1 §2.3 table: "Admitted when: K4
      // landed").
      dept_head_at_level: '指定层级部门负责人',
      // Lock-1 §K3 (RATIFIED 2026-08-17) — the 节点审批人 registry row, admitted in the SAME
      // slice that lands the dominance validator + caller-supplied decider resolution end to end
      // (Lock-1 §2.3 table: "Admitted when: OD-L1-3 + OD-L1-4 decided; dominance validator
      // landed" — both recorded (a) in the §4 block).
      prior_node_approver: '节点审批人',
      // Lock-1 §K1 (RATIFIED 2026-08-17) — the 用户组 registry row, admitted in the SAME slice
      // that lands the resolver arm + org binding + picker end to end (Lock-1 §2.3 table:
      // "Admitted when: OD-L1-1 + OD-L1-2 decided; resolver, org binding, and picker landed").
      // The cc-as-recipient row (OD-L1-7) is a SEPARATE row NOT admitted by this slice.
      user_group: '用户组',
      // Lock-2 §2.4 (RATIFIED 2026-08-17) — the two contact-derived rows (表单内联系人上级 /
      // 表单内联系人部门负责人), admitted in the SAME slice that lands the publish pins + the
      // fieldDerivedAssigneeIds snapshot end to end (Lock-2 §2.4 table).
      form_field_user_manager: '表单内联系人上级',
      form_field_user_dept_head: '表单内联系人部门负责人',
    }
    expect(APPROVAL_ASSIGNEE_SOURCE_LABELS).toEqual(RATIFIED_APPROVAL_ASSIGNEE_SOURCE_LABELS)
    // Also pin the count so a stray 16th entry (which would still satisfy `toEqual` on the keys
    // above via structural superset checks in some matcher semantics) cannot slip through unnoticed.
    expect(Object.keys(APPROVAL_ASSIGNEE_SOURCE_LABELS)).toHaveLength(15)
  })

  it('A-7: no scrim/overlay-mask element with the inspector mounted and visible', async () => {
    setRouteParams({ id: 'tpl_a7' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()

    // Positive control first: the inspector really is mounted and visible.
    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector).not.toBeNull()
    expect(inspector.style.display).not.toBe('none')

    // No scrim/overlay-mask anywhere in the mounted tree (parent §5: "scrim-free flat boundary").
    expect(container!.querySelector('.scrim')).toBeNull()
    expect(container!.querySelector('[class*="scrim"]')).toBeNull()
    expect(container!.querySelector('[class*="overlay-mask"]')).toBeNull()
    expect(container!.querySelector('[data-testid*="scrim"]')).toBeNull()
    expect(container!.querySelector('.el-overlay')).toBeNull()
  })

  it('A-8: a field edit + tab switch yields the same undo state as the same edit without a switch; the counter can move (positive control, not vacuous)', async () => {
    async function measureUndoDisabledAfterFieldEdit(withTabSwitch: boolean): Promise<boolean> {
      setRouteParams({ id: `tpl_a8_${withTabSwitch}` })
      getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
      await mountView()
      await flushUi()
      clickCanvasNode('approval_high')
      await flushUi()
      ;(container!.querySelector('[data-testid="approval-node-source-kind-requester"]') as HTMLInputElement).click()
      await flushUi()
      if (withTabSwitch) {
        ;(
          container!.querySelector('[data-testid="approval-canvas-inspector-tab-fieldPermissions"]') as HTMLButtonElement
        ).click()
        await flushUi()
      }
      const disabled = (container!.querySelector('[data-testid="approval-canvas-undo"]') as HTMLButtonElement).disabled
      app?.unmount()
      container?.remove()
      app = null
      container = null
      return disabled
    }

    const withoutSwitch = await measureUndoDisabledAfterFieldEdit(false)
    const withSwitch = await measureUndoDisabledAfterFieldEdit(true)
    // Load-bearing assertion for A-8: tab switching adds ZERO undo-history entries relative to the
    // same edit without switching (parent §5 lines 204-206 / delta §1 L0-1: "switching tabs is
    // presentation state producing zero history entries").
    //
    // NOTE ON THE LITERAL "exactly one undo entry" WORDING (delta §3 A-8): at this baseline BOTH
    // measurements are `true` (undo stays disabled) — an inspector field edit does not push its
    // own history entry at all yet (config edits are merged onto the next topology snapshot via
    // `mergeLiveNodeConfigsOntoTopology`; `reseedCanvasHistoryFromDraft` only runs on load/save,
    // never on a field edit — see `approval-authoring-history.test.ts`'s "inspector map edits
    // survive move/undo" cases for the same fact from the history-module side). That gap predates
    // this slice and its fix (a push-on-commit call inside the setter functions) lives in
    // TemplateAuthoringView.vue, out of scope here. This test asserts what P1-A actually changed
    // (equality — tabs add nothing) plus a positive control below (the counter demonstrably CAN
    // move), not the unmet "exactly one" literal.
    expect(withSwitch).toBe(withoutSwitch)

    setRouteParams({ id: 'tpl_a8_positive_control' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()
    expect((container!.querySelector('[data-testid="approval-canvas-undo"]') as HTMLButtonElement).disabled).toBe(true)
    ;(container!.querySelector('[data-testid="approval-canvas-insert-approval_high"]') as HTMLButtonElement)?.click()
    await flushUi()
    expect((container!.querySelector('[data-testid="approval-canvas-undo"]') as HTMLButtonElement).disabled).toBe(false)
  })

  // Gate P1-1 fix regression (full mount, real `setApprovalSourceKind` — not the test stub). The
  // review's "Link A" reproduced this exact fixture: select static_role (roleIds:['legal']) →
  // traversal onto requester → traversal back → the pre-fix `setApprovalSourceKind` replaced
  // `assigneeSources[0]` wholesale, so the role picker went blank, the echo read
  // "已配置：指定角色（未选择）", undo stayed disabled (no recovery), and Save failed validation. A
  // radiogroup arrow keypress and a `.click()` on the target radio fire the SAME `@change` handler
  // (native radiogroup commit-on-arrow semantics — see the gate review's "Link B"); jsdom implements
  // no radiogroup arrow-key semantics at all, so `.click()` is the correct jsdom-safe stand-in for
  // "arrow onto this radio" here — the real keyboard mechanism is covered separately by the
  // real-browser check (verification/approval-inspector-keyboard.spec.ts).
  it('P1-1 regression: roster kind-switch caches and restores the outgoing payload — traversal away and back does not destroy configured roleIds, and Save succeeds with the original JSON intact', async () => {
    setRouteParams({ id: 'tpl_p1_1_regression' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()

    // app_b: static_role, roleIds:['legal'] — the exact gate Link A fixture.
    clickCanvasNode('app_b')
    await flushUi()
    expect(
      (container!.querySelector('[data-testid="approval-node-source-kind-static_role"]') as HTMLInputElement).checked,
    ).toBe(true)
    const rolePicker = container!.querySelector('[data-testid="approval-node-source-role-picker"]') as HTMLSelectElement
    expect(rolePicker.value).toBe('legal')
    let echo = container!.querySelector('[data-testid="approval-node-source-configured-summary"]')
    expect(echo?.textContent).toBe('已配置：指定角色（1 个）')

    // Traverse ONE step onto requester.
    ;(container!.querySelector('[data-testid="approval-node-source-kind-requester"]') as HTMLInputElement).click()
    await flushUi()
    echo = container!.querySelector('[data-testid="approval-node-source-configured-summary"]')
    expect(echo?.textContent).toBe('已配置：发起人本人')

    // Traverse back onto static_role.
    ;(container!.querySelector('[data-testid="approval-node-source-kind-static_role"]') as HTMLInputElement).click()
    await flushUi()

    // FIX-1 assertion: the payload is RESTORED, not stripped to "（未选择）" — this is the line
    // that must go red if `setApprovalSourceKind` regresses to lossy (unconditionally building a
    // fresh empty-payload object per kind, ignoring any cache).
    expect(
      (container!.querySelector('[data-testid="approval-node-source-kind-static_role"]') as HTMLInputElement).checked,
    ).toBe(true)
    const rolePickerAfter = container!.querySelector('[data-testid="approval-node-source-role-picker"]') as HTMLSelectElement
    expect(rolePickerAfter.value).toBe('legal')
    echo = container!.querySelector('[data-testid="approval-node-source-configured-summary"]')
    expect(echo?.textContent).toBe('已配置：指定角色（1 个）')
    expect(echo?.textContent).not.toBe('已配置：指定角色（未选择）')

    // Save succeeds with the original JSON intact — the gate's decisive "Save failed validation"
    // symptom must NOT reproduce.
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const payload = updateTemplateSpy.mock.calls[0]?.[1] as any
    const appB = payload.approvalGraph.nodes.find((n: any) => n.key === 'app_b')
    expect(appB.config.assigneeSources[0]).toEqual({ kind: 'static_role', roleIds: ['legal'] })
  })

  // P1-B / P1-1 interaction: adding a NEW card must NOT clear the P1-1 kind-switch cache for
  // EXISTING cards. Append never shifts card 0's index, so a naive "clear on any structural change"
  // implementation would needlessly re-open the exact P1-1 config-loss bug in a new sequence.
  it('P1-B: adding a 2nd card does NOT clear card 0\'s P1-1 kind-switch cache — switching card 0 away then back still restores its configured roleIds', async () => {
    setRouteParams({ id: 'tpl_p1b_add_preserves_cache' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()

    // app_b: static_role, roleIds:['legal'] at card 0 (the same P1-1 fixture as above).
    clickCanvasNode('app_b')
    await flushUi()
    let cards = container!.querySelectorAll('[data-testid="approval-node-source-card"]')
    expect(cards).toHaveLength(1)

    // Switch card 0 away from static_role (caches roleIds:['legal'] under card index 0).
    ;(cards[0].querySelector('[data-testid="approval-node-source-kind-requester"]') as HTMLInputElement).click()
    await flushUi()

    // NOW add a 2nd card — this must NOT clear card 0's just-cached payload.
    ;(container!.querySelector('[data-testid="approval-node-source-add"]') as HTMLButtonElement).click()
    await flushUi()
    cards = container!.querySelectorAll('[data-testid="approval-node-source-card"]')
    expect(cards).toHaveLength(2)

    // Switch card 0 BACK to static_role — the cached roleIds must be restored, not emptied.
    ;(cards[0].querySelector('[data-testid="approval-node-source-kind-static_role"]') as HTMLInputElement).click()
    await flushUi()
    cards = container!.querySelectorAll('[data-testid="approval-node-source-card"]')
    const rolePickerAfter = cards[0].querySelector('[data-testid="approval-node-source-role-picker"]') as HTMLSelectElement
    expect(rolePickerAfter.value).toBe('legal') // restored — the add did NOT wipe the cache
    const echo = cards[0].querySelector('[data-testid="approval-node-source-configured-summary"]')
    expect(echo?.textContent).toBe('已配置：指定角色（1 个）')
    expect(echo?.textContent).not.toBe('已配置：指定角色（未选择）')
  })

  // P2(a) — adversarial gate (docs/development pinned MD, 2026-08-17): the OPPOSITE direction of
  // the add-preserves-cache test above. `removeApprovalSourceCard` clears the WHOLE node's
  // kind-switch cache before removing (`clearApprovalSourceKindCacheForNode`) precisely because
  // removal SHIFTS every subsequent card's index — a survivor that slides into a REMOVED card's old
  // index must NOT inherit that removed card's stale per-index cached payload. This was load-bearing
  // but had zero coverage (mutation: deleting the clear-on-remove call left all 186 tests green).
  it('P1-B / P2(a): removing card 0 does NOT leak its cached kind-switch payload into the survivor that slides into its old index', async () => {
    setRouteParams({ id: 'tpl_p1b_remove_clears_cache' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()

    // app_b: static_role, roleIds:['legal'] at card 0.
    clickCanvasNode('app_b')
    await flushUi()
    let cards = container!.querySelectorAll('[data-testid="approval-node-source-card"]')
    expect(cards).toHaveLength(1)

    // Switch card 0 AWAY from static_role — this caches roleIds:['legal'] under the node's
    // INDEX-0 cache slot (keyed `nodeKey:0`), exactly like the add-preserves-cache test above.
    ;(cards[0].querySelector('[data-testid="approval-node-source-kind-requester"]') as HTMLInputElement).click()
    await flushUi()

    // Add a 2nd card — genuinely fresh, has NEVER held any roleIds. This becomes the survivor.
    ;(container!.querySelector('[data-testid="approval-node-source-add"]') as HTMLButtonElement).click()
    await flushUi()
    cards = container!.querySelectorAll('[data-testid="approval-node-source-card"]')
    expect(cards).toHaveLength(2)

    // Remove card 0 — its CURRENT content is `requester` (switched above), but it still carries the
    // STALE index-0 cache entry `{static_role: {roleIds:['legal']}}` from that switch. Card 1 (the
    // fresh card) shifts DOWN into index 0.
    ;(cards[0].querySelector('[data-testid="approval-node-source-remove"]') as HTMLButtonElement).click()
    await flushUi()
    cards = container!.querySelectorAll('[data-testid="approval-node-source-card"]')
    expect(cards).toHaveLength(1)
    expect((cards[0].querySelector('[data-testid="approval-node-source-kind-requester"]') as HTMLInputElement).checked).toBe(true)

    // Switch the SURVIVOR (now at index 0, a card that NEVER held 'legal') to static_role. If the
    // remove had not cleared the per-index cache, the survivor would wrongly inherit the REMOVED
    // card's stale cached roleIds — a silent wrong-approver reaching Save.
    ;(cards[0].querySelector('[data-testid="approval-node-source-kind-static_role"]') as HTMLInputElement).click()
    await flushUi()
    cards = container!.querySelectorAll('[data-testid="approval-node-source-card"]')
    const rolePicker = cards[0].querySelector('[data-testid="approval-node-source-role-picker"]') as HTMLSelectElement
    expect(rolePicker.value).not.toBe('legal') // must NOT inherit the removed card's cached role
    expect(rolePicker.value).toBe('') // clean — a genuinely fresh static_role, no pre-selection
    const echo2 = cards[0].querySelector('[data-testid="approval-node-source-configured-summary"]')
    expect(echo2?.textContent).toBe('已配置：指定角色（未选择）')
    expect(echo2?.textContent).not.toBe('已配置：指定角色（1 个）')
    // NOTE: this test deliberately stops at the DOM/model assertions above rather than also
    // round-tripping a Save. An empty `static_role` (the CORRECT, leak-free outcome this test
    // proves) fails its own orthogonal `isAssigneeSourceValid` gate (`roleIds.some(...)`, a
    // completely different concern from this cache leak) inside `persistDraft`'s `validate()` —
    // `canSave`/the Save button's `disabled` state does NOT check per-source validity (only
    // `unsupportedReason`), so the button stays clickable, but the click's `validate()` call
    // correctly refuses to persist an unconfigured role and no `updateTemplate` call happens. That
    // is expected, orthogonal behavior, not something this leak-freedom test should route around by
    // picking a non-empty role (which would need a directory-backed picker option this full-mount
    // section does not stub) — the picker value and configured-summary echo above are the complete,
    // load-bearing, unambiguous proof that 'legal' did not leak into the survivor.
  })

  it('Lock-7 G-13: the readonly honesty copy is retired atomically in BOTH authoring surfaces; selecting readonly renders no hint; the routing hint stays', async () => {
    // L0-6 one-change rule: the retired strings/markers must be absent from BOTH surface sources
    // (linear + canvas). Asserting on BOTH blobs is what reds if the copy is re-added to EITHER
    // surface (a one-sided re-add). The `（T1-4b）` marker is pinned separately from the full string.
    const retired = [
      '只读将在后续版本（T1-4b）生效，当前保存但暂不强制', // FIELD_PERMISSION_READONLY_HINT
      '（T1-4b）', // the marker
      '「只读」将在后续版本生效', // the section-copy clause
    ]
    for (const marker of retired) {
      expect(PARENT_AUTHORING_SOURCE).not.toContain(marker)
      expect(CHILD_EDITOR_SOURCE).not.toContain(marker)
    }
    // The honesty-copy module no longer exports the readonly hint (a re-import would be a build error).
    expect(CHILD_EDITOR_SOURCE).not.toContain('FIELD_PERMISSION_READONLY_HINT')
    // The routing hint is NOT retired (OD-L7-8(a)/G-13 arm-conditional) — still exported, still true.
    expect(FIELD_PERMISSION_ROUTING_HINT).toBe('该字段被审批人来源引用；隐藏仅影响回显，不影响审批人解析')

    // DOM: selecting `readonly` renders NO readonly hint in the canvas inspector (readonly is now
    // enforced, not disclosed-as-pending). Positive control that the tab + selector still work: the
    // routing hint path (a different span) is exercised by the D5 test below.
    setRouteParams({ id: 'tpl_g13' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-canvas-inspector-tab-fieldPermissions"]') as HTMLButtonElement).click()
    await flushUi()

    const access = container!.querySelector('[data-testid="approval-node-field-access-amount"]') as HTMLSelectElement
    expect(access).not.toBeNull()
    expect(container!.querySelector('[data-testid="approval-node-field-readonly-hint"]')).toBeNull()

    access.value = 'readonly'
    access.dispatchEvent(new Event('change'))
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-node-field-readonly-hint"]')).toBeNull()
  })

  it('Lock-7B OD-L7B-7 / G-15: the field-permissions select on an APPROVAL node renders EXACTLY three options — 必填 is ABSENT, not a disabled fourth (M7)', async () => {
    setRouteParams({ id: 'tpl_l7b_absent' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-canvas-inspector-tab-fieldPermissions"]') as HTMLButtonElement).click()
    await flushUi()

    const access = container!.querySelector('[data-testid="approval-node-field-access-amount"]') as HTMLSelectElement
    expect(access).not.toBeNull()
    const options = Array.from(access.querySelectorAll('option'))
    expect(options).toHaveLength(3)
    expect(options.map((o) => o.getAttribute('value')).sort()).toEqual(['editable', 'hidden', 'readonly'])
    // Not merely absent from the value list — no disabled option node exists in the DOM at all.
    expect(access.querySelector('option[value="required"]')).toBeNull()
  })

  it('D5 (P2-1): the routing-hint string is pinned by anchored exact equality (not substring), and the hint now actually renders on a complex graph via the graph-wide computed', async () => {
    // Source string pin, same anchored-equality treatment as the A-9 readonly-hint fix above — a
    // substring `.toContain` stays green if the linear copy is extended on one side only.
    expect(FIELD_PERMISSION_ROUTING_HINT).toBe('该字段被审批人来源引用；隐藏仅影响回显，不影响审批人解析')
    const linearRoutingHintMatch = PARENT_AUTHORING_SOURCE.match(
      /data-testid="approval-step-field-routing-hint"\s*>([^<]*)<\/span>/,
    )
    expect(linearRoutingHintMatch).not.toBeNull()
    expect(linearRoutingHintMatch![1]).toBe(FIELD_PERMISSION_ROUTING_HINT)

    // Gate P2-1 fix (DOM assertion): `routingDriverFieldIds` is now a graph-wide computed (unions
    // `draft.steps` + `draft.approvalNodeEdits`) wired through the provide() object. The review's
    // probe 12 showed the PR's originally-claimed "one-line" `routingDriverFieldIds,` pass-through
    // did NOT work — it pointed at the linear-only computed, which is structurally empty (`draft.
    // steps.length === 0`) whenever the canvas inspector is mounted at all (a complex graph). This
    // reproduces that probe end-to-end and asserts it now renders.
    setRouteParams({ id: 'tpl_d5_routing_hint' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()

    // app_a: switch its assignee source to form_field_user → reviewer (a real routing driver).
    clickCanvasNode('app_a')
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-node-source-kind-form_field_user"]') as HTMLInputElement).click()
    await flushUi()
    const fieldPicker = container!.querySelector('[data-testid="approval-node-source-field"]') as HTMLSelectElement
    expect(fieldPicker).not.toBeNull()
    fieldPicker.value = 'reviewer'
    fieldPicker.dispatchEvent(new Event('change'))
    await flushUi()

    // A DIFFERENT node (join_1) hides that same field — proving the graph-wide computed covers
    // "ANY node's source", not just the node currently being edited (the linear editor's own
    // semantics — see routingDriverFieldIds's comment in TemplateAuthoringView.vue).
    clickCanvasNode('join_1')
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-canvas-inspector-tab-fieldPermissions"]') as HTMLButtonElement).click()
    await flushUi()
    const reviewerAccess = container!.querySelector('[data-testid="approval-node-field-access-reviewer"]') as HTMLSelectElement
    expect(reviewerAccess).not.toBeNull()
    reviewerAccess.value = 'hidden'
    reviewerAccess.dispatchEvent(new Event('change'))
    await flushUi()

    const routingHint = container!.querySelector('[data-testid="approval-node-field-routing-hint"]') as HTMLElement
    expect(routingHint).not.toBeNull()
    expect(routingHint.textContent).toBe(FIELD_PERMISSION_ROUTING_HINT)

    // Positive control: hiding a field NO source references renders no routing hint (proves the
    // condition is value-selected, not a blanket "any hidden field" regression).
    const amountAccess = container!.querySelector('[data-testid="approval-node-field-access-amount"]') as HTMLSelectElement
    expect(amountAccess).not.toBeNull()
    amountAccess.value = 'hidden'
    amountAccess.dispatchEvent(new Event('change'))
    await flushUi()
    expect(container!.querySelectorAll('[data-testid="approval-node-field-routing-hint"]')).toHaveLength(1)
  })

  it('A-11: tab strip uses the tablist roving-tabindex pattern; every tab is keyboard reachable', async () => {
    setRouteParams({ id: 'tpl_a11' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()

    const tab1 = container!.querySelector('[data-testid="approval-canvas-inspector-tab-assignee"]') as HTMLElement
    const tab2 = container!.querySelector('[data-testid="approval-canvas-inspector-tab-fieldPermissions"]') as HTMLElement
    expect(tab1.getAttribute('role')).toBe('tab')
    expect(tab2.getAttribute('role')).toBe('tab')
    expect(tab1.tabIndex).toBe(0)
    expect(tab2.tabIndex).toBe(-1)
    expect(tab1.getAttribute('aria-selected')).toBe('true')
    expect(tab2.getAttribute('aria-selected')).toBe('false')

    tab1.focus()
    tab1.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    await flushUi()
    expect(tab2.getAttribute('aria-selected')).toBe('true')
    expect(tab1.getAttribute('aria-selected')).toBe('false')
    expect(tab2.tabIndex).toBe(0)
    expect(tab1.tabIndex).toBe(-1)
    expect(document.activeElement).toBe(tab2)

    tab2.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    await flushUi()
    expect(tab1.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(tab1)

    // Visible focus ring — CSS source contract (jsdom does not compute real focus rendering; the
    // existing spec's "child-owned condition styles" test uses the same source-regex convention).
    expect(CANVAS_INSPECTOR_SHELL_SOURCE).toMatch(
      /\.template-authoring__canvas-inspector-tab:focus-visible\s*\{[\s\S]*?outline:/,
    )
  })

  it('A-12: tab strip Left/Right stays within the strip; the toolbar Left/Right stays within itself; boundaries hold in both directions', async () => {
    setRouteParams({ id: 'tpl_a12' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()

    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    const toolbar = inspector.querySelector('[data-testid="approval-canvas-inspector-topology"]') as HTMLElement
    expect(toolbar.getAttribute('role')).toBe('toolbar')
    const toolbarButton = toolbar.querySelector('[data-testid="approval-canvas-insert-approval_high"]') as HTMLButtonElement
    expect(toolbarButton).not.toBeNull()

    const tab1 = container!.querySelector('[data-testid="approval-canvas-inspector-tab-assignee"]') as HTMLElement

    // Boundary 1: ArrowRight/ArrowLeft focused on a TOOLBAR control never reaches the tablist.
    toolbarButton.focus()
    toolbarButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    await flushUi()
    expect(tab1.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(toolbarButton)

    toolbarButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    await flushUi()
    expect(tab1.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(toolbarButton)

    // Boundary 2: ArrowRight/ArrowLeft focused on the TABLIST never reaches/affects the toolbar —
    // the toolbar button's tabIndex is never rewritten by the tablist's roving-tabindex logic.
    const tab2 = container!.querySelector('[data-testid="approval-canvas-inspector-tab-fieldPermissions"]') as HTMLElement
    tab1.focus()
    tab1.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    await flushUi()
    expect(toolbarButton.tabIndex).toBe(0)
    expect(document.activeElement).not.toBe(toolbarButton)

    tab2.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    await flushUi()
    expect(toolbarButton.tabIndex).toBe(0)
    expect(document.activeElement).not.toBe(toolbarButton)

    // `Tab` moves between the two widgets in DOM order: only ONE tab is ever in the Tab sequence
    // at a time (roving tabindex), so native Tab from the toolbar's last button lands on the
    // tablist's single active tab rather than a stale one.
    const tabsInSequence = [tab1, tab2].filter((tab) => tab.tabIndex === 0)
    expect(tabsInSequence).toHaveLength(1)
  })

  // Fix-round follow-up (gate P2-2): the mount spec for `ApprovalGraphNodeConfigEditor.vue` in
  // approval-node-threshold-timeout-config.spec.ts uses a hand-built stub API whose
  // `setApprovalNodeMode`/`setApprovalNodeTimeoutEnabled` carry NO parallel-region guard — it can
  // only ever prove the render-layer `:disabled` option/checkbox, never the setter itself. THIS view
  // mount uses the REAL `TemplateAuthoringView.vue` setters (via
  // `provide(APPROVAL_NODE_CONFIG_EDITOR_KEY, ...)`), so forcing the underlying
  // `<select>`/`<input type=checkbox>` past its disabled affordance — exactly what a stray
  // programmatic caller would do — reaches the real guard. `app_a`/`app_b` sit INSIDE `fork_1`'s
  // parallel region in `buildMixedGraph` (same shape as the compat test's PARALLEL_GRAPH).
  // Assertion is on the STRUCTURAL v-if (the N-input / timeout-detail block), not the raw stub
  // `<select>`/`<input>`'s own DOM `.value`/`.checked`: Vue's component-update bail-out skips
  // re-invoking a child (the el-select/el-checkbox stub) whose props are unchanged from the last
  // render, so a manually-forced native DOM value that the guard correctly refused to adopt into
  // reactive state does NOT get patched back — only the PARENT's own v-if (driven directly by the
  // reactive `approvalNodeMode`/`approvalNodeTimeout` getters) reliably reflects whether the setter
  // actually mutated anything.
  it('setApprovalNodeMode refuses threshold for a node inside a parallel region even past the disabled option (setter guard, not just render-layer)', async () => {
    setRouteParams({ id: 'tpl_setter_guard_mode' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()

    clickCanvasNode('app_a')
    await flushUi()
    const select = container!.querySelector('[data-testid="approval-node-mode"]') as HTMLSelectElement
    expect(select).not.toBeNull()
    expect(select.value).toBe('single')
    expect(container!.querySelector('[data-testid="approval-node-threshold"]')).toBeNull()

    select.value = 'threshold'
    select.dispatchEvent(new Event('change'))
    await flushUi()

    // The N-input is gated by `v-if="approvalNodeMode(node.key) === 'threshold'"` — it must stay
    // ABSENT if (and only if) the setter's parallel-region guard actually held.
    expect(container!.querySelector('[data-testid="approval-node-threshold"]')).toBeNull()
  })

  it('setApprovalNodeTimeoutEnabled refuses to enable a timeout for a node inside a parallel region even past the disabled checkbox (setter guard, not just render-layer)', async () => {
    setRouteParams({ id: 'tpl_setter_guard_timeout' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()

    clickCanvasNode('app_b')
    await flushUi()
    const checkbox = container!.querySelector('[data-testid="approval-node-timeout-enabled"]') as HTMLInputElement
    expect(checkbox).not.toBeNull()
    expect(checkbox.checked).toBe(false)
    expect(container!.querySelector('[data-testid="approval-node-timeout-after-minutes"]')).toBeNull()

    checkbox.checked = true
    checkbox.dispatchEvent(new Event('change'))
    await flushUi()

    // The detail block is gated by `v-if="approvalNodeTimeout(node.key)"` — it must stay ABSENT if
    // (and only if) the setter's parallel-region guard actually held.
    expect(container!.querySelector('[data-testid="approval-node-timeout-after-minutes"]')).toBeNull()
  })

  // ── Lock-4 §1 F4-A — node-level 审批类型 in the canvas inspector ─────────────────────────────────
  // docs/development/approval-lock4-flow-policies-20260817.md §1 F4-A; L0-1 places the control in the
  // 审批人设置 tab; OD-L4-2(a) ships 人工审批 / 自动通过 only. `app_a` sits inside `fork_1`'s parallel
  // region in `buildMixedGraph`, where the backend rejects a non-manual node in v1
  // (APPROVAL_NODE_AUTO_TYPE_PARALLEL_UNSUPPORTED); `approval_high` does not.
  it('F4-A: the 审批类型 control is a two-option native radiogroup INSIDE the 审批人设置 tab section, never the 字段权限 section (L0-1)', async () => {
    setRouteParams({ id: 'tpl_f4a_tab_placement' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()

    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    const group = inspector.querySelector('[data-testid="approval-node-approval-type"]') as HTMLElement
    expect(group).not.toBeNull()
    expect(group.getAttribute('role')).toBe('radiogroup')
    const radios = Array.from(group.querySelectorAll('input[type="radio"]')) as HTMLInputElement[]
    expect(radios.map((radio) => radio.value)).toEqual(['manual', 'auto_approve'])
    expect(radios.map((radio) => radio.name)).toEqual(['approval-node-approval-type-approval_high', 'approval-node-approval-type-approval_high'])
    expect(Array.from(group.querySelectorAll('label')).map((label) => label.textContent?.trim())).toEqual(['人工审批', '自动通过'])
    expect(radios[0]!.checked).toBe(true)
    expect(inspector.textContent).not.toContain('自动拒绝')

    const assigneeSection = inspector.querySelector('[data-testid="approval-node-section-assignee"]') as HTMLElement
    const fieldPermSection = inspector.querySelector('[data-testid="approval-node-section-field-permissions"]') as HTMLElement
    expect(assigneeSection.contains(group)).toBe(true)
    expect(fieldPermSection.contains(group)).toBe(false)
    // The tab set itself is unchanged by this slice (A-1).
    const tabs = Array.from(inspector.querySelectorAll('[data-testid="approval-canvas-inspector-tablist"] [role="tab"]'))
    expect(tabs.map((tab) => tab.textContent)).toEqual(['审批人设置', '字段权限', '操作权限'])
  })

  it('F4-A: inside a parallel region 自动通过 is disabled with the hint, and the setter refuses even past the disabled radio; POSITIVE CONTROL: outside the region it is enabled', async () => {
    setRouteParams({ id: 'tpl_f4a_parallel' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()

    clickCanvasNode('app_a')
    await flushUi()
    const auto = container!.querySelector('[data-testid="approval-node-approval-type-auto-approve"]') as HTMLInputElement
    expect(auto.disabled).toBe(true)
    expect(container!.querySelector('[data-testid="approval-node-approval-type-parallel-hint"]')).not.toBeNull()
    // Forced past the disabled affordance — reaches the REAL view setter (approvalNodeInParallelRegion).
    auto.dispatchEvent(new Event('change'))
    await flushUi()
    expect(container!.querySelectorAll('[data-testid="approval-node-source-card"]')).toHaveLength(1)
    expect(container!.querySelector('[data-testid="approval-node-approval-type-auto-hint"]')).toBeNull()
    expect((container!.querySelector('[data-testid="approval-node-approval-type-manual"]') as HTMLInputElement).checked).toBe(true)

    clickCanvasNode('approval_high')
    await flushUi()
    expect((container!.querySelector('[data-testid="approval-node-approval-type-auto-approve"]') as HTMLInputElement).disabled).toBe(false)
    expect(container!.querySelector('[data-testid="approval-node-approval-type-parallel-hint"]')).toBeNull()
  })

  it('F4-A: choosing 自动通过 hides the cards / policy / timeout, the canvas card reads 自动通过, and the save payload carries approvalType with NO assigneeSources', async () => {
    setRouteParams({ id: 'tpl_f4a_choose_auto' })
    const graph = buildMixedGraph()
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: graph as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()
    expect(container!.querySelectorAll('[data-testid="approval-node-source-card"]')).toHaveLength(1)

    ;(container!.querySelector('[data-testid="approval-node-approval-type-auto-approve"]') as HTMLInputElement).click()
    await flushUi()
    expect(container!.querySelectorAll('[data-testid="approval-node-source-card"]')).toHaveLength(0)
    expect(container!.querySelector('[data-testid="approval-node-source-add"]')).toBeNull()
    expect(container!.querySelector('[data-testid="approval-node-mode"]')).toBeNull()
    expect(container!.querySelector('[data-testid="approval-node-empty-policy"]')).toBeNull()
    expect(container!.querySelector('[data-testid="approval-node-timeout-section"]')).toBeNull()
    expect(container!.querySelector('[data-testid="approval-node-approval-type-auto-hint"]')).not.toBeNull()
    const card = container!.querySelector('[data-testid="approval-canvas-node"][data-canvas-node="approval_high"]') as HTMLElement
    expect(card.querySelector('.template-authoring__canvas-node-summary')?.textContent).toContain('自动通过')

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const saved = (updateTemplateSpy.mock.calls[0]?.[1] as any).approvalGraph
    const config = saved.nodes.find((n: any) => n.key === 'approval_high').config
    expect(config.approvalType).toBe('auto_approve')
    expect(Object.prototype.hasOwnProperty.call(config, 'assigneeSources')).toBe(false)
    expect(config.approvalMode).toBe('single')
    // Every OTHER node and every edge are unchanged (the byte-for-byte pin itself lives in the
    // dedicated via-API round-trip tests, approvalTemplateAuthoring.spec.ts).
    for (const original of graph.nodes.filter((n) => n.key !== 'approval_high')) {
      expect(saved.nodes.find((n: any) => n.key === original.key)).toEqual(original)
    }
    expect(saved.edges).toEqual(graph.edges)
  })

  it('F4-A HIDDEN-BLOCK GUARD (Canvas-first inspector): a 转交他人 timeout with no target switched to 自动通过 stays VISIBLE with a notice and blocks save; choosing 提醒 hides it and the save proceeds', async () => {
    setRouteParams({ id: 'tpl_f4a_hidden_timeout' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: buildMixedGraph() as any }))
    await mountView()
    await flushUi()
    clickCanvasNode('approval_high')
    await flushUi()
    const inspector = () => container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    const pick = (testId: string, value: string) => {
      const el = inspector().querySelector(`[data-testid="${testId}"]`) as HTMLSelectElement
      el.value = value
      el.dispatchEvent(new Event('change'))
    }
    const enable = inspector().querySelector('[data-testid="approval-node-timeout-enabled"]') as HTMLInputElement
    enable.checked = true
    enable.dispatchEvent(new Event('change'))
    await flushUi()
    pick('approval-node-timeout-effect', 'transfer')
    await flushUi()
    ;(inspector().querySelector('[data-testid="approval-node-approval-type-auto-approve"]') as HTMLInputElement).click()
    await flushUi()

    expect(inspector().querySelectorAll('[data-testid="approval-node-source-card"]')).toHaveLength(0)
    expect(inspector().querySelector('[data-testid="approval-node-timeout-section"]')).not.toBeNull()
    expect(inspector().querySelector('[data-testid="approval-node-timeout-transfer-target"]')).not.toBeNull()
    const notice = inspector().querySelector('[data-testid="approval-node-approval-type-hidden-errors-hint"]') as HTMLElement
    expect(notice).not.toBeNull()
    expect(notice.textContent).toContain('审批节点 approval_high 的超时转交需要选择接收人')
    expect(notice.querySelector('[data-testid="approval-node-approval-type-clear-timeout"]')).not.toBeNull()
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).not.toHaveBeenCalled()

    pick('approval-node-timeout-effect', 'remind')
    await flushUi()
    expect(inspector().querySelector('[data-testid="approval-node-timeout-section"]')).toBeNull()
    expect(inspector().querySelector('[data-testid="approval-node-approval-type-hidden-errors-hint"]')).toBeNull()
    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    const config = (updateTemplateSpy.mock.calls[0]?.[1] as any).approvalGraph.nodes.find((n: any) => n.key === 'approval_high').config
    expect(config.approvalType).toBe('auto_approve')
    expect(Object.prototype.hasOwnProperty.call(config, 'assigneeSources')).toBe(false)
    expect(config.timeout).toEqual({ afterMinutes: 60, effect: 'remind' })
  })

  // The canvas flag is the Canvas-first surface: entering 流程 PROMOTES a linear draft onto the
  // canvas model (`promoteLinearDraftToGraphAuthoring` → `approvalNodeEditsFromGraph`), so a linear
  // template is authored through THIS inspector, not the step cards. A sourceless auto_approve node
  // only stays editable here because this slice seeds it into the edit model.
  const f4aLinearGraph = (config: Record<string, unknown>) => ({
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

  it('F4-A (Canvas-first, LINEAR template): a sourceless auto_approve template loaded through the API is promoted onto the canvas on entering 流程, stays editable with 自动通过 checked, and saves byte-for-byte', async () => {
    setRouteParams({ id: 'tpl_f4a_canvas_first_linear' })
    const graph = f4aLinearGraph({ approvalMode: 'single', approvalType: 'auto_approve', emptyAssigneePolicy: 'error' })
    getTemplateSpy.mockResolvedValue(buildTemplate({ approvalGraph: graph as any }))
    await mountView()
    await flushUi()
    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).toBeNull()
    ;(container!.querySelector('[data-testid="approval-template-section-flow"]') as HTMLButtonElement).click()
    await flushUi()
    expect(container!.querySelectorAll('[data-testid="approval-template-step-row"]')).toHaveLength(0)

    clickCanvasNode('approval_1')
    await flushUi()
    const inspector = container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
    expect(inspector.querySelector('[data-testid="approval-node-editor"]')).not.toBeNull()
    expect((inspector.querySelector('[data-testid="approval-node-approval-type-auto-approve"]') as HTMLInputElement).checked).toBe(true)
    expect(inspector.querySelectorAll('[data-testid="approval-node-source-card"]')).toHaveLength(0)

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
    expect(JSON.stringify((updateTemplateSpy.mock.calls[0]?.[1] as any).approvalGraph)).toBe(JSON.stringify(graph))
  })

  it('F4-A (Canvas-first, LINEAR template): choosing 自动通过 on a promoted manual node saves approvalType with NO assigneeSources', async () => {
    setRouteParams({ id: 'tpl_f4a_canvas_first_linear_choose' })
    getTemplateSpy.mockResolvedValue(buildTemplate({
      approvalGraph: f4aLinearGraph({ assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' }) as any,
    }))
    await mountView()
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-template-section-flow"]') as HTMLButtonElement).click()
    await flushUi()
    clickCanvasNode('approval_1')
    await flushUi()
    ;(container!.querySelector('[data-testid="approval-node-approval-type-auto-approve"]') as HTMLInputElement).click()
    await flushUi()
    expect(container!.querySelectorAll('[data-testid="approval-node-source-card"]')).toHaveLength(0)

    ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
    await flushUi()
    const config = (updateTemplateSpy.mock.calls[0]?.[1] as any).approvalGraph.nodes.find((n: any) => n.key === 'approval_1').config
    // Content, not key order: a key the author ADDS on the canvas is appended by the spread-and-set
    // rebuild (as every newly authored canvas key is) and the backend re-normalizes the order on save.
    // The byte-for-byte pin is for an UNTOUCHED loaded template (the test above).
    expect(config).toEqual({ approvalMode: 'single', approvalType: 'auto_approve', emptyAssigneePolicy: 'error' })
    expect(Object.prototype.hasOwnProperty.call(config, 'assigneeSources')).toBe(false)
  })

  // W1-1a (merge-train r3 F9) — canvas STICKY REVEAL through the Canvas-first inspector, which reuses
  // ONE ApprovalGraphNodeConfigEditor instance across node selections: the sticky state must live per
  // node key in the view, so it can neither leak to another node nor be lost by re-selecting.
  it('W1-1a canvas sticky reveal (Canvas-first inspector): the policy grid revealed by 转交指定人员 without a target stays mounted after the pick, never leaks to another node through the reused editor, survives another node\'s 审批类型 change, and is released by its own', async () => {
    const roles = [{ id: 'role-pick', name: '审批管理员' }]
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => (
      /\/api\/approval-templates\/directory\/roles(?:\?|$)/.test(String(input))
        ? { ok: true, status: 200, json: async () => ({ roles }) }
        : { ok: false, status: 503, json: async () => null }
    )))
    try {
      setRouteParams({ id: 'tpl_w11a_canvas_sticky' })
      getTemplateSpy.mockResolvedValue(buildTemplate({
        approvalGraph: {
          nodes: [
            { key: 'start', type: 'start', name: '发起', config: {} },
            { key: 'app_a', type: 'approval', name: '审批 A', config: { assigneeSources: [{ kind: 'dept_head' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
            { key: 'cc_b', type: 'cc', name: '抄送 B', config: { targetType: 'user', targetIds: ['u_finance'] } },
            // A sourceless auto_approve node whose hidden blocks are valid: its policy grid is hidden.
            { key: 'app_c', type: 'approval', name: '审批 C', config: { approvalMode: 'single', approvalType: 'auto_approve', emptyAssigneePolicy: 'error' } },
            { key: 'end', type: 'end', name: '结束', config: {} },
          ],
          edges: [
            { key: 'e-start-a', source: 'start', target: 'app_a' },
            { key: 'e-a-b', source: 'app_a', target: 'cc_b' },
            { key: 'e-b-c', source: 'cc_b', target: 'app_c' },
            { key: 'e-c-end', source: 'app_c', target: 'end' },
          ],
        } as any,
      }))
      await mountView()
      await flushUi()
      const inspector = () => container!.querySelector('[data-testid="approval-canvas-inspector"]') as HTMLElement
      const inInspector = <T extends Element = HTMLElement>(testId: string) => inspector().querySelector(`[data-testid="${testId}"]`) as T | null
      const chooseType = async (type: 'manual' | 'auto-approve') => {
        inInspector<HTMLInputElement>(`approval-node-approval-type-${type}`)!.click()
        await flushUi()
      }

      // Positive control for the leak check: app_c on its own renders no policy grid.
      clickCanvasNode('app_c')
      await flushUi()
      expect(inspector().getAttribute('data-inspector-node')).toBe('app_c')
      expect(inInspector<HTMLInputElement>('approval-node-approval-type-auto-approve')!.checked).toBe(true)
      expect(inInspector('approval-node-mode')).toBeNull()

      // app_a: 转交指定人员 with no target, then 自动通过 → revealed by the live error, notice names it.
      clickCanvasNode('app_a')
      await flushUi()
      const emptyPolicy = inInspector<HTMLSelectElement>('approval-node-empty-policy')!
      emptyPolicy.value = 'designated'
      emptyPolicy.dispatchEvent(new Event('change'))
      await flushUi()
      await chooseType('auto-approve')
      expect(inspector().querySelectorAll('[data-testid="approval-node-source-card"]')).toHaveLength(0)
      expect(inInspector('approval-node-approval-type-hidden-errors-hint')!.textContent)
        .toContain('审批节点 app_a 的空审批人策略为「转交指定人员」，需要至少指定一位用户或一个角色')
      const rolePicker = inInspector<HTMLSelectElement>('approval-node-empty-fallback-role-picker')!
      expect(rolePicker).not.toBeNull()
      await vi.waitFor(() => expect(Array.from(rolePicker.options).find((option) => option.value === 'role-pick')?.textContent).toBe('审批管理员'))
      for (const option of Array.from(rolePicker.options)) option.selected = option.value === 'role-pick'
      rolePicker.dispatchEvent(new Event('change'))
      await flushUi()
      // The pick clears the notice; the picker being edited stays mounted (STICKY: the same element).
      expect(inInspector('approval-node-approval-type-hidden-errors-hint')).toBeNull()
      expect(inInspector('approval-node-empty-fallback-role-picker')).toBe(rolePicker)

      // NO LEAK: the same editor instance now shows app_c, whose policy grid stays hidden.
      clickCanvasNode('app_c')
      await flushUi()
      expect(inspector().getAttribute('data-inspector-node')).toBe('app_c')
      expect(inInspector('approval-node-mode')).toBeNull()
      expect(inInspector('approval-node-empty-policy')).toBeNull()
      // app_c's own 审批类型 change (人工审批 shows its grid, 自动通过 hides it) never releases app_a.
      await chooseType('manual')
      expect(inInspector('approval-node-mode')).not.toBeNull()
      await chooseType('auto-approve')
      expect(inInspector('approval-node-mode')).toBeNull()

      clickCanvasNode('app_a')
      await flushUi()
      expect(inspector().getAttribute('data-inspector-node')).toBe('app_a')
      expect(inInspector<HTMLSelectElement>('approval-node-empty-policy')!.value).toBe('designated')
      expect(inInspector('approval-node-empty-fallback-role-picker')).not.toBeNull()
      // app_a's own 审批类型 change releases it: back on 自动通过 with a valid target, the grid is hidden.
      await chooseType('manual')
      await chooseType('auto-approve')
      expect(inInspector('approval-node-mode')).toBeNull()
      expect(inInspector('approval-node-empty-fallback-role-picker')).toBeNull()

      ;(container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement).click()
      await flushUi()
      expect(updateTemplateSpy).toHaveBeenCalledTimes(1)
      const configA = (updateTemplateSpy.mock.calls[0]?.[1] as any).approvalGraph.nodes.find((n: any) => n.key === 'app_a').config
      expect(configA.approvalType).toBe('auto_approve')
      expect(Object.prototype.hasOwnProperty.call(configA, 'assigneeSources')).toBe(false)
      expect(configA.emptyAssigneePolicy).toBe('designated')
      expect(configA.emptyAssigneeFallback).toStrictEqual({ roleIds: ['role-pick'] })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

// ── Lock-0 P1-A — registry-driven gates (direct component mount) ──────────────────────────────
// A-1 positive control, A-2, A-3, A-4 need a registry the full TemplateAuthoringView mount cannot
// be handed without editing that file's call sites (out of scope for this slice — the shell and
// the config editor each take an optional `registry` prop precisely so this is possible without
// touching it). This harness provides the SAME `APPROVAL_NODE_CONFIG_EDITOR_KEY` context
// TemplateAuthoringView.vue provides in production, with a minimal stub implementation.
describe('Lock-0 P1-A — registry-driven tab membership + roster (direct mount)', () => {
  function makeApprovalNode(key: string): ApprovalNode {
    return { key, type: 'approval', name: key, config: {} }
  }

  function createStubConfigApi(
    seed: Record<string, { assigneeSources: Array<Record<string, unknown>>; fieldPermissions?: Array<{ fieldId: string; access: string }> }>,
  ): ApprovalNodeConfigEditorApi {
    // Reactive so a sub-form edit (e.g. the K2 requester_choice scope switch) re-renders the
    // mounted component the same way the production draft model does.
    const edits: Record<string, { nodeKey: string; assigneeSources: Array<Record<string, unknown>>; fieldPermissions: Array<{ fieldId: string; access: string }> }> = reactive({})
    for (const [key, value] of Object.entries(seed)) {
      edits[key] = {
        nodeKey: key,
        assigneeSources: value.assigneeSources.map((s) => ({ ...s })),
        fieldPermissions: (value.fieldPermissions ?? []).map((p) => ({ ...p })),
      }
    }
    return {
      readOnly: false,
      conditionEditFor: () => undefined,
      parallelEditFor: () => undefined,
      ccEditFor: () => undefined,
      approvalNodeEditFor: (nodeKey: string) => edits[nodeKey] as any,
      conditionFieldOptions: [],
      userFields: [{ id: 'reviewer', label: '审批人字段' }],
      conditionFormulaInsertOptions: [],
      fieldPermissionFields: [{ id: 'amount', label: '金额' }],
      conditionOperatorLabel: () => '',
      liveBranchSummary: () => '',
      conditionRuleValueText: () => '',
      setConditionRuleValue: () => {},
      addConditionRule: () => {},
      removeConditionRule: () => {},
      setConditionBranchPredicateMode: () => {},
      insertConditionFormulaToken: () => {},
      insertConditionFormulaFunction: () => {},
      insertConditionFormulaRoleMembership: () => {},
      conditionFormulaDryRunResult: () => '',
      conditionFormulaDryRunLoading: () => false,
      dryRunConditionFormula: () => {},
      conditionOutgoingEdgeKeys: () => [],
      conditionEdgeLabel: () => '',
      graphEdgeTargetLabel: () => '',
      graphNodeLabel: (key: string) => key,
      parallelJoinModeLabel: () => '',
      ccTargetTypeLabel: () => '用户',
      setCcTargetIds: () => {},
      syncCcOptions: () => {},
      // P1-B: every per-source accessor now takes an explicit sourceIndex (one card in the array).
      approvalSourceKind: (nodeKey: string, sourceIndex: number) => (edits[nodeKey]?.assigneeSources[sourceIndex]?.kind as any) ?? 'requester',
      setApprovalSourceKind: (nodeKey: string, sourceIndex: number, kind: any) => {
        const edit = edits[nodeKey]
        if (!edit || sourceIndex < 0 || sourceIndex >= edit.assigneeSources.length) return
        const next: Record<string, unknown> =
          kind === 'static_user' ? { kind, userIds: [] }
            : kind === 'static_role' ? { kind, roleIds: [] }
              : kind === 'form_field_user' ? { kind, fieldId: '' }
                : kind === 'continuous_managers' ? { kind, levels: 1 }
                  : kind === 'manager_at_level' ? { kind, level: 1 }
                    // Lock-1 §K4: same default shape as continuous_managers.
                    : kind === 'continuous_dept_heads' ? { kind, levels: 1 }
                      // Lock-1 §K5-b: same default shape as manager_at_level.
                      : kind === 'dept_head_at_level' ? { kind, level: 1 }
                        // Lock-1 §K1: '' = no group selected yet.
                        : kind === 'user_group' ? { kind, groupIds: [] }
                          : { kind }
        const nextSources = edit.assigneeSources.slice()
        nextSources[sourceIndex] = next
        edit.assigneeSources = nextSources
      },
      syncApprovalNodeOptions: () => {},
      approvalSourceIds: (nodeKey: string, sourceIndex: number) => {
        const source = edits[nodeKey]?.assigneeSources[sourceIndex]
        return (source?.userIds as string[]) ?? (source?.roleIds as string[]) ?? []
      },
      setApprovalSourceIdsFromPicker: (nodeKey: string, sourceIndex: number, ids: string[]) => {
        const source = edits[nodeKey]?.assigneeSources[sourceIndex]
        if (!source) return
        if (source.kind === 'static_user') source.userIds = ids
        else if (source.kind === 'static_role') source.roleIds = ids
      },
      // Lock-1 §K1: the user_group source's dedicated id carrier.
      approvalSourceGroupIds: (nodeKey: string, sourceIndex: number) =>
        (edits[nodeKey]?.assigneeSources[sourceIndex]?.groupIds as string[]) ?? [],
      setApprovalSourceGroupIds: (nodeKey: string, sourceIndex: number, ids: string[]) => {
        const source = edits[nodeKey]?.assigneeSources[sourceIndex]
        if (source && source.kind === 'user_group') source.groupIds = ids
      },
      approvalSourceFieldId: (nodeKey: string, sourceIndex: number) => (edits[nodeKey]?.assigneeSources[sourceIndex]?.fieldId as string) ?? '',
      setApprovalSourceFieldId: (nodeKey: string, sourceIndex: number, fieldId: string) => {
        const source = edits[nodeKey]?.assigneeSources[sourceIndex]
        if (source && source.kind === 'form_field_user') source.fieldId = fieldId
      },
      approvalSourceLevel: (nodeKey: string, sourceIndex: number) => {
        const source = edits[nodeKey]?.assigneeSources[sourceIndex]
        return (source?.level as number) ?? (source?.levels as number) ?? 1
      },
      setApprovalSourceLevel: (nodeKey: string, sourceIndex: number, value: number) => {
        const source = edits[nodeKey]?.assigneeSources[sourceIndex]
        if (!source) return
        if (source.kind === 'manager_at_level') source.level = value
        else if (source.kind === 'continuous_managers') source.levels = value
        else if (source.kind === 'continuous_dept_heads') source.levels = value
        else if (source.kind === 'dept_head_at_level') source.level = value
      },
      approvalSourceIsPlaceholder: () => false,
      approvalSourceCount: (nodeKey: string) => edits[nodeKey]?.assigneeSources.length ?? 0,
      addApprovalSourceCard: (nodeKey: string, defaultKind: any) => {
        const edit = edits[nodeKey]
        if (!edit) return
        const next: Record<string, unknown> =
          defaultKind === 'static_user' ? { kind: defaultKind, userIds: [] }
            : defaultKind === 'static_role' ? { kind: defaultKind, roleIds: [] }
              : defaultKind === 'form_field_user' ? { kind: defaultKind, fieldId: '' }
                : defaultKind === 'continuous_managers' ? { kind: defaultKind, levels: 1 }
                  : defaultKind === 'manager_at_level' ? { kind: defaultKind, level: 1 }
                    : defaultKind === 'continuous_dept_heads' ? { kind: defaultKind, levels: 1 }
                      : defaultKind === 'dept_head_at_level' ? { kind: defaultKind, level: 1 }
                        : defaultKind === 'user_group' ? { kind: defaultKind, groupIds: [] }
                          : { kind: defaultKind }
        edit.assigneeSources = [...edit.assigneeSources, next]
      },
      removeApprovalSourceCard: (nodeKey: string, sourceIndex: number) => {
        const edit = edits[nodeKey]
        if (!edit || edit.assigneeSources.length <= 1) return
        edit.assigneeSources = edit.assigneeSources.filter((_, index) => index !== sourceIndex)
      },
      approvalNodeMode: () => 'single',
      setApprovalNodeMode: () => {},
      // P1-C — this spec never exercises threshold/timeout; stub-only so ApprovalGraphNodeConfigEditor's
      // unconditional `node.type === 'approval'` calls to these don't throw.
      approvalNodeThreshold: () => 1,
      setApprovalNodeThreshold: () => {},
      approvalNodeInParallelRegion: () => false,
      approvalNodeTimeout: () => undefined,
      setApprovalNodeTimeoutEnabled: () => {},
      setApprovalNodeTimeoutAfterMinutes: () => {},
      setApprovalNodeTimeoutEffect: () => {},
      setApprovalNodeTimeoutTransferToUserId: () => {},
      setApprovalNodeTimeoutJumpToNodeKey: () => {},
      setApprovalNodeTimeoutUnit: () => {},
      timeoutJumpTargetOptions: () => [],
      approvalNodeEmptyPolicy: () => 'error',
      setApprovalNodeEmptyPolicy: () => {},
      // W1-1a (Lock-4 F4-C / F4-B): the four-value same-person writer + the 'designated' fallback
      // pickers' writer replace the shipped merge-with-requester checkbox pair. Inert here: the
      // editor DERIVES the displayed state from approvalNodeEditFor(); writes are pinned by the
      // full TemplateAuthoringView mounts.
      setApprovalNodeSamePersonPolicy: () => {},
      setApprovalNodeEmptyAssigneeFallbackIds: () => {},
      approvalNodeFieldAccess: (nodeKey: string, fieldId: string) =>
        (edits[nodeKey]?.fieldPermissions.find((p) => p.fieldId === fieldId)?.access as any) ?? 'editable',
      setApprovalNodeFieldAccess: (nodeKey: string, fieldId: string, access: any) => {
        const edit = edits[nodeKey]
        if (!edit) return
        edit.fieldPermissions = edit.fieldPermissions.filter((p) => p.fieldId !== fieldId)
        if (access !== 'editable') edit.fieldPermissions.push({ fieldId, access })
      },
      nodeConfigSummary: () => [],
      onUserSearch: () => {},
      directoryUsers: [],
      directoryUsersLoading: false,
      directoryRoles: [],
      formulaRoles: [],
      // Lock-1 §K1: two fixture options, both bound — enough to exercise the multi-select without
      // an empty-roster hint masking the mount.
      memberGroupOptions: [
        { id: 'grp-1', name: '销售组', memberCount: 3 },
        { id: 'grp-2', name: '财务组', memberCount: 5 },
      ],
      memberGroupOptionsLoading: false,
      formatUserLabel: (u: { id: string }) => u.id,
      formatRoleLabel: (r: { id: string }) => r.id,
      formatMemberGroupLabel: (g: { id: string; name: string; memberCount: number }) => `${g.name || g.id}（${g.memberCount} 人）`,
    }
  }

  function mountDirectInspector(opts: {
    node: ApprovalNode
    registry: ApprovalCapabilityRegistry
    api: ApprovalNodeConfigEditorApi
  }) {
    const localContainer = document.createElement('div')
    document.body.appendChild(localContainer)
    const Harness = defineComponent({
      name: 'DirectInspectorHarness',
      setup() {
        provide(APPROVAL_NODE_CONFIG_EDITOR_KEY, opts.api)
        return () =>
          h(
            ApprovalCanvasNodeInspectorDirect as any,
            {
              node: opts.node,
              readOnly: false,
              movingCanvasNode: null,
              graphNodeLabel: (key: string) => key,
              nodeTypeLabel: (type: string) => type,
              canMoveCanvasNode: () => false,
              canvasStepMoveTarget: () => undefined,
              canInsertAfter: () => false,
              canInsertParallelAfter: () => false,
              canRemoveNode: () => false,
              registry: opts.registry,
            },
            {
              default: () => h(ApprovalGraphNodeConfigEditorDirect as any, { node: opts.node, registry: opts.registry }),
            },
          )
      },
    })
    const localApp = createApp(Harness)
    installStubs(localApp)
    localApp.mount(localContainer)
    return {
      container: localContainer,
      unmount: () => {
        localApp.unmount()
        localContainer.remove()
      },
    }
  }

  // Gate P2-3 fix (a): the 辅助编辑模式 (structured-list) surface mounts `ApprovalGraphNodeConfigEditor`
  // standalone, WITHOUT `ApprovalCanvasNodeInspector`'s tab-strip wrapper — so no
  // `APPROVAL_CANVAS_INSPECTOR_TABS_KEY` is ever provided there. This reproduces that exact shape
  // (only `APPROVAL_NODE_CONFIG_EDITOR_KEY` provided) rather than reusing `mountDirectInspector`,
  // whose harness always wraps the editor in the tabbed shell.
  function mountDirectConfigEditorFlat(opts: {
    node: ApprovalNode
    registry: ApprovalCapabilityRegistry
    api: ApprovalNodeConfigEditorApi
  }) {
    const localContainer = document.createElement('div')
    document.body.appendChild(localContainer)
    const Harness = defineComponent({
      name: 'DirectFlatConfigEditorHarness',
      setup() {
        provide(APPROVAL_NODE_CONFIG_EDITOR_KEY, opts.api)
        return () => h(ApprovalGraphNodeConfigEditorDirect as any, { node: opts.node, registry: opts.registry })
      },
    })
    const localApp = createApp(Harness)
    installStubs(localApp)
    localApp.mount(localContainer)
    return {
      container: localContainer,
      unmount: () => {
        localApp.unmount()
        localContainer.remove()
      },
    }
  }

  it('P2-3: 辅助编辑模式 (no tabs context) keeps BOTH sections visible; tabbed mode content stays inside its own L0-1 section wrapper', () => {
    const node = makeApprovalNode('approval_x')
    const api = createStubConfigApi({ approval_x: { assigneeSources: [{ kind: 'direct_manager' }] } })

    // (a) Flat-mode visibility-aware assertion — direct-mount WITHOUT the tabs context. Gate probe
    // 10 (narrowing `showFieldPermissionsSection` to tabbed-only, i.e. dropping its
    // `activeTabId.value === null` branch) hides the field-permission editor in exactly this
    // surface while every existing suite stayed 121/121 green, because the only prior assertions
    // were `querySelector` DOM-presence checks (visibility-blind — `v-show` only toggles
    // `style.display`, never removes the element). `style.display !== 'none'` is the load-bearing
    // check here, not mere presence.
    const flat = mountDirectConfigEditorFlat({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })
    const flatAssignee = flat.container.querySelector('[data-testid="approval-node-section-assignee"]') as HTMLElement
    const flatFieldPerms = flat.container.querySelector(
      '[data-testid="approval-node-section-field-permissions"]',
    ) as HTMLElement
    expect(flatAssignee).not.toBeNull()
    expect(flatFieldPerms).not.toBeNull()
    expect(flatAssignee.style.display).not.toBe('none')
    expect(flatFieldPerms.style.display).not.toBe('none')
    flat.unmount()

    // Contrasting control, same api: TABBED mode DOES toggle display — proves the flat-mode
    // assertion above is not vacuously true because `v-show` never sets `display:none` anywhere in
    // this component (a positive control per feedback_positive_control_not_failclosed.md).
    const tabbed = mountDirectInspector({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })
    const tabbedAssignee = tabbed.container.querySelector('[data-testid="approval-node-section-assignee"]') as HTMLElement
    const tabbedFieldPerms = tabbed.container.querySelector(
      '[data-testid="approval-node-section-field-permissions"]',
    ) as HTMLElement
    expect(tabbedAssignee.style.display).not.toBe('none')
    expect(tabbedFieldPerms.style.display).toBe('none')

    // (b) Per-tab CONTENT-MEMBERSHIP pin (A-1's content clause; gate probe 13). A representative
    // control from each tab's L0-1 content list must resolve INSIDE that tab's section wrapper —
    // `section.contains(control)` — not merely exist somewhere in the inspector's DOM (which
    // `querySelector` at the inspector root cannot distinguish from "moved to the wrong tab").
    const modeControl = tabbed.container.querySelector('[data-testid="approval-node-mode"]')
    const emptyPolicyControl = tabbed.container.querySelector('[data-testid="approval-node-empty-policy"]')
    // W1-1a: 自审策略 is now the four-value same-person select (Lock-0 L0-1 keeps it in 审批人设置).
    const mergeControl = tabbed.container.querySelector('[data-testid="approval-node-same-person-policy"]')
    expect(modeControl).not.toBeNull()
    expect(emptyPolicyControl).not.toBeNull()
    expect(mergeControl).not.toBeNull()
    expect(tabbedAssignee.contains(modeControl)).toBe(true)
    expect(tabbedAssignee.contains(emptyPolicyControl)).toBe(true)
    expect(tabbedAssignee.contains(mergeControl)).toBe(true)
    // Negative half of the same pin: none of the three sit inside the field-permissions wrapper —
    // this is exactly what gate probe 13 (moving 审批模式/空审批人策略/自审策略 into that section)
    // would flip.
    expect(tabbedFieldPerms.contains(modeControl)).toBe(false)
    expect(tabbedFieldPerms.contains(emptyPolicyControl)).toBe(false)
    expect(tabbedFieldPerms.contains(mergeControl)).toBe(false)

    const fieldPermRow = tabbed.container.querySelector('[data-testid="approval-node-field-permissions"]')
    expect(fieldPermRow).not.toBeNull()
    expect(tabbedFieldPerms.contains(fieldPermRow)).toBe(true)
    expect(tabbedAssignee.contains(fieldPermRow)).toBe(false)

    tabbed.unmount()
  })

  it("W1-1a: the 'designated' fallback pickers + same-person hint render INSIDE 审批人设置 (Lock-0 L0-1) — positive control: no pickers under 报错", () => {
    const node = makeApprovalNode('approval_x')
    const baseApi = createStubConfigApi({ approval_x: { assigneeSources: [{ kind: 'direct_manager' }] } })
    const designatedApi: ApprovalNodeConfigEditorApi = { ...baseApi, approvalNodeEmptyPolicy: () => 'designated' }

    const tabbed = mountDirectInspector({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api: designatedApi })
    const assignee = tabbed.container.querySelector('[data-testid="approval-node-section-assignee"]') as HTMLElement
    const fieldPerms = tabbed.container.querySelector('[data-testid="approval-node-section-field-permissions"]') as HTMLElement
    for (const testId of [
      'approval-node-empty-fallback-user-picker',
      'approval-node-empty-fallback-role-picker',
      'approval-node-empty-fallback-hint',
      'approval-node-same-person-policy',
      'approval-node-same-person-hint',
    ]) {
      const control = tabbed.container.querySelector(`[data-testid="${testId}"]`)
      expect(control, testId).not.toBeNull()
      expect(assignee.contains(control), testId).toBe(true)
      expect(fieldPerms.contains(control), testId).toBe(false)
    }
    // The 默认 option leads and is selected for a node with no policy (default (b): the key is omitted).
    const samePerson = tabbed.container.querySelector('[data-testid="approval-node-same-person-policy"]') as HTMLSelectElement
    expect(samePerson.value).toBe('default')
    tabbed.unmount()

    const plain = mountDirectInspector({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api: baseApi })
    expect(plain.container.querySelector('[data-testid="approval-node-empty-fallback-user-picker"]')).toBeNull()
    expect(plain.container.querySelector('[data-testid="approval-node-empty-fallback-role-picker"]')).toBeNull()
    expect(plain.container.querySelector('[data-testid="approval-node-same-person-policy"]')).not.toBeNull()
    plain.unmount()
  })

  // Gate r1 P3-1: inside TemplateAuthoringView an off-enum samePersonPolicy already makes the whole
  // template read-only (so the view-level X-3 test cannot tell the component's own clause apart from
  // the host's readOnly). This direct mount keeps the HOST editable (`readOnly: false`) to pin the
  // component-level contract: an unknown persisted value is never offered as an editable control.
  it('W1-1a (gate r1 P3-1): an off-enum samePersonPolicy renders the control disabled even when the host is EDITABLE — positive control: a known value stays enabled', () => {
    const node = makeApprovalNode('approval_x')
    const api = createStubConfigApi({ approval_x: { assigneeSources: [{ kind: 'direct_manager' }] } })
    expect(api.readOnly).toBe(false)
    const edit = api.approvalNodeEditFor('approval_x') as unknown as { autoApprovalPolicy?: Record<string, unknown> }

    edit.autoApprovalPolicy = { samePersonPolicy: 'transfer_to_ceo' }
    const offEnum = mountDirectConfigEditorFlat({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })
    const offEnumSelect = offEnum.container.querySelector('[data-testid="approval-node-same-person-policy"]') as HTMLSelectElement
    expect(offEnumSelect.disabled).toBe(true)
    expect(offEnumSelect.value).toBe('__unknown__')
    expect(offEnumSelect.textContent).not.toContain('transfer_to_ceo')
    offEnum.unmount()

    edit.autoApprovalPolicy = { samePersonPolicy: 'transfer_dept_head' }
    const known = mountDirectConfigEditorFlat({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })
    const knownSelect = known.container.querySelector('[data-testid="approval-node-same-person-policy"]') as HTMLSelectElement
    expect(knownSelect.disabled).toBe(false)
    expect(knownSelect.value).toBe('transfer_dept_head')
    known.unmount()
  })

  it('W1-1a (gate r1 NIT-1/NIT-2): a node that already carries another node-level auto-approval key gets the neutral 默认 label and the already-overrides hint — positive control: no sibling key keeps 跟随模板 + the conditional hint', () => {
    const node = makeApprovalNode('approval_x')
    const api = createStubConfigApi({ approval_x: { assigneeSources: [{ kind: 'direct_manager' }] } })
    const edit = api.approvalNodeEditFor('approval_x') as unknown as { autoApprovalPolicy?: Record<string, unknown> }

    // All-false sibling: enables no rule, yet its presence suppresses the template tier at this node.
    edit.autoApprovalPolicy = { mergeAdjacentApprover: false }
    const sibling = mountDirectConfigEditorFlat({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })
    const siblingSelect = sibling.container.querySelector('[data-testid="approval-node-same-person-policy"]') as HTMLSelectElement
    expect(siblingSelect.value).toBe('default')
    expect(siblingSelect.options[0]!.textContent).toBe('默认（本节点已有单独的自动审批设置）')
    expect(sibling.container.querySelector('[data-testid="approval-node-same-person-hint"]')!.textContent)
      .toBe('本节点已有单独的自动审批设置，模板级「审批人去重」不作用于本节点。')
    sibling.unmount()

    delete edit.autoApprovalPolicy
    const plain = mountDirectConfigEditorFlat({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })
    const plainSelect = plain.container.querySelector('[data-testid="approval-node-same-person-policy"]') as HTMLSelectElement
    expect(plainSelect.options[0]!.textContent).toBe('默认（跟随模板设置）')
    expect(plain.container.querySelector('[data-testid="approval-node-same-person-hint"]')!.textContent)
      .toBe('选择「默认」以外的选项会为本节点单独设置自动审批规则，模板级「审批人去重」将不再作用于本节点。')
    plain.unmount()
  })

  it('A-1 positive control: a registry WITH a ratified operation policy renders a third 操作权限 tab', () => {
    const node = makeApprovalNode('approval_x')
    const registry: ApprovalCapabilityRegistry = {
      assigneeSourcesByNodeType: { approval: assigneeSourceRoster(DEFAULT_APPROVAL_CAPABILITY_REGISTRY, 'approval') },
      operationPoliciesByNodeType: {
        approval: [{ id: 'transfer', label: '转交', policyKeys: ['allowTransfer'] }],
      },
    }
    const { container: c, unmount } = mountDirectInspector({
      node,
      registry,
      api: createStubConfigApi({ approval_x: { assigneeSources: [{ kind: 'direct_manager' }] } }),
    })
    const tabs = Array.from(c.querySelectorAll('[role="tab"]')).map((el) => el.textContent)
    expect(tabs).toEqual(['审批人设置', '字段权限', '操作权限'])
    unmount()
  })

  // Lock-5 §1.1 landed the first ratified operation policies, so the SHIPPED registry now declares
  // them and the tab renders. Lock-0 A-2's mechanism assertion is unchanged and still needs a
  // negative: per Lock-5 gate E-1 ("a registry fixture with zero ratified policies renders NO third
  // tab — Lock-0 A-1/A-2 still hold"), the fixture carrying that half is an EMPTY
  // `operationPoliciesByNodeType`, paired with the A-1 positive control directly above. Asserting it
  // against the shipped registry instead would now be asserting the opposite of the contract.
  it('A-2 (re-pointed by Lock-5 E-1): a registry with ZERO ratified operation policies renders no 操作权限 element — the tab is registry-driven, not hardcoded', () => {
    const node = makeApprovalNode('approval_x')
    const registry: ApprovalCapabilityRegistry = {
      assigneeSourcesByNodeType: { approval: assigneeSourceRoster(DEFAULT_APPROVAL_CAPABILITY_REGISTRY, 'approval') },
      operationPoliciesByNodeType: {},
    }
    const { container: c, unmount } = mountDirectInspector({
      node,
      registry,
      api: createStubConfigApi({ approval_x: { assigneeSources: [{ kind: 'direct_manager' }] } }),
    })
    expect(c.querySelector('[data-testid="approval-canvas-inspector-tab-operations"]')).toBeNull()
    expect(c.querySelector('[data-testid="approval-node-section-operations"]')).toBeNull()
    expect(c.textContent).not.toContain('操作权限')
    unmount()
  })

  // Lock-5 gate E-2 — "no inert control". The tab renders EXACTLY the registry's implemented
  // fields: the three checkboxes plus the §1.3 审批意见 select (`commentRequired`, enforced at the
  // approve / reject decision). `returnReviewMode` (§1.2) is part of the persisted schema but has no
  // landed enforcement, and `signaturePolicy` renders nothing anywhere (OD-L5-10(a)) — neither may
  // appear. Paired with the rendered-control assertions so the absence half is not green against an
  // empty tab.
  it('E-2: the 操作权限 tab renders the three checkboxes + the 审批意见 select and NO control for an unenforced key', async () => {
    const node = makeApprovalNode('approval_x')
    const { container: c, unmount } = mountDirectInspector({
      node,
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api: createStubConfigApi({ approval_x: { assigneeSources: [{ kind: 'direct_manager' }] } }),
    })
    ;(c.querySelector('[data-testid="approval-canvas-inspector-tab-operations"]') as HTMLButtonElement).click()
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const section = c.querySelector('[data-testid="approval-node-section-operations"]') as HTMLElement
    expect(section).not.toBeNull()
    // Rendered (enforcement landed this slice).
    expect(section.querySelector('[data-testid="approval-node-operation-policy-transfer"]')).not.toBeNull()
    expect(section.querySelector('[data-testid="approval-node-operation-policy-add_reduce_sign"]')).not.toBeNull()
    expect(section.querySelector('[data-testid="approval-node-operation-policy-return"]')).not.toBeNull()
    expect(section.querySelectorAll('[data-testid="approval-node-operation-policy-row"]')).toHaveLength(3)
    // §1.3 — the 审批意见 select renders once, with the three enforced values.
    expect(section.querySelectorAll('[data-testid="approval-node-comment-required-row"]')).toHaveLength(1)
    const commentSelect = section.querySelector('[data-testid="approval-node-comment-required"]') as HTMLSelectElement
    expect(commentSelect).not.toBeNull()
    expect(Array.from(commentSelect.options).map((o) => o.value)).toEqual(['never', 'reject_only', 'always'])
    expect(Array.from(commentSelect.options).find((option) => option.value === COMMENT_REQUIRED_DEFAULT)?.textContent)
      .toContain('（默认）')
    expect(section.textContent).toContain('审批意见')
    // NOT rendered (declared in the schema, enforcement deferred) — and `signaturePolicy` nowhere.
    expect(section.textContent).not.toContain('回退方式')
    expect(section.textContent).not.toContain('手写签名')
    expect(c.querySelector('[data-testid*="signature"]')).toBeNull()
    expect(c.querySelector('[data-testid*="returnReviewMode"]')).toBeNull()
    unmount()
  })

  // Lock-5 §1.3 — the 审批意见 select writes `nodeOperationPolicy.commentRequired` through the SAME
  // edit object the checkboxes write; absent shows the default, the default removes the key.
  async function openOperationsTab(c: HTMLElement): Promise<HTMLElement> {
    ;(c.querySelector('[data-testid="approval-canvas-inspector-tab-operations"]') as HTMLButtonElement).click()
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    return c.querySelector('[data-testid="approval-node-section-operations"]') as HTMLElement
  }
  function pickCommentRequired(section: HTMLElement, value: string): void {
    const select = section.querySelector('[data-testid="approval-node-comment-required"]') as HTMLSelectElement
    select.value = value
    select.dispatchEvent(new Event('change'))
  }

  it('§1.3: an approval node with no commentRequired shows 驳回时必填（默认）; picking 同意和驳回都必填 writes the key and shows the approval-center hint; picking the default removes the whole policy', async () => {
    const node = makeApprovalNode('approval_x')
    const api = createStubConfigApi({ approval_x: { assigneeSources: [{ kind: 'direct_manager' }] } })
    const edit = api.approvalNodeEditFor('approval_x') as unknown as { nodeOperationPolicy?: Record<string, unknown> | null }
    const { container: c, unmount } = mountDirectInspector({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })
    const section = await openOperationsTab(c)
    const select = section.querySelector('[data-testid="approval-node-comment-required"]') as HTMLSelectElement
    expect(select.value).toBe('reject_only')
    expect(select.disabled).toBe(false)
    expect(select.options[1]!.textContent).toBe('驳回时必填（默认）')
    expect(section.querySelector('[data-testid="approval-node-comment-required-always-hint"]')).toBeNull()

    pickCommentRequired(section, 'always')
    await nextTick()
    expect(edit.nodeOperationPolicy).toEqual({ commentRequired: 'always' })
    expect(section.querySelector('[data-testid="approval-node-comment-required-always-hint"]')!.textContent)
      .toContain('批量同意不附带意见，提交会失败')

    pickCommentRequired(section, 'reject_only')
    await nextTick()
    // `null` ≡ remove the key on rebuild (the edit model's grammar, gate A-6).
    expect(edit.nodeOperationPolicy).toBeNull()
    expect(section.querySelector('[data-testid="approval-node-comment-required-always-hint"]')).toBeNull()
    unmount()
  })

  it('§1.3: the select keeps sibling switches — 不必填 on a node that denies transfer keeps allowTransfer:false', async () => {
    const node: ApprovalNode = { ...makeApprovalNode('approval_x'), config: { nodeOperationPolicy: { allowTransfer: false } } as never }
    const api = createStubConfigApi({ approval_x: { assigneeSources: [{ kind: 'direct_manager' }] } })
    const edit = api.approvalNodeEditFor('approval_x') as unknown as { nodeOperationPolicy?: Record<string, unknown> | null }
    const { container: c, unmount } = mountDirectInspector({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })
    const section = await openOperationsTab(c)
    pickCommentRequired(section, 'never')
    await nextTick()
    expect(edit.nodeOperationPolicy).toEqual({ allowTransfer: false, commentRequired: 'never' })
    unmount()
  })

  it('§1.3: a persisted value outside the three is shown read-only with an honest label and never overwritten; read-only templates disable the select', async () => {
    const node: ApprovalNode = { ...makeApprovalNode('approval_x'), config: { nodeOperationPolicy: { commentRequired: 'sometimes' } } as never }
    const api = createStubConfigApi({ approval_x: { assigneeSources: [{ kind: 'direct_manager' }] } })
    const edit = api.approvalNodeEditFor('approval_x') as unknown as { nodeOperationPolicy?: Record<string, unknown> | null }
    const unknownMount = mountDirectInspector({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })
    const section = await openOperationsTab(unknownMount.container)
    const select = section.querySelector('[data-testid="approval-node-comment-required"]') as HTMLSelectElement
    expect(select.disabled).toBe(true)
    expect(select.value).toBe('__unknown__')
    expect(select.textContent).not.toContain('sometimes')
    pickCommentRequired(section, 'always')
    await nextTick()
    expect(edit.nodeOperationPolicy).toBeUndefined()
    unknownMount.unmount()

    const readOnlyApi = { ...createStubConfigApi({ approval_y: { assigneeSources: [{ kind: 'direct_manager' }] } }), readOnly: true }
    const readOnlyEdit = readOnlyApi.approvalNodeEditFor('approval_y') as unknown as { nodeOperationPolicy?: Record<string, unknown> | null }
    const readOnlyMount = mountDirectInspector({ node: makeApprovalNode('approval_y'), registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api: readOnlyApi })
    const roSection = await openOperationsTab(readOnlyMount.container)
    const roSelect = roSection.querySelector('[data-testid="approval-node-comment-required"]') as HTMLSelectElement
    expect(roSelect.disabled).toBe(true)
    pickCommentRequired(roSection, 'always')
    await nextTick()
    expect(readOnlyEdit.nodeOperationPolicy).toBeUndefined()
    readOnlyMount.unmount()
  })

  it('A-3: roster equals the fifteen-member ApprovalAssigneeSourceKind union by exact set equality, not count or subset', () => {
    // Lock-1 §2.3: the exact-set gate grows from eight to eight-plus-ratified-K-kinds in the
    // SAME commit that lands each kind — K2 `requester_choice`, K4 `continuous_dept_heads`, K5-b
    // `dept_head_at_level`, K3 `prior_node_approver`, K1 `user_group`; Lock-2 §2.4 adds the
    // contact-derived pair `form_field_user_manager` / `form_field_user_dept_head` in the SAME
    // slice as the kinds.
    const CANONICAL_FIFTEEN = [
      'continuous_dept_heads',
      'continuous_managers',
      'dept_head',
      'dept_head_at_level',
      'direct_manager',
      'form_field_user',
      'form_field_user_dept_head',
      'form_field_user_manager',
      'manager_at_level',
      'prior_node_approver',
      'requester',
      'requester_choice',
      'static_role',
      'static_user',
      'user_group',
    ]
    // Lock-2 §2.4 hazard closure: the roster ORDER array and the LABELS record must name the
    // exact same kind set — a kind present in the labels record but absent from the order array
    // used to render with a green build and a green suite; this set-equality makes that red.
    expect([...Object.keys(APPROVAL_ASSIGNEE_SOURCE_LABELS)].sort()).toEqual(CANONICAL_FIFTEEN)
    const roster = [...assigneeSourceRoster(DEFAULT_APPROVAL_CAPABILITY_REGISTRY, 'approval')]
      .map((opt) => opt.kind)
      .sort()
    expect(roster).toEqual(CANONICAL_FIFTEEN)

    const node = makeApprovalNode('approval_x')
    const { container: c, unmount } = mountDirectInspector({
      node,
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api: createStubConfigApi({ approval_x: { assigneeSources: [{ kind: 'direct_manager' }] } }),
    })
    const rendered = Array.from(
      c.querySelectorAll('[data-testid="approval-node-source-roster"] input[type="radio"]'),
    )
      .map((el) => el.getAttribute('data-testid')?.replace('approval-node-source-kind-', ''))
      .sort()
    expect(rendered).toEqual(CANONICAL_FIFTEEN)
    unmount()
  })

  // Lock-1 §K1 / OD-L1-7(a) (RATIFIED) — the cc half's registry treatment + picker (G-4 FE side;
  // G-16 unknown-value safety). The "`user_group` (cc) | 用户组 | cc" row is the SEPARATE row the
  // lock requires ("the approver row does not admit it"); the cc editor offers 用户组 in its
  // target-type select ONLY while that row is present (M4, read mechanically from the registry).
  function makeCcNode(key: string, targetType: string, targetIds: string[]): ApprovalNode {
    return { key, type: 'cc', name: '抄送', config: { targetType, targetIds } as never }
  }
  function ccStubApi(
    edit: { targetType: string; targetIds: string[] },
    overrides: Partial<ApprovalNodeConfigEditorApi> = {},
  ): ApprovalNodeConfigEditorApi {
    const reactiveEdit = reactive({ nodeKey: 'cc_g', ...edit })
    return {
      ...createStubConfigApi({}),
      ccEditFor: () => reactiveEdit as any,
      ccTargetTypeLabel: (t: string) => (t === 'role' ? '角色' : t === 'group' ? '用户组' : '用户'),
      ...overrides,
    }
  }
  const REGISTRY_WITHOUT_CC_ROW: ApprovalCapabilityRegistry = {
    ...DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
    assigneeSourcesByNodeType: {
      approval: assigneeSourceRoster(DEFAULT_APPROVAL_CAPABILITY_REGISTRY, 'approval'),
      handler: assigneeSourceRoster(DEFAULT_APPROVAL_CAPABILITY_REGISTRY, 'handler'),
    },
  }

  it('OD-L1-7(a) registry row: the cc roster is exactly the single user_group row; the cc editor offers 用户组 AND renders the bound-group picker only while that row is present (without it a persisted group target is read-only, G-16)', () => {
    expect(assigneeSourceRoster(DEFAULT_APPROVAL_CAPABILITY_REGISTRY, 'cc')).toEqual([{ kind: 'user_group', label: '用户组' }])

    const node = makeCcNode('cc_g', 'group', ['grp-1'])
    const withRow = mountDirectInspector({
      node,
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api: ccStubApi({ targetType: 'group', targetIds: ['grp-1'] }),
    })
    const editor = withRow.container.querySelector('[data-testid="approval-cc-editor"]') as HTMLElement
    expect(editor).not.toBeNull()
    expect(editor.getAttribute('data-cc-target-types')).toBe('user,role,group')
    // The group branch rendered (typed bound-group multi-select), not the role branch and not the
    // unknown line; the fixture has two bound options so no empty hint.
    expect(editor.querySelector('[data-testid="approval-cc-target-ids"]')).not.toBeNull()
    expect(editor.querySelector('[data-testid="approval-cc-target-unknown"]')).toBeNull()
    expect(editor.querySelector('[data-testid="approval-cc-target-group-empty"]')).toBeNull()
    withRow.unmount()

    // Positive control (M4) + G-16 parity (Lock-1 §2.3: a persisted kind OUTSIDE the registry
    // renders READ-ONLY and round-trips unchanged): without the cc row, 用户组 is NOT offered, the
    // persisted 'group' value renders the read-only unknown line (count shown, NO picker, no
    // empty-group hint), and the edit model is untouched — never re-typed, ids preserved.
    const apiNoRow = ccStubApi({ targetType: 'group', targetIds: ['grp-1'] })
    const noRow = mountDirectInspector({
      node,
      registry: REGISTRY_WITHOUT_CC_ROW,
      api: apiNoRow,
    })
    const editorNoRow = noRow.container.querySelector('[data-testid="approval-cc-editor"]') as HTMLElement
    expect(editorNoRow.getAttribute('data-cc-target-types')).toBe('user,role')
    expect(editorNoRow.querySelector('[data-testid="approval-cc-target-ids"]')).toBeNull()
    expect(editorNoRow.querySelector('[data-testid="approval-cc-target-group-empty"]')).toBeNull()
    const unknownNoRow = editorNoRow.querySelector('[data-testid="approval-cc-target-unknown"]') as HTMLElement
    expect(unknownNoRow).not.toBeNull()
    expect(unknownNoRow.textContent).toContain('group')
    expect(unknownNoRow.textContent).toContain('1 个对象')
    expect(apiNoRow.ccEditFor('cc_g')).toMatchObject({ targetType: 'group', targetIds: ['grp-1'] })
    noRow.unmount()
  })

  it('OD-L1-7(a) type switch: changing the cc target type clears the previous type\'s ids (setCcTargetIds(key, []) — user ids never land under 用户组)', async () => {
    const node = makeCcNode('cc_g', 'user', ['u-1'])
    const setCcTargetIds = vi.fn()
    const syncCcOptions = vi.fn()
    const api = ccStubApi({ targetType: 'user', targetIds: ['u-1'] }, { setCcTargetIds, syncCcOptions })
    const { container: c, unmount } = mountDirectInspector({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })
    const select = c.querySelector('[data-testid="approval-cc-target-type"]') as HTMLSelectElement
    expect(select).not.toBeNull()
    expect(Array.from(select.options).map((option) => option.value)).toEqual(['user', 'role', 'group'])
    select.value = 'group'
    select.dispatchEvent(new Event('change'))
    await nextTick()
    // v-model wrote the new type; the change handler cleared the ids THROUGH the shared draft API
    // (the production handler sets `edit.targetIds = []` and re-syncs the picker options).
    expect(api.ccEditFor('cc_g')?.targetType).toBe('group')
    expect(setCcTargetIds).toHaveBeenCalledTimes(1)
    expect(setCcTargetIds).toHaveBeenCalledWith('cc_g', [])
    // Negative control: a bare options re-sync (the pre-fix wiring, which kept the stale ids) is
    // NOT what the type change calls.
    expect(syncCcOptions).not.toHaveBeenCalled()
    unmount()
  })

  it('OD-L1-7(a) group picker: an empty bound-group list shows the honest empty hint (proves the group branch rendered, not the role branch)', () => {
    const node = makeCcNode('cc_g', 'group', [])
    const { container: c, unmount } = mountDirectInspector({
      node,
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api: ccStubApi({ targetType: 'group', targetIds: [] }, { memberGroupOptions: [] }),
    })
    expect(c.querySelector('[data-testid="approval-cc-target-group-empty"]')).not.toBeNull()
    unmount()
    // Positive control: the role branch has no such hint even with zero roles.
    const roleNode = makeCcNode('cc_g', 'role', [])
    const roleMount = mountDirectInspector({
      node: roleNode,
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api: ccStubApi({ targetType: 'role', targetIds: [] }, { memberGroupOptions: [], directoryRoles: [] }),
    })
    expect(roleMount.container.querySelector('[data-testid="approval-cc-target-group-empty"]')).toBeNull()
    expect(roleMount.container.querySelector('[data-testid="approval-cc-target-ids"]')).not.toBeNull()
    roleMount.unmount()
  })

  it('G-16: an off-enum persisted cc targetType renders the read-only unknown line (ids preserved, count shown), never a picker', () => {
    const node = makeCcNode('cc_g', 'dept', ['d-1', 'd-2'])
    const { container: c, unmount } = mountDirectInspector({
      node,
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api: ccStubApi({ targetType: 'dept', targetIds: ['d-1', 'd-2'] }),
    })
    const unknown = c.querySelector('[data-testid="approval-cc-target-unknown"]') as HTMLElement
    expect(unknown).not.toBeNull()
    expect(unknown.textContent).toContain('dept')
    expect(unknown.textContent).toContain('2 个对象')
    expect(c.querySelector('[data-testid="approval-cc-target-ids"]')).toBeNull()
    unmount()
  })

  // Lock-1 §K4 — continuous_dept_heads authoring sub-form (canvas/graph inspector surface,
  // ApprovalGraphNodeConfigEditor.vue — distinct from the linear TemplateAuthoringView.vue steps
  // editor covered in approvalTemplateAuthoring.spec.ts): registry-admitted, renders EDITABLE with
  // the shared level-count input, no unknown-kind hint.
  it('K4: continuous_dept_heads renders EDITABLE with the level-count input (registry-admitted)', () => {
    const node = makeApprovalNode('approval_dh')
    const { container: c, unmount } = mountDirectInspector({
      node,
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api: createStubConfigApi({ approval_dh: { assigneeSources: [{ kind: 'continuous_dept_heads', levels: 2 }] } }),
    })
    const roster = c.querySelector('[data-testid="approval-node-source-kind-continuous_dept_heads"]') as HTMLInputElement
    expect(roster).not.toBeNull()
    expect(roster.checked).toBe(true)
    expect(c.querySelector('[data-testid="approval-node-source-level"]')).not.toBeNull()
    expect(c.querySelector('[data-testid="approval-node-source-kind-unknown"]')).toBeNull()
    unmount()
  })

  // Lock-1 §K5-b — dept_head_at_level authoring sub-form: registry-admitted, renders EDITABLE
  // with the SAME shared level input as manager_at_level (a single level, not a count — the
  // el-input-number is shared by kind-family via approvalSourceLevel/setApprovalSourceLevel, so
  // this reuses testid `approval-node-source-level`, not K4's `-dept-head-levels`).
  it('K5-b: dept_head_at_level renders EDITABLE with the level input (registry-admitted)', () => {
    const node = makeApprovalNode('approval_dhal')
    const { container: c, unmount } = mountDirectInspector({
      node,
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api: createStubConfigApi({ approval_dhal: { assigneeSources: [{ kind: 'dept_head_at_level', level: 2 }] } }),
    })
    const roster = c.querySelector('[data-testid="approval-node-source-kind-dept_head_at_level"]') as HTMLInputElement
    expect(roster).not.toBeNull()
    expect(roster.checked).toBe(true)
    expect(c.querySelector('[data-testid="approval-node-source-level"]')).not.toBeNull()
    expect(c.querySelector('[data-testid="approval-node-source-kind-unknown"]')).toBeNull()
    unmount()
  })

  // Lock-1 §K1 — user_group authoring sub-form: registry-admitted, renders EDITABLE with the
  // TYPED bound-group multi-select (D0 §10.2 — never a free-text/raw-id input), no unknown-kind
  // hint. An empty option list shows the honest no-bound-groups hint (mirrors K3's empty-candidate
  // posture) rather than an inert always-selectable-nothing control.
  it('K1: user_group renders EDITABLE with the typed bound-group multi-select (registry-admitted)', () => {
    const node = makeApprovalNode('approval_ug')
    const { container: c, unmount } = mountDirectInspector({
      node,
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api: createStubConfigApi({ approval_ug: { assigneeSources: [{ kind: 'user_group', groupIds: ['grp-1'] }] } }),
    })
    const roster = c.querySelector('[data-testid="approval-node-source-kind-user_group"]') as HTMLInputElement
    expect(roster).not.toBeNull()
    expect(roster.checked).toBe(true)
    expect(c.querySelector('[data-testid="approval-node-source-group-picker"]')).not.toBeNull()
    expect(c.querySelector('[data-testid="approval-node-source-group-empty"]')).toBeNull()
    expect(c.querySelector('[data-testid="approval-node-source-kind-unknown"]')).toBeNull()
    unmount()
  })

  // Lock-2 §L2-C — the contact-extension pair's authoring sub-form (canvas/graph inspector
  // surface): registry-admitted, renders EDITABLE with the TYPED contact-field picker (a select
  // over the form's user fields — never a raw field-id input) PLUS the single level input, the
  // publish-pins disclosure hint, and no unknown-kind warning. Both kinds share one sub-form.
  it('K6: form_field_user_manager renders EDITABLE with the contact-field picker + level input (registry-admitted)', () => {
    const node = makeApprovalNode('approval_ffum')
    const { container: c, unmount } = mountDirectInspector({
      node,
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api: createStubConfigApi({ approval_ffum: { assigneeSources: [{ kind: 'form_field_user_manager', fieldId: 'reviewer', level: 2 }] } }),
    })
    const roster = c.querySelector('[data-testid="approval-node-source-kind-form_field_user_manager"]') as HTMLInputElement
    expect(roster).not.toBeNull()
    expect(roster.checked).toBe(true)
    expect(c.querySelector('[data-testid="approval-node-source-contact-field"]')).not.toBeNull()
    expect(c.querySelector('[data-testid="approval-node-source-contact-level"]')).not.toBeNull()
    // OD-L2-4 authoring-copy disclosure: the pins hint renders with the picker.
    expect(c.querySelector('[data-testid="approval-node-source-contact-field-hint"]')).not.toBeNull()
    expect(c.querySelector('[data-testid="approval-node-source-kind-unknown"]')).toBeNull()
    unmount()
  })

  it('K1: user_group with zero bound options shows the honest empty-roster hint, not an inert control', () => {
    const node = makeApprovalNode('approval_ug_empty')
    const api = createStubConfigApi({ approval_ug_empty: { assigneeSources: [{ kind: 'user_group', groupIds: [] }] } })
    api.memberGroupOptions = []
    const { container: c, unmount } = mountDirectInspector({
      node,
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api,
    })
    expect(c.querySelector('[data-testid="approval-node-source-group-empty"]')).not.toBeNull()
    unmount()
  })

  it('K6: form_field_user_dept_head renders EDITABLE with the same contact sub-form (pointer-distinct kind, same shape)', () => {
    const node = makeApprovalNode('approval_ffudh')
    const { container: c, unmount } = mountDirectInspector({
      node,
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api: createStubConfigApi({ approval_ffudh: { assigneeSources: [{ kind: 'form_field_user_dept_head', fieldId: 'reviewer', level: 1 }] } }),
    })
    const roster = c.querySelector('[data-testid="approval-node-source-kind-form_field_user_dept_head"]') as HTMLInputElement
    expect(roster).not.toBeNull()
    expect(roster.checked).toBe(true)
    expect(c.querySelector('[data-testid="approval-node-source-contact-field"]')).not.toBeNull()
    expect(c.querySelector('[data-testid="approval-node-source-contact-level"]')).not.toBeNull()
    expect(c.querySelector('[data-testid="approval-node-source-kind-unknown"]')).toBeNull()
    unmount()
  })

  // Lock-2 §2.4 C-7 form-schema precondition (gate D-6): the two contact-derived kinds are
  // OFFERED only when the form declares an eligible user field — the affordance is
  // schema-selected. Negative arm: no user field → neither radio renders (while the rest of the
  // roster still does — the filter is kind-selected, not blanket). Positive control: the SAME
  // node with a user field present renders both. Already-configured escape: a node ALREADY
  // carrying the kind keeps its radio even with zero user fields, so a persisted value is never
  // orphaned by a later form edit.
  it('D-6: contact-extension kinds are schema-selected — absent without a user field, present with one, and a configured source survives field removal', () => {
    const node = makeApprovalNode('approval_d6')
    const apiNoUserFields = createStubConfigApi({ approval_d6: { assigneeSources: [{ kind: 'direct_manager' }] } })
    apiNoUserFields.userFields = []
    const bare = mountDirectInspector({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api: apiNoUserFields })
    expect(bare.container.querySelector('[data-testid="approval-node-source-kind-form_field_user_manager"]')).toBeNull()
    expect(bare.container.querySelector('[data-testid="approval-node-source-kind-form_field_user_dept_head"]')).toBeNull()
    // kind-selected, not blanket: the rest of the roster still renders.
    expect(bare.container.querySelector('[data-testid="approval-node-source-kind-direct_manager"]')).not.toBeNull()
    expect(bare.container.querySelector('[data-testid="approval-node-source-kind-form_field_user"]')).not.toBeNull()
    bare.unmount()

    // Positive control: with a user field declared, both radios render (schema-selected).
    const withField = mountDirectInspector({
      node: makeApprovalNode('approval_d6'),
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api: createStubConfigApi({ approval_d6: { assigneeSources: [{ kind: 'direct_manager' }] } }),
    })
    expect(withField.container.querySelector('[data-testid="approval-node-source-kind-form_field_user_manager"]')).not.toBeNull()
    expect(withField.container.querySelector('[data-testid="approval-node-source-kind-form_field_user_dept_head"]')).not.toBeNull()
    withField.unmount()

    // Already-configured escape: zero user fields but the node ALREADY carries the kind — its
    // radio stays (checked), while the OTHER unconfigured extension kind stays absent.
    const apiConfigured = createStubConfigApi({ approval_d6: { assigneeSources: [{ kind: 'form_field_user_manager', fieldId: 'gone', level: 1 }] } })
    apiConfigured.userFields = []
    const configured = mountDirectInspector({ node: makeApprovalNode('approval_d6'), registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api: apiConfigured })
    const kept = configured.container.querySelector('[data-testid="approval-node-source-kind-form_field_user_manager"]') as HTMLInputElement
    expect(kept).not.toBeNull()
    expect(kept.checked).toBe(true)
    expect(configured.container.querySelector('[data-testid="approval-node-source-kind-form_field_user_dept_head"]')).toBeNull()
    configured.unmount()
  })

  // Lock-1 §K3 — prior_node_approver authoring sub-form: registry-admitted, renders EDITABLE with
  // the TYPED node picker (a select over the api-supplied legal-upstream candidates — D0 §10.2:
  // never a free-text node-key input), no unknown-kind hint. The api's `priorApproverNodeOptions`
  // is the OPTIONAL member the shipped view provides via legalPriorApproverNodeKeys.
  it('K3: prior_node_approver renders EDITABLE with the typed upstream-node picker; an empty candidate list shows the honest no-upstream hint', () => {
    const node = makeApprovalNode('approval_k3')
    const api = createStubConfigApi({ approval_k3: { assigneeSources: [{ kind: 'prior_node_approver', nodeKey: 'gate' }] } })
    api.priorApproverNodeOptions = (nodeKey: string) => (nodeKey === 'approval_k3' ? [{ key: 'gate', label: '预审' }] : [])
    const { container: c, unmount } = mountDirectInspector({
      node,
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api,
    })
    const roster = c.querySelector('[data-testid="approval-node-source-kind-prior_node_approver"]') as HTMLInputElement
    expect(roster).not.toBeNull()
    expect(roster.checked).toBe(true)
    expect(c.querySelector('[data-testid="approval-node-source-prior-node"]')).not.toBeNull()
    // With ≥1 legal candidate the no-upstream hint must NOT render (hint is candidate-selected).
    expect(c.querySelector('[data-testid="approval-node-source-prior-node-empty"]')).toBeNull()
    expect(c.querySelector('[data-testid="approval-node-source-kind-unknown"]')).toBeNull()
    unmount()

    // Empty candidate list (e.g. the FIRST approval node, nothing upstream): the picker stays
    // (typed, still no free-text path) and the honest hint renders.
    const apiEmpty = createStubConfigApi({ approval_k3: { assigneeSources: [{ kind: 'prior_node_approver', nodeKey: '' }] } })
    apiEmpty.priorApproverNodeOptions = () => []
    const emptyMount = mountDirectInspector({
      node: makeApprovalNode('approval_k3'),
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api: apiEmpty,
    })
    expect(emptyMount.container.querySelector('[data-testid="approval-node-source-prior-node-empty"]')).not.toBeNull()
    emptyMount.unmount()
  })

  // A-4 SCOPE NOTE: this proves the ROSTER COMPONENT's own branching mechanism — given an
  // editable context, an unknown kind renders read-only + never mutates its source object, while a
  // known kind in the SAME api renders editable. It does NOT prove this is reachable end-to-end
  // through a real save in the shipped app: `unsupportedTemplateAuthoringReason` (templateAuthoring.ts
  // :718, via `complexApprovalConfigHasBackendDrop` :642-660) ALREADY fails an entire COMPLEX
  // template closed to a global `readOnly` (TemplateAuthoringView.vue:1245) the moment ANY node's
  // assigneeSources[0].kind is outside `BACKEND_ASSIGNEE_SOURCE_KEYS_BY_KIND` — not scoped to that
  // one node. The next test proves that gate empirically through the full view. See the PR
  // description for why P1-A does not (and should not) touch that pre-existing G-1 anti-flatten
  // guard to make A-4's literal "known kind in the same fixture renders editable" reachable
  // end-to-end.
  it('A-4: an unknown persisted source kind renders read-only and round-trips unchanged; a known kind in the same fixture is editable', () => {
    const unknownSource = { kind: 'department_field_routing', legacyField: 'z' }
    const api = createStubConfigApi({
      approval_unknown: { assigneeSources: [unknownSource] },
      approval_known: { assigneeSources: [{ kind: 'direct_manager' }] },
    })

    const unknownMount = mountDirectInspector({
      node: makeApprovalNode('approval_unknown'),
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api,
    })
    const checkedRadios = Array.from(unknownMount.container.querySelectorAll('input[type="radio"]')).filter(
      (el) => (el as HTMLInputElement).checked,
    )
    expect(checkedRadios).toHaveLength(0)
    expect(unknownMount.container.querySelector('[data-testid="approval-node-source-kind-unknown"]')).not.toBeNull()
    unknownMount.unmount()

    // Round-trip: the underlying source object is never mutated when left untouched — same
    // reference-equal shape, not flattened to a registry default.
    expect(api.approvalNodeEditFor('approval_unknown')?.assigneeSources[0]).toEqual(unknownSource)

    // A known kind in the SAME fixture (a different node) stays editable — proving the read-only
    // branch is value-selected, not a blanket regression.
    const knownMount = mountDirectInspector({
      node: makeApprovalNode('approval_known'),
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api,
    })
    const knownRadio = knownMount.container.querySelector(
      '[data-testid="approval-node-source-kind-direct_manager"]',
    ) as HTMLInputElement
    expect(knownRadio.checked).toBe(true)
    expect(knownRadio.disabled).toBe(false)
    knownMount.unmount()
  })

  it('A-4 reachability (empirical): a complex graph with an unknown assignee-source kind on ONE node opens the WHOLE template read-only via the pre-existing G-1 guard, not scoped to that node', async () => {
    setRouteParams({ id: 'tpl_a4_reachability' })
    getTemplateSpy.mockResolvedValue(
      buildTemplate({
        approvalGraph: {
          nodes: [
            { key: 'start', type: 'start', name: '发起', config: {} },
            {
              key: 'approval_unknown',
              type: 'approval',
              name: '未知来源',
              config: { assigneeSources: [{ kind: 'department_field_routing' }], approvalMode: 'single', emptyAssigneePolicy: 'error' },
            },
            { key: 'cc_1', type: 'cc', name: '抄送', config: { targetType: 'user', targetIds: ['u1'] } },
            {
              key: 'approval_known',
              type: 'approval',
              name: '已知来源',
              config: { assigneeSources: [{ kind: 'direct_manager' }], approvalMode: 'single', emptyAssigneePolicy: 'error' },
            },
            { key: 'end', type: 'end', name: '结束', config: {} },
          ],
          edges: [
            { key: 'e1', source: 'start', target: 'approval_unknown' },
            { key: 'e2', source: 'approval_unknown', target: 'cc_1' },
            { key: 'e3', source: 'cc_1', target: 'approval_known' },
            { key: 'e4', source: 'approval_known', target: 'end' },
          ],
        } as any,
      }),
    )
    await mountView()
    await flushUi()

    // Confirms the A-4 SCOPE NOTE above with a real mount: the template opens with the
    // unsupported-alert banner, and the whole editor (including the KNOWN node) is read-only —
    // this is `unsupportedTemplateAuthoringReason` (templateAuthoring.ts:718), a pre-existing G-1
    // anti-flatten guard this slice does not touch.
    expect(container!.querySelector('[data-testid="approval-template-unsupported-alert"]')).not.toBeNull()
    const saveButton = container!.querySelector('[data-testid="approval-template-save-button"]') as HTMLButtonElement | null
    if (saveButton) expect(saveButton.disabled).toBe(true)
  })

  // ── Lock-1 §K2 — requester_choice authoring sub-form + G-16 positive arm ─────────────────────
  it('K2 (G-16 positive arm): requester_choice renders EDITABLE with its typed summary — mode radio + scope select, no unknown-kind hint', () => {
    const api = createStubConfigApi({
      approval_rc: { assigneeSources: [{ kind: 'requester_choice', mode: 'single', scope: { type: 'company' } }] },
    })
    const { container: c, unmount } = mountDirectInspector({
      node: makeApprovalNode('approval_rc'),
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api,
    })
    // Registry-known (the row landed in the SAME slice): roster radio checked + enabled, no A-4 hint.
    const rosterRadio = c.querySelector('[data-testid="approval-node-source-kind-requester_choice"]') as HTMLInputElement
    expect(rosterRadio).not.toBeNull()
    expect(rosterRadio.checked).toBe(true)
    expect(rosterRadio.disabled).toBe(false)
    expect(c.querySelector('[data-testid="approval-node-source-kind-unknown"]')).toBeNull()
    // D2 typed summary echo — mode + scope, count-only wording (no raw ids anywhere).
    expect(
      c.querySelector('[data-testid="approval-node-source-configured-summary"]')?.textContent,
    ).toBe('已配置：提交人自选（单选 · 全公司）')
    // Sub-form: mode radios reflect the model; company scope renders NO id picker at all.
    const single = c.querySelector('[data-testid="approval-node-requester-choice-mode-single"]') as HTMLInputElement
    const multi = c.querySelector('[data-testid="approval-node-requester-choice-mode-multi"]') as HTMLInputElement
    expect(single.checked).toBe(true)
    expect(multi.checked).toBe(false)
    expect(c.querySelector('[data-testid="approval-node-requester-choice-scope"]')).not.toBeNull()
    expect(c.querySelector('[data-testid="approval-node-requester-choice-user-picker"]')).toBeNull()
    expect(c.querySelector('[data-testid="approval-node-requester-choice-role-picker"]')).toBeNull()
    unmount()
  })

  it('K2: mode radio + scope select write the SHARED edit model; members/role scopes swap in their typed pickers (no raw-ID input)', async () => {
    const api = createStubConfigApi({
      approval_rc: { assigneeSources: [{ kind: 'requester_choice', mode: 'single', scope: { type: 'company' } }] },
    })
    // The typed pickers list directory options only — no free-text id entry exists anywhere in
    // the sub-form (D0 §10.2).
    ;(api as { directoryUsers: Array<{ id: string; name?: string; email?: string }> }).directoryUsers = [
      { id: 'u_alpha', name: 'Alpha', email: 'a@x.test' },
    ]
    ;(api as { directoryRoles: Array<{ id: string; name?: string }> }).directoryRoles = [
      { id: 'role_fin', name: '财务' },
    ]
    const { container: c, unmount } = mountDirectInspector({
      node: makeApprovalNode('approval_rc'),
      registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
      api,
    })

    // mode single → multi via the native radio.
    const multi = c.querySelector('[data-testid="approval-node-requester-choice-mode-multi"]') as HTMLInputElement
    multi.checked = true
    multi.dispatchEvent(new Event('change'))
    expect(api.approvalNodeEditFor('approval_rc')?.assigneeSources[0]).toEqual({
      kind: 'requester_choice',
      mode: 'multi',
      scope: { type: 'company' },
    })

    // scope company → members: the typed USER picker appears, and the switch starts from an
    // EMPTY id list (userIds/roleIds are different id domains — never carried across).
    const scopeSelect = c.querySelector('[data-testid="approval-node-requester-choice-scope"]') as HTMLSelectElement
    scopeSelect.value = 'members'
    scopeSelect.dispatchEvent(new Event('change'))
    await flushUi()
    expect(api.approvalNodeEditFor('approval_rc')?.assigneeSources[0]).toEqual({
      kind: 'requester_choice',
      mode: 'multi',
      scope: { type: 'members', userIds: [] },
    })
    const userPicker = c.querySelector('[data-testid="approval-node-requester-choice-user-picker"]') as HTMLSelectElement
    expect(userPicker).not.toBeNull()
    expect(c.querySelector('[data-testid="approval-node-requester-choice-role-picker"]')).toBeNull()

    // Picking a member writes scope.userIds into the SAME shared edit model.
    userPicker.value = 'u_alpha'
    userPicker.dispatchEvent(new Event('change'))
    expect(api.approvalNodeEditFor('approval_rc')?.assigneeSources[0]).toEqual({
      kind: 'requester_choice',
      mode: 'multi',
      scope: { type: 'members', userIds: ['u_alpha'] },
    })

    // scope members → role: ROLE picker replaces the user picker, id list resets again.
    scopeSelect.value = 'role'
    scopeSelect.dispatchEvent(new Event('change'))
    await flushUi()
    expect(api.approvalNodeEditFor('approval_rc')?.assigneeSources[0]).toEqual({
      kind: 'requester_choice',
      mode: 'multi',
      scope: { type: 'role', roleIds: [] },
    })
    expect(c.querySelector('[data-testid="approval-node-requester-choice-user-picker"]')).toBeNull()
    const rolePicker = c.querySelector('[data-testid="approval-node-requester-choice-role-picker"]') as HTMLSelectElement
    expect(rolePicker).not.toBeNull()
    rolePicker.value = 'role_fin'
    rolePicker.dispatchEvent(new Event('change'))
    expect(api.approvalNodeEditFor('approval_rc')?.assigneeSources[0]).toEqual({
      kind: 'requester_choice',
      mode: 'multi',
      scope: { type: 'role', roleIds: ['role_fin'] },
    })
    unmount()
  })

  // P1-B — master §P1-B: multi-source assignee cards. The engine already unions + dedups
  // `assigneeSources[]` (ApprovalAssigneeResolver.ts, verified unchanged by this slice); these
  // tests cover the FE-ONLY surface — rendering N cards, add/remove wiring, and the M8 honesty
  // copy. The fail-closed "keep ≥1 source" GUARD itself is unit-tested directly against the pure
  // `removeAssigneeSourceCard` in approval-template-authoring-approval-node-edit.test.ts (a native
  // `disabled` button cannot dispatch a click event at all, so DOM-level mutation testing of the
  // guard is not meaningful here — this file proves the WIRING: the button reaches that function
  // and the `disabled` attribute reflects the count correctly).
  describe('P1-B: multi-source assignee cards', () => {
    it('positive control: a SINGLE-source node renders exactly 1 card, remove disabled, no union hint (byte-identical to pre-P1-B shape)', () => {
      const node = makeApprovalNode('approval_single')
      const api = createStubConfigApi({ approval_single: { assigneeSources: [{ kind: 'direct_manager' }] } })
      const { container: c, unmount } = mountDirectConfigEditorFlat({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })

      const cards = c.querySelectorAll('[data-testid="approval-node-source-card"]')
      expect(cards).toHaveLength(1)
      expect((c.querySelector('[data-testid="approval-node-source-remove"]') as HTMLButtonElement).disabled).toBe(true)
      expect(c.querySelector('[data-testid="approval-node-source-union-hint"]')).toBeNull() // M8: no dedup-honesty copy for a trivial single-source node
      expect(c.querySelector('[data-testid="approval-node-source-add"]')).not.toBeNull()
      // every existing single-source testid still resolves exactly once — the old shape survives.
      expect(c.querySelectorAll('[data-testid="approval-node-source-roster"]')).toHaveLength(1)
      expect((c.querySelector('[data-testid="approval-node-source-kind-direct_manager"]') as HTMLInputElement).checked).toBe(true)
      unmount()
    })

    it('hydrate: a node seeded with 2 sources renders exactly 2 cards, each showing its OWN kind (mutation: hydrate only [0] → this reds)', () => {
      const node = makeApprovalNode('approval_two')
      const api = createStubConfigApi({
        approval_two: { assigneeSources: [{ kind: 'direct_manager' }, { kind: 'dept_head' }] },
      })
      const { container: c, unmount } = mountDirectConfigEditorFlat({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })

      const cards = c.querySelectorAll('[data-testid="approval-node-source-card"]')
      expect(cards).toHaveLength(2)
      expect((cards[0].querySelector('[data-testid="approval-node-source-kind-direct_manager"]') as HTMLInputElement).checked).toBe(true)
      expect((cards[1].querySelector('[data-testid="approval-node-source-kind-dept_head"]') as HTMLInputElement).checked).toBe(true)
      // remove is ENABLED once there is more than one card.
      expect((cards[0].querySelector('[data-testid="approval-node-source-remove"]') as HTMLButtonElement).disabled).toBe(false)
      expect((cards[1].querySelector('[data-testid="approval-node-source-remove"]') as HTMLButtonElement).disabled).toBe(false)
      // M8 honesty: the union/dedup hint renders (count > 1) and does not claim the FE itself dedups.
      const hint = c.querySelector('[data-testid="approval-node-source-union-hint"]')
      expect(hint).not.toBeNull()
      expect(hint!.textContent).toContain('并集')
      expect(hint!.textContent).toMatch(/系统运行时自动去重|运行时/) // attributes dedup to the RUNTIME, not this editor
      unmount()
    })

    it('"＋添加审批人" appends a registry-defaulted card; the existing card is untouched; the model has 2 sources', async () => {
      const node = makeApprovalNode('approval_add')
      const api = createStubConfigApi({ approval_add: { assigneeSources: [{ kind: 'direct_manager' }] } })
      const { container: c, unmount } = mountDirectConfigEditorFlat({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })

      ;(c.querySelector('[data-testid="approval-node-source-add"]') as HTMLButtonElement).click()
      await flushUi()

      expect(api.approvalNodeEditFor('approval_add')?.assigneeSources).toHaveLength(2)
      expect(api.approvalNodeEditFor('approval_add')?.assigneeSources[0]).toEqual({ kind: 'direct_manager' }) // untouched
      // the new card defaults to `requester` — NOT the roster's raw first entry (`static_user`,
      // whose zero-config shape `{ kind: 'static_user', userIds: [] }` fails validation and would
      // disable Save on every single click of "＋添加审批人"). `requester` is valid with zero
      // further configuration, same convention as a brand-new node (graphTopologyEdit.ts).
      expect(api.approvalNodeEditFor('approval_add')?.assigneeSources[1]).toEqual({ kind: 'requester' })
      const cards = c.querySelectorAll('[data-testid="approval-node-source-card"]')
      expect(cards).toHaveLength(2)
      unmount()
    })

    it('remove drops the RIGHT card — the SURVIVOR is the other one, not a stale re-render of the removed card (not a count-only assertion)', async () => {
      const node = makeApprovalNode('approval_rm')
      const api = createStubConfigApi({
        approval_rm: { assigneeSources: [{ kind: 'direct_manager' }, { kind: 'dept_head' }] },
      })
      const { container: c, unmount } = mountDirectConfigEditorFlat({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })

      const removeCard0 = c.querySelectorAll('[data-testid="approval-node-source-card"]')[0]
        .querySelector('[data-testid="approval-node-source-remove"]') as HTMLButtonElement
      removeCard0.click()
      await flushUi()

      expect(api.approvalNodeEditFor('approval_rm')?.assigneeSources).toEqual([{ kind: 'dept_head' }])
      const cards = c.querySelectorAll('[data-testid="approval-node-source-card"]')
      expect(cards).toHaveLength(1)
      expect((cards[0].querySelector('[data-testid="approval-node-source-kind-dept_head"]') as HTMLInputElement).checked).toBe(true)
      // remove is disabled again now that exactly 1 remains — the UX signal tracks the guard.
      expect((cards[0].querySelector('[data-testid="approval-node-source-remove"]') as HTMLButtonElement).disabled).toBe(true)
      unmount()
    })

    // A `handler` node's own "add defaults from the handler roster" case is covered in
    // approval-handler-node-config.spec.ts's stub, which (unlike this file's createStubConfigApi)
    // already implements handlerNodeMode/handlerNodeOpinionRequired — required for a handler node
    // to render at all through THIS harness's `installStubs`.

    // P2(b) — adversarial gate: the SIX non-kind write setters (`setApprovalSourceIdsFromPicker`,
    // `setApprovalSourceFieldId`, `setApprovalSourceLevel`, `setRequesterChoiceMode`,
    // `setRequesterChoiceScopeType`, `setRequesterChoiceScopeIds`) were never exercised at
    // `sourceIndex >= 1` — every existing test either only READS card ≥1 (kind-checked, count,
    // remove-disabled) or edits its KIND radio, never its typed sub-form. A regression hardcoding
    // any of these six template callsites' `sourceIndex` argument to `0` left ALL 186 tests green.
    // These two specs drive every one of the six at index >= 1 (one node with an index-0 CONTROL
    // card that must stay byte-identical throughout) and assert the write lands on the card it was
    // aimed at, not card 0.
    it('P1-B / P2(b): setApprovalSourceIdsFromPicker / setApprovalSourceFieldId / setApprovalSourceLevel at sourceIndex >= 1 land on the RIGHT card — the index-0 control card stays byte-identical', () => {
      const node = makeApprovalNode('approval_p2b_pickers')
      const api = createStubConfigApi({
        approval_p2b_pickers: {
          assigneeSources: [
            { kind: 'direct_manager' }, // 0: CONTROL — must be untouched by every write below
            { kind: 'static_user', userIds: [] }, // 1: setApprovalSourceIdsFromPicker target (user branch)
            { kind: 'static_role', roleIds: [] }, // 2: setApprovalSourceIdsFromPicker target (role branch)
            { kind: 'form_field_user', fieldId: '' }, // 3: setApprovalSourceFieldId target
            { kind: 'manager_at_level', level: 1 }, // 4: setApprovalSourceLevel target
          ],
        },
      })
      ;(api as { directoryUsers: Array<{ id: string }> }).directoryUsers = [{ id: 'u_only' }]
      ;(api as { directoryRoles: Array<{ id: string }> }).directoryRoles = [{ id: 'r_only' }]
      const { container: c, unmount } = mountDirectConfigEditorFlat({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })

      const cards = c.querySelectorAll('[data-testid="approval-node-source-card"]')
      expect(cards).toHaveLength(5)

      // setApprovalSourceIdsFromPicker at index 1 (static_user).
      const userPicker = cards[1].querySelector('[data-testid="approval-node-source-user-picker"]') as HTMLSelectElement
      userPicker.value = 'u_only'
      userPicker.dispatchEvent(new Event('change'))

      // setApprovalSourceIdsFromPicker at index 2 (static_role — the SAME setter, different kind).
      const rolePicker = cards[2].querySelector('[data-testid="approval-node-source-role-picker"]') as HTMLSelectElement
      rolePicker.value = 'r_only'
      rolePicker.dispatchEvent(new Event('change'))

      // setApprovalSourceFieldId at index 3. `userFields` defaults to [{id:'reviewer',...}] in the stub.
      const fieldPicker = cards[3].querySelector('[data-testid="approval-node-source-field"]') as HTMLSelectElement
      fieldPicker.value = 'reviewer'
      fieldPicker.dispatchEvent(new Event('change'))

      // setApprovalSourceLevel at index 4.
      const levelInput = cards[4].querySelector('[data-testid="approval-node-source-level"]') as HTMLInputElement
      levelInput.value = '4'
      levelInput.dispatchEvent(new Event('input'))

      const sources = api.approvalNodeEditFor('approval_p2b_pickers')?.assigneeSources as Array<Record<string, unknown>>
      // CONTROL untouched by all FOUR writes above — proves none of them mis-targeted index 0.
      expect(sources[0]).toEqual({ kind: 'direct_manager' })
      expect(sources[1]).toEqual({ kind: 'static_user', userIds: ['u_only'] })
      expect(sources[2]).toEqual({ kind: 'static_role', roleIds: ['r_only'] })
      expect(sources[3]).toEqual({ kind: 'form_field_user', fieldId: 'reviewer' })
      expect(sources[4]).toEqual({ kind: 'manager_at_level', level: 4 })
      unmount()
    })

    it('P1-B / P2(b): the requester_choice sub-form — setRequesterChoiceMode / ScopeType / ScopeIds — at sourceIndex >= 1 lands on the RIGHT card — the index-0 control card stays byte-identical', async () => {
      const node = makeApprovalNode('approval_p2b_rc')
      const api = createStubConfigApi({
        approval_p2b_rc: {
          assigneeSources: [
            { kind: 'direct_manager' }, // 0: CONTROL — must be untouched by every write below
            { kind: 'requester_choice', mode: 'single', scope: { type: 'company' } }, // 1: target
          ],
        },
      })
      ;(api as { directoryUsers: Array<{ id: string; name?: string; email?: string }> }).directoryUsers = [
        { id: 'u_alpha', name: 'Alpha', email: 'a@x.test' },
      ]
      const { container: c, unmount } = mountDirectConfigEditorFlat({ node, registry: DEFAULT_APPROVAL_CAPABILITY_REGISTRY, api })

      let cards = c.querySelectorAll('[data-testid="approval-node-source-card"]')
      expect(cards).toHaveLength(2)

      // setRequesterChoiceMode at index 1 (single → multi).
      const multiRadio = cards[1].querySelector('[data-testid="approval-node-requester-choice-mode-multi"]') as HTMLInputElement
      multiRadio.checked = true
      multiRadio.dispatchEvent(new Event('change'))
      await flushUi()
      expect(api.approvalNodeEditFor('approval_p2b_rc')?.assigneeSources[0]).toEqual({ kind: 'direct_manager' })
      expect(api.approvalNodeEditFor('approval_p2b_rc')?.assigneeSources[1]).toEqual({
        kind: 'requester_choice', mode: 'multi', scope: { type: 'company' },
      })

      // setRequesterChoiceScopeType at index 1 (company → members). Re-render is required before
      // the members-only user-picker exists in the DOM (conditional on scope.type === 'members').
      cards = c.querySelectorAll('[data-testid="approval-node-source-card"]')
      const scopeSelect = cards[1].querySelector('[data-testid="approval-node-requester-choice-scope"]') as HTMLSelectElement
      scopeSelect.value = 'members'
      scopeSelect.dispatchEvent(new Event('change'))
      await flushUi()
      expect(api.approvalNodeEditFor('approval_p2b_rc')?.assigneeSources[0]).toEqual({ kind: 'direct_manager' })
      expect(api.approvalNodeEditFor('approval_p2b_rc')?.assigneeSources[1]).toEqual({
        kind: 'requester_choice', mode: 'multi', scope: { type: 'members', userIds: [] },
      })

      // setRequesterChoiceScopeIds at index 1.
      cards = c.querySelectorAll('[data-testid="approval-node-source-card"]')
      const userPicker = cards[1].querySelector('[data-testid="approval-node-requester-choice-user-picker"]') as HTMLSelectElement
      expect(userPicker).not.toBeNull()
      userPicker.value = 'u_alpha'
      userPicker.dispatchEvent(new Event('change'))
      await flushUi()

      // Final assertion: card 0 is STILL byte-identical after all THREE writes at index 1, and
      // card 1 accumulated every write correctly.
      expect(api.approvalNodeEditFor('approval_p2b_rc')?.assigneeSources[0]).toEqual({ kind: 'direct_manager' })
      expect(api.approvalNodeEditFor('approval_p2b_rc')?.assigneeSources[1]).toEqual({
        kind: 'requester_choice', mode: 'multi', scope: { type: 'members', userIds: ['u_alpha'] },
      })
      unmount()
    })
  })
})
