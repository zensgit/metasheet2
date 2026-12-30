import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import { MultitableApiClient } from '../src/multitable/api/client'
import type { AutomationRuleTemplateSeed } from '../src/multitable/automationRecipes'
import { buildAutomationFlow } from '../src/multitable/automationFlowView'
import { canMergeRows } from '../src/multitable/automationMergeRows'
import MetaAutomationRuleEditor from '../src/multitable/components/MetaAutomationRuleEditor.vue'
import type { AutomationAction, AutomationRule, AutomationTriggerType, MetaView } from '../src/multitable/types'
import { epOptions, epSelectValue, epSetSelect } from './helpers/epControls'

const views = [
  { id: 'form', sheetId: 's', name: 'Form', type: 'form' },
  { id: 'other', sheetId: 'elsewhere', name: 'Other sheet', type: 'grid' },
  { id: 'grid1', sheetId: 's', name: 'All', type: 'grid' },
  { id: 'board', sheetId: 's', name: 'Board', type: 'kanban' },
  { id: 'grid2', sheetId: 's', name: 'Pending', type: 'grid' },
]
const extension = { keep: ['future', 3] }
const notification: AutomationAction = {
  type: 'send_notification', config: { userIds: ['u1'], message: '备料', extension },
}
const person: AutomationAction = {
  type: 'send_dingtalk_person_message',
  config: {
    userIdFieldPath: 'record.owner', titleTemplate: '工单 {{recordId}}', bodyTemplate: '正文 {{record.name}}',
    publicFormViewId: 'form', internalViewId: 'grid2', extension,
  },
}

function rule(...actions: AutomationAction[]): AutomationRule {
  return {
    id: 'rule', sheetId: 's', name: '待办提醒', triggerType: 'record.created', triggerConfig: {},
    actionType: actions[0].type, actionConfig: actions[0].config, actions, enabled: true,
  }
}

let app: ReturnType<typeof createApp> | undefined
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0)).then(() => nextTick())

async function mount(saved?: AutomationRule, initialViews: MetaView[] = views, options: {
  client?: MultitableApiClient; seedRule?: AutomationRuleTemplateSeed
} = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const available = ref(initialViews)
  const onSave = vi.fn()
  const onTest = vi.fn()
  app = createApp({ render: () => h(MetaAutomationRuleEditor, {
    sheetId: 's', visible: true, fields: [{ id: 'owner', name: 'Owner', type: 'user' }],
    views: available.value, rule: saved, onSave, onTest, ...options,
  }) })
  app.mount(container)
  await flush()
  const field = (name: string) => container.querySelector<HTMLElement>(`[data-field="${name}"]`)
  function input(name: string) {
    const el = field(name)!
    return el.matches('input, textarea') ? el as HTMLInputElement : el.querySelector<HTMLInputElement>('input, textarea')!
  }
  async function fill(name: string, text: string) {
    const control = input(name)
    control.value = text
    control.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
  }
  async function toggle() {
    input('mergeRows').click()
    await flush()
  }
  const saveButton = container.querySelector<HTMLButtonElement>('[data-action="save"]')!
  async function save(): Promise<AutomationRule> {
    expect(saveButton.disabled, field('saveBlockReasons')?.textContent ?? '').toBe(false)
    const count = onSave.mock.calls.length
    saveButton.click()
    await nextTick()
    expect(onSave).toHaveBeenCalledTimes(count + 1)
    return onSave.mock.calls[count][0]
  }
  return { container, field, input, toggle, fill, saveButton, save, available, onTest }
}

afterEach(() => {
  app?.unmount()
  app = undefined
  vi.restoreAllMocks()
  document.body.innerHTML = ''
  useLocale().setLocale('en')
})

