import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseApprovalNotificationLink } from '../../../../apps/web/src/multitable/utils/approval-notification-link'
import { Logger } from '../../src/core/logger'
import { createRowFillService } from '../../src/integration/automation-row-fill'
import * as previews from '../../src/integration/automation-steps-preview'
import { EventBus } from '../../src/integration/events/event-bus'
import { AutomationApprovalBridgeService } from '../../src/multitable/automation-approval-bridge-service'
import type { ExecutionLedgerKind } from '../../src/multitable/automation-execution-ledger'
import type { AutomationExecution } from '../../src/multitable/automation-executor'
import type { ScheduleCallback } from '../../src/multitable/automation-scheduler'
import { AutomationService, runAutomationPreviewTransaction, toExecutorRule, type AutomationQueryFn, type AutomationRule } from '../../src/multitable/automation-service'
import { AutomationSuspensionService, computeActionFingerprint } from '../../src/multitable/automation-suspension-service'
import { buildApprovalCompletionEvent } from '../../src/services/ApprovalCompletionEvent'

const flag = 'AUTOMATION_RULE_FAILURE_NOTIFY_ENABLED'
const started = '2026-12-27T00:00:00.000Z'
// A wait in legacy mode deterministically fails without a database or external call.
const stored: AutomationRule = {
  id: 'rule_a', sheet_id: 'sheet_a', name: '每日核对', created_by: 'creator',
  trigger_type: 'schedule.cron', trigger_config: {}, action_type: 'wait_for_callback', action_config: {},
  enabled: true, created_at: started, updated_at: started,
}
const rule = toExecutorRule(stored)
const event = { recordId: 'private_record', actorId: 'other', data: { note: 'private_value' } }
const stepError = 'private_error with private_value and private_connection'
function failed(): AutomationExecution {
  return {
    id: 'run', ruleId: rule.id, triggeredBy: 'event', triggeredAt: started, triggerEvent: event,
    status: 'failed', error: stepError,
    steps: [{ actionType: 'call_connection', status: 'failed', error: stepError, output: event.data }],
  }
}

function harness(options: {
  member?: string
  active?: boolean
  roster?: () => Promise<void>
  insert?: () => Promise<void>
} = {}) {
  const order: string[] = []
  const member = options.member ?? rule.createdBy
  // Exercise the real roster resolver, eligibility filter and notification INSERT.
  const query = vi.fn<Parameters<AutomationQueryFn>, ReturnType<AutomationQueryFn>>(async (sql, params) => {
    if (sql.includes('WITH user_candidates AS')) {
      order.push('roster')
      await options.roster?.()
      return { rows: params?.[0] === rule.sheetId ? [{
        subject_type: 'user', subject_id: member, user_is_active: options.active ?? true,
        permission_codes: ['multitable:read'],
      }] : [] }
    }
    if (sql.includes('FROM user_permissions up')) {
      return { rows: [{ user_id: member, permission_code: 'multitable:read' }] }
    }
    if (sql.includes('INSERT INTO meta_record_subscription_notifications')) {
      order.push('insert')
      await options.insert?.()
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('SELECT enabled FROM automation_rules')) return { rows: [{ enabled: true }] }
    if (sql.includes('FROM meta_sheets')) return { rows: [{ deleted_at: null }] }
    return { rows: [] }
  })
  const bus = new EventBus()
  const service = new AutomationService(bus, {} as never, query)
  const emit = vi.spyOn(bus, 'emit')
  const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
  const log = async (run: AutomationExecution) => { order.push('log-' + run.status) }
  const record = vi.spyOn(service.logs, 'record').mockImplementation(log)
  const update = vi.spyOn(service.logs, 'updateRecordedExecution').mockImplementation(log)
  vi.spyOn(service.jobs, 'lifecycleFor').mockReturnValue({
    onStart: async () => {}, onSettled: async () => {}, onSkipped: async () => {},
  })
  const inserts = () => query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO meta_record_subscription_notifications'))
  const rows = () => inserts().flatMap(([, params]) => JSON.parse(String(params?.[0])) as Array<{
    id: string; sheet_id: string; record_id: string; event_type: 'notification.sent'; message: string
  }>)
  return { service, query, order, emit, warn, record, update, inserts, rows }
}

