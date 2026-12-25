import { describe, expect, it } from 'vitest'

import {
  AUTOMATION_LABEL_KEYS,
  automationActionTypeLabel,
  automationCardActionSummary,
  automationCardLinkLabel,
  automationCardLinkSummary,
  automationCardStats,
  automationCardTriggerSummary,
  automationConditionOperatorLabel,
  automationConditionValuePlaceholder,
  automationCronPresetLabel,
  automationDeleteRuleConfirmMessage,
  automationDingTalkAllowlistSummary,
  automationDingTalkDestinationScopeLabel,
  automationDingTalkDestinationSubtitle,
  automationDingTalkPersonAccessLabel,
  automationDingTalkPersonStatusLabel,
  automationDingTalkPersonSubjectLabel,
  automationDingTalkPresetLabel,
  automationDingTalkSaveNotice,
  automationDingTalkSelectedNotLinkedSummary,
  automationDingTalkTemplateTokenLabel,
  automationLabel,
  automationLastRunChip,
  automationLastRunRelativeTime,
  automationStatusLabel,
  automationStepErrorText,
  automationStepOutputView,
  automationTestRunFailed,
  automationTestRunRequestFailed,
  automationTestRunSkipped,
  automationTestRunSucceeded,
  automationTriggerConditionLabel,
  automationTriggerTypeLabel,
  supportCopyFailed,
  supportDownloadFailed,
} from '../src/multitable/utils/meta-automation-labels'

