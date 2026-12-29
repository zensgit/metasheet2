import { describe, expect, it, vi } from 'vitest'
import { EventBus } from '../../src/integration/events/event-bus'
import type { AutomationAction } from '../../src/multitable/automation-actions'
import {
  batchMessageTitle, parseMergeApproval, readMergeRowsConfig, safeBatchPath, validateBatchRule,
} from '../../src/multitable/automation-batch-config'
import { AutomationExecutor } from '../../src/multitable/automation-executor'
import { realFireTestRunEligibility } from '../../src/multitable/automation-retry-eligibility'
import {
  AutomationRuleValidationError, AutomationService, parseCreateRuleInput, parseUpdateRuleInput, validateStartApprovalConfig,
} from '../../src/multitable/automation-service'
import { validateDingTalkAutomationActionConfigs } from '../../src/multitable/dingtalk-automation-link-validation'

const view = { viewId: 'view_1' }
const inbox: AutomationAction = {
  type: 'send_notification', config: { userIds: ['u1'], message: '待办', mergeRows: view },
}
const ding: AutomationAction = {
  type: 'send_dingtalk_person_message',
  config: { userIdFieldPath: 'owner', titleTemplate: '请处理', bodyTemplate: '静态文字', mergeRows: view },
}
const group: AutomationAction = {
  type: 'send_dingtalk_group_message', config: { destinationIds: ['robot'], mergeRows: view },
}
const templateId = '93db3414-6561-4582-813e-9112b320cb49'
const approval: AutomationAction = {
  type: 'start_approval', config: { mergeRows: { templateId } },
}
const shape = { actionType: ding.type, actionConfig: ding.config }
const lookup = () => vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [{ id: view.viewId }] }))