describe('合并多行', () => {
  it('starts off for a new notification, offers only this sheet’s grids and mirrors the action into the legacy pair', async () => {
    useLocale().setLocale('zh-CN')
    const { container, field, input, toggle, fill, save } = await mount()
    await fill('name', '新规则')
    epSetSelect(container.querySelector('.meta-rule-editor__action-header .el-select'), 'send_notification')
    await flush()
    expect(input('mergeRows').checked).toBe(false)
    expect(field('mergeRowsViewId')).toBeNull()
    expect(container.textContent).toContain('短时间内触发的多行合成一条消息，点开只看这一批。条件仍逐行判断。')
    await fill('notificationUserIds', 'u1')
    await fill('notificationMessage', '备料提醒')
    await toggle()
    expect(field('notificationMessage')).toBeNull()
    expect(epOptions(field('mergeRowsViewId')).map(option => option.value)).toEqual(['grid1', 'grid2'])
    expect(epSelectValue(field('mergeRowsViewId'))).toBe('grid1')
    expect(input('mergeRowsQuietSeconds').value).toBe('10')
    expect(input('mergeRowsMaxWaitSeconds').value).toBe('60')
    expect(field('mergeRowsPreview')?.textContent).toBe('备料提醒：有 20 行待处理')
    expect(field('actionSummary')?.textContent).toContain('合并多行')
    expect(field('mergeRowsTestRunHint')?.textContent).toContain('只模拟合并消息')
    const payload = await save()
    expect(payload.actionConfig).toStrictEqual({
      userIds: ['u1'], title: '备料提醒', mergeRows: { viewId: 'grid1', quietSeconds: 10, maxWaitSeconds: 60 },
    })
    expect(payload.actions).toEqual([{ type: 'send_notification', config: payload.actionConfig }])
    await toggle()
    expect(input('notificationMessage').value).toBe('备料提醒')
    expect((await save()).actionConfig).toEqual({ userIds: ['u1'], message: '备料提醒' })
  })

  it('keeps hidden DingTalk templates and links in the draft only, and explains a templated title by its input', async () => {
    useLocale().setLocale('zh-CN')
    const { field, input, toggle, fill, save, saveButton } = await mount(rule(person))
    await fill('dingtalkPersonBodyTemplate', '已编辑 {{steps.lookup.output.count}}')
    await toggle()
    for (const key of ['personPresetForm', 'dingtalkPersonBodyTemplate', 'dingtalkPersonPublicFormViewId',
      'dingtalkPersonInternalViewId', 'personMessageSummary', 'personTitleToken-recordId']) {
      expect(field(key)).toBeNull()
    }
    const title = input('mergeRowsTitle')
    expect(title.value).toBe(person.config.titleTemplate)
    expect(title.labels?.[0]?.textContent).toContain('消息标题')
    expect(document.getElementById(title.getAttribute('aria-describedby')!)?.textContent).toContain('固定文字')
    expect(saveButton.disabled).toBe(true)
    await fill('mergeRowsTitle', '字'.repeat(200) + '📌')
    expect(saveButton.disabled).toBe(true)
    await fill('mergeRowsTitle', '字'.repeat(199) + '📌')
    expect(saveButton.disabled).toBe(false)
    await fill('mergeRowsTitle', '工单')
    expect((await save()).actionConfig).toStrictEqual({
      userIdFieldPath: 'record.owner', titleTemplate: '工单', extension,
      mergeRows: { viewId: 'grid1', quietSeconds: 10, maxWaitSeconds: 60 },
    })
    await toggle()
    expect(input('dingtalkPersonTitleTemplate').value).toBe(person.config.titleTemplate)
    expect(input('dingtalkPersonBodyTemplate').value).toBe('已编辑 {{steps.lookup.output.count}}')
    expect(epSelectValue(field('dingtalkPersonPublicFormViewId'))).toBe('form')
    expect(epSelectValue(field('dingtalkPersonInternalViewId'))).toBe('grid2')
  })

  it('allows a rule-name fallback but still requires a recipient', async () => {
    const { field, input, fill, save, saveButton } = await mount(rule({
      type: 'send_dingtalk_person_message', config: { mergeRows: { viewId: 'grid1' } },
    }))
    expect(input('mergeRows').checked).toBe(true)
    expect(field('mergeRowsPreview')?.textContent).toBe('待办提醒: 20 rows need attention')
    expect(saveButton.disabled).toBe(true)
    await fill('dingtalkPersonUserIds', 'u2')
    const config = (await save()).actionConfig
    expect(config.userIds).toEqual(['u2'])
    expect(config.mergeRows).toEqual({ viewId: 'grid1' })
  })

  it('keeps static body fields verbatim when only the merged title changes', async () => {
    const config = {
      userIds: ['u1'], titleTemplate: 'Old', body: ' Body ', bodyTemplate: ' Static ', content: 'Text',
      mergeRows: { viewId: 'grid1' },
    }
    const { fill, save } = await mount(rule({ ...person, config }))
    await fill('mergeRowsTitle', 'New')
    expect((await save()).actionConfig).toStrictEqual({ ...config, titleTemplate: 'New' })
  })

  it('retires title aliases on notification opt-out only, so the new message wins on re-merge', async () => {
    const titles = { title: 'Old', titleTemplate: 'Older' }
    const ordinary = { ...notification, config: { ...notification.config, ...titles } }
    const { toggle, fill, save } = await mount(rule(
      { ...notification, config: { userIds: ['u1'], ...titles, mergeRows: { viewId: 'grid1' } } },
      ordinary,
    ))
    await toggle()
    await fill('notificationMessage', 'New')
    expect((await save()).actions).toStrictEqual([
      { ...notification, config: { userIds: ['u1'], message: 'New' } },
      ordinary,
    ])
  })

  it('changes only recipients when merged message controls are hidden', async () => {
    const mergeRows = { viewId: 'grid1' }
    const { fill, save } = await mount(rule(
      { ...notification, config: { userIds: ['u1'], title: 'A', mergeRows } },
      { ...person, config: { userIds: ['u1'], titleTemplate: ' B ', mergeRows } },
    ))
    await fill('notificationUserIds', 'u2')
    await fill('dingtalkPersonUserIds', 'u3')
    expect((await save()).actions).toStrictEqual([
      { ...notification, config: { userIds: ['u2'], title: 'A', mergeRows } },
      { ...person, config: { userIds: ['u3'], titleTemplate: ' B ', mergeRows } },
    ])
  })

  it('requires ordinary text after opting out of a titleless notification', async () => {
    const { field, toggle, fill, saveButton, save, container, onTest } = await mount(rule({
      ...notification, config: { userIds: ['u1'], mergeRows: { viewId: 'grid1' } },
    }))
    const test = container.querySelector<HTMLButtonElement>('[data-action="test"]')!
    expect(field('mergeRowsTestRunHint')?.textContent).toContain('only simulates merged messages')
    test.click()
    expect(onTest).toHaveBeenCalledWith('rule')
    await toggle()
    expect(test.disabled).toBe(true)
    expect(saveButton.disabled).toBe(true)
    expect(field('saveBlockReasons')?.textContent).toContain('Enter a notification message')
    await fill('notificationMessage', 'One per row')
    expect((await save()).actionConfig).toStrictEqual({ userIds: ['u1'], message: 'One per row' })
  })

  it('drops stale message aliases and malformed public links when a notification opts in', async () => {
    const { toggle, fill, saveButton, save } = await mount(rule({
      ...notification, config: {
        ...notification.config, message: '{{record.name}}', title: 'Job {{recordId}}', content: '{{record.note}}',
        bodyTemplate: '{{steps.old.output.count}}', publicFormViewId: false,
      },
    }))
    await toggle()
    expect(saveButton.disabled).toBe(true)
    await fill('mergeRowsTitle', 'Job')
    expect((await save()).actionConfig).toStrictEqual({
      userIds: ['u1'], title: 'Job', extension, mergeRows: { viewId: 'grid1', quietSeconds: 10, maxWaitSeconds: 60 },
    })
  })

  it('preserves ordinary and merged configs exactly, including omitted waits and optional fields', async () => {
    const original = rule(
      { ...notification, config: { ...notification.config, message: '   {{record.name}}   ' } },
      { ...person, config: { memberGroupIds: ['g'], mergeRows: { viewId: 'grid2' }, extension } },
      { ...notification, config: { ...notification.config, title: ' 待办 ', mergeRows: { maxWaitSeconds: 90, viewId: 'grid1' } } },
    )
    const before = JSON.stringify(original.actions)
    const { container, save } = await mount(original)
    const payload = await save()
    expect(payload.actions).toStrictEqual(JSON.parse(before))
    expect(JSON.stringify(payload.actions)).toBe(before)
    expect(payload.actionConfig).toStrictEqual(original.actionConfig)
    expect(payload.actions?.[1].config.mergeRows).not.toBe(original.actions?.[1].config.mergeRows)
    expect(container.querySelectorAll('[data-field="mergeRowsViewId"]')).toHaveLength(2)
    const flow = buildAutomationFlow(original, { isZh: false })
    expect(flow.steps[1].summary).toContain('Merge rows')
    expect(flow.steps[2].summary).toContain('Merge rows')
  })

  it('keeps the single-action representation and an old static body, removing mergeRows on explicit opt-out', async () => {
    const stored = rule({
      ...person, config: { userIdFieldPath: 'owner', bodyTemplate: 'Static', titleTemplate: 'Title', mergeRows: { viewId: 'grid2' }, extension },
    })
    delete stored.actions
    const { input, save, toggle, container } = await mount(stored)
    expect(input('mergeRowsQuietSeconds').value).toBe('10')
    expect(input('mergeRowsMaxWaitSeconds').value).toBe('60')
    expect((await save()).actionConfig).toStrictEqual(stored.actionConfig)
    expect(container.querySelector<HTMLButtonElement>('[data-action="test"]')?.disabled).toBe(false)
    await toggle()
    expect((await save()).actionConfig).not.toHaveProperty('mergeRows')
  })

  it('checks whole seconds including both endpoints, blank values and the relative maximum', async () => {
    const { toggle, fill, saveButton, save } = await mount(rule(notification))
    await toggle()
    for (const value of ['', '1', '2.5', '61']) {
      await fill('mergeRowsQuietSeconds', value)
      expect(saveButton.disabled, value).toBe(true)
    }
    await fill('mergeRowsQuietSeconds', '2')
    await fill('mergeRowsMaxWaitSeconds', '2')
    expect(saveButton.disabled).toBe(false)
    await fill('mergeRowsQuietSeconds', '60')
    expect(saveButton.disabled).toBe(true)
    for (const value of ['', '59', '60.5', '301']) {
      await fill('mergeRowsMaxWaitSeconds', value)
      expect(saveButton.disabled, value).toBe(true)
    }
    await fill('mergeRowsMaxWaitSeconds', '300')
    expect((await save()).actionConfig.mergeRows).toStrictEqual({ viewId: 'grid1', quietSeconds: 60, maxWaitSeconds: 300 })
  })

  it('requires a view and never silently replaces a removed selection', async () => {
    useLocale().setLocale('zh-CN')
    const { toggle, available, field, saveButton, save } = await mount(rule(notification), [])
    await toggle()
    expect(saveButton.disabled).toBe(true)
    available.value = views
    await flush()
    expect(epSelectValue(field('mergeRowsViewId'))).toBe('grid1')
    available.value = views.filter(view => view.id !== 'grid1')
    await flush()
    expect(field('saveBlockReasons')?.textContent).toContain('原视图不可用，请重新选择')
    expect(saveButton.disabled).toBe(true)
    epSetSelect(field('mergeRowsViewId'), 'grid2')
    await flush()
    expect((await save()).actionConfig.mergeRows).toMatchObject({ viewId: 'grid2' })
  })

  it('loads an unavailable saved view as an error and preserves all other settings on reselection', async () => {
    const original = rule({ ...notification, config: { ...notification.config, mergeRows: { viewId: 'gone', quietSeconds: 12 } } })
    const { field, saveButton, save } = await mount(original)
    expect(field('saveBlockReasons')?.textContent).toContain('The original view is unavailable')
    expect(saveButton.disabled).toBe(true)
    epSetSelect(field('mergeRowsViewId'), 'grid1')
    await flush()
    expect((await save()).actionConfig.mergeRows).toStrictEqual({ viewId: 'grid1', quietSeconds: 12 })
    expect(original.actionConfig.mergeRows).toEqual({ viewId: 'gone', quietSeconds: 12 })
  })

  it('retires an unavailable legacy DingTalk link only when the batch view is selected again', async () => {
    const { field, saveButton, save } = await mount(rule({
      ...person, config: { userIds: ['u1'], internalViewId: 'gone', mergeRows: { viewId: 'grid1' } },
    }))
    expect(saveButton.disabled).toBe(true)
    expect(field('saveBlockReasons')?.textContent).toContain('The original view is unavailable')
    epSetSelect(field('mergeRowsViewId'), 'grid1')
    await flush()
    expect((await save()).actionConfig).toStrictEqual({ userIds: ['u1'], mergeRows: { viewId: 'grid1' } })
  })

  it('blocks an incompatible trigger change, allowing an explicit opt-out or a switch back', async () => {
    const { toggle, input, field, fill, saveButton, save } = await mount(rule(notification))
    await toggle()
    await fill('mergeRowsQuietSeconds', '18')
    epSetSelect(field('triggerType'), 'record.deleted')
    await flush()
    expect(field('saveBlockReasons')?.textContent).toContain('This trigger cannot merge rows')
    expect(input('mergeRows').checked).toBe(true)
    expect(saveButton.disabled).toBe(true)
    epSetSelect(field('triggerType'), 'form.submitted')
    await flush()
    expect((await save()).actionConfig.mergeRows).toMatchObject({ quietSeconds: 18 })
    await toggle()
    epSetSelect(field('triggerType'), 'schedule.interval')
    await flush()
    expect(field('mergeRows')).toBeNull()
  })

  it('only offers the checkbox on eligible top-level sends, and rejects step dependencies in the saved rule', async () => {
    const { container, field, toggle, saveButton } = await mount(rule(notification,
      { type: 'send_dingtalk_group_message', config: { destinationId: 'group', titleTemplate: 'T', bodyTemplate: '{{steps.send.output.count}}' } },
      { type: 'condition_branch', config: { branches: [{ key: 'a', actions: [{ type: notification.type, config: { userIds: ['u'], message: 'Hello' } }] }] } },
    ))
    expect(container.querySelectorAll('[data-field="mergeRows"]')).toHaveLength(2)
    expect(field('branchNotificationUserIds')).not.toBeNull()
    await toggle()
    expect(saveButton.disabled).toBe(true)
    expect(field('saveBlockReasons')?.textContent).toContain('step output references')
  })

  it('blocks unsupported saved keys and a named send step without silently rewriting them', async () => {
    const { field, toggle, saveButton } = await mount(rule({
      ...notification, config: { ...notification.config, stepKey: 'send', mergeRows: { viewId: 'grid1', extra: true } },
    }))
    expect(field('saveBlockReasons')?.textContent).toContain('merge configuration is unsupported')
    expect(saveButton.disabled).toBe(true)
    await toggle()
    await toggle()
    expect(field('saveBlockReasons')?.textContent).toContain('step output references')
    expect(saveButton.disabled).toBe(true)
  })

  it('uses the server trigger allowlist', () => {
    const triggers: AutomationTriggerType[] = [
      'record.created', 'record.updated', 'field.value_changed', 'form.submitted', 'schedule.date_field',
      'record.deleted', 'field.changed', 'schedule.cron', 'schedule.interval', 'approval.completed',
      'approval.task_created', 'webhook.received', 'integration.run_finished',
    ]
    expect(triggers.filter(canMergeRows)).toEqual(triggers.slice(0, 5))
  })
})

