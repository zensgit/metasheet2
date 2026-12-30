/**
 * Integration assistant stage 1d (register R-99 ③; plan integration-assistant-n8n-plan-20261119.md §7):
 *
 *   A. 「最近执行」 in the 1a flow view — the rule's recent runs through the run log's own client call
 *      (getAutomationLogs; no new endpoint): time (business timezone), status, triggeredBy, step counts;
 *      loading / error / empty states; picking a run overlays a per-step STATUS on the top-level cards only when
 *      result i ↔ card `${i}` holds (same count, same type at every position); otherwise it says the rule may
 *      have changed. Values-free: no step output / step error / execution error text is ever rendered.
 *   B. Templates A 「备料 BOM 每日拉取」 and B 「拉取失败告警」, plus 「按编号查询并填入」,
 *      「定时查询，有数据就通知」 and 「到期提醒」 — open only while every feature the template names is on
 *      (otherwise listed locked, and the reason names what is missing; a template with no feature is always
 *      open). A template opens a NEW draft in the advanced editor and never saves; template → save ≡ the same
 *      rule built by hand in the Form (deep-equal + JSON.stringify-equal) for A, B, and the two connection
 *      templates.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive } from 'vue'
import ElementPlus from 'element-plus'
import { installElearningAutomation } from '../src/plugins/elearningAutomation'
import mainSource from '../src/main.ts?raw'

import MetaAutomationFlowView from '../src/multitable/components/MetaAutomationFlowView.vue'
import MetaAutomationManager from '../src/multitable/components/MetaAutomationManager.vue'
import MetaAutomationRuleEditor from '../src/multitable/components/MetaAutomationRuleEditor.vue'
import { MultitableApiClient } from '../src/multitable/api/client'
import {
  FLOW_HISTORY_LIMIT,
  flowHistoryRow,
  flowHistoryStepCounts,
  matchExecutionToFlow,
} from '../src/multitable/automationFlowHistory'
import {
  AUTOMATION_RECIPES,
  AUTOMATION_RULE_TEMPLATES,
  automationRuleTemplateOffers,
  automationTemplateLockedReason,
  buildAutomationTemplateSeed,
  type AutomationRuleTemplate,
} from '../src/multitable/automationRecipes'
import { formatBusinessTimestamp } from '../src/multitable/utils/business-timezone'
import { automationLabel } from '../src/multitable/utils/meta-automation-labels'
import { useLocale } from '../src/composables/useLocale'
import * as api from '../src/utils/api'
import type { AutomationExecution, AutomationRule } from '../src/multitable/types'
import { epSelectValue, epSetSelect } from './helpers/epControls'

const flags: Record<string, boolean> = {}
vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({ hasFeature: (feature: string) => flags[feature] === true }),
}))

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))

const listReads = vi.hoisted(() => vi.fn(async () => [] as unknown[]))
const listSystems = vi.hoisted(() => vi.fn(async () => [] as unknown[]))

vi.mock('../src/services/integration/readSourceConfigs', async () => {
  const actual = await vi.importActual<typeof import('../src/services/integration/readSourceConfigs')>(
    '../src/services/integration/readSourceConfigs',
  )
  return {
    ...actual,
    listReadSourceConfigs: async (...args: unknown[]) => (await listReads(...args) as unknown[]).flatMap((row) => actual.normalizeReadSourceConfigRow(row) ?? []),
  }
})

vi.mock('../src/services/integration/workbench', async () => {
  const actual = await vi.importActual<typeof import('../src/services/integration/workbench')>(
    '../src/services/integration/workbench',
  )
  return { ...actual, listAutomationConnections: listSystems }
})

const TIMEOUT_MS = 30_000
const OUTPUT_MARKER = 'OUTPUT_MARKER_1d_values'
const STEP_ERROR_MARKER = 'STEP_ERROR_MARKER_1d'
const EXEC_ERROR_MARKER = 'EXEC_ERROR_MARKER_1d'

function flushPromises() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => nextTick())
}

const fields = [
  { id: 'fld_1', name: 'Status', type: 'select' },
  { id: 'fld_2', name: 'Name', type: 'string' },
]

function rule(overrides: Partial<AutomationRule> = {}): AutomationRule {
  return {
    id: 'rule_1',
    sheetId: 'sheet_1',
    name: 'Flow rule',
    triggerType: 'record.created',
    triggerConfig: {},
    actionType: 'update_record',
    actionConfig: {},
    enabled: true,
    actions: [
      { type: 'update_record', config: { fields: { fld_1: 'Done' } } },
      { type: 'send_notification', config: { userIds: ['u1'], message: 'hi' } },
    ],
    ...overrides,
  }
}

function execution(overrides: Partial<AutomationExecution> = {}): AutomationExecution {
  return {
    id: 'exec_1',
    ruleId: 'rule_1',
    status: 'failed',
    triggeredBy: 'scheduler',
    triggeredAt: '2026-11-20T01:02:03.000Z',
    duration: 40,
    error: EXEC_ERROR_MARKER,
    steps: [
      { actionType: 'update_record', status: 'success', output: { written: OUTPUT_MARKER }, durationMs: 12 },
      { actionType: 'send_notification', status: 'failed', error: STEP_ERROR_MARKER, output: { detail: OUTPUT_MARKER } },
    ],
    ...overrides,
  }
}

const mountedApps: Array<{ unmount: () => void }> = []

function mountFlowView(props: Record<string, unknown>) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const state = reactive({ visible: true, rule: rule(), fields, sheetId: 'sheet_1', ...props })
  const app = createApp({ render: () => h(MetaAutomationFlowView, state) })
  app.mount(container)
  mountedApps.push(app)
  return { container, state }
}

function logsClient(impl: () => Promise<AutomationExecution[]>) {
  return { getAutomationLogs: vi.fn(impl) }
}

const q = (root: ParentNode, selector: string) => root.querySelector(selector) as HTMLElement | null
const history = (c: ParentNode) => q(c, '[data-flow-history="true"]')
const runButton = (c: ParentNode, id: string) => q(c, `[data-flow-history-run="${id}"]`) as HTMLButtonElement | null
const cardRunStatuses = (c: ParentNode) => Array.from(c.querySelectorAll('[data-flow-step="true"]'))
  .map((el) => el.getAttribute('data-step-run-status'))

async function click(el: HTMLElement | null) {
  expect(el, 'element to click').not.toBeNull()
  el!.click()
  await flushPromises()
}

function resetFlags() {
  for (const key of Object.keys(flags)) delete flags[key]
}

beforeEach(() => {
  useLocale().setLocale('en')
  resetFlags()
  listReads.mockReset()
  listReads.mockResolvedValue([])
  listSystems.mockReset()
  listSystems.mockResolvedValue([])
})

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount()
  document.body.innerHTML = ''
  useLocale().setLocale('en')
  resetFlags()
})

// ── A. Execution history ──────────────────────────────────────────────────────────────────────────────

describe('automationFlowHistory (pure)', () => {
  it('matches result i to top-level card `${i}` when count and every type line up', () => {
    const overlay = matchExecutionToFlow(rule(), execution())
    expect(overlay).toEqual({ kind: 'matched', byStepKey: { 0: 'success', 1: 'failed' } })
  })

  it('a simulated step that succeeded shows as simulated; a skipped tail stays skipped', () => {
    const overlay = matchExecutionToFlow(rule(), execution({
      steps: [
        { actionType: 'update_record', status: 'success', simulated: true },
        { actionType: 'send_notification', status: 'skipped', durationMs: 0 },
      ],
    }))
    expect(overlay).toEqual({ kind: 'matched', byStepKey: { 0: 'simulated', 1: 'skipped' } })
  })

  it('a different step count or a different type at any position is "rule changed" — never a partial overlay', () => {
    expect(matchExecutionToFlow(rule(), execution({ steps: [{ actionType: 'update_record', status: 'success' }] })).kind).toBe('rule_changed')
    expect(matchExecutionToFlow(rule(), execution({
      steps: [
        { actionType: 'update_record', status: 'success' },
        { actionType: 'send_email', status: 'success' },
      ],
    })).kind).toBe('rule_changed')
    expect(matchExecutionToFlow(rule({ actions: [{ type: 'update_record', config: {} }] }), execution()).kind).toBe('rule_changed')
  })

  it('a run with no step results (e.g. conditions not met) is "no steps"', () => {
    expect(matchExecutionToFlow(rule(), execution({ steps: [] }))).toEqual({ kind: 'no_steps' })
    expect(matchExecutionToFlow(rule(), execution({ steps: undefined }))).toEqual({ kind: 'no_steps' })
  })

  it('the legacy single-action rule matches on its one card', () => {
    const legacy = rule({ actions: undefined, actionType: 'send_notification', actionConfig: { userIds: ['u'] } })
    expect(matchExecutionToFlow(legacy, execution({ steps: [{ actionType: 'send_notification', status: 'success' }] })))
      .toEqual({ kind: 'matched', byStepKey: { 0: 'success' } })
  })

  it('a row carries time / status / triggeredBy / counts only — no output, no error', () => {
    const row = flowHistoryRow(execution())
    expect(row).toEqual({
      id: 'exec_1',
      time: formatBusinessTimestamp('2026-11-20T01:02:03.000Z', { precision: 'second' }),
      status: 'failed',
      triggeredBy: 'scheduler',
      counts: { total: 2, success: 1, failed: 1, skipped: 0, simulated: 0 },
    })
    expect(JSON.stringify(row)).not.toContain(OUTPUT_MARKER)
    expect(JSON.stringify(row)).not.toContain('ERROR_MARKER')
    expect(flowHistoryStepCounts({ steps: [] })).toEqual({ total: 0, success: 0, failed: 0, skipped: 0, simulated: 0 })
  })
})

describe('flow view 「最近执行」', () => {
  it('reads through getAutomationLogs(sheetId, ruleId, limit) and lists time, status, source and step counts', async () => {
    const client = logsClient(async () => [
      execution(),
      execution({ id: 'exec_2', status: 'success', triggeredBy: 'manual', steps: [
        { actionType: 'update_record', status: 'success', simulated: true },
        { actionType: 'send_notification', status: 'success', simulated: true },
      ] }),
    ])
    const { container } = mountFlowView({ client })
    await flushPromises()

    expect(client.getAutomationLogs).toHaveBeenCalledTimes(1)
    expect(client.getAutomationLogs).toHaveBeenCalledWith('sheet_1', 'rule_1', FLOW_HISTORY_LIMIT)
    const section = history(container)!
    expect(section.textContent).toContain('Recent runs')
    const first = runButton(section, 'exec_1')!
    expect(q(first, '[data-flow-history-time]')?.textContent).toBe(formatBusinessTimestamp('2026-11-20T01:02:03.000Z', { precision: 'second' }))
    expect(q(first, '[data-flow-history-status]')?.textContent).toBe('failed')
    expect(q(first, '[data-flow-history-by]')?.textContent).toBe('Source: scheduler')
    expect(q(first, '[data-flow-history-counts]')?.textContent).toBe('2 steps · succeeded 1 · failed 1')
    expect(q(runButton(section, 'exec_2')!, '[data-flow-history-counts]')?.textContent).toBe('2 steps · simulated 2')
    expect(q(section, '[data-flow-history-count]')?.textContent).toBe('2')
    // read-only: nothing to retry / rerun / test from here
    expect(section.querySelectorAll('input, textarea, select').length).toBe(0)
  })

  it('zh: business-timezone time and localized labels', async () => {
    useLocale().setLocale('zh-CN')
    const { container } = mountFlowView({ client: logsClient(async () => [execution()]) })
    await flushPromises()
    const section = history(container)!
    expect(section.textContent).toContain('最近执行')
    expect(q(section, '[data-flow-history-status]')?.textContent).toBe('失败')
    expect(q(section, '[data-flow-history-counts]')?.textContent).toBe('2 步 · 成功 1 · 失败 1')
  })

  it('loading → rows; the loading line shows while the call is pending', async () => {
    let resolve!: (value: AutomationExecution[]) => void
    const client = logsClient(() => new Promise<AutomationExecution[]>((r) => { resolve = r }))
    const { container } = mountFlowView({ client })
    await flushPromises()
    expect(q(container, '[data-flow-history-loading]')?.textContent).toBe('Loading runs…')
    expect(q(container, '[data-flow-history-run]')).toBeNull()
    resolve([execution()])
    await flushPromises()
    expect(q(container, '[data-flow-history-loading]')).toBeNull()
    expect(runButton(container, 'exec_1')).not.toBeNull()
  })

  it('empty: says the rule has not run yet', async () => {
    const { container } = mountFlowView({ client: logsClient(async () => []) })
    await flushPromises()
    expect(q(container, '[data-flow-history-empty]')?.textContent).toBe('This rule has not run yet.')
    expect(q(container, '[data-flow-history-count]')).toBeNull()
  })

  it('error: a fixed sentence (never the failure text) and a retry that calls again', async () => {
    let fail = true
    const client = logsClient(async () => {
      if (fail) throw new Error('db host 10.0.0.1 password=hunter2')
      return [execution()]
    })
    const { container } = mountFlowView({ client })
    await flushPromises()
    const err = q(container, '[data-flow-history-error]')!
    expect(err.getAttribute('role')).toBe('alert')
    expect(err.textContent).toContain('Could not load the runs.')
    expect(container.textContent).not.toContain('hunter2')
    expect(container.textContent).not.toContain('10.0.0.1')
    fail = false
    await click(q(err, '[data-flow-history-retry]'))
    expect(client.getAutomationLogs).toHaveBeenCalledTimes(2)
    expect(q(container, '[data-flow-history-error]')).toBeNull()
    expect(runButton(container, 'exec_1')).not.toBeNull()
  })

  it('no client or no sheet: the section is not shown and nothing is fetched', async () => {
    const client = logsClient(async () => [])
    const a = mountFlowView({ client: undefined })
    const b = mountFlowView({ client, sheetId: '' })
    await flushPromises()
    expect(history(a.container)).toBeNull()
    expect(history(b.container)).toBeNull()
    expect(client.getAutomationLogs).not.toHaveBeenCalled()
    // the 1a flow itself still renders
    expect(a.container.querySelectorAll('[data-flow-step="true"]').length).toBe(2)
  })

  it('picking a matching run overlays each top-level card with its step status; picking it again clears', async () => {
    const { container } = mountFlowView({ client: logsClient(async () => [execution()]) })
    await flushPromises()
    expect(cardRunStatuses(container)).toEqual([null, null])

    await click(runButton(container, 'exec_1'))
    expect(runButton(container, 'exec_1')!.getAttribute('aria-pressed')).toBe('true')
    expect(cardRunStatuses(container)).toEqual(['success', 'failed'])
    const badges = Array.from(container.querySelectorAll('[data-flow-step-run]')).map((el) => el.textContent)
    expect(badges).toEqual(['succeeded', 'failed'])
    expect(q(container, '[data-flow-history-overlay]')?.getAttribute('data-flow-history-overlay')).toBe('matched')

    await click(runButton(container, 'exec_1'))
    expect(cardRunStatuses(container)).toEqual([null, null])
    expect(q(container, '[data-flow-history-overlay]')).toBeNull()

    await click(runButton(container, 'exec_1'))
    await click(q(container, '[data-flow-history-clear]'))
    expect(cardRunStatuses(container)).toEqual([null, null])
  })

  it('a run that no longer lines up with the rule says so and overlays NOTHING', async () => {
    const { container } = mountFlowView({
      client: logsClient(async () => [execution({ steps: [{ actionType: 'update_record', status: 'success' }] })]),
    })
    await flushPromises()
    await click(runButton(container, 'exec_1'))
    const note = q(container, '[data-flow-history-overlay]')!
    expect(note.getAttribute('data-flow-history-overlay')).toBe('rule_changed')
    expect(note.textContent).toContain('The rule may have changed since this run')
    expect(cardRunStatuses(container)).toEqual([null, null])
    expect(container.querySelectorAll('[data-flow-step-run]').length).toBe(0)
  })

  it('zh: the mismatch reads 规则可能已改动…无法逐步对应; a step-less run reads 没有逐步记录', async () => {
    useLocale().setLocale('zh-CN')
    const { container } = mountFlowView({
      client: logsClient(async () => [
        execution({ steps: [{ actionType: 'send_email', status: 'success' }, { actionType: 'send_notification', status: 'success' }] }),
        execution({ id: 'exec_2', status: 'skipped', steps: [] }),
      ]),
    })
    await flushPromises()
    await click(runButton(container, 'exec_1'))
    expect(q(container, '[data-flow-history-overlay]')?.textContent).toContain('规则可能已改动（步骤数或类型与这次执行对不上），无法逐步对应。')
    await click(runButton(container, 'exec_2'))
    expect(q(container, '[data-flow-history-overlay]')?.getAttribute('data-flow-history-overlay')).toBe('no_steps')
    expect(q(container, '[data-flow-history-overlay]')?.textContent).toContain('没有逐步记录')
    expect(cardRunStatuses(container)).toEqual([null, null])
  })

  it('values-free: no step output, step error or execution error text reaches the page, before or after picking', async () => {
    const { container } = mountFlowView({ client: logsClient(async () => [execution()]) })
    await flushPromises()
    const check = () => {
      const text = document.body.textContent ?? ''
      expect(text).not.toContain(OUTPUT_MARKER)
      expect(text).not.toContain(STEP_ERROR_MARKER)
      expect(text).not.toContain(EXEC_ERROR_MARKER)
      expect(document.body.innerHTML).not.toContain(OUTPUT_MARKER)
    }
    check()
    await click(runButton(container, 'exec_1'))
    check()
  })

  it('switching to another rule reloads for that rule and drops the previous overlay', async () => {
    const client = logsClient(async () => [execution()])
    const { container, state } = mountFlowView({ client })
    await flushPromises()
    await click(runButton(container, 'exec_1'))
    expect(cardRunStatuses(container)).toEqual(['success', 'failed'])
    state.rule = rule({ id: 'rule_2' })
    await flushPromises()
    expect(client.getAutomationLogs).toHaveBeenLastCalledWith('sheet_1', 'rule_2', FLOW_HISTORY_LIMIT)
    expect(cardRunStatuses(container)).toEqual([null, null])
  })
})

// ── Manager wiring (real MultitableApiClient over a fetch stub) ───────────────────────────────────────────

function managerClient(rules: AutomationRule[], logs: AutomationExecution[]) {
  const calls: Array<{ method: string; url: string }> = []
  const ok = (body: unknown) => new Response(JSON.stringify({ ok: true, data: body }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    calls.push({ method, url })
    if (method === 'GET' && url.includes('/logs')) return ok({ executions: logs })
    if (method === 'GET' && url.endsWith('/stats')) return ok({ total: 0, success: 0, failed: 0, skipped: 0, avgDuration: 0 })
    if (method === 'GET' && url.includes('/automations')) return ok({ rules })
    return ok({})
  })
  const client = new MultitableApiClient({ fetchFn })
  client.listFormShareCandidates = vi.fn(async () => ({ items: [], total: 0, limit: 8, query: '' }))
  return { client, calls }
}

function mountManager(props: Record<string, unknown>, installTraining = true) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({ render: () => h(MetaAutomationManager, { visible: true, sheetId: 'sheet_1', fields, views: [], ...props }) })
  app.use(ElementPlus)
  if (installTraining) app.use(installElearningAutomation)
  app.mount(container)
  mountedApps.push(app)
  return { container }
}

describe('manager → flow view → 最近执行', () => {
  it('the flow view opened from a rule card reads that rule\'s runs through the manager\'s client (the run-log route)', async () => {
    const { client, calls } = managerClient([rule()], [execution()])
    const { container } = mountManager({ client })
    await flushPromises()
    await click(q(container, '[data-automation-flow-view-open="true"]'))
    await flushPromises()
    const view = q(document, '[data-automation-flow-view]')!
    expect(runButton(view, 'exec_1')).not.toBeNull()
    const logCalls = calls.filter((c) => c.url.includes('/automations/rule_1/logs'))
    expect(logCalls.length).toBeGreaterThanOrEqual(1)
    expect(logCalls.every((c) => c.method === 'GET')).toBe(true)
    expect(calls.some((c) => c.url.includes(`/automations/rule_1/logs?limit=${FLOW_HISTORY_LIMIT}`))).toBe(true)
    // read-only: opening the history and picking a run writes nothing
    await click(runButton(view, 'exec_1'))
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([])
  }, TIMEOUT_MS)
})

// ── B. Templates A / B ───────────────────────────────────────────────────────────────────────────────────

const LOOKUP_FEATURES = ['integrationAutomationCallConnection', 'automationStepOutputs', 'integrationAutomationRowWriteBack'] as const
const SCHEDULED_FEATURES = [
  'integrationAutomationCallConnection',
  'automationStepOutputs',
  'integrationAutomationCallConnectionSchedule',
  'integrationAutomationStepConditions',
] as const

function ruleTemplate(key: string): AutomationRuleTemplate {
  const found = AUTOMATION_RULE_TEMPLATES.find((item) => item.key === key)
  if (!found) throw new Error(key)
  return found
}

describe('rule templates (pure)', () => {
  it('lists every template with the features it needs, and opens only when all of them are on', () => {
    expect(AUTOMATION_RULE_TEMPLATES.map((t) => [t.key, [...t.requiredFeatures]])).toEqual([
      ['stock-prep-daily-pull', ['integrationAutomationRunAction']],
      ['stock-prep-pull-failed-alert', ['integrationAutomationRunEvent']],
      ['external-lookup-fill', [...LOOKUP_FEATURES]],
      ['scheduled-read-notify', [...SCHEDULED_FEATURES]],
      ['date-reminder', []],
    ])
    const rows = (on: string[]) => automationRuleTemplateOffers((f) => on.includes(f)).map((o) => [o.template.key, o.open])
    expect(rows([])).toEqual([
      ['stock-prep-daily-pull', false],
      ['stock-prep-pull-failed-alert', false],
      ['external-lookup-fill', false],
      ['scheduled-read-notify', false],
      ['date-reminder', true],
    ])
    expect(rows(['integrationAutomationRunAction'])).toEqual([
      ['stock-prep-daily-pull', true],
      ['stock-prep-pull-failed-alert', false],
      ['external-lookup-fill', false],
      ['scheduled-read-notify', false],
      ['date-reminder', true],
    ])
    expect(rows(['integrationAutomationRunEvent'])).toEqual([
      ['stock-prep-daily-pull', false],
      ['stock-prep-pull-failed-alert', true],
      ['external-lookup-fill', false],
      ['scheduled-read-notify', false],
      ['date-reminder', true],
    ])
    expect(rows([...LOOKUP_FEATURES]).find((row) => row[0] === 'external-lookup-fill')).toEqual(['external-lookup-fill', true])
    expect(rows([...SCHEDULED_FEATURES]).find((row) => row[0] === 'scheduled-read-notify')).toEqual(['scheduled-read-notify', true])
    for (const feature of LOOKUP_FEATURES) {
      const on = new Set<string>(LOOKUP_FEATURES.filter((item) => item !== feature))
      const offer = automationRuleTemplateOffers((f) => on.has(f))
        .find((item) => item.template.key === 'external-lookup-fill')!
      expect(offer.open, feature).toBe(false)
      expect(offer.missingFeatures).toEqual([feature])
      expect(automationTemplateLockedReason(offer, false)).toBe(`Not available: the switch is off (${feature}).`)
    }
    for (const feature of SCHEDULED_FEATURES) {
      const on = new Set<string>(SCHEDULED_FEATURES.filter((item) => item !== feature))
      const offer = automationRuleTemplateOffers((f) => on.has(f))
        .find((item) => item.template.key === 'scheduled-read-notify')!
      expect(offer.open, feature).toBe(false)
      expect(offer.missingFeatures).toEqual([feature])
      expect(automationTemplateLockedReason(offer, false)).toBe(`Not available: the switch is off (${feature}).`)
    }
    const allOff = automationRuleTemplateOffers(() => false)
    expect(allOff.find((item) => item.template.key === 'external-lookup-fill')!.missingFeatures).toEqual([...LOOKUP_FEATURES])
    expect(allOff.find((item) => item.template.key === 'scheduled-read-notify')!.missingFeatures).toEqual([...SCHEDULED_FEATURES])
    expect(allOff.find((item) => item.template.key === 'date-reminder')!.open).toBe(true)
    expect(automationTemplateLockedReason(allOff[0], false)).toContain('integrationAutomationRunAction')
    // the quick-form recipes are untouched (their own spec pins quick-form-only types)
    expect(AUTOMATION_RECIPES.map((r) => r.key)).toEqual(['created-notify', 'updated-notify', 'field-changed-update'])
  })

  it('template A seed: 06:00 Asia/Shanghai cron → the dry-run stock-prep pull with NO project', () => {
    const seed = buildAutomationTemplateSeed(AUTOMATION_RULE_TEMPLATES[0], true)
    const action = { type: 'run_integration_job', config: { job: { kind: 'stock_prep_pull', projectNos: [], applyMode: 'dry_run_only' } } }
    expect(seed).toEqual({
      name: '备料 BOM 每日拉取',
      triggerType: 'schedule.cron',
      triggerConfig: { cron: '0 6 * * *', timezone: 'Asia/Shanghai' },
      actionType: 'run_integration_job',
      actionConfig: action.config,
      actions: [action],
    })
  })

  it('template B seed: run_finished (stock_prep_pull, failed only) → in-app notification with NO recipient', () => {
    const seed = buildAutomationTemplateSeed(AUTOMATION_RULE_TEMPLATES[1], true)
    expect(seed.name).toBe('拉取失败告警')
    expect(seed.triggerType).toBe('integration.run_finished')
    expect(seed.triggerConfig).toEqual({ job: { kind: 'stock_prep_pull' }, statuses: ['failed'] })
    expect(seed.actions).toEqual([{ type: 'send_notification', config: { userIds: [], message: automationLabel('recipe.stockPrepPullFailedAlertMessage', true) } }])
    expect(seed.actionType).toBe('send_notification')
    // a fresh object each call (the editor mutates its draft in place)
    expect(buildAutomationTemplateSeed(AUTOMATION_RULE_TEMPLATES[1], true).triggerConfig).not.toBe(seed.triggerConfig)
  })

  it('external-lookup-fill seed: hourly preset, empty connection, empty row input and write-back', () => {
    const seed = buildAutomationTemplateSeed(ruleTemplate('external-lookup-fill'), true)
    const action = {
      type: 'call_connection',
      config: {
        rowInput: { columns: {}, writeBack: {} },
        operation: { kind: 'read_source_config', configId: '', workspaceId: null },
        inputs: {},
      },
    }
    expect(seed).toEqual({
      name: '按编号查询并填入',
      triggerType: 'schedule.cron',
      triggerConfig: { cron: '0 * * * *', timezone: 'Asia/Shanghai' },
      actionType: 'call_connection',
      actionConfig: action.config,
      actions: [action],
    })
    expect(buildAutomationTemplateSeed(ruleTemplate('external-lookup-fill'), false).name).toBe('Look up by number and fill in')
    const again = buildAutomationTemplateSeed(ruleTemplate('external-lookup-fill'), true)
    expect(again.triggerConfig).not.toBe(seed.triggerConfig)
    expect(again.actions).not.toBe(seed.actions)
    expect(again.actions[0]).not.toBe(seed.actions[0])
    expect(again.actions[0].config).not.toBe(seed.actions[0].config)
    expect(again.actionConfig).not.toBe(seed.actionConfig)
    const rowOf = (item: typeof seed) => (item.actions[0].config as { rowInput: object; operation: object })
    expect(rowOf(again).rowInput).not.toBe(rowOf(seed).rowInput)
    expect(rowOf(again).operation).not.toBe(rowOf(seed).operation)
  })

  it('scheduled-read-notify seed: 08:00, named read, branch on that step\'s count, notice with no recipient', () => {
    const seed = buildAutomationTemplateSeed(ruleTemplate('scheduled-read-notify'), true)
    const message = automationLabel('recipe.scheduledReadNotifyMessage', true)
    const read = {
      type: 'call_connection',
      config: {
        stepKey: 'lookup',
        operation: { kind: 'read_source_config', configId: '', workspaceId: null },
        inputs: {},
      },
    }
    const branch = {
      type: 'condition_branch',
      config: {
        branches: [{
          key: 'branch_1',
          conditions: {
            conjunction: 'AND',
            conditions: [{ fieldId: 'steps.lookup.output.count', operator: 'greater_than', value: 0 }],
          },
          actions: [{ type: 'send_notification', config: { userIds: [], message } }],
        }],
      },
    }
    expect(seed).toEqual({
      name: '定时查询，有数据就通知',
      triggerType: 'schedule.cron',
      triggerConfig: { cron: '0 8 * * *', timezone: 'Asia/Shanghai' },
      actionType: 'call_connection',
      actionConfig: read.config,
      actions: [read, branch],
    })
    expect(message).toBe('定时查询有结果。')
    expect(message).not.toContain('{{')
    expect(buildAutomationTemplateSeed(ruleTemplate('scheduled-read-notify'), false).name).toBe('On a schedule, look up and notify when there are rows')
    const again = buildAutomationTemplateSeed(ruleTemplate('scheduled-read-notify'), true)
    expect(again.triggerConfig).not.toBe(seed.triggerConfig)
    expect(again.actions).not.toBe(seed.actions)
    expect(again.actions[0].config).not.toBe(seed.actions[0].config)
    expect(again.actions[1]).not.toBe(seed.actions[1])
    expect(again.actions[1].config).not.toBe(seed.actions[1].config)
  })

  it('date-reminder seed: empty date column, notice with no recipient, no feature so it stays open', () => {
    const template = ruleTemplate('date-reminder')
    expect(template.requiredFeatures).toEqual([])
    const seed = buildAutomationTemplateSeed(template, true)
    const message = automationLabel('recipe.dateReminderMessage', true)
    const action = { type: 'send_notification', config: { userIds: [], message } }
    expect(seed).toEqual({
      name: '到期提醒',
      triggerType: 'schedule.date_field',
      triggerConfig: { dateFieldId: '', direction: 'before', offsetDays: 0, timezone: 'Asia/Shanghai' },
      actionType: 'send_notification',
      actionConfig: action.config,
      actions: [action],
    })
    expect(message).toBe('本表有一个日期到期了。')
    expect(message).not.toContain('{{')
    expect(buildAutomationTemplateSeed(template, false).name).toBe('Date reminder')
    const again = buildAutomationTemplateSeed(template, true)
    expect(again.triggerConfig).not.toBe(seed.triggerConfig)
    expect(again.actions[0].config).not.toBe(seed.actions[0].config)
  })
})

describe('manager: 从模板新建', () => {
  async function openTemplates(container: HTMLElement) {
    await click(q(container, '[data-automation-new-rule="template"]'))
    return q(container, '[data-automation-templates="true"]')!
  }

  describe('organization onboarding flow', () => {
    const url = '/api/elearning/onboarding'
    const entry = '[data-automation-template="new-hire-training"]'
    const today = '2026-12-10'
    const id = '11111111-1111-4111-8111-111111111111'
    const course = { courseVersionId: id, title: '设备操作' }
    const overview = {
      today, courses: [course], rules: [],
      options: { departments: ['生产部'], positions: [], workTypes: [] },
    }
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })

    beforeEach(() => {
      localStorage.setItem('auth_token', 'training-session')
      flags.elearning = true
      useLocale().setLocale('zh-CN')
    })

    afterEach(() => {
      vi.restoreAllMocks()
      localStorage.removeItem('auth_token')
    })

    async function openTraining(response: Response) {
      const send = vi.spyOn(api, 'apiFetch').mockResolvedValueOnce(response)
      const { client, calls } = managerClient([], [])
      const { container } = mountManager({ client })
      await flushPromises()
      const panel = await openTemplates(container)
      expect(send).not.toHaveBeenCalled()
      await click(q(panel, entry))
      await vi.dynamicImportSettled()
      await flushPromises()
      expect(send).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'GET', assertSession: expect.any(Function) }))
      const find = (key: string) => q(panel, `[data-testid="onboarding-${key}"]`)
      async function change(key: string, value: string) {
        const input = find(key) as HTMLInputElement
        input.value = value
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new Event('change', { bubbles: true }))
        await flushPromises()
      }
      return { send, calls, panel, find, change }
    }

    it('registers the learning template in the app before the router can mount the manager', () => {
      expect(mainSource).toContain("import { installElearningAutomation } from './plugins/elearningAutomation'")
      const install = mainSource.search(/^\s*app\.use\(installElearningAutomation\)/m)
      expect(install).toBeGreaterThanOrEqual(0)
      expect(install).toBeLessThan(mainSource.indexOf('app.use(router)'))
    })

    it('hides training when the host has no training template, even with the feature enabled', async () => {
      const { container } = mountManager({ client: managerClient([], []).client }, false)
      await flushPromises()
      expect(q(await openTemplates(container), entry)).toBeNull()
    })

    it('does not offer organization training without the learning feature', async () => {
      flags.elearning = false
      const { container } = mountManager({ client: managerClient([], []).client })
      await flushPromises()
      expect(q(await openTemplates(container), entry)).toBeNull()
    })

    it.each([403, 404])('does not allow configuration after a %s from learning', async status => {
      const { panel, send } = await openTraining(json({ error: 'internal detail' }, status))
      expect(panel.textContent).toContain('学习管理权限')
      expect(panel.textContent).not.toContain('internal detail')
      expect(q(panel, '[data-automation-flow-edit]')).toBeNull()
      expect(send).toHaveBeenCalledTimes(1)
    }, TIMEOUT_MS)

    it('edits a fixed visual flow and requires a fresh preview before enabling through the learning API only', async () => {
      const { panel, send, calls, change, find } = await openTraining(json(overview))
      const flow = q(panel, '[data-automation-flow-edit]')!
      expect(flow.querySelectorAll('[data-flow-step]')).toHaveLength(3)
      expect(q(flow, '[data-flow-add-step], [data-flow-step-action="remove"], [data-flow-step-action="up"], [data-flow-step-action="down"]')).toBeNull()
      await click(q(flow, '[data-flow-trigger]'))
      expect(document.activeElement).toBe(find('from'))
      await change('from', '2026-12-08')
      expect(flow.textContent).toContain('2026-12-08')
      await click(q(flow, '[data-step-index="0"] [data-flow-step-action="configure"]'))
      expect(document.activeElement).toBe(find('course'))
      await change('course', id)
      expect(flow.textContent).toContain(course.title)
      await change('department', '生产部')
      expect(q(flow, '[data-flow-trigger-detail]')?.textContent).toContain('生产部')
      await click(q(flow, '[data-step-index="1"] [data-flow-step-action="configure"]'))
      expect(document.activeElement).toBe(find('reminder'))
      await change('reminder', '3')
      expect(flow.textContent).toContain('每 3 天')
      await click(q(flow, '[data-step-index="2"] [data-flow-step-action="configure"]'))
      expect(document.activeElement).toBe(find('attempts'))
      await change('attempts', '0')
      expect(flow.textContent).toContain('仅使用试卷规定次数')
      const counts = { eligibleCount: 4, missingHireDateCount: 2 }
      send.mockResolvedValueOnce(json(counts))
      await click(find('preview'))
      expect(send).toHaveBeenCalledTimes(2)
      expect(send).toHaveBeenLastCalledWith(url + '/preview', expect.objectContaining({ method: 'POST', assertSession: expect.any(Function) }))
      expect(find('enable')).not.toBeNull()
      await change('days', '8')
      expect(find('enable')).toBeNull()
      expect(flow.textContent).toContain('8 天内完成')
      send.mockResolvedValueOnce(json(counts))
      await click(find('preview'))
      const preview = send.mock.calls.at(-1)![1]!
      expect(JSON.parse(String(preview.body))).toMatchObject({
        courseVersionId: id, hireFrom: '2026-12-08', dueDays: 8, department: '生产部', reminderDays: 3, extraAttempts: 0,
      })
      send.mockResolvedValueOnce(json({ ok: true })).mockResolvedValueOnce(json({ ...overview, courses: [] }))
      await click(find('enable'))
      expect(send).toHaveBeenNthCalledWith(4, url, expect.objectContaining({
        method: 'POST', body: preview.body, assertSession: expect.any(Function),
      }))
      expect(send).toHaveBeenCalledTimes(5)
      expect(calls.filter(call => call.method !== 'GET')).toEqual([])
    }, TIMEOUT_MS)

    it('drops the training draft on organization or session changes', async () => {
      const { panel, send, change, find } = await openTraining(json(overview))
      await change('course', id)
      send.mockResolvedValueOnce(json({ eligibleCount: 1, missingHireDateCount: 0 }))
      await click(find('preview'))
      expect(find('enable')).not.toBeNull()
      localStorage.setItem('auth_token', 'another-session')
      window.dispatchEvent(new Event('storage'))
      await flushPromises()
      expect(q(panel, '[data-training-template]')?.textContent).toContain('会话已变化')
      expect(find('enable')).toBeNull()
      expect(send).toHaveBeenCalledTimes(2)
    }, TIMEOUT_MS)

    it('reflects multiple courses and a certificate only when the learning service makes them available', async () => {
      const second = { courseVersionId: '22222222-2222-4222-8222-222222222222', title: '车间安全' }
      const { panel, send, change, find } = await openTraining(json({
        ...overview, courses: [course, second], certificates: [{ key: 'workshop', name: '车间培训证书' }],
      }))
      const flow = q(panel, '[data-automation-flow-edit]')!
      await change('course', id)
      await change('add-course', second.courseVersionId)
      await change('plan-title', '入职培训计划')
      expect(q(flow, '[data-step-index="0"]')?.textContent).toContain('入职培训计划 · 设备操作 / 车间安全')
      await click(q(flow, '[data-step-index="3"] [data-flow-step-action="configure"]'))
      expect(document.activeElement).toBe(find('certificate'))
      await change('certificate', 'workshop')
      expect(flow.textContent).toContain('车间培训证书')
      expect(send).toHaveBeenCalledTimes(1)
    }, TIMEOUT_MS)

    it('keeps a basic course usable without showing controls for unavailable settings', async () => {
      const { panel, send } = await openTraining(json({ today, courses: [course], rules: [] }))
      const flow = q(panel, '[data-automation-flow-edit]')!
      expect(flow.querySelectorAll('[data-flow-step]')).toHaveLength(1)
      expect(send).toHaveBeenCalledTimes(1)
    }, TIMEOUT_MS)
  })

  it('both switches off: both templates listed LOCKED with their reasons; clicking opens nothing', async () => {
    const { client, calls } = managerClient([], [])
    const { container } = mountManager({ client })
    await flushPromises()
    const panel = await openTemplates(container)
    for (const key of ['stock-prep-daily-pull', 'stock-prep-pull-failed-alert']) {
      const card = q(panel, `[data-automation-template="${key}"]`) as HTMLButtonElement
      expect(card.disabled, key).toBe(true)
      expect(card.getAttribute('data-template-locked')).toBe('true')
    }
    expect(q(panel, '[data-automation-template="stock-prep-daily-pull"] [data-template-locked-reason]')?.textContent)
      .toContain('integrationAutomationRunAction')
    expect(q(panel, '[data-automation-template="stock-prep-pull-failed-alert"] [data-template-locked-reason]')?.textContent)
      .toContain('integrationAutomationRunEvent')
    ;(q(panel, '[data-automation-template="stock-prep-daily-pull"]') as HTMLButtonElement).click()
    await flushPromises()
    expect(q(container, '.meta-rule-editor__title')).toBeNull()
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([])
  }, TIMEOUT_MS)

  it('run-action switch on: A opens a NEW draft in the advanced editor (nothing saved); B stays locked', async () => {
    flags.integrationAutomationRunAction = true
    const { client, calls } = managerClient([], [])
    const { container } = mountManager({ client })
    await flushPromises()
    const panel = await openTemplates(container)
    expect((q(panel, '[data-automation-template="stock-prep-pull-failed-alert"]') as HTMLButtonElement).disabled).toBe(true)
    const a = q(panel, '[data-automation-template="stock-prep-daily-pull"]') as HTMLButtonElement
    expect(a.disabled).toBe(false)
    expect(a.getAttribute('data-template-locked')).toBeNull()
    await click(a)

    expect(q(container, '.meta-rule-editor__title')?.textContent).toContain('New Automation Rule')
    expect(epSelectValue(q(container, '[data-field="triggerType"]')!.closest('.el-select') ?? q(container, '[data-field="triggerType"]'))).toBe('schedule.cron')
    expect((q(container, '[data-field="cronExpression"] input, input[data-field="cronExpression"]') as HTMLInputElement).value).toBe('0 6 * * *')
    expect(q(container, '[data-action-config="run_integration_job"]')).not.toBeNull()
    const projects = q(container, '[data-field="rijProjectNosText"] textarea, textarea[data-field="rijProjectNosText"]') as HTMLTextAreaElement
    expect(projects.value).toBe('')
    // the empty project list is refused by the editor's existing save gate
    expect(container.querySelectorAll('[data-action="save-block-reason"]').length).toBeGreaterThan(0)
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([])
  }, TIMEOUT_MS)

  it('run-event switch on: B opens; A stays locked', async () => {
    flags.integrationAutomationRunEvent = true
    const { client, calls } = managerClient([], [])
    const { container } = mountManager({ client })
    await flushPromises()
    const panel = await openTemplates(container)
    expect((q(panel, '[data-automation-template="stock-prep-daily-pull"]') as HTMLButtonElement).disabled).toBe(true)
    await click(q(panel, '[data-automation-template="stock-prep-pull-failed-alert"]'))
    expect(q(container, '.meta-rule-editor__title')?.textContent).toContain('New Automation Rule')
    expect(q(container, '[data-field="runFinishedJobKind"]')).not.toBeNull()
    const checked = Array.from(container.querySelectorAll('[data-field="runFinishedStatuses"] .el-checkbox.is-checked'))
      .map((el) => el.getAttribute('data-status'))
    expect(checked).toEqual(['failed'])
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([])
  }, TIMEOUT_MS)

  function lockedNames(text: string | null | undefined): string[] {
    const match = /\(([^)]*)\)/.exec(text ?? '')
    return (match?.[1] ?? '').split(', ').filter(Boolean)
  }

  function turnOn(features: readonly string[]) {
    for (const feature of features) flags[feature] = true
  }

  async function listed(on: readonly string[] = []) {
    turnOn(on)
    const harness = managerClient([], [])
    const mounted = mountManager({ client: harness.client })
    await flushPromises()
    const panel = await openTemplates(mounted.container)
    return { ...harness, ...mounted, panel }
  }

  it('each missing feature locks that template and the reason names only what is off', async () => {
    const none = await listed()
    expect(lockedNames(q(none.panel, '[data-automation-template="external-lookup-fill"] [data-template-locked-reason]')?.textContent))
      .toEqual([...LOOKUP_FEATURES])
    expect(lockedNames(q(none.panel, '[data-automation-template="scheduled-read-notify"] [data-template-locked-reason]')?.textContent))
      .toEqual([...SCHEDULED_FEATURES])
    const dateCard = q(none.panel, '[data-automation-template="date-reminder"]') as HTMLButtonElement
    expect(dateCard.disabled).toBe(false)
    expect(dateCard.getAttribute('data-template-locked')).toBeNull()
    expect(q(none.panel, '[data-automation-template="date-reminder"] [data-template-locked-reason]')).toBeNull()

    for (const features of [LOOKUP_FEATURES, SCHEDULED_FEATURES]) {
      const key = features === LOOKUP_FEATURES ? 'external-lookup-fill' : 'scheduled-read-notify'
      for (const missing of features) {
        for (const app of mountedApps.splice(0)) app.unmount()
        document.body.innerHTML = ''
        resetFlags()
        const { panel } = await listed(features.filter((feature) => feature !== missing))
        const card = q(panel, `[data-automation-template="${key}"]`) as HTMLButtonElement
        expect(card.disabled, missing).toBe(true)
        expect(card.getAttribute('data-template-locked'), missing).toBe('true')
        expect(lockedNames(q(panel, `[data-automation-template="${key}"] [data-template-locked-reason]`)?.textContent), missing)
          .toEqual([missing])
      }
    }
  }, TIMEOUT_MS)

  async function openTemplate(key: string, on: readonly string[]) {
    const { container, calls } = await listed(on)
    const card = q(container, `[data-automation-template="${key}"]`) as HTMLButtonElement
    expect(card.disabled, key).toBe(false)
    expect(card.getAttribute('data-template-locked'), key).toBeNull()
    await click(card)
    expect(q(container, '.meta-rule-editor__title')?.textContent).toContain('New Automation Rule')
    expect(container.querySelectorAll('[data-action="save-block-reason"]').length, key).toBeGreaterThan(0)
    ;(q(container, '[data-action="save"]') as HTMLButtonElement).click()
    await flushPromises()
    expect(calls.filter((call) => call.method !== 'GET'), key).toEqual([])
    return container
  }

  it('按编号查询并填入 opens a new draft (GET only) and save stays blocked while the read is empty', async () => {
    const container = await openTemplate('external-lookup-fill', LOOKUP_FEATURES)
    expect(epSelectValue(selectOf(container, 'triggerType'))).toBe('schedule.cron')
    expect(epSelectValue(selectOf(container, 'cronPreset'))).toBe('0 * * * *')
    expect(q(container, '[data-action-config="call_connection"]')).not.toBeNull()
    expect(q(container, '[data-field="callConnectionRead"]')).not.toBeNull()
    expect(q(container, '[data-field="callConnectionRowInput"]')).not.toBeNull()
  }, TIMEOUT_MS)

  it('定时查询，有数据就通知 opens a new draft (GET only) and save stays blocked while the read is empty', async () => {
    const container = await openTemplate('scheduled-read-notify', SCHEDULED_FEATURES)
    expect(epSelectValue(selectOf(container, 'cronPreset'))).toBe('custom')
    expect((q(container, '[data-field="cronExpression"] input, input[data-field="cronExpression"]') as HTMLInputElement).value).toBe('0 8 * * *')
    expect((q(container, '[data-field="callConnectionStepKey"] input, input[data-field="callConnectionStepKey"]') as HTMLInputElement).value).toBe('lookup')
    expect(epSelectValue(q(container, '[data-branch-condition-index="0"] [data-condition-field]'))).toBe('steps.lookup.output.count')
    expect(epSelectValue(q(container, '[data-branch-condition-index="0"] [data-condition-operator]'))).toBe('greater_than')
    const userIds = q(container, '[data-field="branchNotificationUserIds"] input, input[data-field="branchNotificationUserIds"]') as HTMLInputElement
    expect(userIds.value).toBe('')
    expect(branchMessageInput(container).value).toBe(automationLabel('recipe.scheduledReadNotifyMessage', false))
    expect(q(container, '[data-field="mergeRows"]')).toBeNull()
  }, TIMEOUT_MS)

  it('到期提醒 opens with no switch on (GET only) and save stays blocked with no recipient', async () => {
    const container = await openTemplate('date-reminder', [])
    expect(epSelectValue(selectOf(container, 'triggerType'))).toBe('schedule.date_field')
    expect(epSelectValue(selectOf(container, 'dateFieldId'))).toBe('')
    const merge = q(container, '[data-field="mergeRows"] input, input[data-field="mergeRows"]') as HTMLInputElement
    expect(merge.checked).toBe(false)
    const userIds = q(container, '[data-field="notificationUserIds"] textarea, textarea[data-field="notificationUserIds"], [data-field="notificationUserIds"] input, input[data-field="notificationUserIds"]') as HTMLInputElement
    expect(userIds.value).toBe('')
    expect((q(container, '[data-field="notificationMessage"] textarea, textarea[data-field="notificationMessage"]') as HTMLTextAreaElement).value)
      .toBe(automationLabel('recipe.dateReminderMessage', false))
    // with a recipient, the empty date column alone still blocks the save
    setText(container, 'notificationUserIds', 'user_1')
    await flushPromises()
    expect(Array.from(container.querySelectorAll('[data-action="save-block-reason"]')).map((el) => el.textContent?.trim()))
      .toEqual(['No date field is selected.'])
  }, TIMEOUT_MS)
})

// ── Template → save ≡ hand-built Form rule ─────────────────────────────────────────────────────────────

function editorClient() {
  return {
    listDingTalkGroups: vi.fn(async () => []),
    listApprovalTemplates: vi.fn(async () => ({ data: [], total: 0 })),
    listSheets: vi.fn(async () => ({ sheets: [] })),
    listFields: vi.fn(async () => ({ fields })),
    listFormShareCandidates: vi.fn(async () => ({ items: [], total: 0, limit: 8, query: '' })),
  }
}

function mountEditor(props: Record<string, unknown>) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const state = reactive({ visible: true, sheetId: 'sheet_1', fields, client: editorClient(), ...props })
  const app = createApp({ render: () => h(MetaAutomationRuleEditor, state) })
  app.use(ElementPlus)
  app.mount(container)
  mountedApps.push(app)
  // Two Element Plus apps in one jsdom document generate the same popper ids, so an el-select of the second
  // editor can resolve to the first editor's option list. The parity cases therefore run ONE editor at a time.
  const unmount = () => {
    app.unmount()
    container.remove()
    mountedApps.splice(mountedApps.indexOf(app), 1)
  }
  return { container, state, unmount }
}

const actionTypeSelect = (c: HTMLElement) => c.querySelector('.meta-rule-editor__action-row .meta-rule-editor__action-header .el-select')

function setText(c: HTMLElement, field: string, value: string) {
  const el = q(c, `[data-field="${field}"] textarea, [data-field="${field}"] input, textarea[data-field="${field}"], input[data-field="${field}"]`) as HTMLInputElement | HTMLTextAreaElement
  expect(el, field).not.toBeNull()
  el.value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

function selectOf(c: HTMLElement, field: string): Element {
  const el = q(c, `[data-field="${field}"]`)!
  return el.classList.contains('el-select') ? el : (el.closest('.el-select') ?? el)
}

const CONNECTION_SYSTEMS = [{ id: 'sys_1', access: 'own', name: 'Main' }]
const LOOKUP_READ = {
  id: 'cfg_items',
  systemId: 'sys_1',
  object: 'Items',
  mode: 'single_record',
  status: 'approved',
  workspaceId: 'ws_1',
  config: { keyField: 'itemNo', fieldMap: [{ target: 'itemNo' }, { target: 'qty' }] },
}
const LIST_READ = {
  id: 'cfg_list',
  systemId: 'sys_1',
  object: 'Items',
  mode: 'list_page',
  status: 'approved',
  workspaceId: 'ws_1',
  config: { keyField: null, fieldMap: [{ target: 'itemNo' }, { target: 'qty' }] },
}

function useReads(rows: unknown[]) {
  listReads.mockResolvedValue(rows)
  listSystems.mockResolvedValue(CONNECTION_SYSTEMS)
}

function setField(c: ParentNode, field: string, value: string) {
  setText(c as HTMLElement, field, value)
  const el = q(c, `[data-field="${field}"] textarea, [data-field="${field}"] input, textarea[data-field="${field}"], input[data-field="${field}"]`) as HTMLInputElement
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

function actionTypeAt(c: ParentNode, index: number): Element {
  const el = c.querySelectorAll('.meta-rule-editor__action-row .meta-rule-editor__action-header .el-select')[index]
  if (!el) throw new Error(`action type select ${index} missing`)
  return el
}

function branchMessageInput(c: ParentNode): HTMLInputElement {
  const box = c.querySelector('[data-branch-action-index="0"]')
  if (!box) throw new Error('branch action missing')
  const input = Array.from(box.querySelectorAll('input')).find((el) =>
    !el.closest('.el-select')
    && !el.closest('[data-field="branchNotificationUserIds"]')
    && el.dataset.field !== 'branchNotificationUserIds'
    && !el.closest('[data-field="branchNotificationRecipientSearch"]'),
  )
  if (!(input instanceof HTMLInputElement)) throw new Error('branch message input missing')
  return input
}

function setBranchMessage(c: ParentNode, value: string) {
  const input = branchMessageInput(c)
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function setConditionNumber(c: ParentNode, value: string) {
  const input = c.querySelector('[data-branch-condition-index="0"] [data-condition-value="number"] input, [data-branch-condition-index="0"] input[data-condition-value="number"]') as HTMLInputElement | null
  if (!input) throw new Error('number condition input missing')
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

/** What an author fills on 「按编号查询并填入」: the sheet column, the row key, the read, and the write-back. */
async function fillLookup(c: HTMLElement) {
  await flushPromises()
  ;(q(c, '[data-field="callConnectionRowAdd"]') as HTMLButtonElement).click()
  await flushPromises()
  setField(c, 'callConnectionRowName', 'code')
  await flushPromises()
  epSetSelect(q(c, '[data-field="callConnectionRowField"]'), 'fld_2')
  await flushPromises()
  epSetSelect(q(c, '[data-field="callConnectionKeyMode"]'), 'row')
  await flushPromises()
  epSetSelect(q(c, '[data-field="callConnectionKeyRow"]'), '{{row.code}}')
  await flushPromises()
  epSetSelect(q(c, '[data-field="callConnectionRead"]'), 'cfg_items')
  await flushPromises()
  const addWrite = q(c, '[data-field="callConnectionWriteBackAdd"]') as HTMLButtonElement
  expect(addWrite.disabled, 'write-back add').toBe(false)
  addWrite.click()
  await flushPromises()
  epSetSelect(q(c, '[data-field="callConnectionWriteBackColumn"]'), 'itemNo')
  epSetSelect(q(c, '[data-field="callConnectionWriteBackField"]'), 'fld_2')
  await flushPromises()
}

