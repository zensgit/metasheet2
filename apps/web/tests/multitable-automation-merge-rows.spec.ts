import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { useLocale } from '../src/composables/useLocale'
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

async function mount(saved?: AutomationRule, initialViews: MetaView[] = views) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const available = ref(initialViews)
  const onSave = vi.fn()
  const onTest = vi.fn()
  app = createApp({ render: () => h(MetaAutomationRuleEditor, {
    sheetId: 's', visible: true, fields: [{ id: 'owner', name: 'Owner', type: 'user' }],
    views: available.value, rule: saved, onSave, onTest,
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
    expect(container.querySelectorAll('[data-field="mergeRows"]')).toHaveLength(1)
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
