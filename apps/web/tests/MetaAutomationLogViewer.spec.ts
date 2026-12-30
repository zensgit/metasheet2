import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'

import MetaAutomationLogViewer from '../src/multitable/components/MetaAutomationLogViewer.vue'
import type { AutomationExecution, AutomationStats } from '../src/multitable/types'
import { useLocale } from '../src/composables/useLocale'
import { conditionBranchStepView } from '../src/multitable/conditionBranchStepView'

interface MockClientOptions {
  logs?: AutomationExecution[]
  stats?: AutomationStats
  logsError?: Error
  statsError?: Error
}

function makeMockClient(options: MockClientOptions = {}) {
  const defaultStats: AutomationStats = {
    total: 1,
    success: 1,
    failed: 0,
    skipped: 0,
    avgDuration: 32,
  }
  return {
    getAutomationLogs: async (_sheetId: string, _ruleId: string, _limit?: number) => {
      if (options.logsError) throw options.logsError
      return options.logs ?? []
    },
    getAutomationStats: async (_sheetId: string, _ruleId: string) => {
      if (options.statsError) throw options.statsError
      return options.stats ?? defaultStats
    },
  } as unknown as Parameters<typeof MetaAutomationLogViewer.props.client.type>[0]
}

function flushPromises() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => nextTick())
}

function mount(props: Record<string, unknown>) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({ render: () => h(MetaAutomationLogViewer, props) })
  app.mount(container)
  return { container, app }
}

const PASS_EXECUTION: AutomationExecution = {
  id: 'exec-pass',
  ruleId: 'rule-1',
  status: 'success',
  triggeredBy: 'event',
  triggeredAt: '2026-05-15T10:00:00Z',
  duration: 42,
  steps: [
    {
      actionType: 'send_email',
      status: 'success',
      durationMs: 30,
      output: {
        ok: true,
        recipient: 'qa-private@example.com',
        notificationStatus: 'sent',
      },
    },
  ],
}

const LEAKY_EXECUTION: AutomationExecution = {
  id: 'exec-leaky',
  ruleId: 'rule-1',
  status: 'failed',
  triggeredBy: 'manual',
  triggeredAt: '2026-05-15T10:05:00Z',
  duration: 18,
  steps: [
    {
      actionType: 'send_dingtalk_group_message',
      status: 'failed',
      durationMs: 18,
      output: {
        webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=raw-leak-token-12345',
        receiverUserIds: ['user-001', 'user-002'],
        subject: 'Customer Order 12345',
        authToken: 'Bearer raw-bearer-leak-token-abcdefghijklmnop',
      },
      error:
        'SMTP_PASSWORD=secret-pw-99 timed out for OPENAI_API_KEY=sk-raw-key-leak1234567890abc',
    },
  ],
}

let mounted: { container: HTMLDivElement; app: ReturnType<typeof createApp> } | null = null

beforeEach(() => {
  mounted = null
})

afterEach(() => {
  if (mounted) {
    mounted.app.unmount()
    mounted.container.remove()
    mounted = null
  }
  useLocale().setLocale('en')
})

describe('MetaAutomationLogViewer — backend contract normalization', () => {
  it('localizes log chrome in zh-CN while preserving raw status selectors', async () => {
    useLocale().setLocale('zh-CN')
    const client = makeMockClient({
      logs: [PASS_EXECUTION],
      stats: { total: 1, success: 1, failed: 0, skipped: 0, avgDuration: 42 },
    })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()

    const text = mounted.container.textContent ?? ''
    expect(text).toContain('执行日志')
    expect(text).toContain('总计')
    expect(text).toContain('成功')
    expect(text).toContain('失败')
    expect(text).toContain('平均耗时')
    expect(text).toContain('全部状态')
    expect(text).toContain('刷新')
    expect(text).not.toContain('Execution Logs')
    expect(text).not.toContain('All statuses')

    const statusBadge = mounted.container.querySelector('[data-log-id="exec-pass"] [data-status="success"]')
    expect(statusBadge).not.toBeNull()
    expect(statusBadge?.textContent?.trim()).toBe('成功')
  })

  it('localizes expanded step and support actions in zh-CN without changing data-action attributes', async () => {
    useLocale().setLocale('zh-CN')
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    const client = makeMockClient({ logs: [PASS_EXECUTION] })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()

    const item = mounted.container.querySelector('[data-log-id="exec-pass"]') as HTMLElement
    item.click()
    await nextTick()

    expect(item.textContent ?? '').toContain('发送邮件')
    expect(item.querySelector('[data-action="copy-support-packet"]')?.textContent).toContain('复制脱敏包')
    expect(item.querySelector('[data-action="download-support-packet"]')?.textContent).toContain('下载 JSON')

    ;(item.querySelector('[data-action="copy-support-packet"]') as HTMLButtonElement).click()
    await flushPromises()
    expect(item.querySelector('[data-field="support-packet-status"]')?.textContent).toContain('已复制脱敏包')
  })

  it('does not add aria-label, title, or placeholder attributes for the log viewer fixture', async () => {
    const client = makeMockClient({ logs: [PASS_EXECUTION] })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()

    expect(mounted.container.querySelectorAll('[aria-label]')).toHaveLength(0)
    expect(mounted.container.querySelectorAll('[title]')).toHaveLength(0)
    expect(mounted.container.querySelectorAll('[placeholder]')).toHaveLength(0)
  })

  it('renders `triggeredAt` as the log time, not the removed `startedAt`', async () => {
    const client = makeMockClient({ logs: [PASS_EXECUTION] })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const item = mounted.container.querySelector('[data-log-id="exec-pass"]')
    expect(item).not.toBeNull()
    const timeCell = item!.querySelector('.meta-log-viewer__log-time')
    expect(timeCell?.textContent ?? '').not.toBe('')
    expect(timeCell?.textContent ?? '').not.toBe('Invalid Date')
  })

  it('renders `triggeredBy` value in the trigger column (not the removed `triggerType`)', async () => {
    const client = makeMockClient({ logs: [PASS_EXECUTION] })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const triggerCell = mounted.container.querySelector(
      '[data-log-id="exec-pass"] [data-field="triggeredBy"]',
    )
    expect(triggerCell?.textContent?.trim()).toBe('Event')
  })

  it('renders `duration` ms in the duration column (not the removed `durationMs`)', async () => {
    const client = makeMockClient({ logs: [PASS_EXECUTION] })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const durCell = mounted.container.querySelector(
      '[data-log-id="exec-pass"] .meta-log-viewer__log-duration',
    )
    expect(durCell?.textContent?.trim()).toBe('42ms')
  })

  it('renders `avgDuration` in the stats bar (not the removed `avgDurationMs`)', async () => {
    const client = makeMockClient({
      logs: [PASS_EXECUTION],
      stats: { total: 5, success: 4, failed: 1, skipped: 0, avgDuration: 88 },
    })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const statValues = mounted.container.querySelectorAll(
      '[data-stats="true"] .meta-log-viewer__stat-value',
    )
    expect(statValues.length).toBeGreaterThanOrEqual(4)
    const avgCell = statValues[statValues.length - 1]
    expect(avgCell?.textContent?.trim()).toBe('88ms')
  })
})

