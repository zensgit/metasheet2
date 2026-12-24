import { describe, expect, it } from 'vitest'
import { previewQuantityTrial, type TrialInput, type TrialLine } from '../src/services/integration/stockPreparation/quantityTrial'
import { quantityTrialSeed } from '../src/services/integration/stockPreparation/proposalDisposition'

function line(id: number, quantity: number, extra: Partial<TrialLine> = {}): TrialLine {
  return { id, quantity, state: 'open', included: true, spec: '', ...extra }
}
function trial(changes: Partial<TrialInput> = {}) {
  return previewQuantityTrial({
    lines: [line(1, 2)], incoming: 5, incomingSpec: '', mode: 'compare', verified: true,
    treatment: 'unset', reductions: {}, ...changes,
  })
}

describe('local batch quantity comparison', () => {
  it('only seeds the current numeric pair and its own explicit model change', () => {
    const record = {
      recordId: 'private', present: true, key: 'private', dispositionCheck: 'verified' as const,
      humanColumnsPresent: { stockPreparationStatus: false, procurementDone: false },
      fields: { totalQuantity: { before: 4, after: 6 }, componentSpec: { before: 'A', after: 'B' } },
    }
    expect(quantityTrialSeed(record)).toEqual({ before: 4, after: 6, oldSpec: 'A', newSpec: 'B' })
    expect(quantityTrialSeed({ ...record, fields: { totalQuantity: record.fields.totalQuantity } })).toEqual({ before: 4, after: 6 })
    expect(quantityTrialSeed({ ...record, present: false })).toBeNull()
    expect(quantityTrialSeed({ ...record, dispositionCheck: undefined })).toBeNull()
    expect(quantityTrialSeed({ ...record, dispositionCheck: 'manual' })).toBeNull()
    expect(quantityTrialSeed({ ...record, humanColumnsPresent: { stockPreparationStatus: false, procurementDone: true } })).toBeNull()
    expect(quantityTrialSeed({ ...record, fields: { ...record.fields, unknown: { before: 1, after: 2 } } })).toBeNull()
    expect(quantityTrialSeed({ ...record, key: ' ' })).toBeNull()
    expect(quantityTrialSeed({ ...record, recordId: '' })).toBeNull()
    expect(quantityTrialSeed({ ...record, fields: { ...record.fields, componentSpec: { before: 'A' } } })).toBeNull()
    for (const before of [undefined, '4', 0, -1, 6, 1.5, Infinity]) {
      expect(quantityTrialSeed({ ...record, fields: { totalQuantity: { before, after: 6 } } })).toBeNull()
    }
  })

  it('distinguishes a new total from an independent addition and never mutates the source', () => {
    const lines = [line(1, 2, { state: 'completed', spec: 'A' })]
    const copy = structuredClone(lines)
    const increase = trial({ lines, incomingSpec: 'A' })
    expect(increase).toMatchObject({ problem: null, basis: 2, delta: 3, total: 5 })
    expect(increase.lines.map(item => item.quantity)).toEqual([2, 3])
    const extra = trial({ lines, mode: 'independent', incomingSpec: 'B', treatment: 'all' })
    expect(extra).toMatchObject({ problem: null, basis: 0, delta: 5, total: 7 })
    expect(extra.lines).toEqual([
      { id: 1, state: 'completed', quantity: 2, spec: 'A' },
      { id: null, state: 'open', quantity: 5, spec: 'B' },
    ])
    expect(lines).toEqual(copy)
  })

  it('does not use recency or matching model to decide between independent batches', () => {
    const first = line(1, 2, { included: false })
    const second = line(2, 5, { included: false })
    const compare = (a: boolean, b: boolean) => trial({
      lines: [{ ...first, included: a }, { ...second, included: b }], incoming: 6,
    })
    expect(compare(false, false)).toMatchObject({ problem: 'basis', basis: null, total: null, lines: [] })
    expect(compare(true, false)).toMatchObject({ basis: 2, delta: 4, total: 11 })
    expect(compare(false, true)).toMatchObject({ basis: 5, delta: 1, total: 8 })
    expect(compare(true, true)).toMatchObject({ problem: 'reduction', basis: 7, delta: -1, total: null })
  })

  it('adds independently without requiring the old status or reusing a comparison deduction', () => {
    const lines = [line(1, 4, { state: 'unknown', spec: 'A' }), line(2, 2, { spec: 'B' })]
    const addition = { lines, mode: 'independent' as const, incomingSpec: 'C', incoming: 1 }
    expect(trial(addition)).toEqual({
      problem: null, basis: 0, delta: 1, total: 7,
      lines: [
        { id: 1, quantity: 4, spec: 'A', state: 'unknown' },
        { id: 2, quantity: 2, spec: 'B', state: 'open' },
        { id: null, quantity: 1, spec: 'C', state: 'open' },
      ],
    })
    expect(trial({ ...addition, reductions: { 2: 1 } })).toMatchObject({ problem: 'reduction', total: null, lines: [] })
    expect(trial({ ...addition, incoming: 0 })).toMatchObject({ problem: 'invalid', total: null, lines: [] })
  })

  it('requires an explicit choice of model and protects completed quantities on every branch', () => {
    const old = line(1, 4, { state: 'completed', spec: 'A' })
    const scenario = { lines: [old], incomingSpec: 'B', incoming: 6 }
    expect(trial(scenario).problem).toBe('spec')
    expect(trial({ ...scenario, treatment: 'all' })).toMatchObject({ problem: 'protected', lines: [] })
    const result = trial({ ...scenario, treatment: 'increment' })
    expect(result.lines).toEqual([
      { id: 1, quantity: 4, spec: 'A', state: 'completed' },
      { id: null, quantity: 2, spec: 'B', state: 'open' },
    ])
    const open = line(1, 4, { spec: 'A' })
    expect(trial({ ...scenario, lines: [open], treatment: 'all' }).lines.map(row => row.spec)).toEqual(['B', 'B'])
    expect(trial({ ...scenario, lines: [open], mode: 'independent', treatment: 'all' }).lines.map(row => row.spec)).toEqual(['A', 'B'])
  })

  it('compares 8 and 5 against the verified total 6, never against just the 2 matching units', () => {
    const lines = [line(1, 4, { spec: 'A', state: 'completed' }), line(2, 2, { spec: 'B' })]
    const base = { lines, incomingSpec: 'B' }
    expect(trial({ ...base, incoming: 8, treatment: 'increment' })).toMatchObject({ basis: 6, delta: 2, total: 8 })
    expect(trial(base)).toMatchObject({ problem: 'reduction', basis: 6, delta: -1, total: null })
    expect(trial({ ...base, reductions: { 1: 1 } }).problem).toBe('protected')
    expect(trial({ ...base, incoming: 3 }).problem).toBe('protected')
    expect(trial({ ...base, reductions: { 2: 1 } }).lines).toEqual([
      { id: 1, quantity: 4, spec: 'A', state: 'completed' },
      { id: 2, quantity: 1, spec: 'B', state: 'open' },
    ])
  })

  it.each([4, 3])('requires an explicit model decision when four open A units become %i B units', incoming => {
    const scenario: Partial<TrialInput> = {
      lines: [line(1, 4, { spec: 'A' })], incoming, incomingSpec: 'B',
      reductions: incoming === 4 ? {} : { 1: 1 },
    }
    for (const treatment of ['unset', 'increment'] as const) {
      expect(trial({ ...scenario, treatment })).toMatchObject({ problem: 'spec', lines: [], total: null })
    }
    expect(trial({ ...scenario, treatment: 'keep' }).lines).toEqual([
      { id: 1, quantity: incoming, spec: 'A', state: 'open' },
    ])
    expect(trial({ ...scenario, treatment: 'all' }).lines).toEqual([
      { id: 1, quantity: incoming, spec: 'B', state: 'open' },
    ])
  })

  it('does not reuse an increase decision for retained stock or convert completed or removed units', () => {
    const lines = [
      line(1, 2, { state: 'completed', spec: 'A' }), line(2, 3, { spec: 'C' }),
      line(3, 2, { spec: 'B' }), line(4, 3, { spec: 'D', included: false, state: 'unknown' }),
    ]
    const change = { lines, incomingSpec: 'B', incoming: 5, reductions: { 2: 2 } }
    expect(trial(change).problem).toBe('spec')
    expect(trial({ ...change, treatment: 'all' }).problem).toBe('protected')
    expect(trial({ ...change, treatment: 'keep' }).lines.map(item => item.spec)).toEqual(['A', 'C', 'B', 'D'])
    expect(trial({ ...change, incoming: 4, reductions: { 2: 3 } })).toMatchObject({ problem: null, total: 7 })
    const onlyCompleted = { ...change, incoming: 2, reductions: { 2: 3, 3: 2 } }
    expect(trial(onlyCompleted).problem).toBe('spec')
    expect(trial({ ...onlyCompleted, treatment: 'all' }).problem).toBe('protected')
    expect(trial({ ...onlyCompleted, treatment: 'keep' }).total).toBe(5)
    const open = { ...change, lines: lines.slice(1), incoming: 2, reductions: { 2: 3 } }
    expect(trial(open).lines.map(item => item.spec)).toEqual(['C', 'B', 'D'])
    expect(trial({ ...open, treatment: 'all' }).lines.map(item => item.spec)).toEqual(['C', 'B', 'D'])
    expect(trial({ ...open, incoming: 0, reductions: { 2: 3, 3: 2 } }).total).toBe(3)
    expect(trial({ ...open, incoming: 7, reductions: {}, treatment: 'keep' }).problem).toBe('spec')
  })

  it('cannot bypass a known model change by clearing both models', () => {
    expect(trial({ requireSpec: true }).problem).toBe('spec')
    expect(trial({ requireSpec: true, mode: 'independent' }).problem).toBe('spec')
    expect(trial({ requireSpec: true, incoming: 0, reductions: { 1: 2 } }).total).toBe(0)
  })

  it('converts only retained open units after splitting a reduction across two models', () => {
    const lines = [
      line(1, 2, { spec: 'B', state: 'completed' }), line(2, 3, { spec: 'A' }),
      line(3, 1, { spec: 'C' }), line(4, 4, { spec: 'D', state: 'completed', included: false }),
    ]
    const change = { lines, incoming: 4, incomingSpec: 'B', reductions: { 2: 1, 3: 1 } }
    expect(trial(change)).toMatchObject({ problem: 'spec', total: null, lines: [] })
    expect(trial({ ...change, treatment: 'all' })).toEqual({
      problem: null, basis: 6, delta: -2, total: 8,
      lines: [
        { id: 1, quantity: 2, spec: 'B', state: 'completed' },
        { id: 2, quantity: 2, spec: 'B', state: 'open' },
        { id: 3, quantity: 0, spec: 'C', state: 'open' },
        { id: 4, quantity: 4, spec: 'D', state: 'completed' },
      ],
    })
  })

  it('uses only the validated deductions and reads each allocation once', () => {
    const lines = [line(1, 4, { state: 'completed' }), line(2, 2)]
    let reads = 0
    const reductions = Object.defineProperty({ get 2() { return ++reads } }, '1', { value: 2 })
    const result = trial({ lines, reductions })
    expect(result.lines.map(item => item.quantity)).toEqual([4, 1])
    expect(result.total).toBe(5)
    expect(reads).toBe(1)
  })

  it('rejects stale, unallocated and excessive deductions and preserves unselected quantities', () => {
    const lines = [line(1, 4), line(2, 2), line(3, 9, { included: false })]
    const invalid: TrialInput['reductions'][] = [{ 1: 2 }, { 3: 1 }, { 9: 1 }, { 1: -1 }, { 1: 0.5 }]
    for (const reductions of invalid) {
      expect(trial({ lines, reductions }).problem).toBe('reduction')
    }
    const allocated = trial({ lines, incoming: 3, reductions: { 1: 1, 2: 2 } })
    expect(allocated.total).toBe(12)
    expect(allocated.lines.map(row => row.quantity)).toEqual([3, 0, 9])
    expect(trial({ lines, incoming: 0, reductions: { 1: 4, 2: 2 } }).total).toBe(9)
  })

  it('returns no inferred quantities before verification or on malformed input', () => {
    const bad: Partial<TrialInput>[] = [
      { verified: false }, { lines: [] }, { incoming: NaN }, { incoming: 1.4 }, { incoming: -1 },
      { lines: [line(1, 2), line(1, 3)] }, { lines: [line(1, 2, { state: 'unknown' })] },
      { incoming: Number.MAX_SAFE_INTEGER, mode: 'independent' }, { lines: [line(1, Number.MAX_SAFE_INTEGER), line(2, 1)] },
    ]
    for (const input of bad) {
      const result = trial(input)
      expect(result.problem).not.toBeNull()
      expect(result).toMatchObject({ basis: null, delta: null, total: null, lines: [] })
    }
  })
})