async function save(c: HTMLElement, saved: ReturnType<typeof vi.fn>) {
  const btn = q(c, '[data-action="save"]') as HTMLButtonElement
  expect(Array.from(c.querySelectorAll('[data-action="save-block-reason"]')).map((el) => el.textContent?.trim())).toEqual([])
  expect(btn.disabled, 'save enabled').toBe(false)
  btn.click()
  await flushPromises()
  expect(saved).toHaveBeenCalledTimes(1)
  return saved.mock.calls[0][0] as Record<string, unknown>
}

describe('template → save ≡ the same rule built by hand in the Form', () => {
  it('keeps both merged actions in a new draft copied from a seed, without editing the source', async () => {
    const seed = buildAutomationTemplateSeed(ruleTemplate('date-reminder'), false)
    seed.triggerConfig.dateFieldId = 'due'
    Object.assign(seed.actions[0].config, {
      userIds: ['user_1'],
      mergeRows: { viewId: 'grid_2', quietSeconds: 7, maxWaitSeconds: 45 },
      extension: { keep: true },
    })
    seed.actions.push({
      type: 'send_dingtalk_person_message',
      config: { userIds: ['user_2'], titleTemplate: 'Due today', mergeRows: { viewId: 'grid_1' } },
    })
    const source = JSON.stringify(seed)
    const saved = vi.fn()
    const { container } = mountEditor({
      seedRule: seed,
      fields: [...fields, { id: 'due', name: 'Due date', type: 'date' }],
      views: [
        { id: 'grid_1', sheetId: 'sheet_1', name: 'All rows', type: 'grid' },
        { id: 'grid_2', sheetId: 'sheet_1', name: 'Due today', type: 'grid' },
      ],
      onSave: saved,
    })
    await flushPromises()
    const view = selectOf(container, 'mergeRowsViewId')
    expect(epSelectValue(view)).toBe('grid_2')
    epSetSelect(view, 'grid_1')
    await flushPromises()
    const payload = await save(container, saved)
    expect(JSON.stringify(seed)).toBe(source)
    const expected = {
      ...seed.actions[0].config,
      mergeRows: { viewId: 'grid_1', quietSeconds: 7, maxWaitSeconds: 45 },
    }
    expect(payload.actionConfig).toEqual(expected)
    expect(payload.actions).toEqual([{ type: 'send_notification', config: expected }, seed.actions[1]])
  }, TIMEOUT_MS)

  it('template A (run-action switch on): same name and project filled in → identical payload', async () => {
    flags.integrationAutomationRunAction = true
    const seed = buildAutomationTemplateSeed(AUTOMATION_RULE_TEMPLATES[0], false)
    const savedT = vi.fn()
    const savedH = vi.fn()
    const t = mountEditor({ seedRule: seed, onSave: savedT })
    await flushPromises()

    // template: the author fills only the project number
    setText(t.container, 'rijProjectNosText', 'P-001')
    await flushPromises()
    const fromTemplate = await save(t.container, savedT)
    t.unmount()

    // by hand: name, schedule.cron, custom 0 6 * * *, run_integration_job, the same project
    const hand = mountEditor({ onSave: savedH })
    await flushPromises()
    setText(hand.container, 'name', seed.name)
    epSetSelect(selectOf(hand.container, 'triggerType'), 'schedule.cron')
    await flushPromises()
    epSetSelect(selectOf(hand.container, 'cronPreset'), 'custom')
    await flushPromises()
    setText(hand.container, 'cronExpression', '0 6 * * *')
    epSetSelect(actionTypeSelect(hand.container), 'run_integration_job')
    await flushPromises()
    setText(hand.container, 'rijProjectNosText', 'P-001')
    await flushPromises()

    const byHand = await save(hand.container, savedH)
    expect(fromTemplate).toEqual(byHand)
    expect(JSON.stringify(fromTemplate)).toBe(JSON.stringify(byHand))
    expect(fromTemplate.triggerConfig).toEqual({ cron: '0 6 * * *', timezone: 'Asia/Shanghai' })
    expect(fromTemplate.actions).toEqual([{
      type: 'run_integration_job',
      config: { job: { kind: 'stock_prep_pull', projectNos: ['P-001'], applyMode: 'dry_run_only' }, timeoutMs: 30 * 60_000 },
    }])
    expect(JSON.stringify(fromTemplate)).not.toContain('binding')
  }, TIMEOUT_MS)

  it('template B (run-event switch on): same recipient filled in → identical payload', async () => {
    flags.integrationAutomationRunEvent = true
    const seed = buildAutomationTemplateSeed(AUTOMATION_RULE_TEMPLATES[1], false)
    const message = (seed.actions[0].config as { message: string }).message
    const savedT = vi.fn()
    const savedH = vi.fn()
    const t = mountEditor({ seedRule: seed, onSave: savedT })
    await flushPromises()

    setText(t.container, 'notificationUserIds', 'user_1')
    await flushPromises()
    const fromTemplate = await save(t.container, savedT)
    t.unmount()

    const hand = mountEditor({ onSave: savedH })
    await flushPromises()
    setText(hand.container, 'name', seed.name)
    epSetSelect(selectOf(hand.container, 'triggerType'), 'integration.run_finished')
    await flushPromises()
    // the Form opens on the server's default alert set; untick all but 失败
    for (const status of ['partial', 'skipped', 'outcome_unknown', 'not_started']) {
      const box = Array.from(hand.container.querySelectorAll('[data-field="runFinishedStatuses"] input[type="checkbox"]'))
        .find((el) => (el as HTMLInputElement).value === status) as HTMLInputElement
      expect(box?.checked, status).toBe(true)
      box.click()
      await flushPromises()
    }
    epSetSelect(actionTypeSelect(hand.container), 'send_notification')
    await flushPromises()
    setText(hand.container, 'notificationUserIds', 'user_1')
    setText(hand.container, 'notificationMessage', message)
    await flushPromises()

    const byHand = await save(hand.container, savedH)
    expect(fromTemplate).toEqual(byHand)
    expect(JSON.stringify(fromTemplate)).toBe(JSON.stringify(byHand))
    expect(fromTemplate.triggerConfig).toEqual({ job: { kind: 'stock_prep_pull' }, statuses: ['failed'] })
    expect(fromTemplate.actions).toEqual([{ type: 'send_notification', config: { userIds: ['user_1'], message } }])
  }, TIMEOUT_MS)

  it('an empty template A cannot be saved until a project is filled (the existing save gate, unchanged)', async () => {
    flags.integrationAutomationRunAction = true
    const saved = vi.fn()
    const t = mountEditor({ seedRule: buildAutomationTemplateSeed(AUTOMATION_RULE_TEMPLATES[0], false), onSave: saved })
    await flushPromises()
    expect(t.container.querySelectorAll('[data-action="save-block-reason"]').length).toBeGreaterThan(0)
    ;(q(t.container, '[data-action="save"]') as HTMLButtonElement).click()
    await flushPromises()
    expect(saved).not.toHaveBeenCalled()
  }, TIMEOUT_MS)

  it('a template\'s action opens EXPANDED like a fresh row (not collapsed like a loaded one), so the fields to fill are visible', async () => {
    flags.integrationAutomationRunAction = true
    const expanded = (c: HTMLElement) => c.querySelectorAll('.meta-rule-editor__action-collapse .el-collapse-item.is-active').length
    const seed = buildAutomationTemplateSeed(AUTOMATION_RULE_TEMPLATES[0], false)
    const t = mountEditor({ seedRule: seed })
    await flushPromises()
    expect(expanded(t.container)).toBe(1)
    t.unmount()
    // control: the same shape loaded as a STORED rule starts collapsed
    const stored = mountEditor({ rule: rule({ ...seed, id: 'rule_stored', actions: seed.actions }) })
    await flushPromises()
    expect(expanded(stored.container)).toBe(0)
  }, TIMEOUT_MS)

  it('a stored rule wins over a seed (seedRule is only for a NEW rule)', async () => {
    flags.integrationAutomationRunAction = true
    const t = mountEditor({
      rule: rule({ name: 'Stored', triggerType: 'record.created' }),
      seedRule: buildAutomationTemplateSeed(AUTOMATION_RULE_TEMPLATES[0], false),
    })
    await flushPromises()
    expect((q(t.container, '[data-field="name"] input, input[data-field="name"]') as HTMLInputElement).value).toBe('Stored')
    expect(q(t.container, '[data-action-config="run_integration_job"]')).toBeNull()
  }, TIMEOUT_MS)

  it('按编号查询并填入, once the empty parts are filled, saves the same payload as a rule built by hand', async () => {
    for (const feature of LOOKUP_FEATURES) flags[feature] = true
    useReads([LOOKUP_READ])
    const seed = buildAutomationTemplateSeed(ruleTemplate('external-lookup-fill'), false)
    const savedT = vi.fn()
    const savedH = vi.fn()
    const t = mountEditor({ seedRule: seed, onSave: savedT })
    await fillLookup(t.container)
    const fromTemplate = await save(t.container, savedT)
    t.unmount()

    useReads([LOOKUP_READ])
    const hand = mountEditor({ onSave: savedH })
    await flushPromises()
    setText(hand.container, 'name', seed.name)
    epSetSelect(selectOf(hand.container, 'triggerType'), 'schedule.cron')
    await flushPromises()
    epSetSelect(actionTypeAt(hand.container, 0), 'call_connection')
    await flushPromises()
    await fillLookup(hand.container)

    const byHand = await save(hand.container, savedH)
    expect(fromTemplate).toEqual(byHand)
    expect(JSON.stringify(fromTemplate)).toBe(JSON.stringify(byHand))
    expect(fromTemplate.enabled).toBe(false)
    expect(fromTemplate.triggerConfig).toEqual({ cron: '0 * * * *', timezone: 'Asia/Shanghai' })
    expect(fromTemplate.actions).toEqual([{
      type: 'call_connection',
      config: {
        rowInput: { columns: { code: 'fld_2' }, writeBack: { fld_2: 'itemNo' } },
        operation: { kind: 'read_source_config', configId: 'cfg_items', workspaceId: 'ws_1' },
        inputs: { key: '{{row.code}}' },
      },
    }])
  }, TIMEOUT_MS)

  it('定时查询，有数据就通知, once the empty parts are filled, saves the same payload as a rule built by hand', async () => {
    for (const feature of SCHEDULED_FEATURES) flags[feature] = true
    useReads([LIST_READ])
    const seed = buildAutomationTemplateSeed(ruleTemplate('scheduled-read-notify'), false)
    const message = automationLabel('recipe.scheduledReadNotifyMessage', false)
    const savedT = vi.fn()
    const savedH = vi.fn()
    const t = mountEditor({ seedRule: seed, onSave: savedT })
    await flushPromises()
    epSetSelect(q(t.container, '[data-field="callConnectionRead"]'), 'cfg_list')
    await flushPromises()
    // the read is chosen, the recipient inside the branch is not: that alone still blocks the save
    const reasons = () => Array.from(t.container.querySelectorAll('[data-action="save-block-reason"]')).map((el) => el.textContent?.trim())
    expect(reasons()).toEqual(['A notification inside a branch has no recipient.'])
    expect((q(t.container, '[data-action="save"]') as HTMLButtonElement).disabled).toBe(true)
    setText(t.container, 'branchNotificationUserIds', 'user_1')
    setBranchMessage(t.container, ' ')
    await flushPromises()
    expect(reasons()).toEqual(['A notification inside a branch has no message.'])
    setBranchMessage(t.container, message)
    await flushPromises()
    const fromTemplate = await save(t.container, savedT)
    t.unmount()

    useReads([LIST_READ])
    const hand = mountEditor({ onSave: savedH })
    await flushPromises()
    setText(hand.container, 'name', seed.name)
    epSetSelect(selectOf(hand.container, 'triggerType'), 'schedule.cron')
    await flushPromises()
    epSetSelect(selectOf(hand.container, 'cronPreset'), 'custom')
    await flushPromises()
    setText(hand.container, 'cronExpression', '0 8 * * *')
    epSetSelect(actionTypeAt(hand.container, 0), 'call_connection')
    await flushPromises()
    setField(hand.container, 'callConnectionStepKey', 'lookup')
    await flushPromises()
    ;(q(hand.container, '[data-action="add-action"]') as HTMLButtonElement).click()
    await flushPromises()
    epSetSelect(actionTypeAt(hand.container, 1), 'condition_branch')
    await flushPromises()
    ;(q(hand.container, '[data-action="add-branch-condition"]') as HTMLButtonElement).click()
    await flushPromises()
    epSetSelect(q(hand.container, '[data-branch-condition-index="0"] [data-condition-field]'), 'steps.lookup.output.count')
    await flushPromises()
    epSetSelect(q(hand.container, '[data-branch-condition-index="0"] [data-condition-operator]'), 'greater_than')
    await flushPromises()
    setConditionNumber(hand.container, '0')
    await flushPromises()
    epSetSelect(q(hand.container, '[data-branch-action-index="0"] .el-select'), 'send_notification')
    await flushPromises()
    setBranchMessage(hand.container, message)
    setText(hand.container, 'branchNotificationUserIds', 'user_1')
    await flushPromises()
    epSetSelect(q(hand.container, '[data-field="callConnectionRead"]'), 'cfg_list')
    await flushPromises()

    const byHand = await save(hand.container, savedH)
    expect(fromTemplate).toEqual(byHand)
    expect(JSON.stringify(fromTemplate)).toBe(JSON.stringify(byHand))
    expect(fromTemplate.enabled).toBeUndefined()
    expect(fromTemplate.executionMode).toBe('workflow_job_v1')
    expect(fromTemplate.triggerConfig).toEqual({ cron: '0 8 * * *', timezone: 'Asia/Shanghai' })
    expect(fromTemplate.actions).toEqual([
      {
        type: 'call_connection',
        config: {
          stepKey: 'lookup',
          operation: { kind: 'read_source_config', configId: 'cfg_list', workspaceId: 'ws_1' },
          inputs: {},
        },
      },
      {
        type: 'condition_branch',
        config: {
          branches: [{
            key: 'branch_1',
            conditions: {
              conjunction: 'AND',
              conditions: [{ fieldId: 'steps.lookup.output.count', operator: 'greater_than', value: 0 }],
            },
            actions: [{ type: 'send_notification', config: { userIds: ['user_1'], message } }],
          }],
        },
      },
    ])
  }, TIMEOUT_MS)
})