describe('MetaAutomationLogViewer — step output redaction', () => {
  it('does not render raw JSON.stringify of step.output', async () => {
    const client = makeMockClient({ logs: [LEAKY_EXECUTION] })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const item = mounted.container.querySelector('[data-log-id="exec-leaky"]') as HTMLElement
    expect(item).not.toBeNull()
    item.click()
    await nextTick()
    const allText = item.textContent ?? ''
    // Sentinel substrings must NOT appear anywhere in the rendered DOM
    expect(allText).not.toContain('raw-leak-token-12345')
    expect(allText).not.toContain('user-001')
    expect(allText).not.toContain('user-002')
    expect(allText).not.toContain('Customer Order 12345')
    expect(allText).not.toContain('raw-bearer-leak-token-abcdefghijklmnop')
  })

  it('does not render raw step.error', async () => {
    const client = makeMockClient({ logs: [LEAKY_EXECUTION] })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const item = mounted.container.querySelector('[data-log-id="exec-leaky"]') as HTMLElement
    item.click()
    await nextTick()
    const errorCell = item.querySelector('[data-field="step-error"]')
    expect(errorCell).not.toBeNull()
    const errorText = errorCell?.textContent ?? ''
    expect(errorText).not.toContain('secret-pw-99')
    expect(errorText).not.toContain('sk-raw-key-leak1234567890abc')
    expect(errorText).toMatch(/SMTP_PASSWORD=<redacted>/)
    expect(errorText).toMatch(/OPENAI_API_KEY=<redacted>/)
  })

  it('shows redacted placeholder text in the output cell', async () => {
    const client = makeMockClient({ logs: [LEAKY_EXECUTION] })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const item = mounted.container.querySelector('[data-log-id="exec-leaky"]') as HTMLElement
    item.click()
    await nextTick()
    const outputCell = item.querySelector('[data-field="step-output"]')
    expect(outputCell).not.toBeNull()
    expect(outputCell?.textContent ?? '').toContain('<redacted>')
  })
})

describe('MetaAutomationLogViewer — redacted support packet actions', () => {
  it('renders copy and download actions for an expanded execution', async () => {
    const client = makeMockClient({ logs: [PASS_EXECUTION] })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const item = mounted.container.querySelector('[data-log-id="exec-pass"]') as HTMLElement
    item.click()
    await nextTick()

    expect(item.querySelector('[data-action="copy-support-packet"]')).not.toBeNull()
    expect(item.querySelector('[data-action="download-support-packet"]')).not.toBeNull()
  })

  it('copies a redacted Markdown support packet to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    const client = makeMockClient({ logs: [LEAKY_EXECUTION] })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const item = mounted.container.querySelector('[data-log-id="exec-leaky"]') as HTMLElement
    item.click()
    await nextTick()

    const copyButton = item.querySelector('[data-action="copy-support-packet"]') as HTMLButtonElement
    copyButton.click()
    await flushPromises()

    expect(writeText).toHaveBeenCalledTimes(1)
    const copied = String(writeText.mock.calls[0]?.[0] ?? '')
    expect(copied).toContain('# Automation Execution Support Packet')
    expect(copied).toContain('<redacted>')
    expect(copied).not.toContain('raw-leak-token-12345')
    expect(copied).not.toContain('user-001')
    expect(copied).not.toContain('Customer Order 12345')
    const status = item.querySelector('[data-field="support-packet-status"]')
    expect(status?.textContent ?? '').toContain('copied')
  })
})

describe('MetaAutomationLogViewer — load failure surfaces error', () => {
  it('renders a visible error alert when getAutomationLogs throws', async () => {
    const client = makeMockClient({ logsError: new Error('Network unreachable') })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const errorBlock = mounted.container.querySelector('[data-error="true"]')
    expect(errorBlock).not.toBeNull()
    const message = errorBlock!.querySelector('[data-field="error-message"]')
    expect(message?.textContent ?? '').toContain('Network unreachable')
  })

  it('renders a visible error alert when getAutomationStats throws', async () => {
    const client = makeMockClient({ statsError: new Error('Stats endpoint down') })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const errorBlock = mounted.container.querySelector('[data-error="true"]')
    expect(errorBlock).not.toBeNull()
  })

  it('redacts secret-shaped content in the load error message', async () => {
    const client = makeMockClient({
      logsError: new Error('Failed to fetch with Bearer abcdefghijklmnopqrstuvwxyz1234567890'),
    })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const message = mounted.container.querySelector('[data-field="error-message"]')
    const text = message?.textContent ?? ''
    expect(text).toContain('Bearer <redacted>')
    expect(text).not.toContain('abcdefghijklmnopqrstuvwxyz1234567890')
  })

  it('retry button exists in the error alert', async () => {
    const client = makeMockClient({ logsError: new Error('boom') })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const retryBtn = mounted.container.querySelector('[data-action="retry"]')
    expect(retryBtn).not.toBeNull()
  })

  it('does not show the empty-state placeholder while error is present', async () => {
    const client = makeMockClient({ logsError: new Error('boom') })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const empty = mounted.container.querySelector('[data-empty="true"]')
    expect(empty).toBeNull()
  })
})

