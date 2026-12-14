import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, reactive, ref, type App } from 'vue'
import { buildSimpleWorkflow, newSimpleWorkflow, simpleWorkflowFromTemplate, SIMPLE_WORKFLOW_POLICY, validateSimpleWorkflow } from '../src/approvals/simpleWorkflow'
import type { ApprovalTemplateDetailDTO, CreateApprovalTemplateRequest } from '../src/types/approval'

function configured() {
  const draft = newSimpleWorkflow()
  draft.name = '设备报修'
  draft.steps[0].userIds = ['maintainer']
  return draft
}

function detail(draft = configured()): ApprovalTemplateDetailDTO {
  return { ...buildSimpleWorkflow(draft), id: 'existing-flow', description: 'Keep description', category: 'Operations',
    visibilityScope: { type: 'user', ids: ['maintainer'] }, slaHours: 12,
    status: 'published', latestVersionId: 'version-1', activeVersionId: 'version-1',
    createdAt: '', updatedAt: '', revision: 'revision-1', policy: { ...SIMPLE_WORKFLOW_POLICY },
  }
}

describe('simple workflow readback', () => {
  it('roundtrips stages, options, fixed and dynamic recipients, stable IDs, permissions and CC', () => {
    const draft = configured()
    draft.fields.push({ id: 'optional-result', label: '补充结果', type: 'select', stage: 'handling', required: false, optionsText: '普通\n紧急' })
    draft.steps[0].editableFieldIds.push('optional-result')
    draft.steps.unshift({ id: 'review', name: '确认', type: 'approval', userIds: ['manager'], editableFieldIds: [] })
    draft.steps.push({ id: 'owners', name: '负责人处理', type: 'handler', recipientMode: 'batch_owner', userIds: [], editableFieldIds: ['handling_result'] })
    draft.ccUserIds = ['reader']
    const original = detail(draft)
    const decoded = simpleWorkflowFromTemplate(original)!
    expect(decoded).not.toBeNull()
    expect(decoded.fields).toEqual(draft.fields)
    expect(buildSimpleWorkflow(decoded)).toMatchObject({ formSchema: original.formSchema, approvalGraph: original.approvalGraph })
  })

  it('accepts legacy simple templates and restores handling requirements without inventing request requirements', () => {
    const original = detail()
    for (const field of original.formSchema.fields) delete field.simpleWorkflowStage
    const decoded = simpleWorkflowFromTemplate(original)!
    expect(decoded.fields[1]).toMatchObject({ id: 'handling_result', stage: 'handling', required: true })
    expect(buildSimpleWorkflow(decoded).formSchema.fields[1].required).toBe(false)
  })

  it('keeps every existing node binding when resaving a legacy chain or changing only the participant order', () => {
    const draft = configured()
    draft.steps[0].id = 'old_intake'
    draft.steps.push({ ...draft.steps[0], id: 'old_review', userIds: ['reviewer'] })
    const legacy = detail(draft)
    for (const field of legacy.formSchema.fields) delete field.simpleWorkflowStage
    const decoded = simpleWorkflowFromTemplate(legacy)!
    expect(buildSimpleWorkflow(decoded).approvalGraph).toEqual(legacy.approvalGraph)
    decoded.steps[0].workMode = 'serial'
    decoded.steps[0].userIds.push('second')
    const assigned = detail(decoded)
    const bindings = new Map([['old_intake', 'first-result'], ['old_intake__serial_2', 'second-result'], ['old_review', 'review-result']])
    const reloaded = simpleWorkflowFromTemplate(assigned)!
    reloaded.steps[0].name = '已改名'
    reloaded.steps[0].userIds.reverse()
    const handlers = buildSimpleWorkflow(reloaded).approvalGraph.nodes.filter(node => node.type === 'handler')
    expect(handlers.map(node => bindings.get(node.key))).toEqual(['first-result', 'second-result', 'review-result'])
    reloaded.steps[1].id = 'old_intake__serial_2'
    expect(() => buildSimpleWorkflow(reloaded)).toThrow('环节标识重复')
  })

  it.each(['policy', 'permissions', 'field-props', 'options', 'branch', 'recipients', 'operation', 'archived', 'missing-policy'])('requires the full editor instead of dropping unsupported %s', kind => {
    const original = detail()
    if (kind === 'policy') original.policy!.autoApproval = { dedupeHistoricalApprover: true }
    if (kind === 'permissions') original.approvalGraph.nodes[1].config!.fieldPermissions![0].access = 'hidden'
    if (kind === 'field-props') original.formSchema.fields[0].props = { placeholder: 'Custom' }
    if (kind === 'options') { original.formSchema.fields[0].type = 'select'; original.formSchema.fields[0].options = [{ value: 'a', label: '甲' }, { value: 'b', label: '乙' }] }
    if (kind === 'branch') original.approvalGraph.edges.push({ key: 'shortcut', source: 'start', target: 'end' })
    if (kind === 'recipients') original.approvalGraph.nodes[1].config!.assigneeSources = [{ kind: 'role', roleIds: ['operator'] }]
    if (kind === 'operation') original.approvalGraph.nodes[1].config!.opinionRequired = true
    if (kind === 'archived') original.status = 'archived'
    if (kind === 'missing-policy') original.policy = null
    expect(simpleWorkflowFromTemplate(original)).toBeNull()
  })
})

