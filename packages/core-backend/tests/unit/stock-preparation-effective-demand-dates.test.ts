import assert from 'node:assert/strict'
import { test } from 'vitest'
import { computeEffectiveDemandDates, resolveDemandDateParents } from '../../src/multitable/stock-preparation-effective-demand-dates'
import type { DemandDateRow } from '../../src/multitable/stock-preparation-effective-demand-dates'

test('direct parent, lead edit, manual override and clear in an unordered BOM', () => {
  const root = { recordId: '1', demandDate: '2026-12-20' }
  const middle: DemandDateRow = { recordId: '2', parentRecordId: '1', leadTimeDays: 3 }
  const leaf = { recordId: '3', parentRecordId: '2', leadTimeDays: 2 }
  const rows = [leaf, middle, root]
  const values = () => computeEffectiveDemandDates(rows).map(r => [r.effectiveDemandDate, r.status])
  assert.deepEqual(values(), [['2026-12-15', 'calculated'], ['2026-12-17', 'calculated'], ['2026-12-20', 'manual']])
  middle.leadTimeDays = 4
  assert.deepEqual(values(), [['2026-12-14', 'calculated'], ['2026-12-16', 'calculated'], ['2026-12-20', 'manual']])
  middle.demandDate = '2026-12-18'
  assert.deepEqual(values(), [['2026-12-16', 'calculated'], ['2026-12-18', 'manual'], ['2026-12-20', 'manual']])
  middle.demandDate = ''
  assert.deepEqual(values(), [['2026-12-14', 'calculated'], ['2026-12-16', 'calculated'], ['2026-12-20', 'manual']])
})

test('reparent one occurrence; preserve human fields, same-code sibling date and replay', () => {
  const rows = [
    { recordId: '1', demandDate: '2026-12-20' },
    { recordId: '2', parentRecordId: '1', leadTimeDays: 4, materialType: 'steel', blankType: 'bar', stockPreparationStatus: 'ready' },
    { recordId: '3', parentRecordId: '2', leadTimeDays: 2, componentCode: 'shared' },
    { recordId: '4', parentRecordId: '1', leadTimeDays: 0 },
    { recordId: '9', parentRecordId: '4', leadTimeDays: 0, componentCode: 'shared' },
  ]
  assert.deepEqual(computeEffectiveDemandDates(rows).map(r => r.effectiveDemandDate?.slice(-2)), ['20', '16', '14', '20', '20'])
  rows[2].parentRecordId = '4'
  const before = structuredClone(rows)
  const result = computeEffectiveDemandDates(rows)
  assert.deepEqual(result.map(r => r.effectiveDemandDate?.slice(-2)), ['20', '16', '18', '20', '20'])
  assert.deepEqual(computeEffectiveDemandDates(rows), result)
  assert.deepEqual(rows, before)
})

test('retains last valid date only for display and never propagates it on replay', () => {
  const rows = [
    { recordId: 'root', demandDate: '2028-03-01' },
    { recordId: 'part', parentRecordId: 'root', previousEffectiveDemandDate: '2028-02-29' },
    { recordId: 'leaf', parentRecordId: 'part', leadTimeDays: 1, previousEffectiveDemandDate: '2028-02-28' },
    { recordId: 'orphan', parentRecordId: 'absent', leadTimeDays: 0, previousEffectiveDemandDate: '2027-02-29' },
  ]
  const results = computeEffectiveDemandDates(rows)
  assert.deepEqual(results.slice(1).map(r => [r.valid, r.effectiveDemandDate, r.reason]), [
    [false, '2028-02-29', 'lead_days_missing'], [false, '2028-02-28', 'parent_needs_review'], [false, null, 'parent_missing'],
  ])
  assert.deepEqual(computeEffectiveDemandDates(rows.map((r, i) => ({ ...r, previousEffectiveDemandDate: results[i].effectiveDemandDate }))), results)
  rows[1].leadTimeDays = 1
  const repaired = computeEffectiveDemandDates(rows)
  assert.deepEqual(repaired.slice(1, 3).map(r => [r.effectiveDemandDate, r.valid]), [['2028-02-29', true], ['2028-02-28', true]])
})

