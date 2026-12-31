import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ElMessageBox } from 'element-plus'
import { createApp, h, nextTick } from 'vue'
import AutomationExecutionsView from '../src/views/AutomationExecutionsView.vue'
import { useLocale } from '../src/composables/useLocale'
import type { AutomationRunView } from '../src/multitable/types'

let mockIsAdmin = true
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ hasAdminAccess: () => mockIsAdmin }),
}))

const RUN_LIST: AutomationRunView = {
  id: 'axe_1',
  ruleId: 'rule-1',
  sheetId: 'sheet-a',
  status: 'resolved',
  statusLegacy: 'success',
  triggeredBy: 'event',
  triggeredAt: '2026-05-28T00:00:00.000Z',
  finishedAt: '2026-05-28T00:00:01.000Z',
  duration: 12,
  error: null,
  schemaVersion: 1,
  steps: [
    { id: 'axe_1:step:0', executionId: 'axe_1', stepKey: '0', status: 'resolved', upstreamJobId: null, result: { ok: true } },
    { id: 'axe_1:step:1', executionId: 'axe_1', stepKey: '1', status: 'failed', upstreamJobId: 'axe_1:step:0', error: 'boom' },
  ],
}
const RUN_DETAIL: AutomationRunView = {
  ...RUN_LIST,
  triggerEvent: { recordId: 'rec1', secret: 'Bearer abc.def.ghijklmnop12345' },
  ruleSnapshot: { id: 'rule-1', name: 'Notify' },
}