describe('simple workflow runtime contract', () => {
  it('preserves the existing shared handler graph when several people jointly fill one result', () => {
    const draft = configured()
    draft.steps[0].userIds = ['one', 'two']
    const legacy = detail(draft)
    draft.steps[0].workMode = 'shared'
    expect(detail(draft)).toEqual(legacy)
    const decoded = simpleWorkflowFromTemplate(legacy)!
    expect(decoded.steps).toHaveLength(1)
    expect(decoded.steps[0].workMode ?? 'shared').toBe('shared')
    expect(legacy.approvalGraph.nodes[1].config).not.toHaveProperty('handlerWorkMode')
  })

  it('round-trips a serial chain and an independent handler without changing their field permissions or order', () => {
    const draft = configured()
    draft.steps[0].workMode = 'serial'
    draft.steps[0].userIds = ['third', 'first', 'second']
    draft.steps.push({ id: 'confirm', name: '确认', type: 'handler', workMode: 'independent',
      userIds: ['first', 'second'], editableFieldIds: ['request_details', 'handling_result'] })
    draft.ccUserIds = ['reader']
    const original = detail(draft)
    const { nodes, edges } = original.approvalGraph
    const keys = ['start', 'handle', 'handle__serial_2', 'handle__serial_3', 'confirm', 'completion_notice', 'end']
    expect(nodes.map(node => node.key)).toEqual(keys)
    expect(edges.map(edge => [edge.source, edge.target])).toEqual(keys.slice(1).map((key, i) => [keys[i], key]))
    for (const [index, userId] of draft.steps[0].userIds.entries()) {
      expect(nodes[index + 1].config).toEqual({
        handlerMode: 'all', assigneeSources: [{ kind: 'static_user', userIds: [userId] }],
        fieldPermissions: [{ fieldId: 'request_details', access: 'readonly' }, { fieldId: 'handling_result', access: 'required' }],
      })
    }
    expect(nodes[4].config).toEqual({
      handlerMode: 'all', handlerWorkMode: 'independent',
      assigneeSources: [{ kind: 'static_user', userIds: ['first', 'second'] }],
      fieldPermissions: [{ fieldId: 'request_details', access: 'editable' }, { fieldId: 'handling_result', access: 'required' }],
    })
    const decoded = simpleWorkflowFromTemplate(original)!
    expect(decoded.steps).toHaveLength(2)
    expect(decoded.steps[0]).toMatchObject(draft.steps[0])
    expect(decoded.steps[1]).toMatchObject(draft.steps[1])
    expect(buildSimpleWorkflow(decoded).approvalGraph).toEqual(original.approvalGraph)
    decoded.steps[0].userIds.reverse()
    expect(buildSimpleWorkflow(decoded).approvalGraph.nodes.map(node => node.key)).toEqual(keys)
    nodes[2].config!.fieldPermissions![0].access = 'editable'
    expect(simpleWorkflowFromTemplate(original)).toBeNull()
  })

  it('allows independent batch owners with a protected owner field, and rejects a dynamic serial order', () => {
    const draft = configured()
    Object.assign(draft.steps[0], { workMode: 'independent', recipientMode: 'batch_owner', userIds: [] })
    const original = detail(draft)
    expect(original.approvalGraph.nodes[1].config).toMatchObject({
      handlerMode: 'all', handlerWorkMode: 'independent',
      assigneeSources: [{ kind: 'form_field_user', fieldId: 'batch_handler_users' }],
      fieldPermissions: expect.arrayContaining([{ fieldId: 'batch_handler_users', access: 'readonly' }]),
    })
    expect(simpleWorkflowFromTemplate(original)?.steps[0]).toMatchObject(draft.steps[0])
    draft.steps[0].workMode = 'serial'
    expect(() => buildSimpleWorkflow(draft)).toThrow('串行办理需要指定负责人')
  })

  it.each(['serial', 'independent'] as const)('requires at least two distinct fixed recipients for %s', workMode => {
    const draft = configured()
    draft.steps[0].workMode = workMode
    for (const ids of [['only'], ['one', 'one'], ['one', 'one '], ['one', '']]) {
      draft.steps[0].userIds = ids
      expect(() => buildSimpleWorkflow(draft)).toThrow('至少两位不同的负责人')
    }
  })

  it('uses the native form-user source for batch owners and protects it at every handler', () => {
    const draft = configured(); draft.steps[0].recipientMode = 'batch_owner'; draft.steps[0].userIds = []
    draft.steps.push({ id: 'followup', name: 'Follow up', type: 'handler', userIds: ['reviewer'], editableFieldIds: [] })
    const payload = buildSimpleWorkflow(draft)
    expect(payload.formSchema.fields.find(field => field.id === 'batch_handler_users')).toMatchObject({ type: 'user', required: true, props: { selection: 'multi', maxSelections: 50 } })
    expect(payload.approvalGraph.nodes[1].config).toMatchObject({ handlerMode: 'all', assigneeSources: [{ kind: 'form_field_user', fieldId: 'batch_handler_users' }] })
    for (const node of payload.approvalGraph.nodes.filter(node => node.type === 'handler')) expect(node.config?.fieldPermissions).toContainEqual({ fieldId: 'batch_handler_users', access: 'readonly' })
    draft.steps[0].type = 'approval'
    expect(validateSimpleWorkflow(draft)).toContain('来自批次负责人的分派方式只能用于办理环节')
  })
  it('keeps handling-only fields optional at creation and required at the designated handler', () => {
    const payload = buildSimpleWorkflow(configured())
    expect(payload.formSchema.fields.find(field => field.id === 'handling_result')?.required).toBe(false)
    expect(payload.formSchema.fields.find(field => field.id === 'request_details')?.required).toBe(true)
    expect(payload.approvalGraph.nodes[1].config).toMatchObject({
      handlerMode: 'all', assigneeSources: [{ kind: 'static_user', userIds: ['maintainer'] }],
      fieldPermissions: [{ fieldId: 'request_details', access: 'readonly' }, { fieldId: 'handling_result', access: 'required' }],
    })
  })

  it('builds approval → handling → completion CC with explicit readonly approval fields', () => {
    const draft = configured()
    draft.steps.unshift({ id: 'review', name: '确认需求', type: 'approval', userIds: ['manager'], editableFieldIds: ['request_details'] })
    draft.ccUserIds = ['watcher', 'watcher']
    const graph = buildSimpleWorkflow(draft).approvalGraph
    expect(graph.nodes.map(node => node.type)).toEqual(['start', 'approval', 'handler', 'cc', 'end'])
    expect(graph.edges.map(edge => [edge.source, edge.target])).toEqual([
      ['start', 'review'], ['review', 'handle'], ['handle', 'completion_notice'], ['completion_notice', 'end'],
    ])
    expect(graph.nodes[1].config).toMatchObject({ approvalMode: 'all', emptyAssigneePolicy: 'error', fieldPermissions: [
      { fieldId: 'request_details', access: 'readonly' }, { fieldId: 'handling_result', access: 'readonly' },
    ] })
    expect(graph.nodes[3].config).toEqual({ targetType: 'user', targetIds: ['watcher'] })
  })

  it('supports approval-only, multiple handling steps, and arbitrary business labels', () => {
    const draft = configured()
    draft.name = '物品领用'
    draft.fields = draft.fields.filter(field => field.stage === 'request')
    draft.steps[0] = { id: 'review', name: '领用确认', type: 'approval', userIds: ['manager'], editableFieldIds: [] }
    expect(buildSimpleWorkflow(draft).approvalGraph.nodes.map(node => node.type)).toEqual(['start', 'approval', 'end'])
    draft.steps.push({ id: 'issue', name: '发放', type: 'handler', userIds: ['storekeeper'], editableFieldIds: [] })
    expect(buildSimpleWorkflow(draft).approvalGraph.nodes.map(node => node.name)).toEqual(['发起', '领用确认', '发放', '完成'])
  })

  it('rejects missing people, unfillable required handling fields, and stale field references', () => {
    const draft = configured()
    draft.steps[0].userIds = []
    draft.steps[0].editableFieldIds = ['deleted_field']
    expect(validateSimpleWorkflow(draft).join(' ')).toContain('选择负责人')
    expect(validateSimpleWorkflow(draft).join(' ')).toContain('已删除')
    expect(validateSimpleWorkflow(draft).join(' ')).toContain('安排一个可填写它的办理环节')
    expect(() => buildSimpleWorkflow(draft)).toThrow()
  })

  it('validates select options and duplicate labels before writing a template', () => {
    const draft = configured()
    draft.fields[0].type = 'select'
    draft.fields[0].optionsText = '普通\n 普通 '
    expect(validateSimpleWorkflow(draft).join(' ')).toContain('选项重复')
    draft.fields[0].optionsText = '普通\n紧急'
    expect(buildSimpleWorkflow(draft).formSchema.fields[0].options).toEqual([{ label: '普通', value: '普通' }, { label: '紧急', value: '紧急' }])
    draft.fields[1].label = draft.fields[0].label
    expect(validateSimpleWorkflow(draft).join(' ')).toContain('重名')
  })
})

