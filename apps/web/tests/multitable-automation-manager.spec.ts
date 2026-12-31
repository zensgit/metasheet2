import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

const routerPushMock = vi.hoisted(() => vi.fn())

vi.mock('vue-router', () => ({
  useRouter: () => ({
    push: routerPushMock,
  }),
}))

function flushPromises() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => nextTick())
}
import MetaAutomationManager from '../src/multitable/components/MetaAutomationManager.vue'
import { MultitableApiClient } from '../src/multitable/api/client'
import { useLocale } from '../src/composables/useLocale'
import { AppRouteNames } from '../src/router/types'
import type { AutomationRule, DingTalkGroupDelivery, DingTalkPersonDelivery } from '../src/multitable/types'
import { epOptions, epSelectValue, epSelectValues, epSetSelect } from './helpers/epControls'

function fakeRule(overrides: Partial<AutomationRule> = {}): AutomationRule {
  return {
    id: 'rule_1',
    sheetId: 'sheet_1',
    name: 'Notify on create',
    triggerType: 'record.created',
    triggerConfig: {},
    actionType: 'notify',
    actionConfig: { message: 'New record!' },
    enabled: true,
    ...overrides,
  }
}

const RECIPIENT_STATUS: Record<string, { userId: string; exists: boolean; active: boolean; dingtalkLinked: boolean }> = {
  user_1: { userId: 'user_1', exists: true, active: true, dingtalkLinked: true },
  user_2: { userId: 'user_2', exists: true, active: true, dingtalkLinked: false },
  user_fake_synced: { userId: 'user_fake_synced', exists: true, active: true, dingtalkLinked: false },
  user_fake_inactive: { userId: 'user_fake_inactive', exists: true, active: false, dingtalkLinked: true },
  user_fake_roleless_linked: { userId: 'user_fake_roleless_linked', exists: true, active: true, dingtalkLinked: true },
}