// A6-2: a suspended run — legacy status stays `running` (D2); the C1 job step carries the suspend
// descriptor with the resume token (admin-detail-only; used by the Resume button, never displayed).
const SUSPENDED_TOKEN = 'rt_secret_should_not_render_123'
const SUSPENDED_LIST: AutomationRunView = {
  ...RUN_LIST, id: 'axe_s', status: 'running', statusLegacy: 'running', finishedAt: null,
}
const SUSPENDED_DETAIL: AutomationRunView = {
  ...SUSPENDED_LIST,
  triggerEvent: { recordId: 'recS' },
  ruleSnapshot: { id: 'rule-1', name: 'Notify' },
  steps: [
    { id: 'axe_s:step:0', executionId: 'axe_s', stepKey: '0', status: 'resolved', upstreamJobId: null, result: {} },
    { id: 'axe_s:step:1', executionId: 'axe_s', stepKey: '1', status: 'suspended', upstreamJobId: 'axe_s:step:0', suspend: { reason: 'external_event', resumeToken: SUSPENDED_TOKEN } },
  ],
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeClient(over: Record<string, any> = {}): any {
  return {
    listAutomationRuns: vi.fn().mockResolvedValue([RUN_LIST]),
    getAutomationRun: vi.fn().mockResolvedValue(RUN_DETAIL),
    ...over,
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mount(client: any) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({ render: () => h(AutomationExecutionsView, { client }) })
  app.mount(container)
  return { container, app }
}

// Flush pending microtasks (mock promise resolution) THEN the Vue render queue —
// the view fires loadData() at setup, so a bare nextTick can race the fetch.
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: { container: HTMLElement; app: any } | null = null
beforeEach(() => {
  mockIsAdmin = true
  useLocale().setLocale('en')
})
afterEach(() => {
  if (mounted) {
    mounted.app.unmount()
    mounted.container.remove()
    mounted = null
  }
})

describe('AutomationExecutionsView (A3 admin runs view)', () => {
  it('shows batch approval collection without implying submission or displaying the server pin', async () => {
    const detail: AutomationRunView = {
      ...RUN_DETAIL,
      ruleSnapshot: { actions: [{
        type: 'start_approval', config: { mergeRows: { templateId: 'template-1' }, batchApprovalPin: 'private-pin' },
      }] },
      steps: [{ ...RUN_DETAIL.steps[0], result: { message: '已加入批次', batchId: 'private-batch' } }],
    }
    mounted = mount(makeClient({ getAutomationRun: vi.fn().mockResolvedValue(detail) }))
    await settle()
    mounted.container.querySelector<HTMLElement>('[data-run-id="axe_1"]')!.click()
    await settle()
    const step = mounted.container.querySelector('.automation-runs__step')!
    expect(step.textContent).toContain('Batch approval')
    expect(step.textContent).toContain('Added to batch')
    expect(step.textContent).not.toContain('Approval started')
    expect(mounted.container.textContent).not.toMatch(/private-batch|private-pin/)
    expect(detail.ruleSnapshot).toMatchObject({ actions: [{ config: { batchApprovalPin: 'private-pin' } }] })
  })

  it('lists runs with the C1 status label (success → resolved) for admins', async () => {
    const client = makeClient()
    mounted = mount(client)
    await settle()
    expect(client.listAutomationRuns).toHaveBeenCalled()
    expect(mounted.container.querySelector('[data-run-id="axe_1"]')).not.toBeNull()
    expect(mounted.container.querySelector('[data-status="resolved"]')).not.toBeNull()
    expect(mounted.container.textContent ?? '').toContain('resolved')
    // 客户反馈 2026-09-24 #4c follow-up: triggeredAt 2026-05-28T00:00Z in the business timezone (Asia/Shanghai
    // default), 24-hour, to the second — whatever the browser's zone / locale.
    expect(mounted.container.querySelector('[data-run-id="axe_1"] .automation-runs__time')?.textContent?.trim()).toBe('2026-05-28 08:00:00')
  })

  // B3-11 — additive server-resolved ruleName/sheetName: render the resolved label as plain
  // text instead of the raw <code> id.
  it('B3-11: shows the resolved ruleName/sheetName as plain text (not the raw <code> id)', async () => {
    const client = makeClient({
      listAutomationRuns: vi.fn().mockResolvedValue([
        { ...RUN_LIST, ruleName: 'Notify Customers', sheetName: 'Orders' },
      ]),
    })
    mounted = mount(client)
    await settle()
    const ruleField = mounted.container.querySelector('[data-field="ruleName"]')
    const sheetField = mounted.container.querySelector('[data-field="sheetName"]')
    expect(ruleField?.textContent?.trim()).toBe('Notify Customers')
    expect(sheetField?.textContent?.trim()).toBe('Orders')
    // resolved names render as plain text — no honest-id <code> fallback in this row
    expect(ruleField?.querySelector('[data-field="ruleId"]')).toBeNull()
    expect(sheetField?.querySelector('[data-field="sheetId"]')).toBeNull()
  })

  // Honest fallback (mirrors the backend's degrade-to-id contract): an unresolved name (rule/
  // sheet deleted server-side, surfaced as ruleName === ruleId) still renders the raw id via
  // the same <code> treatment as a payload that never included ruleName/sheetName at all
  // (backward compatible with an old cached response).
  it('B3-11: DEGRADES to the raw <code> id when ruleName/sheetName is unresolved (equals the id) or absent', async () => {
    const client = makeClient({
      listAutomationRuns: vi.fn().mockResolvedValue([
        { ...RUN_LIST, id: 'axe_gone', ruleName: 'rule-1', sheetName: 'sheet-a' }, // unresolved: name === id
        { ...RUN_LIST, id: 'axe_old' }, // backward-compat: no ruleName/sheetName field at all
      ]),
    })
    mounted = mount(client)
    await settle()
    for (const runId of ['axe_gone', 'axe_old']) {
      const row = mounted.container.querySelector(`[data-run-id="${runId}"]`) as HTMLElement
      expect(row.querySelector('[data-field="ruleId"]')?.textContent).toBe('rule-1')
      expect(row.querySelector('[data-field="sheetId"]')?.textContent).toBe('sheet-a')
    }
  })

  it('shows the admin-only notice and does NOT call the API (list/detail/resume) when not admin', async () => {
    mockIsAdmin = false
    const client = makeClient({ resumeAutomation: vi.fn() })
    mounted = mount(client)
    await nextTick()
    expect(mounted.container.querySelector('[data-denied="true"]')).not.toBeNull()
    expect(client.listAutomationRuns).not.toHaveBeenCalled()
    expect(client.getAutomationRun).not.toHaveBeenCalled()
    // A6-2: no admin surface for a non-admin → resume is unreachable + never requested.
    expect(client.resumeAutomation).not.toHaveBeenCalled()
    expect(mounted.container.querySelector('[data-action="resume"]')).toBeNull()
  })

  it('expanding a run fetches detail and renders C1 steps + redacted snapshot', async () => {
    const client = makeClient()
    mounted = mount(client)
    await settle()
    const row = mounted.container.querySelector('[data-run-id="axe_1"]') as HTMLElement
    row.click()
    await settle()
    expect(client.getAutomationRun).toHaveBeenCalledWith('axe_1')
    expect(mounted.container.querySelector('[data-detail="true"]')).not.toBeNull()
    expect(mounted.container.querySelector('[data-field="step-error"]')?.textContent ?? '').toContain('boom')
    const trigger = mounted.container.querySelector('[data-field="trigger-event"]')?.textContent ?? ''
    expect(trigger).toContain('rec1')
    // jsonView redacts secret-shaped values defensively
    expect(trigger).not.toContain('abc.def.ghijklmnop12345')
  })

  it('passes the status filter through to the API', async () => {
    const client = makeClient()
    mounted = mount(client)
    await settle()
    const select = mounted.container.querySelector('[data-field="statusFilter"]') as HTMLSelectElement
    select.value = 'failed'
    select.dispatchEvent(new Event('change'))
    ;(mounted.container.querySelector('[data-action="refresh"]') as HTMLElement).click()
    await settle()
    expect(client.listAutomationRuns).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed' }))
  })

  it('drops a STALE detail response when a newer run is expanded (out-of-order race)', async () => {
    const runA = { ...RUN_LIST, id: 'axe_A' }
    const runB = { ...RUN_LIST, id: 'axe_B' }
    const detailA = { ...RUN_DETAIL, id: 'axe_A', triggerEvent: { recordId: 'recA' } }
    const detailB = { ...RUN_DETAIL, id: 'axe_B', triggerEvent: { recordId: 'recB' } }
    const resolvers: Record<string, (v: AutomationRunView) => void> = {}
    const client = makeClient({
      listAutomationRuns: vi.fn().mockResolvedValue([runA, runB]),
      getAutomationRun: vi.fn(
        (id: string) => new Promise<AutomationRunView>((resolve) => { resolvers[id] = resolve }),
      ),
    })
    mounted = mount(client)
    await settle()
    // Expand A, then B before A's detail resolves (both fetches now in flight).
    ;(mounted.container.querySelector('[data-run-id="axe_A"]') as HTMLElement).click()
    await nextTick()
    ;(mounted.container.querySelector('[data-run-id="axe_B"]') as HTMLElement).click()
    await nextTick()
    // Resolve B (the current row) first, then A (now stale) LAST — out of order.
    resolvers['axe_B'](detailB)
    resolvers['axe_A'](detailA)
    await settle()
    // Detail must reflect B (current), never the stale A response that resolved last.
    const trigger = mounted.container.querySelector('[data-field="trigger-event"]')?.textContent ?? ''
    expect(trigger).toContain('recB')
    expect(trigger).not.toContain('recA')
  })

  it('A6-2: a suspended step shows a confirm-gated Resume → resumeAutomation(token) + reloads detail; token never rendered', async () => {
    const confirmSpy = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const client = makeClient({
      listAutomationRuns: vi.fn().mockResolvedValue([SUSPENDED_LIST]),
      getAutomationRun: vi.fn().mockResolvedValue(SUSPENDED_DETAIL),
      resumeAutomation: vi.fn().mockResolvedValue({ ...SUSPENDED_DETAIL, status: 'resolved', statusLegacy: 'success' }),
    })
    mounted = mount(client)
    await settle()
    expect(mounted.container.textContent ?? '').not.toContain(SUSPENDED_TOKEN) // list view: no token
    ;(mounted.container.querySelector('[data-run-id="axe_s"]') as HTMLElement).click()
    await settle()
    const resumeBtn = mounted.container.querySelector('[data-action="resume"]') as HTMLElement
    expect(resumeBtn).not.toBeNull()
    expect(mounted.container.textContent ?? '').not.toContain(SUSPENDED_TOKEN) // detail: token used internally, not shown
    resumeBtn.click()
    await settle()
    expect(confirmSpy).toHaveBeenCalled() // confirm-gated (side-effects warning)
    expect(client.resumeAutomation).toHaveBeenCalledWith(SUSPENDED_TOKEN)
    expect(client.getAutomationRun).toHaveBeenCalledTimes(2) // expand + post-resume reload
    confirmSpy.mockRestore()
  })

  it('A6-2: cancelling the resume confirm does NOT call resumeAutomation', async () => {
    const confirmSpy = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue(new Error('cancel'))
    const client = makeClient({
      listAutomationRuns: vi.fn().mockResolvedValue([SUSPENDED_LIST]),
      getAutomationRun: vi.fn().mockResolvedValue(SUSPENDED_DETAIL),
      resumeAutomation: vi.fn(),
    })
    mounted = mount(client)
    await settle()
    ;(mounted.container.querySelector('[data-run-id="axe_s"]') as HTMLElement).click()
    await settle()
    ;(mounted.container.querySelector('[data-action="resume"]') as HTMLElement).click()
    await settle()
    expect(confirmSpy).toHaveBeenCalled()
    expect(client.resumeAutomation).not.toHaveBeenCalled()
    confirmSpy.mockRestore()
  })

  it('A6-2: a discriminated resume error (409 RULE_CHANGED) maps to an INLINE message, not a toast', async () => {
    const confirmSpy = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const err = Object.assign(new Error('x'), { code: 'RULE_CHANGED' })
    const client = makeClient({
      listAutomationRuns: vi.fn().mockResolvedValue([SUSPENDED_LIST]),
      getAutomationRun: vi.fn().mockResolvedValue(SUSPENDED_DETAIL),
      resumeAutomation: vi.fn().mockRejectedValue(err),
    })
    mounted = mount(client)
    await settle()
    ;(mounted.container.querySelector('[data-run-id="axe_s"]') as HTMLElement).click()
    await settle()
    ;(mounted.container.querySelector('[data-action="resume"]') as HTMLElement).click()
    await settle()
    const inline = mounted.container.querySelector('[data-field="resume-error"]')
    expect(inline).not.toBeNull()
    expect(inline?.textContent ?? '').toContain('changed') // RULE_CHANGED → localized inline message
    confirmSpy.mockRestore()
  })

  // #5803: resumeExecution() refuses a rule whose sheet is soft-deleted with 409 SHEET_DELETED, before the
  // single-use token is claimed. The view must show its own localized copy, not the raw English sentence.
  const RESUME_SHEET_DELETED_SERVER_TEXT = "SHEET_DELETED: the rule's sheet has been deleted; suspended execution not resumed."
  for (const locale of [
    { name: 'zh', set: 'zh-CN', expected: '规则所在的表已被删除，未恢复执行。请先恢复该表后重试。' },
    { name: 'en', set: 'en', expected: "The rule's sheet has been deleted, so nothing was resumed. Restore the sheet and try again." },
  ] as const) {
    it(`#5803 (${locale.name}): a 409 SHEET_DELETED resume refusal renders the sheet-deleted copy inline`, async () => {
      useLocale().setLocale(locale.set)
      const confirmSpy = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
      const err = Object.assign(new Error(RESUME_SHEET_DELETED_SERVER_TEXT), { code: 'SHEET_DELETED' })
      const client = makeClient({
        listAutomationRuns: vi.fn().mockResolvedValue([SUSPENDED_LIST]),
        getAutomationRun: vi.fn().mockResolvedValue(SUSPENDED_DETAIL),
        resumeAutomation: vi.fn().mockRejectedValue(err),
      })
      mounted = mount(client)
      await settle()
      ;(mounted.container.querySelector('[data-run-id="axe_s"]') as HTMLElement).click()
      await settle()
      ;(mounted.container.querySelector('[data-action="resume"]') as HTMLElement).click()
      await settle()
      expect(client.resumeAutomation).toHaveBeenCalledTimes(1)
      const inline = mounted.container.querySelector('[data-field="resume-error"]')
      expect(inline?.textContent ?? '').toBe(locale.expected)
      expect(mounted.container.textContent).not.toContain(RESUME_SHEET_DELETED_SERVER_TEXT)
      confirmSpy.mockRestore()
      useLocale().setLocale('en')
    })
  }
})

// 客户反馈 2026-09-24 #3 final review F1 — the step result used to be rendered as raw one-line JSON, so a zh
// admin read `"reason":"target_record_missing"`. Recognised values-free codes render as a sentence, and the
// code key is dropped from the JSON line (ids stay raw).
describe('AutomationExecutionsView — values-free step reasons render as copy (F1)', () => {
  const REASON_DETAIL: AutomationRunView = {
    ...RUN_DETAIL,
    id: 'axe_1',
    status: 'skipped',
    statusLegacy: 'skipped',
    steps: [
      { id: 'axe_1:step:0', executionId: 'axe_1', stepKey: '0', status: 'skipped', upstreamJobId: null, result: { recordId: 'rec_gone', sheetId: 'sheet-a', reason: 'target_record_missing' } },
      { id: 'axe_1:step:1', executionId: 'axe_1', stepKey: '1', status: 'resolved', upstreamJobId: 'axe_1:step:0', result: { approvalInstanceId: 'ai_1', backwriteSkipped: 'target_record_missing' } },
      { id: 'axe_1:step:2', executionId: 'axe_1', stepKey: '2', status: 'skipped', upstreamJobId: 'axe_1:step:1', result: { reason: 'APPROVAL_FWB_WRITEBACK_ENABLED is OFF' } },
    ],
  }

  for (const locale of [
    { name: 'zh', set: 'zh-CN', skipped: '触发记录已不存在，已跳过（未做任何修改）', backwrite: '审批结果未写回：触发记录已不存在（未做任何修改）' },
    { name: 'en', set: 'en', skipped: 'The trigger record no longer exists; skipped (nothing was changed).', backwrite: 'Approval result not written back: the trigger record no longer exists (nothing was changed).' },
  ] as const) {
    it(`${locale.name}: the reason sentences replace the internal code, ids stay, unknown reasons stay raw`, async () => {
      useLocale().setLocale(locale.set)
      const client = makeClient({ getAutomationRun: vi.fn().mockResolvedValue(REASON_DETAIL) })
      mounted = mount(client)
      await settle()
      ;(mounted.container.querySelector('[data-run-id="axe_1"]') as HTMLElement).click()
      await settle()

      const reasons = [...mounted.container.querySelectorAll('[data-field="step-reason"]')].map((el) => el.textContent?.trim())
      expect(reasons).toEqual([locale.skipped, locale.backwrite])
      const outputs = [...mounted.container.querySelectorAll('[data-field="step-output"]')].map((el) => el.textContent?.trim() ?? '')
      expect(outputs).toHaveLength(3)
      expect(outputs[0]).toContain('rec_gone')
      expect(outputs[1]).toContain('ai_1')
      for (const text of outputs.slice(0, 2)) expect(text).not.toContain('target_record_missing')
      // Positive control: a reason this change does not know is left exactly as before.
      expect(outputs[2]).toContain('APPROVAL_FWB_WRITEBACK_ENABLED is OFF')
      useLocale().setLocale('en')
    })
  }
})

// 客户反馈 2026-10-21 item 1 follow-up: the admin runs page renders the same step error line as the rule log —
// a legacy `DingTalk account not linked for users: <ids>` error never shows the ids, and zh shows the count
// sentence without the English error line.
describe('AutomationExecutionsView — DingTalk person-message step errors never render user ids', () => {
  const DINGTALK_DETAIL: AutomationRunView = {
    ...RUN_DETAIL,
    id: 'axe_1',
    status: 'skipped',
    statusLegacy: 'skipped',
    steps: [
      { id: 'axe_1:step:0', executionId: 'axe_1', stepKey: '0', status: 'skipped', upstreamJobId: null, error: 'DingTalk account not linked for users: user_fake_old_a', result: { notifiedUsers: 0, skippedRecipientCount: 1, skippedUserIds: ['user_fake_old_a'] } },
      { id: 'axe_1:step:1', executionId: 'axe_1', stepKey: '1', status: 'skipped', upstreamJobId: 'axe_1:step:0', error: 'No DingTalk recipient was reached: 1 skipped (not linked: 1, inactive: 0, not found: 0) (DINGTALK_RECIPIENTS_UNREACHABLE)', result: { reason: 'dingtalk_recipients_unreachable', notifiedUsers: 0, skippedRecipientCount: 1, skippedUserIds: ['user_fake_new_b'], skippedReasonCounts: { notLinked: 1, inactive: 0, notFound: 0 } } },
    ],
  }

  it('zh: legacy error becomes the values-free sentence; the unreachable step shows only the Chinese count sentence', async () => {
    useLocale().setLocale('zh-CN')
    const client = makeClient({ getAutomationRun: vi.fn().mockResolvedValue(DINGTALK_DETAIL) })
    mounted = mount(client)
    await settle()
    ;(mounted.container.querySelector('[data-run-id="axe_1"]') as HTMLElement).click()
    await settle()

    const errors = [...mounted.container.querySelectorAll('[data-field="step-error"]')].map((el) => el.textContent?.trim())
    expect(errors).toEqual(['有收件人未绑定钉钉（旧记录，未列出具体用户）。'])
    const text = mounted.container.textContent ?? ''
    expect(text).toContain('0 人收到：1 人未绑定钉钉。')
    for (const value of ['user_fake_old_a', 'user_fake_new_b', 'not linked for users', 'No DingTalk recipient was reached']) expect(text).not.toContain(value)
    useLocale().setLocale('en')
  })
})

// R-69 1b-iii (I4 verifier F1): the admin runs page renders a run_integration_job step exactly as the rule's run log
// does — outcome/reason sentences and one line per project unit. The step output JSON (each unit's scopeKey carries
// the tenant id) and the English executor error line are never rendered, and the snapshot pane shows the action's
// server-stamped binding (creator principal id + tenant id) as a fixed marker.
describe('AutomationExecutionsView — run_integration_job steps render values-free', () => {
  const TENANT_SENTINEL = 'tenant-sentinel-zz'
  const PRINCIPAL_SENTINEL = 'principal-sentinel-yy'
  const RUN_ID_SENTINEL = 'run-id-sentinel-ww'
  function unitOutput(projectNo: string, outcome: string, reason: string, extra: Record<string, unknown> = {}) {
    return { projectNo, scopeKey: `stock_prep_pull:${TENANT_SENTINEL}:${projectNo}`, outcome, reason, confirmed: outcome === 'succeeded', durationMs: 5, ...extra }
  }
  const RIJ_OUTPUT = {
    outcome: 'outcome_unknown',
    reason: 'timeout_unsettled',
    units: [
      unitOutput('P-1', 'succeeded', 'ready', { summary: { status: 'succeeded', runId: RUN_ID_SENTINEL, counts: { read: 12 } } }),
      unitOutput('P-2', 'outcome_unknown', 'timeout_unsettled', { cause: 'timeout' }),
    ],
    durationMs: 9,
  }
  const RIJ_SNAPSHOT = {
    id: 'rule-1',
    name: 'Nightly pull',
    actions: [
      { type: 'send_notification', config: { message: 'kept-as-is' } },
      { type: 'run_integration_job', config: { job: { kind: 'stock_prep_pull', projectNos: ['P-1', 'P-2'], applyMode: 'dry_run_only' }, timeoutMs: 1800000, binding: { principalId: PRINCIPAL_SENTINEL, tenantId: TENANT_SENTINEL } } },
    ],
  }
  function rijDetail(ruleSnapshot: unknown): AutomationRunView {
    return {
      ...RUN_DETAIL,
      id: 'axe_1',
      status: 'failed',
      statusLegacy: 'failed',
      ruleSnapshot,
      steps: [
        { id: 'axe_1:job:0', executionId: 'axe_1', stepKey: '0', status: 'resolved', upstreamJobId: null, result: { notified: 1 } },
        { id: 'axe_1:job:1', executionId: 'axe_1', stepKey: '1', status: 'failed', upstreamJobId: 'axe_1:job:0', error: 'run_integration_job outcome_unknown (timeout_unsettled)', result: RIJ_OUTPUT },
      ],
    }
  }
  async function expandRij(ruleSnapshot: unknown) {
    const client = makeClient({ getAutomationRun: vi.fn().mockResolvedValue(rijDetail(ruleSnapshot)) })
    mounted = mount(client)
    await settle()
    ;(mounted.container.querySelector('[data-run-id="axe_1"]') as HTMLElement).click()
    await settle()
    return mounted.container
  }

  it('step: sentences and per-project lines only — no output JSON, no scopeKey, no runId, no English error line', async () => {
    const c = await expandRij(RIJ_SNAPSHOT)
    const steps = [...c.querySelectorAll('.automation-runs__step')]
    expect(steps).toHaveLength(2)
    const rij = steps[1]
    expect(rij.querySelector('[data-field="step-reason"]')?.textContent?.trim()).toBe('Outcome unknown (timed out and not yet settled)')
    expect([...rij.querySelectorAll('[data-field="step-unit"]')].map((el) => el.textContent?.trim())).toEqual([
      'P-1: Succeeded (dry run) (dry run ready) · read 12',
      'P-2: Outcome unknown (timed out and not yet settled)',
    ])
    expect(rij.querySelector('[data-field="step-output"]')).toBeNull()
    expect(rij.querySelector('[data-field="step-error"]')).toBeNull()
    const stepText = rij.textContent ?? ''
    for (const value of [TENANT_SENTINEL, 'scopeKey', RUN_ID_SENTINEL, 'run_integration_job outcome_unknown']) expect(stepText).not.toContain(value)
    // Positive control: the other action's step still renders its output as before.
    expect(steps[0].querySelector('[data-field="step-output"]')?.textContent ?? '').toContain('notified')
  })

  it('snapshot pane: the binding is a fixed marker; the rest of the snapshot is unchanged', async () => {
    const c = await expandRij(RIJ_SNAPSHOT)
    const snapshotText = c.querySelector('[data-field="rule-snapshot"]')?.textContent ?? ''
    expect(snapshotText).toContain('[server-stamped]')
    expect(snapshotText).toContain('kept-as-is')
    expect(snapshotText).toContain('dry_run_only')
    expect(c.textContent ?? '').not.toContain(TENANT_SENTINEL)
    expect(c.textContent ?? '').not.toContain(PRINCIPAL_SENTINEL)
  })

  it('a condition-branch failure reads as a sentence, and bindings inside branches are masked without changing the snapshot', async () => {
    useLocale().setLocale('zh-CN')
    const nestedSnapshot = {
      id: 'rule-1',
      name: 'Nightly pull',
      actions: [
        {
          type: 'condition_branch',
          config: {
            note: 'branch-kept',
            branches: [
              {
                key: 'a',
                label: 'kept-label',
                actions: [
                  {
                    type: 'call_connection',
                    config: { inputs: { key: 'kept-nested' }, binding: { principalId: PRINCIPAL_SENTINEL, tenantId: TENANT_SENTINEL } },
                  },
                  {
                    type: 'condition_branch',
                    config: {
                      branches: [
                        {
                          key: 'inner',
                          actions: [{ type: 'send_notification', config: { message: 'sibling-kept', binding: 'notify-binding-kept' } }],
                        },
                      ],
                      defaultBranch: {
                        key: 'inner-default',
                        actions: [
                          { type: 'run_integration_job', config: { job: { kind: 'stock_prep_pull' }, binding: { tenantId: TENANT_SENTINEL } } },
                        ],
                      },
                    },
                  },
                ],
              },
            ],
            defaultBranch: {
              key: 'fallback',
              actions: [
                { type: 'call_connection', config: { note: 'default-kept', binding: { principalId: PRINCIPAL_SENTINEL } } },
              ],
            },
          },
        },
      ],
    }
    const before = JSON.stringify(nestedSnapshot)
    const branchRun: AutomationRunView = {
      ...RUN_DETAIL,
      status: 'failed',
      statusLegacy: 'failed',
      ruleSnapshot: nestedSnapshot,
      steps: [
        {
          id: 'axe_1:step:0',
          executionId: 'axe_1',
          stepKey: '0',
          status: 'failed',
          upstreamJobId: null,
          error: 'failed(source_error)',
          // Its own step is named here, but no row of it came along.
          result: { matched: true, selectedBranchKey: 'few', selectedBranchLabel: '少量', branchSteps: [{ actionType: 'call_connection', status: 'failed', output: { outcome: 'failed', reason: 'source_error' } }] },
        },
      ],
    }
    const client = makeClient({
      listAutomationRuns: vi.fn().mockResolvedValue([branchRun]),
      getAutomationRun: vi.fn().mockResolvedValue(branchRun),
    })
    mounted = mount(client)
    await settle()
    ;(mounted.container.querySelector('[data-run-id="axe_1"]') as HTMLElement).click()
    await settle()

    const error = mounted.container.querySelector('[data-field="step-error"]')?.textContent?.trim()
    expect(error).toBe('执行失败：数据来源返回错误')
    expect(error).not.toContain('failed(source_error)')
    const snapshotText = mounted.container.querySelector('[data-field="rule-snapshot"]')?.textContent ?? ''
    expect(snapshotText).toContain('[server-stamped]')
    expect(snapshotText).toContain('kept-nested')
    expect(snapshotText).toContain('default-kept')
    expect(snapshotText).toContain('sibling-kept')
    expect(snapshotText).toContain('notify-binding-kept')
    expect(snapshotText).toContain('branch-kept')
    expect(snapshotText.match(/\[server-stamped\]/g)).toHaveLength(3)
    expect(mounted.container.textContent ?? '').not.toContain(TENANT_SENTINEL)
    expect(mounted.container.textContent ?? '').not.toContain(PRINCIPAL_SENTINEL)
    expect(JSON.stringify(nestedSnapshot)).toBe(before)
    useLocale().setLocale('en')
  })

  it('fail-closed floor: without a usable rule snapshot, a result carrying units still never renders as JSON', async () => {
    const c = await expandRij(null)
    const rij = [...c.querySelectorAll('.automation-runs__step')][1]
    expect(rij.querySelector('[data-field="step-output"]')).toBeNull()
    expect(rij.querySelector('[data-field="step-reason"]')?.textContent?.trim()).toBe('Outcome unknown (timed out and not yet settled)')
    expect(c.textContent ?? '').not.toContain(TENANT_SENTINEL)
  })
})