const mocks = vi.hoisted(() => ({ create: vi.fn(), get: vi.fn(), update: vi.fn(), publish: vi.fn(), push: vi.fn(), replace: vi.fn(), manage: true }))
const route = reactive({ params: {} as { id?: string }, query: {} as { batchOwners?: string } })
vi.mock('../src/approvals/api', () => ({
  createTemplate: mocks.create, getTemplate: mocks.get, updateTemplate: mocks.update, publishTemplate: mocks.publish,
}))
vi.mock('../src/approvals/templateAuthoringErrors', () => ({ describeTemplateAuthoringError: (_error: unknown, fallback: string) => fallback }))
vi.mock('../src/approvals/permissions', () => ({ useApprovalPermissions: () => ({ canManageTemplates: ref(mocks.manage) }) }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: mocks.push, replace: mocks.replace }), useRoute: () => route, onBeforeRouteLeave: vi.fn(), onBeforeRouteUpdate: vi.fn() }))
vi.mock('element-plus', () => ({ ElMessageBox: { confirm: vi.fn() } }))
vi.mock('../src/approvals/components/SimpleWorkflowPeoplePicker.vue', () => ({
  default: defineComponent({
    props: ['modelValue', 'placeholder'], emits: ['update:modelValue', 'labels'],
    setup(props, { emit }) {
      return () => h('button', { type: 'button', 'data-picker': props.placeholder, onClick: () => {
        const user = props.placeholder.endsWith('审批人') ? { id: 'manager', name: '审批员' } : { id: 'maintainer', name: '维修员' }
        emit('labels', [user])
        emit('update:modelValue', [user.id])
      } }, props.placeholder)
    },
  }),
}))
import SimpleWorkflowView from '../src/views/approval/SimpleWorkflowView.vue'