// 客户反馈 2026-09-24 #3 final review F1 — after the executor fix one delete of a record.deleted rule's trigger
// record logs ONE skipped run. This panel counted it in 总计 only, badged it 跳过, and printed the step output as
// raw JSON — a zh customer read `"reason":"target_record_missing"`.
const GONE_EXECUTION: AutomationExecution = {
  id: 'exec-gone',
  ruleId: 'rule-1',
  status: 'skipped',
  triggeredBy: 'event',
  triggeredAt: '2026-09-24T10:00:00Z',
  duration: 7,
  steps: [
    {
      actionType: 'delete_record',
      status: 'skipped',
      durationMs: 5,
      output: { recordId: 'rec_gone', sheetId: 'sheet_1', reason: 'target_record_missing' },
    },
  ],
}
const NOOP_EXECUTION: AutomationExecution = {
  id: 'exec-noop',
  ruleId: 'rule-1',
  status: 'success',
  triggeredBy: 'event',
  triggeredAt: '2026-09-24T10:01:00Z',
  duration: 6,
  steps: [
    {
      actionType: 'update_record',
      status: 'success',
      durationMs: 4,
      output: { updatedFields: ['fld_status'], noop: true, reason: 'target_record_missing' },
    },
    {
      actionType: 'start_approval',
      status: 'success',
      durationMs: 1,
      output: { approvalInstanceId: 'ai_1', backwriteSkipped: 'target_record_missing' },
    },
    {
      actionType: 'write_approval_form_values',
      status: 'skipped',
      durationMs: 0,
      output: { reason: 'APPROVAL_FWB_WRITEBACK_ENABLED is OFF' },
    },
  ],
}
const GONE_STATS: AutomationStats = { total: 3, success: 1, failed: 0, skipped: 2, avgDuration: 7 }

async function expandLog(container: HTMLElement, id: string): Promise<HTMLElement> {
  const item = container.querySelector(`[data-log-id="${id}"]`) as HTMLElement
  item.click()
  await nextTick()
  return item
}

