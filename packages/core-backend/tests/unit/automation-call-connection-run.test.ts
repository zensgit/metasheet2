/**
 * iPaaS S3-a2 — running a `call_connection` step (ADR adr-ipaas-steps-s1-s4-20261116 §4.6–§4.8, §5.3, §5.6; guards
 * G2, G7, G9, G12, G14). Synthetic: a fake port that counts every call, a fake registry row, no database.
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionCallPort } from '../../src/core/connection-call-port'
import { Logger } from '../../src/core/logger'
import { continuesAfterFailure } from '../../src/multitable/automation-call-connection'
import { recheckCallConnectionStep, runCallConnectionStep, runningConnectionRunCount, withCallConnectionOutputs, type CallConnectionRunDeps } from '../../src/multitable/automation-call-connection-run'
import { AutomationExecutor, type AutomationDeps, type AutomationRule } from '../../src/multitable/automation-executor'
import { activeStepOutputExecutionCount, STEP_OUTPUT_REASON_CONTINUABLE, STEP_OUTPUT_REASON_OUTCOME } from '../../src/multitable/automation-step-outputs'
import { STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV } from '../../src/multitable/stock-preparation-manual-rows-gate'

const BRANCH_FLAG = 'INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED'
const CALL_FLAG = 'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED'
const LARGE_FLAG = 'INTEGRATION_AUTOMATION_LARGE_READS_ENABLED'
const SCHEDULE_FLAG = 'INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED'
const OUTPUTS_FLAG = 'AUTOMATION_STEP_OUTPUTS_ENABLED'
const TENANT = 'tenant_1'
const CREATOR = 'u_creator'
const SHEET = 'sheet_1'
type Config = Record<string, unknown>
type Row = Record<string, unknown>

const stamped = (extra: Config = {}): Config => ({
  operation: { kind: 'read_source_config', configId: 'cfg_list', workspaceId: 'ws_1', contentKey: 'content-1' },
  inputs: {},
  rowSource: 'adapter_records',
  connection: { systemId: 'sys_1' },
  output: { columns: ['code', 'qty'] },
  binding: { principalId: CREATOR, tenantId: TENANT },
  ...extra,
})
const described = (extra: Row = {}): Row => ({
  ok: true, systemId: 'sys_1', requiredKind: 'data-source:sql-readonly', workspaceId: 'ws_1', contentKey: 'content-1',
  mode: 'list_page', rowSource: 'adapter_records', requiredNamedInputs: [], columns: ['code', 'qty'], ...extra,
})
const answer = (rows: Row[], extra: Row = {}): Row => ({
  outcome: 'completed', reason: 'ok', capReached: false, complete: true, durationMs: 3, data: { columns: ['code', 'qty'], rows }, ...extra,
})
const refused = (reason: string, extra: Row = {}): Row => ({ reason, capReached: false, complete: false, durationMs: 1, ...extra })
const ONE = [{ code: 'A-1', qty: 2 }]
const many = (length = 1000, code = 'A') => Array.from({ length }, (_, qty) => ({ code, qty }))
const SHARE = { grantId: 'grant_1', ownerId: 'u_private_owner' }
const shared = stamped({ connection: { systemId: 'sys_1', grantId: SHARE.grantId } })

let reads: Array<Parameters<ConnectionCallPort['callRead']>[0]>
let descriptions: number
let describeAnswer: (input: Parameters<ConnectionCallPort['describeRead']>[0]) => unknown
let readAnswer: (input: Parameters<ConnectionCallPort['callRead']>[0]) => unknown
let authority: Awaited<ReturnType<CallConnectionRunDeps['readAuthority']>>
let registryRow: Row | null
let registryBroken: boolean

const port: ConnectionCallPort = {
  describeRead: async (input) => { descriptions += 1; return describeAnswer(input) },
  callRead: async (input) => { reads.push(input); return readAnswer(input) },
}
const query = async () => {
  if (registryBroken) throw new Error('down')
  return { rows: registryRow ? [registryRow] : [], rowCount: registryRow ? 1 : 0 }
}
const deps = (extra: Partial<CallConnectionRunDeps> = {}): CallConnectionRunDeps => ({
  port: () => port, query: query as never, readAuthority: async () => authority, checkOwner: async () => null, track: () => {}, ...extra,
})
const step = (config: Config = stamped(), extra: Partial<CallConnectionRunDeps> = {}, input: Row = {}) => runCallConnectionStep({
  config, executionId: 'axe_1', sheetId: SHEET, ruleCreatedBy: CREATOR, stepPath: '0', ...input,
}, deps(extra))

beforeEach(() => {
  for (const key of [CALL_FLAG, SCHEDULE_FLAG, OUTPUTS_FLAG, STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV]) vi.stubEnv(key, 'true')
  reads = []
  descriptions = 0
  describeAnswer = () => described()
  readAnswer = () => answer(ONE)
  authority = { ok: true, user: { id: CREATOR, permissions: ['integration:read'], roles: [], role: 'user', tenantId: TENANT } }
  registryRow = { sheet_id: SHEET, tenant_id: TENANT, project_no: 'P-1', status: 'active', object_id: 'obj_1' }
  registryBroken = false
})
afterEach(() => { vi.unstubAllEnvs() })

describe('shared reads', () => {
  it.each([
    ['revoked', shared, { ok: false, reason: 'system_unavailable' }, 'system_unavailable'],
    ['reopened', shared, described({ share: { ...SHARE, grantId: 'grant_2' } }), 'operation_changed'],
    ['now shared', stamped(), described({ share: SHARE }), 'operation_changed'],
    ['now owned', shared, described(), 'operation_changed'],
    ['malformed', stamped(), described({ share: { ownerId: SHARE.ownerId } }), 'source_error'],
  ] as const)('sends nothing when %s', async (_name, config, description, expected) => {
    describeAnswer = () => description
    const output = await step(config)
    expect([output.reason, reads.length]).toEqual([expected, 0])
  })

  it.each([undefined, null, 1, '', ' spaced', 'a\nb', 'x'.repeat(256)])('refuses invalid stored grant #%# before describing', async (grantId) => {
    const output = await step(stamped({ connection: { systemId: 'sys_1', grantId } }))
    expect([output.reason, descriptions, reads.length]).toEqual(['config_invalid', 0, 0])
  })

  it('opts in without sending a grant key on an unshared read', async () => {
    describeAnswer = ({ acceptShared }) => acceptShared ? described() : refused('system_unavailable')
    const output = await step()
    expect([output.reason, reads[0]?.acceptShared, Object.hasOwn(reads[0] ?? {}, 'grantId')]).toEqual(['ok', true, false])
  })

  it('checks the draft grant again before delivery', async () => {
    const input = { config: shared, executionId: 'axe_1', sheetId: SHEET, ruleCreatedBy: CREATOR, stepPath: '0', origin: 'steps_draft' as const }
    describeAnswer = ({ acceptShared }) => acceptShared ? described({ share: SHARE }) : refused('system_unavailable')
    const output = await runCallConnectionStep(input, deps())
    describeAnswer = () => described()
    const rechecked = await recheckCallConnectionStep(input, deps())
    expect([output.reason, reads[0]?.automation.origin, reads[0]?.acceptShared, reads[0]?.grantId, rechecked, reads.length])
      .toEqual(['ok', 'steps_draft', true, SHARE.grantId, 'operation_changed', 1])
  })
})

describe('one step', () => {
  it('reads as the creator and reports counts only', async () => {
    const output = await step()
    expect(output).toEqual({
      outcome: 'completed', reason: 'ok', operation: { kind: 'read_source_config', configId: 'cfg_list' },
      counts: { rows: 1, columns: 2, bytes: JSON.stringify(ONE).length }, capReached: false, complete: true, durationMs: expect.any(Number),
    })
    expect(reads).toHaveLength(1)
    expect(reads[0]).toMatchObject({
      operation: stamped().operation, inputs: {}, rowSource: 'adapter_records',
      automation: { executionId: 'axe_1', stepPath: '0', origin: 'schedule' },
      context: { user: { id: CREATOR, tenantId: TENANT }, authenticatedTenantId: TENANT, query: {}, params: {}, body: {} },
    })
  })

  const cases: Array<[string, string, () => { config?: Config; extra?: Partial<CallConnectionRunDeps>; input?: Row } | void]> = [
    ['the switch is off', 'skipped(action_disabled)', () => { vi.stubEnv(CALL_FLAG, 'TRUE') }],
    ['scheduled reads are off', 'skipped(schedule_disabled)', () => { vi.stubEnv(SCHEDULE_FLAG, 'TRUE') }],
    ['the step-output switch is off and the step names its output', 'skipped(action_disabled)', () => { vi.stubEnv(OUTPUTS_FLAG, ''); return { config: stamped({ stepKey: 'list' }) } }],
    ['the stored config lost its stamp', 'not_started(config_invalid)', () => ({ config: stamped({ binding: undefined }) })],
    ['branch steps are disabled', 'skipped(action_disabled)', () => { vi.stubEnv(BRANCH_FLAG, 'TRUE'); return { input: { stepPath: '0.branch.a.0' } } }],
    ['the step sits in a parallel branch', 'not_started(config_invalid)', () => ({ input: { stepPath: '0.parallel.a.0' } })],
    ['the step has no identity', 'not_started(config_invalid)', () => ({ input: { stepPath: undefined } })],
    ['a named output has nowhere to go', 'not_started(config_invalid)', () => ({ config: stamped({ stepKey: 'list' }) })],
    ['the binding names someone else than the creator', 'skipped(principal_unauthorized)', () => ({ input: { ruleCreatedBy: 'u_other' } })],
    ['the sheet is no longer registered', 'skipped(rule_sheet_unregistered)', () => { registryRow = null }],
    ['the sheet belongs to another tenant', 'skipped(rule_sheet_unregistered)', () => { registryRow = { ...registryRow, tenant_id: 'tenant_2' } }],
    ['the registry cannot be read', 'not_started(authority_unavailable)', () => { registryBroken = true }],
    ['no port is registered', 'not_started(port_inactive)', () => ({ extra: { port: () => undefined } })],
    ['the creator lost the right', 'skipped(principal_unauthorized)', () => { authority = { ok: false, reason: 'principal_unauthorized' } }],
    ['the rights cannot be read', 'not_started(authority_unavailable)', () => { authority = { ok: false, reason: 'authority_unavailable' } }],
    ['the read was retired', 'skipped(operation_not_approved)', () => { describeAnswer = () => ({ ok: false, reason: 'operation_not_approved' }) }],
    ['its content changed', 'skipped(operation_changed)', () => { describeAnswer = () => described({ contentKey: 'content-2' }) }],
    ['its columns changed', 'skipped(operation_changed)', () => { describeAnswer = () => described({ columns: ['code'] }) }],
    ['its connection changed', 'skipped(operation_changed)', () => { describeAnswer = () => described({ systemId: 'sys_2' }) }],
    ['its workspace changed', 'skipped(operation_changed)', () => { describeAnswer = () => described({ workspaceId: null }) }],
    ['its row source changed', 'skipped(operation_changed)', () => { describeAnswer = () => described({ rowSource: 'raw_containers' }) }],
    ['a reference has no store', 'not_started(input_unresolved)', () => ({ config: stamped({ inputs: { key: '{{steps.a.output.count}}' } }) })],
  ]
  it('a manual preview reads while scheduled reads are off', async () => {
    vi.stubEnv(SCHEDULE_FLAG, '')
    expect(await step(stamped(), {}, { origin: 'steps_preview' })).toMatchObject({ outcome: 'completed', reason: 'ok' })
    expect(reads).toHaveLength(1)
  })

  it.each(cases)('sends nothing when %s: %s', async (_name, expected, arrange) => {
    const { config, extra, input } = arrange() || {}
    const { outcome, reason, counts } = await step(config, extra, input)
    expect(`${outcome}(${reason})`).toBe(expected)
    expect(counts).toEqual({ rows: 0, columns: 0, bytes: 0 })
    expect(reads).toHaveLength(0)
  })

  it.each([
    ['the row limit was reached', 'row_cap_reached', () => answer(ONE, { capReached: true })],
    ['the source has more', 'source_incomplete', () => answer(ONE, { complete: false })],
    ['the source failed', 'source_error', () => refused('source_error', { errorClass: 'READ_SOURCE_PROBE_FAILED' })],
    ['the answer is malformed', 'source_error', () => 'rows'],
    ['the port throws', 'source_error', () => { throw new Error('SECRET-7') }],
    ['other columns come back', 'source_error', () => answer([], { data: { columns: ['code'], rows: [{ code: 'A' }] } })],
    ['a cell is not a scalar', 'output_not_scalar', () => answer([{ code: { a: 1 }, qty: 1 }])],
    ['more than 100 rows come back', 'output_too_large', () => answer(Array.from({ length: 101 }, () => ONE[0]))],
    ['more than 1 MiB comes back', 'output_too_large', () => answer([{ code: 'x'.repeat(1024 * 1024), qty: 1 }])],
    ['one cell alone is past 1 MiB', 'output_too_large', () => answer([{ code: 'x'.repeat(1024 * 1024 + 1), qty: 1 }])],
  ])('fails after sending when %s: %s', async (_name, reason, produce) => {
    readAnswer = produce
    const output = await step()
    expect(output).toMatchObject({ outcome: 'failed', reason, complete: false, counts: { rows: 0 } })
    expect(JSON.stringify(output)).not.toContain('SECRET')
    expect(reads).toHaveLength(1)
  })

  it('gives up at its time limit, hands the running call over, and drops the late answer', async () => {
    let release = (_value: unknown) => {}
    readAnswer = () => new Promise((resolve) => { release = resolve })
    const tracked: Array<Promise<unknown>> = []
    const output = await step(undefined, { timeoutMs: 20, track: (task) => { tracked.push(task) } })
    expect(output).toMatchObject({ outcome: 'failed', reason: 'timeout' })
    expect(tracked).toHaveLength(1)
    expect(reads[0].signal.aborted).toBe(true)
    await expect(reads[0].checkpoint()).rejects.toThrow()
    release(answer(ONE))
    await tracked[0]
  })

  it.each([
    ['the sheet check', { query: () => new Promise(() => {}) }],
    ['the authority check', { readAuthority: () => new Promise(() => {}) }],
  ])('the time limit covers %s', async (_name, extra) => {
    expect(await step(undefined, { timeoutMs: 20, ...extra } as never)).toMatchObject({ reason: 'timeout' })
    expect([descriptions, reads.length]).toEqual([0, 0])
  })

  it('an answer after the limit is late even if the timer could not fire', async () => {
    readAnswer = () => {
      const until = performance.now() + 40
      while (performance.now() < until) { /* the event loop is blocked */ }
      return answer(ONE)
    }
    expect(await step(undefined, { timeoutMs: 30 })).toMatchObject({ outcome: 'failed', reason: 'timeout' })
    expect(reads).toHaveLength(1)
  })

  describe('while another read of the connection is running', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }) })
    afterEach(() => { vi.useRealTimers() })
    const busyFor = (times: number) => { readAnswer = () => (reads.length <= times ? refused('busy') : answer(ONE)) }

    it('a scheduled step asks again every second, from the start, and reads once it is free', async () => {
      busyFor(2)
      const result = step()
      await vi.advanceTimersByTimeAsync(1_999)
      expect(reads).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(await result).toMatchObject({ reason: 'ok', counts: { rows: 1 } })
      expect([reads.length, descriptions]).toEqual([3, 3])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(reads).toHaveLength(3)
    })

    it('gives up as busy after 20 seconds, before the step runs out of time', async () => {
      busyFor(Infinity)
      const result = step()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(await result).toMatchObject({ reason: 'busy' })
      expect(reads).toHaveLength(21)
    })

    it.each([
      ['the creator lost the right', () => { authority = { ok: false, reason: 'principal_unauthorized' } }, 'principal_unauthorized'],
      ['the sheet is no longer registered', () => { registryRow = null }, 'rule_sheet_unregistered'],
      ['the approval was withdrawn', () => { describeAnswer = () => refused('operation_not_approved') }, 'operation_not_approved'],
      ['the switch was turned off', () => { vi.stubEnv(SCHEDULE_FLAG, '') }, 'schedule_disabled'],
    ] as const)('reads nothing once %s meanwhile', async (_name, meanwhile, reason) => {
      busyFor(1)
      const result = step()
      await vi.advanceTimersByTimeAsync(500)
      meanwhile()
      await vi.advanceTimersByTimeAsync(500)
      expect(await result).toMatchObject({ reason })
      expect(reads).toHaveLength(1)
    })

    it.each(['steps_preview', 'steps_draft'])('a person is told at once (%s)', async (origin) => {
      busyFor(1)
      expect(await step(undefined, {}, { origin })).toMatchObject({ reason: 'busy' })
      expect(reads).toHaveLength(1)
    })

    it('a shutdown ends the wait', async () => {
      busyFor(Infinity)
      const stopped = new AbortController()
      const result = step(undefined, { shutdownSignal: stopped.signal })
      await vi.advanceTimersByTimeAsync(500)
      stopped.abort()
      expect(await result).toMatchObject({ reason: 'shutdown' })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(reads).toHaveLength(1)
    })
  })

  it('leaves nothing attached to the service\'s shutdown signal', async () => {
    const { signal } = new AbortController()
    const [added, removed] = [vi.spyOn(signal, 'addEventListener'), vi.spyOn(signal, 'removeEventListener')]
    await step(undefined, { shutdownSignal: signal })
    expect(added).toHaveBeenCalledTimes(1)
    expect(removed.mock.calls.map(([, listener]) => listener)).toEqual(added.mock.calls.map(([, listener]) => listener))
  })

  it('a clock set back does not cost the step its result', async () => {
    let now = 1_000_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => { now -= 1000; return now })
    try { expect(await step()).toMatchObject({ reason: 'ok' }) } finally { clock.mockRestore() }
  })

  it('a shutdown stops it before and during the read', async () => {
    const stopped = new AbortController()
    readAnswer = () => { stopped.abort(); return new Promise(() => {}) }
    expect(await step(undefined, { shutdownSignal: stopped.signal })).toMatchObject({ reason: 'shutdown' })
    expect(reads).toHaveLength(1)
    descriptions = 0
    expect(await step(undefined, { shutdownSignal: stopped.signal })).toMatchObject({ reason: 'shutdown' })
    expect([descriptions, reads.length]).toEqual([0, 1])
  })
})

