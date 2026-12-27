import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

// Transport/intent harness; connection-stop enforcement is covered by dedicated real-DB tests.
vi.mock('../../src/directory/connection-disable', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/directory/connection-disable')>(),
  withDingTalkConnectionOperation: (_key: string, perform: () => Promise<unknown>) => perform(),
}))

import { evaluateCondition, evaluateConditions, type AutomationCondition, type ConditionGroup } from '../../src/multitable/automation-conditions'
import { AutomationExecutor, truncateDingTalkMessageText, AUTOMATION_NO_RECIPIENTS_ERROR, DINGTALK_RECIPIENTS_UNREACHABLE_REASON, type AutomationRule, type AutomationDeps, type AutomationExecution } from '../../src/multitable/automation-executor'
import { AutomationScheduler, cronHasNoMatchingDay, nextCronOccurrenceMs, parseCronToIntervalMs } from '../../src/multitable/automation-scheduler'
import { matchesTrigger, TRIGGER_TYPE_BY_EVENT, ALL_TRIGGER_TYPES } from '../../src/multitable/automation-triggers'
import type { AutomationTrigger, AutomationTriggerType } from '../../src/multitable/automation-triggers'
import { EventBus } from '../../src/integration/events/event-bus'
import { __resetDingTalkAppAccessTokenCacheForTests } from '../../src/integrations/dingtalk/client'
import { encryptStoredSecretValue } from '../../src/security/encrypted-secrets'
import { ALL_ACTION_TYPES, type AutomationAction } from '../../src/multitable/automation-actions'

// ── DB mock for AutomationLogService ──────────────────────────────────────

const _executeResults: unknown[] = []
const _executeTakeFirstResults: unknown[] = []
const _valuesCalls: unknown[] = []
const _setCalls: unknown[] = [] // A6-1: captures updateTable().set(...) payloads (job onSettled)

function makeChain(): Record<string, unknown> {
  const self: Record<string, unknown> = {}
  const chainFn = (..._args: unknown[]) => self
  const methods = [
    'selectFrom', 'selectAll', 'select', 'where', 'orderBy',
    'limit', 'offset', 'groupBy', 'insertInto', 'values',
    'onConflict', 'columns', 'doUpdateSet',
    'updateTable', 'set', 'deleteFrom', 'returningAll',
    'leftJoin',
  ]
  for (const m of methods) {
    self[m] = m === 'values'
      ? vi.fn((value: unknown) => { _valuesCalls.push(value); return self })
      : m === 'set'
        ? vi.fn((value: unknown) => { _setCalls.push(value); return self })
        : vi.fn(chainFn)
  }
  self.execute = vi.fn(async () => {
    return _executeResults.shift() ?? []
  })
  self.executeTakeFirst = vi.fn(async () => {
    return _executeTakeFirstResults.shift()
  })
  return self
}

const mockDb: Record<string, unknown> = {}
for (const m of ['selectFrom', 'insertInto', 'updateTable', 'deleteFrom']) {
  mockDb[m] = vi.fn(() => makeChain())
}

vi.mock('../../src/db/db', () => {
  const rootChain: Record<string, unknown> = {}
  for (const m of ['selectFrom', 'insertInto', 'updateTable', 'deleteFrom']) {
    rootChain[m] = vi.fn(() => makeChain())
  }
  return { db: rootChain }
})

import { AutomationLogService } from '../../src/multitable/automation-log-service'
import { AutomationRuleValidationError, AutomationService, toExecutorRule } from '../../src/multitable/automation-service'
import { deriveRuleActionSetFingerprint } from '../../src/multitable/automation-rule-fingerprint'
import {
  AUTOMATION_RETRY_LEDGER_RETENTION_MS,
  AUTOMATION_RETRY_LEDGER_SWEEP_INTERVAL_MS,
  automationRetryLedgerRetentionCutoffIso,
  claimFirstAutomationRetryAttempt,
  hasAutomationRetryLedgerEvidence,
  isTargetRecordMissingSkippedExecution,
  isWithinAutomationRetryWindow,
  realFireTestRunEligibility,
  retryLedgerFamiliesForActions,
} from '../../src/multitable/automation-retry-eligibility'
import { AutomationJobService } from '../../src/multitable/automation-job-service'
import { normalizeWorkflowJob } from '../../src/multitable/workflow-job-contract'

// ── Helpers ─────────────────────────────────────────────────────────────