describe('MetaAutomationLogViewer — merged messages and approvals', () => {
  const joined = { message: '已加入批次', batchId: 'private-batch-id' }

  async function showSteps(steps: AutomationExecution['steps']) {
    useLocale().setLocale('zh-CN')
    const client = makeMockClient({ logs: [{ ...PASS_EXECUTION, steps }] })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const item = await expandLog(mounted.container, PASS_EXECUTION.id)
    return [...item.querySelectorAll('.meta-log-viewer__step')]
  }

  it('links to the instance on a live approval result, never on collection or simulation', async () => {
    const batchResult = { status: 'sent', label: '已发起审批', instanceId: 'approval_1', rows: 20, sent: 1, failed: 0 }
    const [done, waiting, simulation, ordinary] = await showSteps([
      { actionType: 'start_approval', status: 'success', output: { ...joined, batchResult } },
      { actionType: 'start_approval', status: 'success', output: joined },
      {
        actionType: 'start_approval', status: 'success', simulated: true,
        output: { dryRun: true, dispatched: false, plan: { wouldMerge: true, mergeRows: { templateId: 'private-template' } } },
      },
      { actionType: 'start_approval', status: 'success', output: { approvalInstanceId: 'ordinary' } },
    ])
    expect(done.querySelector('.meta-log-viewer__step-type')?.textContent).toBe('整批审批')
    expect(done.querySelector('[data-field="step-reason"]')?.textContent).toBe('已加入批次 · 已发起审批\n20 行')
    expect(done.querySelector('a')?.getAttribute('href')).toBe('/approvals/approval_1')
    expect(done.querySelector('a')?.textContent).toBe('查看审批')
    expect(waiting.textContent).toContain('已加入批次')
    expect(waiting.textContent).not.toContain('已发起审批')
    expect(simulation.textContent).toContain('不会创建审批')
    expect(simulation.textContent).not.toMatch(/已加入批次|合并消息/)
    for (const step of [done, waiting, simulation]) {
      expect(step.querySelector('[data-field="step-output"]')).toBeNull()
      expect(step.textContent).not.toMatch(/private-|approval_1|instanceId|wouldMerge/)
    }
    for (const step of [waiting, simulation, ordinary]) expect(step.querySelector('a')).toBeNull()
    expect(ordinary.textContent).not.toContain('整批审批')
    expect(ordinary.textContent).toContain('ordinary')

    useLocale().setLocale('en')
    await nextTick()
    expect(done.textContent).toContain('Batch approval')
    expect(done.textContent).toContain('Approval started\n20 rows')
    expect(done.querySelector('a')?.textContent).toBe('Open the approval')
    expect(simulation.textContent).toContain('No approval is created.')
  })

  it('localizes approval failure reasons and retains the retry override without showing codes', async () => {
    const results = [
      { status: 'failed', label: '审批发起失败', reason: 'approval_template_changed', reasonText: '批量下推流程或发布版本已变化或不可用，请重新选择流程' },
      { status: 'failed', reason: 'approval_rows_changed' },
      { status: 'cancelled', reason: 'approval_rule_changed' },
      { status: 'failed', reason: 'approval_failed' },
      { status: 'failed', reason: 'creator_unauthorized' },
      { status: 'sealed', label: '等待重试', reason: 'internal_error', reasonText: '系统出错' },
    ]
    const steps = await showSteps(results.map(batchResult => ({
      actionType: 'start_approval', status: 'success', output: { ...joined, batchResult },
    })))
    const reasons = () => steps.map(step => step.querySelector('[data-field="step-reason"]')?.textContent).join('\n')
    expect(reasons()).toContain('审批发起失败 · 批量下推流程或发布版本已变化或不可用，请重新选择流程')
    expect(reasons()).toContain('本批记录已变化，请重新核对')
    expect(reasons()).toContain('已取消 · 合并审批规则已更改')
    expect(reasons()).toContain('审批未发起，请检查流程设置和发起权限')
    expect(reasons()).toContain('规则创建人已无权限')
    expect(reasons()).toContain('等待重试 · 系统出错')
    expect(reasons()).not.toMatch(/_|已发起审批/)
    useLocale().setLocale('en')
    await nextTick()
    expect(reasons()).toContain('Failed to start approval')
    expect(reasons()).toContain('Select the workflow again.')
    expect(reasons()).toContain('The rows in this batch changed.')
    expect(reasons()).toContain('Cancelled · The batch approval rule changed.')
    expect(reasons()).toContain('Check the workflow settings')
    expect(reasons()).toContain('Rule creator no longer has access')
    expect(reasons()).toContain('Waiting to retry · System error')
    expect(reasons()).not.toMatch(/_|[\u4e00-\u9fff]|after multiple retries/)
  })

  it('says how many rows were left out because their previous approval is still open', async () => {
    const [some, all] = await showSteps([
      { status: 'sent', label: '已发起审批', instanceId: 'approval_1', rows: 3, skipped: 2 },
      { status: 'cancelled', label: '已取消', reason: 'approval_pending', reasonText: '上一个审批还没结束，已跳过', rows: 1, skipped: 1 },
    ].map(batchResult => ({ actionType: 'start_approval', status: 'success', output: { ...joined, batchResult } })))
    const text = (step: Element) => step.querySelector('[data-field="step-reason"]')?.textContent
    expect(text(some)).toBe('已加入批次 · 已发起审批\n3 行 · 2 行的上一个审批还没结束，已跳过')
    expect(text(all)).toBe('已加入批次 · 已取消 · 上一个审批还没结束，已跳过\n1 行')
    useLocale().setLocale('en')
    await nextTick()
    expect(text(some)).toContain('3 rows · 2 skipped: previous approval still open')
    expect(text(all)).toContain('Skipped: the previous approval is still open.')
  })

  it('counts merged DingTalk deliveries by group without exposing the batch id', async () => {
    const batchResult = { status: 'partly', label: '部分发送', reason: 'dingtalk_refused', sent: 2, failed: 1 }
    const [step] = await showSteps([
      { actionType: 'send_dingtalk_group_message', status: 'success', output: { ...joined, batchResult } },
    ])
    expect(step.textContent).toContain('钉钉拒绝发送\n已发送 2 个群 · 失败 1 个群')
    expect(step.textContent).not.toMatch(/private-|dingtalk_refused/)
    useLocale().setLocale('en')
    await nextTick()
    expect(step.textContent).toContain('DingTalk rejected the message\nSent to 2 groups · 1 group failed')
  })

  it('explains approval collection failures and group simulations in the selected language', async () => {
    const [failure, simulation] = await showSteps([
      { actionType: 'start_approval', status: 'failed', error: '加入批次失败' },
      {
        actionType: 'send_dingtalk_group_message', status: 'success', simulated: true,
        output: { dryRun: true, dispatched: false, plan: { wouldMerge: true, message: 'private-title' } },
      },
    ])
    expect(failure.textContent).toContain('整批审批')
    expect(failure.textContent).toContain('加入批次失败')
    expect(simulation.textContent).toContain('只模拟合并消息')
    expect(simulation.textContent).not.toMatch(/private-title|wouldMerge/)
    useLocale().setLocale('en')
    await nextTick()
    expect(failure.textContent).toContain('Failed to add the row to the batch.')
    expect(simulation.textContent).toContain('no message is sent')
  })

  it('separates a successful collection from the live batch result and localizes all counts', async () => {
    useLocale().setLocale('zh-CN')
    const batchResult = {
      status: 'unknown', label: '发送结果待核实',
      reason: 'dingtalk_unknown', reasonText: '无法确认钉钉是否收到消息，未自动重发',
      rows: 20, sent: 2, failed: 0, skipped: 3, unknown: 1, extra: 'private-extra',
    }
    const client = makeMockClient({ logs: [{
      ...PASS_EXECUTION,
      steps: [{
        actionType: 'send_dingtalk_person_message', status: 'success', output: { ...joined, batchResult },
      }],
    }] })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const summary = mounted.container.querySelector<HTMLButtonElement>('button.meta-log-viewer__log-summary')!
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    summary.click()
    await nextTick()
    expect(summary.getAttribute('aria-expanded')).toBe('true')
    const step = mounted.container.querySelector('.meta-log-viewer__step')!
    expect(step.querySelector('[data-field="step-reason"]')?.textContent).toBe(
      '已加入批次 · 发送结果待核实 · 无法确认钉钉是否收到消息，未自动重发\n20 行 · 已发送 2 人 · 失败 0 人 · 已跳过 3 人 · 待核实 1 人',
    )
    expect(step.querySelector('[data-field="step-output"]')).toBeNull()
    expect(step.textContent).not.toMatch(/private-|dingtalk_unknown|batchResult/)

    useLocale().setLocale('en')
    await nextTick()
    expect(step.textContent).toContain('Added to batch · Delivery unconfirmed · DingTalk receipt unconfirmed')
    expect(step.textContent).toContain('20 rows · 2 sent · 0 failed · 3 skipped · 1 unconfirmed')
  })

  it('keeps the retry label and avoids inventing a result when the batch is unavailable', async () => {
    useLocale().setLocale('en')
    const batchResult = { status: 'sealed', label: '等待重试', reason: 'internal_error', reasonText: '系统出错' }
    const client = makeMockClient({ logs: [{
      ...PASS_EXECUTION,
      steps: [
        { actionType: 'send_notification', status: 'success', output: { ...joined, batchResult } },
        { actionType: 'send_notification', status: 'success', output: joined },
      ],
    }] })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const item = await expandLog(mounted.container, PASS_EXECUTION.id)
    expect([...item.querySelectorAll('[data-field="step-reason"]')].map((node) => node.textContent))
      .toEqual(['Added to batch · Waiting to retry · System error', 'Added to batch'])
    expect(item.querySelector('[data-field="step-output"]')).toBeNull()
    expect(item.textContent).not.toContain(joined.batchId)
  })

  it('describes a simulation without implying the row joined a batch or exposing the plan', async () => {
    useLocale().setLocale('zh-CN')
    const client = makeMockClient({ logs: [{
      ...PASS_EXECUTION, triggeredBy: 'manual_test',
      steps: [{
        actionType: 'send_notification', status: 'success', simulated: true,
        output: { dryRun: true, dispatched: false, plan: { wouldMerge: true, mergeRows: { viewId: 'private-view' } } },
      }],
    }] })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const item = await expandLog(mounted.container, PASS_EXECUTION.id)
    expect(item.querySelector('[data-field="step-reason"]')?.textContent).toContain('模拟')
    expect(item.textContent).not.toMatch(/已加入批次|wouldMerge|private-view/)
    expect(item.querySelector('[data-field="step-output"]')).toBeNull()
  })
})