describe('meta-automation-labels', () => {
  it('keeps the exported key list unique and fully readable in both locales', () => {
    expect(new Set(AUTOMATION_LABEL_KEYS).size).toBe(AUTOMATION_LABEL_KEYS.length)

    for (const key of AUTOMATION_LABEL_KEYS) {
      expect(automationLabel(key, false), key).toBeTruthy()
      expect(automationLabel(key, true), key).toBeTruthy()
    }
  })

  it('localizes automation statuses and preserves unknown status values raw', () => {
    expect(automationLabel('status.running', false)).toBe('running')
    expect(automationLabel('status.running', true)).toBe('运行中')
    expect(automationStatusLabel('success', false)).toBe('success')
    expect(automationStatusLabel('success', true)).toBe('成功')
    expect(automationStatusLabel('failed', true)).toBe('失败')
    expect(automationStatusLabel('skipped', true)).toBe('跳过')
    expect(automationStatusLabel('running', true)).toBe('运行中')
    expect(automationStatusLabel('custom_status', true)).toBe('custom_status')
  })

  it('localizes known action types and preserves unknown action types raw', () => {
    expect(automationActionTypeLabel('send_email', false)).toBe('Send email')
    expect(automationActionTypeLabel('send_email', true)).toBe('发送邮件')
    expect(automationActionTypeLabel('send_dingtalk_group_message', true)).toBe('发送钉钉群消息')
    expect(automationActionTypeLabel('parallel_branch', false)).toBe('Parallel branch')
    expect(automationActionTypeLabel('parallel_branch', true)).toBe('并行分支')
    expect(automationActionTypeLabel('delete_record', false)).toBe('Delete record')
    expect(automationActionTypeLabel('delete_record', true)).toBe('删除记录')
    expect(automationActionTypeLabel('notify', true)).toBe('发送通知')
    expect(automationActionTypeLabel('update_field', true)).toBe('更新字段值')
    expect(automationActionTypeLabel('future_action', true)).toBe('future_action')
  })

  it('localizes destructive delete_record authoring warnings', () => {
    expect(automationLabel('actionConfig.deleteRecordWarning', false)).toContain('permanent')
    expect(automationLabel('actionConfig.deleteRecordAck', false)).toContain('permanently deletes')
    expect(automationLabel('actionConfig.deleteRecordTestRunHint', false)).toContain('will not delete a real record')
    expect(automationLabel('actionConfig.deleteRecordWarning', true)).toContain('永久')
    expect(automationLabel('actionConfig.deleteRecordAck', true)).toContain('永久删除')
    expect(automationLabel('actionConfig.deleteRecordTestRunHint', true)).toContain('不会删除真实记录')
  })

  it('explains required WorkflowJob mode for wait and branch actions', () => {
    expect(automationLabel('editor.executionModeRequiredHint', false)).toContain('condition branch')
    expect(automationLabel('editor.executionModeRequiredHint', false)).toContain('parallel branch')
    expect(automationLabel('editor.executionModeRequiredHint', false)).toContain('wait for callback')
    expect(automationLabel('editor.executionModeRequiredHint', true)).toContain('条件分支')
    expect(automationLabel('editor.executionModeRequiredHint', true)).toContain('并行分支')
    expect(automationLabel('editor.executionModeRequiredHint', true)).toContain('等待回调')
  })

  it('localizes branch run-readability labels', () => {
    expect(automationLabel('runs.parallelBranchStep', false)).toBe('parallel branch')
    expect(automationLabel('runs.parallelBranchStep', true)).toBe('并行分支')
    expect(automationLabel('runs.parallelJoinAll', false)).toBe('Parallel join-all:')
    expect(automationLabel('runs.parallelJoinAll', true)).toBe('并行全部汇合：')
  })

  it('localizes trigger types, trigger conditions, and cron presets with raw fallbacks', () => {
    expect(automationTriggerTypeLabel('record.created', false)).toBe('When record created')
    expect(automationTriggerTypeLabel('record.created', true)).toBe('当记录创建时')
    expect(automationTriggerTypeLabel('form.submitted', false)).toBe('When form submitted')
    expect(automationTriggerTypeLabel('form.submitted', true)).toBe('当表单提交时')
    expect(automationTriggerTypeLabel('field.changed', true)).toBe('当字段变化时')
    expect(automationTriggerTypeLabel('future.trigger', true)).toBe('future.trigger')

    expect(automationTriggerConditionLabel('any', true)).toBe('任意变化')
    expect(automationTriggerConditionLabel('equals', true)).toBe('等于')
    expect(automationTriggerConditionLabel('changed_to', true)).toBe('变更为')
    expect(automationTriggerConditionLabel('future_condition', true)).toBe('future_condition')

    expect(automationCronPresetLabel('*/5 * * * *', true)).toBe('每 5 分钟')
    // A7a: wall-clock presets name their clock — default = the business timezone new rules are saved with;
    // a legacy UTC rule shows both clocks (the old "每天午夜" fired at 08:00 Beijing).
    expect(automationCronPresetLabel('0 0 * * 1', true)).toBe('每周一 00:00（北京时间）')
    expect(automationCronPresetLabel('0 0 * * *', true)).toBe('每天 00:00（北京时间）')
    expect(automationCronPresetLabel('0 0 * * *', true, 'UTC')).toBe('每天 00:00 UTC（北京时间 08:00）')
    expect(automationCronPresetLabel('custom', true)).toBe('自定义')
    expect(automationCronPresetLabel('0 30 9 * *', true)).toBe('0 30 9 * *')
  })

  it('localizes condition operators and value placeholders with raw fallbacks', () => {
    expect(automationConditionOperatorLabel('equals', false)).toBe('Equals')
    expect(automationConditionOperatorLabel('equals', true)).toBe('等于')
    expect(automationConditionOperatorLabel('not_equals', true)).toBe('不等于')
    expect(automationConditionOperatorLabel('contains', true)).toBe('包含')
    expect(automationConditionOperatorLabel('not_contains', true)).toBe('不包含')
    expect(automationConditionOperatorLabel('greater_than', true)).toBe('大于')
    expect(automationConditionOperatorLabel('less_than', true)).toBe('小于')
    expect(automationConditionOperatorLabel('greater_or_equal', true)).toBe('大于等于')
    expect(automationConditionOperatorLabel('less_or_equal', true)).toBe('小于等于')
    expect(automationConditionOperatorLabel('is_empty', true)).toBe('为空')
    expect(automationConditionOperatorLabel('is_not_empty', true)).toBe('不为空')
    expect(automationConditionOperatorLabel('in', true)).toBe('在列表中')
    expect(automationConditionOperatorLabel('not_in', true)).toBe('不在列表中')
    expect(automationConditionOperatorLabel('future_operator', true)).toBe('future_operator')

    expect(automationConditionValuePlaceholder('text', false, false)).toBe('Value')
    expect(automationConditionValuePlaceholder('text', false, true)).toBe('值')
    expect(automationConditionValuePlaceholder('number', false, true)).toBe('数字')
    expect(automationConditionValuePlaceholder('date', false, true)).toBe('YYYY-MM-DD')
    expect(automationConditionValuePlaceholder('dateTime', false, true)).toBe('日期和时间')
    expect(automationConditionValuePlaceholder('boolean', true, true)).toBe('逗号分隔的值')
    expect(automationConditionValuePlaceholder('booleanMultiSelect', false, true)).toBe('值')
    expect(automationConditionValuePlaceholder('select', false, true)).toBe('值')
    expect(automationConditionValuePlaceholder('multiSelect', false, true)).toBe('值')
  })

  it('keeps support failure messages as localized chrome plus raw detail', () => {
    expect(supportCopyFailed('Network down', false)).toBe('Copy failed: Network down')
    expect(supportCopyFailed('Network down', true)).toBe('复制失败：Network down')
    expect(supportDownloadFailed('Disk full', false)).toBe('Download failed: Disk full')
    expect(supportDownloadFailed('Disk full', true)).toBe('下载失败：Disk full')
  })

  it('localizes manager card summaries while preserving raw field and view names', () => {
    expect(automationCardTriggerSummary('record.created', '', false)).toBe('When a record is created')
    expect(automationCardTriggerSummary('record.updated', '', true)).toBe('当记录更新时')
    expect(automationCardTriggerSummary('field.changed', '状态', false)).toBe('When "状态" changes')
    expect(automationCardTriggerSummary('field.changed', 'Status', true)).toBe('当“Status”变化时')
    expect(automationCardTriggerSummary('future.trigger', '', true)).toBe('future.trigger')

    expect(automationCardActionSummary('notify', '', true)).toBe('发送通知')
    expect(automationCardActionSummary('update_field', '状态', false)).toBe('Update "状态"')
    expect(automationCardActionSummary('update_field', 'Status', true)).toBe('更新“Status”')
    // F9: update_field folded into update_record — a single-field update still names its field.
    expect(automationCardActionSummary('update_record', 'Status', true)).toBe('更新“Status”')
    expect(automationCardActionSummary('update_record', '', true)).toBe('更新记录')
    expect(automationCardActionSummary('future_action', '', true)).toBe('future_action')

    expect(automationCardLinkLabel('publicForm', '我的视图', false)).toBe('Open public form: 我的视图')
    expect(automationCardLinkLabel('internalView', 'Grid', true)).toBe('打开内部处理视图：Grid')
    expect(automationCardLinkSummary('publicForm', '我的视图', false)).toBe('Public form: 我的视图')
    expect(automationCardLinkSummary('internalView', 'Grid', true)).toBe('内部处理：Grid')

    expect(automationCardStats(1, 'ok', false)).toBe('1 ok')
    expect(automationCardStats(3, 'fail', true)).toBe('3 失败')
  })

  it('G-B2-23: formats last-run relative time in minute/hour/day buckets with EN pluralization', () => {
    const now = new Date('2026-07-08T12:00:00.000Z')
    expect(automationLastRunRelativeTime('2026-07-08T11:59:59.500Z', now, false)).toBe('just now')
    expect(automationLastRunRelativeTime('2026-07-08T11:59:59.500Z', now, true)).toBe('刚刚')
    // Clock skew: a timestamp slightly in the future clamps to "just now" instead of negative.
    expect(automationLastRunRelativeTime('2026-07-08T12:00:05.000Z', now, false)).toBe('just now')

    expect(automationLastRunRelativeTime('2026-07-08T11:59:00.000Z', now, false)).toBe('1 minute ago')
    expect(automationLastRunRelativeTime('2026-07-08T11:57:00.000Z', now, false)).toBe('3 minutes ago')
    expect(automationLastRunRelativeTime('2026-07-08T11:57:00.000Z', now, true)).toBe('3 分钟前')

    expect(automationLastRunRelativeTime('2026-07-08T11:00:00.000Z', now, false)).toBe('1 hour ago')
    expect(automationLastRunRelativeTime('2026-07-08T09:00:00.000Z', now, false)).toBe('3 hours ago')
    expect(automationLastRunRelativeTime('2026-07-08T09:00:00.000Z', now, true)).toBe('3 小时前')

    expect(automationLastRunRelativeTime('2026-07-07T12:00:00.000Z', now, false)).toBe('1 day ago')
    expect(automationLastRunRelativeTime('2026-07-05T12:00:00.000Z', now, false)).toBe('3 days ago')
    expect(automationLastRunRelativeTime('2026-07-05T12:00:00.000Z', now, true)).toBe('3 天前')

    // Unparseable timestamp fails quiet rather than rendering "NaN ... ago".
    expect(automationLastRunRelativeTime('not-a-date', now, false)).toBe('')
  })

  it('G-B2-23: rule-card last-run chip covers none / success / failed / skipped', () => {
    const now = new Date('2026-07-08T12:00:00.000Z')

    expect(automationLastRunChip([], now, false)).toEqual({ status: 'none', text: 'Not run yet' })
    expect(automationLastRunChip([], now, true)).toEqual({ status: 'none', text: '尚未运行' })

    const success = {
      id: 'e1', ruleId: 'r1', status: 'success' as const, triggeredBy: 'event',
      triggeredAt: '2026-07-08T11:57:00.000Z',
    }
    expect(automationLastRunChip([success], now, false)).toEqual({ status: 'success', text: 'success · 3 minutes ago' })
    expect(automationLastRunChip([success], now, true)).toEqual({ status: 'success', text: '成功 · 3 分钟前' })

    const failed = { ...success, id: 'e2', status: 'failed' as const, triggeredAt: '2026-07-08T09:00:00.000Z' }
    expect(automationLastRunChip([failed], now, false)).toEqual({ status: 'failed', text: 'failed · 3 hours ago' })

    const skipped = { ...success, id: 'e3', status: 'skipped' as const, triggeredAt: '2026-07-05T12:00:00.000Z' }
    expect(automationLastRunChip([skipped], now, true)).toEqual({ status: 'skipped', text: '跳过 · 3 天前' })

    // Only the most-recent (index 0) execution is consulted, matching
    // `getAutomationLogs(sheetId, ruleId, 1)`'s newest-first contract.
    expect(automationLastRunChip([success, failed], now, false).status).toBe('success')

    // Unparseable triggeredAt: status still renders, relative-time segment is dropped
    // rather than showing "success · " with a dangling separator.
    const badTimestamp = { ...success, triggeredAt: 'not-a-date' }
    expect(automationLastRunChip([badTimestamp], now, false)).toEqual({ status: 'success', text: 'success' })
  })

  it('B1-06: composes delete-rule confirm copy with optional run-count blast radius', () => {
    expect(automationDeleteRuleConfirmMessage('通知规则', { success: 12, failed: 3 }, true))
      .toBe('确定删除规则「通知规则」？\n该规则累计成功 12 次 / 失败 3 次。删除后不可恢复。')
    expect(automationDeleteRuleConfirmMessage('通知规则', undefined, true))
      .toBe('确定删除规则「通知规则」？\n删除后不可恢复。')
    expect(automationDeleteRuleConfirmMessage('Notify', { success: 1, failed: 0 }, false))
      .toBe('Delete rule "Notify"?\nThis rule has 1 succeeded / 0 failed runs. This cannot be undone.')
    expect(automationDeleteRuleConfirmMessage('Notify', undefined, false))
      .toBe('Delete rule "Notify"?\nThis cannot be undone.')
  })

  it('localizes manager test-run messages with raw details and empty fallbacks', () => {
    expect(automationTestRunRequestFailed('Automation service unavailable', false)).toBe('Test run request failed: Automation service unavailable')
    expect(automationTestRunRequestFailed('', false)).toBe('Test run request failed: Unknown error')
    expect(automationTestRunRequestFailed('服务异常', true)).toBe('测试运行请求失败：服务异常')
    expect(automationTestRunRequestFailed('', true)).toBe('测试运行请求失败：未知错误')

    expect(automationTestRunFailed('DingTalk robot keyword blocked', false)).toBe('Test run failed: DingTalk robot keyword blocked')
    expect(automationTestRunFailed('', false)).toBe('Test run failed: At least one action failed.')
    expect(automationTestRunFailed('钉钉机器人关键字拦截', true)).toBe('测试运行失败：钉钉机器人关键字拦截')
    expect(automationTestRunFailed('', true)).toBe('测试运行失败：至少一个动作失败。')

    expect(automationTestRunSucceeded(' (32 ms)', false)).toBe('Test run succeeded (32 ms).')
    expect(automationTestRunSucceeded('', true)).toBe('测试运行成功。')
    expect(automationTestRunSucceeded(' (32 ms)', false, true)).toBe('Test run succeeded (32 ms). External-connection reads and conversions were simulated; no external data was read.')
    expect(automationTestRunSucceeded('', true, true)).toBe('测试运行成功。其中的读取外部连接和转换步骤只是模拟，没有真正读取外部数据。')
    expect(automationTestRunSkipped(' (4 ms)', false)).toBe('Test run skipped (4 ms).')
    expect(automationTestRunSkipped('', true)).toBe('测试运行已跳过。')
  })

  it('explains the limits of continuing after a failed read', () => {
    for (const key of ['callConnection.continueOnErrorNote', 'conditionBranch.continueNote'] as const) {
      expect(automationLabel(key, true)).toContain('连接被停用、取消共享或正忙时，规则仍会停下')
      expect(automationLabel(key, false)).toContain('The rule still stops when a connection is disabled, unshared or busy')
    }
  })

  it('describes branch reads and conversions only in the switched-on hint variants', () => {
    expect(automationLabel('conditionBranch.hint', true)).not.toContain('当前还可读取')
    expect(automationLabel('conditionBranch.hint', true)).not.toContain('v1')
    expect(automationLabel('conditionBranch.hintRead', true)).toContain('当前还可读取外部连接')
    expect(automationLabel('conditionBranch.hintRead', true)).toContain('开启「步骤结果」后可转换数据')
    expect(automationLabel('conditionBranch.hintReadAndTransform', true)).toContain('当前还可读取外部连接和转换数据')
    expect(automationLabel('conditionBranch.hintReadAndTransform', false)).toContain('can also read an external connection and convert data')
  })

  it('localizes DingTalk shared chrome helpers with raw fallbacks', () => {
    expect(automationDingTalkPresetLabel('form_request', false)).toBe('Form request')
    expect(automationDingTalkPresetLabel('form_request', true)).toBe('表单填写')
    expect(automationDingTalkPresetLabel('internal_process', true)).toBe('内部处理')
    expect(automationDingTalkPresetLabel('form_and_process', false)).toBe('Form + processing')
    expect(automationDingTalkPresetLabel('future_preset', true)).toBe('future_preset')

    expect(automationDingTalkTemplateTokenLabel('recordId', true)).toBe('记录 ID')
    expect(automationDingTalkTemplateTokenLabel('recordField', false)).toBe('Record field')
    expect(automationDingTalkTemplateTokenLabel('futureToken', true)).toBe('futureToken')

    expect(automationDingTalkDestinationScopeLabel('org', true)).toBe('组织目录')
    expect(automationDingTalkDestinationScopeLabel('sheet', false)).toBe('This table')
    expect(automationDingTalkDestinationSubtitle('org', 'org_catalog', true)).toBe('组织目录：org_catalog')
    expect(automationDingTalkDestinationSubtitle('sheet', 'sheet_1', false)).toBe('sheet: sheet_1')

    expect(automationDingTalkPersonSubjectLabel('member-group', true)).toBe('成员组')
    expect(automationDingTalkPersonAccessLabel('read', false)).toBe('Access: read')
    expect(automationDingTalkPersonAccessLabel('write', true)).toBe('权限：write')
    expect(automationDingTalkPersonStatusLabel('memberGroupCheckedIndividually', false))
      .toBe('Member group members are checked individually for DingTalk delivery')
    expect(automationDingTalkPersonStatusLabel('noDeliveryLink', true))
      .toBe('无钉钉投递关联；关联前个人消息会跳过')
    expect(automationDingTalkPersonStatusLabel('deliveryReadyGrantEnabled', false))
      .toBe('DingTalk direct message ready; form authorization enabled')
    expect(automationDingTalkPersonStatusLabel('deliveryReadyGrantDisabled', true))
      .toBe('钉钉直接消息已就绪；表单授权未启用')
    expect(automationDingTalkPersonStatusLabel('notBound', false))
      .toBe('Not bound to DingTalk; person message may skip until linked')
    expect(automationDingTalkPersonStatusLabel('boundGrantEnabled', true))
      .toBe('已绑定钉钉；表单授权已启用')
    expect(automationDingTalkPersonStatusLabel('boundGrantDisabled', false))
      .toBe('DingTalk bound; form authorization not enabled')

    expect(automationDingTalkAllowlistSummary(0, 0, false)).toBe('')
    expect(automationDingTalkAllowlistSummary(1, 0, false)).toBe('1 local user')
    expect(automationDingTalkAllowlistSummary(2, 1, false)).toBe('2 local users and 1 local member group')
    expect(automationDingTalkAllowlistSummary(1, 2, true)).toBe('1 个本地用户和 2 个本地成员组')
  })
})

