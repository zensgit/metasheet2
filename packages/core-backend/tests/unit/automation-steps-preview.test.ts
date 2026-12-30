/**
 * iPaaS S4-d — the manual steps preview (ADR adr-ipaas-steps-s1-s4-20261116 §6.4; guards G16 server half, G19): what
 * runs, what comes back, what is recorded, and when it stops. Synthetic: a fake port, a fake admission, no database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const admission = vi.hoisted(() => ({ calls: 0, answer: (_call: number): string | null => null }))
vi.mock('../../src/integration/automation-synthetic-preview', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/integration/automation-synthetic-preview')>()
  return {
    ...original,
    admitPreviewOnTransaction: async () => {
      const code = admission.answer(admission.calls += 1)
      if (code) throw new original.SyntheticPreviewError(code as never)
    },
  }
})

import type { ConnectionCallPort } from '../../src/core/connection-call-port'
import { readPickedRow, type PickedRowDependencies } from '../../src/integration/automation-picked-row'
import { runStepsPreview, type StepsPreviewDeps, type StepsPreviewLogEntry } from '../../src/integration/automation-steps-preview'
import { loadTransformRecord } from '../../src/integration/transform-engine-loader'
import { runningConnectionRunCount } from '../../src/multitable/automation-call-connection-run'
import { activeStepOutputExecutionCount } from '../../src/multitable/automation-step-outputs'
import { STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV } from '../../src/multitable/stock-preparation-manual-rows-gate'

const FLAGS = ['INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED', 'AUTOMATION_STEP_OUTPUTS_ENABLED', STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV]
const LARGE_FLAG = 'INTEGRATION_AUTOMATION_LARGE_READS_ENABLED'
const scope = { actorId: 'u_owner', tenantId: 'tenant_1', sheetId: 'sheet_1', ruleId: 'atr_1' }
type Row = Record<string, unknown>
type Read = Parameters<ConnectionCallPort['callRead']>[0]

const call = (extra: Row = {}) => ({
  type: 'call_connection',
  config: {
    operation: { kind: 'read_source_config', configId: 'cfg', workspaceId: null, contentKey: 'c1' }, inputs: {}, rowSource: 'adapter_records',
    connection: { systemId: 'sys_1' }, output: { columns: ['code', 'qty'] }, binding: { principalId: 'u_owner', tenantId: 'tenant_1' }, ...extra,
  },
})
const byRow = (extra: Row = {}) => call({ stepKey: 'found', rowInput: { columns: { item: 'fld_item', note: 'fld_note' } }, inputs: { key: '{{row.item}}' }, ...extra })
const shape = (fieldMappings: Row[], source: Row = { fromStep: 'found' }) => ({
  type: 'transform_records',
  config: { stepKey: 'shaped', source, mapping: { dialect: 'field_mappings_v1', fieldMappings }, output: { columns: fieldMappings.map(({ targetField }) => targetField) } },
})
const click = { type: 'record_click', config: {} }

let actions: Array<{ type: string; config: unknown }>
let reads: Read[]
let answer: (input: Read) => unknown
let describe_: () => Row
let recorded: StepsPreviewLogEntry[]
let order: string[]
let shutdown: AbortController
const port: ConnectionCallPort = {
  describeRead: async () => describe_(),
  callRead: async (input) => { reads.push(input); order.push('read'); return answer(input) },
}
const query = async () => ({ rows: [{ sheet_id: 'sheet_1', tenant_id: 'tenant_1', project_no: 'P', status: 'active', object_id: 'o' }], rowCount: 1 })
const deps = (extra: Partial<StepsPreviewDeps> = {}): StepsPreviewDeps => ({
  port: () => port, query: query as never, track: () => {}, loadTransformRecord,
  readAuthority: async () => ({ ok: true, user: { id: 'u_owner', permissions: [], roles: [], role: 'user', tenantId: 'tenant_1' } }) as never,
  checkOwner: async () => null,
  transaction: async (work) => work({ query: async () => ({ rows: [{ action_type: actions[0].type, action_config: actions[0].config, actions }], rowCount: 1 }) } as never),
  recordSummary: async (_trx, entry) => { recorded.push(entry) },
  readRow: async () => ({ item: 'A-1', note: 'SENTINEL-ROW' }),
  shutdownSignal: shutdown.signal,
  ...extra,
})
const preview = (body?: unknown, extra?: Partial<StepsPreviewDeps>) => runStepsPreview(scope, body, deps(extra))
const refusal = (work: Promise<unknown>) => work.then(() => 'answered', (error: Error) => error.message)
const rows = (list: Row[], extra: Row = {}) => ({ outcome: 'completed', reason: 'ok', capReached: false, complete: true, durationMs: 1, data: { columns: ['code', 'qty'], rows: list }, ...extra })

beforeEach(() => {
  for (const flag of FLAGS) vi.stubEnv(flag, 'true')
  admission.calls = 0
  admission.answer = () => null
  actions = [byRow(), click, shape([{ sourceField: 'code', targetField: 'c' }, { sourceField: 'note', targetField: 'n' }], { fromStep: 'found', withRow: true })]
  reads = []
  order = []
  recorded = []
  answer = () => rows([{ code: 'SENTINEL-READ', qty: 2 }])
  describe_ = () => ({ ok: true, systemId: 'sys_1', requiredKind: 'data-source:sql-readonly', workspaceId: null, contentKey: 'c1', mode: 'single_record', rowSource: 'adapter_records', requiredNamedInputs: [], columns: ['code', 'qty'] })
  shutdown = new AbortController()
})
afterEach(() => { vi.unstubAllEnvs() })

describe('a preview', () => {
  it('reads by the picked row and returns the last step\'s rows; nothing else of the rule runs', async () => {
    const result = await preview({ recordId: 'rec_1' })
    expect(result).toMatchObject({ outcome: 'completed', reason: 'ok', columns: ['c', 'n'], rows: [{ c: 'SENTINEL-READ', n: 'SENTINEL-ROW' }] })
    expect(result.steps.map(({ index, type }) => [index, type])).toEqual([[0, 'call_connection'], [2, 'transform_records']])
    expect(reads).toHaveLength(1)
    expect(reads[0]).toMatchObject({ inputs: { key: 'A-1' }, automation: { stepPath: '0', origin: 'steps_preview' } })
    expect(activeStepOutputExecutionCount()).toBe(0)
  })

  it('reads for the person who asks, and not at all by a rule somebody else saved', async () => {
    const asked: unknown[] = []
    const readAuthority = (async (binding: { principalId: string }) => {
      asked.push(binding)
      return { ok: true, user: { id: binding.principalId, permissions: [], roles: [], role: 'user', tenantId: 'tenant_1' } }
    }) as never
    await preview({ recordId: 'rec_1' }, { readAuthority })
    expect(asked[0]).toEqual({ principalId: scope.actorId, tenantId: scope.tenantId })
    expect(reads.map(({ context }) => context.user.id)).toEqual([scope.actorId])
    reads = []
    actions = [byRow({ binding: { principalId: 'u_other', tenantId: 'tenant_1' } })]
    expect(await preview({ recordId: 'rec_1' }, { readAuthority })).toMatchObject({ reason: 'principal_unauthorized' })
    expect(reads).toHaveLength(0)
  })

  it('records one row without a value in it', async () => {
    await preview({ recordId: 'rec_1' })
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ ruleId: 'atr_1', actorId: 'u_owner', error: null })
    expect(JSON.stringify(recorded)).not.toMatch(/SENTINEL|A-1|rec_1/)
  })

  it('works for a single read that has no name and takes no row', async () => {
    actions = [call()]
    expect(await preview()).toMatchObject({ columns: ['code', 'qty'], rows: [{ code: 'SENTINEL-READ', qty: 2 }] })
    expect(await preview({})).toMatchObject({ reason: 'ok' })
  })

  describe('with large reads enabled', () => {
    beforeEach(() => {
      vi.stubEnv(LARGE_FLAG, 'true')
      const description = describe_()
      describe_ = () => ({ ...description, mode: 'list_page' })
    })

    it('returns 1,000 rows from an unnamed read', async () => {
      actions = [call()]
      answer = () => rows(Array.from({ length: 1000 }, (_, qty) => ({ code: 'A', qty })))
      const result = await preview()
      expect(reads.map((read) => read.largeRead)).toEqual([true])
      expect(result.rows).toHaveLength(1000)
      expect(result.rows?.at(-1)).toEqual({ code: 'A', qty: 999 })
    })

    it('keeps the original output limit for a write-back rule even when writes are disabled', async () => {
      vi.stubEnv('INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED', 'false')
      const rowInput = { columns: { item: 'fld_item' }, writeBack: { fld_qty: 'qty' } }
      actions = [byRow({ inputs: {}, rowInput }), call()]
      answer = () => rows(Array.from({ length: 101 }, (_, qty) => ({ code: 'A', qty })))
      const result = await preview({ recordId: 'rec_1' })
      expect(result.reason).toBe('output_too_large')
      expect(reads).toHaveLength(1)
      expect(reads[0]).not.toHaveProperty('largeRead')
    })

    it.each([
      [1001, 1, 'row_cap_reached'], [1000, 1050, 'output_too_large'],
    ] as const)('withholds all %i rows with %i characters each when over a limit', async (length, width, reason) => {
      actions = [call({ stepKey: 'found' })]
      answer = () => rows(Array.from({ length }, (_, qty) => ({ code: 'a'.repeat(width), qty })))
      const result = await preview()
      expect(result).toMatchObject({ reason, steps: [{ output: { capReached: reason === 'row_cap_reached', counts: { rows: 0, bytes: 0 } } }] })
      expect(result).not.toHaveProperty('rows')
    })

    it('publishes and transforms all 1,000 rows inside a branch for a picked row without write-back', async () => {
      vi.stubEnv('INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED', 'true')
      vi.stubEnv('INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED', 'true')
      actions = [
        byRow({ inputs: {} }),
        { type: 'condition_branch', config: { branches: [{
          key: 'chosen',
          conditions: { conditions: [{ fieldId: 'steps.found.output.count', operator: 'equals', value: 1 }] },
          actions: [call({ stepKey: 'local' }), shape([{ sourceField: 'qty', targetField: 'amount' }], { fromStep: 'local' })],
        }] } },
      ]
      answer = (input) => rows(Array.from({ length: input.automation.stepPath === '0' ? 1 : 1000 }, (_, qty) => ({ code: 'A', qty })))
      const result = await preview({ recordId: 'rec_1' })
      expect(reads.map((read) => read.largeRead)).toEqual([true, true])
      expect(result.steps.map((step) => step.output.counts.rows)).toEqual([1, 1000, 1000])
      expect(result.rows).toHaveLength(1000)
      expect(result.rows?.at(-1)).toEqual({ amount: 999 })
    })
  })

  it.each(['true', 'false'])('keeps the full creator preview with row fill set to %s', async (value) => {
    vi.stubEnv('INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED', 'true')
    vi.stubEnv('INTEGRATION_AUTOMATION_ROW_FILL_ENABLED', value)
    const writeBack = { fld_qty: 'qty' }
    actions = [byRow({ rowInput: { columns: { item: 'fld_item' }, writeBack, forEditors: true } })]
    expect(await preview({ recordId: 'rec_1' })).toMatchObject({
      reason: 'ok', columns: ['code', 'qty'], rows: [{ code: 'SENTINEL-READ', qty: 2 }], writeBack,
    })
  })

  it('names the rows and columns a transform could not convert, and returns none', async () => {
    actions = [byRow(), shape([{ sourceField: 'code', targetField: 'n', transform: [{ fn: 'toNumber' }] }])]
    answer = () => rows([{ code: '1', qty: 1 }, { code: 'x', qty: 1 }])
    const result = await preview({ recordId: 'rec_1' })
    expect(result).toMatchObject({ reason: 'transform_failed', failed: { rows: [2], fields: ['n'] } })
    expect(result).not.toHaveProperty('rows')
    expect(recorded[0].error).toBe('failed(transform_failed)')
  })

  describe('of a rule that keeps reading after a failure', () => {
    const failFirst = () => { answer = () => (reads.length === 1 ? rows([], { outcome: 'failed', reason: 'source_error', complete: false, data: undefined }) : rows([{ code: 'SECOND', qty: 1 }])) }
    beforeEach(() => { vi.stubEnv('INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED', 'true') })

    it('shows the last step\'s rows beside the failure', async () => {
      actions = [call({ onError: 'continue' }), click, call()]
      failFirst()
      const result = await preview()
      expect(result).toMatchObject({ outcome: 'failed', reason: 'source_error', rows: [{ code: 'SECOND', qty: 1 }] })
      expect(result.steps.map(({ output }) => output.reason)).toEqual(['source_error', 'ok'])
      expect(recorded[0].error).toBe('failed(source_error)')
    })

    it('reports the failure that came first', async () => {
      actions = [call({ onError: 'continue' }), call({ onError: 'continue' }), call()]
      answer = () => (reads.length === 3 ? rows([]) : rows([], { outcome: 'failed', reason: reads.length === 1 ? 'source_error' : 'timeout', complete: false, data: undefined }))
      expect((await preview()).reason).toBe('source_error')
    })

    it('never offers a write after a failure', async () => {
      vi.stubEnv('INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED', 'true')
      actions = [byRow({ onError: 'continue', rowInput: { columns: { item: 'fld_item' }, writeBack: { fld_note: 'code' } } }), call()]
      failFirst()
      const result = await preview({ recordId: 'rec_1' })
      expect(result.rows).toHaveLength(1)
      expect(result).not.toHaveProperty('writeBack')
    })

    it('shows no rows of an earlier step when the last one fails', async () => {
      actions = [call(), call({ onError: 'continue' })]
      answer = () => (reads.length === 2 ? rows([], { outcome: 'failed', reason: 'source_error', complete: false, data: undefined }) : rows([{ code: 'FIRST', qty: 1 }]))
      const result = await preview()
      expect(result.reason).toBe('source_error')
      expect(JSON.stringify(result)).not.toContain('FIRST')
    })

    it('withholds the rows when a read is withdrawn before they are handed out', async () => {
      actions = [call({ onError: 'continue' }), call()]
      failFirst()
      const open = describe_
      describe_ = () => (reads.length === 2 ? { ok: false, reason: 'operation_not_approved' } : open())
      const result = await preview()
      expect(result.reason).toBe('operation_not_approved')
      expect(result).not.toHaveProperty('rows')
    })

    it('with the switch off, stops at the first failure', async () => {
      vi.stubEnv('INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED', 'false')
      actions = [call({ onError: 'continue' }), call()]
      failFirst()
      expect((await preview()).steps).toHaveLength(1)
      expect(reads).toHaveLength(1)
    })
  })

  describe('of a rule whose branch asks what a step read', () => {
    const branch = (fieldId = 'steps.found.output.count') => ({ type: 'condition_branch', config: { branches: [{ key: 'some', conditions: { conjunction: 'AND', conditions: [{ fieldId, operator: 'greater_than', value: 0 }] }, actions: [click] }], defaultBranch: { key: 'none', actions: [click] } } })
    beforeEach(() => {
      vi.stubEnv('INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED', 'true')
      actions = [call({ stepKey: 'found' }), branch() as never]
    })

    it('says which way it would go, and runs nothing in it', async () => {
      const result = await preview()
      expect(result).toMatchObject({ reason: 'ok', branches: [{ index: 1, key: 'some' }], rows: [{ code: 'SENTINEL-READ', qty: 2 }] })
      expect(result.steps.map(({ index }) => index)).toEqual([0])
      answer = () => rows([])
      expect((await preview()).branches).toEqual([{ index: 1, key: 'none' }])
    })

    it('stops where the value is not there, and says nothing of the way', async () => {
      actions = [call({ stepKey: 'found' }), branch('steps.found.output.first.qty') as never, call()]
      answer = () => rows([])
      const result = await preview()
      expect(result).toMatchObject({ outcome: 'not_started', reason: 'input_unresolved' })
      expect(result).not.toHaveProperty('branches')
      expect(result).not.toHaveProperty('rows')
      expect(reads).toHaveLength(1)
    })

    it('withholds the way together with the rows', async () => {
      const open = describe_
      describe_ = () => (reads.length === 1 ? { ok: false, reason: 'operation_not_approved' } : open())
      const result = await preview()
      expect(result.reason).toBe('operation_not_approved')
      expect(result).not.toHaveProperty('branches')
    })

    it('does not decide after a failure, like a scheduled run', async () => {
      vi.stubEnv('INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED', 'true')
      actions = [call({ stepKey: 'found' }), call({ onError: 'continue' }), branch() as never]
      answer = () => (reads.length === 2 ? rows([], { outcome: 'failed', reason: 'source_error', complete: false, data: undefined }) : rows([{ code: 'A', qty: 1 }]))
      const result = await preview()
      expect(result.reason).toBe('source_error')
      expect(result).not.toHaveProperty('branches')
    })
  })

  describe('with reads inside a condition branch', () => {
    const branch = (some: typeof actions, none: typeof actions = [click], fieldId = 'steps.found.output.count') => ({
      type: 'condition_branch',
      config: {
        branches: [{ key: 'some', conditions: { conditions: [{ fieldId, operator: 'greater_than', value: 0 }] }, actions: some }],
        defaultBranch: { key: 'none', actions: none },
      },
    })
    const found = call({ stepKey: 'found' })
    const lookup = call({ stepKey: 'local', operation: { ...found.config.operation, configId: 'local_read' }, inputs: { key: '{{steps.found.output.first.code}}' } })
    const convert = shape([{ sourceField: 'qty', targetField: 'amount' }], { fromStep: 'local' })

    beforeEach(() => {
      vi.stubEnv('INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED', 'true')
      vi.stubEnv('INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED', 'true')
    })

    it('uses the earlier top-level and local rows, skips other actions, and only rechecks reads it made', async () => {
      actions = [found, branch([click, lookup, click, convert], [call()])]
      answer = (input) => rows([{ code: 'SENTINEL', qty: input.inputs.key === 'SENTINEL' ? 42 : 1 }])
      const describeRead = vi.fn(port.describeRead)
      const result = await preview(undefined, { port: () => ({ ...port, describeRead }) })
      expect(result).toMatchObject({ reason: 'ok', branches: [{ index: 1, key: 'some' }], columns: ['amount'], rows: [{ amount: 42 }] })
      expect(result.steps.map((step) => step.stepPath ?? step.index)).toEqual([0, '1.branch.some.1', '1.branch.some.3'])
      expect(reads.map((read) => read.automation.stepPath)).toEqual(['0', '1.branch.some.1'])
      expect(describeRead.mock.calls.map(([input]) => input.operation.configId)).toEqual(['cfg', 'local_read', 'cfg', 'local_read'])
      expect(recorded[0].steps).toEqual(result.steps)
      expect(JSON.stringify(recorded)).not.toContain('SENTINEL')
    })

    it('previews a rule with only branch reads and no step condition, including its default branch', async () => {
      vi.stubEnv('INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED', 'false')
      actions = [branch([call()], [click, call({ stepKey: 'local' }), convert], 'fld_number')]
      const result = await preview()
      expect(result).toMatchObject({ reason: 'ok', branches: [{ index: 0, key: 'none' }], rows: [{ amount: 2 }] })
      expect(reads.map((read) => read.automation.stepPath)).toEqual(['0.branch.none.1'])
    })

    it('reports the selected branch even if all the reads are on the other side', async () => {
      actions = [branch([call()], [click], 'fld_number')]
      expect(await preview()).toEqual({ outcome: 'completed', reason: 'ok', branches: [{ index: 0, key: 'none' }], steps: [] })
      expect(reads).toHaveLength(0)
    })

    it.each([3, 4])('withholds the rows, decision and step paths when authority is lost at recheck %i', async (at) => {
      actions = [found, branch([lookup, convert], [call()])]
      let checks = 0
      const { readAuthority } = deps()
      const result = await preview(undefined, {
        readAuthority: async (binding) => ++checks === at ? { ok: false, reason: 'principal_unauthorized' } : readAuthority(binding),
      })
      expect(reads).toHaveLength(2)
      expect(result).toEqual({ outcome: 'skipped', reason: 'principal_unauthorized', steps: [] })
      expect(recorded).toHaveLength(1)
      expect(recorded[0]).toMatchObject({ ruleId: 'atr_1', actorId: 'u_owner', error: 'skipped(principal_unauthorized)', steps: [] })
    })

    it.each(['authority', 'the branch switch'])('says nothing of a conversion that failed in the branch once %s is gone', async (what) => {
      actions = [found, branch([lookup, shape([{ sourceField: 'code', targetField: 'n', transform: [{ fn: 'toNumber' }] }], { fromStep: 'local' })])]
      expect(await preview()).toMatchObject({ reason: 'transform_failed', steps: { length: 3 } })
      reads = []
      let checks = 0
      const { readAuthority } = deps()
      const result = await preview(undefined, {
        readAuthority: async (binding) => {
          if (++checks < 3) return readAuthority(binding)
          if (what === 'authority') return { ok: false, reason: 'principal_unauthorized' }
          vi.stubEnv('INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED', 'false')
          return readAuthority(binding)
        },
      })
      expect(reads).toHaveLength(2)
      expect(result.steps).toEqual([])
      expect(result).not.toHaveProperty('failed')
      expect(result).not.toHaveProperty('branches')
      expect(recorded.map(({ steps }) => steps.length), 'the first one was shown').toEqual([3, 0])
    })

    it('records who, when and why, and no step, when it is stopped after a branch was taken', async () => {
      actions = [found, branch([lookup])]
      admission.answer = (count) => (count >= 4 ? 'DENIED' : null)
      expect(await refusal(preview())).toBe('STEPS_PREVIEW_DENIED')
      expect(reads).toHaveLength(2)
      expect(recorded).toEqual([{
        executionId: expect.stringMatching(/^atp_/), ruleId: 'atr_1', sheetId: scope.sheetId, actorId: 'u_owner',
        triggeredAt: expect.any(String), finishedAt: expect.any(String), durationMs: expect.any(Number), error: 'STEPS_PREVIEW_DENIED', steps: [],
      }])
    })

    it('never sends a read with the branch switch off, including earlier top-level reads', async () => {
      vi.stubEnv('INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED', 'TRUE')
      actions = [found, branch([lookup])]
      expect(await preview()).toEqual({ outcome: 'skipped', reason: 'action_disabled', steps: [] })
      expect(reads).toHaveLength(0)
    })

    it('rejects even an unchosen read bound to another tenant', async () => {
      actions = [found, branch([lookup], [call({ binding: { principalId: 'u_owner', tenantId: 'tenant_2' } })])]
      expect(await refusal(preview())).toBe('STEPS_PREVIEW_DENIED')
      expect(reads).toHaveLength(0)
    })

    it.each([false, true])('a branch failure stops the outer sequence (continue: %s)', async (keepGoing) => {
      vi.stubEnv('INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED', 'true')
      actions = [found, branch([call(keepGoing ? { onError: 'continue' } : {}), click, lookup, convert]), call()]
      answer = () => reads.length === 2
        ? rows([], { outcome: 'failed', reason: 'source_error', complete: false, data: undefined })
        : rows([{ code: 'A', qty: 9 }])
      const result = await preview()
      expect(result.reason).toBe('source_error')
      expect(result.rows).toEqual(keepGoing ? [{ amount: 9 }] : undefined)
      expect(reads.map((read) => read.automation.stepPath)).toEqual(keepGoing ? ['0', '1.branch.some.0', '1.branch.some.2'] : ['0', '1.branch.some.0'])
      expect(recorded[0].error).toBe('failed(source_error)')
    })

    it('uses the last top-level read for write-back after the selected branch', async () => {
      vi.stubEnv('INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED', 'true')
      const writeBack = { fld_note: 'code' }
      actions = [byRow({ rowInput: { columns: { item: 'fld_item' }, writeBack } }), branch([lookup, convert]), call()]
      expect(await preview({ recordId: 'rec_1' })).toMatchObject({ reason: 'ok', columns: ['code', 'qty'], writeBack })
      expect(reads.map((read) => read.automation.stepPath)).toEqual(['0', '1.branch.some.0', '2'])
    })
  })

  it('a row that cannot be used sends nothing', async () => {
    const result = await preview({ recordId: 'rec_1' }, { readRow: async () => null })
    expect(result).toEqual({ outcome: 'not_started', reason: 'row_unavailable', steps: [] })
    expect(reads).toHaveLength(0)
    expect(recorded[0].error).toBe('not_started(row_unavailable)')
  })

  it.each([['an empty cell', null], ['a blank cell', ' ']])('%s as the key sends nothing', async (_name, item) => {
    expect(await preview({ recordId: 'rec_1' }, { readRow: async () => ({ item, note: '' }) })).toMatchObject({ reason: 'input_unresolved' })
    expect(reads).toHaveLength(0)
  })
})

describe('what is refused before anything is read', () => {
  it.each([
    ['a missing record', undefined, 'INPUT'],
    ['an unknown key', { recordId: 'rec_1', rows: [] }, 'INPUT'],
    ['a list', ['rec_1'], 'INPUT'],
    ['a padded id', { recordId: ' rec_1' }, 'INPUT'],
  ])('%s', async (_name, body, code) => {
    expect(await refusal(preview(body))).toBe(`STEPS_PREVIEW_${code}`)
    expect(reads).toHaveLength(0)
  })

  it('a record for a rule that takes none', async () => {
    actions = [call()]
    expect(await refusal(preview({ recordId: 'rec_1' }))).toBe('STEPS_PREVIEW_INPUT')
  })

  it('a rule without a read, or with a read in a branch missing its key', async () => {
    actions = [click]
    expect(await refusal(preview())).toBe('STEPS_PREVIEW_NOT_PREVIEWABLE')
    actions = [call(), { type: 'condition_branch', config: { branches: [{ actions: [call()] }] } }]
    expect(await refusal(preview())).toBe('STEPS_PREVIEW_NOT_PREVIEWABLE')
  })

  it('a rule bound to another tenant', async () => {
    actions = [call({ binding: { principalId: 'u_owner', tenantId: 'tenant_2' } })]
    expect(await refusal(preview())).toBe('STEPS_PREVIEW_DENIED')
  })

  it.each(FLAGS.slice(0, 2))('%s off: not even an admission', async (flag) => {
    vi.stubEnv(flag, 'TRUE')
    expect(await refusal(preview({ recordId: 'rec_1' }))).toBe('STEPS_PREVIEW_DISABLED')
    expect(admission.calls).toBe(0)
  })
})

describe('checks between the steps', () => {
  it.each(['ok', 'operation_changed', 'principal_unauthorized'] as const)('rechecks a shared read before releasing rows (%s)', async (reason) => {
    const share = { grantId: 'grant_1', ownerId: 'u_private_owner' }
    actions = [call({ connection: { systemId: 'sys_1', grantId: share.grantId } })]
    const description = describe_()
    describe_ = () => ({ ...description, share })
    answer = () => {
      if (reason === 'operation_changed') share.grantId = 'grant_2'
      return rows([{ code: 'A', qty: 1 }])
    }
    const checkOwner = vi.fn(async () => reads.length && reason === 'principal_unauthorized' ? reason : null)
    const result = await preview({}, { checkOwner })
    expect({
      reason: result.reason, rows: result.rows, grants: reads.map((read) => read.grantId),
      checks: checkOwner.mock.calls, leaked: /ownerId|u_private_owner/.test(JSON.stringify([result, recorded])),
    }).toEqual({
      reason, rows: reason === 'ok' ? [{ code: 'A', qty: 1 }] : undefined, grants: ['grant_1'],
      checks: Array(reason === 'operation_changed' ? 1 : 2).fill([{ principalId: share.ownerId, tenantId: scope.tenantId }]),
      leaked: false,
    })
  })

  it('admission runs at the start, before each read, and before the rows are handed out', async () => {
    actions = [byRow(), call({ inputs: { key: '{{steps.found.output.first.code}}' } })]
    admission.answer = () => { order.push('admit'); return null }
    await preview({ recordId: 'rec_1' })
    expect(order).toEqual(['admit', 'admit', 'read', 'admit', 'read', 'admit'])
  })

  it.each([[1, 0], [2, 0], [3, 1]])('a right lost before check %i: %i reads, no rows, and it says so', async (at, sent) => {
    admission.answer = (count) => (count >= at ? 'DENIED' : null)
    expect(await refusal(preview({ recordId: 'rec_1' }))).toBe('STEPS_PREVIEW_DENIED')
    expect(reads).toHaveLength(sent)
    // Until the first check has passed the rule is not known to be this person's, so nothing is written on it.
    expect(recorded.map(({ error }) => error)).toEqual(at === 1 ? [] : ['STEPS_PREVIEW_DENIED'])
  })

  it('a configuration withdrawn during the read withholds the rows', async () => {
    answer = () => { describe_ = () => ({ ok: false, reason: 'operation_not_approved' }); return rows([{ code: 'x', qty: 1 }]) }
    const result = await preview({ recordId: 'rec_1' })
    expect(result.reason).toBe('operation_not_approved')
    expect(result).not.toHaveProperty('rows')
  })

  it('a summary that cannot be written withholds the rows', async () => {
    expect(await refusal(preview({ recordId: 'rec_1' }, { recordSummary: async () => { throw new Error('SENTINEL') } }))).toBe('STEPS_PREVIEW_UNAVAILABLE')
  })

  it.each(['client', 'shutdown'])('%s gone during the read: stops, gives no rows, leaves nothing in memory', async (who) => {
    const client = new AbortController()
    answer = () => { (who === 'client' ? client : shutdown).abort(); return new Promise(() => {}) }
    expect(await refusal(preview({ recordId: 'rec_1' }, { clientSignal: client.signal }))).toBe(who === 'client' ? 'STEPS_PREVIEW_CANCELLED' : 'STEPS_PREVIEW_INACTIVE')
    expect([activeStepOutputExecutionCount(), runningConnectionRunCount()]).toEqual([0, 0])
    expect(recorded).toHaveLength(1)
  })

  it.each(['client', 'shutdown'])('%s gone while a check, the row or the engine hangs: does not wait for it', async (who) => {
    const never = () => new Promise<never>(() => {})
    const gone = (client: AbortController) => { (who === 'client' ? client : shutdown).abort() }
    const hangs: Array<(client: AbortController) => Partial<StepsPreviewDeps>> = [
      (client) => ({ readRow: () => { gone(client); return never() } }),
      (client) => ({ loadTransformRecord: () => { gone(client); return never() } }),
      (client) => {
        let count = 0
        const { transaction } = deps()
        return { transaction: (work) => { count += 1; if (count !== 2) return transaction(work); setTimeout(() => gone(client), 0); return never() } }
      },
    ]
    for (const hang of hangs) {
      shutdown = new AbortController()
      const client = new AbortController()
      const tracked: unknown[] = []
      const work = preview({ recordId: 'rec_1' }, { clientSignal: client.signal, track: (task) => { tracked.push(task) }, ...hang(client) })
      expect(await refusal(work)).toBe(who === 'client' ? 'STEPS_PREVIEW_CANCELLED' : 'STEPS_PREVIEW_INACTIVE')
      expect(tracked, 'shutdown waits for it').toHaveLength(1)
      expect([activeStepOutputExecutionCount(), runningConnectionRunCount()]).toEqual([0, 0])
    }
  })

  it('a row this person may no longer see when the rows are ready withholds them all', async () => {
    let asked = 0
    const result = await preview({ recordId: 'rec_1' }, { readRow: async () => ((asked += 1) === 1 ? { item: 'A-1', note: 'SENTINEL-ROW' } : null) })
    expect(result.reason).toBe('row_unavailable')
    expect(JSON.stringify(result)).not.toContain('SENTINEL')
    expect(reads).toHaveLength(1)
  })

  it('a stored transform whose row and source share a column name is refused, not silently mixed', async () => {
    actions = [byRow({ rowInput: { columns: { item: 'fld_item', code: 'fld_code' } } }), shape([{ sourceField: 'code', targetField: 'c' }], { fromStep: 'found', withRow: true })]
    expect(await preview({ recordId: 'rec_1' }, { readRow: async () => ({ item: 'A-1', code: 'B' }) })).toMatchObject({ reason: 'config_invalid' })
  })
})

describe('the picked row', () => {
  const allow = (extra: Partial<PickedRowDependencies> = {}): PickedRowDependencies => ({
    resolveAccess: async () => ({ userId: 'u', isAdminRole: false, canRead: true, canExport: true, live: true, bounded: false, capabilities: {} }),
    loadFields: async () => [{ id: 'f1', type: 'string' }, { id: 'f2', type: 'number' }, { id: 'f3', type: 'link' }],
    readableFieldIds: async () => new Set(['f1', 'f2', 'f3']),
    loadRecord: async () => [{ id: 'rec_1', data: { f1: 'A', hidden: 'SENTINEL' } }],
    readableRecordIds: async (_sheet, _user, _admin, ids) => new Set(ids),
    ...extra,
  })
  const read = (columns: Record<string, string>, extra?: Partial<PickedRowDependencies>) => readPickedRow({} as never, { sheetId: 's', recordId: 'rec_1', columns }, allow(extra))
  const access = (extra: Row) => ({ resolveAccess: async () => ({ ...await allow().resolveAccess({} as never, 's'), ...extra }) as never })

  it('holds the declared columns only, an empty cell as null', async () => {
    expect(await read({ a: 'f1', b: 'f2' })).toEqual({ a: 'A', b: null })
  })

  it('for a fill the person needs no export right of their own', async () => {
    const fill = (extra: Row) => readPickedRow({} as never, { sheetId: 's', recordId: 'rec_1', columns: { a: 'f1' }, fill: true }, allow(access(extra)))
    expect(await fill({ canExport: false })).toEqual({ a: 'A' })
    expect(await fill({ canExport: false, canRead: false })).toBeNull()
  })

  it.each<[string, Record<string, string>, Partial<PickedRowDependencies> | undefined]>([
    ['no read right', { a: 'f1' }, access({ canRead: false })],
    ['no export right', { a: 'f1' }, access({ canExport: false })],
    ['a sheet in the bin', { a: 'f1' }, access({ live: false })],
    ['the people sheet', { a: 'f1' }, access({ bounded: true })],
    ['no user', { a: 'f1' }, access({ userId: null })],
    ['a hidden field', { a: 'f1' }, { readableFieldIds: async () => new Set(['f2']) }],
    ['a field of another kind', { a: 'f3' }, undefined],
    ['a field that is gone', { a: 'f9' }, { readableFieldIds: async () => new Set(['f9']) }],
    ['a record on another sheet', { a: 'f1' }, { loadRecord: async () => [] }],
    ['a record this person may not read', { a: 'f1' }, { readableRecordIds: async () => new Set() }],
    ['a cell that is a list', { a: 'f1' }, { loadRecord: async () => [{ id: 'rec_1', data: { f1: ['A'] } }] }],
    ['a failing read', { a: 'f1' }, { loadRecord: async () => { throw new Error('SENTINEL') } }],
  ])('is unavailable with %s', async (_name, columns, extra) => {
    expect(await read(columns, extra)).toBeNull()
  })
})