beforeEach(() => { vi.stubEnv(flag, 'true') })
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('live automation failure notices', () => {
  it.each([undefined, 'false', 'TRUE', '1', ' true', 'true '])('adds no SQL with the switch set to %s at execution time', async (value) => {
    const h = harness()
    if (value === undefined) delete process.env[flag]
    else vi.stubEnv(flag, value)
    expect((await h.service.executeRule(rule, event)).status).toBe('failed')
    await h.service.drainCompletionConsumers()
    expect(h.order).toEqual(['log-failed'])
    expect(h.query).not.toHaveBeenCalled()
    expect(h.warn).not.toHaveBeenCalled()
  })

  it('logs first and inserts exactly one single-line, sheet-bound notice without step or record data', async () => {
    const h = harness()
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(started))
    const run = failed()
    vi.spyOn(h.service.exec, 'execute').mockResolvedValue(run)
    const name = '  每\n日\u0000核\u0085对\u2028\u202e' + '表'.repeat(55) + '📋多余  '
    expect(await h.service.executeRule({ ...rule, name }, event)).toBe(run)
    await h.service.drainCompletionConsumers()
    expect(h.order).toEqual(['log-failed', 'roster', 'insert'])
    expect(h.emit).not.toHaveBeenCalled()
    expect(h.inserts()[0][0]).toContain('ON CONFLICT (id) DO NOTHING')
    expect(h.inserts()[0][2]).toEqual({ timeoutMs: 2_000 })
    const bucket = Math.floor(Date.parse(started) / 21_600_000)
    const id = createHash('sha256').update(JSON.stringify(['inbox', 'automation-rule-failure:rule_a:' + bucket, 'creator'])).digest('hex').slice(0, 32)
    expect(h.rows()).toEqual([{
      id, sheet_id: 'sheet_a', record_id: '', user_id: 'creator', event_type: 'notification.sent',
      actor_id: null, revision_id: null, comment_id: null,
      message: '自动化规则「每日核对' + '表'.repeat(55) + '📋」运行失败，请到「更多 → 自动化运行」查看。',
    }])
    const row = h.rows()[0]
    expect(parseApprovalNotificationLink({
      sheetId: row.sheet_id, recordId: row.record_id, eventType: row.event_type, message: row.message,
    })).toBeNull()
  })

  it('waits for the final workflow job log update and labels an empty rule name', async () => {
    const h = harness()
    const run = await h.service.executeRule({
      ...rule, name: '   ', executionMode: 'workflow_job_v1', actions: [{ type: 'send_notification', config: {} }],
    }, event)
    await h.service.drainCompletionConsumers()
    expect(run.status).toBe('failed')
    expect(h.order).toEqual(['log-running', 'log-failed', 'roster', 'insert'])
    expect(h.rows()[0].message).toContain('「未命名」')
  })

  it('uses the same ID across services until the six-hour boundary and separates other rules', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(started))
    const a = harness()
    const b = harness()
    await a.service.executeRule(rule, event)
    await a.service.drainCompletionConsumers()
    now.mockReturnValue(Date.parse(started) + 21_599_999)
    await b.service.executeRule(rule, event)
    await b.service.drainCompletionConsumers()
    await b.service.executeRule({ ...rule, id: 'rule_b' }, event)
    await b.service.drainCompletionConsumers()
    now.mockReturnValue(Date.parse(started) + 21_600_000)
    await a.service.executeRule(rule, event)
    await a.service.drainCompletionConsumers()
    expect(a.rows()[0].id).toBe(b.rows()[0].id)
    expect(a.rows()[0].id).not.toBe(b.rows()[1].id)
    expect(a.rows()[0].id).not.toBe(a.rows()[1].id)
  })

  it.each(['missing', 'inactive', 'outside', 'unreadable'])('warns once without values when the creator or roster is %s', async (reason) => {
    const h = harness({
      member: reason === 'outside' ? 'other' : rule.createdBy,
      active: reason !== 'inactive',
      roster: async () => { if (reason === 'unreadable') throw new Error(stepError) },
    })
    await h.service.executeRule({ ...rule, createdBy: reason === 'missing' ? '  ' : rule.createdBy }, event)
    await h.service.drainCompletionConsumers()
    expect(h.order).toEqual(reason === 'missing' ? ['log-failed'] : ['log-failed', 'roster'])
    expect(h.warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(h.warn.mock.calls)).not.toMatch(/private_|rule_a|sheet_a|每日核对|other/)
  })

  it('preserves the failed result and drains a late INSERT rejection during shutdown', async () => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const h = harness({ insert: async () => { await pending; throw new Error(stepError) } })
    const run = failed()
    vi.spyOn(h.service.exec, 'execute').mockResolvedValue(run)
    const result = await h.service.executeRule(rule, event)
    let drained = false
    const stop = h.service.shutdown().then(() => { drained = true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(h.order).toEqual(['log-failed', 'roster', 'insert'])
    expect(drained).toBe(false)
    release()
    await stop
    expect(result).toEqual(failed())
    expect(h.warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain('private_')
  })

  it('bounds roster SQL and stops before the next query if the budget expires', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0)
    const h = harness({ roster: async () => { now.mockReturnValue(2_001) } })
    await h.service.executeRule(rule, event)
    await h.service.drainCompletionConsumers()
    expect(h.query).toHaveBeenCalledTimes(1)
    expect(h.query.mock.calls[0][2]).toEqual({ timeoutMs: 2_000 })
    expect(h.warn).toHaveBeenCalledTimes(1)
  })

  it('does not start the roster lookup when execution logging fails', async () => {
    const h = harness()
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
    h.record.mockRejectedValueOnce(new Error('log failed'))
    expect((await h.service.executeRule(rule, event)).status).toBe('failed')
    expect(h.query).not.toHaveBeenCalled()
  })

  it('sends only after a scheduled fire gets past the retryable preflight and actually fails', async () => {
    const h = harness()
    const { scheduler } = h.service as unknown as { scheduler: { callback: ScheduleCallback } }
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.query.mockRejectedValueOnce(new Error('preflight'))
    expect(await scheduler.callback(rule)).toBe('retry')
    expect(h.order).toEqual([])
    expect(await scheduler.callback(rule)).toBeUndefined()
    await h.service.drainCompletionConsumers()
    expect(h.order).toEqual(['log-failed', 'roster', 'insert'])
  })
})

