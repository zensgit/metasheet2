import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import {
  parseStockPreparationSnapshotDiffRowsResult,
  type StockPreparationSnapshotDiffRow,
} from '../src/services/integration/stockPreparation/bomSnapshotDiff'
import {
  groupSnapshotDiffRows, snapshotDiffGroupIds, type SnapshotDiffGroup,
} from '../src/services/integration/stockPreparation/snapshotDiffGroups'

const require = createRequire(import.meta.url)
const backendDiff = require('../../../plugins/plugin-integration-core/lib/stock-preparation-snapshot-diff.cjs') as {
  planBomSnapshotDiffForReview(input: object): { diffs: unknown[] }
}

function row(
  diffType: StockPreparationSnapshotDiffRow['diffType'],
  changeTypes: StockPreparationSnapshotDiffRow['changeTypes'],
  reviewStatus: StockPreparationSnapshotDiffRow['reviewStatus'] = 'held',
  rowCount = 1,
): StockPreparationSnapshotDiffRow {
  return { diffId: 'stockprep_diff_0000000000000001', diffType, reviewStatus, changeTypes, rowCount, keyFingerprint: null }
}

function expectRowGroups(record: StockPreparationSnapshotDiffRow, expected: SnapshotDiffGroup[]) {
  for (const id of snapshotDiffGroupIds) {
    const { visible, counts } = groupSnapshotDiffRows([record], id, false)
    const included = id === 'all' || expected.includes(id)
    expect(counts[id], id).toBe(included ? 1 : 0)
    expect(visible, id).toEqual(included ? [record] : [])
  }
}