describe('MetaAutomationLogViewer — a run skipped because its trigger record is gone (F1)', () => {
  it('zh: the stats bar counts 已跳过, the run is badged 已跳过, and the step reads as a sentence, not the code', async () => {
    useLocale().setLocale('zh-CN')
    const client = makeMockClient({ logs: [GONE_EXECUTION], stats: GONE_STATS })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()

    const skippedStat = mounted.container.querySelector('[data-stat="skipped"]')
    expect(skippedStat?.querySelector('.meta-log-viewer__stat-label')?.textContent).toBe('已跳过')
    expect(skippedStat?.querySelector('[data-field="stat-skipped"]')?.textContent?.trim()).toBe('2')
    expect(mounted.container.querySelector('[data-log-id="exec-gone"] [data-status="skipped"]')?.textContent?.trim()).toBe('已跳过')
    expect(mounted.container.querySelector('[data-field="statusFilter"] option[value="skipped"]')?.textContent).toBe('已跳过')

    const item = await expandLog(mounted.container, 'exec-gone')
    expect(item.querySelector('[data-field="step-reason"]')?.textContent).toBe('触发记录已不存在，已跳过（未做任何修改）')
    const output = item.querySelector('[data-field="step-output"]')?.textContent ?? ''
    expect(output).toContain('rec_gone') // ids stay raw
    expect(item.textContent ?? '').not.toContain('target_record_missing')
    expect(item.querySelector('.meta-log-viewer__step .meta-log-viewer__badge--skipped')?.textContent).toBe('已跳过')
  })

  it('en: the same run reads in English', async () => {
    const client = makeMockClient({ logs: [GONE_EXECUTION], stats: GONE_STATS })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    expect(mounted.container.querySelector('[data-stat="skipped"] .meta-log-viewer__stat-label')?.textContent).toBe('Skipped')
    const item = await expandLog(mounted.container, 'exec-gone')
    expect(item.querySelector('[data-field="step-reason"]')?.textContent).toBe('The trigger record no longer exists; skipped (nothing was changed).')
    expect(item.textContent ?? '').not.toContain('target_record_missing')
  })

  it('zh: the update no-op and the approval writeback marker get their own sentences; an unknown reason stays raw', async () => {
    useLocale().setLocale('zh-CN')
    const client = makeMockClient({ logs: [NOOP_EXECUTION], stats: GONE_STATS })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const item = await expandLog(mounted.container, 'exec-noop')

    const reasons = [...item.querySelectorAll('[data-field="step-reason"]')].map((el) => el.textContent)
    expect(reasons).toEqual(['触发记录已不存在，未做任何修改', '审批结果未写回：触发记录已不存在（未做任何修改）'])
    const outputs = [...item.querySelectorAll('[data-field="step-output"]')].map((el) => el.textContent ?? '')
    expect(outputs).toHaveLength(3)
    expect(outputs[0]).toContain('fld_status')
    expect(outputs[0]).not.toContain('noop')
    expect(outputs[1]).toContain('ai_1')
    for (const text of outputs.slice(0, 2)) expect(text).not.toContain('target_record_missing')
    // Positive control: a reason this change does not recognise is rendered exactly as before.
    expect(outputs[2]).toContain('APPROVAL_FWB_WRITEBACK_ENABLED is OFF')
  })
})

// 客户反馈 2026-10-21 (a): a DingTalk person message that reached nobody was read as "success" in the field.
// The run log now says how many received it and why the rest did not — counts only, no user ids in the copy.
const NOBODY_REACHED_EXECUTION: AutomationExecution = {
  id: 'exec-nobody',
  ruleId: 'rule-1',
  status: 'skipped',
  triggeredBy: 'event',
  triggeredAt: '2026-10-21T10:00:00Z',
  duration: 9,
  steps: [
    {
      actionType: 'send_dingtalk_person_message',
      status: 'skipped',
      durationMs: 8,
      error: 'No DingTalk recipient was reached: 1 skipped (not linked: 1, inactive: 0, not found: 0) (DINGTALK_RECIPIENTS_UNREACHABLE)',
      output: {
        reason: 'dingtalk_recipients_unreachable',
        notifiedUsers: 0,
        skippedRecipientCount: 1,
        skippedUserIds: ['user_fake_nobody'],
        skippedReasonCounts: { notLinked: 1, inactive: 0, notFound: 0 },
      },
    },
  ],
}

