/**
 * The probe in front of the record writes a realtime record document may catch up with: an update
 * by an automation, a lock and an unlock.
 *
 * Off, which it is unless the start-up code switched it on, these writes send exactly the
 * statements they always sent. On, each of them first asks the database whether its handle is one
 * ongoing transaction, and fails before it writes when it is not.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { EventBus } from '../../src/integration/events/event-bus'
import { AutomationExecutor, type AutomationDeps, type AutomationRule } from '../../src/multitable/automation-executor'
import { assertMergeableWriteInTransaction, isMergeableWriteProbeOn, setMergeableWriteProbe } from '../../src/multitable/mergeable-write-probe'

interface State {
  probes: number
  recordWrites: number
  /** One ongoing transaction answers the same id every time; anything else a new one each time. */
  oneTransaction: boolean
  order: string[]
}
const state = (oneTransaction = true): State => ({ probes: 0, recordWrites: 0, oneTransaction, order: [] })

function handle(s: State) {
  return async (sql: unknown): Promise<{ rows: unknown[]; rowCount: number }> => {
    const text = String(sql)
    if (/pg_current_xact_id/i.test(text)) {
      s.probes += 1
      s.order.push('probe')
      return { rows: [{ xid: s.oneTransaction ? '424242' : String(1000 + s.probes) }], rowCount: 1 }
    }
    if (/UPDATE\s+meta_records/i.test(text)) {
      s.recordWrites += 1
      s.order.push('write')
      return { rows: [{ version: 2, data: {} }], rowCount: 1 }
    }
    if (/SELECT[\s\S]*FROM\s+meta_records/i.test(text)) return { rows: [{ locked: false, locked_by: null, created_by: 'user_1', version: 1, data: {} }], rowCount: 1 }
    if (/FROM\s+meta_fields/i.test(text)) return { rows: [], rowCount: 0 }
    return { rows: [], rowCount: 1 }
  }
}
function withSeam(s: State): AutomationDeps {
  const query = handle(s)
  const transaction = (async (handler: (client: { query: typeof query }) => Promise<unknown>) => handler({ query })) as AutomationDeps['transaction']
  return { eventBus: new EventBus(), queryFn: vi.fn(query), transaction }
}
function withoutSeam(s: State): AutomationDeps {
  return { eventBus: new EventBus(), queryFn: vi.fn(handle(s)) }
}
function rule(action: { type: string; config: Record<string, unknown> }): AutomationRule {
  return {
    id: 'rule_probe',
    name: 'rule',
    sheetId: 'sheet_1',
    trigger: { type: 'record.created', config: {} },
    actions: [action as never],
    enabled: true,
    createdBy: 'user_1',
    createdAt: '2026-01-01T00:00:00Z',
  } as AutomationRule
}
const TRIGGER = { recordId: 'rec_1', sheetId: 'sheet_1', actorId: 'user_1', data: {} }
const ACTIONS = [
  { type: 'update_record', config: { fields: { status: 'done' } } },
  { type: 'lock_record', config: { locked: true } },
  { type: 'lock_record', config: { locked: false } },
]
const named = (action: { type: string; config: Record<string, unknown> }): string => `${action.type} ${JSON.stringify(action.config)}`

afterEach(() => {
  setMergeableWriteProbe(false)
  vi.restoreAllMocks()
})

describe('the probe is off unless it is switched on', () => {
  it('it is off in a process that did not switch it on, and then nothing is sent', async () => {
    expect(isMergeableWriteProbeOn()).toBe(false)
    const query = vi.fn(async () => ({ rows: [] }))
    await expect(assertMergeableWriteInTransaction(query, 'example')).resolves.toBeUndefined()
    expect(query).not.toHaveBeenCalled()
  })

  it.each(ACTIONS)('%o: the write is made and the database is not asked about its transaction', async (action) => {
    const s = state()
    const execution = await new AutomationExecutor(withSeam(s)).execute(rule(action), TRIGGER)
    expect(execution.steps[0].status, named(action)).toBe('success')
    expect(s.recordWrites).toBe(1)
    expect(s.probes).toBe(0)
  })
})