function createMockRule(overrides: Partial<AutomationRule> = {}): AutomationRule {
  return {
    id: 'rule_1',
    name: 'Test Rule',
    sheetId: 'sheet_1',
    trigger: { type: 'record.created', config: {} },
    actions: [{ type: 'update_record', config: { fields: { status: 'done' } } }],
    enabled: true,
    createdBy: 'user_1',
    createdAt: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

// F9b: the rule-side send_notification HARD-REJECTS non-members before its durable write, using the
// SAME resolver as the button route (loadSheetMemberUserIdSet → listSheetPermissionCandidates). Mock
// deps must therefore model the member-roster SQL; an unmodelled roster resolves to the EMPTY set,
// i.e. fail-closed — which is the intended behaviour, not a fixture accident.
export const MOCK_SHEET_MEMBER_IDS = ['u1', 'u2', 'u3']

export function sheetMemberRosterRows(
  memberIds: string[],
  sqlText: string,
): { rows: unknown[]; rowCount: number } | null {
  if (/WITH user_candidates AS/i.test(sqlText)) {
    return {
      rows: memberIds.map((id) => ({
        subject_type: 'user',
        subject_id: id,
        user_name: id,
        user_email: `${id}@members.test`,
        user_is_active: true,
        permission_codes: ['multitable:read'],
      })),
      rowCount: memberIds.length,
    }
  }
  if (/FROM user_permissions up/i.test(sqlText)) {
    return {
      rows: memberIds.map((id) => ({ user_id: id, permission_code: 'multitable:read' })),
      rowCount: memberIds.length,
    }
  }
  return null
}

function createMockDeps(overrides: Partial<AutomationDeps> = {}): AutomationDeps {
  return {
    eventBus: new EventBus(),
    // NIT-1: a `meta_sheets` lookup must resolve an EXISTING sheet so the ②b cross-base write-gate can
    // resolve a base. Empty rows model a MISSING / soft-deleted sheet, which the gate now (correctly)
    // fail-closes on — that is NOT the same-base intent of these specs. Returning a UNIFORM base for
    // every sheet keeps trigger and target in the same base → no gate fires (do NOT vary the base, or a
    // `create_record { sheetId }` to a different sheet becomes cross-base-without-targetBaseId → rejected).
    queryFn: vi.fn(async (sql: unknown) => {
      if (typeof sql === 'string' && /FROM meta_sheets/i.test(sql)) {
        return { rows: [{ base_id: 'base_mock' }], rowCount: 1 }
      }
      // F9b member roster (see sheetMemberRosterRows): send_notification recipients must be members.
      if (typeof sql === 'string') {
        const roster = sheetMemberRosterRows(MOCK_SHEET_MEMBER_IDS, sql)
        if (roster) return roster
      }
      return { rows: [], rowCount: 0 }
    }),
    fetchFn: vi.fn(async () => new Response('OK', { status: 200 })) as unknown as typeof fetch,
    // G05: `send_webhook` is SSRF-gated and the gate resolves the target name. Inject a deterministic
    // PUBLIC resolution (TEST-NET-3, RFC 5737 — documentation-only, not routable) so these specs never
    // touch real DNS. The seam supplies ADDRESSES only; the gate still judges them.
    ssrfLookupFn: async () => [{ address: '203.0.113.10', family: 4 }],
    ...overrides,
  }
}

function createExecution(overrides: Partial<AutomationExecution> = {}): AutomationExecution {
  return {
    id: `axe_${Math.random().toString(36).slice(2)}`,
    ruleId: 'rule_1',
    triggeredBy: 'event',
    triggeredAt: new Date().toISOString(),
    status: 'success',
    steps: [],
    duration: 10,
    ...overrides,
  }
}

// The DingTalk app access-token cache is process-global (dingtalk client), so
// a token fetched by an earlier test would otherwise be served from cache and
// the next test's expected gettoken fetch would not fire — reset before every
// test so each starts from a fresh token fetch.
beforeEach(() => {
  __resetDingTalkAppAccessTokenCacheForTests()
})

// Find the DingTalk person-message send request by endpoint rather than a fixed
// mock.calls index, so the assertion survives changes to how many preceding
// requests (e.g. token fetches) happen before the send.
function findDingTalkPersonSend(fetchFn: ReturnType<typeof vi.fn>): [string, RequestInit] {
  const call = fetchFn.mock.calls.find((c) => String(c[0] ?? '').includes('asyncsend'))
  if (!call) throw new Error('expected a DingTalk asyncsend request')
  return call as [string, RequestInit]
}

// ═════════════════════════════════════════════════════════════════════════
// Condition Evaluation
// ═════════════════════════════════════════════════════════════════════════

describe('Condition Evaluation', () => {
  describe('evaluateCondition — equals', () => {
    it('returns true when field matches value', () => {
      expect(evaluateCondition({ fieldId: 'status', operator: 'equals', value: 'active' }, { status: 'active' })).toBe(true)
    })
    it('returns false when field does not match', () => {
      expect(evaluateCondition({ fieldId: 'status', operator: 'equals', value: 'active' }, { status: 'closed' })).toBe(false)
    })
    it('returns true for numeric equality', () => {
      expect(evaluateCondition({ fieldId: 'count', operator: 'equals', value: 42 }, { count: 42 })).toBe(true)
    })
  })

  describe('evaluateCondition — not_equals', () => {
    it('returns true when field differs', () => {
      expect(evaluateCondition({ fieldId: 'a', operator: 'not_equals', value: 1 }, { a: 2 })).toBe(true)
    })
    it('returns false when field matches', () => {
      expect(evaluateCondition({ fieldId: 'a', operator: 'not_equals', value: 1 }, { a: 1 })).toBe(false)
    })
  })

  describe('evaluateCondition — contains', () => {
    it('string contains substring', () => {
      expect(evaluateCondition({ fieldId: 'name', operator: 'contains', value: 'ell' }, { name: 'hello' })).toBe(true)
    })
    it('string does not contain substring', () => {
      expect(evaluateCondition({ fieldId: 'name', operator: 'contains', value: 'xyz' }, { name: 'hello' })).toBe(false)
    })
    it('array contains value', () => {
      expect(evaluateCondition({ fieldId: 'tags', operator: 'contains', value: 'a' }, { tags: ['a', 'b'] })).toBe(true)
    })
    it('returns false for non-string/non-array', () => {
      expect(evaluateCondition({ fieldId: 'x', operator: 'contains', value: '1' }, { x: 123 })).toBe(false)
    })
  })

  describe('evaluateCondition — not_contains', () => {
    it('string does not contain', () => {
      expect(evaluateCondition({ fieldId: 'name', operator: 'not_contains', value: 'xyz' }, { name: 'hello' })).toBe(true)
    })
    it('string contains — returns false', () => {
      expect(evaluateCondition({ fieldId: 'name', operator: 'not_contains', value: 'ell' }, { name: 'hello' })).toBe(false)
    })
  })

  describe('evaluateCondition — greater_than / less_than', () => {
    it('numeric greater_than', () => {
      expect(evaluateCondition({ fieldId: 'n', operator: 'greater_than', value: 5 }, { n: 10 })).toBe(true)
      expect(evaluateCondition({ fieldId: 'n', operator: 'greater_than', value: 5 }, { n: 3 })).toBe(false)
    })
    it('numeric less_than', () => {
      expect(evaluateCondition({ fieldId: 'n', operator: 'less_than', value: 5 }, { n: 3 })).toBe(true)
      expect(evaluateCondition({ fieldId: 'n', operator: 'less_than', value: 5 }, { n: 10 })).toBe(false)
    })
    it('string comparison greater_than', () => {
      expect(evaluateCondition({ fieldId: 's', operator: 'greater_than', value: 'a' }, { s: 'b' })).toBe(true)
    })
    it('returns false for incompatible types', () => {
      expect(evaluateCondition({ fieldId: 'n', operator: 'greater_than', value: 5 }, { n: 'abc' })).toBe(false)
    })
  })

  describe('evaluateCondition — is_empty / is_not_empty', () => {
    it('is_empty: null', () => {
      expect(evaluateCondition({ fieldId: 'f', operator: 'is_empty' }, { f: null })).toBe(true)
    })
    it('is_empty: undefined (missing field)', () => {
      expect(evaluateCondition({ fieldId: 'f', operator: 'is_empty' }, {})).toBe(true)
    })
    it('is_empty: empty string', () => {
      expect(evaluateCondition({ fieldId: 'f', operator: 'is_empty' }, { f: '' })).toBe(true)
    })
    it('is_empty: non-empty value', () => {
      expect(evaluateCondition({ fieldId: 'f', operator: 'is_empty' }, { f: 'x' })).toBe(false)
    })
    it('is_not_empty: with value', () => {
      expect(evaluateCondition({ fieldId: 'f', operator: 'is_not_empty' }, { f: 'x' })).toBe(true)
    })
    it('is_not_empty: null', () => {
      expect(evaluateCondition({ fieldId: 'f', operator: 'is_not_empty' }, { f: null })).toBe(false)
    })
  })

  describe('evaluateCondition — in / not_in', () => {
    it('in: value is in list', () => {
      expect(evaluateCondition({ fieldId: 'f', operator: 'in', value: [1, 2, 3] }, { f: 2 })).toBe(true)
    })
    it('in: value not in list', () => {
      expect(evaluateCondition({ fieldId: 'f', operator: 'in', value: [1, 2, 3] }, { f: 5 })).toBe(false)
    })
    it('in: non-array value returns false', () => {
      expect(evaluateCondition({ fieldId: 'f', operator: 'in', value: 'not-array' }, { f: 1 })).toBe(false)
    })
    it('not_in: value not in list', () => {
      expect(evaluateCondition({ fieldId: 'f', operator: 'not_in', value: [1, 2] }, { f: 3 })).toBe(true)
    })
    it('not_in: value in list', () => {
      expect(evaluateCondition({ fieldId: 'f', operator: 'not_in', value: [1, 2] }, { f: 1 })).toBe(false)
    })
  })

  describe('evaluateConditions — group logic', () => {
    it('AND: all pass', () => {
      const group: ConditionGroup = {
        logic: 'and',
        conditions: [
          { fieldId: 'a', operator: 'equals', value: 1 },
          { fieldId: 'b', operator: 'equals', value: 2 },
        ],
      }
      expect(evaluateConditions(group, { a: 1, b: 2 })).toBe(true)
    })
    it('AND: one fails', () => {
      const group: ConditionGroup = {
        logic: 'and',
        conditions: [
          { fieldId: 'a', operator: 'equals', value: 1 },
          { fieldId: 'b', operator: 'equals', value: 99 },
        ],
      }
      expect(evaluateConditions(group, { a: 1, b: 2 })).toBe(false)
    })
    it('OR: one passes', () => {
      const group: ConditionGroup = {
        logic: 'or',
        conditions: [
          { fieldId: 'a', operator: 'equals', value: 99 },
          { fieldId: 'b', operator: 'equals', value: 2 },
        ],
      }
      expect(evaluateConditions(group, { a: 1, b: 2 })).toBe(true)
    })
    it('OR: none pass', () => {
      const group: ConditionGroup = {
        logic: 'or',
        conditions: [
          { fieldId: 'a', operator: 'equals', value: 99 },
          { fieldId: 'b', operator: 'equals', value: 99 },
        ],
      }
      expect(evaluateConditions(group, { a: 1, b: 2 })).toBe(false)
    })
    it('empty conditions returns true', () => {
      expect(evaluateConditions({ logic: 'and', conditions: [] }, { a: 1 })).toBe(true)
    })
  })
})

// ═════════════════════════════════════════════════════════════════════════
// Trigger Matching
// ═════════════════════════════════════════════════════════════════════════

describe('Trigger Matching', () => {
  it('matches record.created trigger', () => {
    const trigger: AutomationTrigger = { type: 'record.created', config: {} }
    expect(matchesTrigger(trigger, 'record.created', {})).toBe(true)
  })

  it('does not match different trigger type', () => {
    const trigger: AutomationTrigger = { type: 'record.created', config: {} }
    expect(matchesTrigger(trigger, 'record.updated', {})).toBe(false)
  })

  it('matches record.deleted trigger', () => {
    const trigger: AutomationTrigger = { type: 'record.deleted', config: {} }
    expect(matchesTrigger(trigger, 'record.deleted', {})).toBe(true)
  })

  it('matches form.submitted trigger, and does not fire on record.created', () => {
    const trigger: AutomationTrigger = { type: 'form.submitted', config: {} }
    expect(matchesTrigger(trigger, 'form.submitted', {})).toBe(true)
    expect(matchesTrigger(trigger, 'record.created', {})).toBe(false)
  })

  it('maps the multitable.form.submitted event to the form.submitted trigger', () => {
    expect(TRIGGER_TYPE_BY_EVENT['multitable.form.submitted']).toBe('form.submitted')
    expect(ALL_TRIGGER_TYPES).toContain('form.submitted')
  })

  it('field.value_changed fires only on record.updated', () => {
    const trigger: AutomationTrigger = { type: 'field.value_changed', config: { fieldId: 'status' } }
    expect(matchesTrigger(trigger, 'record.created', { data: { status: 'x' } })).toBe(false)
    expect(matchesTrigger(trigger, 'record.updated', { changes: { status: 'x' } })).toBe(true)
  })

  it('field.value_changed with condition=equals', () => {
    const trigger: AutomationTrigger = { type: 'field.value_changed', config: { fieldId: 'status', condition: 'equals', value: 'done' } }
    expect(matchesTrigger(trigger, 'record.updated', { changes: { status: 'done' } })).toBe(true)
    expect(matchesTrigger(trigger, 'record.updated', { changes: { status: 'active' } })).toBe(false)
  })

  it('field.value_changed with condition=changed_to', () => {
    const trigger: AutomationTrigger = { type: 'field.value_changed', config: { fieldId: 'priority', condition: 'changed_to', value: 'high' } }
    expect(matchesTrigger(trigger, 'record.updated', { changes: { priority: 'high' } })).toBe(true)
    expect(matchesTrigger(trigger, 'record.updated', { changes: { priority: 'low' } })).toBe(false)
  })

  it('field.value_changed requires fieldId', () => {
    const trigger: AutomationTrigger = { type: 'field.value_changed', config: {} }
    expect(matchesTrigger(trigger, 'record.updated', { changes: { status: 'x' } })).toBe(false)
  })

  it('field.value_changed: field not in changes', () => {
    const trigger: AutomationTrigger = { type: 'field.value_changed', config: { fieldId: 'status' } }
    expect(matchesTrigger(trigger, 'record.updated', { changes: { other: 'x' } })).toBe(false)
  })
})

// ═════════════════════════════════════════════════════════════════════════
// Action Execution (via AutomationExecutor)
// ═════════════════════════════════════════════════════════════════════════

describe('AutomationExecutor', () => {
  let deps: AutomationDeps
  let executor: AutomationExecutor

  beforeEach(() => {
    deps = createMockDeps()
    executor = new AutomationExecutor(deps)
  })

  afterEach(() => {
    delete process.env.APP_BASE_URL
    delete process.env.PUBLIC_APP_URL
    delete process.env.DINGTALK_APP_KEY
    delete process.env.DINGTALK_APP_SECRET
    delete process.env.DINGTALK_AGENT_ID
  })

  it('executes update_record action successfully', async () => {
    const rule = createMockRule({
      actions: [{ type: 'update_record', config: { fields: { status: 'done' } } }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', data: { status: 'active' }, sheetId: 'sheet_1' })
    expect(result.status).toBe('success')
    expect(result.steps).toHaveLength(1)
    expect(result.steps[0].actionType).toBe('update_record')
    expect(result.steps[0].status).toBe('success')
    expect(deps.queryFn).toHaveBeenCalled()
  })

  it('fails update_record with no fields', async () => {
    const rule = createMockRule({
      actions: [{ type: 'update_record', config: { fields: {} } }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1' })
    expect(result.status).toBe('failed')
    expect(result.steps[0].status).toBe('failed')
    expect(result.steps[0].error).toContain('No fields')
  })

  it('executes create_record action successfully', async () => {
    const rule = createMockRule({
      actions: [{ type: 'create_record', config: { sheetId: 'sheet_2', data: { title: 'New' } } }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1' })
    expect(result.status).toBe('success')
    expect(result.steps[0].actionType).toBe('create_record')
  })

  it('executes send_webhook action successfully', async () => {
    const rule = createMockRule({
      actions: [{ type: 'send_webhook', config: { url: 'https://example.com/hook' } }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', data: {}, sheetId: 'sheet_1' })
    expect(result.status).toBe('success')
    expect(result.steps[0].actionType).toBe('send_webhook')
    expect(deps.fetchFn).toHaveBeenCalled()
  })

  it('retries webhook on failure then succeeds', async () => {
    let callCount = 0
    deps.fetchFn = vi.fn(async () => {
      callCount++
      if (callCount < 3) return new Response('Error', { status: 500 })
      return new Response('OK', { status: 200 })
    }) as unknown as typeof fetch
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{ type: 'send_webhook', config: { url: 'https://example.com/hook' } }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', data: {}, sheetId: 'sheet_1' })
    expect(result.status).toBe('success')
    expect(callCount).toBe(3)
  })

  it('fails webhook after all retries exhausted', async () => {
    deps.fetchFn = vi.fn(async () => new Response('Error', { status: 500 })) as unknown as typeof fetch
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{ type: 'send_webhook', config: { url: 'https://example.com/hook' } }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', data: {}, sheetId: 'sheet_1' })
    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('Webhook failed after')
  })

  it('fails send_webhook with no URL', async () => {
    const rule = createMockRule({
      actions: [{ type: 'send_webhook', config: {} }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1' })
    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('URL is required')
  })

  it('executes send_notification action successfully', async () => {
    const emitSpy = vi.spyOn(deps.eventBus, 'emit')
    const rule = createMockRule({
      actions: [{ type: 'send_notification', config: { userIds: ['u1', 'u2'], message: 'Hello' } }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1' })
    expect(result.status).toBe('success')
    expect(emitSpy).toHaveBeenCalledWith('automation.notification', expect.objectContaining({ userIds: ['u1', 'u2'] }))
  })

  it('simulate derives steps but dispatches no Class-A, outbound, notification, or approval side effect', async () => {
    const emitSpy = vi.spyOn(deps.eventBus, 'emit')
    const rule = createMockRule({
      actions: [
        { type: 'update_record', config: { fields: { status: 'done' } } },
        { type: 'send_webhook', config: { url: 'https://example.com/hook' } },
        { type: 'send_notification', config: { userIds: ['u1'], message: 'Hello' } },
        { type: 'start_approval', config: { templateId: 'tpl_1', formDataMapping: { status: 'status' } } },
      ],
    })

    const result = await executor.execute(
      rule,
      { recordId: 'r1', data: { status: 'active' }, sheetId: 'sheet_1' },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.status).toBe('success')
    expect(result.dryRun).toBe(true)
    expect(result.steps).toEqual([
      {
        actionType: 'update_record',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: {
            target: { sheetId: 'sheet_1', recordId: 'r1' },
            payload: { status: 'done' },
          },
        },
        durationMs: 0,
      },
      {
        actionType: 'send_webhook',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: {
            target: { host: 'example.com' },
            payload: {
              method: 'POST',
              body: {
                ruleId: 'sheet_1',
                recordId: 'r1',
                data: { status: 'active' },
                triggeredAt: expect.any(String),
              },
            },
          },
        },
        durationMs: 0,
      },
      {
        actionType: 'send_notification',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: {
            target: { userIds: ['u1'] },
            payload: { message: 'Hello' },
          },
        },
        durationMs: 0,
      },
      {
        actionType: 'start_approval',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: {
            wouldCreateApproval: true,
            target: { templateId: 'tpl_1', requesterMode: 'trigger_actor' },
            payload: { formData: { status: 'active' } },
          },
        },
        durationMs: 0,
      },
    ])
    const sqlCalls = vi.mocked(deps.queryFn).mock.calls.map(([sql]) => String(sql))
    expect(sqlCalls).not.toEqual(expect.arrayContaining([
      expect.stringMatching(/\b(?:INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM)\b/i),
    ]))
    expect(deps.fetchFn).not.toHaveBeenCalled()
    expect(emitSpy).not.toHaveBeenCalled()
  })

  it('simulate resolves a redacted start_approval creation plan without calling the approval bridge', async () => {
    const emitSpy = vi.spyOn(deps.eventBus, 'emit')
    const onStart = vi.fn(async () => undefined)
    const onSettled = vi.fn(async () => undefined)
    const onSkipped = vi.fn(async () => undefined)
    const onStartApproval = vi.fn(async () => ({ suspended: true }))
    const rule = createMockRule({
      actions: [
        {
          type: 'start_approval',
          config: {
            templateId: ' tpl_expense ',
            formDataMapping: {
              amount: 'amount',
              description: '{{record.title}} / {{record.status}}',
              password: 'apiToken',
              missing: 'record.missing',
            },
            requester: { mode: 'rule_creator' },
          },
        },
        { type: 'send_notification', config: { userIds: ['u1'], message: 'After approval plan' } },
      ],
    })

    const result = await executor.execute(
      rule,
      {
        recordId: 'record_sample',
        sheetId: 'sheet_1',
        actorId: 'actor_private',
        data: {
          amount: 125,
          title: 'Expense',
          status: 'pending',
          apiToken: 'source-secret',
        },
      },
      () => ({ onStart, onSettled, onSkipped, onStartApproval }),
      undefined,
      'simulate',
    )

    expect(result.status).toBe('success')
    expect(result.finishedAt).toEqual(expect.any(String))
    expect(result.steps).toEqual([
      {
        actionType: 'start_approval',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: {
            wouldCreateApproval: true,
            target: { templateId: 'tpl_expense', requesterMode: 'rule_creator' },
            payload: {
              formData: {
                amount: 125,
                description: 'Expense / pending',
                password: '<redacted>',
                missing: '',
              },
            },
          },
        },
        durationMs: 0,
      },
      {
        actionType: 'send_notification',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: { target: { userIds: ['u1'] }, payload: { message: 'After approval plan' } },
        },
        durationMs: 0,
      },
    ])
    expect(onStartApproval).not.toHaveBeenCalled()
    expect(onStart).toHaveBeenCalledTimes(2)
    expect(onSettled).toHaveBeenCalledTimes(2)
    expect(onSkipped).not.toHaveBeenCalled()
    expect(deps.queryFn).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
    expect(emitSpy).not.toHaveBeenCalled()
    expect(JSON.stringify(result.steps)).not.toContain('source-secret')
    expect(JSON.stringify(result.steps)).not.toContain('actor_private')
  })

  it('simulate resolves values-free FWB create/update plans without reading or writing business data', async () => {
    const emitSpy = vi.spyOn(deps.eventBus, 'emit')
    const rule = createMockRule({
      trigger: { type: 'approval.completed', config: { templateId: 'tpl_expense' } },
      actions: [
        {
          type: 'write_approval_form_values',
          config: {
            sourceTemplateVersionId: 'version_1',
            confirmationHash: 'private-confirmation-hash',
            mappings: [
              { formFieldId: 'amount', targetFieldId: 'total', targetType: 'text' },
            ],
          },
        },
        {
          type: 'write_approval_form_values',
          config: {
            mode: 'update',
            sourceTemplateVersionId: 'version_1',
            recordLinkFieldId: 'linked_record',
            confirmationHash: 'private-update-confirmation',
            mappings: [
              {
                formFieldId: 'category',
                targetFieldId: 'classification',
                targetType: 'select',
                selectOptions: ['private-select-option'],
              },
            ],
          },
        },
        { type: 'send_notification', config: { userIds: ['u1'], message: 'After FWB plans' } },
      ],
    })

    const result = await executor.execute(
      rule,
      {
        sheetId: 'sheet_1',
        recordId: 'test_record',
        data: { password: 'snapshot-secret-must-not-be-used' },
        actorId: 'actor_private',
        _triggeredBy: 'manual_test',
      },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.status).toBe('success')
    expect(result.steps).toEqual([
      {
        actionType: 'write_approval_form_values',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: {
            wouldWriteApprovalFormValues: true,
            target: {
              mode: 'create',
              sheetId: 'sheet_1',
              sourceTemplateVersionId: 'version_1',
            },
            payload: {
              valueSource: 'immutable_approved_form_snapshot',
              mappings: [
                { formFieldId: 'amount', targetFieldId: 'total', targetType: 'text' },
              ],
            },
          },
        },
        durationMs: 0,
      },
      {
        actionType: 'write_approval_form_values',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: {
            wouldWriteApprovalFormValues: true,
            target: {
              mode: 'update',
              sourceTemplateVersionId: 'version_1',
              recordLinkFieldId: 'linked_record',
              derivedFrom: 'published_template_record_link',
            },
            payload: {
              valueSource: 'immutable_approved_form_snapshot',
              mappings: [
                { formFieldId: 'category', targetFieldId: 'classification', targetType: 'select' },
              ],
            },
          },
        },
        durationMs: 0,
      },
      {
        actionType: 'send_notification',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: { target: { userIds: ['u1'] }, payload: { message: 'After FWB plans' } },
        },
        durationMs: 0,
      },
    ])
    const serialized = JSON.stringify(result.steps)
    expect(serialized).not.toContain('private-confirmation-hash')
    expect(serialized).not.toContain('private-update-confirmation')
    expect(serialized).not.toContain('private-select-option')
    expect(serialized).not.toContain('snapshot-secret-must-not-be-used')
    expect(serialized).not.toContain('actor_private')
    expect(deps.queryFn).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
    expect(emitSpy).not.toHaveBeenCalled()
  })

  it.each([
    {
      name: 'unknown mode',
      config: {
        mode: 'replace',
        sourceTemplateVersionId: 'version_1',
        mappings: [{ formFieldId: 'source', targetFieldId: 'target', targetType: 'text' }],
      },
      error: 'fwb_rejected:mapping_config:unknown_mode',
    },
    {
      name: 'empty mappings',
      config: { sourceTemplateVersionId: 'version_1', mappings: [] },
      error: 'fwb_rejected:mapping_config:empty_config',
    },
    {
      name: 'unavailable exact-number mapping',
      config: {
        sourceTemplateVersionId: 'version_1',
        mappings: [{ formFieldId: 'source', targetFieldId: 'target', targetType: 'number' }],
      },
      error: 'fwb_rejected:exact_number_mapping_unavailable',
    },
    {
      name: 'missing source template version',
      config: { mappings: [{ formFieldId: 'source', targetFieldId: 'target', targetType: 'text' }] },
      error: 'fwb_rejected:source_template_version',
    },
    {
      name: 'missing update record-link field',
      config: {
        mode: 'update',
        sourceTemplateVersionId: 'version_1',
        mappings: [{ formFieldId: 'source', targetFieldId: 'target', targetType: 'text' }],
      },
      error: 'fwb_rejected:mapping_config:record_link_field_missing',
    },
  ])('simulate fail-stops malformed FWB config: $name', async ({ config, error }) => {
    const rule = createMockRule({
      trigger: { type: 'approval.completed', config: { templateId: 'tpl_expense' } },
      actions: [
        { type: 'write_approval_form_values', config },
        { type: 'send_notification', config: { userIds: ['should_skip'], message: 'should skip' } },
      ],
    })

    const result = await executor.execute(
      rule,
      { sheetId: 'sheet_1', recordId: 'test_record', data: {}, _triggeredBy: 'manual_test' },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.status).toBe('failed')
    expect(result.steps).toEqual([
      { actionType: 'write_approval_form_values', status: 'failed', error, durationMs: 0 },
      { actionType: 'send_notification', status: 'skipped', durationMs: 0 },
    ])
    expect(deps.queryFn).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
  })

  it.each([
    ['missing template', { templateId: ' ', formDataMapping: { status: 'status' } }, 'start_approval.templateId is required'],
    ['missing mapping', { templateId: 'tpl_1' }, 'start_approval.formDataMapping is required'],
    ['empty mapping', { templateId: 'tpl_1', formDataMapping: {} }, 'start_approval.formDataMapping is required'],
    [
      'blank mapping entry',
      { templateId: 'tpl_1', formDataMapping: { ' ': 'status' } },
      'start_approval.formDataMapping entries must be non-empty strings',
    ],
    [
      'non-object requester',
      { templateId: 'tpl_1', formDataMapping: { status: 'status' }, requester: 'rule_creator' },
      'start_approval.requester must be an object',
    ],
    [
      'unknown requester mode',
      { templateId: 'tpl_1', formDataMapping: { status: 'status' }, requester: { mode: 'owner_secret' } },
      'start_approval.requester.mode must be trigger_actor or rule_creator',
    ],
  ])('simulate fail-stops malformed start_approval config: %s', async (_label, config, error) => {
    const rule = createMockRule({
      actions: [
        { type: 'start_approval', config },
        { type: 'send_notification', config: { userIds: ['should_skip'], message: 'should skip' } },
      ],
    })

    const result = await executor.execute(
      rule,
      { recordId: 'record_sample', data: { status: 'pending' }, sheetId: 'sheet_1' },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.status).toBe('failed')
    expect(result.steps).toEqual([
      { actionType: 'start_approval', status: 'failed', error, durationMs: 0 },
      { actionType: 'send_notification', status: 'skipped', durationMs: 0 },
    ])
    expect(deps.queryFn).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
    expect(JSON.stringify(result.steps)).not.toContain('owner_secret')
  })

  it('simulate resolves generic Class-B targets and redacted payloads without dispatch', async () => {
    const send = vi.fn(async () => ({ id: 'notif_1', status: 'sent' as const }))
    deps = createMockDeps({ notificationService: { send } })
    executor = new AutomationExecutor(deps)
    const emitSpy = vi.spyOn(deps.eventBus, 'emit')
    const rule = createMockRule({
      actions: [
        {
          type: 'send_webhook',
          config: {
            url: 'https://user:pass@example.com:8443/hook?token=secret',
            method: 'PUT',
            headers: { Authorization: 'Bearer secret' },
            secret: 'signing-secret',
            body: { status: 'ready', password: 'source-secret' },
          },
        },
        { type: 'send_notification', config: { userIds: ['u1', 'u2'], message: 'Ready' } },
        {
          type: 'send_email',
          config: {
            recipients: [' first@example.com ', 'second@example.com', 'first@example.com'],
            subjectTemplate: 'Record {{record.title}} changed',
            bodyTemplate: 'Status: {{record.status}}',
          },
        },
      ],
    })

    const result = await executor.execute(
      rule,
      {
        recordId: 'record_sample',
        data: { title: 'Sample', status: 'active' },
        sheetId: 'sheet_1',
      },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.steps.map((step) => step.output)).toEqual([
      {
        dryRun: true,
        dispatched: false,
        plan: {
          target: { host: 'example.com:8443' },
          payload: { method: 'PUT', body: { status: 'ready', password: '<redacted>' } },
        },
      },
      {
        dryRun: true,
        dispatched: false,
        plan: { target: { userIds: ['u1', 'u2'] }, payload: { message: 'Ready' } },
      },
      {
        dryRun: true,
        dispatched: false,
        plan: {
          target: { recipients: ['first@example.com', 'second@example.com'] },
          payload: { subject: 'Record Sample changed', content: 'Status: active' },
        },
      },
    ])
    const serializedPlans = JSON.stringify(result.steps.map((step) => step.output))
    expect(serializedPlans).not.toContain('user:pass')
    expect(serializedPlans).not.toContain('token=secret')
    expect(serializedPlans).not.toContain('signing-secret')
    expect(deps.queryFn).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(emitSpy).not.toHaveBeenCalled()
  })

  it('simulate resolves intended DingTalk group targets and redacted rendered content without DB-backed validation', async () => {
    const emitSpy = vi.spyOn(deps.eventBus, 'emit')
    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationId: 'group_static',
          destinationIds: [' group_static ', 'group_second'],
          destinationIdFieldPaths: ['record.groupTargets'],
          titleTemplate: 'Record {{record.title}}',
          bodyTemplate: 'API_TOKEN={{record.apiToken}} status={{record.status}}',
          publicFormViewId: 'view_requires_live_db_validation',
        },
      }],
    })

    const result = await executor.execute(
      rule,
      {
        recordId: 'record_sample',
        data: {
          title: 'Sample',
          status: 'active',
          apiToken: 'source-secret',
          groupTargets: ['group_second', { destinationId: 'group_dynamic' }],
        },
        sheetId: 'sheet_1',
      },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.status).toBe('success')
    expect(result.steps).toEqual([{
      actionType: 'send_dingtalk_group_message',
      status: 'success',
      simulated: true,
      output: {
        dryRun: true,
        dispatched: false,
        plan: {
          target: { destinationIds: ['group_static', 'group_second', 'group_dynamic'] },
          payload: {
            title: 'Record Sample',
            body: 'API_TOKEN=<redacted> status=active',
          },
        },
      },
      durationMs: 0,
    }])
    expect(deps.queryFn).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
    expect(emitSpy).not.toHaveBeenCalled()
    expect(JSON.stringify(result.steps)).not.toContain('source-secret')
    expect(JSON.stringify(result.steps)).not.toContain('view_requires_live_db_validation')
  })

  it('simulate fail-stops an unresolved DingTalk group target before later actions', async () => {
    const rule = createMockRule({
      actions: [
        {
          type: 'send_dingtalk_group_message',
          config: {
            destinationIdFieldPath: 'record.missingTargets',
            titleTemplate: 'Record {{record.title}}',
            bodyTemplate: 'Open form',
          },
        },
        { type: 'send_notification', config: { userIds: ['should_skip'], message: 'should skip' } },
      ],
    })

    const result = await executor.execute(
      rule,
      { recordId: 'record_sample', data: { title: 'Sample' }, sheetId: 'sheet_1' },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.status).toBe('failed')
    expect(result.steps).toEqual([
      {
        actionType: 'send_dingtalk_group_message',
        status: 'failed',
        error: 'No DingTalk destinationIds resolved from record field paths: missingTargets',
        durationMs: 0,
      },
      { actionType: 'send_notification', status: 'skipped', durationMs: 0 },
    ])
    expect(deps.queryFn).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
  })

  it('simulate resolves DingTalk person targets and redacted content without directory or view queries', async () => {
    const emitSpy = vi.spyOn(deps.eventBus, 'emit')
    const rule = createMockRule({
      actions: [
        {
          type: 'send_dingtalk_person_message',
          config: {
            userIds: ['user_static', ' user_static '],
            memberGroupIds: ['group_static'],
            userIdFieldPaths: ['record.assigneeUserIds'],
            memberGroupIdFieldPath: 'record.watcherGroupIds',
            titleTemplate: 'Record {{record.title}}',
            bodyTemplate: 'API_TOKEN={{record.apiToken}} status={{record.status}}',
            publicFormViewId: 'view_requires_live_form_validation',
            internalViewId: 'view_requires_live_access_validation',
          },
        },
        { type: 'send_notification', config: { userIds: ['u1'], message: 'After person plan' } },
      ],
    })

    const result = await executor.execute(
      rule,
      {
        recordId: 'record_sample',
        data: {
          title: 'Sample',
          status: 'active',
          apiToken: 'source-secret',
          assigneeUserIds: ['user_dynamic', { id: 'user_second' }, 'user_static'],
          watcherGroupIds: [{ memberGroupId: 'group_dynamic' }, 'group_static'],
        },
        sheetId: 'sheet_1',
      },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.status).toBe('success')
    expect(result.steps).toEqual([
      {
        actionType: 'send_dingtalk_person_message',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: {
            target: {
              userIds: ['user_static', 'user_dynamic', 'user_second'],
              memberGroupIds: ['group_static', 'group_dynamic'],
            },
            payload: {
              title: 'Record Sample',
              body: 'API_TOKEN=<redacted> status=active',
              linkConfiguration: {
                publicFormViewConfigured: true,
                internalViewConfigured: true,
              },
            },
          },
        },
        durationMs: 0,
      },
      {
        actionType: 'send_notification',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: { target: { userIds: ['u1'] }, payload: { message: 'After person plan' } },
        },
        durationMs: 0,
      },
    ])
    expect(deps.queryFn).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
    expect(emitSpy).not.toHaveBeenCalled()
    const serialized = JSON.stringify(result.steps)
    expect(serialized).not.toContain('source-secret')
    expect(serialized).not.toContain('view_requires_live_form_validation')
    expect(serialized).not.toContain('view_requires_live_access_validation')
  })

  it('simulate fail-stops an unresolved DingTalk person target before later actions', async () => {
    const rule = createMockRule({
      actions: [
        {
          type: 'send_dingtalk_person_message',
          config: {
            userIdFieldPath: 'record.missingUsers',
            titleTemplate: 'Record {{record.title}}',
            bodyTemplate: 'Open form',
          },
        },
        { type: 'send_notification', config: { userIds: ['should_skip'], message: 'should skip' } },
      ],
    })

    const result = await executor.execute(
      rule,
      { recordId: 'record_sample', data: { title: 'Sample' }, sheetId: 'sheet_1' },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.status).toBe('failed')
    expect(result.steps).toEqual([
      {
        actionType: 'send_dingtalk_person_message',
        status: 'failed',
        error: 'No local userIds resolved from record field paths: missingUsers',
        durationMs: 0,
      },
      { actionType: 'send_notification', status: 'skipped', durationMs: 0 },
    ])
    expect(deps.queryFn).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
  })

  it('simulate resolves the event-fixed DingTalk approval-card target without directory or transport calls', async () => {
    const emitSpy = vi.spyOn(deps.eventBus, 'emit')
    const rule = createMockRule({
      trigger: { type: 'approval.task_created', config: {} },
      actions: [
        { type: 'send_dingtalk_approval_card', config: {} },
        { type: 'send_notification', config: { userIds: ['u1'], message: 'After card plan' } },
      ],
    })

    const result = await executor.execute(
      rule,
      {
        eventType: 'approval.task_created',
        recordId: 'record_sample',
        data: {},
        approval: { instanceId: 'approval_1', requestNo: 'AP-1', templateId: 'tpl_1' },
        task: { nodeKey: 'finance', assigneeUserId: 'user_finance', entryEpoch: 2, sourceStep: 1 },
      },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.status).toBe('success')
    expect(result.steps).toEqual([
      {
        actionType: 'send_dingtalk_approval_card',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: {
            target: {
              approvalInstanceId: 'approval_1',
              nodeKey: 'finance',
              assigneeUserId: 'user_finance',
            },
            payload: { cardKind: 'approval_task' },
          },
        },
        durationMs: 0,
      },
      {
        actionType: 'send_notification',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: { target: { userIds: ['u1'] }, payload: { message: 'After card plan' } },
        },
        durationMs: 0,
      },
    ])
    expect(deps.queryFn).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
    expect(emitSpy).not.toHaveBeenCalled()
  })

  it('simulate fail-stops a DingTalk approval card without the fixed pending-task target', async () => {
    const rule = createMockRule({
      trigger: { type: 'approval.task_created', config: {} },
      actions: [
        { type: 'send_dingtalk_approval_card', config: {} },
        { type: 'send_notification', config: { userIds: ['should_skip'], message: 'should skip' } },
      ],
    })

    const result = await executor.execute(
      rule,
      {
        eventType: 'approval.task_created',
        recordId: 'record_sample',
        data: {},
        approval: { instanceId: 'approval_1' },
        task: { nodeKey: 'finance' },
      },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.status).toBe('failed')
    expect(result.steps).toEqual([
      {
        actionType: 'send_dingtalk_approval_card',
        status: 'failed',
        error: 'send_dingtalk_approval_card requires an approval.task_created trigger event',
        durationMs: 0,
      },
      { actionType: 'send_notification', status: 'skipped', durationMs: 0 },
    ])
    expect(deps.queryFn).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
  })

  it('simulate records wait_for_callback as a token-free suspension plan and continues the action chain', async () => {
    const emitSpy = vi.spyOn(deps.eventBus, 'emit')
    const rule = createMockRule({
      actions: [
        { type: 'wait_for_callback', config: { reason: 'external_event' } },
        { type: 'send_notification', config: { userIds: ['u1'], message: 'After wait' } },
      ],
    })

    const result = await executor.execute(
      rule,
      { recordId: 'record_sample', data: {}, sheetId: 'sheet_1' },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.status).toBe('success')
    expect(result.finishedAt).toEqual(expect.any(String))
    expect(result.steps).toEqual([
      {
        actionType: 'wait_for_callback',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: {
            wouldSuspend: true,
            reason: 'external_event',
            resumeTokenIssued: false,
          },
        },
        durationMs: 0,
      },
      {
        actionType: 'send_notification',
        status: 'success',
        simulated: true,
        output: {
          dryRun: true,
          dispatched: false,
          plan: { target: { userIds: ['u1'] }, payload: { message: 'After wait' } },
        },
        durationMs: 0,
      },
    ])
    expect(JSON.stringify(result)).not.toMatch(/"(?:resumeToken|resume_token)"\s*:/)
    expect(deps.queryFn).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
    expect(emitSpy).not.toHaveBeenCalled()
  })

  it('simulate fail-stops invalid generic Class-B plans before any later action', async () => {
    const rule = createMockRule({
      actions: [
        { type: 'send_webhook', config: { url: 'not a URL' } },
        { type: 'send_notification', config: { userIds: ['should_skip'], message: 'should skip' } },
      ],
    })

    const result = await executor.execute(
      rule,
      { recordId: 'record_sample', data: {}, sheetId: 'sheet_1' },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.status).toBe('failed')
    expect(result.steps).toEqual([
      { actionType: 'send_webhook', status: 'failed', error: 'Webhook URL is invalid', durationMs: 0 },
      { actionType: 'send_notification', status: 'skipped', durationMs: 0 },
    ])
    expect(deps.fetchFn).not.toHaveBeenCalled()
  })

  it.each([
    {
      name: 'notification recipients',
      action: { type: 'send_notification', config: { userIds: [], message: 'Ready' } },
      error: AUTOMATION_NO_RECIPIENTS_ERROR,
    },
    {
      name: 'notification message',
      action: { type: 'send_notification', config: { userIds: ['u1'], message: '' } },
      error: 'Notification message is required',
    },
    {
      name: 'email recipients',
      action: { type: 'send_email', config: { recipients: [], subjectTemplate: 'Subject', bodyTemplate: 'Body' } },
      error: 'send_email requires at least one recipient',
    },
    {
      name: 'email subject',
      action: { type: 'send_email', config: { recipients: ['u@example.com'], subjectTemplate: '', bodyTemplate: 'Body' } },
      error: 'send_email subjectTemplate is required',
    },
    {
      name: 'email body',
      action: { type: 'send_email', config: { recipients: ['u@example.com'], subjectTemplate: 'Subject', bodyTemplate: '' } },
      error: 'send_email bodyTemplate is required',
    },
    {
      name: 'DingTalk group target',
      action: { type: 'send_dingtalk_group_message', config: { titleTemplate: 'Title', bodyTemplate: 'Body' } },
      error: 'At least one DingTalk destination or record destination field path is required',
    },
    {
      name: 'DingTalk group title',
      action: { type: 'send_dingtalk_group_message', config: { destinationId: 'group_1', titleTemplate: '', bodyTemplate: 'Body' } },
      error: 'DingTalk title template is required',
    },
    {
      name: 'DingTalk group body',
      action: { type: 'send_dingtalk_group_message', config: { destinationId: 'group_1', titleTemplate: 'Title', bodyTemplate: '' } },
      error: 'DingTalk body template is required',
    },
  ])('simulate rejects invalid $name before dispatch', async ({ action, error }) => {
    const result = await executor.execute(
      createMockRule({ actions: [action as AutomationAction] }),
      { recordId: 'record_sample', data: {}, sheetId: 'sheet_1' },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.status).toBe('failed')
    expect(result.steps).toEqual([{
      actionType: action.type,
      status: 'failed',
      error,
      durationMs: 0,
    }])
    expect(deps.fetchFn).not.toHaveBeenCalled()
  })

  it('simulate returns redacted Class-A targets and payloads without touching a business handler', async () => {
    const emitSpy = vi.spyOn(deps.eventBus, 'emit')
    const rule = createMockRule({
      actions: [
        {
          type: 'update_record',
          config: {
            fields: { status: 'done', password: 'source-secret' },
            targetBaseId: 'base_target',
            targetSheetId: 'sheet_target',
            targetRecordId: 'record_target',
          },
        },
        { type: 'create_record', config: { sheetId: 'sheet_created', data: { title: 'New' } } },
        { type: 'delete_record', config: {} },
        { type: 'lock_record', config: { locked: false } },
      ],
    })

    const result = await executor.execute(
      rule,
      { recordId: 'record_sample', data: {}, sheetId: 'sheet_1' },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.steps.map((step) => step.output)).toEqual([
      {
        dryRun: true,
        dispatched: false,
        plan: {
          target: { baseId: 'base_target', sheetId: 'sheet_target', recordId: 'record_target' },
          payload: { status: 'done', password: '<redacted>' },
        },
      },
      {
        dryRun: true,
        dispatched: false,
        plan: { target: { sheetId: 'sheet_created' }, payload: { title: 'New' } },
      },
      {
        dryRun: true,
        dispatched: false,
        plan: { target: { sheetId: 'sheet_1', recordId: 'record_sample' } },
      },
      {
        dryRun: true,
        dispatched: false,
        plan: {
          target: { sheetId: 'sheet_1', recordId: 'record_sample' },
          payload: { locked: false },
        },
      },
    ])
    expect(deps.queryFn).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
    expect(emitSpy).not.toHaveBeenCalled()
  })

  it('simulate rejects malformed cross-base Class-A targets before reporting a plan', async () => {
    const rule = createMockRule({
      actions: [
        {
          type: 'delete_record',
          config: { targetBaseId: 'base_target', targetSheetId: 'sheet_target' },
        },
        { type: 'send_notification', config: { userIds: ['should_skip'], message: 'should skip' } },
      ],
    })

    const result = await executor.execute(
      rule,
      { recordId: 'record_sample', data: {}, sheetId: 'sheet_1' },
      undefined,
      undefined,
      'simulate',
    )

    expect(result.status).toBe('failed')
    expect(result.steps).toEqual([
      {
        actionType: 'delete_record',
        status: 'failed',
        error: 'Cross-base delete_record requires targetBaseId + targetSheetId + targetRecordId',
        durationMs: 0,
      },
      { actionType: 'send_notification', status: 'skipped', durationMs: 0 },
    ])
    expect(deps.queryFn).not.toHaveBeenCalled()
  })

  it('executes send_email action successfully through NotificationService email channel', async () => {
    const send = vi.fn(async () => ({ id: 'notif_1', status: 'sent' as const }))
    deps = createMockDeps({ notificationService: { send } })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_email',
        config: {
          recipients: ['ops@example.com', 'owner@example.com'],
          subjectTemplate: 'Record {{record.title}} changed',
          bodyTemplate: 'Status: {{record.status}}',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('success')
    expect(result.steps[0].actionType).toBe('send_email')
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      channel: 'email',
      subject: 'Record Incident changed',
      content: 'Status: open',
      recipients: [
        { id: 'ops@example.com', type: 'email' },
        { id: 'owner@example.com', type: 'email' },
      ],
      metadata: expect.objectContaining({
        actionType: 'send_email',
        ruleId: 'rule_1',
        sheetId: 'sheet_1',
        recordId: 'r1',
      }),
    }))
  })

  it('converts send_email transport failures into failed automation steps', async () => {
    const send = vi.fn(async () => ({
      id: 'notif_1',
      status: 'failed' as const,
      failedReason: 'SMTP email transport blocked: missing provider env',
    }))
    deps = createMockDeps({ notificationService: { send } })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_email',
        config: {
          recipients: ['ops@example.com'],
          subjectTemplate: 'Record {{record.title}} changed',
          bodyTemplate: 'Status: {{record.status}}',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0]).toEqual(expect.objectContaining({
      actionType: 'send_email',
      status: 'failed',
      error: 'SMTP email transport blocked: missing provider env',
    }))
    expect(result.steps[0].output).toEqual(expect.objectContaining({
      status: 'failed',
      failedReason: 'SMTP email transport blocked: missing provider env',
    }))
  })

  it('fails send_email with no recipients', async () => {
    const send = vi.fn(async () => ({ id: 'notif_1', status: 'sent' as const }))
    deps = createMockDeps({ notificationService: { send } })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_email',
        config: {
          recipients: [],
          subjectTemplate: 'Subject',
          bodyTemplate: 'Body',
        },
      }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1' })

    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('at least one recipient')
    expect(send).not.toHaveBeenCalled()
  })

  it('fails send_email with missing templates', async () => {
    const send = vi.fn(async () => ({ id: 'notif_1', status: 'sent' as const }))
    deps = createMockDeps({ notificationService: { send } })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_email',
        config: {
          recipients: ['ops@example.com'],
          subjectTemplate: '',
          bodyTemplate: 'Body',
        },
      }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1' })

    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('subjectTemplate is required')
    expect(send).not.toHaveBeenCalled()
  })

  it('fails send_email when NotificationService is not configured', async () => {
    const rule = createMockRule({
      actions: [{
        type: 'send_email',
        config: {
          recipients: ['ops@example.com'],
          subjectTemplate: 'Subject',
          bodyTemplate: 'Body',
        },
      }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1' })

    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('NotificationService is not configured')
  })

  it('executes send_dingtalk_group_message action successfully', async () => {
    process.env.APP_BASE_URL = 'https://app.example.com'
    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ id: 'dt_1', name: 'Ops Group', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test', secret: null, enabled: true }],
      })
      .mockResolvedValueOnce({
        rows: [{ id: 'view_form', sheet_id: 'sheet_1', config: { publicForm: { enabled: true, publicToken: 'public-token' } } }],
      })
      .mockResolvedValueOnce({ rows: [{ id: 'view_grid' }] })
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationId: 'dt_1',
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
          publicFormViewId: 'view_form',
          internalViewId: 'view_grid',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('success')
    expect(result.steps[0].actionType).toBe('send_dingtalk_group_message')
    expect(queryFn).toHaveBeenCalledTimes(4)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(String(queryFn.mock.calls[0]?.[0] ?? '')).toContain('sheet_id = $2')
    expect(String(queryFn.mock.calls[0]?.[0] ?? '')).toContain('created_by = $3')
    expect(queryFn.mock.calls[0]?.[1]).toEqual([['dt_1'], 'sheet_1', 'user_1'])
    expect(String(queryFn.mock.calls[1]?.[0] ?? '')).toContain("type = 'form'")

    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('https://oapi.dingtalk.com/robot/send?access_token=test')
    expect(init.signal).toBeTruthy()
    const payload = JSON.parse(init.body as string)
    expect(payload.markdown.title).toBe('Record Incident ready')
    expect(payload.markdown.text).toContain('Status: open')
    expect(payload.markdown.text).toContain('/multitable/public-form/sheet_1/view_form?publicToken=public-token')
    expect(payload.markdown.text).toContain('表单访问：任何获得链接的人可填写')
    expect(payload.markdown.text).toContain('/multitable/sheet_1/view_grid?recordId=r1')
    expect(payload.markdown.text).toContain('处理权限：需登录系统并具备该表格/视图访问权限')
    expect((queryFn.mock.calls[3]?.[0] as string) ?? '').toContain('INSERT INTO dingtalk_group_deliveries')
  })

  // DT-HARDEN-03: destinations are stored encrypted. The send path must decrypt before
  // URL validation + HMAC signing — reading the raw column would feed an `enc:` blob to
  // normalizeDingTalkRobotWebhookUrl and break every group delivery in production.
  it('decrypts an encrypted destination before signing and sending (DT-HARDEN-03)', async () => {
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'unit-test-key'
    process.env.ENCRYPTION_SALT = process.env.ENCRYPTION_SALT || 'unit-test-salt'
    const plainWebhook = 'https://oapi.dingtalk.com/robot/send?access_token=secret-token'
    const encryptedWebhook = encryptStoredSecretValue(plainWebhook)
    const encryptedSecret = encryptStoredSecretValue('SECunit0123456789')
    expect(encryptedWebhook).not.toContain('secret-token')

    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ id: 'dt_1', name: 'Ops Group', webhook_url: encryptedWebhook, secret: encryptedSecret, enabled: true }],
      })
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: { destinationId: 'dt_1', titleTemplate: 'T', bodyTemplate: 'B' },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: {},
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('success')
    const [url] = fetchFn.mock.calls[0] as [string, RequestInit]
    // Sent to the decrypted URL, signed with the decrypted secret.
    expect(url).toContain('https://oapi.dingtalk.com/robot/send?access_token=secret-token')
    expect(url).not.toContain('enc:')
    expect(url).toContain('sign=')
    expect(url).toContain('timestamp=')
  })

  it('fails send_dingtalk_group_message when the internal processing view is not in the sheet', async () => {
    process.env.APP_BASE_URL = 'https://app.example.com'
    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ id: 'dt_1', name: 'Ops Group', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test', secret: null, enabled: true }],
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationId: 'dt_1',
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
          internalViewId: 'missing_view',
        },
      }],
    })

    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('Internal view not found')
    expect(String(queryFn.mock.calls[1]?.[0] ?? '')).toContain('sheet_id = $2')
    expect(queryFn.mock.calls[1]?.[1]).toEqual(['missing_view', 'sheet_1'])
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('executes send_dingtalk_group_message across multiple destinations', async () => {
    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [
          { id: 'dt_1', name: 'Ops Group', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test', secret: null, enabled: true },
          { id: 'dt_2', name: 'Escalation Group', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test-2', secret: null, enabled: true },
        ],
      })
      .mockResolvedValue({ rows: [] })
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationIds: ['dt_1', 'dt_2'],
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
        },
      }],
    })

    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('success')
    expect(result.steps[0].output).toEqual(expect.objectContaining({
      destinationIds: ['dt_1', 'dt_2'],
      destinationNames: ['Ops Group', 'Escalation Group'],
      sentCount: 2,
    }))
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(String(fetchFn.mock.calls[0]?.[0] ?? '')).toContain('access_token=test')
    expect(String(fetchFn.mock.calls[1]?.[0] ?? '')).toContain('access_token=test-2')
    const insertCalls = queryFn.mock.calls.filter((call) => String(call[0]).includes('INSERT INTO dingtalk_group_deliveries'))
    expect(insertCalls).toHaveLength(2)
  })

  it('fails send_dingtalk_group_message for legacy invalid webhook without fetch', async () => {
    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ id: 'dt_1', name: 'Legacy Group', webhook_url: 'https://example.com/hook', secret: null, enabled: true }],
      })
      .mockResolvedValue({ rows: [] })
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationId: 'dt_1',
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
        },
      }],
    })

    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('DingTalk robot URL')
    expect(result.steps[0].output).toEqual(expect.objectContaining({
      sentCount: 0,
      failedDestinationIds: ['dt_1'],
    }))
    expect(fetchFn).not.toHaveBeenCalled()
    const insertCalls = queryFn.mock.calls.filter((call) => String(call[0]).includes('INSERT INTO dingtalk_group_deliveries'))
    expect(insertCalls).toHaveLength(1)
    expect(insertCalls[0]?.[1]?.[8]).toContain('DingTalk robot URL')
  })

  it('validates all DingTalk group webhooks before sending any destination', async () => {
    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [
          { id: 'dt_valid', name: 'Ops Group', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test', secret: null, enabled: true },
          { id: 'dt_legacy', name: 'Legacy Group', webhook_url: 'https://example.com/hook', secret: null, enabled: true },
        ],
      })
      .mockResolvedValue({ rows: [] })
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationIds: ['dt_valid', 'dt_legacy'],
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
        },
      }],
    })

    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('1 of 2 DingTalk destinations failed validation')
    expect(result.steps[0].output).toEqual(expect.objectContaining({
      sentCount: 0,
      failedDestinationIds: ['dt_legacy'],
    }))
    expect(fetchFn).not.toHaveBeenCalled()
    const insertCalls = queryFn.mock.calls.filter((call) => String(call[0]).includes('INSERT INTO dingtalk_group_deliveries'))
    expect(insertCalls).toHaveLength(1)
    expect(insertCalls[0]?.[1]?.[1]).toBe('dt_legacy')
  })

  it('executes send_dingtalk_group_message with dynamic record destinations', async () => {
    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [
          { id: 'dt_1', name: 'Ops Group', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test', secret: null, enabled: true },
          { id: 'dt_2', name: 'Escalation Group', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test-2', secret: null, enabled: true },
        ],
      })
      .mockResolvedValue({ rows: [] })
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationIdFieldPaths: ['record.opsDestinationId', 'record.escalationDestinationIds'],
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
        },
      }],
    })

    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: {
        title: 'Incident',
        status: 'open',
        opsDestinationId: 'dt_1',
        escalationDestinationIds: ['dt_2', { destinationId: 'dt_1' }],
      },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('success')
    expect(result.steps[0].output).toEqual(expect.objectContaining({
      destinationIds: ['dt_1', 'dt_2'],
      destinationNames: ['Ops Group', 'Escalation Group'],
      staticDestinationCount: 0,
      dynamicDestinationCount: 2,
      destinationFieldPath: 'opsDestinationId',
      destinationFieldPaths: ['opsDestinationId', 'escalationDestinationIds'],
      sentCount: 2,
    }))
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it('records DingTalk application error diagnostics for send_dingtalk_group_message', async () => {
    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ id: 'dt_1', name: 'Ops Group', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test', secret: null, enabled: true }],
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ errcode: 310000, errmsg: 'signature mismatch' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationId: 'dt_1',
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('signature mismatch')
    const insertArgs = queryFn.mock.calls[1]?.[1] as unknown[] | undefined
    expect(insertArgs?.[6]).toBe(200)
    expect(insertArgs?.[7]).toContain('signature mismatch')
    expect(insertArgs?.[8]).toContain('signature mismatch')
  })

  it('notifies the rule creator when send_dingtalk_group_message fails', async () => {
    process.env.DINGTALK_APP_KEY = 'dt-app-key'
    process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
    process.env.DINGTALK_AGENT_ID = '123456789'

    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ id: 'dt_1', name: 'Ops Group', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test', secret: null, enabled: true }],
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ local_user_id: 'user_1', dingtalk_user_id: 'dt-user-1' }] })
      .mockResolvedValue({ rows: [], rowCount: 1 })
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 310000, errmsg: 'signature mismatch' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'app-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', task_id: 778899 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationId: 'dt_1',
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_2',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0].output).toEqual(expect.objectContaining({
      failureAlert: expect.objectContaining({ status: 'success', notifiedUsers: 1 }),
    }))
    expect(fetchFn).toHaveBeenCalledTimes(3)
    const [, notificationInit] = fetchFn.mock.calls[2] as [string, RequestInit]
    const payload = JSON.parse(notificationInit.body as string)
    expect(payload.userid_list).toBe('dt-user-1')
    expect(payload.msg.markdown.text).toContain('MetaSheet DingTalk group delivery failed')
    expect(payload.msg.markdown.text).toContain('Rule: rule_1')
    expect(payload.msg.markdown.text).toContain('signature mismatch')

    const personInsertCalls = queryFn.mock.calls.filter((call) => String(call[0]).includes('INSERT INTO dingtalk_person_deliveries'))
    expect(personInsertCalls).toHaveLength(1)
    const insertArgs = personInsertCalls[0]?.[1] as unknown[] | undefined
    expect(insertArgs?.[1]).toBe('user_1')
    expect(insertArgs?.[2]).toBe('dt-user-1')
    expect(insertArgs?.[6]).toBe(true)
    expect(insertArgs?.[7]).toBe('success')
  })

  // PR #4046 Phase B: when the rule-creator ALERT send itself has an unknowable outcome (network
  // error — real transport marks it), the person-delivery telemetry records the DISTINCT
  // 'outcome_unknown' state instead of 'failed', and the alert is not resent.
  it('records outcome_unknown telemetry when the rule-creator alert send outcome is unknowable (no resend)', async () => {
    process.env.DINGTALK_APP_KEY = 'dt-app-key'
    process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
    process.env.DINGTALK_AGENT_ID = '123456789'

    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ id: 'dt_1', name: 'Ops Group', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test', secret: null, enabled: true }],
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ local_user_id: 'user_1', dingtalk_user_id: 'dt-user-1' }] })
      .mockResolvedValue({ rows: [], rowCount: 1 })
    const fetchFn = vi.fn()
      // group robot send rejected by DingTalk → triggers the rule-creator alert path
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 310000, errmsg: 'signature mismatch' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'app-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      // the alert asyncsend REJECTS at network level → transport (send tier) marks outcome-unknown
      .mockRejectedValueOnce(new TypeError('fetch failed')) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationId: 'dt_1',
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_2',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0].output).toEqual(expect.objectContaining({
      failureAlert: expect.objectContaining({ status: 'failed' }),
    }))
    // robot send + gettoken + ONE alert asyncsend attempt — never resent on ambiguity.
    expect(fetchFn).toHaveBeenCalledTimes(3)
    const personInsertCalls = queryFn.mock.calls.filter((call) => String(call[0]).includes('INSERT INTO dingtalk_person_deliveries'))
    expect(personInsertCalls).toHaveLength(1)
    const insertArgs = personInsertCalls[0]?.[1] as unknown[] | undefined
    expect(insertArgs?.[1]).toBe('user_1')
    expect(insertArgs?.[6]).toBe(false)
    expect(insertArgs?.[7]).toBe('outcome_unknown')
  })

  it('audits a skipped rule-creator alert when the creator is not linked to DingTalk', async () => {
    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ id: 'dt_1', name: 'Ops Group', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test', secret: null, enabled: true }],
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ local_user_id: 'user_1', dingtalk_user_id: null }] })
      .mockResolvedValue({ rows: [], rowCount: 1 })
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ errcode: 310000, errmsg: 'signature mismatch' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationId: 'dt_1',
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_2',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0].output).toEqual(expect.objectContaining({
      failureAlert: expect.objectContaining({ status: 'skipped', reason: 'rule_creator_not_linked' }),
    }))
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const personInsertCalls = queryFn.mock.calls.filter((call) => String(call[0]).includes('INSERT INTO dingtalk_person_deliveries'))
    expect(personInsertCalls).toHaveLength(1)
    const insertArgs = personInsertCalls[0]?.[1] as unknown[] | undefined
    expect(insertArgs?.[1]).toBe('user_1')
    expect(insertArgs?.[6]).toBe(false)
    expect(insertArgs?.[7]).toBe('skipped')
    expect(insertArgs?.[10]).toContain('not linked')
  })

  it('keeps send_dingtalk_group_message successful when delivery history persistence fails', async () => {
    process.env.APP_BASE_URL = 'https://app.example.com'
    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ id: 'dt_1', name: 'Ops Group', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test', secret: null, enabled: true }],
      })
      .mockResolvedValueOnce({
        rows: [{ id: 'view_form', sheet_id: 'sheet_1', config: { publicForm: { enabled: true, publicToken: 'public-token', accessMode: 'dingtalk' } } }],
      })
      .mockResolvedValueOnce({ rows: [{ id: 'view_grid' }] })
      .mockRejectedValueOnce(new Error('delivery history unavailable'))
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationId: 'dt_1',
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
          publicFormViewId: 'view_form',
          internalViewId: 'view_grid',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('success')
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(queryFn).toHaveBeenCalledTimes(4)
    const [, sendInit] = fetchFn.mock.calls[0] as [string, RequestInit]
    const payload = JSON.parse(sendInit.body as string)
    expect(payload.markdown.text).toContain('表单访问：钉钉登录 + 绑定本地用户')
    expect(payload.markdown.text).toContain('允许范围：所有已绑定钉钉的本地用户可填写')
  })

  it('truncates an oversized title/body before sending a group message instead of failing delivery', async () => {
    process.env.APP_BASE_URL = 'https://app.example.com'
    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ id: 'dt_1', name: 'Ops Group', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test', secret: null, enabled: true }],
      })
      .mockResolvedValue({ rows: [] })
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const oversizedTitle = 'T'.repeat(200)
    const oversizedBody = 'B'.repeat(25_000)
    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationId: 'dt_1',
          titleTemplate: oversizedTitle,
          bodyTemplate: oversizedBody,
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('success')
    const [, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    const payload = JSON.parse(init.body as string)
    // 128-char title cap, ellipsis-terminated (never the raw 200-char input).
    expect(payload.markdown.title.length).toBe(128)
    expect(payload.markdown.title.endsWith('…')).toBe(true)
    expect(payload.markdown.title).not.toBe(oversizedTitle)
    // 20000-char body cap, ellipsis-terminated (never the raw 25000-char input).
    expect(payload.markdown.text.endsWith('…')).toBe(true)
    expect(payload.markdown.text.length).toBeLessThan(oversizedBody.length)
    expect(payload.markdown.text.length).toBeLessThan(20_200)
  })

  it('fails send_dingtalk_group_message when destination is missing', async () => {
    const queryFn = vi.fn(async () => ({ rows: [] }))
    deps = createMockDeps({ queryFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationId: 'dt_missing',
          titleTemplate: 'Title',
          bodyTemplate: 'Body',
        },
      }],
    })

    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1' })
    expect(result.status).toBe('failed')
    expect(result.steps[0].status).toBe('failed')
    expect(result.steps[0].error).toContain('destinations not found')
    expect(result.steps[0].error).toContain('dt_missing')
  })

  it('fails send_dingtalk_group_message when the selected public form share is expired', async () => {
    process.env.APP_BASE_URL = 'https://app.example.com'
    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ id: 'dt_1', name: 'Ops Group', webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test', secret: null, enabled: true }],
      })
      .mockResolvedValueOnce({
        rows: [{
          id: 'view_form',
          sheet_id: 'sheet_1',
          config: { publicForm: { enabled: true, publicToken: 'public-token', expiresAt: '2000-01-01T00:00:00.000Z' } },
        }],
      })
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch
    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationId: 'dt_1',
          titleTemplate: 'Title',
          bodyTemplate: 'Body',
          publicFormViewId: 'view_form',
        },
      }],
    })

    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('Selected public form view has expired')
    expect(String(queryFn.mock.calls[1]?.[0] ?? '')).toContain("type = 'form'")
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('scopes send_dingtalk_group_message destinations to the current sheet and rule creator', async () => {
    const queryFn = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM dingtalk_group_destinations')) {
        expect(sql).toContain('sheet_id = $2')
        expect(sql).toContain('org_id IS NULL AND created_by = $3')
        expect(sql).toContain('FROM user_orgs uo')
        expect(sql).toContain('uo.org_id = dg.org_id')
        // #4526 review fix: a deactivated platform account must not keep org-scoped DingTalk
        // destination access via a still-active user_orgs row — dual is_active filter.
        expect(sql).toContain('JOIN users u ON u.id = uo.user_id')
        expect(sql).toContain('u.is_active = true')
        expect(params).toEqual([['dt_other_sheet'], 'sheet_1', 'user_1'])
      }
      return { rows: [], rowCount: 0 }
    })
    deps = createMockDeps({ queryFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      createdBy: 'user_1',
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationId: 'dt_other_sheet',
          titleTemplate: 'Title',
          bodyTemplate: 'Body',
        },
      }],
    })

    const result = await executor.execute(rule, {
      recordId: 'r1',
      sheetId: 'sheet_1',
      actorId: 'user_2',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0].status).toBe('failed')
    expect(result.steps[0].error).toContain('DingTalk destinations not found')
    expect(result.steps[0].error).toContain('dt_other_sheet')
    expect(result.steps[0].output).toEqual(expect.objectContaining({
      failureAlert: expect.objectContaining({ status: 'skipped', reason: 'rule_creator_not_linked' }),
    }))
    expect(queryFn).toHaveBeenCalledTimes(3)
  })

  it('fails send_dingtalk_group_message when dynamic record path resolves no destinations', async () => {
    deps = createMockDeps()
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationIdFieldPath: 'record.opsDestinationId',
          titleTemplate: 'Title',
          bodyTemplate: 'Body',
        },
      }],
    })

    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { opsDestinationId: [] },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('record field paths: opsDestinationId')
  })

  it('executes send_dingtalk_person_message action successfully', async () => {
    process.env.DINGTALK_APP_KEY = 'dt-app-key'
    process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
    process.env.DINGTALK_AGENT_ID = '123456789'
    process.env.APP_BASE_URL = 'https://app.example.com'

    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{
          id: 'view_form',
          sheet_id: 'sheet_1',
          config: {
            publicForm: {
              enabled: true,
              publicToken: 'public-token',
              accessMode: 'dingtalk_granted',
              allowedUserIds: ['user_1'],
              allowedMemberGroupIds: ['group_1'],
            },
          },
        }],
      })
      .mockResolvedValueOnce({ rows: [{ id: 'view_grid' }] })
      .mockResolvedValueOnce({
        rows: [
          { local_user_id: 'user_1', local_user_active: true, dingtalk_user_id: 'dt-user-1' },
          { local_user_id: 'user_2', local_user_active: true, dingtalk_user_id: 'dt-user-2' },
        ],
      })
      .mockResolvedValue({ rows: [] })
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'app-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', task_id: 778899 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_person_message',
        config: {
          userIds: ['user_1', 'user_2'],
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
          publicFormViewId: 'view_form',
          internalViewId: 'view_grid',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('success')
    expect(result.steps[0].actionType).toBe('send_dingtalk_person_message')
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(String(queryFn.mock.calls[0]?.[0] ?? '')).toContain("type = 'form'")
    const [, sendInit] = findDingTalkPersonSend(fetchFn)
    const payload = JSON.parse(sendInit.body as string)
    expect(payload.userid_list).toBe('dt-user-1,dt-user-2')
    expect(payload.msg.markdown.text).toContain('/multitable/public-form/sheet_1/view_form?publicToken=public-token')
    expect(payload.msg.markdown.text).toContain('表单访问：钉钉登录 + 本地授权')
    expect(payload.msg.markdown.text).toContain('允许范围：1 个本地用户、1 个本地成员组通过钉钉校验后可填写')
    expect(payload.msg.markdown.text).toContain('/multitable/sheet_1/view_grid?recordId=r1')
    expect(payload.msg.markdown.text).toContain('处理权限：需登录系统并具备该表格/视图访问权限')
    const insertCalls = queryFn.mock.calls.filter((call) => String(call[0]).includes('INSERT INTO dingtalk_person_deliveries'))
    expect(insertCalls).toHaveLength(2)
  })

  // DT-HARDEN-06: work notifications go out in batches of 100. When a later batch threw,
  // the catch marked EVERY resolved recipient failed — including the earlier batches that
  // had already been sent AND already had a success row written. The same recipient ended
  // up with both a success and a failed delivery row for one send attempt.
  it('records only unsent recipients as failed when a later batch throws (DT-HARDEN-06)', async () => {
    process.env.DINGTALK_APP_KEY = 'dt-app-key'
    process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
    process.env.DINGTALK_AGENT_ID = '123456789'

    const recipientCount = 150 // → two batches: 100 + 50
    const recipientRows = Array.from({ length: recipientCount }, (_, i) => ({
      local_user_id: `user_${i}`,
      local_user_active: true,
      dingtalk_user_id: `dt-user-${i}`,
    }))

    const queryFn = vi.fn()
      .mockResolvedValueOnce({ rows: recipientRows })
      .mockResolvedValue({ rows: [] })

    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'app-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      // batch 1 (100 recipients) succeeds
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', task_id: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      // batch 2 (50 recipients) is rejected by DingTalk
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 88, errmsg: 'rate limited' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_person_message',
        config: {
          userIds: recipientRows.map((row) => row.local_user_id),
          titleTemplate: 'T',
          bodyTemplate: 'B',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: {},
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('failed')

    const deliveryInserts = queryFn.mock.calls
      .filter((call) => String(call[0]).includes('INSERT INTO dingtalk_person_deliveries'))
      .map((call) => {
        const params = call[1] as unknown[]
        return { localUserId: String(params[1]), status: String(params[7]) }
      })

    const succeeded = deliveryInserts.filter((row) => row.status === 'success').map((row) => row.localUserId)
    const failed = deliveryInserts.filter((row) => row.status === 'failed').map((row) => row.localUserId)

    // Exactly one row per recipient — no double-recording.
    expect(deliveryInserts).toHaveLength(recipientCount)
    expect(succeeded).toHaveLength(100)
    expect(failed).toHaveLength(50)

    // The load-bearing invariant: nobody is both success and failed for one attempt.
    const overlap = succeeded.filter((id) => failed.includes(id))
    expect(overlap).toEqual([])

    // Partial success is reported as a partial result.
    expect(result.steps[0]?.output).toMatchObject({ notifiedUsers: 100, failedRecipientCount: 50 })
    // Definite rejection (errcode 88 envelope — the transport never marks HTTP-200 envelopes):
    // NOTHING is outcome_unknown. Mutation guard for Phase B: classifying definite rejections as
    // outcome_unknown would flip the 50 'failed' assertions above red.
    expect((result.steps[0]?.output as { deliveryOutcomeUnknown?: boolean }).deliveryOutcomeUnknown).toBeUndefined()
  })

  // PR #4046 Phase B: a send whose outcome is UNKNOWABLE (network error — the real transport
  // marks it isDingTalkOutcomeUnknown) records the DISTINCT `outcome_unknown` state for exactly
  // the recipients of the batch that was IN FLIGHT. Batches never attempted have a KNOWN
  // outcome (not sent) and stay `failed`; earlier successful batches keep success. Nobody is
  // resent — the executor makes exactly one send attempt per batch, and the step output carries
  // deliveryOutcomeUnknown for the execution record.
  it('records ONLY the in-flight batch as outcome_unknown when the send outcome is unknowable (marker consumed; no resend)', async () => {
    process.env.DINGTALK_APP_KEY = 'dt-app-key'
    process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
    process.env.DINGTALK_AGENT_ID = '123456789'

    const recipientCount = 250 // → three batches: 100 + 100 + 50
    const recipientRows = Array.from({ length: recipientCount }, (_, i) => ({
      local_user_id: `user_${i}`,
      local_user_active: true,
      dingtalk_user_id: `dt-user-${i}`,
    }))

    const queryFn = vi.fn()
      .mockResolvedValueOnce({ rows: recipientRows })
      .mockResolvedValue({ rows: [] })

    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'app-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      // batch 1 (100 recipients) succeeds
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', task_id: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      // batch 2 (100 recipients): the fetch REJECTS at network level — the real client/transport
      // (send tier) rethrows it marked outcome-unknown, with NO transport-level resend.
      .mockRejectedValueOnce(new TypeError('fetch failed')) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_person_message',
        config: {
          userIds: recipientRows.map((row) => row.local_user_id),
          titleTemplate: 'T',
          bodyTemplate: 'B',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: {},
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('failed')
    // token + batch1 + batch2 only — batch 2's failure is NOT resent and batch 3 is never sent.
    expect(fetchFn).toHaveBeenCalledTimes(3)

    const deliveryInserts = queryFn.mock.calls
      .filter((call) => String(call[0]).includes('INSERT INTO dingtalk_person_deliveries'))
      .map((call) => {
        const params = call[1] as unknown[]
        return { localUserId: String(params[1]), status: String(params[7]) }
      })

    const succeeded = deliveryInserts.filter((row) => row.status === 'success').map((row) => row.localUserId)
    const outcomeUnknown = deliveryInserts.filter((row) => row.status === 'outcome_unknown').map((row) => row.localUserId)
    const failed = deliveryInserts.filter((row) => row.status === 'failed').map((row) => row.localUserId)

    expect(deliveryInserts).toHaveLength(recipientCount)
    expect(succeeded).toHaveLength(100) // batch 1: sent, response seen
    expect(outcomeUnknown).toHaveLength(100) // batch 2: attempted, outcome unknowable
    expect(failed).toHaveLength(50) // batch 3: never attempted — KNOWN not sent
    // the in-flight batch is exactly batch 2 (userIds preserve recipient order)
    expect(outcomeUnknown).toEqual(recipientRows.slice(100, 200).map((row) => row.local_user_id))
    expect(failed).toEqual(recipientRows.slice(200).map((row) => row.local_user_id))

    expect(result.steps[0]?.output).toMatchObject({
      notifiedUsers: 100,
      failedRecipientCount: 50,
      deliveryOutcomeUnknown: true,
      outcomeUnknownRecipientCount: 100,
    })
  })

  it('truncates an oversized title/body before sending a person message instead of failing delivery', async () => {
    process.env.DINGTALK_APP_KEY = 'dt-app-key'
    process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
    process.env.DINGTALK_AGENT_ID = '123456789'
    process.env.APP_BASE_URL = 'https://app.example.com'

    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ local_user_id: 'user_1', local_user_active: true, dingtalk_user_id: 'dt-user-1' }],
      })
      .mockResolvedValue({ rows: [] })
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'app-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', task_id: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const oversizedTitle = 'T'.repeat(200)
    const oversizedBody = 'B'.repeat(25_000)
    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_person_message',
        config: {
          userIds: ['user_1'],
          titleTemplate: oversizedTitle,
          bodyTemplate: oversizedBody,
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('success')
    const [, sendInit] = findDingTalkPersonSend(fetchFn)
    const payload = JSON.parse(sendInit.body as string)
    // 128-char title cap, ellipsis-terminated (never the raw 200-char input).
    expect(payload.msg.markdown.title.length).toBe(128)
    expect(payload.msg.markdown.title.endsWith('…')).toBe(true)
    expect(payload.msg.markdown.title).not.toBe(oversizedTitle)
    // 20000-char body cap, ellipsis-terminated (never the raw 25000-char input).
    expect(payload.msg.markdown.text.endsWith('…')).toBe(true)
    expect(payload.msg.markdown.text.length).toBeLessThan(oversizedBody.length)
    expect(payload.msg.markdown.text.length).toBeLessThan(20_200)
  })

  // DT-OPS-04. NOTE what this test can and cannot prove. It sets DINGTALK_APP_KEY, and
  // `readDingTalkMessageConfigFromRuntime` returns env config BEFORE it consults the
  // integrationId argument — so the scoping itself is INVISIBLE here, and the assertion below
  // is a string pin on the SQL, nothing more. The behaviour (corp A's employee gets corp A's
  // token, corp B's gets corp B's) is proved with no env vars and real stored credentials in
  // `tests/integration/dingtalk-person-message-integration-scoping.db.test.ts`.
  it('surfaces the binding integration_id in the recipient query (DT-OPS-04 SQL shape)', async () => {
    process.env.DINGTALK_APP_KEY = 'dt-app-key'
    process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
    process.env.DINGTALK_AGENT_ID = '123456789'

    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ local_user_id: 'user_1', local_user_active: true, dingtalk_user_id: 'dt-1', integration_id: 'dir-A' }],
      })
      .mockResolvedValue({ rows: [] })
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'tok' }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{ type: 'send_dingtalk_person_message', config: { userIds: ['user_1'], titleTemplate: 'T', bodyTemplate: 'B' } }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', data: {}, sheetId: 'sheet_1', actorId: 'user_1' })

    expect(result.status).toBe('success')
    // The recipient query must surface the binding's integration so the config resolver
    // can be scoped to it.
    expect(String(queryFn.mock.calls[0]?.[0] ?? '')).toContain('integration_id')
  })

  // §7.5 asked for correct credentials, never for a refusal — and a refusal would ALSO abort
  // the unrelated actions that follow, because `executeActions` fail-stops. Recipients are
  // grouped by integration and each group is sent with its own token. Which token reaches
  // which recipient is env-free and proved in the real-DB lane (see the note above).
  it('splits a two-corp audience into one batch per integration rather than refusing (DT-OPS-04)', async () => {
    process.env.DINGTALK_APP_KEY = 'dt-app-key'
    process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
    process.env.DINGTALK_AGENT_ID = '123456789'

    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [
          { local_user_id: 'user_1', local_user_active: true, dingtalk_user_id: 'dt-1', integration_id: 'dir-A' },
          { local_user_id: 'user_2', local_user_active: true, dingtalk_user_id: 'dt-2', integration_id: 'dir-B' },
        ],
      })
      .mockResolvedValue({ rows: [] })
    // Fresh Response per call — a real fetch never resolves an already-consumed body;
    // this test spans 4 fetches (2 tokens + 2 sends) and the transport no longer
    // swallows the double-read TypeError a single shared mockResolvedValue Response
    // produces (body-phase timeout fix, PR #4046).
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'tok', expires_in: 7200 }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{ type: 'send_dingtalk_person_message', config: { userIds: ['user_1', 'user_2'], titleTemplate: 'T', bodyTemplate: 'B' } }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', data: {}, sheetId: 'sheet_1', actorId: 'user_1' })

    expect(result.status).toBe('success')
    expect(result.steps[0]?.output).toMatchObject({ notifiedUsers: 2, integrationCount: 2, batchCount: 2 })

    // Two corps → two sends, and a corp's userid is never carried in the other corp's batch.
    const sends = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter((call) => String(call[0] ?? '').includes('asyncsend'))
      .map((call) => JSON.parse(String((call[1] as RequestInit).body ?? '{}')).userid_list as string)
    expect(sends.sort()).toEqual(['dt-1', 'dt-2'])
  })

  it('fails send_dingtalk_person_message when the internal processing view is not in the sheet', async () => {
    process.env.DINGTALK_APP_KEY = 'dt-app-key'
    process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
    process.env.DINGTALK_AGENT_ID = '123456789'
    process.env.APP_BASE_URL = 'https://app.example.com'

    const queryFn = vi.fn()
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_person_message',
        config: {
          userIds: ['user_1'],
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
          internalViewId: 'missing_view',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('Internal view not found')
    expect(String(queryFn.mock.calls[0]?.[0] ?? '')).toContain('sheet_id = $2')
    expect(queryFn.mock.calls[0]?.[1]).toEqual(['missing_view', 'sheet_1'])
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('fails send_dingtalk_person_message when the selected public form view is not a form view', async () => {
    process.env.APP_BASE_URL = 'https://app.example.com'
    const queryFn = vi.fn(async (sql: string, params?: unknown[]) => {
      expect(sql).toContain("type = 'form'")
      expect(params).toEqual(['view_grid', 'sheet_1'])
      return { rows: [], rowCount: 0 }
    })
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch
    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_person_message',
        config: {
          userIds: ['user_1'],
          titleTemplate: 'Title',
          bodyTemplate: 'Body',
          publicFormViewId: 'view_grid',
        },
      }],
    })

    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('Public form view not found')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('executes send_dingtalk_person_message for member group recipients', async () => {
    process.env.DINGTALK_APP_KEY = 'dt-app-key'
    process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
    process.env.DINGTALK_AGENT_ID = '123456789'

    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ id: 'group_1' }],
      })
      .mockResolvedValueOnce({
        rows: [
          { local_user_id: 'user_1' },
          { local_user_id: 'user_2' },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { local_user_id: 'user_1', local_user_active: true, dingtalk_user_id: 'dt-user-1' },
          { local_user_id: 'user_2', local_user_active: true, dingtalk_user_id: 'dt-user-2' },
        ],
      })
      .mockResolvedValue({ rows: [] })
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'app-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', task_id: 778899 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_person_message',
        config: {
          memberGroupIds: ['group_1'],
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { title: 'Incident', status: 'open' },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('success')
    expect(fetchFn).toHaveBeenCalledTimes(2)
    const [, sendInit] = findDingTalkPersonSend(fetchFn)
    const payload = JSON.parse(sendInit.body as string)
    expect(payload.userid_list).toBe('dt-user-1,dt-user-2')
    expect(result.steps[0].output).toMatchObject({
      notifiedUsers: 2,
      staticRecipientCount: 0,
      memberGroupRecipientCount: 2,
      dynamicRecipientCount: 0,
      memberGroupIds: ['group_1'],
    })
  })

  it('executes send_dingtalk_person_message with dynamic member group recipients from the record', async () => {
    process.env.DINGTALK_APP_KEY = 'dt-app-key'
    process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
    process.env.DINGTALK_AGENT_ID = '123456789'

    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ id: 'group_1' }, { id: 'group_2' }],
      })
      .mockResolvedValueOnce({
        rows: [
          { local_user_id: 'user_1' },
          { local_user_id: 'user_2' },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { local_user_id: 'user_1', local_user_active: true, dingtalk_user_id: 'dt-user-1' },
          { local_user_id: 'user_2', local_user_active: true, dingtalk_user_id: 'dt-user-2' },
        ],
      })
      .mockResolvedValue({ rows: [] })
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'app-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', task_id: 778899 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_person_message',
        config: {
          memberGroupIdFieldPaths: ['record.escalationGroupId', 'record.watcherGroupIds'],
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: {
        title: 'Incident',
        status: 'open',
        escalationGroupId: 'group_1',
        watcherGroupIds: [{ id: 'group_2' }, { subjectId: 'group_1' }],
      },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('success')
    expect(fetchFn).toHaveBeenCalledTimes(2)
    const [, sendInit] = findDingTalkPersonSend(fetchFn)
    const payload = JSON.parse(sendInit.body as string)
    expect(payload.userid_list).toBe('dt-user-1,dt-user-2')
    expect(result.steps[0].output).toMatchObject({
      notifiedUsers: 2,
      staticRecipientCount: 0,
      memberGroupRecipientCount: 2,
      dynamicRecipientCount: 0,
      dynamicMemberGroupRecipientCount: 2,
      memberGroupIds: ['group_1', 'group_2'],
      memberGroupRecipientFieldPath: 'escalationGroupId',
      memberGroupRecipientFieldPaths: ['escalationGroupId', 'watcherGroupIds'],
    })
  })

  it('skips unlinked DingTalk person recipients while sending to linked users', async () => {
    process.env.DINGTALK_APP_KEY = 'dt-app-key'
    process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
    process.env.DINGTALK_AGENT_ID = '123456789'

    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ local_user_id: 'user_1', local_user_active: true, dingtalk_user_id: 'dt-user-1' }],
      })
      .mockResolvedValue({ rows: [] })
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'app-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', task_id: 778899 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch
    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_person_message',
        config: {
          userIds: ['user_1', 'user_2'],
          titleTemplate: 'Title',
          bodyTemplate: 'Body',
        },
      }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1', actorId: 'user_1' })

    expect(result.status).toBe('success')
    expect(result.steps[0].output).toMatchObject({
      notifiedUsers: 1,
      skippedRecipientCount: 1,
      skippedUserIds: ['user_2'],
      // 客户反馈 2026-10-21 (a): the partial case stays success but carries the per-cause count.
      skippedReasonCounts: { notLinked: 0, inactive: 0, notFound: 1 },
    })
    expect((result.steps[0].output as Record<string, unknown>).reason).toBeUndefined()
    const [, sendInit] = findDingTalkPersonSend(fetchFn)
    expect(JSON.parse(sendInit.body as string).userid_list).toBe('dt-user-1')
    const insertCalls = queryFn.mock.calls.filter((call) => String(call[0]).includes('INSERT INTO dingtalk_person_deliveries'))
    expect(insertCalls).toHaveLength(2)
    expect(insertCalls[0]?.[1]?.[1]).toBe('user_2')
    expect(insertCalls[0]?.[1]?.[7]).toBe('skipped')
    expect(insertCalls[1]?.[1]?.[1]).toBe('user_1')
    expect(insertCalls[1]?.[1]?.[7]).toBe('success')
  })

  it('marks DingTalk person delivery as skipped when all recipients are unlinked', async () => {
    const queryFn = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValue({ rows: [] })
    const fetchFn = vi.fn(async () => new Response('unexpected', { status: 500 })) as unknown as typeof fetch
    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_person_message',
        config: {
          userIds: ['user_1'],
          titleTemplate: 'Title',
          bodyTemplate: 'Body',
        },
      }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1', actorId: 'user_1' })

    expect(result.status).toBe('skipped')
    expect(result.steps[0]).toMatchObject({
      actionType: 'send_dingtalk_person_message',
      status: 'skipped',
      error: 'No DingTalk recipient was reached: 1 skipped (not linked: 0, inactive: 0, not found: 1) (DINGTALK_RECIPIENTS_UNREACHABLE)',
      output: {
        reason: DINGTALK_RECIPIENTS_UNREACHABLE_REASON,
        notifiedUsers: 0,
        skippedRecipientCount: 1,
        skippedUserIds: ['user_1'],
      },
    })
    expect(fetchFn).not.toHaveBeenCalled()
    const insertCall = queryFn.mock.calls.find((call) => String(call[0]).includes('INSERT INTO dingtalk_person_deliveries'))
    expect(insertCall?.[1]?.[1]).toBe('user_1')
    expect(insertCall?.[1]?.[6]).toBe(false)
    expect(insertCall?.[1]?.[7]).toBe('skipped')
  })

  // 客户反馈 2026-10-21 (a): a person message that reaches NOBODY is a distinct, values-free outcome — never a
  // plain success, and never a failure that fail-stops the rest of the rule.
  describe('zero-notified DingTalk person message outcome', () => {
    const RECIPIENT_ROWS: Record<string, { local_user_active: boolean; dingtalk_user_id: string | null }> = {
      u_linked: { local_user_active: true, dingtalk_user_id: 'dt-linked' },
      u_unlinked: { local_user_active: true, dingtalk_user_id: null },
      u_inactive: { local_user_active: false, dingtalk_user_id: 'dt-inactive' },
    }
    function recipientAwareQuery() {
      return vi.fn(async (sql: unknown, params?: unknown[]) => {
        const text = typeof sql === 'string' ? sql : ''
        if (/FROM meta_sheets/i.test(text)) return { rows: [{ base_id: 'base_mock' }], rowCount: 1 }
        if (/FROM users u/i.test(text) && /directory_account_links/i.test(text)) {
          const ids = (params?.[0] as string[]) ?? []
          const rows = ids
            .filter((id) => RECIPIENT_ROWS[id])
            .map((id) => ({ local_user_id: id, ...RECIPIENT_ROWS[id], integration_id: null }))
          return { rows, rowCount: rows.length }
        }
        return { rows: [], rowCount: 0 }
      })
    }
    function okFetch() {
      return vi.fn(async (url: unknown) => {
        const body = String(url).includes('gettoken')
          ? { errcode: 0, errmsg: 'ok', access_token: 'app-access-token' }
          : { errcode: 0, errmsg: 'ok', task_id: 4242 }
        return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }) as unknown as typeof fetch
    }
    const personAction = (userIds: string[]) => ({
      type: 'send_dingtalk_person_message' as const,
      config: { userIds, titleTemplate: 'Title', bodyTemplate: 'Body' },
    })

    beforeEach(() => {
      process.env.DINGTALK_APP_KEY = 'dt-app-key'
      process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
      process.env.DINGTALK_AGENT_ID = '123456789'
    })

    it('all recipients skipped -> skipped step with the reason code, per-cause counts and an id-free error', async () => {
      const queryFn = recipientAwareQuery()
      const fetchFn = okFetch()
      executor = new AutomationExecutor(createMockDeps({ queryFn, fetchFn }))
      const result = await executor.execute(
        createMockRule({ actions: [personAction(['u_unlinked', 'u_inactive', 'u_missing'])] }),
        { recordId: 'r1', sheetId: 'sheet_1', actorId: 'user_1' },
      )

      expect(result.status).toBe('skipped')
      expect(result.steps[0].status).toBe('skipped')
      expect(result.steps[0].output).toMatchObject({
        reason: DINGTALK_RECIPIENTS_UNREACHABLE_REASON,
        notifiedUsers: 0,
        skippedRecipientCount: 3,
        skippedReasonCounts: { notLinked: 1, inactive: 1, notFound: 1 },
        // ids stay in the stored output, as before
        skippedUserIds: ['u_unlinked', 'u_inactive', 'u_missing'],
      })
      const error = result.steps[0].error ?? ''
      expect(error).toContain('DINGTALK_RECIPIENTS_UNREACHABLE')
      for (const id of ['u_unlinked', 'u_inactive', 'u_missing']) expect(error).not.toContain(id)
      expect(fetchFn).not.toHaveBeenCalled()
    })

    it('some recipients notified -> success with the skipped count and no unreachable reason', async () => {
      const queryFn = recipientAwareQuery()
      const fetchFn = okFetch()
      executor = new AutomationExecutor(createMockDeps({ queryFn, fetchFn }))
      const result = await executor.execute(
        createMockRule({ actions: [personAction(['u_linked', 'u_unlinked'])] }),
        { recordId: 'r1', sheetId: 'sheet_1', actorId: 'user_1' },
      )

      expect(result.status).toBe('success')
      expect(result.steps[0].status).toBe('success')
      expect(result.steps[0].output).toMatchObject({
        notifiedUsers: 1,
        skippedRecipientCount: 1,
        skippedReasonCounts: { notLinked: 1, inactive: 0, notFound: 0 },
      })
      expect((result.steps[0].output as Record<string, unknown>).reason).toBeUndefined()
    })

    it('a zero-notified step does not fail-stop the actions after it', async () => {
      const queryFn = recipientAwareQuery()
      const fetchFn = okFetch()
      executor = new AutomationExecutor(createMockDeps({ queryFn, fetchFn }))
      const result = await executor.execute(
        createMockRule({ actions: [personAction(['u_unlinked']), personAction(['u_linked'])] }),
        { recordId: 'r1', sheetId: 'sheet_1', actorId: 'user_1' },
      )

      expect(result.steps.map((step) => step.status)).toEqual(['skipped', 'success'])
      expect(result.steps[1].output).toMatchObject({ notifiedUsers: 1 })
      expect(result.status).toBe('success')
    })
  })

  it('executes send_dingtalk_person_message with dynamic record recipients', async () => {
    process.env.DINGTALK_APP_KEY = 'dt-app-key'
    process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
    process.env.DINGTALK_AGENT_ID = '123456789'

    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [
          { local_user_id: 'user_1', local_user_active: true, dingtalk_user_id: 'dt-user-1' },
          { local_user_id: 'user_2', local_user_active: true, dingtalk_user_id: 'dt-user-2' },
        ],
      })
      .mockResolvedValue({ rows: [] })
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'app-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', task_id: 778899 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_person_message',
        config: {
          userIdFieldPath: 'record.assigneeUserIds',
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: {
        title: 'Incident',
        status: 'open',
        assigneeUserIds: ['user_1', { id: 'user_2' }, 'user_1'],
      },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('success')
    expect(fetchFn).toHaveBeenCalledTimes(2)
    const [, sendInit] = findDingTalkPersonSend(fetchFn)
    const payload = JSON.parse(sendInit.body as string)
    expect(payload.userid_list).toBe('dt-user-1,dt-user-2')
    expect(result.steps[0].output).toMatchObject({
      notifiedUsers: 2,
      staticRecipientCount: 0,
      dynamicRecipientCount: 2,
      recipientFieldPath: 'assigneeUserIds',
    })
  })

  it('fails send_dingtalk_person_message when dynamic record path resolves no recipients', async () => {
    deps = createMockDeps()
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_person_message',
        config: {
          userIdFieldPath: 'record.assigneeUserIds',
          titleTemplate: 'Title',
          bodyTemplate: 'Body',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { assigneeUserIds: [] },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('record field paths: assigneeUserIds')
  })

  it('fails send_dingtalk_person_message when dynamic member group record path resolves no recipients', async () => {
    deps = createMockDeps()
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_person_message',
        config: {
          memberGroupIdFieldPath: 'record.watcherGroupIds',
          titleTemplate: 'Title',
          bodyTemplate: 'Body',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: { watcherGroupIds: [] },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('member group record field paths: watcherGroupIds')
  })

  it('merges multiple dynamic DingTalk person recipient fields from the record', async () => {
    process.env.DINGTALK_APP_KEY = 'dt-app-key'
    process.env.DINGTALK_APP_SECRET = 'dt-app-secret'
    process.env.DINGTALK_AGENT_ID = '123456789'

    const queryFn = vi.fn()
      .mockResolvedValueOnce({
        rows: [
          { local_user_id: 'user_1', local_user_active: true, dingtalk_user_id: 'dt-user-1' },
          { local_user_id: 'user_2', local_user_active: true, dingtalk_user_id: 'dt-user-2' },
        ],
      })
      .mockResolvedValue({ rows: [] })
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'app-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', task_id: 778899 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch

    deps = createMockDeps({ queryFn, fetchFn })
    executor = new AutomationExecutor(deps)

    const rule = createMockRule({
      actions: [{
        type: 'send_dingtalk_person_message',
        config: {
          userIdFieldPaths: ['record.assigneeUserIds', 'record.reviewerUserId'],
          titleTemplate: 'Record {{record.title}} ready',
          bodyTemplate: 'Status: {{record.status}}',
        },
      }],
    })
    const result = await executor.execute(rule, {
      recordId: 'r1',
      data: {
        title: 'Incident',
        status: 'open',
        assigneeUserIds: ['user_1'],
        reviewerUserId: 'user_2',
      },
      sheetId: 'sheet_1',
      actorId: 'user_1',
    })

    expect(result.status).toBe('success')
    expect(result.steps[0].output).toMatchObject({
      notifiedUsers: 2,
      staticRecipientCount: 0,
      dynamicRecipientCount: 2,
      recipientFieldPath: 'assigneeUserIds',
      recipientFieldPaths: ['assigneeUserIds', 'reviewerUserId'],
    })
  })

  it('fails send_notification with no userIds', async () => {
    const rule = createMockRule({
      actions: [{ type: 'send_notification', config: { message: 'Hi' } }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1' })
    expect(result.status).toBe('failed')
    // F9: the reason is now the author's next action, not the engine's phrasing (the manager renders
    // step.error verbatim). Still an explicit failure — no fallback delivery to the rule creator.
    expect(result.steps[0].error).toBe(AUTOMATION_NO_RECIPIENTS_ERROR)
  })

  it('fails send_notification with no message', async () => {
    const rule = createMockRule({
      actions: [{ type: 'send_notification', config: { userIds: ['u1'] } }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1' })
    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('message is required')
  })

  it('executes lock_record action', async () => {
    const rule = createMockRule({
      actions: [{ type: 'lock_record', config: { locked: true } }],
    })
    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1' })
    expect(result.status).toBe('success')
    expect(result.steps[0].actionType).toBe('lock_record')
  })

  // ── Multi-step chains ─────────────────────────────────────────────────

  it('executes 2-step chain in order', async () => {
    const rule = createMockRule({
      actions: [
        { type: 'update_record', config: { fields: { status: 'done' } } },
        { type: 'send_notification', config: { userIds: ['u1'], message: 'Updated' } },
      ],
    })
    const result = await executor.execute(rule, { recordId: 'r1', data: {}, sheetId: 'sheet_1' })
    expect(result.status).toBe('success')
    expect(result.steps).toHaveLength(2)
    expect(result.steps[0].actionType).toBe('update_record')
    expect(result.steps[1].actionType).toBe('send_notification')
  })

  it('executes 3-step chain in order', async () => {
    const rule = createMockRule({
      actions: [
        { type: 'update_record', config: { fields: { status: 'done' } } },
        { type: 'create_record', config: { data: { ref: 'r1' } } },
        { type: 'send_notification', config: { userIds: ['u1'], message: 'Done' } },
      ],
    })
    const result = await executor.execute(rule, { recordId: 'r1', data: {}, sheetId: 'sheet_1' })
    expect(result.status).toBe('success')
    expect(result.steps).toHaveLength(3)
  })

  it('failure at step 1 skips remaining steps', async () => {
    const rule = createMockRule({
      actions: [
        { type: 'update_record', config: { fields: {} } }, // will fail
        { type: 'send_notification', config: { userIds: ['u1'], message: 'X' } },
      ],
    })
    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1' })
    expect(result.status).toBe('failed')
    expect(result.steps).toHaveLength(2)
    expect(result.steps[0].status).toBe('failed')
    expect(result.steps[1].status).toBe('skipped')
  })

  it('failure at step 2 stops chain', async () => {
    const rule = createMockRule({
      actions: [
        { type: 'update_record', config: { fields: { x: 1 } } },
        { type: 'send_notification', config: { message: 'no users' } }, // will fail
        { type: 'lock_record', config: { locked: true } },
      ],
    })
    const result = await executor.execute(rule, { recordId: 'r1', sheetId: 'sheet_1' })
    expect(result.status).toBe('failed')
    expect(result.steps[0].status).toBe('success')
    expect(result.steps[1].status).toBe('failed')
    expect(result.steps[2].status).toBe('skipped')
  })

  // ── Conditions ────────────────────────────────────────────────────────

  it('skips execution when conditions fail', async () => {
    const rule = createMockRule({
      conditions: {
        logic: 'and',
        conditions: [{ fieldId: 'status', operator: 'equals', value: 'active' }],
      },
    })
    const result = await executor.execute(rule, { recordId: 'r1', data: { status: 'closed' }, sheetId: 'sheet_1' })
    expect(result.status).toBe('skipped')
    expect(result.steps).toHaveLength(0)
  })

  it('executes when conditions pass', async () => {
    const rule = createMockRule({
      conditions: {
        logic: 'and',
        conditions: [{ fieldId: 'status', operator: 'equals', value: 'active' }],
      },
    })
    const result = await executor.execute(rule, { recordId: 'r1', data: { status: 'active' }, sheetId: 'sheet_1' })
    expect(result.status).toBe('success')
  })

  it('records execution duration', async () => {
    const rule = createMockRule()
    const result = await executor.execute(rule, { recordId: 'r1', data: {}, sheetId: 'sheet_1' })
    expect(typeof result.duration).toBe('number')
    expect(result.duration).toBeGreaterThanOrEqual(0)
  })
})

// ═════════════════════════════════════════════════════════════════════════
// Scheduler
// ═════════════════════════════════════════════════════════════════════════

describe('AutomationScheduler', () => {
  let scheduler: AutomationScheduler
  let callback: ReturnType<typeof vi.fn>

  beforeEach(() => {
    callback = vi.fn()
    scheduler = new AutomationScheduler(callback)
  })

  afterEach(() => {
    scheduler.destroy()
  })

  it('registers an interval rule', () => {
    const rule = createMockRule({
      trigger: { type: 'schedule.interval', config: { intervalMs: 60000 } },
    })
    scheduler.register(rule)
    expect(scheduler.isRegistered('rule_1')).toBe(true)
    expect(scheduler.activeCount).toBe(1)
  })

  it('unregisters a rule', () => {
    const rule = createMockRule({
      trigger: { type: 'schedule.interval', config: { intervalMs: 60000 } },
    })
    scheduler.register(rule)
    scheduler.unregister('rule_1')
    expect(scheduler.isRegistered('rule_1')).toBe(false)
    expect(scheduler.activeCount).toBe(0)
  })

  it('replaces existing registration on re-register', () => {
    const rule = createMockRule({
      trigger: { type: 'schedule.interval', config: { intervalMs: 60000 } },
    })
    scheduler.register(rule)
    scheduler.register(rule)
    expect(scheduler.activeCount).toBe(1)
  })

  it('ignores non-schedule triggers', () => {
    const rule = createMockRule({ trigger: { type: 'record.created', config: {} } })
    scheduler.register(rule)
    expect(scheduler.activeCount).toBe(0)
  })

  it('rejects interval < 1000ms', () => {
    const rule = createMockRule({
      trigger: { type: 'schedule.interval', config: { intervalMs: 500 } },
    })
    scheduler.register(rule)
    expect(scheduler.isRegistered('rule_1')).toBe(false)
  })

  it('registers cron expression', () => {
    const rule = createMockRule({
      trigger: { type: 'schedule.cron', config: { expression: '*/5 * * * *' } },
    })
    scheduler.register(rule)
    expect(scheduler.isRegistered('rule_1')).toBe(true)
  })

  it('registers complex cron expressions instead of treating them as unsupported intervals', () => {
    const rule = createMockRule({
      trigger: { type: 'schedule.cron', config: { expression: '0 12 1 */2 *' } },
    })
    scheduler.register(rule)
    expect(scheduler.isRegistered('rule_1')).toBe(true)
  })

  it('accepts the editor-emitted triggerConfig.cron key as the cron expression source', () => {
    const rule = createMockRule({
      trigger: { type: 'schedule.cron', config: { cron: '15 9 * * *' } },
    })
    scheduler.register(rule)
    expect(scheduler.isRegistered('rule_1')).toBe(true)
  })

  it('fires cron rules at the next matching UTC wall-clock minute', async () => {
    scheduler.destroy()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-06-28T09:14:30.000Z'))
      const callback = vi.fn()
      const cronScheduler = new AutomationScheduler(callback)
      const rule = createMockRule({
        trigger: { type: 'schedule.cron', config: { expression: '15 9 * * *' } },
      })
      cronScheduler.register(rule)
      await vi.advanceTimersByTimeAsync(29_999)
      expect(callback).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(callback).toHaveBeenCalledTimes(1)
      cronScheduler.destroy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-arms a cron rule after each fire (fires at consecutive occurrences)', async () => {
    scheduler.destroy()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-06-28T09:14:30.000Z'))
      const cb = vi.fn()
      const cronScheduler = new AutomationScheduler(cb)
      cronScheduler.register(createMockRule({
        trigger: { type: 'schedule.cron', config: { expression: '15 9 * * *' } },
      }))
      // First occurrence: 2026-06-28T09:15:00Z.
      await vi.advanceTimersByTimeAsync(46_000)
      expect(cb).toHaveBeenCalledTimes(1)
      // After firing, the rule must re-arm itself (still registered).
      expect(cronScheduler.isRegistered('rule_1')).toBe(true)
      // Second occurrence: next day 2026-06-29T09:15:00Z (~24h later).
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
      expect(cb).toHaveBeenCalledTimes(2)
      expect(cronScheduler.isRegistered('rule_1')).toBe(true)
      cronScheduler.destroy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('unregister and destroy clear a cron (setTimeout-backed) timer', () => {
    scheduler.register(createMockRule({
      trigger: { type: 'schedule.cron', config: { expression: '15 9 * * *' } },
    }))
    expect(scheduler.isRegistered('rule_1')).toBe(true)
    scheduler.unregister('rule_1')
    expect(scheduler.isRegistered('rule_1')).toBe(false)
    expect(scheduler.activeCount).toBe(0)

    scheduler.register(createMockRule({
      trigger: { type: 'schedule.cron', config: { expression: '15 9 * * *' } },
    }))
    expect(scheduler.activeCount).toBe(1)
    scheduler.destroy()
    expect(scheduler.activeCount).toBe(0)
  })

  it('destroy clears all timers', () => {
    scheduler.register(createMockRule({ id: 'a', trigger: { type: 'schedule.interval', config: { intervalMs: 60000 } } }))
    scheduler.register(createMockRule({ id: 'b', trigger: { type: 'schedule.interval', config: { intervalMs: 60000 } } }))
    expect(scheduler.activeCount).toBe(2)
    scheduler.destroy()
    expect(scheduler.activeCount).toBe(0)
  })
})

describe('parseCronToIntervalMs', () => {
  it('*/5 * * * * => 5 minutes', () => {
    expect(parseCronToIntervalMs('*/5 * * * *')).toBe(5 * 60 * 1000)
  })
  it('*/1 * * * * => 1 minute', () => {
    expect(parseCronToIntervalMs('*/1 * * * *')).toBe(60 * 1000)
  })
  it('0 * * * * => 1 hour', () => {
    expect(parseCronToIntervalMs('0 * * * *')).toBe(60 * 60 * 1000)
  })
  it('0 0 * * * => 1 day', () => {
    expect(parseCronToIntervalMs('0 0 * * *')).toBe(24 * 60 * 60 * 1000)
  })
  it('0 0 * * 1 => 1 week', () => {
    expect(parseCronToIntervalMs('0 0 * * 1')).toBe(7 * 24 * 60 * 60 * 1000)
  })
  it('invalid expression returns null', () => {
    expect(parseCronToIntervalMs('invalid')).toBe(null)
  })
  it('too few parts returns null', () => {
    expect(parseCronToIntervalMs('* * *')).toBe(null)
  })
})

describe('nextCronOccurrenceMs', () => {
  it('aligns daily wall-clock cron to the requested UTC minute', () => {
    const from = Date.parse('2026-06-28T09:14:30.000Z')
    expect(new Date(nextCronOccurrenceMs('15 9 * * *', from)!).toISOString()).toBe('2026-06-28T09:15:00.000Z')
  })

  it('supports list/range/step fields for month-scoped cron', () => {
    const from = Date.parse('2026-01-31T12:00:00.000Z')
    expect(new Date(nextCronOccurrenceMs('0 12 1 */2 *', from)!).toISOString()).toBe('2026-03-01T12:00:00.000Z')
  })

  it('treats stepped day-of-month as restricted, not as an every-day wildcard', () => {
    const from = Date.parse('2026-01-01T10:00:00.000Z')
    expect(new Date(nextCronOccurrenceMs('0 9 */2 * *', from)!).toISOString()).toBe('2026-01-03T09:00:00.000Z')
  })

  it('uses either day-of-month or day-of-week when both are restricted', () => {
    const from = Date.parse('2026-06-28T00:00:00.000Z') // Sunday
    expect(new Date(nextCronOccurrenceMs('0 9 15 * 1', from)!).toISOString()).toBe('2026-06-29T09:00:00.000Z')
  })

  it('treats day-of-week 7 as Sunday inside ranges', () => {
    const from = Date.parse('2026-06-27T09:00:00.000Z') // Saturday
    expect(new Date(nextCronOccurrenceMs('0 9 * * 1-7', from)!).toISOString()).toBe('2026-06-28T09:00:00.000Z')
  })

  it('rejects invalid cron syntax', () => {
    expect(nextCronOccurrenceMs('0 25 * * *', Date.parse('2026-06-28T00:00:00.000Z'))).toBeNull()
    expect(nextCronOccurrenceMs('* * *', Date.parse('2026-06-28T00:00:00.000Z'))).toBeNull()
  })

  it('returns null for a parseable but never-matching cron (February 30th)', () => {
    expect(nextCronOccurrenceMs('0 0 30 2 *', Date.parse('2026-06-28T00:00:00.000Z'))).toBeNull()
  })

  it('does not over-prune a valid leap-year February 29th cron', () => {
    // Guards the N4 short-circuit: Feb 29 IS reachable on leap years, so it must
    // resolve, not get nulled. Next leap Feb 29 after 2026-06-28 is 2028.
    expect(
      new Date(nextCronOccurrenceMs('0 0 29 2 *', Date.parse('2026-06-28T00:00:00.000Z'))!).toISOString(),
    ).toBe('2028-02-29T00:00:00.000Z')
  })

  it('does not over-prune a DOW-restricted cron whose day-of-month is calendar-impossible', () => {
    // `0 0 30 2 1`: Feb 30 never exists, but DOW=Monday is restricted, so the
    // DOM/DOW OR-semantics still match February Mondays — must NOT be nulled.
    expect(
      nextCronOccurrenceMs('0 0 30 2 1', Date.parse('2026-06-28T00:00:00.000Z')),
    ).not.toBeNull()
  })
})

describe('nextCronOccurrenceMs — timezone (T2-5)', () => {
  const NY = 'America/New_York'

  it('UTC default path is unchanged when no timezone / "UTC" is supplied', () => {
    const from = Date.parse('2026-06-28T09:14:30.000Z')
    // Identical to the UTC golden above — proves the tz param does not perturb the default path.
    expect(new Date(nextCronOccurrenceMs('15 9 * * *', from)!).toISOString()).toBe('2026-06-28T09:15:00.000Z')
    expect(new Date(nextCronOccurrenceMs('15 9 * * *', from, 'UTC')!).toISOString()).toBe('2026-06-28T09:15:00.000Z')
    expect(new Date(nextCronOccurrenceMs('15 9 * * *', from, 'Etc/UTC')!).toISOString()).toBe('2026-06-28T09:15:00.000Z')
  })

  it('maps a wall-clock cron to the correct UTC instant on a normal day (EDT = UTC-4)', () => {
    // 09:30 America/New_York on 2026-06-15 (EDT) = 13:30 UTC.
    const from = Date.parse('2026-06-15T00:00:00.000Z')
    expect(new Date(nextCronOccurrenceMs('30 9 * * *', from, NY)!).toISOString()).toBe('2026-06-15T13:30:00.000Z')
  })

  it('handles a midnight tz cron (guards the hour-"24" formatter gotcha)', () => {
    // 00:00 America/New_York on 2026-06-15 (EDT, UTC-4) = 04:00 UTC. A naive formatter rendering midnight as
    // hour "24" would never match the 0-hour set → this pins the 24→0 normalize.
    const from = Date.parse('2026-06-14T12:00:00.000Z')
    expect(new Date(nextCronOccurrenceMs('0 0 * * *', from, NY)!).toISOString()).toBe('2026-06-15T04:00:00.000Z')
  })

  it('DST fall-back: a wall-clock time occurring twice fires ONCE (first instant, then skips the repeat)', () => {
    // 2026-11-01 America/New_York clocks go 02:00 EDT → 01:00 EST, so local 01:30 happens twice:
    //   first  = 01:30 EDT = 05:30 UTC
    //   second = 01:30 EST = 06:30 UTC   ← must be SUPPRESSED
    const before = Date.parse('2026-10-31T12:00:00.000Z')
    const firstFire = nextCronOccurrenceMs('30 1 * * *', before, NY)!
    expect(new Date(firstFire).toISOString()).toBe('2026-11-01T05:30:00.000Z')

    // Re-arm from the first fire: the next occurrence must NOT be the repeated 01:30 EST (06:30 UTC) —
    // it must advance past the overlap to the NEXT day's 01:30 EST (2026-11-02 06:30 UTC).
    const nextFire = nextCronOccurrenceMs('30 1 * * *', firstFire, NY)!
    expect(nextFire).not.toBe(Date.parse('2026-11-01T06:30:00.000Z')) // the suppressed duplicate
    expect(new Date(nextFire).toISOString()).toBe('2026-11-02T06:30:00.000Z')
  })

  it('DST spring-forward: a wall-clock time that does not exist skips that day', () => {
    // 2026-03-08 America/New_York clocks go 02:00 EST → 03:00 EDT, so local 02:30 NEVER occurs that day.
    // The minute-scan finds no UTC instant mapping to 02:30 on Mar 8 → it skips to 2026-03-09 02:30 EDT
    // (= 06:30 UTC).
    const from = Date.parse('2026-03-08T00:00:00.000Z')
    const fire = nextCronOccurrenceMs('30 2 * * *', from, NY)!
    expect(new Date(fire).toISOString()).not.toBe('2026-03-08T07:30:00.000Z')
    expect(new Date(fire).getUTCDate()).not.toBe(8) // skipped the spring-forward day entirely
    expect(new Date(fire).toISOString()).toBe('2026-03-09T06:30:00.000Z')
  })

  it('runtime defense: an invalid IANA tz is CAUGHT (not thrown) and falls back to UTC', () => {
    const from = Date.parse('2026-06-15T00:00:00.000Z')
    let result: number | null = null
    expect(() => {
      result = nextCronOccurrenceMs('30 1 * * *', from, 'Not/AZone')
    }).not.toThrow()
    // UTC fallback: 01:30 UTC, not 01:30 in some zone.
    expect(new Date(result!).toISOString()).toBe('2026-06-15T01:30:00.000Z')
  })
})

describe('cronHasNoMatchingDay', () => {
  it('flags day-of-month values no restricted month can host', () => {
    expect(cronHasNoMatchingDay('0 0 30 2 *')).toBe(true) // February tops out at 29
    expect(cronHasNoMatchingDay('0 0 31 4 *')).toBe(true) // April has 30 days
    expect(cronHasNoMatchingDay('0 0 31 4,6,9,11 *')).toBe(true) // all 30-day months
  })

  it('does not flag reachable days (leap Feb 29, DOW-restricted, 31-day months, wildcards)', () => {
    expect(cronHasNoMatchingDay('0 0 29 2 *')).toBe(false) // Feb 29 exists on leap years
    expect(cronHasNoMatchingDay('0 0 30 2 1')).toBe(false) // DOW restricted → OR-match a Monday
    expect(cronHasNoMatchingDay('0 0 31 5 *')).toBe(false) // May has 31 days
    expect(cronHasNoMatchingDay('0 0 31 4,5 *')).toBe(false) // May (31) can host it
    expect(cronHasNoMatchingDay('0 0 15 * *')).toBe(false) // month wildcard
    expect(cronHasNoMatchingDay('0 0 * * *')).toBe(false) // day-of-month wildcard
    expect(cronHasNoMatchingDay('* * * * *')).toBe(false) // all wildcard
  })

  it('returns false for unparseable input (null parse is handled by the caller)', () => {
    expect(cronHasNoMatchingDay('0 25 * * *')).toBe(false)
    expect(cronHasNoMatchingDay('* * *')).toBe(false)
  })
})

// ═════════════════════════════════════════════════════════════════════════
// Execution Log Service (Kysely-backed)
// ═════════════════════════════════════════════════════════════════════════

describe('AutomationLogService', () => {
  let logService: AutomationLogService

  beforeEach(() => {
    _executeResults.length = 0
    _executeTakeFirstResults.length = 0
    _valuesCalls.length = 0
    logService = new AutomationLogService()
  })

  it('record() inserts an execution into the database', async () => {
    const exec = createExecution({ ruleId: 'r1' })
    // The insert chain needs an execute result
    _executeResults.push([])
    await logService.record(exec)
    // If it didn't throw, the insert was called
  })

  it('record() casts step arrays through jsonb instead of passing a raw PostgreSQL array', async () => {
    const exec = createExecution({
      ruleId: 'r1',
      steps: [
        {
          actionType: 'send_email',
          status: 'success',
          output: {
            notificationId: 'notif_1',
            notificationStatus: 'sent',
            recipientCount: 2,
          },
          durationMs: 205,
        },
      ],
    })

    _executeResults.push([])
    await logService.record(exec)

    const inserted = _valuesCalls.at(-1) as Record<string, unknown>

    expect(inserted.steps).not.toBe(exec.steps)
    expect(typeof (inserted.steps as { toOperationNode?: unknown }).toOperationNode).toBe('function')
  })

  it('record() scrubs the execution-level error and persists snapshot fields', async () => {
    const exec = createExecution({
      ruleId: 'r1',
      error: 'send_webhook failed: Authorization Bearer leakme.tok.en123456',
      sheetId: 'sheet_9',
      finishedAt: '2026-05-27T10:00:00.000Z',
      schemaVersion: 1,
      triggerEvent: { recordId: 'rec1', data: { secret: 'access_token=SECRETXYZ' } },
      ruleSnapshot: { id: 'r1', name: 'n', actions: [] } as unknown as AutomationRule,
    })
    _executeResults.push([])
    await logService.record(exec)
    const inserted = _valuesCalls.at(-1) as Record<string, unknown>

    // error is a plain string channel — assert it is scrubbed at write directly.
    expect(inserted.error).toContain('Bearer <redacted>')
    expect(inserted.error).not.toContain('leakme.tok.en123456')
    // snapshot scalar fields persisted as-is.
    expect(inserted.sheet_id).toBe('sheet_9')
    expect(inserted.finished_at).toBe('2026-05-27T10:00:00.000Z')
    expect(inserted.schema_version).toBe(1)
    // object channels are wrapped as jsonb RawBuilders (redacted before wrapping).
    expect(typeof (inserted.trigger_event as { toOperationNode?: unknown }).toOperationNode).toBe('function')
    expect(typeof (inserted.rule_snapshot as { toOperationNode?: unknown }).toOperationNode).toBe('function')
  })

  it('record() defaults schema_version and nulls absent snapshot fields', async () => {
    const exec = createExecution({ ruleId: 'r1' })
    delete (exec as Partial<AutomationExecution>).schemaVersion
    _executeResults.push([])
    await logService.record(exec)
    const inserted = _valuesCalls.at(-1) as Record<string, unknown>

    expect(inserted.schema_version).toBe(1)
    expect(inserted.sheet_id).toBeNull()
    expect(inserted.trigger_event).toBeNull()
    expect(inserted.rule_snapshot).toBeNull()
    expect(inserted.finished_at).toBeNull()
  })

  it('getByRule() maps snapshot columns and stays null-safe for legacy rows', async () => {
    const row = {
      id: 'axe_2',
      rule_id: 'r1',
      triggered_by: 'event',
      triggered_at: new Date('2026-01-01'),
      status: 'success',
      steps: [],
      error: null,
      duration: 10,
      created_at: new Date('2026-01-01'),
      sheet_id: 'sheet_9',
      trigger_event: { recordId: 'rec1' },
      rule_snapshot: { id: 'r1' },
      finished_at: new Date('2026-01-01T01:00:00Z'),
      schema_version: 1,
    }
    _executeResults.push([row])
    const [mapped] = await logService.getByRule('r1')
    expect(mapped.sheetId).toBe('sheet_9')
    expect(mapped.triggerEvent).toEqual({ recordId: 'rec1' })
    expect(mapped.ruleSnapshot).toEqual({ id: 'r1' })
    expect(mapped.finishedAt).toBe('2026-01-01T01:00:00.000Z')
    expect(mapped.schemaVersion).toBe(1)
  })

  it('getByRule() returns mapped executions', async () => {
    const row = {
      id: 'axe_1',
      rule_id: 'r1',
      triggered_by: 'event',
      triggered_at: new Date('2026-01-01'),
      status: 'success',
      steps: [],
      error: null,
      duration: 10,
      created_at: new Date('2026-01-01'),
    }
    _executeResults.push([row])
    const results = await logService.getByRule('r1')
    expect(results).toHaveLength(1)
    expect(results[0].ruleId).toBe('r1')
    expect(results[0].status).toBe('success')
  })

  it('getRecent() returns mapped executions', async () => {
    const rows = [
      {
        id: 'axe_2', rule_id: 'r1', triggered_by: 'event',
        triggered_at: new Date(), status: 'success', steps: [],
        error: null, duration: 5, created_at: new Date(),
      },
    ]
    _executeResults.push(rows)
    const results = await logService.getRecent(10)
    expect(results).toHaveLength(1)
  })

  it('getById() returns a single execution', async () => {
    const row = {
      id: 'axe_3', rule_id: 'r1', triggered_by: 'event',
      triggered_at: new Date(), status: 'failed', steps: '[]',
      error: 'boom', duration: 2, created_at: new Date(),
    }
    _executeTakeFirstResults.push(row)
    const result = await logService.getById('axe_3')
    expect(result).toBeDefined()
    expect(result!.id).toBe('axe_3')
    expect(result!.status).toBe('failed')
    expect(result!.error).toBe('boom')
  })

  it('getById() returns undefined for missing execution', async () => {
    _executeTakeFirstResults.push(undefined)
    const result = await logService.getById('nonexistent')
    expect(result).toBeUndefined()
  })

  it('getStats() returns aggregate stats', async () => {
    _executeTakeFirstResults.push({
      total: 4,
      success: 2,
      failed: 1,
      skipped: 1,
      avg_duration: 9,
    })
    const stats = await logService.getStats('r1')
    expect(stats.total).toBe(4)
    expect(stats.success).toBe(2)
    expect(stats.failed).toBe(1)
    expect(stats.skipped).toBe(1)
    expect(stats.avgDuration).toBe(9)
  })

  it('getStats() returns zeros for unknown rule', async () => {
    _executeTakeFirstResults.push(undefined)
    const stats = await logService.getStats('nonexistent')
    expect(stats.total).toBe(0)
    expect(stats.avgDuration).toBe(0)
  })

  it('cleanup() deletes old rows', async () => {
    _executeTakeFirstResults.push({ numDeletedRows: BigInt(5) })
    const count = await logService.cleanup(30)
    expect(count).toBe(5)
  })
})

// ═════════════════════════════════════════════════════════════════════════
// AutomationService — Kysely-backed rule CRUD
// ═════════════════════════════════════════════════════════════════════════

describe('AutomationService — Rule CRUD', () => {
  let service: AutomationService
  let eventBus: EventBus
  let queryFn: ReturnType<typeof vi.fn>

  // Build a Kysely mock that returns controllable results
  let dbExecuteResults: unknown[]
  let dbExecuteTakeFirstResults: unknown[]
  // F9: captures updateTable().set(...) payloads so a write-path assertion can read the COLUMNS that
  // were actually written (the returned row comes from the mocked SELECT and would prove nothing).
  let dbSetCalls: Record<string, unknown>[]

  function makeMockDb() {
    dbExecuteResults = []
    dbExecuteTakeFirstResults = []
    dbSetCalls = []

    const chain: Record<string, unknown> = {}
    const chainFn = (..._args: unknown[]) => chain
    const methods = [
      'selectFrom', 'selectAll', 'select', 'where', 'orderBy',
      'limit', 'offset', 'groupBy', 'insertInto', 'values',
      'onConflict', 'columns', 'doUpdateSet',
      'updateTable', 'set', 'deleteFrom', 'returningAll',
      'leftJoin',
    ]
    for (const m of methods) {
      chain[m] = vi.fn(chainFn)
    }
    chain.set = vi.fn((value: unknown) => { dbSetCalls.push(value as Record<string, unknown>); return chain })
    chain.execute = vi.fn(async () => {
      return dbExecuteResults.shift() ?? []
    })
    chain.executeTakeFirst = vi.fn(async () => {
      return dbExecuteTakeFirstResults.shift()
    })
    return chain
  }

  function makeRuleRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 'atr_1',
      sheet_id: 'sheet_1',
      name: 'Rule',
      trigger_type: 'record.created',
      trigger_config: {},
      action_type: 'update_record',
      action_config: {},
      enabled: true,
      created_at: new Date(),
      updated_at: new Date(),
      created_by: 'u1',
      conditions: null,
      actions: null,
      ...overrides,
    }
  }

  function makePublicFormViewRow(id: string, publicForm: Record<string, unknown> = {}) {
    return {
      id,
      type: 'form',
      config: {
        publicForm: {
          enabled: true,
          publicToken: `pub_${id}`,
          ...publicForm,
        },
      },
    }
  }

  beforeEach(() => {
    eventBus = new EventBus()
    // F9c: createRule/updateRule now resolve the selectable-people roster (the SAME
    // loadSheetMemberUserIdSet the executor and the button route use) before persisting any rule that
    // contains a send_notification. An unmodelled roster is the EMPTY set = fail-closed, so the legacy
    // alias / branch specs below would be refused for a FIXTURE reason rather than a product one.
    // Modelling it with the file's own helper keeps every recipient in these specs (`u1`) a member.
    queryFn = vi.fn(async (sql: unknown) => (
      (typeof sql === 'string' ? sheetMemberRosterRows(MOCK_SHEET_MEMBER_IDS, sql) : null)
      ?? { rows: [], rowCount: 0 }
    ))
    _valuesCalls.length = 0
    const db = makeMockDb()
    service = new AutomationService(eventBus, db as never, queryFn)
  })

  it('createRule inserts a rule and returns it', async () => {
    dbExecuteResults.push([]) // for insertInto().execute()
    const rule = await service.createRule('sheet_1', {
      name: 'My Rule',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'update_record',
      actionConfig: { fields: { status: 'done' } },
      createdBy: 'user_1',
    })

    expect(rule.id).toMatch(/^atr_/)
    expect(rule.sheet_id).toBe('sheet_1')
    expect(rule.name).toBe('My Rule')
    expect(rule.trigger_type).toBe('record.created')
    expect(rule.enabled).toBe(true)
  })

  // F9 write path — LEGACY_ACTION_TYPES stays accepted as INPUT (old clients keep working) but nothing
  // legacy is persisted any more, so the stored row is directly executable.
  it('F9: createRule stores a legacy notify as send_notification with the recipients it was given', async () => {
    dbExecuteResults.push([])
    const rule = await service.createRule('sheet_1', {
      name: 'legacy client create',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'notify',
      actionConfig: { message: 'Ping', userIds: ['u1'] },
    })
    expect(rule.action_type).toBe('send_notification')
    expect(rule.action_config).toMatchObject({ message: 'Ping', userIds: ['u1'] })
  })

  it('F9: createRule stores a legacy update_field as update_record { fields }', async () => {
    dbExecuteResults.push([])
    const rule = await service.createRule('sheet_1', {
      name: 'legacy client create 2',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'update_field',
      actionConfig: { fieldId: 'f1', value: 'v' },
    })
    expect(rule.action_type).toBe('update_record')
    expect(rule.action_config).toMatchObject({ fields: { f1: 'v' } })
  })

  it('F9: createRule does NOT convert an update_field without a fieldId (no guessed target)', async () => {
    dbExecuteResults.push([])
    const rule = await service.createRule('sheet_1', {
      name: 'legacy client create 3',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'update_field',
      actionConfig: { value: 'v' },
    })
    expect(rule.action_type).toBe('update_field')
    expect(rule.action_config).toEqual({ value: 'v' })
  })

  it('F9: updateRule rewrites BOTH columns when only the config of a stored legacy rule is edited', async () => {
    dbExecuteTakeFirstResults.push(makeRuleRow({ action_type: 'notify', action_config: { message: 'Old' } }))
    dbExecuteResults.push([makeRuleRow()])
    await service.updateRule('atr_1', 'sheet_1', { actionConfig: { message: 'Ping', userIds: ['u1'] } })
    const written = dbSetCalls.at(-1) as Record<string, unknown>
    expect(written.action_type).toBe('send_notification')
    expect(JSON.parse(written.action_config as string)).toMatchObject({ message: 'Ping', userIds: ['u1'] })
  })

  it('F9: updateRule rewrites the CONFIG too when only the legacy action type is sent', async () => {
    dbExecuteTakeFirstResults.push(makeRuleRow({ action_type: 'update_field', action_config: { fieldId: 'f1', value: 'v' } }))
    dbExecuteResults.push([makeRuleRow()])
    await service.updateRule('atr_1', 'sheet_1', { actionType: 'update_field' })
    const written = dbSetCalls.at(-1) as Record<string, unknown>
    // type-only rewrite would leave {fieldId,value} under update_record — a shape toExecutorRule can
    // no longer repair, because a canonical type is not normalized on read.
    expect(written.action_type).toBe('update_record')
    expect(JSON.parse(written.action_config as string)).toMatchObject({ fields: { f1: 'v' } })
  })

  it('T2-5: createRule REJECTS an invalid IANA timezone on a cron trigger (400 at save)', async () => {
    await expect(
      service.createRule('sheet_1', {
        name: 'cron bad tz',
        triggerType: 'schedule.cron',
        triggerConfig: { expression: '30 1 * * *', timezone: 'Not/AZone' },
        actionType: 'update_record',
        actionConfig: { fields: { status: 'x' } },
      }),
    ).rejects.toThrow(/cron timezone must be a valid IANA timezone/i)
  })

  it('T2-5: createRule ACCEPTS a valid non-UTC IANA timezone on a cron trigger', async () => {
    dbExecuteResults.push([]) // insertInto().execute()
    const rule = await service.createRule('sheet_1', {
      name: 'cron good tz',
      triggerType: 'schedule.cron',
      triggerConfig: { expression: '30 1 * * *', timezone: 'America/New_York' },
      actionType: 'update_record',
      actionConfig: { fields: { status: 'x' } },
    })
    expect(rule.trigger_type).toBe('schedule.cron')
    expect((rule.trigger_config as { timezone?: string }).timezone).toBe('America/New_York')
  })

  it('T2-5: createRule REJECTS an invalid IANA timezone on a date_field trigger (400, tz gate before DB lookup)', async () => {
    // The tz gate fires before the meta_fields lookup, so an invalid tz rejects even with the empty-rows mock.
    await expect(
      service.createRule('sheet_1', {
        name: 'date_field bad tz',
        triggerType: 'schedule.date_field',
        triggerConfig: { dateFieldId: 'fld_d', offsetDays: 3, direction: 'before', timezone: 'Bogus/Zone' },
        actionType: 'update_record',
        actionConfig: { fields: { status: 'x' } },
      }),
    ).rejects.toThrow(/date_field timezone must be a valid IANA timezone/i)
  })

  it('A6-2: createRule accepts wait_for_callback with workflow_job_v1', async () => {
    dbExecuteResults.push([]) // for insertInto().execute()
    const rule = await service.createRule('sheet_1', {
      name: 'Wait rule',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'wait_for_callback',
      actionConfig: {},
      actions: [{ type: 'wait_for_callback', config: {} }],
      executionMode: 'workflow_job_v1',
      createdBy: 'user_1',
    })

    expect(rule.action_type).toBe('wait_for_callback')
    expect(rule.actions).toEqual([{ type: 'wait_for_callback', config: {} }])
    expect(rule.execution_mode).toBe('workflow_job_v1')
  })

  it('W6-1: createRule accepts start_approval only with workflow_job_v1', async () => {
    const action = {
      type: 'start_approval',
      config: {
        templateId: 'tpl_1',
        formDataMapping: { amount: '{{record.amount}}', reviewer: '{{record.reviewer}}' },
      },
    } as const

    dbExecuteResults.push([])
    const rule = await service.createRule('sheet_1', {
      name: 'Approval rule',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'start_approval',
      actionConfig: action.config,
      actions: [action],
      executionMode: 'workflow_job_v1',
      createdBy: 'user_1',
    })

    expect(rule.action_type).toBe('start_approval')
    expect(rule.actions).toEqual([action])
    expect(rule.execution_mode).toBe('workflow_job_v1')

    const promise = service.createRule('sheet_1', {
      name: 'Approval rule legacy',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'start_approval',
      actionConfig: action.config,
      actions: [action],
      createdBy: 'user_1',
    })
    await expect(promise).rejects.toThrow('condition_branch/start_approval/parallel_branch requires execution_mode workflow_job_v1')
  })

  it('W6-1: createRule rejects invalid start_approval config before persistence', async () => {
    const promise = service.createRule('sheet_1', {
      name: 'Broken approval rule',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'start_approval',
      actionConfig: { templateId: '', formDataMapping: {} },
      actions: [{ type: 'start_approval', config: { templateId: '', formDataMapping: {} } }],
      executionMode: 'workflow_job_v1',
      createdBy: 'user_1',
    })

    await expect(promise).rejects.toThrow('actionConfig.templateId is required')
    expect(dbExecuteResults).toHaveLength(0)
  })

  it('W7-1: createRule accepts a valid resultWriteback mapping and rejects an empty / malformed one', async () => {
    const base = { templateId: 'tpl_1', formDataMapping: { amount: '{{record.amount}}' } }
    const withRW = (rw: unknown) => ({ ...base, resultWriteback: rw })

    // valid: a fixed outcome→field mapping (≥1 field, all non-empty strings) plus the explicit
    // non-approved opt-in flag used by T3-4.
    dbExecuteResults.push([])
    const ok = await service.createRule('sheet_1', {
      name: 'Backwrite rule', triggerType: 'record.created', triggerConfig: {},
      actionType: 'start_approval',
      actionConfig: withRW({ statusField: 'approval_status', approverField: 'approved_by', onNonApproved: true }),
      actions: [{ type: 'start_approval', config: withRW({ statusField: 'approval_status', approverField: 'approved_by', onNonApproved: true }) }],
      executionMode: 'workflow_job_v1', createdBy: 'user_1',
    })
    expect(ok.action_type).toBe('start_approval')

    // invalid: an empty mapping maps no outcome field
    await expect(service.createRule('sheet_1', {
      name: 'Empty backwrite', triggerType: 'record.created', triggerConfig: {},
      actionType: 'start_approval', actionConfig: withRW({}),
      actions: [{ type: 'start_approval', config: withRW({}) }],
      executionMode: 'workflow_job_v1', createdBy: 'user_1',
    })).rejects.toThrow(/resultWriteback must map at least one/)

    // invalid: a non-string field target (no expression / object allowed — values-constrained)
    await expect(service.createRule('sheet_1', {
      name: 'Bad backwrite field', triggerType: 'record.created', triggerConfig: {},
      actionType: 'start_approval', actionConfig: withRW({ statusField: 123 }),
      actions: [{ type: 'start_approval', config: withRW({ statusField: 123 }) }],
      executionMode: 'workflow_job_v1', createdBy: 'user_1',
    })).rejects.toThrow(/resultWriteback\.statusField must be a non-empty string/)

    // invalid: the non-approved path is opt-in by an actual boolean, not a truthy string.
    await expect(service.createRule('sheet_1', {
      name: 'Bad non-approved backwrite flag', triggerType: 'record.created', triggerConfig: {},
      actionType: 'start_approval', actionConfig: withRW({ statusField: 'approval_status', onNonApproved: 'true' }),
      actions: [{ type: 'start_approval', config: withRW({ statusField: 'approval_status', onNonApproved: 'true' }) }],
      executionMode: 'workflow_job_v1', createdBy: 'user_1',
    })).rejects.toThrow(/resultWriteback\.onNonApproved must be a boolean/)
  })

  it('T0-3: createRule rejects malformed cross-base delete_record and lock_record target triples', async () => {
    await expect(service.createRule('sheet_1', {
      name: 'Half-addressed delete', triggerType: 'record.created', triggerConfig: {},
      actionType: 'delete_record',
      actionConfig: { targetBaseId: 'base_b', targetSheetId: 'sheet_b' },
      actions: [{ type: 'delete_record', config: { targetBaseId: 'base_b', targetSheetId: 'sheet_b' } }],
      createdBy: 'user_1',
    })).rejects.toThrow(/actionConfig: cross-base delete_record requires targetSheetId and targetRecordId/)

    await expect(service.createRule('sheet_1', {
      name: 'Half-addressed lock', triggerType: 'record.created', triggerConfig: {},
      actionType: 'update_record',
      actionConfig: { fields: { status: 'ok' } },
      actions: [{ type: 'lock_record', config: { locked: true, targetBaseId: 'base_b', targetRecordId: 'rec_b' } }],
      createdBy: 'user_1',
    })).rejects.toThrow(/actions\[0\]\.config: cross-base lock_record requires targetSheetId and targetRecordId/)

    expect(dbExecuteResults).toHaveLength(0)
  })

  it('A6-3-1: createRule accepts condition_branch only with workflow_job_v1', async () => {
    const action = {
      type: 'condition_branch',
      config: {
        branches: [{
          key: 'vip',
          conditions: { logic: 'and', conditions: [{ fieldId: 'tier', operator: 'equals', value: 'vip' }] },
          actions: [{ type: 'update_record', config: { fields: { status: 'vip' } } }],
        }],
        defaultBranch: {
          key: 'fallback',
          actions: [{ type: 'send_notification', config: { userIds: ['u1'], message: 'fallback' } }],
        },
      },
    } as const

    dbExecuteResults.push([])
    const rule = await service.createRule('sheet_1', {
      name: 'Branch rule',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'condition_branch',
      actionConfig: action.config,
      actions: [action],
      executionMode: 'workflow_job_v1',
      createdBy: 'user_1',
    })

    expect(rule.action_type).toBe('condition_branch')
    expect(rule.actions).toEqual([action])
    expect(rule.execution_mode).toBe('workflow_job_v1')

    const promise = service.createRule('sheet_1', {
      name: 'Branch rule legacy',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'condition_branch',
      actionConfig: action.config,
      actions: [action],
      createdBy: 'user_1',
    })
    await expect(promise).rejects.toThrow('requires execution_mode workflow_job_v1')
  })

  it('A6-3-3: createRule ACCEPTS branch-local wait_for_callback in a workflow_job_v1 rule', async () => {
    dbExecuteResults.push([]) // for insertInto().execute()
    const rule = await service.createRule('sheet_1', {
      name: 'Branch-local wait',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'condition_branch',
      actionConfig: {
        branches: [{
          key: 'needs_wait',
          conditions: { logic: 'and', conditions: [{ fieldId: 'status', operator: 'equals', value: 'pending' }] },
          actions: [{ type: 'wait_for_callback', config: {} }],
        }],
      },
      actions: [{
        type: 'condition_branch',
        config: {
          branches: [{
            key: 'needs_wait',
            conditions: { logic: 'and', conditions: [{ fieldId: 'status', operator: 'equals', value: 'pending' }] },
            actions: [{ type: 'wait_for_callback', config: {} }],
          }],
        },
      }],
      executionMode: 'workflow_job_v1',
      createdBy: 'user_1',
    })

    // A6-3-3: branch-local wait is no longer rejected; the rule persists.
    expect(rule).toBeTruthy()
  })

  it('A6-3-3: createRule still rejects branch-local start_approval (out of scope)', async () => {
    const promise = service.createRule('sheet_1', {
      name: 'Nested approval branch',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'condition_branch',
      actionConfig: {
        branches: [{
          key: 'needs_approval',
          conditions: { logic: 'and', conditions: [{ fieldId: 'status', operator: 'equals', value: 'pending' }] },
          actions: [{ type: 'start_approval', config: {} }],
        }],
      },
      actions: [{
        type: 'condition_branch',
        config: {
          branches: [{
            key: 'needs_approval',
            conditions: { logic: 'and', conditions: [{ fieldId: 'status', operator: 'equals', value: 'pending' }] },
            actions: [{ type: 'start_approval', config: {} }],
          }],
        },
      }],
      executionMode: 'workflow_job_v1',
      createdBy: 'user_1',
    })

    await expect(promise).rejects.toThrow('cannot contain start_approval (branch-local start_approval is not yet supported)')
    expect(dbExecuteResults).toHaveLength(0)
  })

  it('A6-3-3: createRule still rejects nested condition_branch inside a branch (out of scope)', async () => {
    // Well-formed inner condition_branch so ONLY the nesting rule can fire (not a malformed-config error).
    const innerBranch = {
      type: 'condition_branch',
      config: {
        branches: [{
          key: 'inner',
          conditions: { logic: 'and', conditions: [{ fieldId: 'status', operator: 'equals', value: 'x' }] },
          actions: [{ type: 'update_record', config: { fields: {} } }],
        }],
      },
    }
    const outer = {
      type: 'condition_branch',
      config: {
        branches: [{
          key: 'outer',
          conditions: { logic: 'and', conditions: [{ fieldId: 'status', operator: 'equals', value: 'pending' }] },
          actions: [innerBranch],
        }],
      },
    }
    const promise = service.createRule('sheet_1', {
      name: 'Nested branch',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'condition_branch',
      actionConfig: outer.config,
      actions: [outer],
      executionMode: 'workflow_job_v1',
      createdBy: 'user_1',
    })

    await expect(promise).rejects.toThrow('cannot contain nested condition_branch')
    expect(dbExecuteResults).toHaveLength(0)
  })

  it('A6-3-1: createRule rejects parallel_branch inside a condition_branch branch', async () => {
    const nestedParallel = {
      type: 'parallel_branch',
      config: {
        joinMode: 'all',
        branches: [{
          key: 'nested',
          actions: [{ type: 'update_record', config: { fields: { status: 'nested' } } }],
        }],
      },
    }
    const promise = service.createRule('sheet_1', {
      name: 'Nested parallel branch',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'condition_branch',
      actionConfig: {
        branches: [{
          key: 'needs_parallel',
          conditions: { logic: 'and', conditions: [{ fieldId: 'status', operator: 'equals', value: 'pending' }] },
          actions: [nestedParallel],
        }],
      },
      actions: [{
        type: 'condition_branch',
        config: {
          branches: [{
            key: 'needs_parallel',
            conditions: { logic: 'and', conditions: [{ fieldId: 'status', operator: 'equals', value: 'pending' }] },
            actions: [nestedParallel],
          }],
        },
      }],
      executionMode: 'workflow_job_v1',
      createdBy: 'user_1',
    })

    await expect(promise).rejects.toThrow('cannot contain parallel_branch until a later nested-DAG slice')
    expect(dbExecuteResults).toHaveLength(0)
  })

  it('A6-3-4: createRule accepts parallel_branch only with workflow_job_v1', async () => {
    const action = {
      type: 'parallel_branch',
      config: {
        joinMode: 'all',
        branches: [
          {
            key: 'ops',
            label: 'Ops',
            actions: [{ type: 'update_record', config: { fields: { status: 'ops' } } }],
          },
          {
            key: 'notify',
            actions: [{ type: 'send_notification', config: { userIds: ['u1'], message: 'ready' } }],
          },
        ],
      },
    } as const

    dbExecuteResults.push([])
    const rule = await service.createRule('sheet_1', {
      name: 'Parallel rule',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'parallel_branch',
      actionConfig: action.config,
      actions: [action],
      executionMode: 'workflow_job_v1',
      createdBy: 'user_1',
    })

    expect(rule.action_type).toBe('parallel_branch')
    expect(rule.actions).toEqual([action])
    expect(rule.execution_mode).toBe('workflow_job_v1')

    const promise = service.createRule('sheet_1', {
      name: 'Parallel rule legacy',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'parallel_branch',
      actionConfig: action.config,
      actions: [action],
      createdBy: 'user_1',
    })
    await expect(promise).rejects.toThrow('requires execution_mode workflow_job_v1')
  })

  it('A6-3-4: createRule rejects unsupported actions inside parallel_branch branches', async () => {
    const unsupportedActions = [
      { type: 'wait_for_callback', config: {}, expected: 'cannot contain wait_for_callback in A6-3-4' },
      {
        type: 'parallel_branch',
        config: {
          joinMode: 'all',
          branches: [{
            key: 'nested',
            actions: [{ type: 'update_record', config: { fields: { status: 'nested' } } }],
          }],
        },
        expected: 'cannot contain parallel_branch in A6-3-4',
      },
    ]

    for (const unsupportedAction of unsupportedActions) {
      const promise = service.createRule('sheet_1', {
        name: 'Parallel bad branch',
        triggerType: 'record.created',
        triggerConfig: {},
        actionType: 'parallel_branch',
        actionConfig: {
          joinMode: 'all',
          branches: [{
            key: 'unsupported',
            actions: [{ type: unsupportedAction.type, config: unsupportedAction.config }],
          }],
        },
        actions: [{
          type: 'parallel_branch',
          config: {
            joinMode: 'all',
            branches: [{
              key: 'unsupported',
              actions: [{ type: unsupportedAction.type, config: unsupportedAction.config }],
            }],
          },
        }],
        executionMode: 'workflow_job_v1',
        createdBy: 'user_1',
      })

      await expect(promise).rejects.toThrow(unsupportedAction.expected)
    }
    expect(dbExecuteResults).toHaveLength(0)
  })

  it('createRule normalizes legacy DingTalk title and content fields', async () => {
    dbExecuteResults.push([])
    const rule = await service.createRule('sheet_1', {
      name: 'DingTalk group',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'send_dingtalk_group_message',
      actionConfig: {
        destinationId: 'group_1',
        title: 'Please fill',
        content: 'Open form',
      },
      createdBy: 'user_1',
    })

    expect(rule.action_config).toMatchObject({
      destinationId: 'group_1',
      titleTemplate: 'Please fill',
      bodyTemplate: 'Open form',
    })
  })

  it('createRule rejects invalid DingTalk person configs before insert', async () => {
    const promise = service.createRule('sheet_1', {
      name: 'Bad DingTalk person',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'send_dingtalk_person_message',
      actionConfig: {
        userIds: [','],
        memberGroupIds: [],
        userIdFieldPath: 'record.',
        titleTemplate: 'Please fill',
        bodyTemplate: 'Open form',
      },
      createdBy: 'user_1',
    })

    await expect(promise).rejects.toBeInstanceOf(AutomationRuleValidationError)
    await expect(promise).rejects.toThrow('At least one local userId, memberGroupId, record recipient field path, or member group record field path is required')

    expect(dbExecuteResults).toHaveLength(0)
  })

  it('createRule rejects invalid V1 DingTalk actions before insert', async () => {
    const promise = service.createRule('sheet_1', {
      name: 'Bad DingTalk action',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'notify',
      actionConfig: {},
      actions: [
        {
          type: 'send_dingtalk_group_message',
          config: {
            destinationIds: [],
            destinationIdFieldPath: 'record.',
            titleTemplate: 'Please fill',
            bodyTemplate: 'Open form',
          },
        },
      ],
      createdBy: 'user_1',
    })

    await expect(promise).rejects.toBeInstanceOf(AutomationRuleValidationError)
    await expect(promise).rejects.toThrow('At least one DingTalk destination or record destination field path is required')

    expect(dbExecuteResults).toHaveLength(0)
  })

  it('createRule rejects invalid DingTalk public form links before insert', async () => {
    queryFn.mockResolvedValueOnce({ rows: [], rowCount: 0 })

    const promise = service.createRule('sheet_1', {
      name: 'Bad DingTalk link',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'send_dingtalk_group_message',
      actionConfig: {
        destinationId: 'group_1',
        titleTemplate: 'Please fill',
        bodyTemplate: 'Open form',
        publicFormViewId: 'view_missing',
      },
      createdBy: 'user_1',
    })

    await expect(promise).rejects.toBeInstanceOf(AutomationRuleValidationError)
    await expect(promise).rejects.toThrow('Public form view not found: view_missing')

    expect(queryFn).toHaveBeenCalledWith(expect.stringContaining('FROM meta_views'), ['sheet_1', ['view_missing']])
    expect(dbExecuteResults).toHaveLength(0)
  })

  it('getRule returns a rule when found', async () => {
    const mockRow = {
      id: 'atr_123',
      sheet_id: 'sheet_1',
      name: 'Test',
      trigger_type: 'record.created',
      trigger_config: {},
      action_type: 'update_record',
      action_config: { fields: { x: 1 } },
      enabled: true,
      created_at: new Date('2026-01-01'),
      updated_at: new Date('2026-01-01'),
      created_by: 'user_1',
      conditions: null,
      actions: null,
    }
    dbExecuteTakeFirstResults.push(mockRow)
    const rule = await service.getRule('atr_123')
    expect(rule).not.toBeNull()
    expect(rule!.id).toBe('atr_123')
    expect(rule!.trigger_type).toBe('record.created')
  })

  it('executeRule returns the execution even when log persistence fails', async () => {
    const logFailure = vi.spyOn(service.logs, 'record').mockRejectedValueOnce(new Error('jsonb insert failed'))

    const execution = await service.executeRule(
      createMockRule({ actions: [] }),
      { sheetId: 'sheet_1', recordId: 'rec_1', data: {}, _triggeredBy: 'test' },
    )

    expect(logFailure).toHaveBeenCalledOnce()
    expect(execution.status).toBe('success')
    expect(execution.steps).toEqual([])
  })

  it('executeRule records failed send_email transport executions', async () => {
    const send = vi.fn(async () => ({
      id: 'notif_1',
      status: 'failed' as const,
      failedReason: 'SMTP email transport blocked: missing provider env',
    }))
    service = new AutomationService(eventBus, makeMockDb() as never, queryFn, undefined, null, {}, { send })
    const logSpy = vi.spyOn(service.logs, 'record').mockResolvedValueOnce()

    const execution = await service.executeRule(
      createMockRule({
        actions: [{
          type: 'send_email',
          config: {
            recipients: ['ops@example.com'],
            subjectTemplate: 'Record {{record.title}} changed',
            bodyTemplate: 'Status: {{record.status}}',
          },
        }],
      }),
      {
        sheetId: 'sheet_1',
        recordId: 'rec_1',
        data: { title: 'Incident', status: 'open' },
        _triggeredBy: 'test',
      },
    )

    expect(execution.status).toBe('failed')
    expect(logSpy).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      steps: [
        expect.objectContaining({
          actionType: 'send_email',
          status: 'failed',
          error: 'SMTP email transport blocked: missing provider env',
        }),
      ],
    }))
  })

  it('executeRule records successful send_email notification results', async () => {
    const send = vi.fn(async () => ({
      id: 'notif_success_1',
      status: 'sent' as const,
    }))
    service = new AutomationService(eventBus, makeMockDb() as never, queryFn, undefined, null, {}, { send })
    const logSpy = vi.spyOn(service.logs, 'record').mockResolvedValueOnce()

    const execution = await service.executeRule(
      createMockRule({
        actions: [{
          type: 'send_email',
          config: {
            recipients: ['ops@example.com', 'owner@example.com'],
            subjectTemplate: 'Record {{record.title}} changed',
            bodyTemplate: 'Status: {{record.status}}',
          },
        }],
      }),
      {
        sheetId: 'sheet_1',
        recordId: 'rec_1',
        data: { title: 'Incident', status: 'open' },
        _triggeredBy: 'test',
      },
    )

    expect(execution.status).toBe('success')
    expect(logSpy).toHaveBeenCalledWith(expect.objectContaining({
      status: 'success',
      steps: [
        expect.objectContaining({
          actionType: 'send_email',
          status: 'success',
          output: expect.objectContaining({
            notificationId: 'notif_success_1',
            notificationStatus: 'sent',
            recipientCount: 2,
          }),
        }),
      ],
    }))
  })

  // Delivery-result truthfulness: only a positive `sent` is success. A simulated (development mock) or
  // not-attempted (`cancelled`) result is recorded as a SKIPPED step and a SKIPPED execution — never
  // success, never a transport error — and the skip is not the target-record-missing kind.
  it.each([
    ['simulated', 'email_transport_simulated', { channel: 'email', transport: 'mock', reason: 'transport_simulated', recipientCount: 2 }],
    ['cancelled', 'email_transport_disabled', { channel: 'email', transport: 'disabled', reason: 'transport_disabled', recipientCount: 2 }],
    ['cancelled', 'email_no_recipients', { channel: 'email', reason: 'no_channel_recipients', recipientCount: 0 }],
  ] as const)('executeRule records a %s send_email result as a skipped step and a skipped execution (reason %s)', async (status, reason, metadata) => {
    const send = vi.fn(async () => ({ id: 'notif_not_sent_1', status, metadata }))
    service = new AutomationService(eventBus, makeMockDb() as never, queryFn, undefined, null, {}, { send })
    const logSpy = vi.spyOn(service.logs, 'record').mockResolvedValueOnce()

    const execution = await service.executeRule(
      createMockRule({
        actions: [{
          type: 'send_email',
          config: {
            recipients: ['ops@example.com', 'owner@example.com'],
            subjectTemplate: 'Record {{record.title}} changed',
            bodyTemplate: 'Status: {{record.status}}',
          },
        }],
      }),
      {
        sheetId: 'sheet_1',
        recordId: 'rec_1',
        data: { title: 'Incident', status: 'open' },
        _triggeredBy: 'test',
      },
    )

    expect(execution.status).toBe('skipped')
    expect(execution.error).toBeUndefined()
    expect(isTargetRecordMissingSkippedExecution(execution)).toBe(false)
    expect(logSpy).toHaveBeenCalledWith(expect.objectContaining({
      status: 'skipped',
      steps: [
        expect.objectContaining({
          actionType: 'send_email',
          status: 'skipped',
          output: {
            outcome: 'not_sent',
            reason,
            notificationId: 'notif_not_sent_1',
            notificationStatus: status,
            recipientCount: 2,
          },
        }),
      ],
    }))
  })

  it('getRule returns null when not found', async () => {
    dbExecuteTakeFirstResults.push(undefined)
    const rule = await service.getRule('nonexistent')
    expect(rule).toBeNull()
  })

  it('listRules returns rules for a sheet', async () => {
    dbExecuteResults.push([
      {
        id: 'atr_1', sheet_id: 'sheet_1', name: 'R1',
        trigger_type: 'record.created', trigger_config: {},
        action_type: 'update_record', action_config: {},
        enabled: true, created_at: new Date(), updated_at: new Date(),
        created_by: 'u1', conditions: null, actions: null,
      },
      {
        id: 'atr_2', sheet_id: 'sheet_1', name: 'R2',
        trigger_type: 'record.updated', trigger_config: {},
        action_type: 'send_notification', action_config: {},
        enabled: false, created_at: new Date(), updated_at: new Date(),
        created_by: 'u1', conditions: null, actions: null,
      },
    ])
    const rules = await service.listRules('sheet_1')
    expect(rules).toHaveLength(2)
    expect(rules[0].id).toBe('atr_1')
    expect(rules[1].id).toBe('atr_2')
  })

  it('updateRule returns updated rule', async () => {
    const updatedRow = makeRuleRow({ name: 'Updated' })
    // T1-2 webhook save gate reads the existing trigger even for name-only edits so a legacy/direct-DB
    // secret-less webhook.received rule cannot be edited forward.
    dbExecuteTakeFirstResults.push(makeRuleRow())
    dbExecuteResults.push([updatedRow])
    const rule = await service.updateRule('atr_1', 'sheet_1', { name: 'Updated' })
    expect(rule).not.toBeNull()
    expect(rule!.name).toBe('Updated')
    expect(queryFn).not.toHaveBeenCalled()
  })

  it('updateRule refuses a stale edit before writing and accepts the same millisecond in another time zone', async () => {
    const stored = makeRuleRow({ updated_at: new Date('2026-01-01T00:00:00.001Z') })
    const edit = { name: 'Updated' }
    dbExecuteTakeFirstResults.push(stored, stored)
    dbExecuteResults.push([{ ...stored, ...edit }])

    await expect(service.updateRule('atr_1', 'sheet_1', edit, 'u1', '2026-01-01T00:00:00.000Z'))
      .rejects.toMatchObject({ code: 'AUTOMATION_RULE_CHANGED' })
    expect(dbSetCalls).toHaveLength(0)

    await expect(service.updateRule('atr_1', 'sheet_1', edit, 'u1', '2026-01-01T08:00:00.001+08:00'))
      .resolves.toMatchObject(edit)
    expect(dbSetCalls).toHaveLength(1)
    expect(dbSetCalls[0]).not.toHaveProperty('expectedUpdatedAt')
  })

  it('updateRule retries a lost write only when the caller did not supply a version', async () => {
    const version = '2026-01-01T00:00:00.000Z'
    const stored = makeRuleRow({ updated_at: new Date(version) })
    const changed = makeRuleRow({ updated_at: new Date('2026-01-01T00:00:00.001Z') })
    const edit = { name: 'Updated' }
    const getRule = vi.spyOn(service, 'getRule')
    dbExecuteTakeFirstResults.push(stored, changed)
    dbExecuteResults.push([], [{ ...changed, ...edit }])
    await expect(service.updateRule('atr_1', 'sheet_1', edit, 'u1')).resolves.toMatchObject(edit)
    expect(getRule).toHaveBeenCalledTimes(2)
    expect(dbSetCalls).toHaveLength(2)

    dbExecuteTakeFirstResults.push(stored, changed)
    dbExecuteResults.push([], [{ ...changed, ...edit }])
    await expect(service.updateRule('atr_1', 'sheet_1', edit, 'u1', version))
      .rejects.toMatchObject({ code: 'AUTOMATION_RULE_CHANGED' })
    expect(getRule).toHaveBeenCalledTimes(3)
    expect(dbSetCalls).toHaveLength(3)
  })

  it('A6-2: updateRule accepts wait_for_callback with workflow_job_v1', async () => {
    dbExecuteTakeFirstResults.push(makeRuleRow({
      action_type: 'update_record',
      action_config: { fields: { status: 'before' } },
      actions: [{ type: 'update_record', config: { fields: { status: 'before' } } }],
    }))
    dbExecuteResults.push([makeRuleRow({
      action_type: 'wait_for_callback',
      action_config: {},
      actions: [{ type: 'wait_for_callback', config: {} }],
      execution_mode: 'workflow_job_v1',
    })])

    const rule = await service.updateRule('atr_1', 'sheet_1', {
      actionType: 'wait_for_callback',
      actionConfig: {},
      actions: [{ type: 'wait_for_callback', config: {} }],
      executionMode: 'workflow_job_v1',
    })

    expect(rule?.action_type).toBe('wait_for_callback')
    expect(rule?.actions).toEqual([{ type: 'wait_for_callback', config: {} }])
    expect(rule?.execution_mode).toBe('workflow_job_v1')
  })

  it('W6-1: updateRule accepts start_approval with workflow_job_v1', async () => {
    const action = {
      type: 'start_approval',
      config: {
        templateId: 'tpl_1',
        formDataMapping: { amount: '{{record.amount}}' },
      },
    }
    dbExecuteTakeFirstResults.push(makeRuleRow({
      action_type: 'update_record',
      action_config: { fields: { status: 'before' } },
      actions: [{ type: 'update_record', config: { fields: { status: 'before' } } }],
    }))
    dbExecuteResults.push([makeRuleRow({
      action_type: 'start_approval',
      action_config: action.config,
      actions: [action],
      execution_mode: 'workflow_job_v1',
    })])

    const rule = await service.updateRule('atr_1', 'sheet_1', {
      actionType: 'start_approval',
      actionConfig: action.config,
      actions: [action],
      executionMode: 'workflow_job_v1',
    })

    expect(rule?.action_type).toBe('start_approval')
    expect(rule?.actions).toEqual([action])
    expect(rule?.execution_mode).toBe('workflow_job_v1')
  })

  it('W6-1: updateRule rejects turning a start_approval rule back to legacy', async () => {
    const action = {
      type: 'start_approval',
      config: {
        templateId: 'tpl_1',
        formDataMapping: { amount: '{{record.amount}}' },
      },
    }
    dbExecuteTakeFirstResults.push(makeRuleRow({
      action_type: 'start_approval',
      action_config: action.config,
      actions: [action],
      execution_mode: 'workflow_job_v1',
    }))

    const promise = service.updateRule('atr_1', 'sheet_1', { executionMode: null })

    await expect(promise).rejects.toThrow('condition_branch/start_approval/parallel_branch requires execution_mode workflow_job_v1')
    expect(dbExecuteResults).toHaveLength(0)
  })

  it('T0-3: updateRule rejects merged malformed cross-base delete_record config before update', async () => {
    dbExecuteTakeFirstResults.push(makeRuleRow({
      action_type: 'update_record',
      action_config: { fields: { status: 'before' } },
      actions: [{ type: 'update_record', config: { fields: { status: 'before' } } }],
    }))

    const promise = service.updateRule('atr_1', 'sheet_1', {
      actionType: 'delete_record',
      actionConfig: { targetBaseId: 'base_b', targetSheetId: 'sheet_b' },
      actions: [{ type: 'delete_record', config: { targetBaseId: 'base_b', targetSheetId: 'sheet_b' } }],
    })

    await expect(promise).rejects.toThrow(/actionConfig: cross-base delete_record requires targetSheetId and targetRecordId/)
    expect(dbExecuteResults).toHaveLength(0)
  })

  it('A6-3-4: updateRule accepts parallel_branch with workflow_job_v1', async () => {
    const action = {
      type: 'parallel_branch',
      config: {
        joinMode: 'all',
        branches: [
          { key: 'ops', actions: [{ type: 'update_record', config: { fields: { status: 'ops' } } }] },
          { key: 'notify', actions: [{ type: 'send_notification', config: { userIds: ['u1'], message: 'ok' } }] },
        ],
      },
    }
    dbExecuteTakeFirstResults.push(makeRuleRow({
      action_type: 'update_record',
      action_config: { fields: { status: 'before' } },
      actions: [{ type: 'update_record', config: { fields: { status: 'before' } } }],
    }))
    dbExecuteResults.push([makeRuleRow({
      action_type: 'parallel_branch',
      action_config: action.config,
      actions: [action],
      execution_mode: 'workflow_job_v1',
    })])

    const rule = await service.updateRule('atr_1', 'sheet_1', {
      actionType: 'parallel_branch',
      actionConfig: action.config,
      actions: [action],
      executionMode: 'workflow_job_v1',
    })

    expect(rule?.action_type).toBe('parallel_branch')
    expect(rule?.actions).toEqual([action])
    expect(rule?.execution_mode).toBe('workflow_job_v1')
  })

  it('A6-3-4: updateRule rejects turning a parallel_branch rule back to legacy', async () => {
    const action = {
      type: 'parallel_branch',
      config: {
        joinMode: 'all',
        branches: [
          { key: 'ops', actions: [{ type: 'update_record', config: { fields: { status: 'ops' } } }] },
        ],
      },
    }
    dbExecuteTakeFirstResults.push(makeRuleRow({
      action_type: 'parallel_branch',
      action_config: action.config,
      actions: [action],
      execution_mode: 'workflow_job_v1',
    }))

    const promise = service.updateRule('atr_1', 'sheet_1', { executionMode: null })

    await expect(promise).rejects.toThrow('requires execution_mode workflow_job_v1')
    expect(dbExecuteResults).toHaveLength(0)
  })

  it('A6-3-1: updateRule rejects turning a condition_branch rule back to legacy', async () => {
    const branchAction = {
      type: 'condition_branch',
      config: {
        branches: [{
          key: 'vip',
          conditions: { logic: 'and', conditions: [{ fieldId: 'tier', operator: 'equals', value: 'vip' }] },
          actions: [{ type: 'update_record', config: { fields: { status: 'vip' } } }],
        }],
      },
    }
    dbExecuteTakeFirstResults.push(makeRuleRow({
      action_type: 'condition_branch',
      action_config: branchAction.config,
      actions: [branchAction],
      execution_mode: 'workflow_job_v1',
    }))

    const promise = service.updateRule('atr_1', 'sheet_1', { executionMode: null })

    await expect(promise).rejects.toThrow('requires execution_mode workflow_job_v1')
    expect(dbExecuteResults).toHaveLength(0)
  })

  it('updateRule validates the merged state when only actionType changes to DingTalk', async () => {
    dbExecuteTakeFirstResults.push(makeRuleRow({
      action_type: 'notify',
      action_config: {},
    }))

    const promise = service.updateRule('atr_1', 'sheet_1', {
      actionType: 'send_dingtalk_group_message',
    })

    await expect(promise).rejects.toBeInstanceOf(AutomationRuleValidationError)
    await expect(promise).rejects.toThrow('At least one DingTalk destination or record destination field path is required')

    expect(dbExecuteResults).toHaveLength(0)
  })

  it('updateRule rejects merged invalid DingTalk configs before update', async () => {
    dbExecuteTakeFirstResults.push(makeRuleRow({
      name: 'DingTalk person',
      action_type: 'send_dingtalk_person_message',
      action_config: {
        userIds: ['user_1'],
        titleTemplate: 'Old title',
        bodyTemplate: 'Old body',
      },
    }))

    const promise = service.updateRule('atr_1', 'sheet_1', {
      actionConfig: {
        userIds: [],
        memberGroupIds: [','],
        userIdFieldPath: 'record.',
        titleTemplate: 'New title',
        bodyTemplate: 'New body',
      },
    })

    await expect(promise).rejects.toBeInstanceOf(AutomationRuleValidationError)
    await expect(promise).rejects.toThrow('At least one local userId, memberGroupId, record recipient field path, or member group record field path is required')

    expect(dbExecuteResults).toHaveLength(0)
  })

  it('updateRule rejects invalid V1 DingTalk actions before update', async () => {
    dbExecuteTakeFirstResults.push(makeRuleRow({
      action_type: 'notify',
      action_config: {},
      actions: [
        {
          type: 'update_record',
          config: { fields: { status: 'done' } },
        },
      ],
    }))

    const promise = service.updateRule('atr_1', 'sheet_1', {
      actions: [
        {
          type: 'send_dingtalk_person_message',
          config: {
            userIds: [],
            memberGroupIdFieldPaths: ['record.'],
            titleTemplate: 'Please fill',
            bodyTemplate: 'Open form',
          },
        },
      ],
    })

    await expect(promise).rejects.toBeInstanceOf(AutomationRuleValidationError)
    await expect(promise).rejects.toThrow('At least one local userId, memberGroupId, record recipient field path, or member group record field path is required')

    expect(dbExecuteResults).toHaveLength(0)
  })

  it('updateRule rejects invalid merged DingTalk public form links before update', async () => {
    dbExecuteTakeFirstResults.push(makeRuleRow({
      name: 'DingTalk person',
      action_type: 'send_dingtalk_person_message',
      action_config: {
        userIds: ['user_1'],
        titleTemplate: 'Old title',
        bodyTemplate: 'Old body',
      },
    }))
    queryFn.mockResolvedValueOnce({
      rows: [
        makePublicFormViewRow('view_expired', {
          expiresAt: Date.now() - 1_000,
        }),
      ],
      rowCount: 1,
    })

    const promise = service.updateRule('atr_1', 'sheet_1', {
      actionConfig: {
        userIds: ['user_1'],
        titleTemplate: 'New title',
        bodyTemplate: 'New body',
        publicFormViewId: 'view_expired',
      },
    })

    await expect(promise).rejects.toBeInstanceOf(AutomationRuleValidationError)
    await expect(promise).rejects.toThrow('Selected public form view has expired: view_expired')

    expect(queryFn).toHaveBeenCalledWith(expect.stringContaining('FROM meta_views'), ['sheet_1', ['view_expired']])
    expect(dbExecuteResults).toHaveLength(0)
  })

  it('updateRule returns null when rule not found', async () => {
    dbExecuteResults.push([]) // empty RETURNING
    const rule = await service.updateRule('nonexistent', 'sheet_1', { name: 'X' })
    expect(rule).toBeNull()
  })

  it('deleteRule returns true when deleted', async () => {
    dbExecuteResults.push([{ numDeletedRows: BigInt(1) }])
    const deleted = await service.deleteRule('atr_1', 'sheet_1')
    expect(deleted).toBe(true)
  })

  it('deleteRule returns false when not found', async () => {
    dbExecuteResults.push([{ numDeletedRows: BigInt(0) }])
    const deleted = await service.deleteRule('nonexistent', 'sheet_1')
    expect(deleted).toBe(false)
  })

  it('setRuleEnabled enables a rule', async () => {
    const existingRow = {
      id: 'atr_1', sheet_id: 'sheet_1', name: 'Rule',
      trigger_type: 'schedule.cron', trigger_config: { expression: '*/5 * * * *' },
      action_type: 'update_record', action_config: {},
      enabled: false, created_at: new Date(), updated_at: new Date(),
      created_by: 'u1', conditions: null, actions: null,
    }
    const updatedRow = {
      id: 'atr_1', sheet_id: 'sheet_1', name: 'Rule',
      trigger_type: 'schedule.cron', trigger_config: { expression: '*/5 * * * *' },
      action_type: 'update_record', action_config: {},
      enabled: true, created_at: new Date(), updated_at: new Date(),
      created_by: 'u1', conditions: null, actions: null,
    }
    dbExecuteTakeFirstResults.push(existingRow)
    dbExecuteResults.push([updatedRow])
    const rule = await service.setRuleEnabled('atr_1', 'sheet_1', true, 'u1')
    expect(rule).not.toBeNull()
    expect(rule!.enabled).toBe(true)
  })

  it('setRuleEnabled returns null when rule not found', async () => {
    dbExecuteTakeFirstResults.push(undefined)
    const rule = await service.setRuleEnabled('nonexistent', 'sheet_1', false, 'u1')
    expect(rule).toBeNull()
  })

  it('loadEnabledRules returns only enabled rules via Kysely', async () => {
    dbExecuteResults.push([
      {
        id: 'atr_1', sheet_id: 'sheet_1', name: 'Active',
        trigger_type: 'record.created', trigger_config: {},
        action_type: 'update_record', action_config: {},
        enabled: true, created_at: new Date(), updated_at: new Date(),
        created_by: 'u1', conditions: null, actions: null,
      },
    ])
    const rules = await service.loadEnabledRules('sheet_1')
    expect(rules).toHaveLength(1)
    expect(rules[0].enabled).toBe(true)
  })

  it('A6-1: createRule writes execution_mode to the INSERT row + returned rule; rejects an invalid mode', async () => {
    // Self-contained capturing db so we can inspect the INSERT payload — the row whitelist at
    // createRule 384-396 that a returned-object assertion alone would not catch (wire-vs-fixture).
    const insertValues: Record<string, unknown>[] = []
    const chain: Record<string, unknown> = {}
    const chainFn = () => chain
    for (const m of [
      'selectFrom', 'selectAll', 'select', 'where', 'orderBy', 'limit', 'offset', 'groupBy',
      'insertInto', 'onConflict', 'columns', 'doUpdateSet', 'updateTable', 'set', 'deleteFrom',
      'returningAll', 'leftJoin',
    ]) chain[m] = vi.fn(chainFn)
    chain.values = vi.fn((v: Record<string, unknown>) => { insertValues.push(v); return chain })
    chain.execute = vi.fn(async () => [])
    chain.executeTakeFirst = vi.fn(async () => undefined)
    const localService = new AutomationService(
      new EventBus(),
      chain as never,
      vi.fn(async () => ({ rows: [], rowCount: 0 })) as never,
    )

    const rule = await localService.createRule('sheet_1', {
      name: 'opt-in', triggerType: 'record.created', triggerConfig: {},
      actionType: 'update_record', actionConfig: { fields: { status: 'done' } }, createdBy: 'u1',
      executionMode: 'workflow_job_v1',
    })
    expect(insertValues.at(-1)?.execution_mode).toBe('workflow_job_v1') // INSERT-row whitelist guard
    expect(rule.execution_mode).toBe('workflow_job_v1')                 // returned-object whitelist guard

    await expect(localService.createRule('sheet_1', {
      name: 'bad', triggerType: 'record.created', triggerConfig: {},
      actionType: 'update_record', actionConfig: { fields: { status: 'done' } },
      executionMode: 'nope' as unknown as string,
    })).rejects.toThrow(AutomationRuleValidationError)
  })

  it('A6-1: updateRule writes execution_mode into the UPDATE set payload', async () => {
    const setPayloads: Record<string, unknown>[] = []
    const ruleRow = makeRuleRow({ execution_mode: 'workflow_job_v1' })
    const chain: Record<string, unknown> = {}
    const chainFn = () => chain
    for (const m of [
      'selectFrom', 'selectAll', 'select', 'where', 'orderBy', 'limit', 'offset', 'groupBy',
      'insertInto', 'values', 'onConflict', 'columns', 'doUpdateSet', 'updateTable', 'deleteFrom',
      'returningAll', 'leftJoin',
    ]) chain[m] = vi.fn(chainFn)
    chain.set = vi.fn((v: Record<string, unknown>) => { setPayloads.push(v); return chain })
    chain.execute = vi.fn(async () => [ruleRow])
    chain.executeTakeFirst = vi.fn(async () => ruleRow)
    const localService = new AutomationService(
      new EventBus(),
      chain as never,
      vi.fn(async () => ({ rows: [], rowCount: 0 })) as never,
    )

    const updated = await localService.updateRule('atr_1', 'sheet_1', { executionMode: 'workflow_job_v1' })
    expect(setPayloads.at(-1)?.execution_mode).toBe('workflow_job_v1') // UPDATE-set whitelist guard
    expect(updated?.execution_mode).toBe('workflow_job_v1')
  })
})

describe('AutomationService — retryExecution (A5)', () => {
  let service: AutomationService
  let queryFn: ReturnType<typeof vi.fn>

  beforeEach(() => {
    const eventBus = new EventBus()
    queryFn = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    // Minimal kysely-ish stub; retryExecution collaborators are spied, so the db is unused.
    service = new AutomationService(eventBus, {} as never, queryFn)
  })

  afterEach(() => {
    delete process.env.AUTOMATION_CLASSA_CLAIM_ENABLED
    delete process.env.AUTOMATION_CLASSB_OUTBOUND_ENABLED
  })

  function storedExecution(over: Partial<AutomationExecution> = {}): AutomationExecution {
    return {
      id: 'axe_orig',
      ruleId: 'atr_1',
      triggeredBy: 'event',
      triggeredAt: new Date().toISOString(),
      status: 'failed',
      steps: [],
      triggerEvent: { recordId: 'rec1', data: { name: 'Bolt' } },
      ...over,
    }
  }
  // Shape returned by service.getRule (DB-ish AutomationRule row).
  function currentRule(over: Record<string, unknown> = {}) {
    return {
      id: 'atr_1', sheet_id: 'sheet_1', name: 'R', trigger_type: 'record.created',
      trigger_config: {}, action_type: 'send_webhook', action_config: { url: 'https://x', token: 'LIVE-TOKEN' },
      enabled: true, actions: null, conditions: null,
      ...over,
    } as never
  }

  it('#4196 §6 real-fire admission classifies nested actions and fails closed on unsupported families', () => {
    const actions = [{
      type: 'condition_branch',
      config: { branches: [{ key: 'yes', actions: [{ type: 'update_record', config: {} }, { type: 'send_email', config: {} }] }] },
    }]
    expect(realFireTestRunEligibility(actions, {} as NodeJS.ProcessEnv)).toEqual({
      ok: false,
      code: 'TEST_RUN_CLASS_A_PROTECTION_DISABLED',
    })
    expect(realFireTestRunEligibility(actions, {
      AUTOMATION_CLASSA_CLAIM_ENABLED: 'true',
    } as NodeJS.ProcessEnv)).toEqual({
      ok: false,
      code: 'TEST_RUN_CLASS_B_PROTECTION_DISABLED',
    })
    expect(realFireTestRunEligibility(actions, {
      AUTOMATION_CLASSA_CLAIM_ENABLED: 'true',
      AUTOMATION_CLASSB_OUTBOUND_ENABLED: 'true',
    } as NodeJS.ProcessEnv)).toEqual({ ok: true })
    expect(realFireTestRunEligibility([{ type: 'send_notification', config: {} }], process.env)).toEqual({
      ok: false,
      code: 'TEST_RUN_ACTION_UNSUPPORTED',
    })
    expect(realFireTestRunEligibility([{ type: 'write_approval_form_values', config: {} }], process.env)).toEqual({
      ok: false,
      code: 'TEST_RUN_ACTION_UNSUPPORTED',
    })

    const defaultBranch = (action: { type: string; config: Record<string, unknown> }) => [{
      type: 'condition_branch',
      config: { branches: [], defaultBranch: { key: 'default', actions: [action] } },
    }]
    expect(realFireTestRunEligibility(
      defaultBranch({ type: 'create_record', config: {} }),
      {} as NodeJS.ProcessEnv,
    )).toEqual({ ok: false, code: 'TEST_RUN_CLASS_A_PROTECTION_DISABLED' })
    expect(realFireTestRunEligibility(
      defaultBranch({ type: 'send_email', config: {} }),
      { AUTOMATION_CLASSA_CLAIM_ENABLED: 'true' } as NodeJS.ProcessEnv,
    )).toEqual({ ok: false, code: 'TEST_RUN_CLASS_B_PROTECTION_DISABLED' })
    expect(realFireTestRunEligibility(
      defaultBranch({ type: 'send_notification', config: {} }),
      {
        AUTOMATION_CLASSA_CLAIM_ENABLED: 'true',
        AUTOMATION_CLASSB_OUTBOUND_ENABLED: 'true',
      } as NodeJS.ProcessEnv,
    )).toEqual({ ok: false, code: 'TEST_RUN_ACTION_UNSUPPORTED' })
  })

  it('#4196 V5 helper: retry window is inclusive and malformed/future timestamps fail closed', () => {
    const now = Date.parse('2026-08-30T12:00:00.000Z')
    expect(automationRetryLedgerRetentionCutoffIso(now)).toBe('2026-08-23T12:00:00.000Z')
    expect(isWithinAutomationRetryWindow(new Date(now - AUTOMATION_RETRY_LEDGER_RETENTION_MS).toISOString(), now)).toBe(true)
    expect(isWithinAutomationRetryWindow(new Date(now - AUTOMATION_RETRY_LEDGER_RETENTION_MS - 1).toISOString(), now)).toBe(false)
    expect(isWithinAutomationRetryWindow(new Date(now + 1).toISOString(), now)).toBe(false)
    expect(isWithinAutomationRetryWindow('not-a-time', now)).toBe(false)
  })

  it('#4196 V5 helper: only enabled Class-A/B families require ledger evidence, including nested actions', () => {
    const actions = [{
      type: 'condition_branch',
      config: { branches: [{ key: 'yes', actions: [{ type: 'update_record', config: {} }, { type: 'send_email', config: {} }] }] },
    }]
    expect(retryLedgerFamiliesForActions(actions, {} as NodeJS.ProcessEnv)).toEqual({ classA: false, classB: false })
    expect(retryLedgerFamiliesForActions(actions, {
      AUTOMATION_CLASSA_CLAIM_ENABLED: 'true',
      AUTOMATION_CLASSB_OUTBOUND_ENABLED: 'true',
    } as NodeJS.ProcessEnv)).toEqual({ classA: true, classB: true })
  })

  it('#4196 V5 helper: malformed or absent query evidence is never coerced to present', async () => {
    const families = { classA: true, classB: false }
    await expect(hasAutomationRetryLedgerEvidence(
      vi.fn(async () => ({ rows: [{ has_class_a_evidence: 'true', has_class_b_evidence: false }] })),
      'axe_root',
      families,
    )).resolves.toBe(false)
    await expect(hasAutomationRetryLedgerEvidence(
      vi.fn(async () => ({ rows: [] })),
      'axe_root',
      families,
    )).resolves.toBe(false)
  })

  it('#4196 V5 helper: every enabled ledger family needs its own evidence', async () => {
    const query = vi.fn(async () => ({
      rows: [{ has_class_a_evidence: true, has_class_b_evidence: false }],
    }))
    await expect(hasAutomationRetryLedgerEvidence(
      query,
      'axe_root',
      { classA: true, classB: true },
    )).resolves.toBe(false)
    await expect(hasAutomationRetryLedgerEvidence(
      query,
      'axe_root',
      { classA: true, classB: false },
    )).resolves.toBe(true)
  })

  it('#4196 V5 helper: the independent first-attempt marker only accepts a strict successful CAS', async () => {
    await expect(claimFirstAutomationRetryAttempt(
      vi.fn(async () => ({ rows: [{ first_retry_attempt: true }] })),
      'axe_root',
    )).resolves.toBe(true)
    await expect(claimFirstAutomationRetryAttempt(
      vi.fn(async () => ({ rows: [{ first_retry_attempt: false }] })),
      'axe_root',
    )).resolves.toBe(false)
    await expect(claimFirstAutomationRetryAttempt(
      vi.fn(async () => ({ rows: [{ first_retry_attempt: 'true' }] })),
      'axe_root',
    )).resolves.toBe(false)
  })

  it('404 NOT_FOUND when the original execution is missing', async () => {
    vi.spyOn(service.logs, 'getById').mockResolvedValue(undefined)
    const r = await service.retryExecution('axe_missing', 'admin1')
    expect(r).toMatchObject({ status: 404, code: 'NOT_FOUND' })
  })

  it('409 NOT_RETRYABLE for success/running originals', async () => {
    for (const status of ['success', 'running'] as const) {
      vi.spyOn(service.logs, 'getById').mockResolvedValue(storedExecution({ status }))
      const r = await service.retryExecution('axe_orig', 'admin1')
      expect(r).toMatchObject({ status: 409, code: 'NOT_RETRYABLE' })
    }
  })

  it('#4196 §2.2: a failed test-run execution cannot enter the live retry namespace', async () => {
    vi.spyOn(service.logs, 'getById').mockResolvedValue(storedExecution({
      triggeredBy: 'manual_test',
      status: 'failed',
    }))
    const getRule = vi.spyOn(service, 'getRule')
    const execSpy = vi.spyOn(service, 'executeRule')

    await expect(service.retryExecution('axe_orig', 'admin1')).resolves.toMatchObject({
      status: 409,
      code: 'TEST_RUN_NOT_RETRYABLE',
    })
    expect(getRule).not.toHaveBeenCalled()
    expect(execSpy).not.toHaveBeenCalled()
    expect(queryFn).not.toHaveBeenCalled()
  })

  it('#4196 §5: a retention-sweep failure is best-effort and does not block an eligible retry', async () => {
    const original = storedExecution()
    vi.spyOn(service.logs, 'getById').mockResolvedValue(original)
    vi.spyOn(service, 'getRule').mockResolvedValue(currentRule())
    const retried = storedExecution({ id: 'axe_next', status: 'success' })
    vi.spyOn(service, 'executeRule').mockResolvedValue(retried)
    queryFn.mockResolvedValue({ rows: [{ first_retry_attempt: true }], rowCount: 1 })
    const sweep = vi.fn().mockRejectedValue(new Error('retention unavailable'))
    ;(service as unknown as {
      sweepAutomationRetryLedger: (nowMs?: number) => Promise<number>
    }).sweepAutomationRetryLedger = sweep

    await expect(service.retryExecution(original.id, 'admin1')).resolves.toEqual({ execution: retried })
    expect(sweep).toHaveBeenCalledTimes(1)
  })

  it('#4196 §5: opportunistic retention is limited to one sweep per interval', async () => {
    const sweep = vi.fn().mockResolvedValue(0)
    const hooks = service as unknown as {
      sweepAutomationRetryLedger: (nowMs?: number) => Promise<number>
      kickAutomationRetryLedgerSweepIfDue: (nowMs: number) => void
    }
    hooks.sweepAutomationRetryLedger = sweep
    const firstDue = AUTOMATION_RETRY_LEDGER_SWEEP_INTERVAL_MS

    hooks.kickAutomationRetryLedgerSweepIfDue(firstDue)
    hooks.kickAutomationRetryLedgerSweepIfDue(firstDue + AUTOMATION_RETRY_LEDGER_SWEEP_INTERVAL_MS - 1)
    expect(sweep).toHaveBeenCalledTimes(1)

    hooks.kickAutomationRetryLedgerSweepIfDue(firstDue + AUTOMATION_RETRY_LEDGER_SWEEP_INTERVAL_MS)
    expect(sweep).toHaveBeenCalledTimes(2)
  })

  it('#4196 §5: a pending retention sweep does not delay an eligible retry', async () => {
    const original = storedExecution()
    vi.spyOn(service.logs, 'getById').mockResolvedValue(original)
    vi.spyOn(service, 'getRule').mockResolvedValue(currentRule())
    vi.spyOn(service, 'executeRule').mockResolvedValue(storedExecution({ id: 'axe_next', status: 'success' }))
    queryFn.mockResolvedValue({ rows: [{ first_retry_attempt: true }], rowCount: 1 })
    ;(service as unknown as {
      sweepAutomationRetryLedger: (nowMs?: number) => Promise<number>
    }).sweepAutomationRetryLedger = vi.fn(() => new Promise<number>(() => {}))

    const outcome = await Promise.race([
      service.retryExecution(original.id, 'admin1').then(() => 'done'),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 25)),
    ])
    expect(outcome).toBe('done')
  })

  it('409 MISSING_TRIGGER_EVENT fail-closed: absent / empty {} / array — never silent empty-context retry', async () => {
    const getRule = vi.spyOn(service, 'getRule')
    const execSpy = vi.spyOn(service, 'executeRule')
    for (const bad of [undefined, {}, [] as unknown, 'x' as unknown, 0 as unknown]) {
      vi.spyOn(service.logs, 'getById').mockResolvedValue(storedExecution({ triggerEvent: bad }))
      const r = await service.retryExecution('axe_orig', 'admin1')
      expect(r).toMatchObject({ status: 409, code: 'MISSING_TRIGGER_EVENT' })
    }
    // fail-closed: never loaded the rule nor executed anything
    expect(getRule).not.toHaveBeenCalled()
    expect(execSpy).not.toHaveBeenCalled()
  })

  it('a record-less scheduler trigger ({_triggeredBy:"schedule"}) is still retryable (non-empty object)', async () => {
    vi.spyOn(service.logs, 'getById').mockResolvedValue(storedExecution({ status: 'failed', triggerEvent: { _triggeredBy: 'schedule' } }))
    vi.spyOn(service, 'getRule').mockResolvedValue(currentRule())
    const execSpy = vi.spyOn(service, 'executeRule').mockResolvedValue(storedExecution({ id: 'axe_new', status: 'success' }))
    const r = await service.retryExecution('axe_orig', 'admin1')
    expect('execution' in r).toBe(true)
    expect(execSpy.mock.calls[0][1]).toEqual({ _triggeredBy: 'schedule' }) // passes the non-empty guard
  })

  it('#4196 V5: refuses when the lineage root is older than the ledger retention window', async () => {
    const child = storedExecution({ id: 'axe_child', rerunOfExecutionId: 'axe_root' })
    const root = storedExecution({
      id: 'axe_root',
      triggeredAt: new Date(Date.now() - AUTOMATION_RETRY_LEDGER_RETENTION_MS - 1).toISOString(),
    })
    vi.spyOn(service.logs, 'getById').mockImplementation(async (id) => id === child.id ? child : root)
    const getRule = vi.spyOn(service, 'getRule')
    const execSpy = vi.spyOn(service, 'executeRule')

    const result = await service.retryExecution(child.id, 'admin1')

    expect(result).toMatchObject({ status: 409, code: 'RETRY_WINDOW_EXPIRED' })
    expect(getRule).not.toHaveBeenCalled()
    expect(execSpy).not.toHaveBeenCalled()
  })

  it('#4196 V5: directly retrying the same root again fails closed when its marker exists but evidence is gone', async () => {
    process.env.AUTOMATION_CLASSB_OUTBOUND_ENABLED = 'true'
    const root = storedExecution({ id: 'axe_root' })
    vi.spyOn(service.logs, 'getById').mockResolvedValue(root)
    vi.spyOn(service, 'getRule').mockResolvedValue(currentRule())
    queryFn.mockImplementation(async (statement: unknown) => (
      typeof statement === 'string' && statement.includes('AS first_retry_attempt')
        ? { rows: [{ first_retry_attempt: false }], rowCount: 1 }
        : typeof statement === 'string' && statement.includes('AS has_class_a_evidence')
          ? { rows: [{ has_class_a_evidence: false, has_class_b_evidence: false }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
    ))
    const execSpy = vi.spyOn(service, 'executeRule')

    const result = await service.retryExecution(root.id, 'admin1')

    expect(result).toMatchObject({ status: 409, code: 'RETRY_LEDGER_EVIDENCE_MISSING' })
    expect(execSpy).not.toHaveBeenCalled()
    expect(queryFn).toHaveBeenCalledWith(expect.stringContaining('meta_automation_outbound_intent'), [root.id])
  })

  it('#4196 V5 positive control: a first retry proceeds without pre-existing ledger evidence', async () => {
    process.env.AUTOMATION_CLASSB_OUTBOUND_ENABLED = 'true'
    const original = storedExecution()
    vi.spyOn(service.logs, 'getById').mockResolvedValue(original)
    vi.spyOn(service, 'getRule').mockResolvedValue(currentRule())
    const retried = storedExecution({ id: 'axe_next', status: 'success' })
    const execSpy = vi.spyOn(service, 'executeRule').mockResolvedValue(retried)
    queryFn.mockResolvedValue({ rows: [{ first_retry_attempt: true }], rowCount: 1 })

    await expect(service.retryExecution(original.id, 'admin1')).resolves.toEqual({ execution: retried })
    expect(execSpy).toHaveBeenCalledTimes(1)
    expect(queryFn).toHaveBeenCalledWith(expect.stringContaining('first_retry_attempted_at IS NULL'), [original.id])
    expect(queryFn).not.toHaveBeenCalledWith(expect.stringContaining('AS has_class_a_evidence'), expect.anything())
  })

  it('#4196 V5 positive control: lineage evidence lets a non-first Class-B retry proceed', async () => {
    process.env.AUTOMATION_CLASSB_OUTBOUND_ENABLED = 'true'
    const child = storedExecution({ id: 'axe_child', rerunOfExecutionId: 'axe_root' })
    const root = storedExecution({ id: 'axe_root' })
    vi.spyOn(service.logs, 'getById').mockImplementation(async (id) => id === child.id ? child : root)
    vi.spyOn(service, 'getRule').mockResolvedValue(currentRule())
    queryFn.mockImplementation(async (statement: unknown) => (
      typeof statement === 'string' && statement.includes('AS first_retry_attempt')
        ? { rows: [{ first_retry_attempt: false }], rowCount: 1 }
        : typeof statement === 'string' && statement.includes('AS has_class_a_evidence')
          ? { rows: [{ has_class_a_evidence: false, has_class_b_evidence: true }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
    ))
    const retried = storedExecution({ id: 'axe_next', status: 'success' })
    const execSpy = vi.spyOn(service, 'executeRule').mockResolvedValue(retried)

    await expect(service.retryExecution(child.id, 'admin1')).resolves.toEqual({ execution: retried })
    expect(execSpy).toHaveBeenCalledTimes(1)
  })

  it('#4196 V5 rollout control: flag-OFF and pure control-flow retries do not demand nonexistent ledger rows', async () => {
    const child = storedExecution({ id: 'axe_child', rerunOfExecutionId: 'axe_root' })
    const root = storedExecution({ id: 'axe_root' })
    vi.spyOn(service.logs, 'getById').mockImplementation(async (id) => id === child.id ? child : root)
    const getRule = vi.spyOn(service, 'getRule').mockResolvedValue(currentRule())
    const execSpy = vi.spyOn(service, 'executeRule').mockResolvedValue(storedExecution({ id: 'axe_next', status: 'success' }))

    await expect(service.retryExecution(child.id, 'admin1')).resolves.toHaveProperty('execution')
    expect(queryFn).not.toHaveBeenCalledWith(expect.stringContaining('AS has_class_a_evidence'), expect.anything())

    process.env.AUTOMATION_CLASSB_OUTBOUND_ENABLED = 'true'
    getRule.mockResolvedValue(currentRule({ action_type: 'record_click', action_config: {} }))
    await expect(service.retryExecution(child.id, 'admin1')).resolves.toHaveProperty('execution')
    expect(execSpy).toHaveBeenCalledTimes(2)
  })

  it('409 RULE_MISSING_OR_DISABLED when current rule is gone or disabled', async () => {
    vi.spyOn(service.logs, 'getById').mockResolvedValue(storedExecution())
    const getRule = vi.spyOn(service, 'getRule').mockResolvedValue(null)
    expect(await service.retryExecution('axe_orig', 'admin1')).toMatchObject({ status: 409, code: 'RULE_MISSING_OR_DISABLED' })
    getRule.mockResolvedValue(currentRule({ enabled: false }))
    expect(await service.retryExecution('axe_orig', 'admin1')).toMatchObject({ status: 409, code: 'RULE_MISSING_OR_DISABLED' })
  })

  // #4196 §4 — the RAW-config rule-change guard.
  it('409 RULE_CHANGED when the current rule fingerprint differs from the one captured at the original run', async () => {
    const getRule = vi.spyOn(service, 'getRule').mockResolvedValue(currentRule({ action_config: { url: 'https://x', token: 'ROTATED' } }))
    const execSpy = vi.spyOn(service, 'executeRule')
    // the original captured a fingerprint that will NOT match the (changed) current rule
    vi.spyOn(service.logs, 'getById').mockResolvedValue(storedExecution({ ruleActionFingerprint: 'stale-fingerprint-hash' }))
    const r = await service.retryExecution('axe_orig', 'admin1')
    expect(r).toMatchObject({ status: 409, code: 'RULE_CHANGED' })
    expect(execSpy).not.toHaveBeenCalled() // refused BEFORE running against mismatched action_keys
    expect(getRule).toHaveBeenCalled()
  })

  it('retries when the current rule fingerprint MATCHES the captured one (unchanged rule)', async () => {
    const rule = currentRule()
    const matchingFp = deriveRuleActionSetFingerprint(toExecutorRule(rule as never).actions).hash
    vi.spyOn(service, 'getRule').mockResolvedValue(rule)
    vi.spyOn(service.logs, 'getById').mockResolvedValue(storedExecution({ ruleActionFingerprint: matchingFp }))
    const execSpy = vi.spyOn(service, 'executeRule').mockResolvedValue(storedExecution({ id: 'axe_new', status: 'success' }))
    const r = await service.retryExecution('axe_orig', 'admin1')
    expect('execution' in r).toBe(true)
    expect(execSpy).toHaveBeenCalled()
  })

  it('rollout-safe: a pre-column execution (no captured fingerprint) is NOT guarded — retry proceeds', async () => {
    vi.spyOn(service, 'getRule').mockResolvedValue(currentRule())
    vi.spyOn(service.logs, 'getById').mockResolvedValue(storedExecution({ ruleActionFingerprint: undefined }))
    const execSpy = vi.spyOn(service, 'executeRule').mockResolvedValue(storedExecution({ id: 'axe_new', status: 'success' }))
    const r = await service.retryExecution('axe_orig', 'admin1')
    expect('execution' in r).toBe(true) // non-regressing for executions that predate the column
    expect(execSpy).toHaveBeenCalled()
  })

  it('failed retry delegates to executeRule with stored trigger_event + retry provenance', async () => {
    vi.spyOn(service.logs, 'getById').mockResolvedValue(storedExecution())
    vi.spyOn(service, 'getRule').mockResolvedValue(currentRule())
    const newExec = storedExecution({ id: 'axe_new', status: 'success', rerunOfExecutionId: 'axe_orig', initiatedBy: 'admin1' })
    const execSpy = vi.spyOn(service, 'executeRule').mockResolvedValue(newExec)
    const r = await service.retryExecution('axe_orig', 'admin1')
    expect(r).toEqual({ execution: newExec })
    const [, triggerEvent, retryMeta] = execSpy.mock.calls[0]
    expect(triggerEvent).toEqual({ recordId: 'rec1', data: { name: 'Bolt' } }) // original stored trigger event reused
    expect(retryMeta).toEqual({ rerunOfExecutionId: 'axe_orig', initiatedBy: 'admin1', rootExecutionId: 'axe_orig' })
  })

  it('D1 — retry uses the CURRENT rule (live token), never the redacted rule_snapshot', async () => {
    // stored snapshot carries a scrubbed token; the current rule carries the real one.
    vi.spyOn(service.logs, 'getById').mockResolvedValue(storedExecution({
      ruleSnapshot: { id: 'atr_1', actions: [{ type: 'send_webhook', config: { token: '<redacted>' } }] } as never,
    }))
    vi.spyOn(service, 'getRule').mockResolvedValue(currentRule())
    const execSpy = vi.spyOn(service, 'executeRule').mockResolvedValue(storedExecution({ id: 'axe_new', status: 'success' }))
    await service.retryExecution('axe_orig', 'admin1')
    const execRule = execSpy.mock.calls[0][0] as { actions: { config: Record<string, unknown> }[] }
    expect(execRule.actions[0].config.token).toBe('LIVE-TOKEN') // from current rule
    expect(JSON.stringify(execRule)).not.toContain('<redacted>') // never the snapshot
  })

  it('redacted field inside the stored trigger_event replays deterministically (no crash)', async () => {
    // A1 may scrub a secret-shaped record field to <redacted>; retry passes it through unchanged.
    const redactedEvent = { recordId: 'rec1', data: { name: 'Bolt', token: '<redacted>' } }
    vi.spyOn(service.logs, 'getById').mockResolvedValue(storedExecution({ triggerEvent: redactedEvent }))
    vi.spyOn(service, 'getRule').mockResolvedValue(currentRule())
    const execSpy = vi.spyOn(service, 'executeRule').mockResolvedValue(storedExecution({ id: 'axe_new', status: 'success' }))
    const r = await service.retryExecution('axe_orig', 'admin1')
    expect('execution' in r).toBe(true)
    expect(execSpy.mock.calls[0][1]).toEqual(redactedEvent) // passed through verbatim
  })

  it('skipped originals are retryable (delegates with the current rule)', async () => {
    vi.spyOn(service.logs, 'getById').mockResolvedValue(storedExecution({ status: 'skipped' }))
    vi.spyOn(service, 'getRule').mockResolvedValue(currentRule())
    const execSpy = vi.spyOn(service, 'executeRule').mockResolvedValue(storedExecution({ id: 'axe_new', status: 'success' }))
    const r = await service.retryExecution('axe_orig', 'admin1')
    expect('execution' in r).toBe(true)
    expect(execSpy).toHaveBeenCalledTimes(1) // skipped → re-runs against the current rule (its conditions may now pass)
  })
})

describe('AutomationExecutor — A6-1 job lifecycle hooks', () => {
  let deps: AutomationDeps
  let executor: AutomationExecutor

  beforeEach(() => {
    deps = createMockDeps()
    executor = new AutomationExecutor(deps)
  })

  // A recording lifecycle; throwOn lets a test simulate a job-write failure at a phase.
  function recordingLifecycle(throwOn?: { phase: 'start' | 'settled'; index: number }) {
    const calls: string[] = []
    const settledResults: Array<{ actionType?: string; status: string; output?: unknown }> = []
    return {
      calls,
      settledResults,
      factory: (_executionId: string) => ({
        onStart: async (i: number) => {
          calls.push(`start:${i}`)
          if (throwOn?.phase === 'start' && throwOn.index === i) throw new Error('job create failed')
        },
        onSettled: async (i: number, _a: unknown, r: { actionType?: string; status: string; output?: unknown }) => {
          calls.push(`settled:${i}:${r.status}`)
          settledResults.push(r)
          if (throwOn?.phase === 'settled' && throwOn.index === i) throw new Error('job update failed')
        },
        onSkipped: async (i: number) => { calls.push(`skipped:${i}`) },
      }),
    }
  }

  it('fires onStart→onSettled per action in order for an opted-in (factory-supplied) run', async () => {
    const rule = createMockRule({
      actions: [
        { type: 'send_webhook', config: { url: 'https://example.com/a' } },
        { type: 'send_webhook', config: { url: 'https://example.com/b' } },
      ],
    })
    const lc = recordingLifecycle()
    const execution = await executor.execute(rule, { recordId: 'r1', data: {}, sheetId: 'sheet_1' }, lc.factory)
    expect(execution.status).toBe('success')
    expect(lc.calls).toEqual(['start:0', 'settled:0:success', 'start:1', 'settled:1:success'])
  })

  it('fires onSkipped for the fail-stop remainder', async () => {
    const rule = createMockRule({
      actions: [
        { type: 'send_webhook', config: {} }, // missing url → fails
        { type: 'send_webhook', config: { url: 'https://example.com/b' } },
      ],
    })
    const lc = recordingLifecycle()
    const execution = await executor.execute(rule, { recordId: 'r1', data: {}, sheetId: 'sheet_1' }, lc.factory)
    expect(execution.status).toBe('failed')
    expect(lc.calls).toEqual(['start:0', 'settled:0:failed', 'skipped:1'])
  })

  it('FAIL-CLOSED (a): onStart throw → side effect NEVER runs + execution failed', async () => {
    const rule = createMockRule({ actions: [{ type: 'send_webhook', config: { url: 'https://example.com/a' } }] })
    const lc = recordingLifecycle({ phase: 'start', index: 0 })
    const execution = await executor.execute(rule, { recordId: 'r1', data: {}, sheetId: 'sheet_1' }, lc.factory)
    expect(execution.status).toBe('failed') // outer catch, not a swallowed step
    expect(deps.fetchFn).not.toHaveBeenCalled() // the webhook (side effect) never fired
    expect(execution.error).toContain('job create failed')
  })

  it('FAIL-CLOSED (b): onSettled throw AFTER the action → side effect ran once + execution failed', async () => {
    const rule = createMockRule({ actions: [{ type: 'send_webhook', config: { url: 'https://example.com/a' } }] })
    const lc = recordingLifecycle({ phase: 'settled', index: 0 })
    const execution = await executor.execute(rule, { recordId: 'r1', data: {}, sheetId: 'sheet_1' }, lc.factory)
    expect(execution.status).toBe('failed') // NOT pretended successful
    expect(deps.fetchFn).toHaveBeenCalledTimes(1) // the action DID run (must not pretend otherwise)
    expect(execution.steps[0]).toMatchObject({
      actionType: 'send_webhook',
      status: 'success',
      output: { httpStatus: 200 },
    })
    expect(execution.error).toContain('job update failed')
  })

  it('legacy run (no factory) fires no lifecycle and behaves exactly as today', async () => {
    const rule = createMockRule({ actions: [{ type: 'send_webhook', config: { url: 'https://example.com/a' } }] })
    const execution = await executor.execute(rule, { recordId: 'r1', data: {}, sheetId: 'sheet_1' })
    expect(execution.status).toBe('success')
    expect(execution.steps).toHaveLength(1) // legacy steps unchanged; no jobs involved
  })

  it('A6-3-1: condition_branch selects one branch and wires nested C1 job metadata', async () => {
    let executionId = ''
    const events: Array<{
      phase: string
      index: number
      type: string
      status?: string
      stepKey?: string
      jobId?: string
      upstreamJobId?: string | null
    }> = []
    const lifecycle = {
      factory: (id: string) => {
        executionId = id
        return {
          onStart: async (index: number, action: { type: string }, meta?: { stepKey?: string; jobId?: string; upstreamJobId?: string | null }) => {
            events.push({ phase: 'start', index, type: action.type, ...meta })
          },
          onSettled: async (index: number, action: { type: string }, result: { status: string }, meta?: { stepKey?: string; jobId?: string; upstreamJobId?: string | null }) => {
            events.push({ phase: 'settled', index, type: action.type, status: result.status, ...meta })
          },
          onSkipped: async (index: number, action: { type: string }, meta?: { stepKey?: string; jobId?: string; upstreamJobId?: string | null }) => {
            events.push({ phase: 'skipped', index, type: action.type, ...meta })
          },
        }
      },
    }
    const rule = createMockRule({
      actions: [
        {
          type: 'condition_branch',
          config: {
            branches: [
              {
                key: 'vip',
                label: 'VIP',
                conditions: { logic: 'and', conditions: [{ fieldId: 'tier', operator: 'equals', value: 'vip' }] },
                actions: [{ type: 'update_record', config: { fields: { status: 'vip' } } }],
              },
              {
                key: 'standard',
                conditions: { logic: 'and', conditions: [{ fieldId: 'tier', operator: 'equals', value: 'standard' }] },
                actions: [{ type: 'send_webhook', config: { url: 'https://example.com/standard' } }],
              },
            ],
          },
        },
        { type: 'send_webhook', config: { url: 'https://example.com/after' } },
      ],
    })

    const execution = await executor.execute(rule, {
      recordId: 'r1',
      data: { tier: 'vip' },
      sheetId: 'sheet_1',
    }, lifecycle.factory)

    expect(execution.status).toBe('success')
    expect(execution.steps).toHaveLength(2)
    expect(execution.steps[0]).toMatchObject({
      actionType: 'condition_branch',
      status: 'success',
      output: { selectedBranchKey: 'vip', selectedBranchLabel: 'VIP', matched: true },
    })
    expect(events).toEqual([
      { phase: 'start', index: 0, type: 'condition_branch' },
      {
        phase: 'start',
        index: 0,
        type: 'update_record',
        stepKey: '0.branch.vip.0',
        jobId: `${executionId}:job:0:branch:vip:0`,
        upstreamJobId: `${executionId}:job:0`,
      },
      {
        phase: 'settled',
        index: 0,
        type: 'update_record',
        status: 'success',
        stepKey: '0.branch.vip.0',
        jobId: `${executionId}:job:0:branch:vip:0`,
        upstreamJobId: `${executionId}:job:0`,
      },
      { phase: 'settled', index: 0, type: 'condition_branch', status: 'success' },
      {
        phase: 'start',
        index: 1,
        type: 'send_webhook',
        upstreamJobId: `${executionId}:job:0:branch:vip:0`,
      },
      { phase: 'settled', index: 1, type: 'send_webhook', status: 'success' },
    ])
    expect(deps.fetchFn).toHaveBeenCalledTimes(1) // non-selected branch webhook did not run; only the after action did.
  })

  it('simulate derives a selected branch containing wait + notification without suspending or emitting', async () => {
    const emitSpy = vi.spyOn(deps.eventBus, 'emit')
    const lc = recordingLifecycle()
    const rule = createMockRule({
      actions: [{
        type: 'condition_branch',
        config: {
          branches: [{
            key: 'vip',
            conditions: { logic: 'and', conditions: [{ fieldId: 'tier', operator: 'equals', value: 'vip' }] },
            actions: [
              { type: 'wait_for_callback', config: {} },
              { type: 'send_notification', config: { userIds: ['u1'], message: 'Hello' } },
            ],
          }],
        },
      }],
    })

    const execution = await executor.execute(
      rule,
      { recordId: 'r1', data: { tier: 'vip' }, sheetId: 'sheet_1' },
      lc.factory,
      undefined,
      'simulate',
    )

    expect(execution).toMatchObject({
      status: 'success',
      dryRun: true,
      steps: [{
        actionType: 'condition_branch',
        status: 'success',
        output: { selectedBranchKey: 'vip', matched: true },
      }],
    })
    expect(lc.calls).toEqual([
      'start:0',
      'start:0',
      'settled:0:success',
      'start:0',
      'settled:0:success',
      'settled:0:success',
    ])
    expect(lc.settledResults[0]).toMatchObject({
      actionType: 'wait_for_callback',
      status: 'success',
      output: {
        dryRun: true,
        dispatched: false,
        plan: {
          wouldSuspend: true,
          reason: 'external_event',
          resumeTokenIssued: false,
        },
      },
    })
    expect(emitSpy).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
  })

  it('simulate fail-stops a selected branch when its Class-A target is malformed', async () => {
    const lc = recordingLifecycle()
    const rule = createMockRule({
      actions: [{
        type: 'condition_branch',
        config: {
          branches: [{
            key: 'vip',
            conditions: { logic: 'and', conditions: [{ fieldId: 'tier', operator: 'equals', value: 'vip' }] },
            actions: [
              {
                type: 'lock_record',
                config: { targetBaseId: 'base_target', targetSheetId: 'sheet_target' },
              },
              { type: 'send_notification', config: { userIds: ['should_skip'], message: 'should skip' } },
            ],
          }],
        },
      }],
    })

    const execution = await executor.execute(
      rule,
      { recordId: 'r1', data: { tier: 'vip' }, sheetId: 'sheet_1' },
      lc.factory,
      undefined,
      'simulate',
    )

    expect(execution).toMatchObject({
      status: 'failed',
      dryRun: true,
      steps: [{
        actionType: 'condition_branch',
        status: 'failed',
        error: 'Cross-base lock_record requires targetBaseId + targetSheetId + targetRecordId',
      }],
    })
    expect(lc.calls).toEqual([
      'start:0',
      'start:0',
      'settled:0:failed',
      'skipped:0',
      'settled:0:failed',
    ])
    expect(deps.queryFn).not.toHaveBeenCalled()
  })

  it('A6-3-1: condition_branch fails closed in legacy mode and skips later actions', async () => {
    const rule = createMockRule({
      actions: [
        {
          type: 'condition_branch',
          config: {
            branches: [{
              key: 'vip',
              conditions: { logic: 'and', conditions: [{ fieldId: 'tier', operator: 'equals', value: 'vip' }] },
              actions: [{ type: 'update_record', config: { fields: { status: 'vip' } } }],
            }],
          },
        },
        { type: 'send_webhook', config: { url: 'https://example.com/after' } },
      ],
    })

    const execution = await executor.execute(rule, { recordId: 'r1', data: { tier: 'vip' }, sheetId: 'sheet_1' })

    expect(execution.status).toBe('failed')
    expect(execution.steps).toEqual([
      {
        actionType: 'condition_branch',
        status: 'failed',
        error: 'condition_branch requires execution_mode workflow_job_v1',
        durationMs: 0,
      },
      { actionType: 'send_webhook', status: 'skipped', durationMs: 0 },
    ])
    expect(deps.fetchFn).not.toHaveBeenCalled()
  })

  it('A6-3-4: parallel_branch runs all branches and upstreams the next top-level job from the parent join', async () => {
    let executionId = ''
    const events: Array<{
      phase: string
      index: number
      type: string
      status?: string
      stepKey?: string
      jobId?: string
      upstreamJobId?: string | null
    }> = []
    const lifecycle = {
      factory: (id: string) => {
        executionId = id
        return {
          onStart: async (index: number, action: { type: string }, meta?: { stepKey?: string; jobId?: string; upstreamJobId?: string | null }) => {
            events.push({ phase: 'start', index, type: action.type, ...meta })
          },
          onSettled: async (index: number, action: { type: string }, result: { status: string }, meta?: { stepKey?: string; jobId?: string; upstreamJobId?: string | null }) => {
            events.push({ phase: 'settled', index, type: action.type, status: result.status, ...meta })
          },
          onSkipped: async (index: number, action: { type: string }, meta?: { stepKey?: string; jobId?: string; upstreamJobId?: string | null }) => {
            events.push({ phase: 'skipped', index, type: action.type, ...meta })
          },
        }
      },
    }
    const rule = createMockRule({
      actions: [
        {
          type: 'parallel_branch',
          config: {
            joinMode: 'all',
            branches: [
              {
                key: 'ops',
                label: 'Ops',
                actions: [{ type: 'update_record', config: { fields: { status: 'ops' } } }],
              },
              {
                key: 'notify',
                actions: [{ type: 'send_notification', config: { userIds: ['u1'], message: 'done' } }],
              },
            ],
          },
        },
        { type: 'send_webhook', config: { url: 'https://example.com/after' } },
      ],
    })

    const execution = await executor.execute(rule, {
      recordId: 'r1',
      data: {},
      sheetId: 'sheet_1',
    }, lifecycle.factory)

    expect(execution.status).toBe('success')
    expect(execution.steps).toHaveLength(2)
    expect(execution.steps[0]).toMatchObject({
      actionType: 'parallel_branch',
      status: 'success',
      output: {
        joinMode: 'all',
        branchCount: 2,
        resolvedBranchKeys: ['ops', 'notify'],
        failedBranchKeys: [],
        branchStatuses: { ops: 'resolved', notify: 'resolved' },
      },
    })
    expect(events).toEqual([
      { phase: 'start', index: 0, type: 'parallel_branch' },
      {
        phase: 'start',
        index: 0,
        type: 'update_record',
        stepKey: '0.parallel.ops.0',
        jobId: `${executionId}:job:0:parallel:ops:0`,
        upstreamJobId: `${executionId}:job:0`,
      },
      {
        phase: 'settled',
        index: 0,
        type: 'update_record',
        status: 'success',
        stepKey: '0.parallel.ops.0',
        jobId: `${executionId}:job:0:parallel:ops:0`,
        upstreamJobId: `${executionId}:job:0`,
      },
      {
        phase: 'start',
        index: 0,
        type: 'send_notification',
        stepKey: '0.parallel.notify.0',
        jobId: `${executionId}:job:0:parallel:notify:0`,
        upstreamJobId: `${executionId}:job:0`,
      },
      {
        phase: 'settled',
        index: 0,
        type: 'send_notification',
        status: 'success',
        stepKey: '0.parallel.notify.0',
        jobId: `${executionId}:job:0:parallel:notify:0`,
        upstreamJobId: `${executionId}:job:0`,
      },
      { phase: 'settled', index: 0, type: 'parallel_branch', status: 'success' },
      {
        phase: 'start',
        index: 1,
        type: 'send_webhook',
        upstreamJobId: `${executionId}:job:0`,
      },
      { phase: 'settled', index: 1, type: 'send_webhook', status: 'success' },
    ])
    expect(deps.fetchFn).toHaveBeenCalledTimes(1) // only the after action uses fetch
  })

  it('A6-3-4: branch failure skips only that branch tail, still runs siblings, then fails parent and skips downstream', async () => {
    let executionId = ''
    const events: Array<{
      phase: string
      index: number
      type: string
      status?: string
      stepKey?: string
      jobId?: string
      upstreamJobId?: string | null
    }> = []
    const lifecycle = {
      factory: (id: string) => {
        executionId = id
        return {
          onStart: async (index: number, action: { type: string }, meta?: { stepKey?: string; jobId?: string; upstreamJobId?: string | null }) => {
            events.push({ phase: 'start', index, type: action.type, ...meta })
          },
          onSettled: async (index: number, action: { type: string }, result: { status: string }, meta?: { stepKey?: string; jobId?: string; upstreamJobId?: string | null }) => {
            events.push({ phase: 'settled', index, type: action.type, status: result.status, ...meta })
          },
          onSkipped: async (index: number, action: { type: string }, meta?: { stepKey?: string; jobId?: string; upstreamJobId?: string | null }) => {
            events.push({ phase: 'skipped', index, type: action.type, ...meta })
          },
        }
      },
    }
    const rule = createMockRule({
      actions: [
        {
          type: 'parallel_branch',
          config: {
            joinMode: 'all',
            branches: [
              {
                key: 'bad',
                actions: [
                  { type: 'send_notification', config: { userIds: [], message: 'missing users' } },
                  { type: 'update_record', config: { fields: { should_not_run: true } } },
                ],
              },
              {
                key: 'good',
                actions: [{ type: 'update_record', config: { fields: { status: 'good' } } }],
              },
            ],
          },
        },
        { type: 'send_webhook', config: { url: 'https://example.com/after' } },
      ],
    })

    const execution = await executor.execute(rule, {
      recordId: 'r1',
      data: {},
      sheetId: 'sheet_1',
    }, lifecycle.factory)

    expect(execution.status).toBe('failed')
    expect(execution.steps).toEqual([
      expect.objectContaining({
        actionType: 'parallel_branch',
        status: 'failed',
        output: expect.objectContaining({
          resolvedBranchKeys: ['good'],
          failedBranchKeys: ['bad'],
          branchStatuses: { bad: 'failed', good: 'resolved' },
        }),
      }),
      { actionType: 'send_webhook', status: 'skipped', durationMs: 0 },
    ])
    expect(events).toEqual([
      { phase: 'start', index: 0, type: 'parallel_branch' },
      {
        phase: 'start',
        index: 0,
        type: 'send_notification',
        stepKey: '0.parallel.bad.0',
        jobId: `${executionId}:job:0:parallel:bad:0`,
        upstreamJobId: `${executionId}:job:0`,
      },
      {
        phase: 'settled',
        index: 0,
        type: 'send_notification',
        status: 'failed',
        stepKey: '0.parallel.bad.0',
        jobId: `${executionId}:job:0:parallel:bad:0`,
        upstreamJobId: `${executionId}:job:0`,
      },
      {
        phase: 'skipped',
        index: 0,
        type: 'update_record',
        stepKey: '0.parallel.bad.1',
        jobId: `${executionId}:job:0:parallel:bad:1`,
        upstreamJobId: `${executionId}:job:0:parallel:bad:0`,
      },
      {
        phase: 'start',
        index: 0,
        type: 'update_record',
        stepKey: '0.parallel.good.0',
        jobId: `${executionId}:job:0:parallel:good:0`,
        upstreamJobId: `${executionId}:job:0`,
      },
      {
        phase: 'settled',
        index: 0,
        type: 'update_record',
        status: 'success',
        stepKey: '0.parallel.good.0',
        jobId: `${executionId}:job:0:parallel:good:0`,
        upstreamJobId: `${executionId}:job:0`,
      },
      { phase: 'settled', index: 0, type: 'parallel_branch', status: 'failed' },
      { phase: 'skipped', index: 1, type: 'send_webhook' },
    ])
    expect(deps.fetchFn).not.toHaveBeenCalled()
  })

  it('A6-3-4: parallel_branch runtime rejects unsupported persisted child actions before child jobs or side effects', async () => {
    const events: Array<{ phase: string; index: number; type: string; status?: string }> = []
    const lifecycle = {
      factory: () => ({
        onStart: async (index: number, action: { type: string }) => {
          events.push({ phase: 'start', index, type: action.type })
        },
        onSettled: async (index: number, action: { type: string }, result: { status: string }) => {
          events.push({ phase: 'settled', index, type: action.type, status: result.status })
        },
        onSkipped: async (index: number, action: { type: string }) => {
          events.push({ phase: 'skipped', index, type: action.type })
        },
      }),
    }
    const rule = createMockRule({
      actions: [
        {
          type: 'parallel_branch',
          config: {
            joinMode: 'all',
            branches: [{
              key: 'bad',
              actions: [{ type: 'send_webhook', config: { url: 'https://example.com/should-not-run' } }],
            }],
          },
        },
        { type: 'send_webhook', config: { url: 'https://example.com/after' } },
      ],
    })

    const execution = await executor.execute(rule, {
      recordId: 'r1',
      data: {},
      sheetId: 'sheet_1',
    }, lifecycle.factory)

    expect(execution.status).toBe('failed')
    expect(execution.steps).toEqual([
      expect.objectContaining({
        actionType: 'parallel_branch',
        status: 'failed',
        error: 'parallel_branch.branches[0].actions cannot contain send_webhook in A6-3-4',
      }),
      { actionType: 'send_webhook', status: 'skipped', durationMs: 0 },
    ])
    expect(events).toEqual([
      { phase: 'start', index: 0, type: 'parallel_branch' },
      { phase: 'settled', index: 0, type: 'parallel_branch', status: 'failed' },
      { phase: 'skipped', index: 1, type: 'send_webhook' },
    ])
    expect(deps.fetchFn).not.toHaveBeenCalled()
  })

  it('A6-3-4: parallel_branch runtime rejects persisted configs over branch/action bounds before child jobs', async () => {
    const events: Array<{ phase: string; index: number; type: string; status?: string }> = []
    const lifecycle = {
      factory: () => ({
        onStart: async (index: number, action: { type: string }) => {
          events.push({ phase: 'start', index, type: action.type })
        },
        onSettled: async (index: number, action: { type: string }, result: { status: string }) => {
          events.push({ phase: 'settled', index, type: action.type, status: result.status })
        },
        onSkipped: async (index: number, action: { type: string }) => {
          events.push({ phase: 'skipped', index, type: action.type })
        },
      }),
    }
    const branches = Array.from({ length: 11 }, (_unused, index) => ({
      key: `branch_${index}`,
      actions: [{ type: 'update_record', config: { fields: { status: `b${index}` } } }],
    }))
    const rule = createMockRule({
      actions: [{
        type: 'parallel_branch',
        config: { joinMode: 'all', branches },
      }],
    })

    const execution = await executor.execute(rule, {
      recordId: 'r1',
      data: {},
      sheetId: 'sheet_1',
    }, lifecycle.factory)

    expect(execution.status).toBe('failed')
    expect(execution.steps).toEqual([
      expect.objectContaining({
        actionType: 'parallel_branch',
        status: 'failed',
        error: 'parallel_branch.branches exceeds max 10',
      }),
    ])
    expect(events).toEqual([
      { phase: 'start', index: 0, type: 'parallel_branch' },
      { phase: 'settled', index: 0, type: 'parallel_branch', status: 'failed' },
    ])
    expect(deps.queryFn).not.toHaveBeenCalled()
  })
})

describe('AutomationService — A6-1 opt-in path choice', () => {
  let service: AutomationService
  beforeEach(() => {
    service = new AutomationService(new EventBus(), {} as never, vi.fn(async () => ({ rows: [], rowCount: 0 })))
  })

  it('opt-OUT rule (no execution_mode) → executor.execute called WITHOUT a job factory (no jobs)', async () => {
    const execSpy = vi.spyOn(service['executor'], 'execute').mockResolvedValue(storedExecutionForPath())
    await service.executeRule(execRule({ executionMode: undefined }), { recordId: 'r1' })
    expect(execSpy.mock.calls[0][2]).toBeUndefined() // 3rd arg = jobLifecycleFactory
  })

  it('opt-IN rule (workflow_job_v1) → executor.execute called WITH a job factory', async () => {
    const execSpy = vi.spyOn(service['executor'], 'execute').mockResolvedValue(storedExecutionForPath())
    await service.executeRule(execRule({ executionMode: 'workflow_job_v1' }), { recordId: 'r1' })
    expect(typeof execSpy.mock.calls[0][2]).toBe('function')
  })

  it('simulate persists a values-free execution projection while returning the in-memory plan', async () => {
    const recordSpy = vi.spyOn(service.logs, 'record').mockResolvedValue()
    const execution = await service.executeRule(execRule({
      name: 'private_rule_name',
      actions: [{
        type: 'send_notification',
        config: { userIds: ['private_recipient'], message: 'private_message' },
      }],
    }), {
      recordId: 'private_record',
      actorId: 'private_actor',
      data: { salary: 'private_salary' },
    }, undefined, 'simulate')

    expect(JSON.stringify(execution)).toContain('private_salary')
    const persisted = recordSpy.mock.calls[0]?.[0]
    expect(persisted).toMatchObject({
      dryRun: true,
      steps: [{
        actionType: 'send_notification',
        status: 'success',
        simulated: true,
        output: { dryRun: true, dispatched: false },
      }],
    })
    expect(persisted?.triggerEvent).toBeUndefined()
    expect(persisted?.ruleSnapshot).toBeUndefined()
    expect(JSON.stringify(persisted)).not.toContain('private_')
  })

  it('simulate keeps workflow parent, final execution, and job results values-free', async () => {
    const onStart = vi.fn(async () => undefined)
    const onSettled = vi.fn(async () => undefined)
    const onSkipped = vi.fn(async () => undefined)
    vi.spyOn(service['jobService'], 'lifecycleFor').mockReturnValue({ onStart, onSettled, onSkipped })
    const recordSpy = vi.spyOn(service.logs, 'record').mockResolvedValue()
    const updateSpy = vi.spyOn(service.logs, 'updateRecordedExecution').mockResolvedValue()

    const execution = await service.executeRule(execRule({
      executionMode: 'workflow_job_v1',
      actions: [{
        type: 'condition_branch',
        config: {
          branches: [{
            key: 'private_branch_key',
            conditions: { logic: 'and', conditions: [{ fieldId: 'tier', operator: 'equals', value: 'private_tier' }] },
            actions: [{
              type: 'send_notification',
              config: { userIds: ['private_recipient'], message: 'private_message' },
            }],
          }],
        },
      }],
    }), {
      recordId: 'private_record',
      actorId: 'private_actor',
      data: { tier: 'private_tier' },
    }, undefined, 'simulate')

    expect(JSON.stringify(execution)).toContain('private_branch_key')
    const persistedChannels = [
      recordSpy.mock.calls[0]?.[0],
      updateSpy.mock.calls[0]?.[0],
      ...onSettled.mock.calls.map((call) => call[2]),
    ]
    expect(recordSpy).toHaveBeenCalledTimes(1)
    expect(updateSpy).toHaveBeenCalledTimes(1)
    expect(onStart).toHaveBeenCalledTimes(2)
    expect(onSettled).toHaveBeenCalledTimes(2)
    for (const channel of persistedChannels) {
      expect(JSON.stringify(channel)).not.toContain('private_')
    }
  })

  it('opt-IN rule pre-creates the parent execution before side effects, then final-updates it', async () => {
    const events: string[] = []
    const fetchFn = vi.fn(async () => {
      events.push('side-effect')
      return new Response('OK', { status: 200 })
    }) as unknown as typeof fetch
    service = new AutomationService(
      new EventBus(),
      {} as never,
      vi.fn(async () => ({ rows: [], rowCount: 0 })),
      fetchFn,
    )
    vi.spyOn(service.logs, 'record').mockImplementation(async () => { events.push('parent-start') })
    vi.spyOn(service.logs, 'updateRecordedExecution').mockImplementation(async () => { events.push('parent-final') })

    const execution = await service.executeRule(execRule({
      executionMode: 'workflow_job_v1',
      actions: [{ type: 'send_webhook', config: { url: 'https://example.com/hook' } }],
    }), { recordId: 'r1', data: {} })

    expect(execution.status).toBe('success')
    expect(events).toEqual(['parent-start', 'side-effect', 'parent-final'])
  })

  it('opt-IN rule fails before side effects when the parent execution cannot be pre-created', async () => {
    const fetchFn = vi.fn(async () => new Response('OK', { status: 200 })) as unknown as typeof fetch
    service = new AutomationService(
      new EventBus(),
      {} as never,
      vi.fn(async () => ({ rows: [], rowCount: 0 })),
      fetchFn,
    )
    vi.spyOn(service.logs, 'record').mockRejectedValue(new Error('parent execution insert failed'))

    await expect(service.executeRule(execRule({
      executionMode: 'workflow_job_v1',
      actions: [{ type: 'send_webhook', config: { url: 'https://example.com/hook' } }],
    }), { recordId: 'r1', data: {} })).rejects.toThrow('parent execution insert failed')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  function execRule(over: Record<string, unknown>) {
    return {
      id: 'rule_1', name: 'R', sheetId: 'sheet_1', trigger: { type: 'record.created', config: {} },
      actions: [{ type: 'update_record', config: { fields: { x: 1 } } }], enabled: true,
      createdBy: 'u1', createdAt: '2026-01-01T00:00:00Z', ...over,
    } as never
  }
  function storedExecutionForPath(): AutomationExecution {
    return { id: 'axe_1', ruleId: 'rule_1', triggeredBy: 'event', triggeredAt: '2026-05-30T00:00:00Z', status: 'success', steps: [] }
  }
})

describe('AutomationJobService — A6-1 persistence + C1 read', () => {
  beforeEach(() => { _valuesCalls.length = 0; _setCalls.length = 0; _executeResults.length = 0; _executeTakeFirstResults.length = 0 })

  it('onStart inserts a running job; onSettled redacts result/error and maps status to C1', async () => {
    const svc = new AutomationJobService()
    const lc = svc.lifecycleFor('axe_x', { id: 'rule_1', sheetId: 'sheet_1' })
    _executeResults.push([]) // onStart insert
    await lc.onStart(0, { type: 'send_webhook', config: {} } as never)
    const inserted = _valuesCalls.at(-1) as Record<string, unknown>
    expect(inserted.id).toBe('axe_x:job:0')
    expect(inserted.status).toBe('running')
    expect(inserted.upstream_job_id).toBeNull()

    _executeResults.push([]) // onSettled update
    await lc.onSettled(0, { type: 'send_webhook' } as never, {
      actionType: 'send_webhook', status: 'failed',
      error: 'connect postgres://u:SECRETPW@h/db failed', output: { token: 'LIVE-SECRET' }, durationMs: 5,
    } as never)
    const upd = _setCalls.at(-1) as Record<string, unknown> // updateTable().set(...) payload
    expect(upd.status).toBe('failed') // C1 (failed identity)
    expect(String(upd.error)).not.toContain('SECRETPW') // redactString
    expect(JSON.stringify(upd)).not.toContain('LIVE-SECRET') // redactValue on result (token key masked)
  })

  it('listByExecution maps rows to C1 views that pass normalizeWorkflowJob (error string-or-absent)', async () => {
    const svc = new AutomationJobService()
    _executeResults.push([
      { id: 'axe_x:job:0', execution_id: 'axe_x', step_key: '0', status: 'resolved', upstream_job_id: null, result: { ok: true }, error: null },
      { id: 'axe_x:job:1', execution_id: 'axe_x', step_key: '1', status: 'failed', upstream_job_id: 'axe_x:job:0', result: null, error: 'boom' },
    ])
    const views = await svc.listByExecution('axe_x')
    expect(views[0].status).toBe('resolved')
    expect(views[0].error).toBeUndefined() // null → absent (C1)
    expect(views[1].error).toBe('boom')
    for (const v of views) expect(() => normalizeWorkflowJob(v)).not.toThrow()
  })
})

describe('runSingleAction — B1-a1 executor-owned record_click inert action', () => {
  const ctx = () => ({
    executionId: 'btn_test', ruleId: 'btn', sheetId: 's1', recordId: 'r1',
    recordData: {}, ruleCreatedBy: '', actorId: 'u1', triggerEvent: {},
  })

  it('record_click is a registered action type', () => {
    expect(ALL_ACTION_TYPES).toContain('record_click')
  })

  it('dispatches record_click to a succeeded step with ZERO side effect', async () => {
    const deps = createMockDeps()
    const executor = new AutomationExecutor(deps)
    const action: AutomationAction = { type: 'record_click', config: {} }
    const result = await executor.runSingleAction(action, ctx())
    expect(result.actionType).toBe('record_click')
    expect(result.status).toBe('success')
    // inert: no DB write/read, no outbound — proves it is not a real-action path
    expect(deps.queryFn).not.toHaveBeenCalled()
    expect(deps.fetchFn).not.toHaveBeenCalled()
  })

  it('runSingleAction reuses the same dispatch as the rule path (unknown type -> failed, not thrown)', async () => {
    const deps = createMockDeps()
    const executor = new AutomationExecutor(deps)
    const result = await executor.runSingleAction({ type: 'definitely_not_a_type' as AutomationAction['type'], config: {} }, ctx())
    expect(result.status).toBe('failed')
    expect(result.error).toContain('Unknown action type')
  })
})

// F9 — the v0 aliases `notify` / `update_field` have NO dispatch case in the executor: every stored
// rule using one failed with `Unknown action type: notify` on every trigger (and the simulate short-
// circuit did not catch it either, because simulationDisposition only knows canonical types).
// toExecutorRule is the ONE transform every execution path shares (handleEvent / testRun / retry /
// resume / scheduler), so normalizing there repairs the stored rows without a data migration.
describe('F9 legacy action alias normalization (toExecutorRule)', () => {
  const legacyRow = (overrides: Record<string, unknown> = {}) => ({
    id: 'rule_legacy',
    sheet_id: 'sheet_1',
    name: 'Legacy notify',
    trigger_type: 'record.updated',
    trigger_config: {},
    action_type: 'notify',
    action_config: { message: 'Ping' },
    enabled: true,
    created_by: 'user_1',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    conditions: null,
    actions: null,
    execution_mode: null,
    ...overrides,
  })

  const ctx = (recordId = 'r1') => ({ recordId, data: { status: 'done' }, sheetId: 'sheet_1' })

  it('notify -> send_notification, message preserved, recipients default to an EMPTY list (never the creator)', () => {
    const exec = toExecutorRule(legacyRow() as never)
    expect(exec.actions).toHaveLength(1)
    expect(exec.actions[0].type).toBe('send_notification')
    expect(exec.actions[0].config.message).toBe('Ping')
    expect(exec.actions[0].config.userIds).toEqual([])
  })

  it('notify keeps recipients that were already stored (and drops blank entries)', () => {
    const exec = toExecutorRule(legacyRow({ action_config: { message: 'Ping', userIds: ['u1', '  ', 'u2'] } }) as never)
    expect(exec.actions[0].config.userIds).toEqual(['u1', 'u2'])
  })

  it('update_field -> update_record { fields: { [fieldId]: value } }', () => {
    const exec = toExecutorRule(legacyRow({ action_type: 'update_field', action_config: { fieldId: 'f1', value: 'v' } }) as never)
    expect(exec.actions[0].type).toBe('update_record')
    expect(exec.actions[0].config.fields).toEqual({ f1: 'v' })
  })

  it('update_field WITHOUT a fieldId is NOT converted - it keeps failing explicitly instead of guessing a target', () => {
    const exec = toExecutorRule(legacyRow({ action_type: 'update_field', action_config: { value: 'v' } }) as never)
    expect(exec.actions[0].type).toBe('update_field')
    expect(exec.actions[0].config.fields).toBeUndefined()
  })

  it('a legacy alias inside the v1 actions[] column is normalized too', () => {
    const exec = toExecutorRule(legacyRow({ actions: [{ type: 'notify', config: { message: 'Ping', userIds: ['u1'] } }] }) as never)
    expect(exec.actions[0].type).toBe('send_notification')
    expect(exec.actions[0].config.userIds).toEqual(['u1'])
  })

  it('canonical actions pass through untouched', () => {
    const exec = toExecutorRule(legacyRow({ action_type: 'update_record', action_config: { fields: { f1: 'v' } } }) as never)
    expect(exec.actions[0].type).toBe('update_record')
    expect(exec.actions[0].config).toEqual({ fields: { f1: 'v' } })
  })

  // Risk pin: normalization moves a legacy rule's action fingerprint onto the CANONICAL rule's
  // fingerprint (retry's RULE_CHANGED guard hashes toExecutorRule(rule).actions).
  it('a normalized legacy rule fingerprints identically to the equivalent canonical rule', () => {
    const legacy = toExecutorRule(legacyRow({ action_config: { message: 'Ping', userIds: ['u1'] } }) as never)
    const canonical = toExecutorRule(legacyRow({
      action_type: 'send_notification',
      action_config: { message: 'Ping', userIds: ['u1'] },
    }) as never)
    expect(deriveRuleActionSetFingerprint(legacy.actions).hash)
      .toBe(deriveRuleActionSetFingerprint(canonical.actions).hash)
  })

  it('REAL record.updated trigger: the legacy rule matches its trigger AND its step succeeds (not a simulated step)', async () => {
    const deps = createMockDeps()
    const emit = vi.spyOn(deps.eventBus, 'emit')
    const executor = new AutomationExecutor(deps)
    const exec = toExecutorRule(legacyRow({ action_config: { message: 'Ping', userIds: ['u1'] } }) as never)
    // the trigger half of the path: this rule really does fire on record.updated
    expect(matchesTrigger(exec.trigger, 'record.updated', { recordId: 'r1' })).toBe(true)
    const result = await executor.execute(exec as never, ctx())
    expect(result.status).toBe('success')
    expect(result.steps[0].actionType).toBe('send_notification')
    expect(result.steps[0].status).toBe('success')
    expect(result.steps[0].simulated).toBeUndefined() // live delivery, NOT the dry-run step
    expect(result.steps[0].error ?? '').not.toContain('Unknown action type')
    expect(emit).toHaveBeenCalledWith('automation.notification', expect.objectContaining({ userIds: ['u1'], message: 'Ping' }))

    // F9b: "the step succeeded" now MEANS a durable notification-centre row exists. The legacy emit
    // alone has no listener anywhere in the repo, so without this assertion the end-to-end claim is
    // "an event nobody consumes was raised".
    const insertCall = (deps.queryFn as unknown as ReturnType<typeof vi.fn>).mock.calls
      .find(([sql]) => typeof sql === 'string' && /INSERT INTO meta_record_subscription_notifications/i.test(sql))
    expect(insertCall, 'the rule path must write the durable notification row').toBeTruthy()
    const insertedRows = JSON.parse(String((insertCall?.[1] as unknown[])?.[0] ?? '[]')) as Array<Record<string, unknown>>
    expect(insertedRows).toHaveLength(1)
    expect(insertedRows[0]).toMatchObject({
      user_id: 'u1',
      event_type: 'notification.sent',
      message: 'Ping',
      sheet_id: 'sheet_1',
      record_id: 'r1',
    })
  })

  it('test run (simulate) of a legacy rule dry-runs instead of delivering', async () => {
    const deps = createMockDeps()
    const emit = vi.spyOn(deps.eventBus, 'emit')
    const executor = new AutomationExecutor(deps)
    const exec = toExecutorRule(legacyRow({ action_config: { message: 'Ping', userIds: ['u1'] } }) as never)
    const result = await executor.execute(exec as never, ctx(), undefined, undefined, 'simulate')
    expect(result.status).toBe('success')
    expect(result.steps[0].actionType).toBe('send_notification')
    expect(result.steps[0].simulated).toBe(true)
    expect(emit).not.toHaveBeenCalledWith('automation.notification', expect.anything())
  })

  it('no recipients -> explicit failure with an ACTIONABLE Chinese reason (never a silent default delivery)', async () => {
    const deps = createMockDeps()
    const emit = vi.spyOn(deps.eventBus, 'emit')
    const executor = new AutomationExecutor(deps)
    const exec = toExecutorRule(legacyRow() as never) // stored legacy config has no userIds at all
    const result = await executor.execute(exec as never, ctx())
    expect(result.status).toBe('failed')
    expect(result.steps[0].status).toBe('failed')
    expect(result.steps[0].error).not.toContain('Unknown action type')
    expect(result.steps[0].error).toContain('未配置通知接收人')
    expect(result.steps[0].error).toContain('NO_RECIPIENTS')
    expect(emit).not.toHaveBeenCalledWith('automation.notification', expect.anything())
  })

  it('a legacy update_field rule really writes the record (live update_record dispatch)', async () => {
    const deps = createMockDeps()
    const executor = new AutomationExecutor(deps)
    const exec = toExecutorRule(legacyRow({ action_type: 'update_field', action_config: { fieldId: 'f1', value: 'v' } }) as never)
    const result = await executor.execute(exec as never, ctx())
    expect(result.status).toBe('success')
    expect(result.steps[0].actionType).toBe('update_record')
    expect(result.steps[0].status).toBe('success')
    expect(deps.queryFn).toHaveBeenCalled()
  })
})