describe('MetaAutomationLogViewer — DingTalk person message that reached nobody (customer feedback 2026-10-21)', () => {
  it('zh: the step reads 「0 人收到：1 人未绑定钉钉」 with the link hint; the error line carries no user id', async () => {
    useLocale().setLocale('zh-CN')
    const client = makeMockClient({ logs: [NOBODY_REACHED_EXECUTION], stats: GONE_STATS })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const item = await expandLog(mounted.container, 'exec-nobody')

    expect(item.querySelector('[data-field="step-reason"]')?.textContent)
      .toBe('0 人收到：1 人未绑定钉钉。成员需要先在目录中绑定钉钉账号，并用钉钉登录一次。')
    expect(item.querySelector('[data-field="step-error"]')?.textContent ?? '').not.toContain('user_fake_nobody')
    expect(item.textContent ?? '').not.toContain('dingtalk_recipients_unreachable')
    expect(item.querySelector('.meta-log-viewer__step .meta-log-viewer__badge--skipped')?.textContent).toBe('已跳过')
  })

  // 客户反馈 2026-10-21 item 1 follow-up: the zh log showed the raw English error line above the Chinese sentence.
  it('zh: only the Chinese sentence — no English error line, and no skipped user id anywhere in the step', async () => {
    useLocale().setLocale('zh-CN')
    const client = makeMockClient({ logs: [NOBODY_REACHED_EXECUTION], stats: GONE_STATS })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const item = await expandLog(mounted.container, 'exec-nobody')

    expect(item.querySelector('[data-field="step-reason"]')?.textContent).toContain('0 人收到：1 人未绑定钉钉')
    expect(item.querySelector('[data-field="step-error"]')).toBeNull()
    expect(item.textContent ?? '').not.toContain('No DingTalk recipient was reached')
    expect(item.textContent ?? '').not.toContain('user_fake_nobody')
  })

  it('en: the English error line stays (it is the en wording), still without any user id', async () => {
    useLocale().setLocale('en')
    const client = makeMockClient({ logs: [NOBODY_REACHED_EXECUTION], stats: GONE_STATS })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const item = await expandLog(mounted.container, 'exec-nobody')

    expect(item.querySelector('[data-field="step-error"]')?.textContent).toContain('No DingTalk recipient was reached')
    expect(item.querySelector('[data-field="step-reason"]')?.textContent).toContain('0 received: 1 not linked to DingTalk')
    expect(item.textContent ?? '').not.toContain('user_fake_nobody')
  })
})

// 客户反馈 2026-10-21 item 1 follow-up: executions written by earlier releases carry
// `DingTalk account not linked for users: <ids>` — the log never renders those ids.
const LEGACY_NOT_LINKED_EXECUTION: AutomationExecution = {
  id: 'exec-legacy',
  ruleId: 'rule-1',
  status: 'skipped',
  triggeredBy: 'event',
  triggeredAt: '2026-10-20T10:00:00Z',
  duration: 7,
  steps: [
    {
      actionType: 'send_dingtalk_person_message',
      status: 'skipped',
      durationMs: 6,
      error: 'DingTalk account not linked for users: user_fake_old_a, user_fake_old_b',
      output: {
        notifiedUsers: 0,
        skippedRecipientCount: 2,
        skippedUserIds: ['user_fake_old_a', 'user_fake_old_b'],
      },
    },
  ],
}

describe('MetaAutomationLogViewer — legacy DingTalk "not linked for users" error (customer feedback 2026-10-21 item 1)', () => {
  for (const [locale, sentence, countSentence] of [
    ['zh-CN', '有收件人未绑定钉钉（旧记录，未列出具体用户）。', '0 人收到：2 人未绑定钉钉或已停用'],
    ['en', 'Some recipients were not linked to DingTalk (older record; the users are not listed).', '0 received: 2 not linked to DingTalk or inactive'],
  ] as const) {
    it(`${locale}: renders a values-free sentence instead of the raw ids`, async () => {
      useLocale().setLocale(locale)
      const client = makeMockClient({ logs: [LEGACY_NOT_LINKED_EXECUTION], stats: GONE_STATS })
      mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
      await flushPromises()
      const item = await expandLog(mounted.container, 'exec-legacy')

      expect(item.querySelector('[data-field="step-error"]')?.textContent).toBe(sentence)
      expect(item.querySelector('[data-field="step-reason"]')?.textContent).toContain(countSentence)
      const text = item.textContent ?? ''
      expect(text).not.toContain('user_fake_old_a')
      expect(text).not.toContain('user_fake_old_b')
      expect(text).not.toContain('not linked for users')
    })
  }
})

// Delivery-result truthfulness: a send_email run whose transport only simulated (development) is recorded by the
// executor as a SKIPPED execution and step — never success — with `{ outcome: 'not_sent', reason, notificationStatus }`.
// The panel must badge it 已跳过 / skipped, render one sentence, and never show the raw tokens.
const SIMULATED_EXECUTION: AutomationExecution = {
  id: 'exec-simulated',
  ruleId: 'rule-1',
  status: 'skipped',
  triggeredBy: 'event',
  triggeredAt: '2026-11-06T10:00:00Z',
  duration: 5,
  steps: [
    {
      actionType: 'send_email',
      status: 'skipped',
      durationMs: 4,
      output: {
        outcome: 'not_sent',
        reason: 'email_transport_simulated',
        notificationId: 'email_fake_1',
        notificationStatus: 'simulated',
        recipientCount: 2,
      },
    },
  ],
}
const SIMULATED_STATS: AutomationStats = { total: 1, success: 0, failed: 0, skipped: 1, avgDuration: 5 }