describe('a rule', () => {
  const action = (config: Config) => ({ type: 'call_connection', config })
  const click = { type: 'record_click', config: {} }
  const list = (extra: Config = {}) => action(stamped({ stepKey: 'list', ...extra }))
  const lookup = (key: string, extra: Config = {}) => action(stamped({ inputs: { key }, ...extra }))
  const executor = (extra: Partial<AutomationDeps> = {}) => new AutomationExecutor({
    eventBus: { emit: () => {}, publish: async () => {} } as never,
    queryFn: query as never,
    transaction: (async (work: (client: { query: typeof query }) => unknown) => work({ query })) as never,
    connectionCallPort: () => port,
    resolveIntegrationRunPrincipal: async () => authority,
    ...extra,
  } as AutomationDeps)
  const fire = async (actions: unknown[], mode: 'live' | 'simulate' = 'live', extra: Partial<AutomationDeps> = {}) => {
    const rule = { id: 'atr_1', sheetId: SHEET, createdBy: CREATOR, name: 'r', enabled: true, trigger: { type: 'schedule.cron', config: {} }, actions } as unknown as AutomationRule
    const execution = await executor(extra).execute(rule, { _triggeredBy: 'schedule' }, undefined, undefined, mode)
    return { execution, steps: execution.steps.map(({ status, error }) => (error ? `${status} ${error}` : status)) }
  }

  describe('bounded large reads', () => {
    beforeEach(() => { vi.stubEnv(LARGE_FLAG, 'true') })

    it.each([undefined, '', 'false', '1', 'TRUE', ' true', 'true '])('keeps the original request and limit for %j', async (value) => {
      vi.stubEnv(LARGE_FLAG, value)
      readAnswer = () => answer(many(99 + reads.length))
      expect((await fire([list(), action(stamped())])).steps).toEqual(['success', 'failed failed(output_too_large)'])
      for (const input of reads) expect(input).not.toHaveProperty('largeRead')
    })

    it('takes the switch once per execution, for named and unnamed steps alike', async () => {
      readAnswer = () => {
        vi.stubEnv(LARGE_FLAG, 'false')
        return answer(many())
      }
      expect((await fire([list(), action(stamped())])).steps).toEqual(['success', 'success'])
      expect(reads.map((read) => read.largeRead)).toEqual([true, true])
      readAnswer = () => {
        vi.stubEnv(LARGE_FLAG, 'true')
        return answer(ONE)
      }
      expect((await fire([action(stamped()), list()])).steps).toEqual(['success', 'success'])
      for (const input of reads.slice(2)) expect(input).not.toHaveProperty('largeRead')
    })

    it('uses the original limits outside a valid plan, including after an unnamed run throws', async () => {
      const first = action(stamped())
      await expect(withCallConnectionOutputs('axe_1', [first], async () => {
        await step()
        throw new Error('stopped')
      })).rejects.toThrow('stopped')
      expect(reads[0].largeRead).toBe(true)
      readAnswer = () => answer(many(101))
      expect((await step()).reason).toBe('output_too_large')
      for (const tail of [
        [list(), list()], [action({})], [lookup('{{steps.missing.output.count}}')], [lookup('{{row.missing}}')],
        [{ type: 'wait_for_callback' }], [list({ rowInput: { columns: { item: 'field' }, writeBack: { target: 'code' } } })],
      ]) {
        const output = await withCallConnectionOutputs('axe_1', [first, ...tail], () => step())
        expect(output.reason).toBe('output_too_large')
      }
      for (const input of reads.slice(1)) expect(input).not.toHaveProperty('largeRead')
    })

    it('never resolves first on a large result', async () => {
      readAnswer = () => answer(many())
      expect((await fire([list(), lookup('{{steps.list.output.first.code}}')])).steps).toEqual(['success', 'failed not_started(input_unresolved)'])
      expect(reads).toHaveLength(1)
    })

    it('counts unnamed reads in the 4 MiB budget too', async () => {
      readAnswer = () => answer(many(1000, 'a'.repeat(900)))
      const { steps } = await fire([list(), ...Array.from({ length: 4 }, () => action(stamped()))])
      expect(steps).toEqual(['success', 'success', 'success', 'success', 'failed failed(output_too_large)'])
    })
  })

  it('keeps the requester lock order and refuses a member without automation rights before describing', async () => {
    const locks: string[] = []
    const transaction: AutomationDeps['transaction'] = (work) => work({ query: async (sql) => {
      const table = /FROM (\w+) .*FOR SHARE$/.exec(sql)?.[1]
      if (table) locks.push(table)
      if (table === 'user_roles') return { rows: [{ role_id: 'reader' }] }
      if (table === 'users') return { rows: [{ id: CREATOR, is_active: true, activation_status: 'activated' }] }
      if (table === 'user_orgs') return { rows: [{ user_id: CREATOR, org_id: TENANT, is_active: true }] }
      return { rows: [] }
    } })
    const { steps } = await fire([action(shared)], 'live', { transaction, resolveIntegrationRunPrincipal: undefined })
    expect({ locks, steps, descriptions }).toEqual({
      locks: ['user_roles', 'role_permissions', 'user_permissions', 'users', 'user_orgs'],
      steps: ['failed skipped(principal_unauthorized)'], descriptions: 0,
    })
  })

  describe('the shared connection owner', () => {
    const user = { id: SHARE.ownerId, role: 'user', is_active: true, activation_status: 'activated' }
    const membership = { user_id: SHARE.ownerId, org_id: TENANT, is_active: true }
    const run = (users: Row[], memberships: Row[] | null) => {
      const events: unknown[] = []
      const transaction: AutomationDeps['transaction'] = async (work) => {
        const result = await work({ query: async (sql, params) => {
          events.push([sql, params])
          if (sql.includes('FROM users ')) return { rows: users }
          if (sql.includes('FROM user_orgs ')) {
            if (!memberships) throw new Error(SHARE.ownerId)
            return { rows: memberships }
          }
          return { rows: [] }
        } })
        events.push('commit')
        return result
      }
      describeAnswer = ({ acceptShared }) => {
        events.push('describe')
        return acceptShared ? described({ share: SHARE }) : refused('system_unavailable')
      }
      readAnswer = () => { events.push('read'); return answer(ONE) }
      return fire([action(shared)], 'live', { transaction }).then((result) => ({ ...result, events }))
    }

    it('needs no owner permissions and releases both locks before reading as the creator', async () => {
      const { steps, events } = await run([user], [membership])
      expect({ steps, events, read: reads[0] }).toMatchObject({
        steps: ['success'],
        events: [
          'describe',
          ['SET TRANSACTION ISOLATION LEVEL READ COMMITTED', undefined],
          [expect.stringMatching(/FROM users WHERE id = \$1 FOR SHARE$/), [SHARE.ownerId]],
          [expect.stringMatching(/FROM user_orgs WHERE user_id = \$1 AND org_id = \$2 AND NOT EXISTS \(SELECT 1 FROM org_isolation_rules .*user_home_org .*\) ORDER BY org_id FOR SHARE$/), [SHARE.ownerId, TENANT]],
          'commit', 'read',
        ],
        read: { acceptShared: true, grantId: SHARE.grantId, context: { user: { id: CREATOR } } },
      })
    })

    it.each([
      ['missing', [], []],
      ['inactive', [{ ...user, is_active: false }], [membership]],
      ['pending', [{ ...user, activation_status: 'pending_activation' }], [membership]],
      ['left', [user], []],
      ['inactive membership', [user], [{ ...membership, is_active: false }]],
      ['different tenant', [user], [{ ...membership, org_id: 'another' }]],
      ['duplicate membership', [user], [membership, membership]],
      ['query failed', [user], null],
    ] as Array<[string, Row[], Row[] | null]>)('sends nothing when %s', async (_name, users, memberships) => {
      const { steps } = await run(users, memberships)
      const expected = memberships ? 'skipped(principal_unauthorized)' : 'not_started(authority_unavailable)'
      expect([steps, reads.length]).toEqual([[`failed ${expected}`], 0])
    })

    it('omits owner metadata from the execution, errors, logs and call requests', async () => {
      const logs = (['debug', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(Logger.prototype, level))
      try {
        const success = await run([user], [membership])
        const failure = await run([user], null)
        const outputs = [success.execution, failure.execution, reads, logs.map((log) => log.mock.calls)]
        expect(inspect(outputs, { depth: null })).not.toMatch(/ownerId|u_private_owner/)
      } finally {
        for (const log of logs) log.mockRestore()
      }
    })
  })

  it('hands one step\'s value to the next, keeps it out of the record, and forgets it afterwards', async () => {
    readAnswer = () => answer([{ code: 'SENTINEL-1', qty: 7 }])
    const { execution, steps } = await fire([list(), lookup('{{steps.list.output.first.code}}'), lookup('{{steps.list.output.count}}'), click])
    expect(steps).toEqual(['success', 'success', 'success', 'success'])
    expect(reads.map(({ inputs }) => inputs.key)).toEqual([undefined, 'SENTINEL-1', 1])
    expect(reads.map(({ automation }) => automation.stepPath)).toEqual(['0', '1', '2'])
    expect(JSON.stringify(execution)).not.toContain('SENTINEL')
    expect(activeStepOutputExecutionCount()).toBe(0)
  })

  it.each([
    ['no row', '{{steps.list.output.first.code}}', []],
    ['two rows', '{{steps.list.output.first.code}}', [...ONE, ...ONE]],
    ['an empty cell', '{{steps.list.output.first.code}}', [{ code: null, qty: 1 }]],
    ['a blank cell', '{{steps.list.output.first.code}}', [{ code: ' ', qty: 1 }]],
  ])('does not look up with %s', async (_name, key, rows) => {
    readAnswer = () => answer(rows as Row[])
    expect((await fire([list(), lookup(key), click])).steps).toEqual(['success', 'failed not_started(input_unresolved)', 'skipped'])
    expect(reads).toHaveLength(1)
  })

  it.each([
    ['a later step', [lookup('{{steps.list.output.first.code}}'), list()], 'not_started(input_unresolved)'],
    ['a step that does not exist', [lookup('{{steps.gone.output.count}}'), list()], 'not_started(input_unresolved)'],
    ['itself', [list({ inputs: { key: '{{steps.list.output.count}}' } })], 'not_started(input_unresolved)'],
    ['a column it does not have', [lookup('{{steps.list.output.first.price}}'), list()], 'not_started(input_unresolved)'],
  ])('a stored rule that skipped the save gate cannot use %s', async (_name, actions, error) => {
    expect((await fire(actions)).steps[0]).toBe(`failed ${error}`)
    expect(reads).toHaveLength(0)
  })

  it('an incomplete read publishes nothing and stops the rule', async () => {
    readAnswer = () => answer(ONE, { capReached: true })
    expect((await fire([list(), lookup('{{steps.list.output.count}}'), click])).steps).toEqual(['failed failed(row_cap_reached)', 'skipped', 'skipped'])
    expect(reads).toHaveLength(1)
  })

  describe('that keeps reading after a failure', () => {
    const ON_ERROR = 'INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED'
    const keepOn = (config: Config = {}) => action(stamped({ onError: 'continue', ...config }))
    const shaped = (extra: Config = {}) => ({ type: 'transform_records', config: { stepKey: 'shaped', source: { fromStep: 'list' }, mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'code', targetField: 'c' }] }, output: { columns: ['c'] }, ...extra } })
    const failFirst = (reason = 'source_error') => { readAnswer = () => (reads.length === 1 ? refused(reason) : answer(ONE)) }
    beforeEach(() => { vi.stubEnv(ON_ERROR, 'true') })

    it('runs the later reads, but no other action, and still fails', async () => {
      failFirst()
      const http = vi.fn()
      const { execution, steps } = await fire([
        keepOn(), click, { type: 'send_webhook', config: { url: 'https://hook.example.test' } }, action(stamped()),
        { type: 'update_record', config: { fields: { f: 1 } } }, { type: 'send_notification', config: { userIds: ['u'], message: 'm' } },
      ], 'live', { fetchFn: http as never })
      expect(steps).toEqual(['failed failed(source_error)', 'skipped', 'skipped', 'success', 'skipped', 'skipped'])
      expect([execution.status, execution.error]).toEqual(['failed', 'failed(source_error)'])
      expect(reads).toHaveLength(2)
      expect(http).not.toHaveBeenCalled()
    })

    it('a step that needed the failed one fails too, and stops the rule unless it says otherwise', async () => {
      failFirst()
      const needs = '{{steps.list.output.count}}'
      expect((await fire([list({ onError: 'continue' }), lookup(needs), action(stamped())])).steps)
        .toEqual(['failed failed(source_error)', 'failed not_started(input_unresolved)', 'skipped'])
      reads = []
      expect((await fire([list({ onError: 'continue' }), lookup(needs, { onError: 'continue' }), shaped({ onError: 'continue' }), action(stamped())])).steps)
        .toEqual(['failed failed(source_error)', 'failed not_started(input_unresolved)', 'failed not_started(input_unresolved)', 'success'])
    })

    it.each(Object.entries(STEP_OUTPUT_REASON_CONTINUABLE).filter(([reason]) => reason !== 'ok'))('%s: goes on is %s', async (reason, goesOn) => {
      expect(continuesAfterFailure(keepOn(), reason)).toBe(goesOn)
      expect(continuesAfterFailure(action(stamped()), reason)).toBe(false)
      expect(continuesAfterFailure({ type: 'send_webhook', config: { onError: 'continue' } }, reason)).toBe(false)
    })

    it.each(['redirect_refused', 'operation_changed', 'shutdown'])('%s stops the rule all the same', async (reason) => {
      failFirst(reason)
      expect((await fire([keepOn(), action(stamped())])).steps[1]).toBe('skipped')
      expect(reads).toHaveLength(1)
    })

    it('goes on for exactly these reasons', () => {
      expect(Object.keys(STEP_OUTPUT_REASON_CONTINUABLE).filter((reason) => continuesAfterFailure(keepOn(), reason)).sort()).toEqual([
        'input_unresolved', 'output_not_scalar', 'output_too_large', 'row_cap_reached', 'source_error', 'source_incomplete', 'timeout', 'transform_failed',
      ])
    })

    it('a conversion that breaks lets the next read run', async () => {
      const broken = { loadTransformRecord: async () => { throw new Error('gone') } } as Partial<AutomationDeps>
      expect((await fire([list(), shaped({ onError: 'continue' }), action(stamped())], 'live', broken)).steps)
        .toEqual(['success', 'failed failed(transform_failed)', 'success'])
    })

    it('a rule that keeps a job per action records the skipped ones as skipped', async () => {
      failFirst()
      const jobs: string[] = []
      const lifecycle = {
        onStart: async () => {},
        onSettled: async (index: number, _action: unknown, result: { status: string }) => { jobs.push(`${index} ${result.status}`) },
        onSkipped: async (index: number) => { jobs.push(`${index} skipped`) },
      }
      const branch = { type: 'condition_branch', config: { branches: [], defaultBranch: { key: 'd', actions: [click] } } }
      const rule = { id: 'atr_1', sheetId: SHEET, createdBy: CREATOR, name: 'r', enabled: true, executionMode: 'workflow_job_v1', trigger: { type: 'schedule.cron', config: {} }, actions: [keepOn(), branch, click, action(stamped())] } as unknown as AutomationRule
      const execution = await executor().execute(rule, { _triggeredBy: 'schedule' }, (() => lifecycle) as never)
      expect(jobs).toEqual(['0 failed', '1 skipped', '2 skipped', '3 success'])
      expect(execution.status).toBe('failed')
    })

    it('every reason is sorted, and a reason nobody knows stops the rule', () => {
      expect(Object.keys(STEP_OUTPUT_REASON_CONTINUABLE).sort()).toEqual(Object.keys(STEP_OUTPUT_REASON_OUTCOME).sort())
      for (const reason of ['toString', 'new_reason', undefined, 1]) expect(continuesAfterFailure(keepOn(), reason)).toBe(false)
    })

    it.each([['false', 'continue'], ['TRUE', 'continue'], ['true', 'stop'], ['true', undefined]])('switch %j and onError %j: the rule stops', async (value, onError) => {
      vi.stubEnv(ON_ERROR, value)
      failFirst()
      expect((await fire([action(stamped(onError ? { onError } : {})), action(stamped())])).steps).toEqual(['failed failed(source_error)', 'skipped'])
    })
  })

  describe('reads and conversions in a workflow branch', () => {
    const branch = (actions: unknown[], fallback: unknown[] = []) => ({
      type: 'condition_branch', config: {
        branches: [{ key: 'yes', conditions: { conjunction: 'AND', conditions: [{ fieldId: 'fld_1', operator: 'is_empty' }] }, actions }],
        defaultBranch: { key: 'other', actions: fallback },
      },
    })
    const turn = (extra: Config = {}) => ({
      type: 'transform_records', config: {
        stepKey: 'clean', source: { fromStep: 'local' }, output: { columns: ['n'] },
        mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'code', targetField: 'n' }] },
        ...extra,
      },
    })
    const workflow = (actions: unknown[]) => ({
      id: 'atr_1', sheetId: SHEET, createdBy: CREATOR, name: 'r', enabled: true, executionMode: 'workflow_job_v1',
      trigger: { type: 'schedule.cron', config: {} }, actions,
    } as AutomationRule)
    const run = async (actions: unknown[], extra: Partial<AutomationDeps> = {}) => {
      const jobs: string[] = []
      const results: unknown[] = []
      const lifecycle = {
        onStart: async () => {},
        onSettled: async (index: number, _action: unknown, result: { status: string }, meta?: { stepKey?: string }) => {
          jobs.push(`${meta?.stepKey ?? index} ${result.status}`)
          results.push(result)
        },
        onSkipped: async (index: number, _action: unknown, meta?: { stepKey?: string }) => { jobs.push(`${meta?.stepKey ?? index} skipped`) },
      }
      const execution = await executor(extra).execute(workflow(actions), { _triggeredBy: 'schedule' }, (() => lifecycle) as never)
      return { execution, jobs, results }
    }
    beforeEach(() => {
      vi.stubEnv(BRANCH_FLAG, 'true')
      vi.stubEnv('INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED', 'true')
    })

    it('uses distinct paths, skips the alternative, and scopes both kinds of inputs without logging values', async () => {
      readAnswer = () => answer([{ code: 'SENTINEL-E3', qty: 17 }])
      const inner = [lookup('{{steps.list.output.first.code}}', { stepKey: 'local' }), turn(), lookup('{{steps.clean.output.first.n}}')]
      const result = await run([list(), branch(inner, [action(stamped())]), lookup('{{steps.list.output.count}}')])
      expect(result.execution.status).toBe('success')
      expect(result.jobs).toEqual(['0 success', '1.branch.yes.0 success', '1.branch.yes.1 success', '1.branch.yes.2 success', '1 success', '2 success'])
      expect(reads.map(({ automation, inputs }) => [automation.stepPath, inputs.key])).toEqual([
        ['0', undefined], ['1.branch.yes.0', 'SENTINEL-E3'], ['1.branch.yes.2', 'SENTINEL-E3'], ['2', 1],
      ])
      expect(descriptions).toBe(4)
      expect(JSON.stringify(result)).not.toContain('SENTINEL')
      expect([activeStepOutputExecutionCount(), runningConnectionRunCount()]).toEqual([0, 0])
    })

    it('maps the ordinal of a subsequent branch condition and runs just the default branch', async () => {
      vi.stubEnv('INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED', 'true')
      const second = branch([action(stamped())], [lookup('{{steps.list.output.count}}')])
      second.config.branches[0].conditions.conditions = [{ fieldId: 'steps.list.output.count', operator: 'is_empty' }]
      const result = await run([branch([action(stamped())]), list(), second])
      expect(result.execution.status).toBe('success')
      expect(reads.map(({ automation }) => automation.stepPath)).toEqual(['0.branch.yes.0', '1', '2.branch.other.0'])
    })

    it.each([undefined, 'TRUE', ' true', 'false'])('no request with the branch switch %s', async (value) => {
      vi.stubEnv(BRANCH_FLAG, value)
      for (const actions of [[branch([action(stamped())])], [list(), branch([turn({ source: { fromStep: 'list' } })])]]) {
        const { execution } = await run(actions)
        expect(execution.error).toBe('skipped(action_disabled)')
      }
      expect([descriptions, reads.length]).toEqual([0, 0])
    })

    it('does not start a mixed-tenant or invisible-source plan even when the first read is unnamed', async () => {
      const other = action(stamped({ binding: { principalId: CREATOR, tenantId: 'tenant_other' } }))
      for (const actions of [[action(stamped()), branch([other])], [branch([list()], [lookup('{{steps.list.output.count}}')])]]) {
        expect((await run(actions)).execution.status).toBe('failed')
        expect([descriptions, reads.length]).toEqual([0, 0])
      }
    })

    it.each([
      ['source_error', undefined, false],
      ['source_error', 'continue', true],
      ['principal_unauthorized', 'continue', false],
      ['redirect_refused', 'continue', false],
    ] as Array<[string, string | undefined, boolean]>)('after %s with %s only permitted local reads continue', async (reason, onError, goesOn) => {
      readAnswer = () => reads.length === 1 ? refused(reason) : answer(ONE)
      const send = { type: 'send_webhook', config: {} }
      const result = await run([branch([action(stamped({ onError })), send, action(stamped()), click]), action(stamped()), click])
      expect(result.execution.status).toBe('failed')
      expect(result.jobs).toEqual([
        '0.branch.yes.0 failed', '0.branch.yes.1 skipped', `0.branch.yes.2 ${goesOn ? 'success' : 'skipped'}`, '0.branch.yes.3 skipped',
        '0 failed', '1 skipped', '2 skipped',
      ])
      expect(reads).toHaveLength(goesOn ? 2 : 1)
    })

    it('continues past a failed conversion and an unpublished input, never sends or exposes the engine error', async () => {
      const keep = { onError: 'continue' }
      const result = await run([
        branch([list({ stepKey: 'local' }), turn(keep), lookup('{{steps.clean.output.count}}', keep), click, action(stamped())]), click,
      ], { loadTransformRecord: async () => { throw new Error('SENTINEL-BAD-ROW') } })
      expect(result.execution.error).toBe('failed(transform_failed)')
      expect(result.jobs).toEqual(['0.branch.yes.0 success', '0.branch.yes.1 failed', '0.branch.yes.2 failed', '0.branch.yes.3 skipped', '0.branch.yes.4 success', '0 failed', '1 skipped'])
      expect(reads.map(({ automation }) => automation.stepPath)).toEqual(['0.branch.yes.0', '0.branch.yes.4'])
      // The branch's own log entry says how each step ended; only reads and conversions bring their reason and counts.
      const { branchSteps } = result.execution.steps[0].output as { branchSteps: Array<{ actionType: string; status: string; output?: { reason?: string } }> }
      expect(branchSteps.map(({ actionType, status, output }) => [actionType, status, output?.reason])).toEqual([
        ['call_connection', 'success', 'ok'],
        ['transform_records', 'failed', 'transform_failed'],
        ['call_connection', 'failed', 'input_unresolved'],
        [click.type, 'skipped', undefined],
        ['call_connection', 'success', 'ok'],
      ])
      expect(branchSteps[0].output).toMatchObject({ outcome: 'completed', counts: { rows: 1, columns: 2 } })
      expect(JSON.stringify(result)).not.toContain('SENTINEL')
    })

    it('the branch entry leaves out what another kind of step put out', async () => {
      const settled: Config[] = []
      const lifecycle = { onStart: async () => {}, onSkipped: async () => {}, onSettled: async (_index: number, _action: unknown, result: Config) => { settled.push(result) } }
      const execution = await executor().execute(
        workflow([branch([action(stamped()), { type: 'send_webhook', config: { url: 'https://example.com/SENTINEL' } }])]),
        { _triggeredBy: 'manual_test' }, (() => lifecycle) as never, undefined, 'simulate',
      )
      const { branchSteps } = execution.steps[0].output as { branchSteps: Array<Record<string, unknown>> }
      expect(settled[1].output, 'the step itself does put something out').toBeTruthy()
      expect(branchSteps[1]).toEqual({ actionType: 'send_webhook', status: 'success' })
      expect(Object.keys(branchSteps[0])).toEqual(['actionType', 'status', 'output'])
    })

    it('on top-level resume even an independent read ahead of the branch cannot send', async () => {
      const rule = workflow([{ type: 'wait_for_callback', config: {} }, action(stamped({ onError: 'continue' })), branch([list()])])
      const execution = await executor().continueExecution(
        { id: 'axe_1', steps: [] } as never, rule, { executionId: 'axe_1', sheetId: SHEET, ruleCreatedBy: CREATOR } as never, 0,
      )
      expect(execution.steps).toMatchObject([{ status: 'success' }, { status: 'failed', error: 'not_started(input_unresolved)' }, { status: 'skipped' }])
      expect([descriptions, reads.length]).toEqual([0, 0])
    })

    it.each(['call_connection', 'transform_records', 'unnamed', 'outer tail'])('on branch resume a %s cannot rebuild the lost input by reading again', async (type) => {
      const child = type === 'transform_records' ? turn() : type === 'unnamed' ? action(stamped()) : lookup('{{steps.local.output.count}}')
      const tail = type === 'outer tail' ? [] : [child, action(stamped())]
      const rule = workflow([branch([list({ stepKey: 'local' }), { type: 'wait_for_callback', config: {} }, ...tail]), action(stamped()), click])
      const execution = await executor().continueBranchExecution(
        { id: 'axe_1', steps: [] } as never, rule,
        { executionId: 'axe_1', sheetId: SHEET, ruleCreatedBy: CREATOR, dispatchMode: 'live' } as never,
        { parentStepIndex: 0, branchKey: 'yes', branchActionIndex: 1, stepKey: '0.branch.yes.1', branchJobId: 'wait', parentJobId: 'parent' } as never,
        { onStart: async () => {}, onSettled: async () => {}, onSkipped: async () => {} } as never,
      )
      const failed = { status: 'failed', error: 'not_started(input_unresolved)' }
      expect(execution.steps).toMatchObject(type === 'outer tail'
        ? [{ status: 'success' }, failed, { status: 'skipped' }]
        : [failed, { status: 'skipped' }, { status: 'skipped' }])
      expect([descriptions, reads.length]).toEqual([0, 0])
    })
  })

  describe('with a branch that asks what a step read', () => {
    const CONDITIONS = 'INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED'
    const COUNT = 'steps.list.output.count'
    const CODE = 'steps.list.output.first.code'
    const when = (key: string, fieldId: string, operator: string, value?: unknown) => ({ key, conditions: { conjunction: 'AND', conditions: [{ fieldId, operator, ...(value !== undefined ? { value } : {}) }] }, actions: [click] })
    const branch = (branches: unknown[], defaultBranch: unknown = { key: 'otherwise', actions: [click] }) => ({ type: 'condition_branch', config: { branches, defaultBranch } })
    const decide = async (actions: unknown[]) => {
      const done: string[] = []
      const lifecycle = {
        onStart: async () => {},
        onSettled: async (_index: number, _action: unknown, result: { status: string }, meta?: { stepKey?: string }) => { done.push(`${meta?.stepKey ?? 'top'} ${result.status}`) },
        onSkipped: async () => {},
      }
      const rule = { id: 'atr_1', sheetId: SHEET, createdBy: CREATOR, name: 'r', enabled: true, executionMode: 'workflow_job_v1', trigger: { type: 'schedule.cron', config: {} }, actions } as unknown as AutomationRule
      const execution = await executor().execute(rule, { _triggeredBy: 'schedule' }, (() => lifecycle) as never)
      const step = execution.steps.find(({ actionType }) => actionType === 'condition_branch')!
      return { execution, step, inBranch: done.filter((line) => line.includes('.branch.')), key: (step.output as { selectedBranchKey?: string } | undefined)?.selectedBranchKey, error: step.error }
    }
    beforeEach(() => { vi.stubEnv(CONDITIONS, 'true') })

    it('chooses a branch by the full count of a large read', async () => {
      vi.stubEnv(LARGE_FLAG, 'true')
      readAnswer = () => answer(many())
      const result = await decide([list(), branch([when('full', COUNT, 'equals', 1000)])])
      expect(result.inBranch).toEqual(['1.branch.full.0 success'])
    })

    it.each([
      ['two rows', [...ONE, ...ONE], when('many', COUNT, 'greater_than', 1), 'many'],
      ['two rows, against text', [...ONE, ...ONE], when('two', COUNT, 'equals', '2'), 'two'],
      ['one row', ONE, when('many', COUNT, 'greater_than', 1), 'otherwise'],
      ['no row', [], when('none', COUNT, 'equals', 0), 'none'],
      ['the only row\'s text', ONE, when('a', CODE, 'equals', 'A-1'), 'a'],
      ['a number, compared as text', [{ code: 7, qty: 1 }], when('seven', CODE, 'equals', '7'), 'seven'],
      ['an empty cell of the only row', [{ code: null, qty: 1 }], when('blank', CODE, 'is_empty'), 'blank'],
    ])('goes the way %s says', async (_name, rows, asked, key) => {
      readAnswer = () => answer(rows as Row[])
      const result = await decide([list(), branch([asked])])
      expect(result.step.output).toEqual({ selectedBranchKey: key, matched: key !== 'otherwise' })
      expect(result.inBranch).toEqual([`1.branch.${key}.0 success`])
    })

    it.each([
      ['the read failed', () => refused('source_error'), 'is_empty', COUNT],
      ['there is no row', () => answer([]), 'is_empty', CODE],
      ['there are two rows', () => answer([...ONE, ...ONE]), 'equals', CODE],
    ])('decides nothing when %s', async (_name, next, operator, fieldId) => {
      readAnswer = next
      const result = await decide([list(), branch([when('x', fieldId, operator, 'A-1')])])
      expect(result.inBranch).toEqual([])
      expect(result.execution.status).toBe('failed')
      // A failed read stops the rule before the branch; a value that is not there fails the branch itself.
      expect([result.step.status, result.error]).toEqual(_name === 'the read failed' ? ['skipped', undefined] : ['failed', 'not_started(input_unresolved)'])
    })

    it('needs every value, also that of a branch it would not have come to', async () => {
      readAnswer = () => answer([...ONE, ...ONE])
      const result = await decide([list(), branch([when('many', COUNT, 'greater_than', 1), when('a', CODE, 'equals', 'A-1')])])
      expect([result.error, result.inBranch]).toEqual(['not_started(input_unresolved)', []])
    })

    it('finds one inside a nested group', async () => {
      readAnswer = () => answer([])
      const nested = { key: 'x', actions: [click], conditions: { conjunction: 'OR', conditions: [{ conjunction: 'AND', conditions: [{ fieldId: CODE, operator: 'is_empty' }] }] } }
      expect((await decide([list(), branch([nested])])).error).toBe('not_started(input_unresolved)')
    })

    it.each(['steps.gone.output.count', 'steps.list.output.first.price', 'steps.list.count', ' steps.list.output.count'])('a stored %j that skipped the save gate decides nothing', async (fieldId) => {
      const result = await decide([list(), branch([when('x', fieldId, 'is_empty')])])
      expect([result.execution.status, result.inBranch]).toEqual(['failed', []])
      expect(reads, 'the plan is refused before anything is sent').toHaveLength(0)
    })

    it('a field of the sheet with such an id stays a field', async () => {
      vi.stubEnv(CONDITIONS, '')
      const rule = { id: 'atr_1', sheetId: SHEET, createdBy: CREATOR, name: 'r', enabled: true, executionMode: 'workflow_job_v1', trigger: { type: 'record.created', config: {} }, actions: [branch([when('x', 'steps.status.flag', 'equals', 1)])] } as unknown as AutomationRule
      const quiet = { onStart: async () => {}, onSettled: async () => {}, onSkipped: async () => {} }
      const run = await executor({ loadConditionFields: async () => [{ id: 'steps.status.flag', type: 'number' }] } as Partial<AutomationDeps>)
        .execute(rule, { recordId: 'rec_1', data: { 'steps.status.flag': 1 } }, (() => quiet) as never)
      expect(run.steps[0].output).toMatchObject({ selectedBranchKey: 'x' })
    })

    it('nor does one in a rule that reads nothing', async () => {
      for (const fieldId of [COUNT, 'steps.list.count']) {
        const result = await decide([branch([when('x', fieldId, 'is_empty')])])
        expect([result.error, result.inBranch], fieldId).toEqual(['not_started(input_unresolved)', []])
      }
    })

    it.each(['', 'TRUE', '1'])('fails while its switch is %j, before anything is read', async (value) => {
      vi.stubEnv(CONDITIONS, value)
      const result = await decide([list(), branch([when('x', COUNT, 'greater_than', 0)])])
      // The rule could not finish, so the read in front of the branch is not made on every fire either.
      expect(result.execution.steps.map(({ status, error }) => error ?? status)).toEqual(['skipped(action_disabled)', 'skipped'])
      expect([result.execution.status, result.key, result.inBranch, reads]).toEqual(['failed', undefined, [], []])
    })

    it('with the switch off a branch in a rule that reads nothing still fails by itself', async () => {
      vi.stubEnv(CONDITIONS, '')
      const result = await decide([branch([when('x', COUNT, 'greater_than', 0)])])
      expect([result.error, result.inBranch]).toEqual(['skipped(action_disabled)', []])
    })

    it('records which way it went, and no value', async () => {
      readAnswer = () => answer([{ code: 'SENTINEL-1', qty: 7 }])
      const { execution, step } = await decide([list(), branch([when('a', CODE, 'is_not_empty')])])
      expect(step.output).toEqual({ selectedBranchKey: 'a', matched: true })
      expect(JSON.stringify(execution)).not.toContain('SENTINEL')
    })

    it('a branch that asks about no step decides as before, whatever the switch says', async () => {
      vi.stubEnv(CONDITIONS, '')
      expect((await decide([list(), branch([when('x', 'fld_1', 'is_empty')])])).key).toBe('x')
      expect((await decide([list(), branch([when('x', 'fld_1', 'equals', 'v')])])).key).toBe('otherwise')
    })
  })

  it('every refusal stops what follows, switch off included', async () => {
    vi.stubEnv(CALL_FLAG, 'false')
    expect((await fire([action(stamped()), click])).steps).toEqual(['failed skipped(action_disabled)', 'skipped'])
    expect([descriptions, reads.length]).toEqual([0, 0])
  })

  it('without a transaction or a port nothing is asked', async () => {
    expect((await fire([action(stamped())], 'live', { transaction: undefined })).steps).toEqual(['failed not_started(authority_unavailable)'])
    expect((await fire([action(stamped())], 'live', { connectionCallPort: undefined })).steps).toEqual(['failed not_started(port_inactive)'])
    expect(descriptions).toBe(0)
  })

  it('a simulation names the operation and the open references and never reaches the port', async () => {
    const { execution } = await fire([list(), lookup('{{steps.list.output.count}}')], 'simulate')
    expect(execution.steps[1]).toMatchObject({
      status: 'success', simulated: true,
      output: {
        dryRun: true, dispatched: false,
        plan: { operation: { kind: 'read_source_config', configId: 'cfg_list' }, inputs: ['key'], unresolvedReferences: ['{{steps.list.output.count}}'] },
      },
    })
    expect([descriptions, reads.length]).toEqual([0, 0])
  })

  describe('with a transform', () => {
    const shape = (fieldMappings: unknown[], extra: Config = {}) => ({
      type: 'transform_records',
      config: {
        stepKey: 'shaped', source: { fromStep: 'list' }, mapping: { dialect: 'field_mappings_v1', fieldMappings },
        output: { columns: fieldMappings.map((entry) => (entry as { targetField: string }).targetField) }, ...extra,
      },
    })
    const number = shape([{ sourceField: 'code', targetField: 'n', transform: [{ fn: 'toNumber' }] }])

    it('refuses excessive date conversion work on 1,000 rows before loading the engine', async () => {
      vi.stubEnv(LARGE_FLAG, 'true')
      readAnswer = () => answer(many(1000, '2026-01-01'))
      const dates = shape(Array.from({ length: 17 }, (_, i) => ({ sourceField: 'code', targetField: `d${i}`, transform: [{ fn: 'toDate' }] })))
      const loadTransformRecord = vi.fn(async () => { throw new Error('unexpected conversion') })
      expect((await fire([list(), dates], 'live', { loadTransformRecord })).steps).toEqual(['success', 'failed failed(output_too_large)'])
      expect(loadTransformRecord).not.toHaveBeenCalled()
    })

    it('turns the rows and hands them on, with counts only in the record', async () => {
      readAnswer = () => answer([{ code: 'SENTINEL-1 ', qty: 7 }])
      const { execution, steps } = await fire([list(), shape([{ sourceField: 'code', targetField: 'clean', transform: [{ fn: 'trim' }, { fn: 'lower' }] }]), lookup('{{steps.shaped.output.first.clean}}')])
      expect(steps).toEqual(['success', 'success', 'success'])
      expect(reads[1].inputs.key).toBe('sentinel-1')
      expect(execution.steps[1].output).toEqual({
        outcome: 'completed', reason: 'ok', counts: { rows: 1, columns: 1, bytes: JSON.stringify([{ clean: 'sentinel-1' }]).length },
        capReached: false, complete: true, durationMs: expect.any(Number),
      })
      expect(JSON.stringify(execution)).not.toMatch(/sentinel/i)
    })

    it('one bad row stops the rule; neither its value nor the engine\'s text is recorded', async () => {
      readAnswer = () => answer([{ code: '1', qty: 1 }, { code: 'SENTINEL-2', qty: 1 }])
      const { execution, steps } = await fire([list(), number, lookup('{{steps.shaped.output.count}}')])
      expect(steps).toEqual(['success', 'failed failed(transform_failed)', 'skipped'])
      expect(reads).toHaveLength(1)
      expect(JSON.stringify(execution)).not.toMatch(/SENTINEL|toNumber failed/)
    })

    it('an engine that throws or cannot be loaded is the same refusal', async () => {
      // A row the real engine converts, so that only the replaced engine can fail it.
      readAnswer = () => answer([{ code: '1', qty: 1 }])
      expect((await fire([list(), number])).steps[1]).toBe('success')
      for (const loadTransformRecord of [async () => () => { throw new Error('SENTINEL') }, async () => { throw new Error('SENTINEL') }]) {
        const { execution, steps } = await fire([list(), number], 'live', { loadTransformRecord: loadTransformRecord as never })
        expect(steps[1]).toBe('failed failed(transform_failed)')
        expect(JSON.stringify(execution)).not.toContain('SENTINEL')
      }
    })

    it('work that would grow far past the limit is refused before the engine starts', async () => {
      readAnswer = () => answer([{ code: 'x'.repeat(100 * 1024), qty: 1 }])
      const engine = vi.fn()
      const grown = shape([{ targetField: 'a', transform: [{ fn: 'concat', args: { fields: Array(200).fill('code') } }] }])
      expect((await fire([list(), grown], 'live', { loadTransformRecord: (async () => engine) as never })).steps[1]).toBe('failed failed(output_too_large)')
      expect(engine).not.toHaveBeenCalled()
    })

    it('its output has the same size limit as a read', async () => {
      readAnswer = () => answer([{ code: 'x'.repeat(700 * 1024), qty: 1 }])
      const twice = shape([{ sourceField: 'code', targetField: 'a' }, { sourceField: 'code', targetField: 'b' }])
      expect((await fire([list(), twice])).steps[1]).toBe('failed failed(output_too_large)')
    })

    it.each([
      ['a column the source lacks', [list(), shape([{ sourceField: 'price', targetField: 'p' }])], 'not_started(config_invalid)'],
      ['no stamped columns', [list(), shape([{ sourceField: 'code', targetField: 'c' }], { output: undefined })], 'not_started(config_invalid)'],
      ['a source that does not exist', [list(), shape([{ sourceField: 'code', targetField: 'c' }], { source: { fromStep: 'gone' } })], 'not_started(config_invalid)'],
    ])('a stored rule that skipped the save gate cannot use %s', async (_name, actions, error) => {
      const { steps } = await fire(actions)
      expect(steps).toContain(`failed ${error}`)
      expect(steps).not.toEqual(['success', 'success'])
    })

    it.each(['', 'true'])('a column the source lacks is refused also when the read found nothing (large reads %j)', async (value) => {
      vi.stubEnv(LARGE_FLAG, value)
      readAnswer = () => answer([])
      const { steps } = await fire([list(), shape([{ sourceField: 'price', targetField: 'p' }]), lookup('{{steps.shaped.output.count}}')])
      expect(steps).toEqual(['success', 'failed not_started(config_invalid)', 'skipped'])
      expect(reads).toHaveLength(1)
      expect(reads[0]).not.toHaveProperty('largeRead')
    })

    it('leaves nothing in memory, whether it worked or not', async () => {
      await fire([list(), shape([{ sourceField: 'code', targetField: 'c' }])])
      await fire([list(), number], 'live', { loadTransformRecord: (async () => { throw new Error('x') }) as never })
      expect(runningConnectionRunCount()).toBe(0)
    })

    it.each([CALL_FLAG, OUTPUTS_FLAG])('does not run once %s is off', async (flag) => {
      readAnswer = () => { vi.stubEnv(flag, 'false'); return answer(ONE) }
      expect((await fire([list(), shape([{ sourceField: 'code', targetField: 'c' }])])).steps).toEqual(['success', 'failed skipped(action_disabled)'])
    })

    it('a simulation names the target columns only', async () => {
      const { execution } = await fire([list(), number], 'simulate')
      expect(execution.steps[1]).toMatchObject({ status: 'success', simulated: true })
      expect(execution.steps[1].output).toStrictEqual({ dryRun: true, dispatched: false, plan: { targetFields: ['n'] } })
      expect(reads).toHaveLength(0)
    })
  })

  it('a stored rule that waits for a picked row reads nothing when it fires', async () => {
    const rowInput = { columns: { item: 'fld_item' } }
    for (const inputs of [{}, { key: '{{row.item}}' }]) {
      expect((await fire([list({ rowInput, inputs })])).steps).toEqual(['failed not_started(input_unresolved)'])
    }
    expect(reads).toHaveLength(0)
  })

  it('two executions at once do not see each other\'s values', async () => {
    let turn = 0
    readAnswer = ({ inputs }) => (inputs.key === undefined ? answer([{ code: `run-${turn += 1}`, qty: 1 }]) : answer(ONE))
    const rule = [list(), lookup('{{steps.list.output.first.code}}')]
    await Promise.all([fire(rule), fire(rule)])
    const byRun = new Map<string, unknown[]>()
    for (const { automation, inputs } of reads) byRun.set(automation.executionId, [...(byRun.get(automation.executionId) ?? []), inputs.key])
    expect([...byRun.values()].map((keys) => keys[1]).sort()).toEqual(['run-1', 'run-2'])
  })
})

describe('the only way out', () => {
  const src = path.join(__dirname, '..', '..', 'src')
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'))
  const OUTBOUND = /\bfetch\s*\(|\baxios\b|from '(node:)?(https?|net|tls|undici)'|\brequire\(/

  it('core calls the port\'s read in one place', () => {
    const callers = files.flatMap((file) => [...readFileSync(path.join(src, file), 'utf8').matchAll(/\.callRead\(/g)].map(() => file))
    expect(callers).toEqual([path.join('multitable', 'automation-call-connection-run.ts')])
  })

  it('the action\'s modules send nothing themselves', () => {
    for (const name of ['automation-call-connection.ts', 'automation-call-connection-save.ts', 'automation-call-connection-run.ts', 'automation-transform-records.ts']) {
      expect(readFileSync(path.join(src, 'multitable', name), 'utf8'), name).not.toMatch(OUTBOUND)
    }
    expect("await fetch('x')").toMatch(OUTBOUND)
  })
})
