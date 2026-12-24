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
    [stopped, '读取失败：数据来源返回错误（READ_SOURCE_PROBE_FAILED）', 'Read failed: the source returned an error (READ_SOURCE_PROBE_FAILED)'],
    [{ ...stopped, errorClass: `x ${SENTINEL}` }, '读取失败：数据来源返回错误', 'Read failed: the source returned an error'],
    [{ outcome: 'skipped', reason: SENTINEL }, '没有执行：原因不明', 'Not run: unknown reason'],
    [{ outcome: 'skipped', reason: 'constructor' }, '没有执行：原因不明', 'Not run: unknown reason'],
    [{ dryRun: true, dispatched: false, plan: {} }, '试运行：不会真正读取', 'Trial run: nothing is read'],
    [{ outcome: SENTINEL }, null, null],
    ['text', null, null],
  ])('%j', (output, zh, en) => {
    expect([callConnectionStepText(output, true), callConnectionStepText(output, false)]).toEqual([zh, en])
  })

  it('reads the error of a stopped run, and only that shape', () => {
    expect(callConnectionErrorText('skipped(system_inactive)', true)).toBe('没有执行：连接已停用')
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
    expect(texts('step-reason')).toEqual(['读取完成：12 行，3 列', '读取失败：数据来源返回错误（READ_SOURCE_PROBE_FAILED）'])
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
    expect(texts('step-reason')).toEqual(['读取完成：12 行，3 列', '读取失败：数据来源返回错误（READ_SOURCE_PROBE_FAILED）'])
    expect([...texts('step-output'), ...texts('step-error')]).toEqual([])
    expect(root.textContent).not.toContain(SENTINEL)
    if (withSnapshot) expect(texts('rule-snapshot')[0]).toContain('kept')
  })

  it('the support packet: the same sentences in English', () => {
    const packet = buildAutomationLogSupportPacket(execution, '2026-12-23T00:00:00Z')
    expect(packet.execution.errorSummary).toBe('Read failed: the source returned an error')
    expect(packet.execution.steps.map(({ outputSummary, errorSummary }) => [outputSummary, errorSummary])).toEqual([
      ['Read finished: 12 rows, 3 columns', undefined],
      ['Read failed: the source returned an error (READ_SOURCE_PROBE_FAILED)', 'Read failed: the source returned an error'],
    ])
    expect(JSON.stringify(packet)).not.toContain(SENTINEL)
  })
})