test('isolates ambiguous occurrences and cycles, including manual values on cycle members', () => {
  const rows = [
    { recordId: 'a', parentRecordId: 'b', leadTimeDays: 2, previousEffectiveDemandDate: '2026-12-10' },
    { recordId: 'b', parentRecordId: 'a', demandDate: '2026-12-20' },
    { recordId: 'c', parentRecordId: 'b', leadTimeDays: 0 },
    { recordId: 'duplicate', demandDate: '2026-12-21' },
    { recordId: 'duplicate', demandDate: '2026-12-22' },
    { recordId: 'ambiguous-child', parentRecordId: 'duplicate', leadTimeDays: 1 },
    { recordId: 'ambiguous-link', parentAmbiguous: true, demandDate: '2026-12-21' },
    { recordId: '', demandDate: '2026-12-21' },
    { recordId: 'good', demandDate: '2026-12-25' },
    { recordId: 'good-child', parentRecordId: 'good', leadTimeDays: 1 },
  ]
  const results = computeEffectiveDemandDates(rows)
  assert.deepEqual(results.map(r => r.reason), ['cycle', 'cycle', 'parent_needs_review', 'record_id_ambiguous', 'record_id_ambiguous',
    'parent_ambiguous', 'parent_ambiguous', 'record_id_missing', null, null])
  assert.deepEqual(results.slice(0, 8).map(r => r.valid), Array(8).fill(false))
  assert.equal(results[0].effectiveDemandDate, '2026-12-10')
  assert.equal(results[9].effectiveDemandDate, '2026-12-24')
})

test('validates manual dates, whole natural days and date arithmetic on boundaries', () => {
  const calc = (date: unknown, lead: unknown) => computeEffectiveDemandDates([
    { recordId: 'root', demandDate: date },
    { recordId: 'child', parentRecordId: 'root', leadTimeDays: lead },
  ])
  for (const bad of ['2027-02-29', '2026-02-30', '2026-07-04T00:00:00Z', '2026-7-4', false]) {
    assert.deepEqual(calc(bad, 1).map(r => r.reason), ['manual_date_invalid', 'parent_needs_review'])
  }
  for (const bad of [false, '2', -1, 0.5, Infinity, NaN]) {
    assert.equal(calc('2026-01-01', bad)[1].reason, 'lead_days_invalid')
  }
  assert.equal(calc('2026-01-01', 1)[1].effectiveDemandDate, '2025-12-31')
  assert.equal(calc('2026-03-09', 2)[1].effectiveDemandDate, '2026-03-07')
  assert.equal(calc('2028-03-01', 1)[1].effectiveDemandDate, '2028-02-29')
  assert.equal(calc('2028-03-01', 0)[1].effectiveDemandDate, '2028-03-01')
  assert.equal(calc('0000-01-01', 1)[1].reason, 'date_out_of_range')
  assert.equal(calc('2026-01-01', Number.MAX_SAFE_INTEGER)[1].reason, 'date_out_of_range')
})

test('arbitrary input order and depth do not depend on the process call stack', () => {
  const rows: DemandDateRow[] = Array.from({ length: 15000 }, (_, i) => ({ recordId: String(i), parentRecordId: String(i - 1), leadTimeDays: 0 }))
  rows[0].demandDate = '2026-12-20'
  const results = computeEffectiveDemandDates(rows.reverse())
  assert.equal(results.length, rows.length)
  assert.ok(results.every(r => r.valid && r.effectiveDemandDate === '2026-12-20'))
})