describe('MetaAutomationLogViewer — a send_email run that only simulated (delivery-result truthfulness)', () => {
  it('zh: counted as 已跳过 (not 成功), badged 已跳过, one sentence, raw tokens absent', async () => {
    useLocale().setLocale('zh-CN')
    const client = makeMockClient({ logs: [SIMULATED_EXECUTION], stats: SIMULATED_STATS })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()

    expect(mounted.container.querySelector('[data-stat="skipped"] [data-field="stat-skipped"]')?.textContent?.trim()).toBe('1')
    expect(mounted.container.querySelector('.meta-log-viewer__stat-value--success')?.textContent?.trim()).toBe('0')
    expect(mounted.container.querySelector('[data-log-id="exec-simulated"] [data-status="skipped"]')?.textContent?.trim()).toBe('已跳过')

    const item = await expandLog(mounted.container, 'exec-simulated')
    expect(item.querySelector('.meta-log-viewer__step .meta-log-viewer__badge--skipped')?.textContent).toBe('已跳过')
    expect(item.querySelector('.meta-log-viewer__step .meta-log-viewer__badge--success')).toBeNull()
    expect(item.querySelector('[data-field="step-reason"]')?.textContent).toBe('邮件未发送：邮件通道处于模拟模式（开发环境），未实际投递。')
    const output = item.querySelector('[data-field="step-output"]')?.textContent ?? ''
    expect(output).toContain('email_fake_1') // ids stay raw
    expect(output).toContain('2')
    const text = item.textContent ?? ''
    for (const token of ['email_transport_simulated', 'not_sent', 'simulated', 'notificationStatus']) {
      expect(text, token).not.toContain(token)
    }
  })

  it('en: the same run reads in English, still without the raw tokens', async () => {
    const client = makeMockClient({ logs: [SIMULATED_EXECUTION], stats: SIMULATED_STATS })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client })
    await flushPromises()
    const item = await expandLog(mounted.container, 'exec-simulated')
    expect(item.querySelector('[data-field="step-reason"]')?.textContent).toBe('Email not sent: the email transport is in simulation mode (development); nothing was delivered.')
    expect(item.querySelector('.meta-log-viewer__step .meta-log-viewer__badge--skipped')?.textContent).toBe('skipped')
    const text = item.textContent ?? ''
    expect(text).not.toContain('email_transport_simulated')
    expect(text).not.toContain('not_sent')
  })
})


function conditionBranchExecution(id: string, output: unknown, error?: string): AutomationExecution {
  return {
    id,
    ruleId: 'rule-1',
    status: error ? 'failed' : 'success',
    triggeredBy: 'schedule',
    triggeredAt: '2026-12-25T01:00:00Z',
    duration: 8,
    steps: [{ actionType: 'condition_branch', status: error ? 'failed' : 'success', output, ...(error ? { error } : {}) }],
  }
}

const READ_OUTPUT = {
  outcome: 'completed',
  reason: 'ok',
  operation: { kind: 'read_source_config', configId: 'cfg_hidden' },
  counts: { rows: 2, columns: 3, bytes: 20 },
}