describe('runs excluded from failure notices', () => {
  it('leaves successful, skipped and suspended workflow runs alone', async () => {
    const h = harness()
    const execute = vi.spyOn(h.service.exec, 'execute')
    for (const status of ['success', 'skipped'] as const) {
      execute.mockResolvedValueOnce({ ...failed(), status, steps: [], error: undefined })
      await h.service.executeRule(rule, event)
    }
    vi.spyOn(AutomationSuspensionService.prototype, 'create').mockResolvedValue('wait')
    const suspended = await h.service.executeRule({ ...rule, executionMode: 'workflow_job_v1' }, event)
    expect(suspended.status).toBe('running')
    expect(suspended.finishedAt).toBeUndefined()
    await h.service.drainCompletionConsumers()
    expect(h.query).not.toHaveBeenCalled()
  })

  it('excludes simulation, test ledgers and manual retries independently of the trigger', async () => {
    const h = harness()
    vi.spyOn(h.service.exec, 'execute').mockResolvedValueOnce(failed())
    await h.service.executeRule(rule, event, undefined, 'simulate')
    await h.service.executeRule(rule, event, undefined, 'live', { ledgerKind: 'test_run' })
    await h.service.executeRule(rule, event, { rerunOfExecutionId: 'original', initiatedBy: 'admin' })
    await h.service.drainCompletionConsumers()
    expect(h.order).toEqual(['log-failed', 'log-failed', 'log-failed'])
    expect(h.query).not.toHaveBeenCalled()
  })

  it.each(['manual_test', 'integration_preview', 'steps_preview', 'row_fill', 'button'])('ignores a failed %s origin even with the default ledger', async (origin) => {
    const h = harness()
    await h.service.executeRule(rule, { ...event, _triggeredBy: origin })
    await h.service.drainCompletionConsumers()
    expect(h.order).toEqual(['log-failed'])
    expect(h.query).not.toHaveBeenCalled()
  })

  it.each(['simulate', 'real_fire'] as const)('does not notify for a failed %s test run', async (mode) => {
    const h = harness()
    vi.spyOn(h.service, 'getRule').mockResolvedValue(stored)
    if (mode === 'simulate') vi.spyOn(h.service.exec, 'execute').mockResolvedValueOnce({ ...failed(), triggeredBy: 'manual_test' })
    const result = await h.service.testRun(rule.id, rule.sheetId, {
      mode, confirmSideEffects: true, testRunOperationId: 'trial', actorId: 'admin', sampleRecord: event,
    })
    expect(result.status).toBe('failed')
    await h.service.drainCompletionConsumers()
    expect(h.order).toEqual(['log-failed'])
  })

  it('keeps failed synthetic previews, step previews and editor row fills out of live delivery', async () => {
    const h = harness()
    const scope = { sheetId: rule.sheetId, ruleId: rule.id, actorId: 'editor', tenantId: 'tenant' }
    h.service.replaceSyntheticPreviewRuntimeForTest({
      enabled: () => true, inFlight: () => 0, stop: async () => {},
      run: async () => { throw new Error('preview failed') },
    })
    await expect(h.service.previewIntegrationPlan(scope, {})).rejects.toThrow('preview failed')
    const preview = vi.spyOn(previews, 'runStepsPreview').mockResolvedValue({ outcome: 'failed', reason: 'source_error', steps: [] })
    await h.service.previewSteps(scope, {}, { readRow: async () => null })
    vi.stubEnv('INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED', 'true')
    vi.stubEnv('AUTOMATION_STEP_OUTPUTS_ENABLED', 'true')
    vi.stubEnv('INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED', 'true')
    vi.stubEnv('INTEGRATION_AUTOMATION_ROW_FILL_ENABLED', 'true')
    const fills = createRowFillService(h.service, runAutomationPreviewTransaction)
    const result = await fills.runRowFill(scope, { recordId: event.recordId }, {
      req: {} as never, writeBack: {} as never, clientSignal: new AbortController().signal,
    })
    expect(result).toEqual({ fill: { ready: false, reason: 'unavailable' } })
    expect(preview).toHaveBeenCalledTimes(2)
    await h.service.shutdown()
    expect(h.query).not.toHaveBeenCalled()
  })
})