function mockClient(
  rules: AutomationRule[] = [],
  options: {
    testExecution?: Record<string, unknown> | Promise<Record<string, unknown>>
    /**
     * The test-run route's failure body (#5812 and its follow-up): `{ ok:false, error:{ code, message } }`
     * with a FIXED, values-free message — the route never echoes raw error text any more.
     */
    testError?: { status: number; code: string; message: string }
    groupDeliveryErrorMessage?: string
    personDeliveryErrorMessage?: string
    rulesErrorMessage?: string | null
    stats?: Record<string, unknown>
    dingTalkGroups?: Array<Record<string, unknown>>
    /** #6155: the rule PATCH answers this error body (`{ ok:false, error:{ code, message } }`) instead of 204. */
    patchError?: { status: number; code: string; message: string }
    patchRule?: AutomationRule
    /** #6155: once a PATCH has been attempted, the rule list the SERVER answers (what it really stored). */
    rulesAfterPatch?: AutomationRule[]
    /** #6155: the rule PATCH does not answer until this settles (lets a spec look at the in-flight state). */
    patchGate?: Promise<void>
    /** 客户反馈 2026-10-21 item 1 (review round 1): the rule's run log. */
    logs?: Array<Record<string, unknown>>
    /** Holds the create request open so a second save can be attempted while the first is in flight. */
    createGate?: Promise<void>
    /** The first create answers 500; a later one succeeds. */
    failCreateOnce?: boolean
  } = {},
) {
  let patchAttempted = false
  let createAttempts = 0
  const ok = (body: unknown) => new Response(JSON.stringify({ data: body }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const apiError = (message: string) => new Response(
    JSON.stringify({ error: { code: 'INTERNAL_ERROR', message } }),
    { status: 500, headers: { 'Content-Type': 'application/json' } },
  )
  const noContent = () => new Response(null, { status: 204 })
  const personDeliveries: DingTalkPersonDelivery[] = [
    {
      id: 'dpd_1',
      localUserId: 'user_1',
      dingtalkUserId: 'dt_1',
      sourceType: 'automation',
      subject: 'Ticket rec_1 ready',
      content: 'Please review the latest changes.',
      success: true,
      status: 'success',
      createdAt: '2026-04-19T12:00:00.000Z',
      localUserLabel: 'Lin Lan',
      localUserSubtitle: 'lin@example.com',
      localUserIsActive: true,
    },
    {
      id: 'dpd_skipped',
      localUserId: 'user_unbound',
      sourceType: 'automation',
      subject: 'Ticket rec_1 ready',
      content: 'Please review the latest changes.',
      success: false,
      status: 'skipped',
      errorMessage: 'DingTalk account is not linked or user is inactive',
      createdAt: '2026-04-19T12:01:00.000Z',
      localUserLabel: 'Unbound User',
      localUserIsActive: true,
    },
  ]
  const groupDeliveries: DingTalkGroupDelivery[] = [
    {
      id: 'dgd_1',
      destinationId: 'dt_1',
      destinationName: 'Ops Group',
      sourceType: 'automation',
      subject: 'Ticket rec_1 pending',
      content: 'Please process the latest update.',
      success: true,
      createdAt: '2026-04-19T12:00:00.000Z',
    },
  ]

  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (method === 'GET' && url.includes('/dingtalk-groups')) {
      return ok({
        destinations: options.dingTalkGroups ?? [
          {
            id: 'dt_1',
            name: 'Ops Group',
            webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=test',
            enabled: true,
            sheetId: 'sheet_1',
            createdBy: 'user_1',
            createdAt: '2026-04-01T00:00:00Z',
          },
          {
            id: 'dt_2',
            name: 'Escalation Group',
            webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=test-2',
            enabled: true,
            sheetId: 'sheet_1',
            createdBy: 'user_1',
            createdAt: '2026-04-01T00:00:00Z',
          },
        ],
      })
    }
    if (method === 'POST' && url.includes('/automations/') && url.endsWith('/test')) {
      if (options.testError) {
        const { status, code, message } = options.testError
        return new Response(
          JSON.stringify({ ok: false, error: { code, message } }),
          { status, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return ok(await (options.testExecution ?? {
        id: 'exec_1',
        ruleId: 'rule_1',
        status: 'success',
        triggeredBy: 'test',
        triggeredAt: '2026-04-21T00:00:00.000Z',
        duration: 32,
        steps: [],
      }))
    }
    // 客户反馈 2026-10-21 item 1 (review round 1): the sender-side recipient preflight (booleans only).
    if (method === 'POST' && url.includes('/automations/dingtalk-person-recipient-status')) {
      const body = JSON.parse(init?.body as string) as { userIds: string[] }
      return ok({ items: body.userIds.map((userId) => RECIPIENT_STATUS[userId] ?? { userId, exists: false, active: false, dingtalkLinked: false }) })
    }
    if (method === 'GET' && url.includes('/automations')) {
      if (url.includes('/logs')) return ok({ executions: options.logs ?? [] })
      if (url.includes('/dingtalk-group-deliveries')) {
        if (options.groupDeliveryErrorMessage) return apiError(options.groupDeliveryErrorMessage)
        return ok({ deliveries: groupDeliveries })
      }
      if (url.includes('/dingtalk-person-deliveries')) {
        if (options.personDeliveryErrorMessage) return apiError(options.personDeliveryErrorMessage)
        return ok({ deliveries: personDeliveries })
      }
      if (url.endsWith('/stats')) {
        return ok(options.stats ?? { total: 1, success: 1, failed: 0, skipped: 0, avgDuration: 32 })
      }
      if (options.rulesErrorMessage !== undefined) {
        if (options.rulesErrorMessage === null) {
          return new Response(JSON.stringify({}), { status: 500, headers: { 'Content-Type': 'application/json' } })
        }
        return apiError(options.rulesErrorMessage)
      }
      return ok({ rules: patchAttempted && options.rulesAfterPatch ? options.rulesAfterPatch : rules })
    }
    if (method === 'POST' && url.includes('/automations')) {
      const body = JSON.parse(init?.body as string)
      if (options.createGate) await options.createGate
      createAttempts += 1
      if (options.failCreateOnce && createAttempts === 1) return apiError('save failed')
      return ok({
        rule: {
          id: 'rule_new',
          sheetId: 'sheet_1',
          enabled: true,
          createdAt: '2026-04-21T00:00:00.000Z',
          updatedAt: '2026-04-21T00:00:00.000Z',
          ...body,
        },
      })
    }
    if (method === 'PATCH' && url.includes('/automations/')) {
      patchAttempted = true
      if (options.patchGate) await options.patchGate
      if (options.patchError) {
        const { status, code, message } = options.patchError
        return new Response(
          JSON.stringify({ ok: false, error: { code, message } }),
          { status, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (options.patchRule) return ok({ rule: options.patchRule })
      return noContent()
    }
    if (method === 'DELETE' && url.includes('/automations/')) {
      return noContent()
    }
    return ok({})
  })
  const client = new MultitableApiClient({ fetchFn })
  client.listFormShareCandidates = vi.fn(async () => ({
    items: [
      {
        subjectType: 'user',
        subjectId: 'user_1',
        label: 'Lin Lan',
        subtitle: 'lin@example.com',
        isActive: true,
        dingtalkBound: true,
        dingtalkGrantEnabled: true,
        dingtalkPersonDeliveryAvailable: true,
      },
      {
        subjectType: 'user',
        subjectId: 'user_2',
        label: 'Zhao Ming',
        subtitle: 'zhao@example.com',
        isActive: true,
        dingtalkBound: false,
        dingtalkGrantEnabled: false,
        dingtalkPersonDeliveryAvailable: false,
      },
      {
        subjectType: 'member-group',
        subjectId: 'group_1',
        label: 'Sales Team',
        subtitle: '3 members',
        isActive: true,
        dingtalkBound: null,
        dingtalkGrantEnabled: null,
        dingtalkPersonDeliveryAvailable: null,
      },
    ],
    total: 3,
    limit: 8,
    query: '',
  }))
  return { client, fetchFn }
}

// Every manager is unmounted after its test, as in multitable-automation-rule-editor.spec.ts. The locale is one
// shared ref, so a manager left mounted is rendered again by each later setLocale(...): a zh test late in the
// file paid for about a hundred of them inside its own 5 s limit.
const mountedApps: Array<{ unmount: () => void }> = []

function mount(props: Record<string, unknown>) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({ render: () => h(MetaAutomationManager, props) })
  app.mount(container)
  mountedApps.push(app)
  return { container, app }
}

const fields = [
  { id: 'fld_1', name: 'Status', type: 'select' },
  { id: 'fld_2', name: 'Name', type: 'string' },
  { id: 'assigneeUserIds', name: 'Assignees', type: 'user' },
  { id: 'reviewerUserId', name: 'Reviewer', type: 'user' },
  { id: 'watcherGroupIds', name: 'Watcher groups', type: 'link', property: { refKind: 'member-group' } },
  { id: 'escalationGroupId', name: 'Escalation group', type: 'member-group' },
]

const views = [
  { id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid' },
  {
    id: 'view_form',
    sheetId: 'sheet_1',
    name: 'Public Form',
    type: 'form',
    config: { publicForm: { enabled: true, publicToken: 'pub_view_form' } },
  },
]

const viewsWithMissingPublicToken = [
  views[0],
  {
    ...views[1],
    config: { publicForm: { enabled: true, publicToken: '' } },
  },
]

const viewsWithProtectedPublicFormWithoutAllowlist = [
  views[0],
  {
    ...views[1],
    config: { publicForm: { enabled: true, publicToken: 'pub_view_form', accessMode: 'dingtalk' } },
  },
]

const viewsWithProtectedPublicFormAllowlist = [
  views[0],
  {
    ...views[1],
    config: {
      publicForm: {
        enabled: true,
        publicToken: 'pub_view_form',
        accessMode: 'dingtalk',
        allowedMemberGroupIds: ['group_1'],
      },
    },
  },
]

const viewsWithGrantedPublicFormAllowlist = [
  views[0],
  {
    ...views[1],
    config: {
      publicForm: {
        enabled: true,
        publicToken: 'pub_view_form',
        accessMode: 'dingtalk_granted',
        allowedUserIds: ['user_1'],
      },
    },
  },
]

describe('MetaAutomationManager', () => {
  const originalClipboard = navigator.clipboard

  beforeEach(() => {
    useLocale().setLocale('en')
    routerPushMock.mockClear()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
    })
  })

  afterEach(() => {
    for (const app of mountedApps.splice(0)) app.unmount()
    useLocale().setLocale('en')
    document.body.innerHTML = ''
    vi.restoreAllMocks()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    })
  })

  it('a scheduled rule with connection steps is described in words', async () => {
    useLocale().setLocale('zh-CN')
    const { client } = mockClient([fakeRule({
      triggerType: 'schedule.cron', actionType: 'call_connection',
      actions: [{ type: 'call_connection', config: {} }, { type: 'transform_records', config: {} }],
    })])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    const text = container.querySelector('.meta-automation__card-desc')?.textContent ?? ''
    expect(text).toContain('读取外部连接')
    expect(text).not.toMatch(/schedule|call_connection|transform_records/)
  })

  it('marks a disabled rule for colleagues only when the creator offered its write-back', async () => {
    useLocale().setLocale('zh-CN')
    const rowInput = { columns: { code: 'fld_2' }, writeBack: { fld_1: 'status' } }
    const offered = { rowInput: { ...rowInput, forEditors: true } }
    const { client } = mockClient([
      fakeRule({ id: 'shared', enabled: false, actions: [
        { type: 'notify', config: {} }, { type: 'call_connection', config: offered },
      ] }),
      fakeRule({ id: 'single', enabled: false, actionType: 'call_connection', actionConfig: offered }),
      fakeRule({ id: 'private', enabled: false, actionType: 'call_connection', actionConfig: { rowInput } }),
    ])
    const { container, app } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    const card = (id: string) => container.querySelector(`[data-automation-rule="${id}"]`)!.textContent
    expect(card('shared')).toContain('已停用')
    expect(card('shared')).toContain('同事可用')
    expect(card('single')).toContain('同事可用')
    expect(card('private')).not.toContain('同事可用')
    app.unmount()
  })

  it('describes a condition branch with its localized action name', async () => {
    useLocale().setLocale('zh-CN')
    const config = { branches: [{ key: 'few', conditions: { conjunction: 'AND', conditions: [] }, actions: [] }] }
    const { client } = mockClient([fakeRule({
      actionType: 'condition_branch',
      actionConfig: config,
      actions: [{ type: 'condition_branch', config }],
    })])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    const text = container.querySelector('.meta-automation__card-desc')?.textContent ?? ''
    expect(text).toContain('条件分支')
    expect(text).not.toContain('condition_branch')
  })

  it('renders rule list when visible', async () => {
    const { client } = mockClient([fakeRule()])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const cards = container.querySelectorAll('[data-automation-rule]')
    expect(cards.length).toBe(1)
    expect(container.querySelector('.meta-automation__card-name')?.textContent).toBe('Notify on create')
    expect(container.querySelector('.meta-automation__card-desc')?.textContent).toContain('Send notification')
  })

  it('opens the read-only flow view for a rule from its card (integration assistant 1a, R-99 ③)', async () => {
    const { client } = mockClient([fakeRule({ actions: [{ type: 'lock_record', config: { locked: true } }] })])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const open = container.querySelector('[data-automation-flow-view-open="true"]') as HTMLButtonElement
    expect(open.textContent).toContain('Flow view')
    expect(document.querySelector('[data-automation-flow-view]')).toBeNull()
    open.click()
    await flushPromises()

    const view = document.querySelector('[data-automation-flow-view]') as HTMLElement
    expect(view.querySelector('[data-flow-rule-name]')?.textContent).toBe('Notify on create')
    expect(Array.from(view.querySelectorAll('[data-flow-step]')).map((el) => (el as HTMLElement).dataset.stepKey)).toEqual(['0'])
    ;(view.querySelector('[data-flow-close]') as HTMLButtonElement).click()
    await flushPromises()
    expect(document.querySelector('[data-automation-flow-view]')).toBeNull()
  })

  it('localizes zh-CN manager card chrome while preserving raw rule data and selectors', async () => {
    useLocale().setLocale('zh-CN')
    const { client } = mockClient([
      fakeRule({
        name: 'Raw 规则名',
        triggerType: 'field.changed',
        triggerConfig: { fieldId: 'fld_1' },
        actionType: 'update_field',
        actionConfig: { fieldId: 'fld_2', value: 'Done' },
        enabled: false,
      }),
    ], { stats: { total: 4, success: 1, failed: 3, skipped: 0, avgDuration: 32 } })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    await flushPromises()

    const card = container.querySelector('[data-automation-rule="rule_1"]') as HTMLElement
    expect(container.querySelector('.meta-automation__title')?.textContent).toBe('自动化')
    expect(card).not.toBeNull()
    expect(card.getAttribute('data-automation-rule')).toBe('rule_1')
    expect(card.querySelector('.meta-automation__card-name')?.textContent).toBe('Raw 规则名')
    expect(card.querySelector('.meta-automation__card-desc')?.textContent).toContain('当“Status”变化时 → 更新“Name”')
    expect(card.querySelector('.meta-automation__toggle')?.textContent).toContain('已停用')
    expect(card.querySelector('.meta-automation__stat--success')?.textContent).toBe('1 成功')
    expect(card.querySelector('.meta-automation__stat--failed')?.textContent).toBe('3 失败')
    expect(card.querySelector('[data-automation-edit="true"]')?.textContent).toContain('编辑')
    expect(card.querySelector('[data-automation-delete="true"]')?.textContent).toContain('删除')
  })

  it('localizes zh-CN quick legacy form chrome without translating raw data attributes', async () => {
    useLocale().setLocale('zh-CN')
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('[data-automation-new-rule="quick"]') as HTMLButtonElement
    expect(addBtn.textContent).toContain('快速旧版表单')
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    expect(container.querySelector('.meta-automation__form-title')?.textContent).toContain('新建自动化')
    expect(nameInput.placeholder).toBe('自动化名称')
    // F9: these values used to be the v0 aliases (notify / update_field), which the executor has NO
    // dispatch case for — the quick form was minting rules that could never run. The expectation below
    // is the corrected one; the labels are unchanged ('发送通知' covers both).
    expect(epSelectValue(actionSelect)).toBe('send_notification')
    expect(epOptions(actionSelect).map((option) => option.value)).toEqual([
      'send_notification',
      'update_record',
      'send_dingtalk_group_message',
      'send_dingtalk_person_message',
    ])
    expect(actionSelect.textContent).toContain('发送通知')
    expect((container.querySelector('[data-automation-field="notifyRecipientSearch"]') as HTMLInputElement).placeholder).toBe('输入姓名或邮箱搜索')
    expect((container.querySelector('[data-automation-field="notifyUserIds"]') as HTMLInputElement).placeholder).toBe('用户 ID，逗号或换行分隔')
    expect((container.querySelector('[data-automation-field="notifyMessage"]') as HTMLInputElement).placeholder).toBe('通知内容')
    // UF-4 shape adaptation: el-drawer's built-in close button carries a localized aria-label by
    // design; the guard below still asserts the AUTHORED surface adds no aria-label noise.
    expect(container.querySelectorAll('[aria-label]:not(.el-drawer__close-btn)')).toHaveLength(0)
    expect(container.querySelectorAll('[title]')).toHaveLength(0)
    expect(container.querySelectorAll('[placeholder]')).toHaveLength(4) // name + recipient search + manual recipient ids + message

    epSetSelect(actionSelect, 'update_record')
    await nextTick()

    const targetField = container.querySelector('[data-automation-field="targetFieldId"]') as HTMLElement
    const targetValue = container.querySelector('[data-automation-field="targetValue"]') as HTMLInputElement
    expect(epSelectValue(targetField)).toBe('')
    expect(targetValue.placeholder).toBe('新值')
    expect(container.querySelector('.meta-automation__btn--primary')?.textContent).toContain('创建')
    expect(container.querySelectorAll('[placeholder]')).toHaveLength(2)
  })

  it('labels merged actions on each card and only offers links for ordinary messages', async () => {
    useLocale().setLocale('zh-CN')
    const mergeRows = { viewId: 'view_grid' }
    const { client } = mockClient([
      fakeRule({
        actionType: 'send_notification',
        actionConfig: { userIds: ['user_1'], mergeRows },
      }),
      fakeRule({
        id: 'rule_2',
        actionType: 'send_dingtalk_group_message',
        actionConfig: { destinationId: 'dt_1', publicFormViewId: 'view_form' },
        actions: [
          { type: 'send_dingtalk_group_message', config: { destinationId: 'dt_1', publicFormViewId: 'view_form' } },
          { type: 'send_dingtalk_person_message', config: { userIds: ['user_1'], mergeRows, internalViewId: 'view_grid' } },
          { type: 'send_dingtalk_group_message', config: { destinationId: 'dt_2', mergeRows, internalViewId: 'view_grid' } },
        ],
      }),
      fakeRule({
        id: 'rule_3',
        actionType: 'start_approval',
        actionConfig: { mergeRows: { templateId: 'workflow' }, batchApprovalPin: 'stored-pin' },
      }),
      fakeRule({
        id: 'rule_4',
        actionType: 'start_approval',
        actionConfig: { templateId: 'ordinary' },
      }),
    ])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    const summary = (id: string) => container.querySelector(`[data-automation-rule="${id}"] .meta-automation__card-desc`)?.textContent
    expect(summary('rule_1')).toContain('发送通知 · 合并多行')
    expect(summary('rule_2')).toContain('发送钉钉个人消息 · 合并多行')
    expect(summary('rule_2')).toContain('发送钉钉群消息 · 合并多行')
    expect(summary('rule_2')).not.toContain('Grid')
    expect(summary('rule_3')).toContain('整批审批')
    expect(summary('rule_3')).not.toContain('stored-pin')
    expect(summary('rule_4')).toContain('发起审批')
    expect(container.querySelector('[data-automation-card-link="internal-view:view_grid"]')).toBeNull()
    expect(container.querySelector('[data-automation-card-link="public-form:view_form"]')).not.toBeNull()
    useLocale().setLocale('en')
    await nextTick()
    expect(summary('rule_2')).toContain('Send DingTalk person message · Merge rows')
    expect(summary('rule_2')).toContain('Send DingTalk group message · Merge rows')
    expect(summary('rule_3')).toContain('Batch approval')
    expect(summary('rule_4')).toContain('Start approval')
  })

  it('routes a merged rule to the full editor even when opened through quick edit', async () => {
    const rule = fakeRule({
      actionType: 'send_notification',
      actionConfig: { userIds: ['user_1'], mergeRows: { viewId: 'view_grid' } },
    })
    const { client } = mockClient([rule])
    const { container, app } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    const { setupState } = app._instance!.subTree.component as unknown as {
      setupState: { openEditForm(rule: AutomationRule): void }
    }
    setupState.openEditForm(rule)
    await flushPromises()
    expect(container.querySelector('[data-automation-field="name"]')).toBeNull()
    expect(container.querySelector<HTMLInputElement>('[data-field="name"]')?.value).toBe(rule.name)
  })

  it('localizes zh-CN card-level DingTalk links and preserves raw access summaries', async () => {
    useLocale().setLocale('zh-CN')
    const zhViews = [
      { id: 'view_grid', sheetId: 'sheet_1', name: '内部视图', type: 'grid' },
      {
        id: 'view_form',
        sheetId: 'sheet_1',
        name: '我的视图',
        type: 'form',
        config: { publicForm: { enabled: true, publicToken: 'pub_view_form' } },
      },
    ]
    const { client } = mockClient([
      fakeRule({
        actionType: 'send_dingtalk_group_message',
        actionConfig: {
          destinationId: 'dt_1',
          publicFormViewId: 'view_form',
          internalViewId: 'view_grid',
        },
      }),
    ])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views: zhViews, client })
    await flushPromises()

    const desc = container.querySelector('[data-automation-rule="rule_1"] .meta-automation__card-desc')
    expect(desc?.textContent).toContain('公开表单：我的视图')
    expect(desc?.textContent).toContain('内部处理：内部视图')
    expect(container.querySelector('[data-automation-card-link="public-form:view_form"]')?.textContent)
      .toContain('打开公开表单：我的视图')
    expect(container.querySelector('[data-automation-card-link="internal-view:view_grid"]')?.textContent)
      .toContain('打开内部处理视图：内部视图')
    expect(container.querySelector('[data-automation-card-link-audience="public-form:view_form"]')?.textContent)
      .toContain('允许范围：Anyone with the link can submit')
    expect(container.querySelector('[data-automation-card-link-access="public-form:view_form"]')?.getAttribute('data-access-level'))
      .toBe('public')
  })

  it('localizes zh-CN DingTalk inline form chrome while preserving raw token insertion values', async () => {
    useLocale().setLocale('zh-CN')
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('[data-automation-new-rule="quick"]') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    expect(container.textContent).toContain('消息预设')
    expect(container.textContent).toContain('表单填写')
    expect(container.textContent).toContain('搜索并添加用户或成员组')
    expect(container.textContent).toContain('模板令牌')
    expect((container.querySelector('[data-automation-field="dingtalkPersonUserSearch"]') as HTMLInputElement).placeholder)
      .toBe('按姓名、登录名、邮箱、成员组或主体 ID 搜索')
    expect((container.querySelector('[data-automation-field="dingtalkPersonRecipientFieldPath"]') as HTMLInputElement).placeholder)
      .toBe('例如：record.assigneeUserIds, record.reviewerUserId')
    expect((container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement).placeholder)
      .toBe('支持 {{record.xxx}}、{{recordId}}、{{sheetId}}、{{actorId}}')
    expect(container.querySelector('[data-automation-token="person-title-recordId"]')?.textContent).toContain('记录 ID')
    expect(container.querySelector('[data-automation-token="person-body-recordField"]')?.textContent).toContain('记录字段')

    const titleInput = container.querySelector('[data-automation-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement
    titleInput.value = '{{record}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    expect(container.textContent).toContain('未知占位符 {{record}}')

    const presetBtn = container.querySelector('[data-automation-preset="person-both"]') as HTMLButtonElement
    presetBtn.click()
    await flushPromises()

    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    expect(titleInput.value).toBe('{{recordId}} 待填写并处理')
    expect(bodyInput.value).toContain('请先填写所需信息')

    bodyInput.value = '处理 {{record.xxx}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const summary = container.querySelector('[data-automation-summary="person"]')
    expect(summary?.textContent).toContain('消息摘要')
    expect(summary?.textContent).toContain('渲染正文')
    expect(summary?.textContent).toContain('处理 示例字段值')
    // UF-4 shape adaptation: el-drawer's built-in close button carries a localized aria-label by
    // design; the guard below still asserts the AUTHORED surface adds no aria-label noise.
    expect(container.querySelectorAll('[aria-label]:not(.el-drawer__close-btn)')).toHaveLength(0)
    expect(container.querySelectorAll('[title]')).toHaveLength(0)
    expect(container.querySelectorAll('[placeholder]')).toHaveLength(8)
  })

  it('localizes zh-CN frontend fallback errors from the automation composable at event time', async () => {
    useLocale().setLocale('zh-CN')
    const client = {
      listDingTalkGroups: vi.fn(async () => []),
      listAutomationRules: vi.fn(async () => {
        throw {}
      }),
    } as unknown as MultitableApiClient
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    expect(container.querySelector('.meta-automation__error')?.textContent).toBe('加载自动化规则失败')
  })

  it('scrolls a load error into view, and still shows it when the page cannot scroll', async () => {
    useLocale().setLocale('zh-CN')
    const scroll = vi.fn()
    const proto = HTMLElement.prototype as { scrollIntoView?: unknown }
    const previous = Object.getOwnPropertyDescriptor(proto, 'scrollIntoView')
    Object.defineProperty(proto, 'scrollIntoView', { configurable: true, value: scroll })
    const failingClient = {
      listDingTalkGroups: vi.fn(async () => []),
      listAutomationRules: vi.fn(async () => { throw {} }),
    } as unknown as MultitableApiClient
    try {
      const shown = mount({ visible: true, sheetId: 'sheet_1', fields, views, client: failingClient })
      await flushPromises()
      const error = shown.container.querySelector('[data-field="managerError"]')
      expect(error?.textContent).toBe('加载自动化规则失败')
      expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
      expect(scroll.mock.instances[0]).toBe(error)
      shown.app.unmount()
      shown.container.remove()

      delete proto.scrollIntoView
      const plain = mount({ visible: true, sheetId: 'sheet_1', fields, views, client: failingClient })
      await flushPromises()
      expect(plain.container.querySelector('[data-field="managerError"]')?.textContent).toBe('加载自动化规则失败')
      plain.app.unmount()
      plain.container.remove()
    } finally {
      if (previous) Object.defineProperty(proto, 'scrollIntoView', previous)
      else delete proto.scrollIntoView
    }
  })

  it.each([['succeeds', false], ['fails', true]])('a save that %s after its editor was left does not touch the next rule', async (_name, fails) => {
    useLocale().setLocale('zh-CN')
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    let releaseCreate!: () => void
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve })
    const { client, fetchFn } = mockClient([], { createGate, failCreateOnce: fails })
    const { container, app } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    const button = (selector: string) => container.querySelector(selector) as HTMLButtonElement
    const nameOf = () => container.querySelector('[data-field="name"]') as HTMLInputElement
    const writeNewRule = async (name: string) => {
      button('[data-automation-new-rule="advanced"]').click()
      await flushPromises()
      nameOf().value = name
      nameOf().dispatchEvent(new Event('input'))
      await flushPromises()
    }
    await writeNewRule('第一条')
    button('[data-action="save"]').click()
    await flushPromises()
    const leave = [...container.querySelectorAll('.meta-rule-editor button')].find((entry) => entry.textContent?.trim() === '取消') as HTMLButtonElement
    leave.click()
    await flushPromises()
    await writeNewRule('第二条')
    expect(button('[data-action="save"]').disabled).toBe(false)
    releaseCreate()
    await flushPromises()
    expect(nameOf().value).toBe('第二条')
    expect(container.querySelector('[data-field="saveError"]')).toBeNull()
    // The panel's own error line is behind the editor, so a message says which rule was not saved.
    const messages = [...document.querySelectorAll('.el-message')].map((entry) => entry.textContent ?? '')
    if (fails) expect(messages.join(' ')).toMatch(/规则「第一条」没有存下来。.+/)
    else expect(messages).toEqual([])
    ElMessage.closeAll()
    button('[data-action="save"]').click()
    await flushPromises()
    expect(container.querySelector('.meta-rule-editor')).toBeNull()
    const names = fetchFn.mock.calls.filter((call) => (call[1] as RequestInit | undefined)?.method === 'POST' && String(call[0]).endsWith('/automations'))
      .map((call) => (JSON.parse(String((call[1] as RequestInit).body)) as { name: string }).name)
    expect(names).toEqual(['第一条', '第二条'])
    app.unmount()
    container.remove()
  })

  it.each([['succeeds', false], ['fails', true]])('a rule cannot be opened again until its save has ended: the save %s', async (_name, fails) => {
    useLocale().setLocale('zh-CN')
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    let releasePatch!: () => void
    const patchGate = new Promise<void>((resolve) => { releasePatch = resolve })
    const { client } = mockClient(
      [['rule_1', '旧名'], ['rule_2', '另一条']].map(([id, name]) => fakeRule({ id, name, actionType: 'lock_record', actionConfig: { locked: true } })),
      { patchGate, ...(fails ? { patchError: { status: 500, code: 'INTERNAL_ERROR', message: 'save failed' } } : {}) },
    )
    const { container, app } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    const save = () => container.querySelector('[data-action="save"]') as HTMLButtonElement
    const nameOf = () => container.querySelector('[data-field="name"]') as HTMLInputElement
    const edit = (id: string) => container.querySelector(`[data-automation-rule="${id}"] [data-automation-edit="true"]`) as HTMLButtonElement
    edit('rule_1').click()
    await flushPromises()
    nameOf().value = '新名'
    nameOf().dispatchEvent(new Event('input'))
    await flushPromises()
    expect(save().disabled).toBe(false)
    save().click()
    await flushPromises()
    ;([...container.querySelectorAll('.meta-rule-editor button')].find((entry) => entry.textContent?.trim() === '取消') as HTMLButtonElement).click()
    await flushPromises()
    expect(container.querySelector('.meta-rule-editor')).toBeNull()
    expect([edit('rule_1').disabled, edit('rule_1').textContent?.trim()]).toEqual([true, '正在保存...'])
    expect([edit('rule_2').disabled, edit('rule_2').textContent?.trim()], 'another rule is not held up').toEqual([false, '编辑'])
    const toggles = () => [...container.querySelectorAll<HTMLInputElement>('[data-automation-toggle] input')].map((input) => input.disabled)
    expect(toggles(), 'switching it now would be refused, or would refuse the save').toEqual([true, false])
    releasePatch()
    await flushPromises()
    expect(document.querySelector('.el-message')?.textContent ?? '').toBe(fails ? '规则「新名」没有存下来。save failed' : '')
    ElMessage.closeAll()
    expect([edit('rule_1').disabled, edit('rule_1').textContent?.trim()]).toEqual([false, '编辑'])
    expect(toggles()).toEqual([false, false])
    edit('rule_1').click()
    await flushPromises()
    expect(nameOf().value, 'what the server has now').toBe(fails ? '旧名' : '新名')
    expect(container.querySelector('[data-field="saveError"]')).toBeNull()
    app.unmount()
    container.remove()
  })

  it.each([['on', false], ['off', true]])('a rule being switched %s cannot be opened until the server has answered', async (_name, enabled) => {
    let releasePatch!: () => void
    const patchGate = new Promise<void>((resolve) => { releasePatch = resolve })
    const { client } = mockClient(['rule_1', 'rule_2'].map((id) => fakeRule({ id, name: id, enabled })), { patchGate })
    const { container, app } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    const edit = (id: string) => container.querySelector(`[data-automation-rule="${id}"] [data-automation-edit="true"]`) as HTMLButtonElement
    const toggle = () => container.querySelector('[data-automation-rule="rule_1"] [data-automation-toggle] input') as HTMLInputElement
    toggle().click()
    await flushPromises()
    expect([edit('rule_1').disabled, edit('rule_2').disabled, toggle().disabled]).toEqual([true, false, true])
    releasePatch()
    await flushPromises()
    expect([edit('rule_1').disabled, toggle().disabled]).toEqual([false, false])
    app.unmount()
    container.remove()
  })

  it.each([
    ['advanced', 'en', 'This rule was changed after you opened it, so nothing was saved. Close it, open it again and repeat your change.'],
    ['quick', 'zh-CN', '这条规则在你打开之后被改过，这次没有保存。请关掉重新打开，再改一遍。'],
  ])('%s edit sends the opening version after a reload and keeps the draft on conflict', async (form, locale, sentence) => {
    useLocale().setLocale(locale)
    const rule = fakeRule({
      updatedAt: '2026-12-01T00:00:00.000Z',
      actionType: 'send_notification',
      actionConfig: { message: 'Hello', userIds: ['user_1'] },
    })
    const rules = [rule]
    const { client, fetchFn } = mockClient(rules, {
      patchError: { status: 409, code: 'AUTOMATION_RULE_CHANGED', message: 'Conflict' },
      rulesAfterPatch: [{ ...rule, name: 'Latest', updatedAt: '2026-12-03T00:00:00.000Z' }],
    })
    const { container, app } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    // Only the advanced editor has a card button.
    const { setupState: manager } = app._instance!.subTree.component as unknown as {
      setupState: {
        openEditForm(rule: AutomationRule): void
        loadRules(sheetId: string): Promise<void>
      }
    }
    const quick = form === 'quick'
    if (quick) manager.openEditForm(rule)
    else container.querySelector<HTMLButtonElement>('[data-automation-edit]')!.click()
    await flushPromises()
    const name = () => container.querySelector<HTMLInputElement>(quick ? '[data-automation-field="name"]' : '[data-field="name"]')!
    name().value = 'My draft'
    name().dispatchEvent(new Event('input'))
    rules[0] = { ...rule, name: 'Reloaded', updatedAt: '2026-12-02T00:00:00.000Z' }
    await manager.loadRules('sheet_1')
    expect(container.querySelector('.meta-automation__card-name')?.textContent).toBe('Reloaded')

    container.querySelector<HTMLButtonElement>(quick ? '.meta-automation__btn--primary' : '[data-action="save"]')!.click()
    await flushPromises()
    const patch = fetchFn.mock.calls.find(([, init]) => init?.method === 'PATCH')
    expect.soft(JSON.parse(String(patch?.[1]?.body))).toMatchObject({ name: 'My draft', expectedUpdatedAt: rule.updatedAt })
    expect.soft(container.querySelector('.meta-automation__card-name')?.textContent).toBe('Latest')
    expect.soft(container.querySelector(quick ? '[data-field="managerError"]' : '[data-field="saveError"]')?.textContent).toBe(sentence)
    expect(name().value).toBe('My draft')
    app.unmount()
  })

  it.each(['edit', 'toggle'])('uses the version returned by a successful %s when editing the rule again', async (write) => {
    const rule = fakeRule({ actionType: 'lock_record', actionConfig: { locked: true }, updatedAt: '2026-12-01T00:00:00.000Z' })
    const patchRule = { ...rule, enabled: write !== 'toggle', updatedAt: '2026-12-02T00:00:00.000Z' }
    const { client, fetchFn } = mockClient([rule], { patchRule })
    const { container, app } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    const editAndSave = async () => {
      container.querySelector<HTMLButtonElement>('[data-automation-edit]')!.click()
      await flushPromises()
      container.querySelector<HTMLButtonElement>('[data-action="save"]')!.click()
      await flushPromises()
    }
    if (write === 'toggle') {
      container.querySelector<HTMLInputElement>('[data-automation-toggle] input')!.click()
      await flushPromises()
    } else {
      await editAndSave()
    }
    await editAndSave()
    const patches = fetchFn.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(String(init?.body)))
    if (write === 'toggle') expect(patches[0]).toEqual({ enabled: false })
    expect(patches[1]).toMatchObject({ expectedUpdatedAt: patchRule.updatedAt })
    app.unmount()
  })

  it('a save that fails after the page was left names the rule', async () => {
    useLocale().setLocale('zh-CN')
    let releaseCreate!: () => void
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve })
    const { client } = mockClient([], { createGate, failCreateOnce: true })
    const { container, app } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    ;(container.querySelector('[data-automation-new-rule="advanced"]') as HTMLButtonElement).click()
    await flushPromises()
    const name = container.querySelector('[data-field="name"]') as HTMLInputElement
    name.value = '离开时还在存'
    name.dispatchEvent(new Event('input'))
    await flushPromises()
    ;(container.querySelector('[data-action="save"]') as HTMLButtonElement).click()
    await flushPromises()
    app.unmount()
    container.remove()
    releaseCreate()
    await flushPromises()
    expect(document.querySelector('.el-message')?.textContent).toContain('规则「离开时还在存」没有存下来。')
    ElMessage.closeAll()
  })

  it('ignores a second save while the first is still saving, and can save again after a failure', async () => {
    useLocale().setLocale('zh-CN')
    let releaseCreate!: () => void
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve })
    const pending = mockClient([], { createGate })
    const first = mount({ visible: true, sheetId: 'sheet_1', fields, views, client: pending.client })
    await flushPromises()
    ;(first.container.querySelector('[data-automation-new-rule="advanced"]') as HTMLButtonElement).click()
    await flushPromises()
    const nameInput = first.container.querySelector('[data-field="name"]') as HTMLInputElement
    nameInput.value = '连点保存'
    nameInput.dispatchEvent(new Event('input'))
    await flushPromises()
    const saveBtn = first.container.querySelector('[data-action="save"]') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(false)
    saveBtn.click()
    saveBtn.click()
    await flushPromises()
    const posts = () => pending.fetchFn.mock.calls.filter((call) => (call[1] as RequestInit | undefined)?.method === 'POST' && String(call[0]).includes('/automations') && !String(call[0]).includes('/test'))
    expect(posts()).toHaveLength(1)
    expect(saveBtn.disabled).toBe(true)
    expect(saveBtn.textContent).toContain('正在保存')
    releaseCreate()
    await flushPromises()
    expect(posts()).toHaveLength(1)
    expect(first.container.querySelector('.meta-rule-editor')).toBeNull()
    first.app.unmount()
    first.container.remove()

    const failed = mockClient([], { failCreateOnce: true })
    const second = mount({ visible: true, sheetId: 'sheet_1', fields, views, client: failed.client })
    await flushPromises()
    ;(second.container.querySelector('[data-automation-new-rule="advanced"]') as HTMLButtonElement).click()
    await flushPromises()
    const retryName = second.container.querySelector('[data-field="name"]') as HTMLInputElement
    retryName.value = '失败后再存'
    retryName.dispatchEvent(new Event('input'))
    await flushPromises()
    const retryBtn = second.container.querySelector('[data-action="save"]') as HTMLButtonElement
    retryBtn.click()
    await flushPromises()
    expect(second.container.querySelector('.meta-rule-editor')).not.toBeNull()
    expect(retryBtn.disabled).toBe(false)
    expect(retryBtn.textContent).not.toContain('正在保存')
    retryBtn.click()
    await flushPromises()
    const retryPosts = failed.fetchFn.mock.calls.filter((call) => (call[1] as RequestInit | undefined)?.method === 'POST' && String(call[0]).includes('/automations') && !String(call[0]).includes('/test'))
    expect(retryPosts).toHaveLength(2)
    expect(second.container.querySelector('.meta-rule-editor')).toBeNull()
    second.app.unmount()
    second.container.remove()
  })

  it('describes V1 multi-action DingTalk group rules in the list', async () => {
    const { client } = mockClient([
      fakeRule({
        name: 'Multi-step group notify',
        actionType: 'notify',
        actionConfig: { message: 'Internal note' },
        actions: [
          { type: 'notify', config: { message: 'Internal note' } },
          {
            type: 'send_dingtalk_group_message',
            config: {
              destinationId: 'dt_1',
              titleTemplate: 'Ticket {{recordId}}',
              bodyTemplate: 'Please fill {{record.status}}',
              publicFormViewId: 'view_form',
              internalViewId: 'view_grid',
            },
          },
        ],
      }),
    ])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const desc = container.querySelector('[data-automation-rule="rule_1"] .meta-automation__card-desc')
    expect(desc?.textContent).toContain('Send notification')
    expect(desc?.textContent).toContain('Send DingTalk group message')
    expect(desc?.textContent).toContain('Public form: Public Form')
    expect(desc?.textContent).toContain('Internal processing: Grid')

    const publicLink = container.querySelector('[data-automation-card-link="public-form:view_form"]') as HTMLAnchorElement
    expect(publicLink).not.toBeNull()
    expect(publicLink.textContent).toContain('Open public form: Public Form')
    expect(publicLink.getAttribute('href')).toBe(`${window.location.origin}/multitable/public-form/sheet_1/view_form?publicToken=pub_view_form`)
    expect(publicLink.getAttribute('target')).toBe('_blank')
    expect(container.querySelector('[data-automation-card-link-access="public-form:view_form"]')?.textContent)
      .toContain('Fully public; anyone with the link can submit')
    expect(container.querySelector('[data-automation-card-link-access="public-form:view_form"]')?.getAttribute('data-access-level'))
      .toBe('public')
    expect(container.querySelector('[data-automation-card-link-audience="public-form:view_form"]')?.textContent)
      .toContain('Allowed audience: Anyone with the link can submit')

    const internalLink = container.querySelector('[data-automation-card-link="internal-view:view_grid"]') as HTMLButtonElement
    expect(internalLink).not.toBeNull()
    expect(internalLink.textContent).toContain('Open internal view: Grid')
    internalLink.click()
    await flushPromises()

    expect(routerPushMock).toHaveBeenCalledWith({
      name: AppRouteNames.MULTITABLE,
      params: {
        sheetId: 'sheet_1',
        viewId: 'view_grid',
      },
    })
  })

  it('describes V1 multi-action DingTalk person rules in the list', async () => {
    const { client } = mockClient([
      fakeRule({
        name: 'Multi-step person notify',
        actionType: 'notify',
        actionConfig: { message: 'Internal note' },
        actions: [
          { type: 'notify', config: { message: 'Internal note' } },
          {
            type: 'send_dingtalk_person_message',
            config: {
              userIds: ['user_1'],
              titleTemplate: 'Ticket {{recordId}}',
              bodyTemplate: 'Please fill {{record.status}}',
              publicFormViewId: 'view_form',
              internalViewId: 'view_grid',
            },
          },
        ],
      }),
    ])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const desc = container.querySelector('[data-automation-rule="rule_1"] .meta-automation__card-desc')
    expect(desc?.textContent).toContain('Send notification')
    expect(desc?.textContent).toContain('Send DingTalk person message')
    expect(desc?.textContent).toContain('Public form: Public Form')
    expect(desc?.textContent).toContain('Internal processing: Grid')
    expect(container.querySelector('[data-automation-card-link-access="public-form:view_form"]')?.textContent)
      .toContain('Fully public; anyone with the link can submit')
    expect(container.querySelector('[data-automation-card-link-access="public-form:view_form"]')?.getAttribute('data-access-level'))
      .toBe('public')
    expect(container.querySelector('[data-automation-card-link-audience="public-form:view_form"]')?.textContent)
      .toContain('Allowed audience: Anyone with the link can submit')
  })

  it('shows DingTalk-bound public form access on rule card links', async () => {
    const { client } = mockClient([
      fakeRule({
        actionType: 'send_dingtalk_group_message',
        actionConfig: {
          destinationId: 'dt_1',
          publicFormViewId: 'view_form',
        },
      }),
    ])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views: viewsWithProtectedPublicFormAllowlist, client })
    await flushPromises()

    expect(container.querySelector('[data-automation-card-link="public-form:view_form"]')).not.toBeNull()
    expect(container.querySelector('[data-automation-card-link-access="public-form:view_form"]')?.textContent)
      .toContain('DingTalk-bound users in allowlist can submit')
    expect(container.querySelector('[data-automation-card-link-access="public-form:view_form"]')?.getAttribute('data-access-level'))
      .toBe('dingtalk')
    expect(container.querySelector('[data-automation-card-link-audience="public-form:view_form"]')?.textContent)
      .toContain('Allowed audience: 1 local member group can submit after DingTalk checks')
  })

  it('shows DingTalk-authorized public form access on rule card links', async () => {
    const { client } = mockClient([
      fakeRule({
        actionType: 'send_dingtalk_person_message',
        actionConfig: {
          userIds: ['user_1'],
          publicFormViewId: 'view_form',
        },
      }),
    ])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views: viewsWithGrantedPublicFormAllowlist, client })
    await flushPromises()

    expect(container.querySelector('[data-automation-card-link="public-form:view_form"]')).not.toBeNull()
    expect(container.querySelector('[data-automation-card-link-access="public-form:view_form"]')?.textContent)
      .toContain('Authorized DingTalk users in allowlist can submit')
    expect(container.querySelector('[data-automation-card-link-access="public-form:view_form"]')?.getAttribute('data-access-level'))
      .toBe('dingtalk_granted')
    expect(container.querySelector('[data-automation-card-link-audience="public-form:view_form"]')?.textContent)
      .toContain('Allowed audience: 1 local user can submit after DingTalk checks')
  })

  it('does not render a public form card link when sharing is missing a public token', async () => {
    const { client } = mockClient([
      fakeRule({
        actionType: 'send_dingtalk_group_message',
        actionConfig: {
          destinationId: 'dt_1',
          publicFormViewId: 'view_form',
          internalViewId: 'view_grid',
        },
      }),
    ])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views: viewsWithMissingPublicToken, client })
    await flushPromises()

    expect(container.querySelector('[data-automation-card-link="public-form:view_form"]')).toBeNull()
    expect(container.querySelector('[data-automation-card-link="internal-view:view_grid"]')).not.toBeNull()
  })

  it('shows empty state when no rules', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const el = container.querySelector('[data-automation-empty]')
    expect(el).not.toBeNull()
    expect(el!.textContent).toContain('No automations yet')
  })

  it('G-B2-26: the empty state shows recipe cards, and clicking one opens the form pre-filled', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    // Recipe cards render in the empty state (one per recipe + the blank starter).
    const cards = container.querySelectorAll('[data-automation-recipe]:not([data-automation-recipe="__blank"])')
    expect(cards.length).toBeGreaterThanOrEqual(3)

    // Clicking the field-changed→update recipe opens the quick form ALREADY on that trigger+action:
    // field.changed → the triggerFieldId picker renders; update_field → targetFieldId renders and
    // the notify message input does not. A blank openCreateForm would default to record.created/notify.
    ;(container.querySelector('[data-automation-recipe="field-changed-update"]') as HTMLButtonElement).click()
    await flushPromises()

    expect(container.querySelector('[data-automation-field="triggerType"]')).not.toBeNull()
    expect(container.querySelector('[data-automation-field="triggerFieldId"]')).not.toBeNull()
    expect(container.querySelector('[data-automation-field="targetFieldId"]')).not.toBeNull()
    expect(container.querySelector('[data-automation-field="notifyMessage"]')).toBeNull()
  })

  it('opens the advanced rule editor from the primary new automation entry', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const advancedButton = container.querySelector('[data-automation-new-rule="advanced"]') as HTMLButtonElement
    expect(advancedButton?.textContent).toContain('+ New Automation')
    advancedButton.click()
    await flushPromises()

    expect(container.querySelector('.meta-rule-editor__title')?.textContent).toContain('New Automation Rule')
    expect(container.querySelector('[data-field="triggerType"]')).not.toBeNull()
    expect(container.querySelector('[data-field="dingtalkDestinationPickerId"]')).toBeNull()
    expect(container.querySelector('[data-automation-field="name"]')).toBeNull()
  })

  it('creates DingTalk group automation via the advanced rule editor', async () => {
    const { client, fetchFn } = mockClient([])
    const updatedSpy = vi.fn()
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client, onUpdated: updatedSpy })
    await flushPromises()

    ;(container.querySelector('[data-automation-new-rule="advanced"]') as HTMLButtonElement).click()
    await flushPromises()

    const nameInput = container.querySelector('[data-field="name"]') as HTMLInputElement
    nameInput.value = 'Advanced DingTalk group'
    nameInput.dispatchEvent(new Event('input'))

    const actionSelect = container.querySelector('[data-action-index="0"] .meta-rule-editor__action-header .el-select') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const destinationSelect = container.querySelector('[data-field="dingtalkDestinationPickerId"]') as HTMLElement
    epSetSelect(destinationSelect, 'dt_1')
    await flushPromises()
    epSetSelect(destinationSelect, 'dt_2')

    const destinationFieldInput = container.querySelector('[data-field="dingtalkDestinationFieldPath"]') as HTMLInputElement
    destinationFieldInput.value = 'record.fld_2'
    destinationFieldInput.dispatchEvent(new Event('input'))

    const titleInput = container.querySelector('[data-field="dingtalkTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input'))

    const bodyInput = container.querySelector('[data-field="dingtalkBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input'))

    const publicFormSelect = container.querySelector('[data-field="publicFormViewId"]') as HTMLElement
    epSetSelect(publicFormSelect, 'view_form')

    const internalViewSelect = container.querySelector('[data-field="internalViewId"]') as HTMLElement
    epSetSelect(internalViewSelect, 'view_grid')
    await flushPromises()

    const saveBtn = container.querySelector('[data-action="save"]') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(false)
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(1)
    const body = JSON.parse(postCalls[0][1]?.body as string)
    expect(body).toMatchObject({
      name: 'Advanced DingTalk group',
      triggerType: 'record.created',
      actionType: 'send_dingtalk_group_message',
      actionConfig: {
        destinationId: 'dt_1',
        destinationIds: ['dt_1', 'dt_2'],
        destinationIdFieldPath: 'record.fld_2',
        destinationIdFieldPaths: ['record.fld_2'],
        titleTemplate: 'Ticket {{recordId}}',
        bodyTemplate: 'Please fill {{record.status}}',
        publicFormViewId: 'view_form',
        internalViewId: 'view_grid',
      },
    })
    expect(body.actions).toEqual([{
      type: 'send_dingtalk_group_message',
      config: {
        destinationId: 'dt_1',
        destinationIds: ['dt_1', 'dt_2'],
        destinationIdFieldPath: 'record.fld_2',
        destinationIdFieldPaths: ['record.fld_2'],
        titleTemplate: 'Ticket {{recordId}}',
        bodyTemplate: 'Please fill {{record.status}}',
        publicFormViewId: 'view_form',
        internalViewId: 'view_grid',
      },
    }])
    expect(updatedSpy).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-automation-rule="rule_new"]')?.textContent).toContain('Advanced DingTalk group')
    expect(container.querySelector('[data-automation-rule="rule_new"] .meta-automation__card-desc')?.textContent).toContain('Send DingTalk group message')
    expect(container.querySelector('.meta-rule-editor')).toBeNull()
  })

  it('creates DingTalk person automation via the advanced rule editor', async () => {
    const { client, fetchFn } = mockClient([])
    const updatedSpy = vi.fn()
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client, onUpdated: updatedSpy })
    await flushPromises()

    ;(container.querySelector('[data-automation-new-rule="advanced"]') as HTMLButtonElement).click()
    await flushPromises()

    const nameInput = container.querySelector('[data-field="name"]') as HTMLInputElement
    nameInput.value = 'Advanced DingTalk person'
    nameInput.dispatchEvent(new Event('input'))

    const actionSelect = container.querySelector('[data-action-index="0"] .meta-rule-editor__action-header .el-select') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const userIdsInput = container.querySelector('[data-field="dingtalkPersonUserIds"]') as HTMLTextAreaElement
    userIdsInput.value = 'user_1, user_2'
    userIdsInput.dispatchEvent(new Event('input'))

    const memberGroupIdsInput = container.querySelector('[data-field="dingtalkPersonMemberGroupIds"]') as HTMLTextAreaElement
    memberGroupIdsInput.value = 'group_1'
    memberGroupIdsInput.dispatchEvent(new Event('input'))

    const recipientFieldInput = container.querySelector('[data-field="dingtalkPersonRecipientFieldPath"]') as HTMLInputElement
    recipientFieldInput.value = 'record.assigneeUserIds'
    recipientFieldInput.dispatchEvent(new Event('input'))

    const memberGroupFieldInput = container.querySelector('[data-field="dingtalkPersonMemberGroupRecipientFieldPath"]') as HTMLInputElement
    memberGroupFieldInput.value = 'record.watcherGroupIds'
    memberGroupFieldInput.dispatchEvent(new Event('input'))

    const titleInput = container.querySelector('[data-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input'))

    const bodyInput = container.querySelector('[data-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please process {{record.status}}'
    bodyInput.dispatchEvent(new Event('input'))

    const publicFormSelect = container.querySelector('[data-field="dingtalkPersonPublicFormViewId"]') as HTMLElement
    epSetSelect(publicFormSelect, 'view_form')

    const internalViewSelect = container.querySelector('[data-field="dingtalkPersonInternalViewId"]') as HTMLElement
    epSetSelect(internalViewSelect, 'view_grid')
    await flushPromises()

    const saveBtn = container.querySelector('[data-action="save"]') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(false)
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(1)
    const body = JSON.parse(postCalls[0][1]?.body as string)
    expect(body).toMatchObject({
      name: 'Advanced DingTalk person',
      triggerType: 'record.created',
      actionType: 'send_dingtalk_person_message',
      actionConfig: {
        userIds: ['user_1', 'user_2'],
        memberGroupIds: ['group_1'],
        userIdFieldPath: 'record.assigneeUserIds',
        userIdFieldPaths: ['record.assigneeUserIds'],
        memberGroupIdFieldPath: 'record.watcherGroupIds',
        memberGroupIdFieldPaths: ['record.watcherGroupIds'],
        titleTemplate: 'Ticket {{recordId}}',
        bodyTemplate: 'Please process {{record.status}}',
        publicFormViewId: 'view_form',
        internalViewId: 'view_grid',
      },
    })
    expect(body.actions).toEqual([{
      type: 'send_dingtalk_person_message',
      config: {
        userIds: ['user_1', 'user_2'],
        memberGroupIds: ['group_1'],
        userIdFieldPath: 'record.assigneeUserIds',
        userIdFieldPaths: ['record.assigneeUserIds'],
        memberGroupIdFieldPath: 'record.watcherGroupIds',
        memberGroupIdFieldPaths: ['record.watcherGroupIds'],
        titleTemplate: 'Ticket {{recordId}}',
        bodyTemplate: 'Please process {{record.status}}',
        publicFormViewId: 'view_form',
        internalViewId: 'view_grid',
      },
    }])
    expect(updatedSpy).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-automation-rule="rule_new"]')?.textContent).toContain('Advanced DingTalk person')
    expect(container.querySelector('[data-automation-rule="rule_new"] .meta-automation__card-desc')?.textContent).toContain('Send DingTalk person message')
    expect(container.querySelector('.meta-rule-editor')).toBeNull()
  })

  it('creates rule via form', async () => {
    const { client, fetchFn } = mockClient([])
    const updatedSpy = vi.fn()
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client, onUpdated: updatedSpy })
    await flushPromises()

    // Open form
    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    // Fill name
    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'My Rule'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    // F9: recipients are required before the message — a notification rule without them can never
    // deliver, so the save button stays disabled until one is entered.
    const saveBtnBefore = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    const recipientsInput = container.querySelector('[data-automation-field="notifyUserIds"]') as HTMLInputElement
    const msgInput = container.querySelector('[data-automation-field="notifyMessage"]') as HTMLInputElement
    msgInput.value = 'Hello!'
    msgInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(saveBtnBefore.disabled).toBe(true)

    recipientsInput.value = 'u1, u2'
    recipientsInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()

    // Save
    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(false)
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(1)
    const body = JSON.parse(postCalls[0][1]?.body as string)
    expect(body.name).toBe('My Rule')
    expect(body.triggerType).toBe('record.created')
    // F9 corrected expectation: this used to assert 'notify' + { message } — a rule shape the executor
    // fails on. The config is now byte-identical to what the advanced editor emits.
    expect(body.actionType).toBe('send_notification')
    expect(body.actionConfig).toEqual({ userIds: ['u1', 'u2'], message: 'Hello!' })
  })

  it('F9: the quick form refuses to save an update_record without a target field + value', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    ;(container.querySelector('.meta-automation__btn-add') as HTMLButtonElement).click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'Update rule'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    epSetSelect(container.querySelector('[data-automation-field="actionType"]') as HTMLElement, 'update_record')
    await nextTick()

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)

    epSetSelect(container.querySelector('[data-automation-field="targetFieldId"]') as HTMLElement, 'fld_1')
    const targetValue = container.querySelector('[data-automation-field="targetValue"]') as HTMLInputElement
    targetValue.value = 'Done'
    targetValue.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(saveBtn.disabled).toBe(false)

    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    const body = JSON.parse(postCalls[0][1]?.body as string)
    // UpdateRecordConfig's real shape — the legacy { fieldId, value } had no executor case at all.
    expect(body.actionType).toBe('update_record')
    expect(body.actionConfig).toEqual({ fields: { fld_1: 'Done' } })
  })

  it.each([
    ['en', '批量下推流程或发布版本已变化，请重新选择流程。', 'Select the workflow again.'],
    ['zh-CN', '合并审批不能使用需要填写表单或手动选择办理人的流程。', '不能使用需要填写表单'],
    ['en', 'BATCH_POST_CHANGED', 'post-specific input'],
    ['en', 'BATCH_WORKFLOW_UNAVAILABLE', 'Check this sheet’s batch workflow settings'],
  ] as const)('keeps a refused batch approval open and shows readable %s feedback for %s', async (locale, message, expected) => {
    useLocale().setLocale(locale)
    const templateId = 'fcae3d43-9737-4a80-8696-713ad70c0771'
    const actionConfig = { mergeRows: { templateId }, batchApprovalPin: 'server-version' }
    const rule = fakeRule({ actionType: 'start_approval', actionConfig, executionMode: 'workflow_job_v1' })
    const { client, fetchFn } = mockClient([rule], { patchError: { status: 400, code: 'VALIDATION_ERROR', message } })
    vi.spyOn(client, 'getBatchWorkflowSettings').mockResolvedValue({ templateId })
    vi.spyOn(client, 'getBatchWorkflowForm').mockResolvedValue({
      definitionId: 'definition', template: { id: templateId, name: 'Materials', formFields: [] },
    })
    const { container, app } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    container.querySelector<HTMLButtonElement>('[data-automation-edit]')!.click()
    await flushPromises()
    container.querySelector<HTMLButtonElement>('[data-action="save"]')!.click()
    await flushPromises()
    const patch = fetchFn.mock.calls.find(([, init]) => init?.method === 'PATCH')
    expect(JSON.parse(String(patch?.[1]?.body)).actionConfig).toStrictEqual(actionConfig)
    const error = container.querySelector('.meta-rule-editor__footer [data-field="saveError"]')
    expect(error?.textContent).toContain(expected)
    expect(error?.textContent).not.toMatch(/BATCH_|VALIDATION_ERROR|server-version/)
    expect(container.querySelector('[data-field="mergeApprovalReselect"]')).not.toBeNull()
    app.unmount()
  })

  it('keeps a refused enable off, explains the creator restriction and never sends an action config', async () => {
    const rule = fakeRule({
      enabled: false, actionType: 'start_approval',
      actionConfig: { mergeRows: { templateId: 'workflow' }, batchApprovalPin: 'server-version' },
    })
    const { client, fetchFn } = mockClient([rule], {
      patchError: { status: 400, code: 'VALIDATION_ERROR', message: '请由规则创建人设置或启用合并审批。' },
    })
    const { container, app } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    const toggle = () => container.querySelector<HTMLInputElement>('[data-automation-toggle] input')!
    toggle().click()
    await flushPromises()
    const patch = fetchFn.mock.calls.find(([, init]) => init?.method === 'PATCH')
    expect(JSON.parse(String(patch?.[1]?.body))).toStrictEqual({ enabled: true })
    expect(toggle().checked).toBe(false)
    expect(container.querySelector('[data-field="managerError"]')?.textContent).toContain('Only the rule creator')
    app.unmount()
  })

  it('toggles rule enabled/disabled', async () => {
    const { client, fetchFn } = mockClient([fakeRule()])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    // UF-4 shape adaptation: the rule toggle is an el-checkbox; the native input lives inside it
    const toggle = container.querySelector('[data-automation-toggle] input') as HTMLInputElement
    expect(toggle.checked).toBe(true)
    toggle.click()
    await flushPromises()

    const patchCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'PATCH')
    expect(patchCalls.length).toBe(1)
    const body = JSON.parse(patchCalls[0][1]?.body as string)
    expect(body.enabled).toBe(false)
  })

  // #6155: a refused toggle used to leave the native checkbox CHECKED (the click flipped it and nothing re-synced
  // it, because the rule's `enabled` never changed) while the text still said the rule was off.
  describe('#6155 — the panel toggle and notice for a record-deleted rule', () => {
    const SERVER_SENTENCE = '记录删除时触发记录已不存在，不能再修改/删除/锁定它'
    const deletedTriggerRule = (overrides: Partial<AutomationRule> = {}) => fakeRule({
      name: 'On delete, delete record',
      triggerType: 'record.deleted',
      actionType: 'delete_record',
      actionConfig: {},
      actions: [{ type: 'delete_record', config: {} }],
      enabled: false,
      ...overrides,
    })
    // Re-queried every time: the fix re-creates the control after a failed toggle.
    const toggleInput = (container: HTMLElement) => container.querySelector('[data-automation-toggle] input') as HTMLInputElement
    const toggleRoot = (container: HTMLElement) => container.querySelector('[data-automation-toggle]') as HTMLElement
    const listCallsAfterPatch = (fetchFn: ReturnType<typeof vi.fn>) => {
      const calls = fetchFn.mock.calls as Array<[string, RequestInit | undefined]>
      const patchIndex = calls.findIndex(([, init]) => init?.method === 'PATCH')
      return calls.filter(([url, init], index) => (
        index > patchIndex && (init?.method ?? 'GET') === 'GET' && /\/sheets\/sheet_1\/automations$/.test(url)
      )).length
    }

    it('a refused switch-on: the request carries only `enabled`; checkbox, text and stored state agree (off) and the server sentence is shown', async () => {
      const { client, fetchFn } = mockClient([deletedTriggerRule()], {
        patchError: { status: 400, code: 'DELETED_TRIGGER_SELF_MUTATION', message: SERVER_SENTENCE },
      })
      const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
      await flushPromises()
      expect(toggleInput(container).checked).toBe(false)
      expect(toggleRoot(container).textContent).toContain('Disabled')

      toggleInput(container).click()
      await flushPromises()

      const patchCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'PATCH')
      expect(patchCalls.length).toBe(1)
      expect(JSON.parse(patchCalls[0][1]?.body as string)).toEqual({ enabled: true })

      expect(toggleInput(container).checked).toBe(false)
      expect(toggleRoot(container).classList.contains('is-checked')).toBe(false)
      expect(toggleRoot(container).textContent).toContain('Disabled')
      expect(toggleRoot(container).textContent).not.toContain('Enabled')
      // The server's own sentence, verbatim — not a generic "failed to update".
      expect(container.querySelector('.meta-automation__error[role="alert"]')?.textContent?.trim()).toBe(SERVER_SENTENCE)
      // The panel asked the server what it stored instead of trusting its own copy.
      expect(listCallsAfterPatch(fetchFn)).toBe(1)
    })

    it.each([
      ['zh-CN', 'CALL_CONNECTION_SCHEDULE_DISABLED', 403, '本部署没有开启定时读取。这条规则只能存为停用，并用预览来读取。'],
      ['en', 'CALL_CONNECTION_SCHEDULE_DISABLED', 403, 'Scheduled reads are turned off on this deployment. This rule can only be saved switched off and previewed.'],
      ['zh-CN', 'ROW_FILL_DISABLED', 403, '本部署没有开启「从外部填入」。请取消勾选后再保存。'],
      ['zh-CN', 'ROW_FILL_CREATOR_ONLY', 403, '同事可用时，只有建这条规则的人能改规则里的步骤。'],
      ['zh-CN', 'ROW_FILL_SHARED_CONNECTION', 400, '要让同事用这条规则，每次读取都得用自己的连接。'],
    ] as const)('localizes a connection refusal in %s for %s', async (locale, code, status, sentence) => {
      useLocale().setLocale(locale)
      const { client } = mockClient([deletedTriggerRule({ triggerType: 'record.created' })], {
        patchError: { status, code, message: 'SERVER-DETAIL' },
      })
      const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
      await flushPromises()
      toggleInput(container).click()
      await flushPromises()
      expect(container.querySelector('.meta-automation__error[role="alert"]')?.textContent?.trim()).toBe(sentence)
    })

    it('a switch-on that failed in transit but was stored: the panel shows what the SERVER has (on), not what it assumed', async () => {
      const { client } = mockClient([deletedTriggerRule({ triggerType: 'record.created' })], {
        patchError: { status: 503, code: 'SERVICE_UNAVAILABLE', message: 'Automation service is not available' },
        rulesAfterPatch: [deletedTriggerRule({ triggerType: 'record.created', enabled: true })],
      })
      const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
      await flushPromises()
      expect(toggleInput(container).checked).toBe(false)

      toggleInput(container).click()
      await flushPromises()

      expect(toggleInput(container).checked).toBe(true)
      expect(toggleRoot(container).classList.contains('is-checked')).toBe(true)
      expect(toggleRoot(container).textContent).toContain('Enabled')
      expect(container.querySelector('.meta-automation__error[role="alert"]')?.textContent?.trim()).toBe('Automation service is not available')
    })

    // #6155 panel notice: a rule of this shape that is on (or being switched on) runs, and an update/delete/lock
    // action of it aimed at the deleted trigger record changes no table record; the panel says so without blocking
    // anything. The shape is decided by the editor's own save-block detector.
    const NOTICE_EN = 'This rule runs when a record is deleted, so any update, delete or lock action in it aimed at that deleted record has no effect. If that is not intended, change the action or the trigger.'
    const NOTICE_ZH = '此规则在记录删除时运行，所以其中针对这条已删除记录的修改、删除或锁定动作不会生效。如非预期，请改用其他动作，或换一个触发条件。'
    const notice = (container: HTMLElement) => container.querySelector('[data-automation-deleted-trigger-notice]') as HTMLElement | null

    it('an ENABLED rule of this shape shows the notice, in English and in Chinese', async () => {
      const { client } = mockClient([deletedTriggerRule({ enabled: true })])
      const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
      await flushPromises()

      expect(notice(container)?.textContent?.trim()).toBe(NOTICE_EN)
      expect(notice(container)?.getAttribute('role')).toBe('note')

      useLocale().setLocale('zh-CN')
      await nextTick()
      expect(notice(container)?.textContent?.trim()).toBe(NOTICE_ZH)
    })

    it('a switched-OFF rule shows none; switching it on shows the notice while the request is in flight and after, and is not blocked', async () => {
      let release!: () => void
      const patchGate = new Promise<void>((resolve) => { release = resolve })
      const { client, fetchFn } = mockClient([deletedTriggerRule({ enabled: false })], { patchGate })
      const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
      await flushPromises()
      expect(notice(container)).toBeNull()

      toggleInput(container).click()
      await nextTick()
      // Not blocking: the request left immediately (no confirm step), and the notice is up while it is in flight.
      expect(fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'PATCH').length).toBe(1)
      expect(notice(container)?.textContent?.trim()).toBe(NOTICE_EN)

      release()
      await flushPromises()
      expect(toggleRoot(container).textContent).toContain('Enabled')
      expect(notice(container)?.textContent?.trim()).toBe(NOTICE_EN)
    })

    it('a REFUSED switch-on takes the notice down again (the rule stays off)', async () => {
      const { client } = mockClient([deletedTriggerRule({ enabled: false })], {
        patchError: { status: 400, code: 'DELETED_TRIGGER_SELF_MUTATION', message: SERVER_SENTENCE },
      })
      const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
      await flushPromises()

      toggleInput(container).click()
      await flushPromises()

      expect(toggleRoot(container).textContent).toContain('Disabled')
      expect(notice(container)).toBeNull()
    })

    it('decides the shape like the editor: nested branch mutation and the v0 alias count; other triggers, other actions and a complete cross-base target do not', async () => {
      const complete = { targetBaseId: 'base_b', targetSheetId: 'sheet_b', targetRecordId: 'rec_b' }
      const branchConfig = {
        branches: [{ key: 'hit', conditions: { conjunction: 'AND', conditions: [] }, actions: [{ type: 'update_record', config: { fields: { fld_1: 'x' } } }] }],
        defaultBranch: { key: 'fallback', actions: [] },
      }
      const rules: AutomationRule[] = [
        deletedTriggerRule({ id: 'r_nested', enabled: true, actionType: 'condition_branch', actionConfig: branchConfig, actions: [{ type: 'condition_branch', config: branchConfig }] }),
        deletedTriggerRule({ id: 'r_alias', enabled: true, actionType: 'update_field' as never, actionConfig: { fieldId: 'fld_1', value: 'x' }, actions: undefined }),
        deletedTriggerRule({ id: 'r_lock_legacy_pair', enabled: true, actionType: 'lock_record', actionConfig: { locked: true }, actions: [] }),
        deletedTriggerRule({ id: 'r_created', enabled: true, triggerType: 'record.created' }),
        deletedTriggerRule({ id: 'r_webhook', enabled: true, actionType: 'send_webhook', actionConfig: { url: 'https://example.test/hook' }, actions: [{ type: 'send_webhook', config: { url: 'https://example.test/hook' } }] }),
        deletedTriggerRule({ id: 'r_cross_base', enabled: true, actionConfig: complete, actions: [{ type: 'delete_record', config: complete }] }),
      ]
      const { client } = mockClient(rules)
      const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
      await flushPromises()

      const hasNotice = (id: string) => Boolean(container.querySelector(`[data-automation-rule="${id}"] [data-automation-deleted-trigger-notice]`))
      expect(hasNotice('r_nested')).toBe(true)
      expect(hasNotice('r_alias')).toBe(true)
      expect(hasNotice('r_lock_legacy_pair')).toBe(true)
      expect(hasNotice('r_created')).toBe(false)
      expect(hasNotice('r_webhook')).toBe(false)
      expect(hasNotice('r_cross_base')).toBe(false)
    })
  })

  it('deletes rule after confirmation naming the rule', async () => {
    // UF-8: window.confirm → ElMessageBox.confirm (design-lock §3.6).
    const confirmSpy = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { client, fetchFn } = mockClient([fakeRule()])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const deleteBtn = container.querySelector('[data-automation-delete]') as HTMLButtonElement
    deleteBtn.click()
    await flushPromises()

    // B1-06: the confirm names the rule, states its run counts (stats already loaded), and irreversibility
    expect(confirmSpy.mock.calls[0]?.[0]).toContain('Notify on create')
    expect(confirmSpy.mock.calls[0]?.[0]).toContain('This cannot be undone')
    expect(confirmSpy).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.objectContaining({ type: 'warning' }))
    const deleteCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'DELETE')
    expect(deleteCalls.length).toBe(1)
    expect(container.querySelectorAll('[data-automation-rule]').length).toBe(0)
    confirmSpy.mockRestore()
  })

  it('B1-06: cancelling the delete confirmation keeps the rule and issues no DELETE', async () => {
    const confirmSpy = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue(new Error('cancel'))
    const { client, fetchFn } = mockClient([fakeRule()])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const deleteBtn = container.querySelector('[data-automation-delete]') as HTMLButtonElement
    deleteBtn.click()
    await flushPromises()

    expect(confirmSpy).toHaveBeenCalledTimes(1)
    const deleteCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'DELETE')
    expect(deleteCalls.length).toBe(0)
    expect(container.querySelectorAll('[data-automation-rule]').length).toBe(1)
    confirmSpy.mockRestore()
  })

  it('shows field picker for field.changed trigger', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    // Open form
    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    // No field picker by default
    expect(container.querySelector('[data-automation-field="triggerFieldId"]')).toBeNull()

    // Change trigger type to field.changed
    const triggerSelect = container.querySelector('[data-automation-field="triggerType"]') as HTMLElement
    epSetSelect(triggerSelect, 'field.changed')
    await nextTick()

    const fieldPicker = container.querySelector('[data-automation-field="triggerFieldId"]') as HTMLElement
    expect(fieldPicker).not.toBeNull()
    // Should have option for each field plus the placeholder
    expect(epOptions(fieldPicker).length).toBe(fields.length + 1)
  })

  it('shows appropriate action config for each action type', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    // Open form
    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    // Default action is send_notification — should show recipients + message inputs
    expect(container.querySelector('[data-automation-field="notifyUserIds"]')).not.toBeNull()
    expect(container.querySelector('[data-automation-field="notifyMessage"]')).not.toBeNull()
    expect(container.querySelector('[data-automation-field="targetFieldId"]')).toBeNull()

    // Switch to update_record
    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'update_record')
    await nextTick()

    expect(container.querySelector('[data-automation-field="notifyUserIds"]')).toBeNull()
    expect(container.querySelector('[data-automation-field="notifyMessage"]')).toBeNull()
    expect(container.querySelector('[data-automation-field="targetFieldId"]')).not.toBeNull()
    expect(container.querySelector('[data-automation-field="targetValue"]')).not.toBeNull()
  })

  it('creates DingTalk group automation via form', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'DingTalk notify'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const destinationSelect = container.querySelector('[data-automation-field="dingtalkDestinationPickerId"]') as HTMLElement
    epSetSelect(destinationSelect, 'dt_1')
    await flushPromises()
    epSetSelect(destinationSelect, 'dt_2')

    const titleInput = container.querySelector('[data-automation-field="dingtalkTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))

    const publicFormSelect = container.querySelector('[data-automation-field="publicFormViewId"]') as HTMLElement
    epSetSelect(publicFormSelect, 'view_form')

    const internalViewSelect = container.querySelector('[data-automation-field="internalViewId"]') as HTMLElement
    epSetSelect(internalViewSelect, 'view_grid')
    await flushPromises()

    expect(container.querySelector('[data-automation-group-destination="dt_1"]')).not.toBeNull()
    expect(container.querySelector('[data-automation-group-destination="dt_2"]')).not.toBeNull()

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(1)
    const body = JSON.parse(postCalls[0][1]?.body as string)
    expect(body.actionType).toBe('send_dingtalk_group_message')
    expect(body.actionConfig).toEqual({
      destinationId: 'dt_1',
      destinationIds: ['dt_1', 'dt_2'],
      titleTemplate: 'Ticket {{recordId}}',
      bodyTemplate: 'Please fill {{record.status}}',
      publicFormViewId: 'view_form',
      internalViewId: 'view_grid',
    })
    expect(fetchFn.mock.calls.some(([url]) => String(url).includes('/api/multitable/dingtalk-groups?sheetId=sheet_1'))).toBe(true)
  })

  it('labels organization catalog DingTalk groups in the automation form', async () => {
    const { client, fetchFn } = mockClient([], {
      dingTalkGroups: [{
        id: 'dt_org',
        name: 'Org Ops Group',
        webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=test-org',
        enabled: true,
        scope: 'org',
        orgId: 'org_1',
        createdBy: 'admin_1',
        createdAt: '2026-04-01T00:00:00Z',
      }],
    })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'Org DingTalk notify'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const destinationSelect = container.querySelector('[data-automation-field="dingtalkDestinationPickerId"]') as HTMLElement
    expect(epOptions(destinationSelect).map((option) => option.textContent).join('\n')).toContain('Organization catalog')
    epSetSelect(destinationSelect, 'dt_org')
    await flushPromises()

    const chip = container.querySelector('[data-automation-group-destination="dt_org"]') as HTMLElement
    expect(chip?.textContent).toContain('Org Ops Group')
    expect(chip?.textContent).toContain('organization catalog: org_1')

    const titleInput = container.querySelector('[data-automation-field="dingtalkTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(1)
    const body = JSON.parse(postCalls[0][1]?.body as string)
    expect(body.actionConfig).toMatchObject({
      destinationId: 'dt_org',
      destinationIds: ['dt_org'],
    })
  })

  it('shows an empty state when no DingTalk groups are bound and still allows dynamic record destinations', async () => {
    const { client, fetchFn } = mockClient([], { dingTalkGroups: [] })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'DingTalk dynamic groups'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const emptyState = container.querySelector('[data-automation-field="dingtalkDestinationEmpty"]')
    expect(emptyState?.textContent).toContain('No DingTalk groups are available for this table yet')
    expect(emptyState?.textContent).toContain('API & Webhooks > DingTalk Groups')
    expect(emptyState?.textContent).toContain('record group field path')

    const titleInput = container.querySelector('[data-automation-field="dingtalkTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    saveBtn.click()
    await flushPromises()
    expect(fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')).toHaveLength(0)

    const destinationFieldInput = container.querySelector('[data-automation-field="dingtalkDestinationFieldPath"]') as HTMLInputElement
    destinationFieldInput.value = 'record.fld_2'
    destinationFieldInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    expect(saveBtn.disabled).toBe(false)
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(1)
    const body = JSON.parse(postCalls[0][1]?.body as string)
    expect(body.actionConfig).toEqual({
      destinationIdFieldPath: 'record.fld_2',
      destinationIdFieldPaths: ['record.fld_2'],
      titleTemplate: 'Ticket {{recordId}}',
      bodyTemplate: 'Please fill {{record.status}}',
    })
  })

  it('filters internal processing options to the current sheet in the inline form', async () => {
    const { client } = mockClient([])
    const { container } = mount({
      visible: true,
      sheetId: 'sheet_1',
      fields,
      views: [
        ...views,
        { id: 'view_other_sheet', sheetId: 'sheet_2', name: 'Other Sheet Grid', type: 'grid' },
      ],
      client,
    })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const internalViewSelect = container.querySelector('[data-automation-field="internalViewId"]') as HTMLElement
    const optionValues = epOptions(internalViewSelect).map((option) => option.value)
    expect(optionValues).toContain('view_grid')
    expect(optionValues).not.toContain('view_other_sheet')
  })

  it('filters public form options to the current sheet in the inline form', async () => {
    const { client } = mockClient([])
    const { container } = mount({
      visible: true,
      sheetId: 'sheet_1',
      fields,
      views: [
        ...views,
        { id: 'view_other_form', sheetId: 'sheet_2', name: 'Other Sheet Form', type: 'form' },
      ],
      client,
    })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const publicFormSelect = container.querySelector('[data-automation-field="publicFormViewId"]') as HTMLElement
    const optionValues = epOptions(publicFormSelect).map((option) => option.value)
    expect(optionValues).toContain('view_form')
    expect(optionValues).not.toContain('view_other_form')
  })

  it('disables creating a DingTalk group automation when the selected public form link cannot work', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views: viewsWithMissingPublicToken, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'DingTalk notify'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const destinationSelect = container.querySelector('[data-automation-field="dingtalkDestinationPickerId"]') as HTMLElement
    epSetSelect(destinationSelect, 'dt_1')

    const titleInput = container.querySelector('[data-automation-field="dingtalkTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))

    const publicFormSelect = container.querySelector('[data-automation-field="publicFormViewId"]') as HTMLElement
    epSetSelect(publicFormSelect, 'view_form')
    await flushPromises()

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    expect(container.textContent).toContain('Public form sharing for "Public Form" is missing a public token')
    expect(saveBtn.disabled).toBe(true)
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(0)
  })

  it('creates DingTalk group automation with only dynamic record destination paths', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'DingTalk dynamic groups'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const destinationFieldInput = container.querySelector('[data-automation-field="dingtalkDestinationFieldPath"]') as HTMLInputElement
    destinationFieldInput.value = 'record.fld_2'
    destinationFieldInput.dispatchEvent(new Event('input', { bubbles: true }))

    const titleInput = container.querySelector('[data-automation-field="dingtalkTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(1)
    const body = JSON.parse(postCalls[0][1]?.body as string)
    expect(body.actionConfig).toEqual({
      destinationIdFieldPath: 'record.fld_2',
      destinationIdFieldPaths: ['record.fld_2'],
      titleTemplate: 'Ticket {{recordId}}',
      bodyTemplate: 'Please fill {{record.status}}',
    })
  })

  it('disables creating a DingTalk group automation when dynamic destination paths parse empty', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'DingTalk invalid dynamic groups'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const destinationFieldInput = container.querySelector('[data-automation-field="dingtalkDestinationFieldPath"]') as HTMLInputElement
    destinationFieldInput.value = 'record., ,'
    destinationFieldInput.dispatchEvent(new Event('input', { bubbles: true }))

    const titleInput = container.querySelector('[data-automation-field="dingtalkTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(0)
  })

  it('can pick a dynamic DingTalk group destination field in the inline form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const fieldSelect = container.querySelector('[data-automation-field="dingtalkDestinationFieldSelect"]') as HTMLElement
    epSetSelect(fieldSelect, 'fld_2')
    await flushPromises()

    const fieldInput = container.querySelector('[data-automation-field="dingtalkDestinationFieldPath"]') as HTMLInputElement
    const summary = container.querySelector('[data-automation-summary="group"]')
    expect(fieldInput.value).toBe('record.fld_2')
    expect(summary?.textContent).toContain('Name (record.fld_2)')
    expect(container.querySelector('[data-automation-group-destination-field="fld_2"]')).not.toBeNull()
  })

  it('warns when a dynamic DingTalk group destination path points to a user or member group field in the inline form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const fieldInput = container.querySelector('[data-automation-field="dingtalkDestinationFieldPath"]') as HTMLInputElement
    fieldInput.value = 'record.assigneeUserIds, record.watcherGroupIds'
    fieldInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    expect(container.textContent).toContain('record.assigneeUserIds is a user field')
    expect(container.textContent).toContain('record.watcherGroupIds is a member group field')
  })

  it('warns when a DingTalk group message includes a fully public form link in the inline form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const publicFormSelect = container.querySelector('[data-automation-field="publicFormViewId"]') as HTMLElement
    epSetSelect(publicFormSelect, 'view_form')
    await flushPromises()

    expect(container.textContent).toContain('Public form sharing for "Public Form" is fully public')
    expect(container.textContent).toContain('Use DingTalk-protected access and an allowlist')
    expect(container.querySelector('[data-automation-summary="group"]')?.textContent).toContain('Fully public; anyone with the link can submit')
    expect(container.querySelector('[data-automation-public-form-audience="group"]')?.textContent)
      .toContain('Anyone with the link can submit')
    expect(container.querySelector('[data-automation-public-form-access="group"]')?.getAttribute('data-access-level')).toBe('public')
    expect(container.querySelector('[data-automation-public-form-access="group"]')?.classList.contains('meta-automation__public-form-access--public')).toBe(true)
  })

  it('warns when a DingTalk group message uses a protected public form without an allowlist in the inline form', async () => {
    const { client } = mockClient([])
    const { container } = mount({
      visible: true,
      sheetId: 'sheet_1',
      fields,
      views: viewsWithProtectedPublicFormWithoutAllowlist,
      client,
    })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const publicFormSelect = container.querySelector('[data-automation-field="publicFormViewId"]') as HTMLElement
    epSetSelect(publicFormSelect, 'view_form')
    await flushPromises()

    expect(container.textContent).toContain('Public form sharing for "Public Form" allows all bound DingTalk users to submit')
    expect(container.textContent).toContain('add allowed users or member groups')
    expect(container.querySelector('[data-automation-public-form-audience="group"]')?.textContent)
      .toContain('No local allowlist limits are set; all bound DingTalk users can submit')
    expect(container.querySelector('[data-automation-public-form-access="group"]')?.getAttribute('data-access-level')).toBe('dingtalk')
    expect(container.querySelector('[data-automation-public-form-access="group"]')?.classList.contains('meta-automation__public-form-access--dingtalk')).toBe(true)
  })

  it('does not warn when a DingTalk group message uses a protected public form with an allowlist in the inline form', async () => {
    const { client } = mockClient([])
    const { container } = mount({
      visible: true,
      sheetId: 'sheet_1',
      fields,
      views: viewsWithProtectedPublicFormAllowlist,
      client,
    })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const publicFormSelect = container.querySelector('[data-automation-field="publicFormViewId"]') as HTMLElement
    epSetSelect(publicFormSelect, 'view_form')
    await flushPromises()

    expect(container.textContent).not.toContain('allows all bound DingTalk users to submit')
    expect(container.textContent).not.toContain('is fully public')
    expect(container.querySelector('[data-automation-summary="group"]')?.textContent).toContain('DingTalk-bound users in allowlist can submit')
    expect(container.querySelector('[data-automation-public-form-audience="group"]')?.textContent)
      .toContain('1 local member group can submit after DingTalk checks')
    expect(container.querySelector('[data-automation-public-form-access="group"]')?.getAttribute('data-access-level')).toBe('dingtalk')
  })

  it('warns when a DingTalk person message includes a fully public form link in the inline form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const publicFormSelect = container.querySelector('[data-automation-field="dingtalkPersonPublicFormViewId"]') as HTMLElement
    epSetSelect(publicFormSelect, 'view_form')
    await flushPromises()

    expect(container.textContent).toContain('Public form sharing for "Public Form" is fully public')
    expect(container.textContent).toContain('Use DingTalk-protected access and an allowlist')
    expect(container.querySelector('[data-automation-summary="person"]')?.textContent).toContain('Fully public; anyone with the link can submit')
    expect(container.querySelector('[data-automation-public-form-audience="person"]')?.textContent)
      .toContain('Anyone with the link can submit')
    expect(container.querySelector('[data-automation-public-form-access="person"]')?.getAttribute('data-access-level')).toBe('public')
  })

  it('warns when a DingTalk person message uses a protected public form without an allowlist in the inline form', async () => {
    const { client } = mockClient([])
    const { container } = mount({
      visible: true,
      sheetId: 'sheet_1',
      fields,
      views: viewsWithProtectedPublicFormWithoutAllowlist,
      client,
    })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const publicFormSelect = container.querySelector('[data-automation-field="dingtalkPersonPublicFormViewId"]') as HTMLElement
    epSetSelect(publicFormSelect, 'view_form')
    await flushPromises()

    expect(container.textContent).toContain('Public form sharing for "Public Form" allows all bound DingTalk users to submit')
    expect(container.textContent).toContain('add allowed users or member groups')
    expect(container.querySelector('[data-automation-public-form-audience="person"]')?.textContent)
      .toContain('No local allowlist limits are set; all bound DingTalk users can submit')
    expect(container.querySelector('[data-automation-public-form-access="person"]')?.getAttribute('data-access-level')).toBe('dingtalk')
  })

  it('warns when a DingTalk person message selects a public form without a token in the inline form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views: viewsWithMissingPublicToken, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const publicFormSelect = container.querySelector('[data-automation-field="dingtalkPersonPublicFormViewId"]') as HTMLElement
    epSetSelect(publicFormSelect, 'view_form')
    await flushPromises()

    expect(container.textContent).toContain('Public form sharing for "Public Form" is missing a public token')
    expect(container.querySelector('[data-automation-public-form-audience="person"]')?.textContent)
      .toContain('Allowed audience unavailable')
    expect(container.querySelector('[data-automation-public-form-access="person"]')?.getAttribute('data-access-level')).toBe('unavailable')
    expect(container.querySelector('[data-automation-public-form-access="person"]')?.classList.contains('meta-automation__public-form-access--unavailable')).toBe(true)
  })

  it('disables creating a DingTalk person automation when the selected public form link cannot work', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views: viewsWithMissingPublicToken, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'DingTalk person notify'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const userIdsInput = container.querySelector('[data-automation-field="dingtalkPersonUserIds"]') as HTMLTextAreaElement
    userIdsInput.value = 'user_1'
    userIdsInput.dispatchEvent(new Event('input', { bubbles: true }))

    const titleInput = container.querySelector('[data-automation-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))

    const publicFormSelect = container.querySelector('[data-automation-field="dingtalkPersonPublicFormViewId"]') as HTMLElement
    epSetSelect(publicFormSelect, 'view_form')
    await flushPromises()

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    expect(container.textContent).toContain('Public form sharing for "Public Form" is missing a public token')
    expect(saveBtn.disabled).toBe(true)
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(0)
  })

  it('creates DingTalk person automation via form', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'DingTalk person notify'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const userIdsInput = container.querySelector('[data-automation-field="dingtalkPersonUserIds"]') as HTMLTextAreaElement
    userIdsInput.value = 'user_1, user_2'
    userIdsInput.dispatchEvent(new Event('input', { bubbles: true }))

    const titleInput = container.querySelector('[data-automation-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))

    const publicFormSelect = container.querySelector('[data-automation-field="dingtalkPersonPublicFormViewId"]') as HTMLElement
    epSetSelect(publicFormSelect, 'view_form')

    const internalViewSelect = container.querySelector('[data-automation-field="dingtalkPersonInternalViewId"]') as HTMLElement
    epSetSelect(internalViewSelect, 'view_grid')
    await flushPromises()

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(1)
    const body = JSON.parse(postCalls[0][1]?.body as string)
    expect(body.actionType).toBe('send_dingtalk_person_message')
    expect(body.actionConfig).toEqual({
      userIds: ['user_1', 'user_2'],
      titleTemplate: 'Ticket {{recordId}}',
      bodyTemplate: 'Please fill {{record.status}}',
      publicFormViewId: 'view_form',
      internalViewId: 'view_grid',
    })
  })

  it('creates DingTalk person automation with only a dynamic record recipient path', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'DingTalk dynamic notify'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const recipientFieldInput = container.querySelector('[data-automation-field="dingtalkPersonRecipientFieldPath"]') as HTMLInputElement
    recipientFieldInput.value = 'record.assigneeUserIds'
    recipientFieldInput.dispatchEvent(new Event('input', { bubbles: true }))

    const titleInput = container.querySelector('[data-automation-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const summary = container.querySelector('[data-automation-summary="person"]')
    expect(summary?.textContent).toContain('Record recipients:')
    expect(summary?.textContent).toContain('record.assigneeUserIds')

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(false)
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(1)
    const body = JSON.parse(postCalls[0][1]?.body as string)
    expect(body.actionConfig).toEqual({
      userIds: [],
      userIdFieldPath: 'record.assigneeUserIds',
      userIdFieldPaths: ['record.assigneeUserIds'],
      titleTemplate: 'Ticket {{recordId}}',
      bodyTemplate: 'Please fill {{record.status}}',
    })
  })

  it('creates DingTalk person automation with only a dynamic member group record path', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'DingTalk dynamic member-group notify'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const memberGroupFieldInput = container.querySelector('[data-automation-field="dingtalkPersonMemberGroupRecipientFieldPath"]') as HTMLInputElement
    memberGroupFieldInput.value = 'record.watcherGroupIds'
    memberGroupFieldInput.dispatchEvent(new Event('input', { bubbles: true }))

    const titleInput = container.querySelector('[data-automation-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const summary = container.querySelector('[data-automation-summary="person"]')
    expect(summary?.textContent).toContain('Record member groups:')
    expect(summary?.textContent).toContain('record.watcherGroupIds')

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(false)
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(1)
    const body = JSON.parse(postCalls[0][1]?.body as string)
    expect(body.actionConfig).toEqual({
      userIds: [],
      memberGroupIdFieldPath: 'record.watcherGroupIds',
      memberGroupIdFieldPaths: ['record.watcherGroupIds'],
      titleTemplate: 'Ticket {{recordId}}',
      bodyTemplate: 'Please fill {{record.status}}',
    })
  })

  it('disables creating a DingTalk person automation when dynamic recipient paths parse empty', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'DingTalk invalid dynamic recipients'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const recipientFieldInput = container.querySelector('[data-automation-field="dingtalkPersonRecipientFieldPath"]') as HTMLInputElement
    recipientFieldInput.value = 'record., ,'
    recipientFieldInput.dispatchEvent(new Event('input', { bubbles: true }))

    const memberGroupFieldInput = container.querySelector('[data-automation-field="dingtalkPersonMemberGroupRecipientFieldPath"]') as HTMLInputElement
    memberGroupFieldInput.value = ','
    memberGroupFieldInput.dispatchEvent(new Event('input', { bubbles: true }))

    const titleInput = container.querySelector('[data-automation-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(0)
  })

  it('disables creating a DingTalk person automation when static recipient lists parse empty', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'DingTalk invalid static recipients'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const userIdsInput = container.querySelector('[data-automation-field="dingtalkPersonUserIds"]') as HTMLTextAreaElement
    userIdsInput.value = ',\n,'
    userIdsInput.dispatchEvent(new Event('input', { bubbles: true }))

    const memberGroupIdsInput = container.querySelector('[data-automation-field="dingtalkPersonMemberGroupIds"]') as HTMLTextAreaElement
    memberGroupIdsInput.value = ','
    memberGroupIdsInput.dispatchEvent(new Event('input', { bubbles: true }))

    const titleInput = container.querySelector('[data-automation-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(0)
  })

  it('can remove a selected dynamic member group recipient field chip in the inline form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const memberGroupFieldInput = container.querySelector('[data-automation-field="dingtalkPersonMemberGroupRecipientFieldPath"]') as HTMLInputElement
    memberGroupFieldInput.value = 'record.watcherGroupIds, record.escalationGroupId'
    memberGroupFieldInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const firstChip = container.querySelector('[data-automation-member-group-recipient-field="watcherGroupIds"]') as HTMLButtonElement
    expect(firstChip?.textContent).toContain('record.watcherGroupIds')
    firstChip.click()
    await flushPromises()

    expect(memberGroupFieldInput.value).toBe('record.escalationGroupId')
    expect(container.querySelector('[data-automation-member-group-recipient-field="watcherGroupIds"]')).toBeNull()
  })

  it('warns when a dynamic member group recipient path is unknown in the inline form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const memberGroupFieldInput = container.querySelector('[data-automation-field="dingtalkPersonMemberGroupRecipientFieldPath"]') as HTMLInputElement
    memberGroupFieldInput.value = 'record.unknownGroupField'
    memberGroupFieldInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    expect(container.textContent).toContain('record.unknownGroupField is not a known field in this sheet')
  })

  it('warns when a dynamic member group recipient path points at a user field in the inline form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const memberGroupFieldInput = container.querySelector('[data-automation-field="dingtalkPersonMemberGroupRecipientFieldPath"]') as HTMLInputElement
    memberGroupFieldInput.value = 'record.assigneeUserIds'
    memberGroupFieldInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    expect(container.textContent).toContain('record.assigneeUserIds is a user field; use Record recipient field paths instead.')
  })

  it('can pick a member group recipient field for DingTalk person automation', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const fieldSelect = container.querySelector('[data-automation-field="dingtalkPersonMemberGroupRecipientFieldSelect"]') as HTMLElement
    epSetSelect(fieldSelect, 'watcherGroupIds')
    await flushPromises()

    const memberGroupFieldInput = container.querySelector('[data-automation-field="dingtalkPersonMemberGroupRecipientFieldPath"]') as HTMLInputElement
    const summary = container.querySelector('[data-automation-summary="person"]')
    expect(memberGroupFieldInput.value).toBe('record.watcherGroupIds')
    expect(summary?.textContent).toContain('Watcher groups (record.watcherGroupIds)')
  })

  it('only lists explicit member group fields in the member group recipient picker', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const fieldSelect = container.querySelector('[data-automation-field="dingtalkPersonMemberGroupRecipientFieldSelect"]') as HTMLElement
    const optionValues = epOptions(fieldSelect).map((option) => option.value)
    expect(optionValues).toContain('watcherGroupIds')
    expect(optionValues).toContain('escalationGroupId')
    expect(optionValues).not.toContain('assigneeUserIds')
    expect(optionValues).not.toContain('fld_1')
  })

  it('can pick a record recipient field for DingTalk person automation', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const fieldSelect = container.querySelector('[data-automation-field="dingtalkPersonRecipientFieldSelect"]') as HTMLElement
    epSetSelect(fieldSelect, 'assigneeUserIds')
    await flushPromises()

    const recipientFieldInput = container.querySelector('[data-automation-field="dingtalkPersonRecipientFieldPath"]') as HTMLInputElement
    const summary = container.querySelector('[data-automation-summary="person"]')
    expect(recipientFieldInput.value).toBe('record.assigneeUserIds')
    expect(summary?.textContent).toContain('Assignees (record.assigneeUserIds)')
  })

  it('only lists user fields in the DingTalk person recipient picker', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const fieldSelect = container.querySelector('[data-automation-field="dingtalkPersonRecipientFieldSelect"]') as HTMLElement
    const optionValues = epOptions(fieldSelect).map((option) => option.value)
    expect(optionValues).toContain('assigneeUserIds')
    expect(optionValues).toContain('reviewerUserId')
    expect(optionValues).not.toContain('fld_1')
  })

  it('can append multiple record recipient fields for DingTalk person automation', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'DingTalk multi dynamic notify'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const fieldSelect = container.querySelector('[data-automation-field="dingtalkPersonRecipientFieldSelect"]') as HTMLElement
    epSetSelect(fieldSelect, 'assigneeUserIds')
    await flushPromises()
    epSetSelect(fieldSelect, 'reviewerUserId')
    await flushPromises()

    const recipientFieldInput = container.querySelector('[data-automation-field="dingtalkPersonRecipientFieldPath"]') as HTMLInputElement
    expect(recipientFieldInput.value).toBe('record.assigneeUserIds, record.reviewerUserId')

    const titleInput = container.querySelector('[data-automation-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    const body = JSON.parse(postCalls[0][1]?.body as string)
    expect(body.actionConfig).toEqual({
      userIds: [],
      userIdFieldPath: 'record.assigneeUserIds',
      userIdFieldPaths: ['record.assigneeUserIds', 'record.reviewerUserId'],
      titleTemplate: 'Ticket {{recordId}}',
      bodyTemplate: 'Please fill {{record.status}}',
    })
  })

  it('can remove a selected dynamic recipient field chip in the inline form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const fieldSelect = container.querySelector('[data-automation-field="dingtalkPersonRecipientFieldSelect"]') as HTMLElement
    epSetSelect(fieldSelect, 'assigneeUserIds')
    await flushPromises()
    epSetSelect(fieldSelect, 'reviewerUserId')
    await flushPromises()

    const firstChip = container.querySelector('[data-automation-recipient-field="assigneeUserIds"]') as HTMLButtonElement
    expect(firstChip?.textContent).toContain('Assignees')
    firstChip.click()
    await flushPromises()

    const recipientFieldInput = container.querySelector('[data-automation-field="dingtalkPersonRecipientFieldPath"]') as HTMLInputElement
    expect(recipientFieldInput.value).toBe('record.reviewerUserId')
    expect(container.querySelector('[data-automation-recipient-field="assigneeUserIds"]')).toBeNull()
  })

  it('can search and add DingTalk person recipients before save', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'DingTalk search notify'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const searchInput = container.querySelector('[data-automation-field="dingtalkPersonUserSearch"]') as HTMLInputElement
    searchInput.value = 'lin'
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const suggestion = container.querySelector('[data-automation-person-suggestion="user:user_1"]') as HTMLButtonElement
    expect(suggestion).toBeTruthy()
    expect(suggestion.textContent).toContain('DingTalk direct message ready; form authorization enabled')
    suggestion.click()
    await flushPromises()

    const selectedRecipient = container.querySelector('[data-automation-person-recipient="user_1"]') as HTMLElement
    expect(selectedRecipient.textContent).toContain('DingTalk direct message ready; form authorization enabled')

    searchInput.value = 'sales'
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const groupSuggestion = container.querySelector('[data-automation-person-suggestion="member-group:group_1"]') as HTMLButtonElement
    expect(groupSuggestion).toBeTruthy()
    expect(groupSuggestion.textContent).toContain('Member group members are checked individually for DingTalk delivery')
    groupSuggestion.click()
    await flushPromises()

    const selectedGroup = container.querySelector('[data-automation-person-member-group="group_1"]') as HTMLElement
    expect(selectedGroup.textContent).toContain('Member group members are checked individually for DingTalk delivery')

    const userIdsInput = container.querySelector('[data-automation-field="dingtalkPersonUserIds"]') as HTMLTextAreaElement
    expect(userIdsInput.value).toBe('user_1')
    const memberGroupIdsInput = container.querySelector('[data-automation-field="dingtalkPersonMemberGroupIds"]') as HTMLTextAreaElement
    expect(memberGroupIdsInput.value).toBe('group_1')

    const titleInput = container.querySelector('[data-automation-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Ticket {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Please fill {{record.status}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    saveBtn.click()
    await flushPromises()

    const isPreflight = (url: string) => url.includes('/automations/dingtalk-person-recipient-status')
    const postCalls = fetchFn.mock.calls.filter(([url, init]: [string, RequestInit | undefined]) => init?.method === 'POST' && !isPreflight(url))
    expect(postCalls.length).toBe(1)
    // the picked user was checked with the sender-side preflight
    expect(fetchFn.mock.calls.some(([url, init]: [string, RequestInit | undefined]) => isPreflight(url) && JSON.parse(init?.body as string).userIds.includes('user_1'))).toBe(true)
    const body = JSON.parse(postCalls[0][1]?.body as string)
    expect(body.actionConfig.userIds).toEqual(['user_1'])
    expect(body.actionConfig.memberGroupIds).toEqual(['group_1'])
    expect(client.listFormShareCandidates).toHaveBeenCalledTimes(2)
  })

  it('disables inactive DingTalk person user candidates and shows candidate status in the inline form', async () => {
    const { client } = mockClient([])
    client.listFormShareCandidates = vi.fn(async () => ({
      items: [
        {
          subjectType: 'user',
          subjectId: 'user_inactive',
          label: 'Inactive User',
          subtitle: 'inactive@example.com',
          isActive: false,
          accessLevel: 'read',
          dingtalkBound: false,
          dingtalkGrantEnabled: false,
          dingtalkPersonDeliveryAvailable: false,
        },
        {
          subjectType: 'member-group',
          subjectId: 'group_1',
          label: 'Sales Team',
          subtitle: '3 members',
          isActive: true,
          accessLevel: 'write',
          dingtalkBound: null,
          dingtalkGrantEnabled: null,
          dingtalkPersonDeliveryAvailable: null,
        },
        {
          subjectType: 'role',
          subjectId: 'role_admin',
          label: 'Admins',
          subtitle: 'Role',
          isActive: true,
          accessLevel: 'admin',
        },
      ],
      total: 3,
      limit: 8,
      query: 'inactive',
    }))
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const searchInput = container.querySelector('[data-automation-field="dingtalkPersonUserSearch"]') as HTMLInputElement
    searchInput.value = 'inactive'
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const inactiveSuggestion = container.querySelector('[data-automation-person-suggestion="user:user_inactive"]') as HTMLButtonElement
    expect(inactiveSuggestion.disabled).toBe(true)
    expect(inactiveSuggestion.textContent).toContain('User')
    expect(inactiveSuggestion.textContent).toContain('Access: read')
    expect(inactiveSuggestion.textContent).toContain('No DingTalk delivery link; person message will skip until linked')
    expect(inactiveSuggestion.textContent).toContain('Inactive users cannot be added')
    expect(container.querySelector('[data-automation-person-suggestion="user:role_admin"]')).toBeNull()
    expect(container.textContent).not.toContain('Admins')

    inactiveSuggestion.click()
    await flushPromises()

    const userIdsInput = container.querySelector('[data-automation-field="dingtalkPersonUserIds"]') as HTMLTextAreaElement
    expect(userIdsInput.value).toBe('')

    const groupSuggestion = container.querySelector('[data-automation-person-suggestion="member-group:group_1"]') as HTMLButtonElement
    expect(groupSuggestion.disabled).toBe(false)
    expect(groupSuggestion.textContent).toContain('Member group')
    expect(groupSuggestion.textContent).toContain('Access: write')
    expect(groupSuggestion.textContent).toContain('Member group members are checked individually for DingTalk delivery')
    groupSuggestion.click()
    await flushPromises()

    const memberGroupIdsInput = container.querySelector('[data-automation-field="dingtalkPersonMemberGroupIds"]') as HTMLTextAreaElement
    expect(memberGroupIdsInput.value).toBe('group_1')
    expect(client.listFormShareCandidates).toHaveBeenCalledWith('sheet_1', { q: 'inactive', limit: 8 })
  })

  // 客户反馈 2026-10-21 item 1 (review round 1, F2): the quick legacy form's 本地用户 ID box gets the same
  // sender-side preflight as the rule editor.
  it('quick legacy form: typed local user ids are checked on blur and a save with unreachable ones shows a notice', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    ;(container.querySelector('.meta-automation__btn-add') as HTMLButtonElement).click()
    await nextTick()
    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'Typed recipients'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    epSetSelect(container.querySelector('[data-automation-field="actionType"]') as HTMLElement, 'send_dingtalk_person_message')
    await flushPromises()

    const idsInput = container.querySelector('[data-automation-field="dingtalkPersonUserIds"]') as HTMLTextAreaElement
    idsInput.value = 'user_fake_synced, user_fake_inactive, user_fake_unknown'
    idsInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    expect(container.querySelector('[data-automation-field="dingtalkPersonNotLinkedSummary"]')).toBeNull()
    idsInput.dispatchEvent(new FocusEvent('blur'))
    await flushPromises()
    // round 1b: no name known → no name slot (the id is not shown as if it were a name)
    for (const id of ['user_fake_synced', 'user_fake_inactive', 'user_fake_unknown']) {
      expect(container.querySelector(`[data-automation-person-recipient="${id}"] strong`)).toBeNull()
    }

    const preflights = fetchFn.mock.calls.filter(([url]: [string]) => url.includes('/automations/dingtalk-person-recipient-status'))
    expect(preflights).toHaveLength(1)
    expect(JSON.parse(preflights[0][1]?.body as string)).toEqual({ userIds: ['user_fake_synced', 'user_fake_inactive', 'user_fake_unknown'] })
    const states = [...container.querySelectorAll('[data-automation-field="dingtalkPersonRecipientState"]')].map((el) => el.textContent)
    expect(states).toEqual(['Not linked to DingTalk', 'Inactive', 'No user with this ID'])
    const summary = container.querySelector('[data-automation-field="dingtalkPersonNotLinkedSummary"]')?.textContent ?? ''
    expect(summary).toContain('Selected recipients: 1 not linked to DingTalk, 1 inactive, 1 with no matching user')
    for (const id of ['user_fake_synced', 'user_fake_inactive', 'user_fake_unknown']) expect(summary).not.toContain(id)

    const titleInput = container.querySelector('[data-automation-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'T'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'B'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    ;(container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement).click()
    await flushPromises()

    // saved (not blocked) and told
    const saves = fetchFn.mock.calls.filter(([url, init]: [string, RequestInit | undefined]) => init?.method === 'POST' && !url.includes('dingtalk-person-recipient-status'))
    expect(saves).toHaveLength(1)
    expect(document.body.textContent).toContain('Saved. Selected recipients: 1 not linked to DingTalk, 1 inactive, 1 with no matching user')
  })

  it('quick legacy form: a typed id the roster knows is shown by name (status still from the preflight)', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    ;(container.querySelector('.meta-automation__btn-add') as HTMLButtonElement).click()
    await nextTick()
    epSetSelect(container.querySelector('[data-automation-field="actionType"]') as HTMLElement, 'send_dingtalk_person_message')
    await flushPromises()
    const idsInput = container.querySelector('[data-automation-field="dingtalkPersonUserIds"]') as HTMLTextAreaElement
    idsInput.value = 'user_2'
    idsInput.dispatchEvent(new Event('input', { bubbles: true }))
    idsInput.dispatchEvent(new FocusEvent('blur'))
    await flushPromises()

    expect(client.listFormShareCandidates).toHaveBeenCalledWith('sheet_1', { q: 'user_2', limit: 50 })
    const chip = container.querySelector('[data-automation-person-recipient="user_2"]') as HTMLElement
    expect(chip.querySelector('[data-automation-field="dingtalkPersonRecipientName"]')?.textContent).toBe('Zhao Ming')
    expect(chip.querySelector('[data-automation-field="dingtalkPersonRecipientState"]')?.textContent).toBe('Not linked to DingTalk')
  })

  it('quick legacy form: a roleless user the sender reaches reads as outside the member list, not 未找到该用户', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    ;(container.querySelector('.meta-automation__btn-add') as HTMLButtonElement).click()
    await nextTick()
    epSetSelect(container.querySelector('[data-automation-field="actionType"]') as HTMLElement, 'send_dingtalk_person_message')
    await flushPromises()
    const idsInput = container.querySelector('[data-automation-field="dingtalkPersonUserIds"]') as HTMLTextAreaElement
    idsInput.value = 'user_fake_roleless_linked'
    idsInput.dispatchEvent(new Event('input', { bubbles: true }))
    idsInput.dispatchEvent(new FocusEvent('blur'))
    await flushPromises()

    const chip = container.querySelector('[data-automation-person-recipient="user_fake_roleless_linked"]') as HTMLElement
    expect(chip.querySelector('[data-automation-field="dingtalkPersonRecipientOutsideMemberList"]')?.textContent)
      .toBe('User exists, but is not in this table’s member list')
    expect(chip.querySelector('[data-automation-field="dingtalkPersonRecipientState"]')).toBeNull()
    expect(container.querySelector('[data-automation-field="dingtalkPersonNotLinkedSummary"]')).toBeNull()
  })

  // Review round 2: the advanced editor's DingTalk recipient notice is shown by the HOST only after the save
  // really succeeded — a refused save (400 / 503) must never read 「已保存」.
  for (const outcome of ['fails', 'succeeds'] as const) {
    it(`advanced editor: when the save ${outcome}, the 「已保存」 DingTalk notice is ${outcome === 'fails' ? 'NOT ' : ''}shown`, async () => {
      const personRule = fakeRule({
        name: 'DingTalk person notify',
        actionType: 'send_dingtalk_person_message',
        actionConfig: { userIds: ['user_2'], titleTemplate: 'T', bodyTemplate: 'B' },
        actions: [{ type: 'send_dingtalk_person_message', config: { userIds: ['user_2'], titleTemplate: 'T', bodyTemplate: 'B' } }],
      })
      const { client, fetchFn } = mockClient([personRule], outcome === 'fails'
        ? { patchError: { status: 400, code: 'VALIDATION_ERROR', message: 'Rejected by the server' } }
        : {})
      const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
      await flushPromises()
      ;(container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement).click()
      await flushPromises()
      // the preflight says user_2 is not linked
      expect(document.querySelector('[data-field="dingtalkPersonNotLinkedSummary"]')?.textContent).toContain('1 selected user is not linked to DingTalk')

      ;(document.querySelector('[data-action="save"]') as HTMLButtonElement).click()
      await flushPromises()

      expect(fetchFn.mock.calls.some(([, init]: [string, RequestInit | undefined]) => init?.method === 'PATCH')).toBe(true)
      if (outcome === 'fails') {
        expect(document.body.textContent).not.toContain('Saved. 1 selected user is not linked')
        // the editor stays open for a fix
        expect(document.querySelector('[data-action="save"]')).toBeTruthy()
      } else {
        expect(document.body.textContent).toContain('Saved. 1 selected user is not linked to DingTalk')
      }
    })
  }

  it('a run log row that skipped DingTalk recipients opens the rule’s person delivery records on 跳过（未绑定）', async () => {
    const { client, fetchFn } = mockClient([
      fakeRule({
        name: 'DingTalk person notify',
        actionType: 'send_dingtalk_person_message',
        actionConfig: { userIds: ['user_1'], titleTemplate: 'T', bodyTemplate: 'B' },
      }),
    ], {
      logs: [{
        id: 'exec_skip',
        ruleId: 'rule_1',
        status: 'skipped',
        triggeredBy: 'event',
        triggeredAt: '2026-10-21T10:00:00Z',
        duration: 5,
        steps: [{
          actionType: 'send_dingtalk_person_message',
          status: 'skipped',
          output: { reason: 'dingtalk_recipients_unreachable', notifiedUsers: 0, skippedRecipientCount: 1, skippedUserIds: ['user_unbound'], skippedReasonCounts: { notLinked: 1, inactive: 0, notFound: 0 } },
        }],
      }],
    })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    ;(container.querySelector('[data-automation-logs="true"]') as HTMLButtonElement).click()
    await flushPromises()
    ;(document.querySelector('[data-log-id="exec_skip"]') as HTMLElement).click()
    await flushPromises()
    expect(document.querySelector('.meta-log-viewer')?.textContent ?? '').not.toContain('user_unbound')

    ;(document.querySelector('[data-action="open-person-deliveries"]') as HTMLButtonElement).click()
    await flushPromises()

    expect(document.querySelector('.meta-log-viewer')).toBeNull()
    const statusFilter = document.querySelector('.meta-person-delivery [data-field="statusFilter"]') as HTMLSelectElement
    expect(statusFilter.value).toBe('skipped')
    // review round 2: the skipped filter is asked of the SERVER (not only applied to the latest page)
    expect(fetchFn.mock.calls.some(([url]: [string]) => url.includes('/dingtalk-person-deliveries') && url.includes('status=skipped'))).toBe(true)
    expect(document.querySelector('[data-person-delivery-id="dpd_skipped"]')?.textContent).toContain('Unbound User')
    expect(document.querySelector('[data-person-delivery-id="dpd_1"]')).toBeNull()

  })

  it('opens DingTalk person delivery viewer for person message rules', async () => {
    const { client } = mockClient([
      fakeRule({
        name: 'DingTalk person notify',
        actionType: 'send_dingtalk_person_message',
        actionConfig: {
          userIds: ['user_1'],
          titleTemplate: 'Ticket {{recordId}}',
          bodyTemplate: 'Please fill {{record.status}}',
        },
      }),
    ])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const deliveriesBtn = container.querySelector('[data-automation-person-deliveries="rule_1"]') as HTMLButtonElement
    expect(deliveriesBtn).toBeTruthy()
    deliveriesBtn.click()
    await flushPromises()

    const delivery = document.querySelector('[data-person-delivery-id="dpd_1"]')
    expect(delivery?.textContent).toContain('Lin Lan')
    expect(delivery?.textContent).toContain('Ticket rec_1 ready')
    const skippedDelivery = document.querySelector('[data-person-delivery-id="dpd_skipped"]')
    expect(skippedDelivery?.textContent).toContain('Unbound User')
    expect(skippedDelivery?.textContent).toContain('skipped')
    expect(skippedDelivery?.textContent).toContain('DingTalk account is not linked or user is inactive')
    expect(skippedDelivery?.querySelector('[data-status="skipped"]')).toBeTruthy()

    const statusFilter = document.querySelector('.meta-person-delivery [data-field="statusFilter"]') as HTMLSelectElement
    statusFilter.value = 'skipped'
    statusFilter.dispatchEvent(new Event('change', { bubbles: true }))
    await flushPromises()

    expect(document.querySelector('[data-person-delivery-id="dpd_1"]')).toBeNull()
    expect(document.querySelector('[data-person-delivery-id="dpd_skipped"]')?.textContent).toContain('Unbound User')
  })

  it('opens DingTalk group delivery viewer for group message rules', async () => {
    const { client, fetchFn } = mockClient([
      fakeRule({
        name: 'DingTalk group notify',
        actionType: 'send_dingtalk_group_message',
        actionConfig: {
          destinationId: 'dt_1',
          titleTemplate: 'Ticket {{recordId}}',
          bodyTemplate: 'Please fill {{record.status}}',
        },
      }),
    ])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const deliveriesBtn = container.querySelector('[data-automation-group-deliveries="rule_1"]') as HTMLButtonElement
    expect(deliveriesBtn).toBeTruthy()
    deliveriesBtn.click()
    await flushPromises()

    const delivery = document.querySelector('[data-group-delivery-id="dgd_1"]')
    expect(delivery?.textContent).toContain('Ops Group')
    expect(delivery?.textContent).toContain('Ticket rec_1 pending')
    expect(fetchFn.mock.calls.some(([url]) => String(url).includes('/api/multitable/sheets/sheet_1/automations/rule_1/dingtalk-group-deliveries'))).toBe(true)
  })

  it('shows DingTalk group delivery load errors instead of an empty history', async () => {
    const { client } = mockClient([
      fakeRule({
        name: 'DingTalk group notify',
        actionType: 'send_dingtalk_group_message',
        actionConfig: {
          destinationId: 'dt_1',
          titleTemplate: 'Ticket {{recordId}}',
          bodyTemplate: 'Please fill {{record.status}}',
        },
      }),
    ], { groupDeliveryErrorMessage: 'Delivery history unavailable' })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const deliveriesBtn = container.querySelector('[data-automation-group-deliveries="rule_1"]') as HTMLButtonElement
    deliveriesBtn.click()
    await flushPromises()

    const error = document.querySelector('[data-group-delivery-error="true"]')
    expect(error?.textContent).toContain('Delivery history unavailable')
    expect(document.querySelector('[data-group-delivery-id="dgd_1"]')).toBeNull()
    expect(document.querySelector('.meta-group-delivery [data-empty="true"]')).toBeNull()
  })

  it('opens DingTalk group delivery viewer for V1 multi-action rules', async () => {
    const { client, fetchFn } = mockClient([
      fakeRule({
        name: 'Multi-step group notify',
        actionType: 'notify',
        actionConfig: { message: 'Internal note' },
        actions: [
          { type: 'notify', config: { message: 'Internal note' } },
          {
            type: 'send_dingtalk_group_message',
            config: {
              destinationId: 'dt_1',
              titleTemplate: 'Ticket {{recordId}}',
              bodyTemplate: 'Please fill {{record.status}}',
            },
          },
        ],
      }),
    ])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const deliveriesBtn = container.querySelector('[data-automation-group-deliveries="rule_1"]') as HTMLButtonElement
    expect(deliveriesBtn).toBeTruthy()
    deliveriesBtn.click()
    await flushPromises()

    const delivery = document.querySelector('[data-group-delivery-id="dgd_1"]')
    expect(delivery?.textContent).toContain('Ops Group')
    expect(fetchFn.mock.calls.some(([url]) => String(url).includes('/api/multitable/sheets/sheet_1/automations/rule_1/dingtalk-group-deliveries'))).toBe(true)
  })

  it('opens DingTalk person delivery viewer for V1 multi-action rules', async () => {
    const { client, fetchFn } = mockClient([
      fakeRule({
        name: 'Multi-step person notify',
        actionType: 'notify',
        actionConfig: { message: 'Internal note' },
        actions: [
          { type: 'notify', config: { message: 'Internal note' } },
          {
            type: 'send_dingtalk_person_message',
            config: {
              userIds: ['user_1'],
              titleTemplate: 'Ticket {{recordId}}',
              bodyTemplate: 'Please fill {{record.status}}',
            },
          },
        ],
      }),
    ])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const deliveriesBtn = container.querySelector('[data-automation-person-deliveries="rule_1"]') as HTMLButtonElement
    expect(deliveriesBtn).toBeTruthy()
    deliveriesBtn.click()
    await flushPromises()

    const delivery = document.querySelector('[data-person-delivery-id="dpd_1"]')
    expect(delivery?.textContent).toContain('Lin Lan')
    expect(fetchFn.mock.calls.some(([url]) => String(url).includes('/api/multitable/sheets/sheet_1/automations/rule_1/dingtalk-person-deliveries'))).toBe(true)
  })

  it('shows DingTalk person delivery load errors instead of an empty history', async () => {
    const { client } = mockClient([
      fakeRule({
        name: 'Multi-step person notify',
        actionType: 'send_dingtalk_person_message',
        actionConfig: {
          userIds: ['user_1'],
          titleTemplate: 'Ticket {{recordId}}',
          bodyTemplate: 'Please fill {{record.status}}',
        },
      }),
    ], { personDeliveryErrorMessage: 'Person delivery query failed' })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const deliveriesBtn = container.querySelector('[data-automation-person-deliveries="rule_1"]') as HTMLButtonElement
    deliveriesBtn.click()
    await flushPromises()

    const error = document.querySelector('[data-person-delivery-error="true"]')
    expect(error?.textContent).toContain('Person delivery query failed')
    expect(document.querySelector('[data-person-delivery-id="dpd_1"]')).toBeNull()
    expect(document.querySelector('.meta-person-delivery [data-empty="true"]')).toBeNull()
  })

  async function successfulTestStatus(rule: AutomationRule, steps: Array<Record<string, unknown>> = [], error?: string): Promise<string> {
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { client } = mockClient([rule], {
      testExecution: {
        id: 'exec_1', ruleId: rule.id, status: error ? 'failed' : 'success', ...(error ? { error } : {}), triggeredBy: 'manual_test',
        triggeredAt: '2026-12-25T00:00:00.000Z', duration: 32, steps,
      },
    })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    ;(container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement).click()
    await flushPromises()
    ;(container.querySelector('[data-action="test"]') as HTMLButtonElement).click()
    await flushPromises()
    return container.querySelector('[data-automation-test-status="rule_1"]')?.textContent?.trim() ?? ''
  }

  it('keeps the successful test-run sentence byte-identical without read or conversion steps', async () => {
    expect(await successfulTestStatus(fakeRule())).toBe('Test run succeeded (32 ms).')
  })

  it.each([
    ['zh-CN', 'send_notification'],
    ['en', 'send_dingtalk_group_message'],
    ['en', 'send_dingtalk_person_message'],
  ] as const)('explains the simulated merge on the %s test result for %s', async (locale, actionType) => {
    useLocale().setLocale(locale)
    const rule = fakeRule({ actionType, actionConfig: { userIds: ['user_1'], mergeRows: { viewId: 'view_grid' } } })
    const text = await successfulTestStatus(rule, [{
      actionType, status: 'success', simulated: true,
      output: { dryRun: true, dispatched: false, plan: { wouldMerge: true, message: 'private title' } },
    }])
    expect(text).toContain('32 ms')
    expect(text).toContain(locale === 'zh-CN'
      ? '只模拟合并消息，不会将行加入批次，也不会发送消息'
      : 'only simulates merged messages. No rows are batched and no message is sent')
    expect(text).not.toContain('private title')
    if (actionType === 'send_dingtalk_person_message') expect(text).toContain('recipients were not checked')
  })

  it.each(['zh-CN', 'en'])('explains in %s that the simulation creates no approval', async locale => {
    useLocale().setLocale(locale)
    const mergeRows = { templateId: 'workflow' }
    const rule = fakeRule({ actionType: 'start_approval', actionConfig: { mergeRows, batchApprovalPin: 'server-version' } })
    const text = await successfulTestStatus(rule, [{
      actionType: 'start_approval', status: 'success', simulated: true,
      output: { dryRun: true, dispatched: false, plan: { wouldMerge: true, mergeRows } },
    }])
    expect(text).toContain(locale === 'zh-CN' ? '只模拟整批审批，不会创建审批' : 'No approval is created.')
    expect(text).not.toMatch(/server-version|wouldMerge|merged messages|合并消息/)
  })

  it('says that a top-level read was simulated', async () => {
    const text = await successfulTestStatus(fakeRule(), [{ actionType: 'call_connection', status: 'success', simulated: true, output: { dryRun: true } }])
    expect(text).toBe('Test run succeeded (32 ms). External-connection reads and conversions were simulated; no external data was read.')
  })

  it('zh: a branch that waits for a read is no failure of the rule; other codes are put in words', async () => {
    useLocale().setLocale('zh-CN')
    const stop = 'not_started(input_unresolved)'
    const branch = { actionType: 'condition_branch', status: 'failed', error: stop }
    const read = { actionType: 'call_connection', status: 'success', simulated: true }
    expect(await successfulTestStatus(fakeRule(), [read, branch], stop)).toContain('测试运行停在条件分支')
    expect(document.querySelector('[data-automation-test-status="rule_1"]')?.outerHTML).toContain('warning')
    document.body.innerHTML = ''
    const plain = await successfulTestStatus(fakeRule(), [branch], stop)
    expect(plain).toContain('测试运行失败：')
    expect(plain).not.toContain(stop)
    document.body.innerHTML = ''
    expect(await successfulTestStatus(fakeRule(), [], 'something else')).toBe('测试运行失败：something else')
  })

  it('zh: says it for a conversion in the branch that was taken, and not for one that was not', async () => {
    useLocale().setLocale('zh-CN')
    const config = {
      branches: [{ key: 'few', conditions: { conjunction: 'AND', conditions: [] }, actions: [{ type: 'transform_records' as const, config: {} }] }],
    }
    const rule = () => fakeRule({ actionType: 'condition_branch', actionConfig: config, actions: [{ type: 'condition_branch', config }] })
    const branch = (output: Record<string, unknown>) => [{ actionType: 'condition_branch', status: 'success', output }]
    expect(await successfulTestStatus(rule(), branch({ selectedBranchKey: 'few', branchSteps: [{ actionType: 'transform_records', status: 'success' }] })))
      .toBe('测试运行成功 (32 ms)。其中的读取外部连接和转换步骤只是模拟，没有真正读取外部数据。')
    document.body.innerHTML = ''
    expect(await successfulTestStatus(rule(), branch({ selectedBranchKey: null }))).toBe('测试运行成功 (32 ms)。')
  })

  it('shows a generic running status for non-DingTalk automation test runs', async () => {
    let resolveExecution!: (value: Record<string, unknown>) => void
    const testExecutionPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveExecution = resolve
    })
    const { client } = mockClient([
      fakeRule({
        name: 'Internal notification',
        actionType: 'notify',
        actionConfig: { message: 'Internal only' },
        actions: [{ type: 'notify', config: { message: 'Internal only' } }],
      }),
    ], { testExecution: testExecutionPromise })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    ;(container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement).click()
    await flushPromises()
    ;(container.querySelector('[data-action="test"]') as HTMLButtonElement).click()
    await nextTick()

    const status = container.querySelector('[data-field="testRunStatus"]')
    expect(status?.textContent).toContain('Running test.')
    expect(status?.textContent).not.toContain('DingTalk')

    resolveExecution({
      id: 'exec_1',
      ruleId: 'rule_1',
      status: 'success',
      triggeredBy: 'test',
      triggeredAt: '2026-04-21T00:00:00.000Z',
      duration: 32,
      steps: [],
    })
    await flushPromises()

    expect(container.querySelector('[data-field="testRunStatus"]')?.textContent).toContain('Test run succeeded')
  })

  it('shows a successful automation test run status and refreshes stats', async () => {
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { client, fetchFn } = mockClient([
      fakeRule({
        name: 'DingTalk group notify',
        actionType: 'send_dingtalk_group_message',
        actionConfig: {
          destinationId: 'dt_1',
          titleTemplate: 'Ticket {{recordId}}',
          bodyTemplate: 'Please fill {{record.status}}',
        },
        actions: [{
          type: 'send_dingtalk_group_message',
          config: { destinationId: 'dt_1', titleTemplate: 'Ticket {{recordId}}', bodyTemplate: 'Please fill' },
        }],
      }),
    ])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    ;(container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement).click()
    await flushPromises()

    const testBtn = container.querySelector('[data-action="test"]') as HTMLButtonElement
    expect(testBtn.disabled).toBe(false)
    // 客户反馈 2026-10-21 item 1 follow-up: the UI test run is a simulation; the copy no longer claims real sends.
    expect(container.textContent).toContain('Test Run simulates the saved rule: it sends no DingTalk messages')
    expect(container.textContent).not.toContain('can send real DingTalk messages')

    testBtn.click()
    await flushPromises()

    expect(fetchFn.mock.calls.some(([url, init]) =>
      String(url).includes('/api/multitable/sheets/sheet_1/automations/rule_1/test') && init?.method === 'POST',
    )).toBe(true)
    expect(container.querySelector('[data-field="testRunStatus"]')?.textContent).toContain('Test run succeeded (32 ms)')
    expect(container.querySelector('[data-automation-test-status="rule_1"]')?.textContent).toContain('Test run succeeded (32 ms)')
    expect(fetchFn.mock.calls.filter(([url]) => String(url).endsWith('/stats')).length).toBeGreaterThanOrEqual(2)
  })

  it('localizes zh-CN automation test run messages while preserving raw durations and backend errors', async () => {
    useLocale().setLocale('zh-CN')
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    let resolveExecution!: (value: Record<string, unknown>) => void
    const testExecution = new Promise<Record<string, unknown>>((resolve) => {
      resolveExecution = resolve
    })
    const { client } = mockClient([
      fakeRule({
        name: 'DingTalk group notify',
        actionType: 'send_dingtalk_group_message',
        actionConfig: {
          destinationId: 'dt_1',
          titleTemplate: 'Ticket {{recordId}}',
          bodyTemplate: 'Please fill {{record.status}}',
        },
        actions: [{
          type: 'send_dingtalk_group_message',
          config: { destinationId: 'dt_1', titleTemplate: 'Ticket {{recordId}}', bodyTemplate: 'Please fill' },
        }],
      }),
    ], { testExecution })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    ;(container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement).click()
    await flushPromises()

    const testBtn = container.querySelector('[data-action="test"]') as HTMLButtonElement
    expect(testBtn.disabled).toBe(false)
    expect(container.textContent).toContain('测试运行是对已保存规则的模拟：不会发送任何钉钉消息')
    expect(container.textContent).not.toContain('发送真实消息')

    testBtn.click()
    // UF-8: the test-run confirm is now async (ElMessageBox) — flush microtasks so the handler
    // passes the resolved confirm and sets the running state; the execution promise itself is
    // still pending, so the interim status stays assertable.
    await flushPromises()

    expect(container.querySelector('[data-field="testRunStatus"]')?.textContent)
      .toContain('正在模拟运行测试，不会发送钉钉消息。')

    resolveExecution({
      id: 'exec_1',
      ruleId: 'rule_1',
      status: 'success',
      triggeredBy: 'test',
      triggeredAt: '2026-04-21T00:00:00.000Z',
      duration: 32,
      steps: [],
    })
    await flushPromises()

    expect(container.querySelector('[data-field="testRunStatus"]')?.textContent).toContain('测试运行成功 (32 ms)。')
    expect(container.querySelector('[data-automation-test-status="rule_1"]')?.textContent).toContain('测试运行成功 (32 ms)。')
  })

  // 客户反馈 2026-10-21 (a): a DingTalk person message that reached nobody must not read as success.
  describe('DingTalk person message test-run outcome (customer feedback 2026-10-21)', () => {
    const personRule = () => fakeRule({
      name: 'DingTalk person notify',
      actionType: 'send_dingtalk_person_message',
      actionConfig: { userIds: ['user_fake_1'], titleTemplate: 'T', bodyTemplate: 'B' },
      actions: [{
        type: 'send_dingtalk_person_message',
        config: { userIds: ['user_fake_1'], titleTemplate: 'T', bodyTemplate: 'B' },
      }],
    })
    async function runTest(testExecution: Record<string, unknown>) {
      vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
      const { client } = mockClient([personRule()], { testExecution })
      const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
      await flushPromises()
      ;(container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement).click()
      await flushPromises()
      ;(container.querySelector('[data-action="test"]') as HTMLButtonElement).click()
      await flushPromises()
      return container
    }
    const skippedStep = {
      actionType: 'send_dingtalk_person_message',
      status: 'skipped',
      error: 'No DingTalk recipient was reached: 1 skipped (not linked: 1, inactive: 0, not found: 0) (DINGTALK_RECIPIENTS_UNREACHABLE)',
      output: {
        reason: 'dingtalk_recipients_unreachable',
        notifiedUsers: 0,
        skippedRecipientCount: 1,
        skippedUserIds: ['user_fake_1'],
        skippedReasonCounts: { notLinked: 1, inactive: 0, notFound: 0 },
      },
    }

    it('all recipients skipped -> a warning "0 received: N not linked" with the link hint, no ids, never "succeeded"', async () => {
      const container = await runTest({
        id: 'exec_1', ruleId: 'rule_1', status: 'skipped', triggeredBy: 'test',
        triggeredAt: '2026-10-21T00:00:00.000Z', duration: 12, steps: [skippedStep],
      })
      const banner = container.querySelector('[data-automation-test-status="rule_1"]')
      expect(banner?.getAttribute('data-status')).toBe('warning')
      expect(banner?.textContent).toContain('0 received: 1 not linked to DingTalk.')
      expect(banner?.textContent).toContain('must be linked to DingTalk in the directory and sign in with DingTalk once')
      expect(banner?.textContent).not.toContain('succeeded')
      expect(banner?.textContent).not.toContain('user_fake_1')
      expect(container.querySelector('[data-field="testRunStatus"]')?.getAttribute('data-status')).toBe('warning')
    })

    it('zh: 「0 人收到：N 人未绑定钉钉」', async () => {
      useLocale().setLocale('zh-CN')
      const container = await runTest({
        id: 'exec_1', ruleId: 'rule_1', status: 'skipped', triggeredBy: 'test',
        triggeredAt: '2026-10-21T00:00:00.000Z', duration: 12, steps: [skippedStep],
      })
      const text = container.querySelector('[data-automation-test-status="rule_1"]')?.textContent ?? ''
      expect(text).toContain('0 人收到：1 人未绑定钉钉。')
      expect(text).toContain('成员需要先在目录中绑定钉钉账号，并用钉钉登录一次。')
      expect(text).not.toContain('测试运行成功')
    })

    it('a partial delivery inside a successful run is still a warning with the counts', async () => {
      const container = await runTest({
        id: 'exec_1', ruleId: 'rule_1', status: 'success', triggeredBy: 'test',
        triggeredAt: '2026-10-21T00:00:00.000Z', duration: 12,
        steps: [{
          actionType: 'send_dingtalk_person_message',
          status: 'success',
          output: { notifiedUsers: 2, skippedRecipientCount: 1, skippedUserIds: ['user_fake_1'], skippedReasonCounts: { notLinked: 1, inactive: 0, notFound: 0 } },
        }],
      })
      const banner = container.querySelector('[data-automation-test-status="rule_1"]')
      expect(banner?.getAttribute('data-status')).toBe('warning')
      expect(banner?.textContent).toContain('2 received: 1 not linked to DingTalk.')
    })

    it('a simulated person message says it neither sent nor checked DingTalk links', async () => {
      const container = await runTest({
        id: 'exec_1', ruleId: 'rule_1', status: 'success', triggeredBy: 'test', dryRun: true,
        triggeredAt: '2026-10-21T00:00:00.000Z', duration: 3,
        steps: [{ actionType: 'send_dingtalk_person_message', status: 'success', simulated: true, output: { dryRun: true, dispatched: false } }],
      })
      const text = container.querySelector('[data-automation-test-status="rule_1"]')?.textContent ?? ''
      expect(text).toContain('Test run succeeded (3 ms).')
      expect(text).toContain('This was a simulated run: no DingTalk person message was sent and recipients were not checked for a DingTalk link.')
    })
  })

  // 客户反馈 2026-10-21 (c): the empty group list links straight to API & Webhooks > DingTalk Groups.
  it('quick form: empty DingTalk group list offers "open API & Webhooks > DingTalk Groups" and a reload', async () => {
    const onOpenDingtalkGroups = vi.fn()
    const { client, fetchFn } = mockClient([], { dingTalkGroups: [] })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client, canOpenDingTalkGroupSettings: true, onOpenDingtalkGroups })
    await flushPromises()
    ;(container.querySelector('.meta-automation__btn-add') as HTMLButtonElement).click()
    await nextTick()
    epSetSelect(container.querySelector('[data-automation-field="actionType"]') as HTMLElement, 'send_dingtalk_group_message')
    await flushPromises()

    const open = container.querySelector('[data-automation-field="dingtalkOpenGroupSettings"]') as HTMLButtonElement
    expect(open?.textContent).toContain('Open API & Webhooks > DingTalk Groups')
    open.click()
    expect(onOpenDingtalkGroups).toHaveBeenCalledTimes(1)

    const groupReads = () => fetchFn.mock.calls.filter(([url, init]) => String(url).includes('/dingtalk-groups') && (init?.method ?? 'GET') === 'GET').length
    const before = groupReads()
    ;(container.querySelector('[data-automation-field="dingtalkReloadGroups"]') as HTMLButtonElement).click()
    await flushPromises()
    expect(groupReads()).toBe(before + 1)
  })

  it('quick form: without a host that can open the settings, the empty state shows text + reload only', async () => {
    const { client } = mockClient([], { dingTalkGroups: [] })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    ;(container.querySelector('.meta-automation__btn-add') as HTMLButtonElement).click()
    await nextTick()
    epSetSelect(container.querySelector('[data-automation-field="actionType"]') as HTMLElement, 'send_dingtalk_group_message')
    await flushPromises()
    expect(container.querySelector('[data-automation-field="dingtalkOpenGroupSettings"]')).toBeNull()
    expect(container.querySelector('[data-automation-field="dingtalkReloadGroups"]')).not.toBeNull()
  })

  it('localizes a zh-CN automation test run request failure by its code, not the English backend message', async () => {
    useLocale().setLocale('zh-CN')
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { client } = mockClient([
      fakeRule({
        name: 'DingTalk person notify',
        actionType: 'send_dingtalk_person_message',
        actionConfig: { userIds: ['user_1'], titleTemplate: 'Ticket {{recordId}}', bodyTemplate: 'Please fill' },
        actions: [{ type: 'send_dingtalk_person_message', config: { userIds: ['user_1'] } }],
      }),
    ], { testError: { status: 500, code: 'TEST_RUN_FAILED', message: 'Test run failed' } })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    ;(container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement).click()
    await flushPromises()
    ;(container.querySelector('[data-action="test"]') as HTMLButtonElement).click()
    await flushPromises()

    expect(container.querySelector('[data-field="testRunStatus"]')?.textContent)
      .toContain('测试运行请求失败：测试运行在服务端失败，请稍后重试。')
    expect(container.querySelector('[data-field="testRunStatus"]')?.textContent).not.toContain('Test run failed')
    expect(container.querySelector('[data-field="testRunStatus"]')?.getAttribute('data-status')).toBe('failed')
  })

  it('uses a generic running message for non-DingTalk automation tests', async () => {
    let resolveExecution!: (value: Record<string, unknown>) => void
    const testExecution = new Promise<Record<string, unknown>>((resolve) => {
      resolveExecution = resolve
    })
    const { client } = mockClient([
      fakeRule({
        actionType: 'update_record',
        actionConfig: { fieldId: 'fld_1', value: 'Done' },
        actions: [{ type: 'update_record', config: { fieldId: 'fld_1', value: 'Done' } }],
      }),
    ], { testExecution })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    ;(container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement).click()
    await flushPromises()
    ;(container.querySelector('[data-action="test"]') as HTMLButtonElement).click()
    await nextTick()

    const runningStatus = container.querySelector('[data-field="testRunStatus"]')
    expect(runningStatus?.textContent).toContain('Running test.')
    expect(runningStatus?.textContent).not.toContain('No DingTalk messages are sent')

    resolveExecution({
      id: 'exec_1',
      ruleId: 'rule_1',
      status: 'success',
      triggeredBy: 'test',
      triggeredAt: '2026-04-21T00:00:00.000Z',
      duration: 10,
      steps: [],
    })
    await flushPromises()
  })

  it('shows failed automation test run step errors', async () => {
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { client } = mockClient([
      fakeRule({
        name: 'DingTalk group notify',
        actionType: 'send_dingtalk_group_message',
        actionConfig: { destinationId: 'dt_1', titleTemplate: 'Ticket {{recordId}}', bodyTemplate: 'Please fill' },
        actions: [{ type: 'send_dingtalk_group_message', config: { destinationId: 'dt_1' } }],
      }),
    ], {
      testExecution: {
        id: 'exec_failed',
        ruleId: 'rule_1',
        status: 'failed',
        triggeredBy: 'test',
        triggeredAt: '2026-04-21T00:00:00.000Z',
        steps: [{
          actionType: 'send_dingtalk_group_message',
          status: 'failed',
          error: 'DingTalk robot keyword blocked',
        }],
      },
    })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    ;(container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement).click()
    await flushPromises()
    ;(container.querySelector('[data-action="test"]') as HTMLButtonElement).click()
    await flushPromises()

    const status = container.querySelector('[data-field="testRunStatus"]')
    expect(status?.textContent).toContain('DingTalk robot keyword blocked')
    expect(status?.getAttribute('data-status')).toBe('failed')
  })

  it('shows automation test run API errors instead of failing silently', async () => {
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { client } = mockClient([
      fakeRule({
        name: 'DingTalk person notify',
        actionType: 'send_dingtalk_person_message',
        actionConfig: { userIds: ['user_1'], titleTemplate: 'Ticket {{recordId}}', bodyTemplate: 'Please fill' },
        actions: [{ type: 'send_dingtalk_person_message', config: { userIds: ['user_1'] } }],
      }),
    ], { testError: { status: 500, code: 'TEST_RUN_FAILED', message: 'Test run failed' } })
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    ;(container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement).click()
    await flushPromises()
    ;(container.querySelector('[data-action="test"]') as HTMLButtonElement).click()
    await flushPromises()

    expect(container.querySelector('[data-field="testRunStatus"]')?.textContent)
      .toContain('Test run request failed: The test run failed on the server. Try again later.')
    expect(container.querySelector('[data-field="testRunStatus"]')?.getAttribute('data-status')).toBe('failed')
  })

  // #5817 follow-up: the route answers `{ ok:false, error:{ code, message } }` with FIXED English
  // messages. The button maps the code to localized copy (TEST_RUN_ERROR_LABELS); it never shows the
  // server's message for a known code, and never the code itself. The client still carries both.
  const TYPED_TEST_RUN_REFUSALS = [
    {
      // The test button is clickable for a DISABLED rule and the service answers that with this 404 too,
      // so the copy cannot only say "refresh".
      testError: { status: 404, code: 'TEST_RUN_RULE_NOT_FOUND', message: 'Automation rule not found or not enabled' },
      en: 'Test run request failed: The rule was not found or is disabled. Enable it, or refresh and try again.',
      zh: '测试运行请求失败：规则不存在或已停用。请确认规则已启用，或刷新后重试。',
    },
    {
      testError: {
        status: 404,
        code: 'SHEET_DELETED',
        message: 'This sheet has been deleted. It can be restored with POST /api/multitable/sheets/{sheetId}/restore by an actor with schema authority.',
      },
      en: 'Test run request failed: This sheet has been deleted, so the test did not run. Restore the sheet and try again.',
      zh: '测试运行请求失败：该表已被删除，测试未运行。请先恢复该表后重试。',
    },
    {
      testError: { status: 500, code: 'TEST_RUN_FAILED', message: 'Test run failed' },
      en: 'Test run request failed: The test run failed on the server. Try again later.',
      zh: '测试运行请求失败：测试运行在服务端失败，请稍后重试。',
    },
    {
      // A code this build does not know gets the generic label, not the message and not the code.
      testError: { status: 409, code: 'TEST_RUN_SOMETHING_NEW', message: 'Some new English refusal' },
      en: 'Test run request failed. Try again later.',
      zh: '测试运行请求失败，请稍后重试。',
    },
  ] as const

  async function clickTestRun(client: MultitableApiClient) {
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()
    ;(container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement).click()
    await flushPromises()
    ;(container.querySelector('[data-action="test"]') as HTMLButtonElement).click()
    await flushPromises()
    return container.querySelector('[data-field="testRunStatus"]')
  }

  for (const refusal of TYPED_TEST_RUN_REFUSALS) {
    const { testError } = refusal
    for (const locale of ['en', 'zh-CN'] as const) {
      it(`shows the ${locale} label of a typed ${testError.code} test-run refusal, not its message or code`, async () => {
        useLocale().setLocale(locale)
        const { client } = mockClient([fakeRule()], { testError })
        await expect(client.testAutomationRule('sheet_1', 'rule_1')).rejects.toMatchObject({
          name: 'MultitableApiError',
          status: testError.status,
          code: testError.code,
          message: testError.message,
        })

        const status = await clickTestRun(client)
        const text = status?.textContent ?? ''
        expect(text).toContain(locale === 'en' ? refusal.en : refusal.zh)
        expect(text).not.toContain(locale === 'en' ? refusal.zh : refusal.en)
        expect(text).not.toContain(testError.message)
        expect(text).not.toContain(testError.code)
        expect(status?.getAttribute('data-status')).toBe('failed')
      })
    }
  }

  function clientAnsweringTestRun(response: () => Response) {
    const { fetchFn } = mockClient([fakeRule()])
    return new MultitableApiClient({
      fetchFn: (url, init) => (init?.method === 'POST' && url.endsWith('/test')
        ? Promise.resolve(response())
        : fetchFn(url, init)),
    })
  }

  // A gateway / proxy failure carries no code (an nginx HTML page, an empty body): the service is
  // unavailable, which the button says instead of the generic label.
  const GATEWAY_FAILURES = [
    { name: 'an HTML 502', status: 502, body: '<html><body><h1>502 Bad Gateway</h1></body></html>', contentType: 'text/html', code: undefined },
    { name: 'an empty 503', status: 503, body: '', contentType: 'text/plain', code: undefined },
    { name: 'a 504 with an empty object', status: 504, body: '{}', contentType: 'application/json', code: undefined },
    {
      // A blank code is no code.
      name: 'a 503 with a blank code',
      status: 503,
      body: JSON.stringify({ ok: false, error: { code: ' ', message: '' } }),
      contentType: 'application/json',
      code: ' ',
    },
  ] as const

  for (const failure of GATEWAY_FAILURES) {
    for (const locale of ['en', 'zh-CN'] as const) {
      it(`shows the ${locale} service-unavailable label for ${failure.name}`, async () => {
        useLocale().setLocale(locale)
        const client = clientAnsweringTestRun(() => new Response(failure.body, {
          status: failure.status,
          headers: { 'Content-Type': failure.contentType },
        }))
        await expect(client.testAutomationRule('sheet_1', 'rule_1')).rejects.toMatchObject({
          name: 'MultitableApiError',
          status: failure.status,
          code: failure.code,
        })

        const status = await clickTestRun(client)
        const text = status?.textContent ?? ''
        expect(text).toContain(locale === 'en'
          ? 'Test run request failed: The service is temporarily unavailable. Try again later.'
          : '测试运行请求失败：服务暂时不可用，请稍后重试。')
        expect(text).not.toContain(locale === 'en' ? 'Test run request failed. Try again later.' : '测试运行请求失败，请稍后重试。')
        expect(text).not.toContain('Bad Gateway')
        expect(text).not.toContain(String(failure.status))
        expect(status?.getAttribute('data-status')).toBe('failed')
      })
    }
  }

  const GENERIC_NOT_UNAVAILABLE = [
    {
      // Only the gateway statuses mean "unavailable": a code-less 500 stays generic.
      name: 'a 500 without a code',
      response: () => new Response('', { status: 500 }),
    },
    {
      // A code this build does not know stays generic even on a 503.
      name: 'a 503 with an unknown code',
      response: () => new Response(
        JSON.stringify({ ok: false, error: { code: 'TEST_RUN_SOMETHING_NEW', message: 'Some new English refusal' } }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      ),
    },
  ] as const

  for (const answer of GENERIC_NOT_UNAVAILABLE) {
    for (const locale of ['en', 'zh-CN'] as const) {
      it(`shows the ${locale} generic label, not service-unavailable, for ${answer.name}`, async () => {
        useLocale().setLocale(locale)
        const status = await clickTestRun(clientAnsweringTestRun(answer.response))
        const text = status?.textContent ?? ''
        expect(text).toContain(locale === 'en' ? 'Test run request failed. Try again later.' : '测试运行请求失败，请稍后重试。')
        expect(text).not.toContain(locale === 'en' ? 'temporarily unavailable' : '服务暂时不可用')
        expect(text).not.toContain('TEST_RUN_SOMETHING_NEW')
        expect(text).not.toContain('Some new English refusal')
        expect(status?.getAttribute('data-status')).toBe('failed')
      })
    }
  }

  it('keeps showing a network failure behind the localized prefix', async () => {
    const { fetchFn } = mockClient([fakeRule()])
    const client = new MultitableApiClient({
      fetchFn: (url, init) => (init?.method === 'POST' && url.endsWith('/test')
        ? Promise.reject(new TypeError('Failed to fetch'))
        : fetchFn(url, init)),
    })
    const status = await clickTestRun(client)
    expect(status?.textContent).toContain('Test run request failed: Failed to fetch')
    expect(status?.getAttribute('data-status')).toBe('failed')
  })

  it('applies DingTalk group presets in the inline create form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_group_message')
    await flushPromises()

    const presetBtn = container.querySelector('[data-automation-preset="group-form"]') as HTMLButtonElement
    presetBtn.click()
    await flushPromises()

    const titleInput = container.querySelector('[data-automation-field="dingtalkTitleTemplate"]') as HTMLInputElement
    const bodyInput = container.querySelector('[data-automation-field="dingtalkBodyTemplate"]') as HTMLTextAreaElement
    const publicFormSelect = container.querySelector('[data-automation-field="publicFormViewId"]') as HTMLElement
    const internalViewSelect = container.querySelector('[data-automation-field="internalViewId"]') as HTMLElement

    expect(titleInput.value).toBe('{{recordId}} needs input')
    expect(bodyInput.value).toContain('Please complete this form request')
    expect(epSelectValue(publicFormSelect)).toBe('view_form')
    expect(epSelectValue(internalViewSelect)).toBe('')
  })

  it('applies DingTalk person presets in the inline create form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const userIdsInput = container.querySelector('[data-automation-field="dingtalkPersonUserIds"]') as HTMLTextAreaElement
    userIdsInput.value = 'user_1'
    userIdsInput.dispatchEvent(new Event('input', { bubbles: true }))

    const presetBtn = container.querySelector('[data-automation-preset="person-both"]') as HTMLButtonElement
    presetBtn.click()
    await flushPromises()

    const titleInput = container.querySelector('[data-automation-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement
    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    const publicFormSelect = container.querySelector('[data-automation-field="dingtalkPersonPublicFormViewId"]') as HTMLElement
    const internalViewSelect = container.querySelector('[data-automation-field="dingtalkPersonInternalViewId"]') as HTMLElement

    expect(userIdsInput.value).toBe('user_1')
    expect(titleInput.value).toBe('{{recordId}} needs input and processing')
    expect(bodyInput.value).toContain('Please complete the required form input')
    expect(epSelectValue(publicFormSelect)).toBe('view_form')
    expect(epSelectValue(internalViewSelect)).toBe('view_grid')
  })

  it('inserts DingTalk template tokens in the inline create form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    ;(container.querySelector('[data-automation-token="person-title-recordId"]') as HTMLButtonElement).click()
    ;(container.querySelector('[data-automation-token="person-body-recordField"]') as HTMLButtonElement).click()
    await flushPromises()

    const titleInput = container.querySelector('[data-automation-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement
    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    expect(titleInput.value).toBe('{{recordId}}')
    expect(bodyInput.value).toBe('{{record.xxx}}')
  })

  it('shows DingTalk person message summary in the inline create form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const recipientFieldInput = container.querySelector('[data-automation-field="dingtalkPersonRecipientFieldPath"]') as HTMLInputElement
    recipientFieldInput.value = 'record.assigneeUserIds'
    recipientFieldInput.dispatchEvent(new Event('input', { bubbles: true }))

    const userIdsInput = container.querySelector('[data-automation-field="dingtalkPersonUserIds"]') as HTMLTextAreaElement
    userIdsInput.value = 'user_1'
    userIdsInput.dispatchEvent(new Event('input', { bubbles: true }))

    const titleInput = container.querySelector('[data-automation-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement
    titleInput.value = 'Need action {{recordId}}'
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))

    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Handle {{record.xxx}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))

    const publicFormSelect = container.querySelector('[data-automation-field="dingtalkPersonPublicFormViewId"]') as HTMLElement
    epSetSelect(publicFormSelect, 'view_form')
    await flushPromises()

    const summary = container.querySelector('[data-automation-summary="person"]')
    expect(summary?.textContent).toContain('user_1')
    expect(summary?.textContent).toContain('Need action {{recordId}}')
    expect(summary?.textContent).toContain('Handle {{record.xxx}}')
    expect(summary?.textContent).toContain('Need action record_demo_001')
    expect(summary?.textContent).toContain('Handle Sample field value')
    expect(summary?.textContent).toContain('Assignees (record.assigneeUserIds)')
    expect(summary?.textContent).toContain('Public Form')
    expect(summary?.textContent).toContain('Fully public; anyone with the link can submit')
    expect(container.querySelector('[data-automation-public-form-access="person"]')?.getAttribute('data-access-level')).toBe('public')
    expect(container.querySelector('[data-automation-public-form-access="person"]')?.classList.contains('meta-automation__public-form-access--public')).toBe(true)
    expect(summary?.textContent).toContain('No internal link')
  })

  it('loads dynamic record recipient path into the edit form', async () => {
    const rules = [
      fakeRule({
        id: 'rule_dynamic',
        actionType: 'send_dingtalk_person_message',
        actionConfig: {
          userIds: [],
          userIdFieldPath: 'record.assigneeUserIds',
          userIdFieldPaths: ['record.assigneeUserIds'],
          titleTemplate: 'Ticket {{recordId}}',
          bodyTemplate: 'Please fill {{record.status}}',
        },
        actions: [{
          type: 'send_dingtalk_person_message',
          config: {
            userIds: [],
            userIdFieldPath: 'record.assigneeUserIds',
            userIdFieldPaths: ['record.assigneeUserIds'],
            titleTemplate: 'Ticket {{recordId}}',
            bodyTemplate: 'Please fill {{record.status}}',
          },
        }],
      }),
    ]
    const { client } = mockClient(rules)
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const editBtn = container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement
    expect(editBtn).toBeTruthy()
    editBtn.click()
    await flushPromises()

    const recipientFieldInput = document.querySelector('[data-field="dingtalkPersonRecipientFieldPath"]') as HTMLInputElement
    expect(recipientFieldInput.value).toBe('record.assigneeUserIds')
    expect(document.body.textContent).toContain('Record recipients:')
    expect(document.body.textContent).toContain('Assignees (record.assigneeUserIds)')
  })

  it('opens the rule editor with DingTalk group config from V1 actions when legacy action fields are stale', async () => {
    const rules = [
      fakeRule({
        id: 'rule_stale_group',
        name: 'Stale group action',
        actionType: 'notify',
        actionConfig: { message: 'stale legacy notification' },
        actions: [{
          type: 'send_dingtalk_group_message',
          config: {
            destinationId: 'dt_1',
            destinationIds: ['dt_1', 'dt_2'],
            titleTemplate: 'Ticket {{recordId}}',
            bodyTemplate: 'Please review {{record.status}}',
            publicFormViewId: 'view_form',
            internalViewId: 'view_grid',
          },
        }],
      }),
    ]
    const { client } = mockClient(rules)
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const editBtn = container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement
    expect(editBtn).toBeTruthy()
    editBtn.click()
    await flushPromises()

    const actionSelect = document.querySelector('[data-action-index="0"] .meta-rule-editor__action-header .el-select') as HTMLElement
    expect(epSelectValue(actionSelect)).toBe('send_dingtalk_group_message')
    expect(document.querySelector('[data-group-destination="dt_1"]')?.textContent).toContain('Ops Group')
    expect(document.querySelector('[data-group-destination="dt_2"]')?.textContent).toContain('Escalation Group')
    expect((document.querySelector('[data-field="dingtalkTitleTemplate"]') as HTMLInputElement).value).toBe('Ticket {{recordId}}')
    expect((document.querySelector('[data-field="dingtalkBodyTemplate"]') as HTMLTextAreaElement).value).toBe('Please review {{record.status}}')
  })

  it('opens the rule editor with DingTalk person dynamic recipients from V1 actions when legacy action fields are stale', async () => {
    const rules = [
      fakeRule({
        id: 'rule_stale_person',
        name: 'Stale person action',
        actionType: 'notify',
        actionConfig: { message: 'stale legacy notification' },
        actions: [{
          type: 'send_dingtalk_person_message',
          config: {
            userIds: [],
            userIdFieldPath: 'record.assigneeUserIds',
            userIdFieldPaths: ['record.assigneeUserIds'],
            titleTemplate: 'Ticket {{recordId}}',
            bodyTemplate: 'Please fill {{record.status}}',
          },
        }],
      }),
    ]
    const { client } = mockClient(rules)
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const editBtn = container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement
    expect(editBtn).toBeTruthy()
    editBtn.click()
    await flushPromises()

    const actionSelect = document.querySelector('[data-action-index="0"] .meta-rule-editor__action-header .el-select') as HTMLElement
    const recipientFieldInput = document.querySelector('[data-field="dingtalkPersonRecipientFieldPath"]') as HTMLInputElement
    expect(epSelectValue(actionSelect)).toBe('send_dingtalk_person_message')
    expect(recipientFieldInput.value).toBe('record.assigneeUserIds')
    expect((document.querySelector('[data-field="dingtalkPersonTitleTemplate"]') as HTMLInputElement).value).toBe('Ticket {{recordId}}')
    expect((document.querySelector('[data-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement).value).toBe('Please fill {{record.status}}')
    expect(document.body.textContent).toContain('Record recipients:')
    expect(document.body.textContent).toContain('Assignees (record.assigneeUserIds)')
  })

  it('shows a blocking warning when editing a rule with a missing internal processing view', async () => {
    const config = {
      destinationIds: ['dt_1'],
      titleTemplate: 'Ticket {{recordId}}',
      bodyTemplate: 'Please review {{record.status}}',
      internalViewId: 'missing_view',
    }
    const rules = [
      fakeRule({
        id: 'rule_missing_internal',
        actionType: 'send_dingtalk_group_message',
        actionConfig: config,
        actions: [{ type: 'send_dingtalk_group_message', config }],
      }),
    ]
    const { client } = mockClient(rules)
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const editBtn = container.querySelector('[data-automation-edit="true"]') as HTMLButtonElement
    editBtn.click()
    await flushPromises()

    const saveBtn = document.querySelector('[data-action="save"]') as HTMLButtonElement
    expect(document.body.textContent).toContain('Internal processing view "missing_view" is not available in this sheet')
    expect(saveBtn.disabled).toBe(true)
  })

  it('shows DingTalk template syntax warnings in the inline create form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = '{{recordId'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    expect(container.textContent).toContain('Unclosed placeholder braces detected')
  })

  it('shows DingTalk unknown placeholder warnings in the inline create form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = '{{record}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    expect(container.textContent).toContain('Unknown placeholder {{record}}')
  })

  it('warns when a DingTalk person recipient path is not a user field in the inline create form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const recipientFieldInput = container.querySelector('[data-automation-field="dingtalkPersonRecipientFieldPath"]') as HTMLInputElement
    recipientFieldInput.value = 'record.fld_1'
    recipientFieldInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    expect(container.textContent).toContain('record.fld_1 is not a user field')
  })

  it('warns when a DingTalk person member-group recipient path is not a member group field in the inline create form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const memberGroupFieldInput = container.querySelector('[data-automation-field="dingtalkPersonMemberGroupRecipientFieldPath"]') as HTMLInputElement
    memberGroupFieldInput.value = 'record.fld_1'
    memberGroupFieldInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    expect(container.textContent).toContain('record.fld_1 is not a member group field')
  })

  it('copies rendered DingTalk person body example in the inline create form', async () => {
    const { client } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const actionSelect = container.querySelector('[data-automation-field="actionType"]') as HTMLElement
    epSetSelect(actionSelect, 'send_dingtalk_person_message')
    await flushPromises()

    const bodyInput = container.querySelector('[data-automation-field="dingtalkPersonBodyTemplate"]') as HTMLTextAreaElement
    bodyInput.value = 'Handle {{record.xxx}}'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    ;(container.querySelector('[data-automation-copy="person-rendered-body"]') as HTMLButtonElement).click()
    await flushPromises()

    expect(navigator.clipboard?.writeText).toHaveBeenCalledTimes(1)
    expect(vi.mocked(navigator.clipboard!.writeText).mock.calls[0]?.[0]).toBe('Handle Sample field value')
    expect(container.textContent).toContain('Copied')
  })

  it('quick form: picks notification recipients by name/email search and saves user ids only', async () => {
    const { client, fetchFn } = mockClient([])
    const { container } = mount({ visible: true, sheetId: 'sheet_1', fields, views, client })
    await flushPromises()

    const addBtn = container.querySelector('.meta-automation__btn-add') as HTMLButtonElement
    addBtn.click()
    await nextTick()

    const nameInput = container.querySelector('[data-automation-field="name"]') as HTMLInputElement
    nameInput.value = 'Picked recipients'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))

    const searchInput = container.querySelector('[data-automation-field="notifyRecipientSearch"]') as HTMLInputElement
    searchInput.value = 'lin'
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    expect(client.listFormShareCandidates).toHaveBeenCalledWith('sheet_1', { q: 'lin', limit: 8 })

    const suggestion = container.querySelector('[data-automation-notify-suggestion="user_1"]') as HTMLButtonElement
    expect(suggestion).toBeTruthy()
    expect(suggestion.textContent).toContain('Lin Lan')
    expect(suggestion.textContent).toContain('lin@example.com')
    expect(container.querySelector('[data-automation-notify-suggestion="group_1"]')).toBeNull()
    suggestion.click()
    await flushPromises()

    const chip = container.querySelector('[data-automation-notify-recipient="user_1"]') as HTMLElement
    expect(chip.textContent).toContain('Lin Lan')
    expect(chip.getAttribute('data-automation-notify-recipient-unresolved')).toBeNull()
    expect((container.querySelector('[data-automation-field="notifyUserIds"]') as HTMLInputElement).value).toBe('user_1')

    const msgInput = container.querySelector('[data-automation-field="notifyMessage"]') as HTMLInputElement
    msgInput.value = 'Hello!'
    msgInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()

    const saveBtn = container.querySelector('.meta-automation__btn--primary') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(false)
    saveBtn.click()
    await flushPromises()

    const postCalls = fetchFn.mock.calls.filter(([, init]: [string, RequestInit | undefined]) => init?.method === 'POST')
    expect(postCalls.length).toBe(1)
    const body = JSON.parse(postCalls[0][1]?.body as string)
    expect(body.actionType).toBe('send_notification')
    expect(body.actionConfig).toEqual({ userIds: ['user_1'], message: 'Hello!' })
    expect(JSON.stringify(body)).not.toContain('lin@example.com')
  })
})