describe('合并多行设置', () => {
  it('applies defaults only to the runtime copy and includes both boundaries', () => {
    expect(readMergeRowsConfig(inbox.config)).toEqual({ ...view, quietSeconds: 10, maxWaitSeconds: 60 })
    expect(inbox.config.mergeRows).toStrictEqual({ viewId: 'view_1' })
    for (const [quietSeconds, maxWaitSeconds] of [[2, 2], [60, 60], [60, 300]]) {
      const mergeRows = { ...view, quietSeconds, maxWaitSeconds }
      expect(readMergeRowsConfig({ mergeRows })).toEqual(mergeRows)
    }
  })

  it.each([
    undefined, null, false, 1, [], 'view', {}, { ...view, typo: 2 }, { ...view, maxRows: 400 },
    { viewId: 4 }, { viewId: ' ' }, { viewId: '..' }, { viewId: '/x' }, { viewId: 'x%2Fy' },
    { ...view, quietSeconds: '2' }, { ...view, quietSeconds: 1 }, { ...view, quietSeconds: 61 },
    { ...view, quietSeconds: 2.5 }, { ...view, maxWaitSeconds: 9 }, { ...view, maxWaitSeconds: 301 },
    { ...view, maxWaitSeconds: 10.1 }, { ...view, maxWaitSeconds: null }, { ...view, quietSeconds: undefined },
  ].map((mergeRows) => ({ mergeRows })))('refuses malformed $mergeRows without looking up a view', async ({ mergeRows }) => {
    const query = lookup()
    const actionConfig = { ...inbox.config, mergeRows }
    expect(readMergeRowsConfig(actionConfig)).toBeNull()
    expect(await validateBatchRule(query, 'sheet', 'record.created', { actionType: inbox.type, actionConfig })).toBeTruthy()
    expect(query).not.toHaveBeenCalled()
  })

  it.each(['title', 'titleTemplate', 'body', 'bodyTemplate', 'message', 'content'])('refuses templates in %s', async (key) => {
    const action = { ...ding, config: { ...ding.config, [key]: '正文 {{record.name}}' } }
    const query = lookup()
    expect(await validateBatchRule(query, 'sheet', 'record.updated', { ...shape, actions: [action] })).toContain('固定文字')
    expect(query).not.toHaveBeenCalled()
  })

  it.each(['titleTemplate', 'title', 'message'])('limits a merged %s to 200 characters on save', async (key) => {
    const title = '行'.repeat(199) + '📌'
    const validate = (value: string) => validateBatchRule(lookup(), 'sheet', 'record.created', {
      actionType: key === 'message' ? inbox.type : ding.type,
      actionConfig: { mergeRows: view, userIds: ['u1'], [key]: value, bodyTemplate: '文'.repeat(201) },
    })
    expect(await validate(title)).toBeNull()
    expect(await validate(title + '字')).toContain('标题不能超过 200 个字符')
  })

  it('refuses public form links, malformed placement and steps that depend on the send', async () => {
    const query = lookup()
    const validate = (actions: AutomationAction[]) => validateBatchRule(query, 'sheet', 'record.updated', { ...shape, actions })
    expect(await validate([{ ...ding, config: { ...ding.config, publicFormViewId: 'v' } }])).toContain('公开表单')
    expect(await validate([{ ...group, config: { ...group.config, publicFormViewId: 'v' } }])).toContain('公开表单')
    expect(await validate([{ type: 'update_record', config: inbox.config }])).toContain('站内通知')
    const branch = { key: 'case', actions: [inbox] }
    expect(await validate([{ type: 'condition_branch', config: { defaultBranch: branch } }])).toContain('最外层')
    expect(await validate([{ type: 'parallel_branch', config: { branches: [branch] } }])).toContain('最外层')
    expect(await validate([{ ...ding, config: { ...ding.config, stepKey: 'send' } }])).toContain('引用')
    expect(await validate([ding, {
      type: 'condition_branch', config: { branches: [{ conditions: [{ fieldId: 'steps.send.output.count' }] }] },
    }])).toContain('引用')
    expect(await validate([ding, { type: 'start_approval', config: { formDataMapping: { x: '{{steps.send.output.count}}' } } }])).toContain('引用')
    expect(() => parseCreateRuleInput({ ...shape, triggerType: 'record.created', mergeRows: view }, 'u1')).toThrow('动作配置')
    expect(() => parseUpdateRuleInput({ mergeRows: view })).toThrow('动作配置')
    expect(query).not.toHaveBeenCalled()
  })

  it('allows independent work before and after a top-level send and checks the view once per sheet', async () => {
    const query = lookup()
    const actions: AutomationAction[] = [
      { type: 'wait_for_callback', config: {} }, inbox, ding,
      { type: 'condition_branch', config: { branches: [{ conditions: [{ fieldId: 'status' }] }] } },
      { type: 'start_approval', config: { templateId: 'template' } },
    ]
    expect(await validateBatchRule(query, 'sheet', 'field.value_changed', { actionType: actions[0].type, actions })).toBeNull()
    expect(query).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenCalledWith(expect.stringContaining('sheet_id = $1'), ['sheet', ['view_1']])
    expect(await validateBatchRule(query, 'sheet', 'form.submitted', {
      ...shape, actions: [{ ...ding, config: { ...ding.config, mergeRows: { viewId: 'other' } } }],
    })).toContain('本表')
    for (const trigger of ['record.deleted', 'schedule.cron', 'approval.completed', 'webhook.received']) {
      expect(await validateBatchRule(query, 'sheet', trigger, shape)).toContain('记录')
    }
    expect(query).toHaveBeenCalledTimes(2)
  })

  it('rejects ambiguous and unsafe path segments', () => {
    for (const value of ['', '.', '..', ' x', 'x ', 's/v', '/s', 's\\v', 'x?', 'x#', '%2e', 'x\n1', 'x\0x', '\ud800']) {
      expect(safeBatchPath(value, 'view')).toBe(false)
      expect(safeBatchPath('sheet', value)).toBe(false)
    }
    expect(safeBatchPath('Templates', 't')).toBe(false)
    expect(safeBatchPath('learning-results', 't')).toBe(false)
    expect(safeBatchPath('comments', 'inbox')).toBe(false)
    expect(safeBatchPath('工作表', '默认 视图')).toBe(true)
  })

  it('uses the static title, one line of inbox text or the rule name without rendering row data', () => {
    expect(batchMessageTitle(ding.config, '规则')).toBe('请处理')
    expect(batchMessageTitle(inbox.config, '规则')).toBe('待办')
    expect(batchMessageTitle({ title: ' 标题\r\n文字 ', message: '正文' }, '规则')).toBe('标题 文字')
    expect(batchMessageTitle({}, '规则')).toBe('规则')
    expect(batchMessageTitle({}, '规'.repeat(199) + '📌多余')).toBe('规'.repeat(199) + '📌')
    expect(batchMessageTitle({}, '')).toBe('自动化通知')
  })

  it('generates DingTalk text only when opted in and always requires an audience', () => {
    const config = { memberGroupIds: ['group'] }
    expect(validateDingTalkAutomationActionConfigs(ding.type, config, null)).toContain('titleTemplate')
    expect(validateDingTalkAutomationActionConfigs(ding.type, { ...config, mergeRows: view }, null)).toBeNull()
    expect(validateDingTalkAutomationActionConfigs(ding.type, { mergeRows: view }, null)).toContain('接收人')
    expect(validateDingTalkAutomationActionConfigs(ding.type, {
      ...config, mergeRows: view, content: '{{record.note}}',
    }, null)).toContain('固定文字')
  })

  it('uses ordinary group destination options and generates the merged copy', async () => {
    const query = lookup()
    for (const config of [group.config, { destinationIdFieldPath: 'record.robots', mergeRows: view }]) {
      expect(validateDingTalkAutomationActionConfigs(group.type, config, null)).toBeNull()
      expect(await validateBatchRule(query, 'sheet', 'record.updated', { actionType: group.type, actionConfig: config })).toBeNull()
    }
    expect(query).toHaveBeenCalledTimes(2)
    expect(validateDingTalkAutomationActionConfigs(group.type, ding.config, null)).toContain('钉钉群')
    expect(validateDingTalkAutomationActionConfigs(group.type, { destinationId: 'robot' }, null)).toContain('titleTemplate')
  })

  it('admits only a single top-level approval with matching timing and template', async () => {
    const query = lookup()
    const validate = (actions: AutomationAction[]) => validateBatchRule(query, 'sheet', 'record.updated', {
      actionType: approval.type, actionConfig: approval.config, actions,
    })
    expect(parseMergeApproval(approval.config)).toEqual({ templateId, quietSeconds: 10, maxWaitSeconds: 60 })
    expect(validateStartApprovalConfig(approval.config, 'config')).toBeNull()
    expect(validateStartApprovalConfig({ templateId }, 'config')).toContain('formDataMapping')
    expect(await validate([approval])).toBeNull()
    expect(await validate([approval, group])).toContain('唯一')
    expect(await validate([group, approval])).toContain('唯一')
    expect(await validate([{ ...approval, config: { templateId } }])).toContain('唯一')
    expect(await validate([{ ...approval, config: { mergeRows: { templateId, quietSeconds: 5 } } }])).toContain('一致')
    expect(await validateBatchRule(query, 'sheet', 'record.updated', {
      actionType: 'condition_branch', actionConfig: { defaultBranch: { key: 'else', actions: [approval] } },
    })).toContain('最外层')
    expect(query).not.toHaveBeenCalled()
  })

  it.each([
    [{ formDataMapping: {} }, '字段映射'], [{ resultWriteback: {} }, '回写'],
    [{ requester: { mode: 'trigger_actor' } }, '规则创建人'],
    [{ mergeRows: { templateId, quietSeconds: 1 } }, '等待时间'],
    [{ mergeRows: { templateId, viewId: 'view' } }, '只能'],
    [{ mergeRows: { templateId: 'other' } }, '本表'],
  ] as const)('rejects unsupported approval settings %j', (override, reason) => {
    expect(validateStartApprovalConfig({ ...approval.config, ...override }, 'config')).toContain(reason)
  })

  it('makes no view query for ordinary action configs and leaves their templates alone', async () => {
    const query = lookup()
    const actionConfig = { message: '{{record.name}}', userIds: ['u1'] }
    expect(await validateBatchRule(query, 'sheet', 'record.deleted', { actionType: inbox.type, actionConfig })).toBeNull()
    expect(query).not.toHaveBeenCalled()
    expect(actionConfig).toStrictEqual({ message: '{{record.name}}', userIds: ['u1'] })
  })
})