describe('MetaAutomationLogViewer — condition branch steps', () => {
  it('zh: shows the selected label and each nested step without raw output JSON', async () => {
    useLocale().setLocale('zh-CN')
    const execution = conditionBranchExecution('exec-branch', {
      matched: true,
      selectedBranchKey: 'few',
      selectedBranchLabel: '少量',
      branchSteps: [
        { actionType: 'call_connection', status: 'success', output: READ_OUTPUT },
        { actionType: 'transform_records', status: 'skipped', output: { outcome: 'skipped', reason: 'input_unresolved' } },
        { actionType: 'update_record', status: 'success', output: { privateValue: 'do-not-show' } },
      ],
    })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client: makeMockClient({ logs: [execution] }) })
    await flushPromises()
    const item = await expandLog(mounted.container, 'exec-branch')

    expect(item.querySelector('[data-field="step-reason"]')?.textContent).toBe('走分支「少量」。')
    const rows = [...item.querySelectorAll('[data-field="condition-branch-step"]')]
    expect(rows).toHaveLength(3)
    expect(rows[0].textContent).toContain('1.')
    expect(rows[0].textContent).toContain('读取外部连接')
    expect(rows[0].textContent).toContain('成功')
    expect(rows[0].textContent).toContain('读取完成：2 行，3 列')
    expect(rows[1].textContent).toContain('转换读到的数据')
    expect(rows[1].textContent).toContain('已跳过')
    expect(rows[1].textContent).toContain('没有执行：前面的步骤没有给出可用的编号')
    expect(item.querySelector('[data-field="step-output"]')).toBeNull()
    for (const token of ['{"matched"', 'selectedBranchKey', 'do-not-show', 'cfg_hidden']) {
      expect(item.textContent ?? '').not.toContain(token)
    }
  })

  it.each([
    [{ matched: false, selectedBranchKey: 'few', selectedBranchLabel: '少量' }, '没有条件符合，走默认分支「少量」。'],
    [{ matched: false, selectedBranchKey: 'few' }, '没有条件符合，走默认分支「few」。'],
    [{ matched: false, selectedBranchKey: null, branchSteps: [] }, '没有条件符合，没有执行任何分支。'],
  ])('zh: explains an old default branch or no branch: %j', async (output, sentence) => {
    useLocale().setLocale('zh-CN')
    const execution = conditionBranchExecution('exec-branch-old', output)
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client: makeMockClient({ logs: [execution] }) })
    await flushPromises()
    const item = await expandLog(mounted.container, 'exec-branch-old')
    expect(item.querySelector('[data-field="step-reason"]')?.textContent).toBe(sentence)
    expect(item.querySelector('[data-field="step-output"]')).toBeNull()
  })

  it('en: a failed nested read explains itself and suppresses the duplicate outer error', async () => {
    const execution = conditionBranchExecution('exec-branch-failed', {
      matched: true,
      selectedBranchKey: 'few',
      branchSteps: [{ actionType: 'call_connection', status: 'failed', output: { outcome: 'failed', reason: 'source_error' } }],
    }, 'failed(source_error)')
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client: makeMockClient({ logs: [execution] }) })
    await flushPromises()
    const item = await expandLog(mounted.container, 'exec-branch-failed')

    expect(item.querySelector('[data-field="step-reason"]')?.textContent).toBe('Took branch "few".')
    expect(item.querySelector('[data-field="condition-branch-step"]')?.textContent).toContain('Failed: the source returned an error')
    expect(item.querySelector('[data-field="step-error"]')).toBeNull()
    expect(item.textContent ?? '').not.toContain('failed(source_error)')
  })

  it.each([
    ['failed(source_error)', '执行失败：数据来源返回错误'],
    ['failed(vendor_specific)', 'failed(vendor_specific)'],
  ])('zh: a legacy outer error becomes readable only for a known reason: %s', async (error, sentence) => {
    useLocale().setLocale('zh-CN')
    const execution = conditionBranchExecution('exec-branch-legacy-error', { matched: true, selectedBranchKey: 'few' }, error)
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client: makeMockClient({ logs: [execution] }) })
    await flushPromises()
    const item = await expandLog(mounted.container, 'exec-branch-legacy-error')
    expect(item.querySelector('[data-field="step-error"]')?.textContent).toBe(sentence)
  })

  it('a busy connection is explained once, by the step that met it', async () => {
    const execution = conditionBranchExecution('exec-branch-busy', {
      matched: true,
      selectedBranchKey: 'few',
      branchSteps: [{ actionType: 'call_connection', status: 'failed', output: { outcome: 'skipped', reason: 'busy' } }],
    }, 'skipped(busy)')
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client: makeMockClient({ logs: [execution] }) })
    await flushPromises()
    const item = await expandLog(mounted.container, 'exec-branch-busy')
    expect(item.querySelector('[data-field="condition-branch-step-reason"]')?.textContent).toContain('the same connection is already being read')
    expect(item.querySelector('[data-field="step-error"]')).toBeNull()
    expect(item.textContent ?? '').not.toContain('skipped(busy)')
  })

  it('zh: the same branch name twice keeps the branch id, and a unique name does not', async () => {
    useLocale().setLocale('zh-CN')
    const execution = conditionBranchExecution('exec-branch-dup', {
      matched: true,
      selectedBranchKey: 'branch_2',
      selectedBranchLabel: '紧急',
    })
    const rule = {
      actions: [{
        type: 'condition_branch',
        config: {
          branches: [
            { key: 'branch_1', label: '紧急' },
            { key: 'branch_2', label: '紧急' },
          ],
        },
      }],
    }
    mounted = mount({
      visible: true,
      sheetId: 's',
      ruleId: 'rule-1',
      client: makeMockClient({ logs: [execution] }),
      rule,
    })
    await flushPromises()
    const item = await expandLog(mounted.container, 'exec-branch-dup')
    expect(item.querySelector('[data-field="step-reason"]')?.textContent).toBe('走分支「紧急（branch_2）」。')

    expect(conditionBranchStepView({
      matched: true,
      selectedBranchKey: 'branch_2',
      selectedBranchLabel: '紧急',
    }, true, [
      { key: 'branch_1', label: '普通' },
      { key: 'branch_2', label: '紧急' },
    ]).summary).toBe('走分支「紧急」。')
    expect(conditionBranchStepView({
      matched: true,
      selectedBranchKey: 'few',
      selectedBranchLabel: '少量',
    }, true).summary).toBe('走分支「少量」。')
  })

  it('masks an address typed as a branch label', () => {
    const { summary } = conditionBranchStepView({ matched: true, selectedBranchKey: 'few', selectedBranchLabel: 'someone@example.com' }, false)
    expect(summary).toContain('Took branch')
    expect(summary).not.toContain('someone@example.com')
    expect(conditionBranchStepView({ matched: true, selectedBranchKey: 'few', selectedBranchLabel: 'a\n```\nb' }, false).summary).toBe('Took branch "a ``` b".')
  })

  it('says nothing about a branch that never ran', async () => {
    useLocale().setLocale('zh-CN')
    const execution = conditionBranchExecution('exec-branch-skipped', undefined)
    execution.steps[0].status = 'skipped'
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client: makeMockClient({ logs: [execution] }) })
    await flushPromises()
    const item = await expandLog(mounted.container, 'exec-branch-skipped')
    expect(item.textContent).toContain('条件分支')
    expect(item.querySelector('[data-field="step-reason"]')).toBeNull()
  })

  it('malformed output and nested entries fall back safely without showing unknown content', async () => {
    for (const output of [null, 7, 'raw-secret', [], { matched: 'false' }, { selectedBranchKey: {} }]) {
      expect(conditionBranchStepView(output, true)).toEqual({ summary: '没有可显示的分支执行详情。', steps: [] })
    }
    const view = conditionBranchStepView({
      matched: true,
      selectedBranchKey: 'few',
      branchSteps: [null, {}, { actionType: 4, status: 'failed' }, { actionType: 'call_connection', status: 'failed', output: { outcome: 'failed', reason: 'source_error', privateValue: 'raw-secret' } }],
    }, true)
    expect(view.steps).toHaveLength(1)
    expect(view.steps[0].detail).toBe('执行失败：数据来源返回错误')

    const execution = conditionBranchExecution('exec-branch-malformed', { unexpected: 'raw-secret' })
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client: makeMockClient({ logs: [execution] }) })
    await flushPromises()
    const item = await expandLog(mounted.container, 'exec-branch-malformed')
    expect(item.querySelector('[data-field="step-reason"]')?.textContent).toBe('Branch execution details are unavailable.')
    expect(item.textContent ?? '').not.toContain('raw-secret')
  })
})

describe('MetaAutomationLogViewer — fixed trigger sources', () => {
  it('zh: localizes schedule but leaves a user id untouched', async () => {
    useLocale().setLocale('zh-CN')
    const scheduled = conditionBranchExecution('exec-schedule', { matched: false, selectedBranchKey: null })
    const byUser = { ...scheduled, id: 'exec-user', triggeredBy: 'user_123' }
    const inheritedName = { ...scheduled, id: 'exec-inherited', triggeredBy: 'constructor' }
    mounted = mount({ visible: true, sheetId: 's', ruleId: 'rule-1', client: makeMockClient({ logs: [scheduled, byUser, inheritedName] }) })
    await flushPromises()
    expect(mounted.container.querySelector('[data-log-id="exec-schedule"] [data-field="triggeredBy"]')?.textContent).toBe('定时')
    expect(mounted.container.querySelector('[data-log-id="exec-user"] [data-field="triggeredBy"]')?.textContent).toBe('user_123')
    expect(mounted.container.querySelector('[data-log-id="exec-inherited"] [data-field="triggeredBy"]')?.textContent).toBe('constructor')
  })
})