describe('merged DingTalk groups', () => {
  const group: AutomationAction = {
    type: 'send_dingtalk_group_message',
    config: {
      destinationId: 'group', titleTemplate: '工单 {{recordId}}', bodyTemplate: '正文 {{record.owner}}',
      publicFormViewId: 'form', internalViewId: 'grid2', extension,
    },
  }

  it('keeps destinations editable, previews without a count and restores the per-row inputs on opt-out', async () => {
    useLocale().setLocale('zh-CN')
    const { container, field, input, fill, toggle, saveButton, save } = await mount(rule(group))
    await fill('dingtalkBodyTemplate', '编辑中 {{record.owner}}')
    await toggle()
    expect(field('dingtalkDestinationPickerId')).not.toBeNull()
    for (const key of ['groupPresetForm', 'dingtalkTitleTemplate', 'dingtalkBodyTemplate', 'groupBodyToken-recordId',
      'publicFormViewId', 'internalViewId', 'groupMessageSummary']) expect(field(key)).toBeNull()
    expect(saveButton.disabled).toBe(true)
    await fill('mergeRowsTitle', '工单')
    expect(field('mergeRowsPreview')?.textContent).toBe('工单：有一批记录待处理')
    expect(container.textContent).toContain('只能看到自己有权查看的行')
    expect(field('actionSummary')?.textContent).toContain('合并多行 · 工单')
    expect((await save()).actionConfig).toStrictEqual({
      destinationId: 'group', titleTemplate: '工单', extension,
      mergeRows: { viewId: 'grid1', quietSeconds: 10, maxWaitSeconds: 60 },
    })
    await toggle()
    expect(input('dingtalkTitleTemplate').value).toBe(group.config.titleTemplate)
    expect(input('dingtalkBodyTemplate').value).toBe('编辑中 {{record.owner}}')
    expect(epSelectValue(field('publicFormViewId'))).toBe('form')
    expect(epSelectValue(field('internalViewId'))).toBe('grid2')
  })

  it('round-trips single and plural destinations, omitted waits, padded text, aliases and extensions', async () => {
    const merged = {
      destinationIdFieldPath: 'owner', bodyTemplate: '  Body  ', title: '  Title  ', content: '  Backup  ',
      mergeRows: { maxWaitSeconds: 70, viewId: 'grid1' }, publicFormViewId: '', extension,
    }
    const source = rule(
      { ...group, config: merged },
      { ...group, config: { destinationIds: ['g'], mergeRows: { viewId: 'grid2' }, extension } },
      { ...group, config: { destinationId: 'g', titleTemplate: '  Title  ', bodyTemplate: '  Body  ', extension } },
    )
    const before = JSON.stringify(source.actions)
    const { fill, save } = await mount(source)
    expect(JSON.stringify((await save()).actions)).toBe(before)
    await fill('dingtalkDestinationFieldPath', 'record.team')
    expect((await save()).actionConfig).toStrictEqual({
      ...merged, destinationIdFieldPath: 'record.team', destinationIdFieldPaths: ['record.team'],
    })
    expect(JSON.stringify(source.actions)).toBe(before)
  })

  it('still requires a group or a field when the name supplies the title', async () => {
    const { field, fill, saveButton, save } = await mount(rule({ ...group, config: { mergeRows: { viewId: 'grid2' } } }))
    expect(field('mergeRowsPreview')?.textContent).toBe('待办提醒: A batch of records needs attention')
    expect(saveButton.disabled).toBe(true)
    await fill('dingtalkDestinationFieldPath', 'owner')
    expect((await save()).actionConfig).toStrictEqual({
      destinationIdFieldPath: 'record.owner', destinationIdFieldPaths: ['record.owner'], mergeRows: { viewId: 'grid2' },
    })
  })

  it('shows stored group text on opt-out even when only the old aliases were saved', async () => {
    const config = { destinationId: 'g', title: 'Title', content: 'Body', extension }
    const { input, toggle, save } = await mount(rule(
      { ...group, config: { ...config, mergeRows: { viewId: 'grid1' } } },
      { ...group, config },
    ))
    await toggle()
    expect(input('dingtalkTitleTemplate').value).toBe('Title')
    expect(input('dingtalkBodyTemplate').value).toBe('Body')
    expect((await save()).actions?.map(action => action.config)).toStrictEqual([
      { destinationId: 'g', titleTemplate: 'Title', bodyTemplate: 'Body', extension },
      config,
    ])
  })

  it('keeps singular destinations even beside a different or empty plural list', async () => {
    const mergeRows = { viewId: 'grid1' }
    const config = { destinationId: 'g', destinationIds: [], mergeRows }
    const other = { destinationId: 'a', destinationIds: ['b'], destinationIdFieldPaths: [], destinationIdFieldPath: 'owner', mergeRows }
    const { container, save } = await mount(rule({ ...group, config }, { ...group, config: other }))
    expect(container.querySelectorAll('[data-group-destination]')).toHaveLength(3)
    expect(container.querySelector('[data-group-destination-field="owner"]')).not.toBeNull()
    expect((await save()).actions?.map(action => action.config)).toStrictEqual([config, other])
  })
})