describe('保存与试运行', () => {
  it('rejects invalid create, stores an unexpanded opt-in, and rechecks the view on enable', async () => {
    const query = lookup()
    const db = {
      insertInto: vi.fn().mockReturnThis(),
      values: vi.fn().mockReturnThis(),
      execute: vi.fn().mockResolvedValue([]),
      updateTable: vi.fn(),
    }
    const service = new AutomationService(new EventBus(), db as never, query)
    const input = { ...shape, createdBy: 'u1', enabled: false, triggerType: 'record.created' }
    await expect(service.createRule('sheet', {
      ...input, actionConfig: { ...ding.config, mergeRows: false },
    })).rejects.toBeInstanceOf(AutomationRuleValidationError)
    expect(db.insertInto).not.toHaveBeenCalled()
    const created = await service.createRule('sheet', input)
    expect(created.action_config.mergeRows).toEqual(view)
    expect(db.values).toHaveBeenCalledWith(expect.objectContaining({ action_config: JSON.stringify(ding.config) }))
    vi.spyOn(service, 'getRule').mockResolvedValue(created)
    query.mockResolvedValue({ rows: [] })
    await expect(service.updateRule(created.id, 'sheet', { enabled: true })).rejects.toThrow('本表')
    await expect(service.updateRule(created.id, 'sheet', { triggerType: 'record.deleted' })).rejects.toThrow('记录')
    expect(db.updateTable).not.toHaveBeenCalled()
  })

  it('rejects a malformed mergeRows on the legacy notify pair before any write', async () => {
    const db = { insertInto: vi.fn() }
    const service = new AutomationService(new EventBus(), db as never, lookup())
    await expect(service.createRule('sheet', {
      actionType: 'notify', triggerType: 'record.updated',
      actionConfig: { ...inbox.config, mergeRows: { viewId: 'view_1', maxWaitSeconds: 301 } },
    })).rejects.toThrow('最长等待时间')
    expect(db.insertInto).not.toHaveBeenCalled()
  })

  it('previews all three channels without reading the database, collecting, or sending', async () => {
    const queryFn = vi.fn()
    const transaction = vi.fn()
    const fetchFn = vi.fn()
    const executor = new AutomationExecutor({ eventBus: new EventBus(), queryFn, transaction, fetchFn })
    const run = await executor.execute({
      id: 'rule', sheetId: 'sheet', name: '规则', enabled: true, createdAt: '', createdBy: 'creator',
      trigger: { type: 'record.updated', config: {} }, actions: [inbox, ding, group],
    }, { recordId: 'r', data: { owner: 'row-person', amount: 'row-value' } }, undefined, undefined, 'simulate')
    expect(run.status).toBe('success')
    expect(run.steps).toHaveLength(3)
    for (const [index, message] of ['待办：有 N 行待处理', '请处理：有 N 行待处理', '规则：有一批记录待处理'].entries()) {
      expect(run.steps[index]).toMatchObject({
        simulated: true, status: 'success', output: {
          dryRun: true, dispatched: false,
          plan: { wouldMerge: true, maxRows: 500, mergeRows: { ...view, quietSeconds: 10, maxWaitSeconds: 60 }, message },
        },
      })
    }
    expect(JSON.stringify(run.steps)).not.toContain('row-')
    expect(queryFn).not.toHaveBeenCalled()
    expect(transaction).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('simulates one approval as the rule creator without writing jobs, collecting rows or starting an approval', async () => {
    const query = lookup()
    const db = { insertInto: vi.fn() }
    const service = new AutomationService(new EventBus(), db as never, query)
    vi.spyOn(service, 'getRule').mockResolvedValue({
      id: 'rule', sheet_id: 'sheet', name: '规则', enabled: true, created_by: 'u1', created_at: '', updated_at: '',
      action_type: approval.type, action_config: approval.config, trigger_type: 'record.updated', trigger_config: {},
      execution_mode: 'workflow_job_v1', actions: [approval],
    })
    const preview = await service.testRun('rule', 'sheet', { mode: 'simulate' })
    expect(preview?.steps).toMatchObject([{
      status: 'success', simulated: true, output: { dryRun: true, dispatched: false, plan: {
        requester: 'rule_creator', description: expect.stringContaining('一次审批'), wouldMerge: true,
        mergeRows: { templateId, quietSeconds: 10, maxWaitSeconds: 60 },
      } },
    }])
    await expect(service.testRun('rule', 'sheet', {
      mode: 'real_fire', testRunOperationId: 'manual', actorId: 'u1', confirmSideEffects: true,
    })).rejects.toMatchObject({ code: 'TEST_RUN_ACTION_UNSUPPORTED', message: expect.stringContaining('审批') })
    // The manual test endpoint still checks sheet liveness.
    for (const [sql] of query.mock.calls) expect(sql).toMatch(/^\s*SELECT[\s\S]*meta_sheets/i)
    expect(db.insertInto).not.toHaveBeenCalled()
  })

  it('refuses real test messages before execution even with outbound protection enabled', async () => {
    const env = { AUTOMATION_CLASSB_OUTBOUND_ENABLED: 'true' }
    expect(realFireTestRunEligibility([{ type: ding.type, config: {} }], env)).toEqual({ ok: true })
    for (const action of [inbox, ding, group, approval]) {
      expect(realFireTestRunEligibility([action], env)).toEqual({ ok: false, code: 'TEST_RUN_ACTION_UNSUPPORTED' })
    }
    const service = new AutomationService(new EventBus(), {} as never, lookup())
    vi.spyOn(service, 'getRule').mockResolvedValue({
      id: 'rule', sheet_id: 'sheet', name: '规则', enabled: true, created_by: 'u1', created_at: '', updated_at: '',
      action_type: ding.type, action_config: ding.config, trigger_type: 'record.updated', trigger_config: {},
    })
    const execute = vi.spyOn(service.exec, 'execute')
    await expect(service.testRun('rule', 'sheet', {
      mode: 'real_fire', testRunOperationId: 'manual', actorId: 'u1', confirmSideEffects: true,
    })).rejects.toMatchObject({ code: 'TEST_RUN_ACTION_UNSUPPORTED', message: expect.stringContaining('模拟') })
    expect(execute).not.toHaveBeenCalled()
  })
})