describe('BOM snapshot detail filters', () => {
  const cases: [StockPreparationSnapshotDiffRow, SnapshotDiffGroup[]][] = [
    [row('added', ['added']), ['added']],
    [row('removed', ['removed']), ['removed']],
    [row('changed', ['quantity_changed']), ['quantity']],
    [row('changed', ['spec_changed'], 'ready'), ['spec', 'parameters']],
    [row('changed', ['quantity_changed', 'spec_changed']), ['quantity', 'spec', 'parameters']],
    [row('changed', ['unit_changed']), ['parameters']],
    [row('changed', ['version_changed']), ['parameters']],
    [row('changed', ['component_code_changed']), ['parameters']],
    [row('changed', ['material_changed']), ['parameters']],
    [row('changed', ['path_changed']), ['structure']],
    [row('changed', ['parent_changed']), ['structure']],
    [row('changed', ['source_fingerprint_changed']), ['source']],
    [row('changed', ['invalid_qty']), ['issues']],
    [row('added', ['added', 'missing_child_bom']), ['added', 'issues']],
    [row('held', ['duplicate_path_key'], 'held', 5), ['issues']],
    [row('held', ['missing_path_key']), ['issues']],
    [row('unchanged', [], 'ready'), ['unchanged']],
  ]
  it.each(cases)('classifies %j into %j', expectRowGroups)

  const inconsistent: [StockPreparationSnapshotDiffRow, SnapshotDiffGroup[]][] = [
    [row('held', [], 'ready'), ['issues']],
    [row('changed', []), ['issues']],
    [row('unchanged', [], 'held'), ['issues']],
    [row('unchanged', [], 'ready', 2), ['issues']],
    [row('unchanged', ['quantity_changed'], 'ready'), ['quantity', 'issues']],
    [row('changed', ['added']), ['added', 'issues']],
    [row('changed', ['removed']), ['removed', 'issues']],
    [row('added', []), ['added', 'issues']],
    [row('removed', ['added']), ['added', 'removed', 'issues']],
    [row('added', ['added', 'quantity_changed']), ['added', 'quantity', 'issues']],
    [row('changed', ['version_changed'], 'held', 0), ['parameters', 'issues']],
  ]
  it.each(inconsistent)('retains all identifiable categories for inconsistent record %j', expectRowGroups)

  it('intersects filters and counts whole records once per group, preserving input order and identity', () => {
    const first = row('changed', ['material_changed', 'unit_changed', 'quantity_changed', 'spec_changed', 'material_changed'])
    const second = row('changed', ['version_changed', 'source_fingerprint_changed'], 'ready')
    const third = row('changed', ['parent_changed', 'unit_changed'])
    const aggregate = row('held', ['duplicate_path_key'], 'held', 5)
    const rows = Object.freeze([first, second, third, aggregate])
    for (const record of rows) {
      Object.freeze(record.changeTypes)
      Object.freeze(record)
    }
    const counts = { all: 4, added: 0, removed: 0, quantity: 1, spec: 1, parameters: 3, structure: 1, source: 1, issues: 1, unchanged: 0 }
    for (const id of snapshotDiffGroupIds) {
      for (const heldOnly of [true, false]) {
        const result = groupSnapshotDiffRows(rows, id, heldOnly)
        expect(result.counts).toEqual(counts)
        expect(result.heldCount).toBe(3)
      }
    }
    const filtered = groupSnapshotDiffRows(rows, 'parameters', true).visible
    expect(filtered).toHaveLength(2)
    expect(filtered[0]).toBe(first)
    expect(filtered[1]).toBe(third)
    expect(groupSnapshotDiffRows(rows, 'source', true).visible).toEqual([])
    expect(groupSnapshotDiffRows(rows, 'all', false).visible).toEqual(rows)
    expect(groupSnapshotDiffRows(rows, 'issues', true).visible).toEqual([aggregate])
    expect(groupSnapshotDiffRows([], 'all', false)).toEqual({
      counts: { all: 0, added: 0, removed: 0, quantity: 0, spec: 0, parameters: 0, structure: 0, source: 0, issues: 0, unchanged: 0 },
      visible: [], heldCount: 0,
    })
  })

  it('groups the parsed output of the plugin planner for a synthetic two-batch comparison', () => {
    const previous = { pathKey: 'part', childDrawingNo: 'part', designQty: 3, material: 'A', spec: 'old', sourceFingerprint: 'one' }
    const specOnly = { pathKey: 'spec', childDrawingNo: 'spec', designQty: 1, spec: 'old' }
    const stable = { pathKey: 'stable', designQty: 1 }
    const moved = { pathKey: 'from', childDrawingNo: 'movable', designQty: 1 }
    const plan = backendDiff.planBomSnapshotDiffForReview({
      previousSnapshotBatchId: 'before', currentSnapshotBatchId: 'after',
      previousLines: [previous, specOnly, stable, moved, { pathKey: 'gone', designQty: 2 }],
      currentLines: [
        { ...previous, designQty: 4, material: 'B', spec: 'new', sourceFingerprint: 'two' },
        { ...specOnly, spec: 'new' }, stable,
        { ...moved, pathKey: 'to' }, { pathKey: 'new', designQty: 0, missingChildBom: true },
        { pathKey: 'duplicate', designQty: 1 }, { pathKey: 'duplicate', designQty: 2 },
      ],
    })
    const { rows } = parseStockPreparationSnapshotDiffRowsResult({ rows: plan.diffs })
    const specs = groupSnapshotDiffRows(rows, 'spec', false).visible
    expect(specs).toHaveLength(2)
    expect(specs).toEqual(expect.arrayContaining([
      expect.objectContaining({ diffType: 'changed', changeTypes: ['spec_changed'], reviewStatus: 'ready' }),
      expect.objectContaining({ changeTypes: expect.arrayContaining(['spec_changed', 'quantity_changed']), reviewStatus: 'held' }),
    ]))
    const result = groupSnapshotDiffRows(rows, 'issues', true)
    expect(result.counts).toEqual({
      all: 7, added: 1, removed: 1, quantity: 1, spec: 2, parameters: 2, structure: 1, source: 1, issues: 2, unchanged: 1,
    })
    expect(result.heldCount).toBe(5)
    expect(result.visible).toEqual(expect.arrayContaining([
      expect.objectContaining({ diffType: 'added', changeTypes: ['added', 'invalid_qty', 'missing_child_bom'] }),
      expect.objectContaining({ diffType: 'held', rowCount: 2 }),
    ]))
  })
})
