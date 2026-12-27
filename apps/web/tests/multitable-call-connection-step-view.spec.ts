/**
 * iPaaS S3-b2 — a `call_connection` step reads as one sentence in the run log, the runs page and the support packet
 * (ADR adr-ipaas-steps-s1-s4-20261116 §4.8, §5.7). The ids and codes below are sentinels: none may be shown.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App, type Component } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import { callConnectionErrorText, callConnectionStepText } from '../src/multitable/callConnectionStepView'
import MetaAutomationLogViewer from '../src/multitable/components/MetaAutomationLogViewer.vue'
import type { AutomationExecution } from '../src/multitable/types'
import { buildAutomationLogSupportPacket } from '../src/multitable/utils/automation-log-support-packet'
import AutomationExecutionsView from '../src/views/AutomationExecutionsView.vue'

vi.mock('../src/composables/useAuth', () => ({ useAuth: () => ({ hasAdminAccess: () => true }) }))

const SENTINEL = 'sentinel-zz'
const done = {
  outcome: 'completed', reason: 'ok', operation: { kind: 'read_source_config', configId: `cfg-${SENTINEL}` },
  counts: { rows: 12, columns: 3, bytes: 4567 }, capReached: false, complete: true, durationMs: 8,
}
const stopped = { ...done, outcome: 'failed', reason: 'source_error', errorClass: 'READ_SOURCE_PROBE_FAILED', counts: { rows: 0, columns: 0, bytes: 0 }, complete: false }
const execution: AutomationExecution = {
  id: 'exec-cc', ruleId: 'rule-cc', status: 'failed', triggeredBy: 'schedule', triggeredAt: '2026-12-23T00:00:00Z', duration: 20,
  error: 'failed(source_error)',
  steps: [
    { actionType: 'call_connection', status: 'success', durationMs: 8, output: done },
    { actionType: 'call_connection', status: 'failed', durationMs: 8, output: stopped, error: 'failed(source_error)' },
  ],
}

let app: App | null = null
let root: HTMLElement
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}
async function open(component: Component, props: Record<string, unknown>, row: string) {
  root = document.body.appendChild(document.createElement('div'))
  app = createApp({ render: () => h(component, props) })
  app.mount(root)
  await settle()
  ;(root.querySelector(row) as HTMLElement).click()
  await settle()
}
const texts = (field: string) => [...root.querySelectorAll(`[data-field="${field}"]`)].map((el) => el.textContent?.trim())

beforeEach(() => { useLocale().setLocale('zh-CN') })
afterEach(() => { app?.unmount(); root?.remove(); app = null; useLocale().setLocale('en') })

describe('the sentence', () => {
  it.each([
    [done, '读取完成：12 行，3 列', 'Read finished: 12 rows, 3 columns'],
    [{ ...done, counts: { rows: SENTINEL } }, '读取完成', 'Read finished'],
    [stopped, '执行失败：数据来源返回错误（READ_SOURCE_PROBE_FAILED）', 'Failed: the source returned an error (READ_SOURCE_PROBE_FAILED)'],
    [{ ...stopped, errorClass: `x ${SENTINEL}` }, '执行失败：数据来源返回错误', 'Failed: the source returned an error'],
    [{ ...stopped, errorClass: 'CONNECTION_CALL_COLUMN_MISSING' }, '执行失败：来源里找不到选用的列，可能改过名，请重新设置这个读取', 'Failed: a chosen column is no longer in the source; it may have been renamed, so set the read up again'],
    [{ ...stopped, errorClass: 'READ_SOURCE_PROBE_SHAPE_MISMATCH' }, '执行失败：按编号查到了不止一条数据。请在读取设置里换一个能唯一确定一条的编号列。', 'Failed: The ID matched more than one record. In the read settings, choose an ID column that identifies one record.'],
    [{ ...stopped, errorClass: 'READ_SOURCE_PROBE_AUTH_FAILED' }, '执行失败：数据库拒绝了登录。请检查这个连接的账号和密码。', "Failed: The database refused the login. Check this connection's account and password."],
    [{ ...stopped, errorClass: 'READ_SOURCE_PROBE_NETWORK_FAILED' }, '执行失败：连不上数据库。请检查数据库是否开着、网络是否通。', 'Failed: The database could not be reached. Check that it is running and that the network is open.'],
    [{ ...stopped, errorClass: undefined, reason: 'row_cap_reached' }, '执行失败：数据太多，超过一次读取的上限。请换成更小的视图，或改成按编号查一条。', 'Failed: too many rows for one read. Use a smaller view, or find one record by ID.'],
    [{ ...stopped, errorClass: undefined, reason: 'output_too_large' }, '执行失败：结果太大。请少选几列，或换一个更小的视图。', 'Failed: the result is too large. Select fewer columns or use a smaller view.'],
    [{ outcome: 'skipped', reason: SENTINEL }, '没有执行：原因不明', 'Not run: unknown reason'],
    [{ outcome: 'skipped', reason: 'constructor' }, '没有执行：原因不明', 'Not run: unknown reason'],
    [{ dryRun: true, dispatched: false, plan: {} }, '试运行：不会真正读取', 'Trial run: nothing is read'],
    [{ outcome: SENTINEL }, null, null],
    [{ ...done, operation: undefined }, '转换完成：12 行，3 列', 'Conversion finished: 12 rows, 3 columns'],
    [{ ...stopped, operation: undefined, errorClass: undefined, reason: 'transform_failed' }, '执行失败：有一行没能转换', 'Failed: a row could not be converted'],
    [{ dryRun: true, dispatched: false, plan: { targetFields: ['x'] } }, '试运行：不会真正转换', 'Trial run: nothing is converted'],
    ['text', null, null],
  ])('%j', (output, zh, en) => {
    expect([callConnectionStepText(output, true), callConnectionStepText(output, false)]).toEqual([zh, en])
  })

  it('reads the error of a stopped run, and only that shape', () => {
    expect(callConnectionErrorText('skipped(system_inactive)', true)).toBe('没有执行：连接已停用')
    expect(callConnectionErrorText('failed(row_cap_reached)', true)).toBe('执行失败：数据太多，超过一次读取的上限。请换成更小的视图，或改成按编号查一条。')
    expect(callConnectionErrorText('failed(row_cap_reached)', false)).toBe('Failed: too many rows for one read. Use a smaller view, or find one record by ID.')
    for (const other of ['skipped(nothing_known)', 'skipped(system_inactive) more', 'boom', undefined]) expect(callConnectionErrorText(other, true)).toBeNull()
  })
})

describe('where it is shown', () => {
  it('the rule\'s run log: the sentence, no output, no code line', async () => {
    const client = {
      getAutomationLogs: async () => [execution],
      getAutomationStats: async () => ({ total: 1, success: 0, failed: 1, skipped: 0, avgDuration: 20 }),
    }
    await open(MetaAutomationLogViewer, { visible: true, sheetId: 's', ruleId: 'rule-cc', client }, '[data-log-id="exec-cc"]')
    expect(texts('step-reason')).toEqual(['读取完成：12 行，3 列', '执行失败：数据来源返回错误（READ_SOURCE_PROBE_FAILED）'])
    expect([...texts('step-output'), ...texts('step-error')]).toEqual([])
    expect(root.textContent).not.toContain(SENTINEL)
  })

  it.each([[true], [false]])('the runs page: the same, with the binding masked (rule snapshot present: %s)', async (withSnapshot) => {
    const binding = { principalId: `u-${SENTINEL}`, tenantId: `t-${SENTINEL}` }
    const action = { type: 'call_connection', config: { inputs: { key: 'kept' }, binding } }
    const run = {
      id: 'axe_1', ruleId: 'rule-cc', sheetId: 's', status: 'failed', statusLegacy: 'failed', triggeredBy: 'schedule',
      triggeredAt: '2026-12-23T00:00:00Z', finishedAt: '2026-12-23T00:00:01Z', duration: 20, error: null, schemaVersion: 1,
      ruleSnapshot: withSnapshot ? { id: 'rule-cc', actions: [action, action] } : null,
      steps: [
        { id: '0', executionId: 'axe_1', stepKey: '0', status: 'resolved', upstreamJobId: null, result: done },
        { id: '1', executionId: 'axe_1', stepKey: '1', status: 'failed', upstreamJobId: '0', result: stopped, error: 'failed(source_error)' },
      ],
    }
    await open(AutomationExecutionsView, { client: { listAutomationRuns: async () => [run], getAutomationRun: async () => run } }, '[data-run-id="axe_1"]')
    expect(texts('step-reason')).toEqual(['读取完成：12 行，3 列', '执行失败：数据来源返回错误（READ_SOURCE_PROBE_FAILED）'])
    expect([...texts('step-output'), ...texts('step-error')]).toEqual([])
    expect(root.textContent).not.toContain(SENTINEL)
    if (withSnapshot) expect(texts('rule-snapshot')[0]).toContain('kept')
  })

  it('a transform reads the same way in all three', async () => {
    const { operation: _operation, ...converted } = done
    const steps = [{ actionType: 'transform_records' as never, status: 'success' as const, durationMs: 1, output: { ...converted, extra: SENTINEL } }]
    const client = { getAutomationLogs: async () => [{ ...execution, status: 'success', error: undefined, steps }], getAutomationStats: async () => ({ total: 1, success: 1, failed: 0, skipped: 0, avgDuration: 1 }) }
    await open(MetaAutomationLogViewer, { visible: true, sheetId: 's', ruleId: 'rule-cc', client }, '[data-log-id="exec-cc"]')
    expect(texts('step-reason')).toEqual(['转换完成：12 行，3 列'])
    expect(root.textContent).not.toContain(SENTINEL)
    app?.unmount(); root.remove()

    const run = {
      id: 'axe_2', ruleId: 'rule-cc', sheetId: 's', status: 'success', statusLegacy: 'success', triggeredBy: 'schedule', triggeredAt: '2026-12-23T00:00:00Z',
      finishedAt: '2026-12-23T00:00:01Z', duration: 1, error: null, schemaVersion: 1, ruleSnapshot: null,
      steps: [{ id: '0', executionId: 'axe_2', stepKey: '0', status: 'resolved', upstreamJobId: null, result: steps[0].output }],
    }
    await open(AutomationExecutionsView, { client: { listAutomationRuns: async () => [run], getAutomationRun: async () => run } }, '[data-run-id="axe_2"]')
    expect(texts('step-reason')).toEqual(['转换完成：12 行，3 列'])
    expect(root.textContent).not.toContain(SENTINEL)
    expect(buildAutomationLogSupportPacket({ ...execution, steps }, '2026-12-23T00:00:00Z').execution.steps[0].outputSummary).toBe('Conversion finished: 12 rows, 3 columns')
  })

  it('the support packet: the same sentences in English', () => {
    const packet = buildAutomationLogSupportPacket(execution, '2026-12-23T00:00:00Z')
    expect(packet.execution.errorSummary).toBe('Failed: the source returned an error')
    expect(packet.execution.steps.map(({ outputSummary, errorSummary }) => [outputSummary, errorSummary])).toEqual([
      ['Read finished: 12 rows, 3 columns', undefined],
      ['Failed: the source returned an error (READ_SOURCE_PROBE_FAILED)', 'Failed: the source returned an error'],
    ])
    expect(JSON.stringify(packet)).not.toContain(SENTINEL)
  })
})