test('resolves physical PLM occurrence paths across shared components and ignores inactive predecessors', () => {
  const rows = [
    { recordId: 'x', path: ' [ "x" ] ', demandDate: '2026-12-20' },
    { recordId: 'y', path: ['y'], demandDate: '2026-12-30' },
    { recordId: 'cx', path: ['x', 'common'], leadTimeDays: 1 },
    { recordId: 'cy', path: '["y","common"]', leadTimeDays: 1 },
    { recordId: 'cx-old', path: ['x', 'common'], active: false, demandDate: '2025-01-01' },
    { recordId: 'lx', path: ['x', 'common', 'part'], leadTimeDays: 2 },
    { recordId: 'ly', path: ['y', 'common', 'part'], leadTimeDays: 2 },
  ]
  const inputs = resolveDemandDateParents(rows)
  assert.deepEqual(inputs.map(r => r.parentRecordId ?? null), [null, null, 'x', 'y', null, 'cx', 'cy'])
  const dates = computeEffectiveDemandDates(inputs)
  assert.deepEqual(dates.map(r => r.effectiveDemandDate), ['2026-12-20', '2026-12-30', '2026-12-19', '2026-12-29', null, '2026-12-17', '2026-12-27'])
  assert.equal(dates[4].reason, 'record_inactive')
})

test('manual bindings take precedence, missing/virtual parents and duplicate PLM paths never resolve by code', () => {
  const rows = [
    { recordId: 'x', path: ['x'], demandDate: '2026-12-20', componentCode: 'common' },
    { recordId: 'duplicate1', path: ['y'], demandDate: '2026-12-30' },
    { recordId: 'duplicate2', path: ['y'], demandDate: '2026-12-20' },
    { recordId: 'ambiguous', path: ['y', 'part'], leadTimeDays: 1, parentComponentCode: 'common' },
    { recordId: 'manual', manualRow: true, path: ['y', 'part'], parentRecordId: 'x', leadTimeDays: 2 },
    { recordId: 'virtual', virtualParent: true, path: ['x', 'part'], leadTimeDays: 0 },
    { recordId: 'missing-link', parentRecordId: 'absent', path: ['x', 'part'], leadTimeDays: 0 },
    { recordId: 'manual-without-link', manualRow: true, path: ['x', 'fake'], leadTimeDays: 0 },
    { recordId: 'missing-path', path: ['absent', 'part'], leadTimeDays: 0, parentComponentCode: 'common' },
    { recordId: 'invalid-path', path: '["x",null]', leadTimeDays: 0, parentComponentCode: 'common' },
  ]
  const inputs = resolveDemandDateParents(rows)
  const dates = computeEffectiveDemandDates(inputs)
  assert.deepEqual(dates.map(r => r.reason), [null, 'parent_ambiguous', 'parent_ambiguous', 'parent_ambiguous', null,
    'parent_missing', 'parent_missing', 'parent_missing', 'parent_missing', 'parent_missing'])
  assert.equal(dates[4].effectiveDemandDate, '2026-12-18')
  assert.deepEqual(resolveDemandDateParents(rows), inputs)
})

test('normalizes stored date cells in the grid business timezone before calendar-day arithmetic', () => {
  const rows = [
    { recordId: 'root', path: ['x'], demandDate: '2026-12-19 16:00:00+00' },
    { recordId: 'child', path: ['x', 'p'], leadTimeDays: 1 },
    { recordId: 'manual', demandDate: '2026年12月18日' },
    { recordId: 'bad', path: ['x', 'q'], demandDate: '2026/2/30', leadTimeDays: 1, previousEffectiveDemandDate: '2026/12/14' },
  ]
  const shanghai = computeEffectiveDemandDates(resolveDemandDateParents(rows, 'Asia/Shanghai'))
  assert.deepEqual(shanghai.map(r => [r.effectiveDemandDate, r.reason]), [['2026-12-20', null], ['2026-12-19', null],
    ['2026-12-18', null], ['2026-12-14', 'manual_date_invalid']])
  const utc = computeEffectiveDemandDates(resolveDemandDateParents(rows, 'UTC'))
  assert.deepEqual(utc.slice(0, 2).map(r => r.effectiveDemandDate), ['2026-12-19', '2026-12-18'])
  assert.equal(rows[0].demandDate, '2026-12-19 16:00:00+00')
})