describe('the probe is on', () => {
  it.each(ACTIONS)('%o on one ongoing transaction: asked twice, before the write, and the write is made', async (action) => {
    setMergeableWriteProbe(true)
    const s = state()
    const execution = await new AutomationExecutor(withSeam(s)).execute(rule(action), TRIGGER)
    expect(execution.steps[0].status, named(action)).toBe('success')
    expect(s.probes).toBe(2)
    expect(s.order).toEqual(['probe', 'probe', 'write'])
  })

  it.each(ACTIONS)('%o on a handle that is not one transaction: the step fails and nothing is written', async (action) => {
    setMergeableWriteProbe(true)
    for (const deps of [withSeam, withoutSeam]) {
      const s = state(false)
      const execution = await new AutomationExecutor(deps(s)).execute(rule(action), TRIGGER)
      expect(execution.steps[0].status, named(action)).toBe('failed')
      expect(String(execution.steps[0].error), named(action)).toMatch(/must run inside a real database TRANSACTION/)
      expect(s.recordWrites).toBe(0)
      expect(s.probes).toBe(2)
    }
  })

  it('by itself: one transaction passes, two different ones throw, and a handle that answers nothing throws', async () => {
    setMergeableWriteProbe(true)
    await expect(assertMergeableWriteInTransaction(async () => ({ rows: [{ xid: '7' }] }), 'example')).resolves.toBeUndefined()
    let next = 0
    await expect(assertMergeableWriteInTransaction(async () => ({ rows: [{ xid: String(next += 1) }] }), 'example')).rejects.toThrow(/TRANSACTION/)
    await expect(assertMergeableWriteInTransaction(async () => ({ rows: [] }), 'example')).rejects.toThrow()
  })
})

describe('where it stands in the source', () => {
  const read = (file: string): string[] => readFileSync(join(__dirname, '../../src', file), 'utf8').split('\n')
  /** The line of the call, and the line of the next write of the records table after it. */
  function callBeforeWrite(lines: string[], call: string): { call: number; write: number; between: string[] } {
    const at = lines.findIndex((line) => line.includes(call))
    const write = lines.findIndex((line, index) => index > at && /UPDATE meta_records/.test(line))
    return { call: at, write, between: lines.slice(at + 1, write) }
  }

  it('each of the six writes a document may catch up with is preceded by the probe, in the same stretch, with nothing but comments and the statement opener in between', () => {
    const executor = read('multitable/automation-executor.ts')
    const routes = read('routes/univer-meta.ts')
    const sites: Array<[string[], string, RegExp]> = [
      [executor, "await assertMergeableWriteInTransaction(query, 'automation update_record')", /version = version \+ 1/],
      [executor, "await assertMergeableWriteInTransaction(t.query, 'automation update of the record bound to a form snapshot')", /version = version \+ 1/],
      [executor, "await assertMergeableWriteInTransaction(query, 'automation lock_record')", /SET locked = true/],
      [executor, "await assertMergeableWriteInTransaction(query, 'automation unlock_record')", /SET locked = false/],
      [routes, "await assertMergeableWriteInTransaction(query, 'record lock')", /SET locked = true/],
      [routes, "await assertMergeableWriteInTransaction(query, 'record unlock')", /SET locked = false/],
    ]
    for (const [lines, call, statement] of sites) {
      expect(lines.filter((line) => line.includes(call)), call).toHaveLength(1)
      const found = callBeforeWrite(lines, call)
      expect(found.call, call).toBeGreaterThan(-1)
      expect(found.write, call).toBeGreaterThan(found.call)
      expect(lines.slice(found.write, found.write + 4).join('\n'), call).toMatch(statement)
      // Only comments and the opener of the statement stand between the probe and the write.
      const code = found.between.filter((line) => line.trim() !== '' && !line.trim().startsWith('//'))
      expect(code.map((line) => line.trim()), call).toEqual([expect.stringMatching(/^const (updateRes|upd) = await (t\.)?query\($/)])
    }
    expect([...executor, ...routes].filter((line) => line.includes('await assertMergeableWriteInTransaction(')), 'no seventh call').toHaveLength(6)
  })

  it('the start-up code switches it on only where a catch-up is attached, and nothing else in the product switches it on', () => {
    const startUp = read('index.ts')
    expect(startUp.filter((line) => line.includes('setMergeableWriteProbe(')).map((line) => line.trim())).toEqual(['if (YJS_CATCH_UP_ENABLED) setMergeableWriteProbe(true)'])
    const attach = startUp.findIndex((line) => line.includes('if (YJS_CATCH_UP_ENABLED) yjsBridge.setCatchUp(yjsCatchUp)'))
    const switchOn = startUp.findIndex((line) => line.includes('if (YJS_CATCH_UP_ENABLED) setMergeableWriteProbe(true)'))
    expect(attach).toBeGreaterThan(-1)
    expect(switchOn).toBeGreaterThan(attach)
  })
})
