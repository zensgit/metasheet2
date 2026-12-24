import { describe, expect, it } from 'vitest'
import { reactive } from 'vue'
import type { HandoffBatch, HandoffFlow, HandoffRow } from '../src/multitable/api/stock-prep-row-handoffs'
import { handoffProgress, type HandoffRowFilter } from '../src/multitable/stockPrepHandoffProgress'

type StepStatus = HandoffRow['steps'][number]['status']

function row(recordId: string, status: StepStatus = 'pending', overrides: Partial<HandoffRow> = {}): HandoffRow {
  return {
    recordId, displayName: null, status: 'active', missing: false, version: 1, recordVersion: 1,
    canHandle: false, canWithdraw: false, canVoid: false, canCorrect: false,
    editableFields: [], correctableSteps: [], audit: [],
    steps: [
      { stepKey: 'process', status: 'saved', result: null },
      { stepKey: 'planning', status, result: null },
      { stepKey: 'production', status: 'pending', result: null },
    ],
    ...overrides,
  }
}

function batch(rows: HandoffRow[], overrides: Partial<HandoffBatch> = {}): HandoffBatch {
  return {
    id: 'fixture-batch', sheetId: 'fixture-sheet', projectNo: 'fixture-project', stepKey: 'planning', version: 2, status: 'open',
    rows, canComplete: false, notification: { status: 'sent', stepKey: 'process' },
    ...overrides,
  }
}

function flow(status: HandoffFlow['status'], phase: HandoffFlow['phase'] = 'entry'): HandoffFlow {
  return {
    id: 'fixture-flow', phase, status, attemptNo: 1, templateId: 'fixture-template', nodeKey: null,
    releaseOn: phase === 'entry' ? 'human_approved' : null, instanceId: null, errorCode: null,
  }
}