// Resume through the public entry points. The tail fails locally because send_notification has no recipients.
async function finishSuspended(
  lane: 'callback' | 'approved' | 'rejected',
  ledgerKind: ExecutionLedgerKind = 'execution',
  retry = false,
) {
  const h = harness()
  const current: AutomationRule = {
    ...stored, execution_mode: 'workflow_job_v1',
    actions: [
      { type: lane === 'callback' ? 'wait_for_callback' : 'start_approval', config: {} },
      { type: 'send_notification', config: {} },
    ],
  }
  const run: AutomationExecution = {
    id: 'run', ruleId: rule.id, triggeredBy: 'schedule', triggeredAt: started, status: 'running', steps: [],
    rerunOfExecutionId: retry ? 'original' : undefined,
  }
  vi.spyOn(h.service, 'getRule').mockResolvedValue(current)
  vi.spyOn(h.service.logs, 'getById').mockImplementation(async (id) => id === run.id ? run : undefined)
  const wait = {
    id: 'wait', executionId: run.id, rootExecutionId: run.rerunOfExecutionId ?? run.id,
    ruleId: rule.id, sheetId: rule.sheetId, recordId: null, stepIndex: 0, triggerEvent: {}, ledgerKind,
    actionFingerprint: computeActionFingerprint(toExecutorRule(current).actions),
  }
  if (lane === 'callback') {
    vi.spyOn(AutomationSuspensionService.prototype, 'findByToken').mockResolvedValue({
      ...wait, resumeToken: 'wait', status: 'pending', reason: 'external_event', resumeCursor: { kind: 'top_level' },
    })
    vi.spyOn(AutomationSuspensionService.prototype, 'claim').mockResolvedValue(true)
    await h.service.resumeExecution('wait', 'admin')
  } else {
    vi.spyOn(AutomationApprovalBridgeService.prototype, 'claimCompletion').mockResolvedValue({
      kind: 'claimed', row: {
        ...wait, status: 'resumed', outcome: lane, fence: '0', idempotencyKey: 'approval',
        approvalInstanceId: 'approval', approvalRequestNo: null, approvalTemplateId: 'template', approvalPublishedDefinitionId: null,
      },
    })
    await h.service.handleApprovalCompletionEvent(buildApprovalCompletionEvent({
      instance: { id: 'approval' },
      transition: {
        action: lane === 'approved' ? 'approve' : 'reject', fromStatus: 'pending', toStatus: lane,
        fromVersion: 1, toVersion: 2, nodeKey: null,
      },
    }), {})
  }
  await h.service.drainCompletionConsumers()
  expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }))
  expect(run.steps.map((step) => step.status)).toEqual(lane === 'rejected' ? ['failed', 'skipped'] : ['success', 'failed'])
  return h
}

describe.each(['callback', 'approved', 'rejected'] as const)('suspended run ending via %s', (lane) => {
  it('notifies the creator once after the terminal update', async () => {
    const h = await finishSuspended(lane)
    expect(h.order).toEqual(['log-failed', 'roster', 'insert'])
    expect(h.rows()).toEqual([expect.objectContaining({ user_id: 'creator', sheet_id: rule.sheetId })])
  })

  it('retains the test ledger exclusion', async () => {
    const h = await finishSuspended(lane, 'test_run')
    expect(h.order).toEqual(['log-failed'])
  })

  it('retains the manual retry exclusion', async () => {
    const h = await finishSuspended(lane, 'execution', true)
    expect(h.order).toEqual(['log-failed'])
  })
})