describe('one approval per batch', () => {
  const templateId = 'fcae3d43-9737-4a80-8696-713ad70c0771'
  const ordinary: AutomationAction = {
    type: 'start_approval',
    config: {
      templateId: 'ordinary', formDataMapping: { manager: 'owner' }, requester: { mode: 'rule_creator' },
      resultWriteback: { approverField: 'owner', onNonApproved: false }, formData: { note: '  fixed  ' }, extension,
    },
  }
  const batch: AutomationAction = {
    type: 'start_approval',
    config: { batchApprovalPin: 'server-version', mergeRows: { maxWaitSeconds: 80, templateId } },
  }

  function workflowClient() {
    const client = new MultitableApiClient({ fetchFn: vi.fn(async () => new Response('{}')) })
    vi.spyOn(client, 'getBatchWorkflowSettings').mockResolvedValue({ templateId })
    vi.spyOn(client, 'getBatchWorkflowForm').mockResolvedValue({
      definitionId: 'published', template: { id: templateId, name: '备料流程', formFields: [] },
    })
    return client
  }

  it('leaves ordinary approvals alone and isolates hidden mappings, requester, form and writeback while editing', async () => {
    useLocale().setLocale('zh-CN')
    const client = workflowClient()
    const { container, input, field, toggle, save, fill, saveButton } = await mount(rule(ordinary), views, { client })
    expect((await save()).actions).toStrictEqual([ordinary])
    expect(client.getBatchWorkflowSettings).not.toHaveBeenCalled()
    expect(container.textContent).toContain('整批发起一个审批')
    expect(container.textContent).toContain('短时间内触发的多行合成一个审批，和手工"批量下推"一样。')
    await fill('approvalMappingKey', 'reviewer')
    await toggle()
    expect(client.getBatchWorkflowSettings).toHaveBeenCalledWith('s')
    for (const name of ['approvalTemplateId', 'approvalMappingKey', 'approvalMappingValue',
      'resultWritebackStatusField', 'resultWritebackApproverField', 'mergeRowsViewId', 'mergeRowsTitle']) {
      expect(field(name)).toBeNull()
    }
    const notice = field('mergeApprovalNotice')?.textContent
    expect(notice).toContain('唯一的动作')
    expect(notice).toContain('只有规则创建人可以修改或启用')
    expect(notice).toContain('审批还没结束时再次触发，会跳过')
    expect(field('mergeRowsTestRunHint')?.textContent).toContain('不会创建审批')
    expect(field('actionSummary')?.textContent).toBe('整批审批')
    expect(container.querySelector('[data-action="add-action"]')).toBeNull()
    expect(saveButton.disabled).toBe(true)
    expect(epOptions(field('mergeRowsTemplateId')).map(option => option.textContent)).toEqual(['备料流程'])
    epSetSelect(field('mergeRowsTemplateId'), templateId)
    await flush()
    await fill('mergeRowsQuietSeconds', '1')
    expect(saveButton.disabled).toBe(true)
    await fill('mergeRowsQuietSeconds', '15')
    await fill('mergeRowsMaxWaitSeconds', '14')
    expect(saveButton.disabled).toBe(true)
    await fill('mergeRowsMaxWaitSeconds', '25')
    const payload = await save()
    expect(payload.executionMode).toBe('workflow_job_v1')
    expect(payload.actionConfig).toStrictEqual({ mergeRows: { templateId, quietSeconds: 15, maxWaitSeconds: 25 } })
    expect(payload.actions).toStrictEqual([{ type: 'start_approval', config: payload.actionConfig }])
    await toggle()
    expect(input('approvalMappingKey').value).toBe('reviewer')
    expect((await save()).actionConfig).toStrictEqual({ ...ordinary.config, formDataMapping: { reviewer: 'owner' } })
  })

  it('echoes the pin on untouched and timing-only edits and omits it for explicit reselection of the same workflow', async () => {
    const client = workflowClient()
    const source = rule(batch)
    const before = JSON.stringify(source.actions)
    const { container, field, input, fill, save, saveButton, onTest } = await mount(source, views, { client })
    expect(container.textContent).not.toContain('server-version')
    expect(input('mergeRowsQuietSeconds').value).toBe('10')
    expect(input('mergeRowsMaxWaitSeconds').value).toBe('80')
    expect(epSelectValue(field('mergeRowsTemplateId'))).toBe(templateId)
    expect(JSON.stringify((await save()).actions)).toBe(before)
    container.querySelector<HTMLButtonElement>('[data-action="test"]')!.click()
    expect(onTest).toHaveBeenCalledWith('rule')
    await fill('mergeRowsMaxWaitSeconds', '90')
    const mergeRows = { maxWaitSeconds: 90, templateId }
    expect((await save()).actionConfig).toStrictEqual({ ...batch.config, mergeRows })
    field('mergeApprovalReselect')!.click()
    await flush()
    expect(saveButton.disabled).toBe(true)
    expect(client.getBatchWorkflowSettings).toHaveBeenCalledTimes(2)
    epSetSelect(field('mergeRowsTemplateId'), templateId)
    await flush()
    const newVersion = await save()
    expect(newVersion.actionConfig).toStrictEqual({ mergeRows })
    expect(newVersion.actions).toStrictEqual([{ type: 'start_approval', config: { mergeRows } }])
    expect(JSON.stringify(source.actions)).toBe(before)
  })

  it('copies a workflow and omitted waits without either representation of the original pin', async () => {
    const seedRule = { ...rule(batch), actions: [batch] }
    const before = JSON.stringify(seedRule)
    const { save } = await mount(undefined, views, { client: workflowClient(), seedRule })
    const payload = await save()
    expect(payload.actionConfig).toStrictEqual({ mergeRows: batch.config.mergeRows })
    expect(payload.actions).toStrictEqual([{ type: batch.type, config: payload.actionConfig }])
    expect(JSON.stringify(seedRule)).toBe(before)
  })

  it('retires the pin and batch settings on opt-out of a saved legacy single action', async () => {
    const source = rule(batch)
    delete source.actions
    const { container, field, fill, toggle, save } = await mount(source, views, { client: workflowClient() })
    expect((await save()).actionConfig).toStrictEqual(batch.config)
    await toggle()
    expect(field('mergeRowsTemplateId')).toBeNull()
    await fill('approvalTemplateId', 'ordinary')
    container.querySelector<HTMLButtonElement>('.meta-rule-editor__action-config .meta-rule-editor__btn')!.click()
    await flush()
    await fill('approvalMappingKey', 'manager')
    epSetSelect(field('approvalMappingValue'), 'owner')
    await flush()
    expect((await save()).actionConfig).toStrictEqual({ templateId: 'ordinary', formDataMapping: { manager: 'owner' } })
  })

  it('blocks extra steps and incompatible triggers even for loaded rules', async () => {
    const { field, saveButton, container } = await mount(rule(batch, notification), views, { client: workflowClient() })
    expect(saveButton.disabled).toBe(true)
    expect(field('saveBlockReasons')?.textContent).toContain('only action')
    container.querySelector<HTMLButtonElement>('[data-action-index="1"] .meta-rule-editor__action-btns button:last-child')!.click()
    await flush()
    expect(saveButton.disabled).toBe(false)
    epSetSelect(field('triggerType'), 'record.deleted')
    await flush()
    expect(saveButton.disabled).toBe(true)
    expect(field('saveBlockReasons')?.textContent).toContain('Batch approval requires')
  })

  it('never silently replaces an unavailable workflow or clears the pin just because choices loaded', async () => {
    const client = workflowClient()
    const source = rule({ ...batch, config: { ...batch.config, mergeRows: { templateId: 'gone' } } })
    const { field, saveButton, save } = await mount(source, views, { client })
    expect(saveButton.disabled).toBe(true)
    expect(field('saveBlockReasons')?.textContent).toContain('selected workflow is unavailable')
    epSetSelect(field('mergeRowsTemplateId'), templateId)
    await flush()
    expect((await save()).actionConfig).toStrictEqual({ mergeRows: { templateId } })
  })

  it('explains failed reads and disabled choices, with no fallback to the global template picker', async () => {
    const client = workflowClient()
    vi.mocked(client.getBatchWorkflowSettings).mockRejectedValueOnce(new Error('BATCH_LOAD_FAILED'))
      .mockResolvedValueOnce({ templateId, ownerFieldId: 'owner' })
    const { field, container, saveButton } = await mount(rule(batch), views, { client })
    expect(saveButton.disabled).toBe(true)
    expect(container.textContent).not.toContain('BATCH_LOAD_FAILED')
    expect(field('saveBlockReasons')?.textContent).toContain('Could not load batch workflows')
    field('mergeApprovalReselect')!.click()
    await flush()
    expect(field('approvalTemplateId')).toBeNull()
    expect(epOptions(field('mergeRowsTemplateId'))[0].disabled).toBe(true)
    expect(container.textContent).toContain('owner column')
    expect(saveButton.disabled).toBe(true)
  })

  it('preserves the saved publication when retrying a failed workflow read', async () => {
    const client = workflowClient()
    vi.mocked(client.getBatchWorkflowSettings).mockRejectedValueOnce(new Error('Failed to load'))
    const { field, saveButton, save } = await mount(rule(batch), views, { client })
    expect(saveButton.disabled).toBe(true)
    field('mergeApprovalReselect')!.click()
    await flush()
    expect((await save()).actions).toStrictEqual([batch])
  })

  it('blocks an unsupported saved batch shape instead of silently dropping its keys', async () => {
    const source = rule({ ...batch, config: { ...batch.config, extension } })
    const { field, saveButton } = await mount(source, views, { client: workflowClient() })
    expect(saveButton.disabled).toBe(true)
    expect(field('saveBlockReasons')?.textContent).toContain('Unsupported batch approval settings')
    expect(source.actionConfig.extension).toBe(extension)
  })
})