describe('visible material handoff progress', () => {
  it('partitions the current step and keeps my work a subset of pending in a Vue detail snapshot', () => {
    const detail = reactive(batch([
      row('handler', 'pending', { canHandle: true, canCorrect: true }),
      row('reader'),
      row('saved', 'saved', { canCorrect: true, canVoid: true }),
      row('skipped', 'skipped', { canHandle: true }),
      row('missing', 'saved', { missing: true }),
      row('withdrawn', 'pending', { status: 'withdrawn', missing: true }),
      row('voided', 'saved', { status: 'voided', missing: true }),
    ]))
    detail.rows[1].steps[0].status = 'skipped'
    const progress = handoffProgress(detail)!
    expect(progress.active).toBe(4)
    expect(progress.counts).toEqual({
      all: 7, mine: 1, pending: 2, saved: 1, skipped: 1, missing: 1, withdrawn: 1, voided: 1,
    })
    expect(progress.steps).toEqual([
      { stepKey: 'process', phase: 'past', pending: 0, saved: 3, skipped: 1 },
      { stepKey: 'planning', phase: 'current', pending: 2, saved: 1, skipped: 1 },
      { stepKey: 'production', phase: 'future', pending: 4, saved: 0, skipped: 0 },
    ])
    const filtered = (filter: HandoffRowFilter) => detail.rows.filter(r => progress.matches(r, filter)).map(r => r.recordId)
    for (const key of Object.keys(progress.counts) as HandoffRowFilter[]) {
      expect(filtered(key)).toHaveLength(progress.counts[key])
    }
    expect(filtered('mine')).toEqual(['handler'])
    expect(filtered('pending')).toEqual(['handler', 'reader'])
    for (const key of ['saved', 'skipped', 'missing', 'withdrawn', 'voided'] as const) {
      expect(filtered(key)).toEqual([key])
    }
  })

  it('does not infer completion or unseen rows from delivery, write rights or entirely handled visible rows', () => {
    const detail = batch([row('only-visible', 'saved', { canCorrect: true })])
    const progress = handoffProgress(detail)!
    expect(progress.counts).toMatchObject({ all: 1, saved: 1, pending: 0, mine: 0 })
    expect(progress.steps[1].phase).toBe('current')
    expect(progress.matches(row('hidden'), 'all')).toBe(false)
    expect(progress.matches(row('only-visible', 'pending', { canHandle: true }), 'mine')).toBe(false)
    detail.notification = { status: 'failed', stepKey: 'production' }
    detail.canComplete = true
    expect(handoffProgress(detail)?.steps).toEqual(progress.steps)
  })

  it('retains no handling chain when the endpoint returned no readable rows', () => {
    const progress = handoffProgress(batch([]))!
    expect(progress.steps).toEqual([])
    expect(progress.active).toBe(0)
    expect(Object.values(progress.counts).every(count => count === 0)).toBe(true)
    expect(progress.matches(row('hidden'), 'all')).toBe(false)
  })

  it('requires an explicit handling grant on an available pending row, independent of other permissions', () => {
    const detail = batch([
      row('owner', 'pending', { canCorrect: true, canVoid: true, canWithdraw: true }),
      row('unavailable', 'pending', { canHandle: true, missing: true }),
      row('inactive', 'pending', { canHandle: true, status: 'withdrawn' }),
      row('handled', 'saved', { canHandle: true }),
      row('truthy', 'pending', { canHandle: 'true' as unknown as boolean }),
    ])
    expect(handoffProgress(detail)?.counts).toMatchObject({ pending: 2, mine: 0, saved: 1, missing: 1, withdrawn: 1 })
  })

  it.each(['creating', 'pending', 'returned', 'blocked', 'completed'] as const)(
    'keeps a %s entry gate waiting, even with a stale handling grant', status => {
      const detail = batch([row('handler', 'pending', { canHandle: true })], {
        stepKey: 'process', flows: { entry: flow(status), completionCc: null },
      })
      detail.rows[0].steps[0].status = 'pending'
      const progress = handoffProgress(detail)!
      expect(progress.steps.map(step => step.phase)).toEqual(['waiting', 'future', 'future'])
      expect(progress.counts).toMatchObject({ pending: 1, mine: 0 })
      expect(progress.matches(detail.rows[0], 'mine')).toBe(false)
    },
  )

  it('accepts release or no configured entry, ignoring the independent completion notice', () => {
    for (const entry of [null, flow('released')]) {
      const detail = batch([row('handler', 'pending', { canHandle: true })], {
        flows: { entry, completionCc: flow('blocked', 'completion_cc') },
      })
      const progress = handoffProgress(detail)!
      expect(progress.steps[1].phase).toBe('current')
      expect(progress.counts.mine).toBe(1)
    }
  })

  it('closes only the recorded step when a batch ended early with no active items', () => {
    const detail = batch([row('void', 'saved', { status: 'voided' })], { status: 'completed' })
    const progress = handoffProgress(detail)!
    expect(progress.steps.map(step => step.phase)).toEqual(['past', 'closed', 'future'])
    expect(progress.active).toBe(0)
    expect(progress.steps.every(step => step.saved + step.skipped + step.pending === 0)).toBe(true)
    expect(progress.counts).toMatchObject({ voided: 1, mine: 0 })
  })

  it('preserves explicit results after closing and reprojects a correction without changing the old snapshot', () => {
    const item = row('correctable', 'skipped', {
      canCorrect: true, correctableSteps: [{ stepKey: 'planning', editableFields: [] }],
    })
    item.steps.pop()
    const detail = batch([item], { status: 'completed' })
    const previous = handoffProgress(detail)!
    expect(previous.steps[1]).toMatchObject({ phase: 'closed', skipped: 1 })
    item.steps[1].status = 'saved'
    const corrected = handoffProgress(detail)!
    expect(previous.matches(item, 'skipped')).toBe(true)
    expect(corrected.matches(item, 'saved')).toBe(true)
    expect(corrected.counts).toMatchObject({ saved: 1, skipped: 0, mine: 0 })
    expect(corrected.steps[1]).toMatchObject({ phase: 'closed', saved: 1 })
  })

  it('never counts a closed row as mine, even if its supplied outcome and handling grant are stale', () => {
    const detail = batch([row('stale', 'pending', { canHandle: true })], { status: 'completed' })
    expect(handoffProgress(detail)?.counts).toMatchObject({ mine: 0, pending: 1 })
  })

  it('does not read or expose names, results, field values, audit details, record or project identifiers', () => {
    const item = row('fixture-id', 'saved')
    const detail = batch([item])
    const unexpectedRead = () => { throw new Error('unexpected detail read') }
    for (const key of ['displayName', 'editableFields', 'correctableSteps', 'audit']) {
      Object.defineProperty(item, key, { get: unexpectedRead })
    }
    Object.defineProperty(item.steps[1], 'result', { get: unexpectedRead })
    const progress = handoffProgress(detail)!
    expect(progress.matches(item, 'saved')).toBe(true)
    expect(Object.keys(progress).sort()).toEqual(['active', 'counts', 'matches', 'steps'])
    expect(JSON.stringify(progress)).not.toContain('fixture-')
  })

  const invalid: [string, (detail: HandoffBatch) => void][] = [
    ['missing rows', detail => { Reflect.deleteProperty(detail, 'rows') }],
    ['missing row', detail => { Reflect.deleteProperty(detail.rows, 0) }],
    ['missing steps', detail => { Reflect.deleteProperty(detail.rows[0], 'steps') }],
    ['missing step', detail => { Reflect.deleteProperty(detail.rows[1].steps, 1) }],
    ['empty steps', detail => { detail.rows[0].steps = [] }],
    ['blank step key', detail => { detail.rows[0].steps[0].stepKey = ' ' }],
    ['unknown cursor', detail => { detail.stepKey = 'not-in-chain' }],
    ['duplicate step', detail => { detail.rows[0].steps[0].stepKey = 'planning' }],
    ['different order', detail => { detail.rows[1].steps.reverse() }],
    ['shorter chain', detail => { detail.rows[1].steps.pop() }],
    ['missing availability', detail => { Reflect.deleteProperty(detail.rows[1], 'missing') }],
    ['blank record ID', detail => { detail.rows[1].recordId = ' ' }],
    ['duplicate record ID', detail => { detail.rows[1].recordId = detail.rows[0].recordId }],
    ['unknown batch status', detail => { Object.assign(detail, { status: 'archived' }) }],
    ['unknown row status', detail => { Object.assign(detail.rows[1], { status: 'archived' }) }],
    ['unknown step outcome', detail => { Object.assign(detail.rows[1].steps[2], { status: 'approved' }) }],
    ['unexpected entry phase', detail => { detail.flows = { entry: flow('released', 'completion_cc'), completionCc: null } }],
    ['missing entry', detail => { Object.assign(detail, { flows: {} }) }],
    ['unknown entry status', detail => {
      detail.flows = { entry: Object.assign(flow('pending'), { status: 'unknown' }), completionCc: null }
    }],
  ]
  it.each(invalid)('declines an ambiguous payload with %s', (_, invalidate) => {
    const detail = batch([row('one'), row('two')])
    invalidate(detail)
    expect(handoffProgress(detail)).toBeNull()
  })
})