// 客户反馈 2026-09-24 #3 final review F1 — the three values-free markers the #3 fix writes into a step output.
describe('automationStepOutputView', () => {
  it('skipped delete of a vanished trigger record → the 已跳过 sentence, reason key dropped, ids kept', () => {
    const output = { recordId: 'rec_gone', sheetId: 'sheet_1', reason: 'target_record_missing' }
    expect(automationStepOutputView(output, true)).toEqual({
      reason: '触发记录已不存在，已跳过（未做任何修改）',
      output: { recordId: 'rec_gone', sheetId: 'sheet_1' },
    })
    expect(automationStepOutputView(output, false).reason).toBe('The trigger record no longer exists; skipped (nothing was changed).')
    expect(output).toEqual({ recordId: 'rec_gone', sheetId: 'sheet_1', reason: 'target_record_missing' }) // not mutated
  })

  it('update_record no-op (status success) → its own sentence without "skipped", reason + noop dropped', () => {
    expect(automationStepOutputView({ updatedFields: ['fld_1'], noop: true, reason: 'target_record_missing' }, true)).toEqual({
      reason: '触发记录已不存在，未做任何修改',
      output: { updatedFields: ['fld_1'] },
    })
    expect(automationStepOutputView({ noop: true, reason: 'target_record_missing' }, false)).toEqual({
      reason: 'The trigger record no longer exists; nothing was changed.',
      output: null,
    })
  })

  it('same-base approval writeback marker → the writeback sentence, marker dropped', () => {
    expect(automationStepOutputView({ outcome: 'approved', backwriteSkipped: 'target_record_missing' }, true)).toEqual({
      reason: '审批结果未写回：触发记录已不存在（未做任何修改）',
      output: { outcome: 'approved' },
    })
  })

  it('a step of a run that did nothing because of a field its rule may not read → one sentence, reason dropped (AOI-18)', () => {
    expect(automationStepOutputView({ reason: 'condition_field_unavailable' }, true)).toEqual({
      reason: '未执行：触发或条件用到了本规则不可读取的字段。若该字段来自考勤镜像，需由可读取该镜像的组织的管理员重新保存规则（若规则最后由其他组织修改，需保存两次）；若该表读取的其他表过多、无法全部核对，重新保存也无效。',
      output: null,
    })
    expect(automationStepOutputView({ recordId: 'rec_1', reason: 'condition_field_unavailable' }, false)).toEqual({
      reason: 'Not run: a trigger or condition uses a field this rule may not read. If the field reads an attendance mirror, an administrator of an organization that may read that mirror has to save the rule again. If another organization changed the rule last, save it twice. If its sheet reads too many other sheets to check them all, saving again does not help.',
      output: { recordId: 'rec_1' },
    })
    // The refusal of a re-run and of a resume names the same two causes, each with what helps, and who can do it first.
    for (const [key, zh, en] of [
      ['runs.rerunError.conditionFieldUnavailable', '未重新执行：', 'Nothing was re-run: '], ['runs.resumeError.conditionFieldUnavailable', '未恢复执行：', 'Nothing was resumed: '],
    ] as const) {
      expect([automationLabel(key, true), automationLabel(key, false)]).toEqual([
        automationLabel('log.reason.conditionFieldUnavailable', true).replace('未执行：', zh).replace('需由', '需先由'),
        automationLabel('log.reason.conditionFieldUnavailable', false).replace('Not run: ', en).replace('save the rule again.', 'save the rule again first.'),
      ])
    }
  })

  it('leaves everything else untouched (same reference), including a cross-base backwriteSkipped sentence', () => {
    const others: unknown[] = [
      null,
      undefined,
      'target_record_missing',
      ['target_record_missing'],
      { reason: 'APPROVAL_FWB_WRITEBACK_ENABLED is OFF' },
      { backwriteSkipped: 'cross-base resultWriteback target record not found: rec_1 ∉ sheet_1' },
      { ok: true },
    ]
    for (const output of others) {
      const view = automationStepOutputView(output, true)
      expect(view.reason, JSON.stringify(output)).toBeNull()
      expect(view.output).toBe(output)
    }
  })

  // Delivery-result truthfulness: a send_email step that made no send carries `{ outcome: 'not_sent', reason }`.
  it('send_email not_sent markers → one sentence per reason token; outcome / reason / notificationStatus dropped, id + count kept', () => {
    const cases = [
      ['email_transport_simulated', 'simulated', '邮件未发送：邮件通道处于模拟模式（开发环境），未实际投递。', 'Email not sent: the email transport is in simulation mode (development); nothing was delivered.'],
      ['email_transport_disabled', 'cancelled', '邮件未发送：邮件通道已禁用。', 'Email not sent: the email transport is disabled.'],
      ['email_no_recipients', 'cancelled', '邮件未发送：没有可投递的邮件收件人。', 'Email not sent: no email recipient to deliver to.'],
    ] as const
    for (const [reason, notificationStatus, zhSentence, enSentence] of cases) {
      const output = { outcome: 'not_sent', reason, notificationId: 'email_1', notificationStatus, recipientCount: 2 }
      expect(automationStepOutputView(output, true)).toEqual({ reason: zhSentence, output: { notificationId: 'email_1', recipientCount: 2 } })
      expect(automationStepOutputView(output, false)).toEqual({ reason: enSentence, output: { notificationId: 'email_1', recipientCount: 2 } })
      expect(output.reason).toBe(reason) // not mutated
    }
  })

  it('an unrecognised not_sent reason, or the reason token without the not_sent outcome, stays raw', () => {
    for (const output of [
      { outcome: 'not_sent', reason: 'email_future_token', recipientCount: 1 },
      { reason: 'email_transport_simulated', recipientCount: 1 },
      { outcome: 'outcome_unknown', reason: 'email_send_failed', recipientCount: 1 },
    ]) {
      const view = automationStepOutputView(output, true)
      expect(view.reason, JSON.stringify(output)).toBeNull()
      expect(view.output).toBe(output)
    }
  })

  // 客户反馈 2026-10-21 (a): DingTalk person message recipient outcome — counts only, never ids.
  it('all-skipped DingTalk person message → 「0 人收到：…」 with the link hint; reason, counts and stored ids dropped', () => {
    const output = {
      reason: 'dingtalk_recipients_unreachable',
      notifiedUsers: 0,
      skippedRecipientCount: 3,
      skippedUserIds: ['user_fake_a', 'user_fake_b', 'user_fake_c'],
      skippedReasonCounts: { notLinked: 1, inactive: 1, notFound: 1 },
    }
    const zh = automationStepOutputView(output, true)
    expect(zh.reason).toBe('0 人收到：1 人未绑定钉钉，1 人已停用，1 人不存在。成员需要先在目录中绑定钉钉账号，并用钉钉登录一次。')
    // 客户反馈 2026-10-21 item 1 follow-up: the run log never renders who was skipped, only how many.
    expect(zh.output).toEqual({ notifiedUsers: 0, skippedRecipientCount: 3 })
    const en = automationStepOutputView(output, false)
    expect(en.reason).toBe('0 received: 1 not linked to DingTalk, 1 inactive, 1 not found. Each member must be linked to DingTalk in the directory and sign in with DingTalk once.')
    for (const id of output.skippedUserIds) expect(`${zh.reason}${en.reason}`).not.toContain(id)
  })

  it('partial DingTalk delivery (success step) still gets the count sentence', () => {
    expect(automationStepOutputView({ notifiedUsers: 4, skippedRecipientCount: 1, skippedUserIds: ['user_fake_a'], skippedReasonCounts: { notLinked: 1, inactive: 0, notFound: 0 } }, true).reason)
      .toBe('4 人收到：1 人未绑定钉钉。成员需要先在目录中绑定钉钉账号，并用钉钉登录一次。')
    // only inactive/not-found: no link hint
    expect(automationStepOutputView({ notifiedUsers: 1, skippedRecipientCount: 1, skippedReasonCounts: { notLinked: 0, inactive: 1, notFound: 0 } }, true).reason)
      .toBe('1 人收到：1 人已停用。')
  })

  it('an execution stored before the per-cause counts falls back to the total', () => {
    expect(automationStepOutputView({ notifiedUsers: 0, skippedRecipientCount: 2, skippedUserIds: ['user_fake_a', 'user_fake_b'] }, true).reason)
      .toBe('0 人收到：2 人未绑定钉钉或已停用。成员需要先在目录中绑定钉钉账号，并用钉钉登录一次。')
  })

  // 客户反馈 2026-10-21 item 1 follow-up: the step error line.
  it('step error text: zh hides the English line under the count sentence; a legacy id-listing error becomes values-free', () => {
    const unreachable = {
      reason: 'dingtalk_recipients_unreachable',
      notifiedUsers: 0,
      skippedRecipientCount: 1,
      skippedUserIds: ['user_fake_a'],
      skippedReasonCounts: { notLinked: 1, inactive: 0, notFound: 0 },
    }
    const englishError = 'No DingTalk recipient was reached: 1 skipped (not linked: 1, inactive: 0, not found: 0) (DINGTALK_RECIPIENTS_UNREACHABLE)'
    expect(automationStepErrorText(englishError, unreachable, true)).toBe('')
    expect(automationStepErrorText(englishError, unreachable, false)).toBe(englishError)
    // no count sentence to stand in for it (unrecognised output) → the error line stays
    expect(automationStepErrorText(englishError, { reason: 'dingtalk_recipients_unreachable' }, true)).toBe(englishError)
    // any other step error is untouched in zh
    expect(automationStepErrorText('Webhook returned 500', { status: 500 }, true)).toBe('Webhook returned 500')
    expect(automationStepErrorText(undefined, unreachable, true)).toBe('')

    const legacy = 'DingTalk account not linked for users: user_fake_a, user_fake_b'
    expect(automationStepErrorText(legacy, { notifiedUsers: 0, skippedRecipientCount: 2 }, true)).toBe('有收件人未绑定钉钉（旧记录，未列出具体用户）。')
    expect(automationStepErrorText(legacy, undefined, false)).toBe('Some recipients were not linked to DingTalk (older record; the users are not listed).')
  })

  it('a person message that skipped nobody, or a send_notification output, is left untouched', () => {
    for (const output of [{ notifiedUsers: 3, skippedRecipientCount: 0, skippedUserIds: [] }, { notifiedUsers: 2, persisted: true }]) {
      const view = automationStepOutputView(output, true)
      expect(view.reason).toBeNull()
      expect(view.output).toBe(output)
    }
  })

  // 客户反馈 2026-10-21 item 1 (review round 1): inactive and unknown ids count too; save notice.
  it('selected-recipient summary counts not-linked, inactive and unknown ids; save notice never names anyone', () => {
    expect(automationDingTalkSelectedNotLinkedSummary({ notLinked: 0, inactive: 0, notFound: 0 }, true)).toBe('')
    expect(automationDingTalkSelectedNotLinkedSummary({ notLinked: 2, inactive: 0, notFound: 0 }, true))
      .toBe(automationDingTalkSelectedNotLinkedSummary(2, true))
    expect(automationDingTalkSelectedNotLinkedSummary({ notLinked: 1, inactive: 2, notFound: 3 }, true))
      .toBe('已选收件人中 1 位未绑定钉钉，2 位已停用，3 个 ID 未找到用户，规则触发时他们收不到消息。成员需要先在目录中绑定钉钉账号，并用钉钉登录一次。')
    // no link hint when nobody is merely unlinked
    expect(automationDingTalkSelectedNotLinkedSummary({ notLinked: 0, inactive: 1, notFound: 0 }, false))
      .toBe('Selected recipients: 1 inactive — they will not receive the message when the rule fires.')
    expect(automationDingTalkSaveNotice({ notLinked: 0, inactive: 0, notFound: 0, checking: 0 }, true)).toBe('')
    // review round 2: "still checking" keeps the counts already known; a failed check is said out loud
    expect(automationDingTalkSaveNotice({ notLinked: 1, inactive: 0, notFound: 0, checking: 2 }, true))
      .toBe('已保存。部分钉钉收件人仍在检查中，可重新打开规则查看他们能否收到消息。1 位已选用户未绑定钉钉，规则触发时他们收不到消息。成员需要先在目录中绑定钉钉账号，并用钉钉登录一次。')
    expect(automationDingTalkSaveNotice({ notLinked: 0, inactive: 0, notFound: 0, checking: 0, unchecked: 2 }, true))
      .toBe('已保存。2 位收件人无法检查钉钉绑定，保存后请在「钉钉个人消息投递记录」中确认。')
    expect(automationDingTalkSaveNotice({ notLinked: 0, inactive: 0, notFound: 0, checking: 0, unchecked: 1 }, false))
      .toBe('Saved. 1 recipient(s) could not be checked for a DingTalk link — after saving, check this rule’s DingTalk person delivery records.')
    expect(automationDingTalkSaveNotice({ notLinked: 0, inactive: 0, notFound: 1, checking: 0 }, false))
      .toBe('Saved. Selected recipients: 1 with no matching user — they will not receive the message when the rule fires.')
  })

  it('rule editor summary for selected users without a DingTalk link is a count', () => {
    expect(automationDingTalkSelectedNotLinkedSummary(0, true)).toBe('')
    expect(automationDingTalkSelectedNotLinkedSummary(2, true)).toBe('2 位已选用户未绑定钉钉，规则触发时他们收不到消息。成员需要先在目录中绑定钉钉账号，并用钉钉登录一次。')
    expect(automationDingTalkSelectedNotLinkedSummary(1, false)).toContain('1 selected user is not linked to DingTalk')
  })

  it('the log panel wording for a skipped run is 已跳过 in zh', () => {
    expect(automationLabel('log.skipped', true)).toBe('已跳过')
    expect(automationLabel('log.statusSkipped', true)).toBe('已跳过')
    expect(automationLabel('log.skipped', false)).toBe('Skipped')
  })
})