let app: App | undefined
let host: HTMLDivElement
async function flush() { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick() }
function button(label: string): HTMLButtonElement {
  const value = [...host.querySelectorAll('button')].find(item => item.textContent?.trim() === label)
  if (!value) throw new Error(`Missing button: ${label}`)
  return value
}
async function mount() {
  host = document.createElement('div')
  document.body.append(host)
  app = createApp(SimpleWorkflowView)
  app.component('ElIcon', defineComponent({ setup: (_props, { slots }) => () => h('span', slots.default?.()) }))
  app.component('ElButton', defineComponent({ props: ['disabled', 'loading'], setup(props, { slots, attrs }) {
    return () => h('button', { ...attrs, disabled: props.disabled || props.loading }, slots.default?.())
  } }))
  app.component('ElAlert', defineComponent({ props: ['title'], setup: props => () => h('p', props.title) }))
  app.mount(host)
  await flush()
}
function enterName(name: string) {
  const input = host.querySelector<HTMLInputElement>('#simple-flow-name')!
  input.value = name
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
function presetOption(value: 'direct' | 'approve_then_handle') {
  return host.querySelector<HTMLInputElement>(`input[name="simple-flow-preset"][value="${value}"]`)!
}
function workModeOption(value: 'serial' | 'independent' | 'shared') {
  return host.querySelector<HTMLInputElement>(`input[name="work-mode-handle"][value="${value}"]`)!
}
function stepTypes() {
  return [...host.querySelectorAll<HTMLSelectElement>('[data-testid="simple-flow-step"] select')].map(select => select.value)
}
async function fill() {
  enterName('设备报修')
  await flush()
  button('下一步').click()
  await flush()
  button('选择第 1 环节负责人').click()
  await flush()
  button('下一步').click()
  await flush()
}
beforeEach(() => {
  vi.clearAllMocks()
  mocks.manage = true
  route.params = {}
  route.query = {}
  mocks.get.mockResolvedValue(detail())
  mocks.create.mockResolvedValue({ id: 'created-flow', revision: 'created-revision' })
  mocks.update.mockResolvedValue({ id: 'created-flow', revision: 'updated-revision' })
  mocks.publish.mockResolvedValue({})
  mocks.push.mockResolvedValue(undefined)
})
afterEach(() => { app?.unmount(); app = undefined; host?.remove() })

describe('simple workflow creation UI', () => {
  it('blocks incomplete setup before any write', async () => {
    await mount()
    button('下一步').click()
    await flush()
    expect(host.textContent).toContain('请填写流程名称')
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('persists draft then publishes the same template with explicit runtime policy', async () => {
    await mount()
    expect(presetOption('direct').checked).toBe(true)
    await fill()
    expect(host.querySelector('[data-testid="simple-flow-preview"]')?.textContent).toContain('维修员')
    button('启用流程').click()
    await flush()
    expect(mocks.create).toHaveBeenCalledOnce()
    const { approvalGraph }: CreateApprovalTemplateRequest = mocks.create.mock.calls[0][0]
    expect(approvalGraph.nodes.map(node => node.type)).toEqual(['start', 'handler', 'end'])
    expect(mocks.publish).toHaveBeenCalledWith('created-flow', { policy: { allowRevoke: true, handlerDedup: 'none' }, expectedRevision: 'created-revision' })
    expect(mocks.push).toHaveBeenCalledWith('/approval-templates/created-flow')
  })

  it('allows switching untouched presets and saves approval before handling with separately selected people', async () => {
    await mount()
    presetOption('approve_then_handle').click(); await flush()
    expect(stepTypes()).toEqual(['approval', 'handler'])
    presetOption('direct').click(); await flush()
    expect(stepTypes()).toEqual(['handler'])
    presetOption('approve_then_handle').click(); await flush()

    enterName('物品领用')
    button('下一步').click(); await flush()
    button('下一步').click(); await flush()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('请为「审批」选择审批人')
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('请为「办理」选择负责人')
    expect(mocks.create).not.toHaveBeenCalled()

    button('选择第 1 环节审批人').click(); await flush()
    button('选择第 2 环节负责人').click(); await flush()
    button('下一步').click(); await flush()
    button('保存草稿').click(); await flush()
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({
      formSchema: { fields: [expect.objectContaining({ id: 'request_details' }), expect.objectContaining({ id: 'handling_result' })] },
      approvalGraph: {
        nodes: [
          expect.objectContaining({ type: 'start' }),
          expect.objectContaining({ type: 'approval', config: expect.objectContaining({ assigneeSources: [{ kind: 'static_user', userIds: ['manager'] }] }) }),
          expect.objectContaining({ type: 'handler', config: expect.objectContaining({ assigneeSources: [{ kind: 'static_user', userIds: ['maintainer'] }] }) }),
          expect.objectContaining({ type: 'end' }),
        ],
        edges: [
          expect.objectContaining({ source: 'start', target: 'approve' }),
          expect.objectContaining({ source: 'approve', target: 'handle' }),
          expect.objectContaining({ source: 'handle', target: 'end' }),
        ],
      },
    }))
    expect(host.querySelector('[data-testid="simple-flow-presets"]')).toBeNull()
    expect(mocks.replace).toHaveBeenCalledWith('/approval-templates/created-flow/simple-edit')
  })

  it('locks preset switching after unsaved edits and retains the chosen recipients', async () => {
    await mount()
    await fill()
    button('1业务信息').click(); await flush()
    const approval = presetOption('approve_then_handle')
    expect(approval.matches(':disabled')).toBe(true)
    approval.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(presetOption('direct').checked).toBe(true)
    expect(host.querySelector<HTMLInputElement>('#simple-flow-name')?.value).toBe('设备报修')
    expect(stepTypes()).toEqual(['handler'])
    button('下一步').click(); await flush()
    button('下一步').click(); await flush()
    expect(host.querySelector('[data-testid="simple-flow-preview"]')?.textContent).toContain('维修员')
  })

  it.each(['direct', 'approve_then_handle'] as const)('keeps batch-owner assignment on the %s preset handler', async preset => {
    route.query.batchOwners = '1'
    await mount()
    presetOption(preset).click(); await flush()
    enterName('批次处理')
    button('下一步').click(); await flush()
    const handler = [...host.querySelectorAll('[data-testid="simple-flow-step"]')].at(-1)!
    expect(handler.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true)
    expect(handler.querySelector('[data-picker]')).toBeNull()
    if (preset === 'approve_then_handle') {
      button('下一步').click(); await flush()
      expect(host.querySelector('[role="alert"]')?.textContent).toBe('请为「审批」选择审批人')
      button('选择第 1 环节审批人').click(); await flush()
    }
    button('下一步').click(); await flush()
    button('保存草稿').click(); await flush()
    expect(mocks.create).toHaveBeenCalledOnce()
    const { approvalGraph, formSchema }: CreateApprovalTemplateRequest = mocks.create.mock.calls[0][0]
    expect(approvalGraph.nodes.at(-2)).toMatchObject({
      type: 'handler', config: { handlerMode: 'all', assigneeSources: [{ kind: 'form_field_user', fieldId: 'batch_handler_users' }] },
    })
    expect(formSchema.fields.at(-1)).toMatchObject({ id: 'batch_handler_users', type: 'user', required: true })
  })

  it('retains saved draft after publish failure and retry does not create a duplicate', async () => {
    mocks.publish.mockRejectedValueOnce(new Error('temporary publish failure'))
    await mount()
    await fill()
    button('启用流程').click()
    await flush()
    expect(host.textContent).toContain('草稿已保存，但流程未启用')
    expect(mocks.push).not.toHaveBeenCalled()
    button('启用流程').click()
    await flush()
    expect(mocks.create).toHaveBeenCalledOnce()
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.publish).toHaveBeenCalledTimes(2)
  })

  it('updates the existing saved draft after edits, and saving a draft never publishes', async () => {
    await mount()
    await fill()
    button('保存草稿').click()
    await flush()
    expect(mocks.publish).not.toHaveBeenCalled()
    const input = host.querySelector<HTMLInputElement>('#simple-flow-name')!
    input.value = '项目验收'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    button('启用流程').click()
    await flush()
    expect(mocks.create).toHaveBeenCalledOnce()
    expect(mocks.update).toHaveBeenCalledWith('created-flow', expect.objectContaining({ name: '项目验收' }))
  })

  it('hides configuration and performs no writes without management permission', async () => {
    mocks.manage = false
    await mount()
    expect(host.textContent).toContain('你没有流程配置权限')
    expect(host.querySelector('[data-testid="simple-workflow"]')).toBeNull()
    expect(mocks.create).not.toHaveBeenCalled()
  })
})

describe('existing simple workflow editing UI', () => {
  it('clears handling options on conversion to an approval and keeps other handlers independent', async () => {
    route.params.id = 'existing-flow'
    const draft = configured()
    draft.steps[0].userIds = ['one', 'two']
    draft.steps.push({ ...draft.steps[0], id: 'followup', workMode: 'independent' })
    mocks.get.mockResolvedValue(detail(draft))
    await mount()
    button('下一步').click(); await flush()
    workModeOption('serial').click(); await flush()
    const type = host.querySelector<HTMLSelectElement>('[aria-label="第 1 环节类型"]')!
    type.value = 'approval'
    type.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(workModeOption('serial')).toBeNull()
    expect(host.querySelector<HTMLInputElement>('[name="work-mode-followup"][value=independent]')?.checked).toBe(true)
    button('下一步').click(); await flush()
    button('发布新版本').click(); await flush()
    const { approvalGraph }: CreateApprovalTemplateRequest = mocks.update.mock.calls[0][1]
    expect(approvalGraph.nodes.map(node => node.type)).toEqual(['start', 'approval', 'handler', 'end'])
    expect(approvalGraph.nodes[1].config).not.toHaveProperty('handlerWorkMode')
    expect(approvalGraph.nodes[2].config).toMatchObject({ handlerWorkMode: 'independent' })
  })

  it('can reorder a fixed serial workflow and preview the actual dispatch order', async () => {
    route.params.id = 'existing-flow'
    const draft = configured()
    draft.steps[0].userIds = ['one', 'two']
    mocks.get.mockResolvedValue(detail(draft))
    await mount()
    button('下一步').click(); await flush()
    expect(workModeOption('shared').checked).toBe(true)
    workModeOption('serial').click(); await flush()
    expect(host.querySelector<HTMLInputElement>('[data-testid="simple-flow-step"] input[type=checkbox]')?.disabled).toBe(true)
    host.querySelector<HTMLButtonElement>('button[aria-label="上移第 2 位负责人"]')!.click()
    await flush()
    button('下一步').click(); await flush()
    const preview = host.querySelector('[aria-label="预览并启用"]')!
    expect(preview.textContent).toContain('串行办理')
    expect(preview.textContent).toContain(' → ')
    expect(preview.textContent).not.toContain('one')
    button('发布新版本').click(); await flush()
    const { approvalGraph }: CreateApprovalTemplateRequest = mocks.update.mock.calls[0][1]
    expect(approvalGraph.nodes.slice(1, 3).map(node => node.config?.assigneeSources)).toEqual([
      [{ kind: 'static_user', userIds: ['two'] }], [{ kind: 'static_user', userIds: ['one'] }],
    ])
  })

  it('requires distinct fixed owners for independent handling and keeps that choice locked during save and after conflict', async () => {
    route.params.id = 'existing-flow'
    let fail!: (error: unknown) => void
    mocks.update.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
    await mount()
    button('下一步').click(); await flush()
    workModeOption('independent').click(); await flush()
    button('下一步').click(); await flush()
    expect(host.textContent).toContain('至少两位不同的负责人')
    expect(mocks.update).not.toHaveBeenCalled()
    host.querySelector<HTMLInputElement>('[data-testid="simple-flow-step"] input[type=checkbox]')!.click()
    await flush()
    expect(workModeOption('serial').disabled).toBe(true)
    button('下一步').click(); await flush()
    expect(host.querySelector('[aria-label="预览并启用"]')?.textContent).toContain('每人独立提交')
    button('发布新版本').click(); await flush()
    expect(mocks.update.mock.calls[0][1].approvalGraph.nodes[1].config).toMatchObject({
      handlerMode: 'all', handlerWorkMode: 'independent', assigneeSources: [{ kind: 'form_field_user', fieldId: 'batch_handler_users' }],
    })
    expect(workModeOption('shared').matches(':disabled')).toBe(true)
    fail({ code: 'APPROVAL_TEMPLATE_REVISION_CONFLICT' }); await flush()
    expect(workModeOption('shared').matches(':disabled')).toBe(true)
    expect(workModeOption('independent').checked).toBe(true)
    expect(mocks.publish).not.toHaveBeenCalled()
  })

  async function editName() {
    const input = host.querySelector<HTMLInputElement>('#simple-flow-name')!
    input.value = '更新后的通用流程'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    button('下一步').click(); await flush(); button('下一步').click(); await flush()
  }

  it('loads the latest draft and updates with its revision without widening visibility or replacing metadata', async () => {
    route.params.id = 'existing-flow'
    route.query.batchOwners = '1'
    const draft = configured()
    draft.steps.unshift({ id: 'custom-signoff', name: '确认需求', type: 'approval', userIds: ['manager'], editableFieldIds: [] })
    draft.ccUserIds = ['reader']
    const original = detail(draft); original.latestVersionId = 'version-2'
    mocks.get.mockResolvedValue(original)
    mocks.update.mockResolvedValue({ ...original, revision: 'revision-3' })
    await mount()
    expect(host.querySelector<HTMLInputElement>('#simple-flow-name')?.value).toBe('设备报修')
    expect(host.querySelector('[data-testid="simple-flow-presets"]')).toBeNull()
    await editName(); button('发布新版本').click(); await flush()
    expect(mocks.create).not.toHaveBeenCalled()
    const payload = mocks.update.mock.calls[0][1]
    expect(Object.keys(payload).sort()).toEqual(['approvalGraph', 'expectedRevision', 'formSchema', 'name'])
    expect(payload).toEqual({ name: '更新后的通用流程', expectedRevision: 'revision-1', formSchema: original.formSchema, approvalGraph: original.approvalGraph })
    expect(mocks.publish).toHaveBeenCalledWith('existing-flow', { policy: SIMPLE_WORKFLOW_POLICY, expectedRevision: 'revision-3' })
  })

  it('publishes an unchanged saved draft without making another version', async () => {
    route.params.id = 'existing-flow'
    const original = detail(); original.latestVersionId = 'version-2'
    mocks.get.mockResolvedValue(original)
    await mount()
    button('下一步').click(); await flush(); button('下一步').click(); await flush()
    button('发布新版本').click(); await flush()
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.publish).toHaveBeenCalledWith('existing-flow', expect.objectContaining({ expectedRevision: 'revision-1' }))
  })

  it('keeps local edits on conflict and prevents retry from overwriting the newer server version', async () => {
    route.params.id = 'existing-flow'
    mocks.update.mockRejectedValueOnce({ code: 'APPROVAL_TEMPLATE_REVISION_CONFLICT' })
    await mount(); await editName(); button('发布新版本').click(); await flush()
    expect(host.querySelector<HTMLInputElement>('#simple-flow-name')?.value).toBe('更新后的通用流程')
    expect(button('发布新版本').disabled).toBe(true)
    expect(button('重新读取最新配置')).toBeTruthy()
    expect(mocks.publish).not.toHaveBeenCalled()
  })

  it('offers the full editor for unsupported graphs and cannot save a replacement', async () => {
    route.params.id = 'existing-flow'
    const original = detail(); original.policy!.allowRevoke = false
    mocks.get.mockResolvedValue(original)
    await mount()
    expect(host.textContent).toContain('暂不支持')
    expect(host.querySelector('#simple-flow-name')).toBeNull()
    button('进入完整编辑器').click(); await flush()
    expect(mocks.push).toHaveBeenCalledWith('/approval-templates/existing-flow/edit')
    expect(mocks.create).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled()
  })

  it('discards late responses on route changes and blocks writes after a failed load', async () => {
    route.params.id = 'old-flow'
    let resolve!: (value: ApprovalTemplateDetailDTO) => void
    mocks.get.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    await mount()
    mocks.get.mockRejectedValueOnce(new Error('unavailable'))
    route.params.id = 'missing-flow'; await flush()
    resolve({ ...detail(), id: 'old-flow' }); await flush()
    expect(host.textContent).toContain('无法读取流程配置')
    expect(host.querySelector('#simple-flow-name')).toBeNull()
    expect(mocks.update).not.toHaveBeenCalled()
  })
})
