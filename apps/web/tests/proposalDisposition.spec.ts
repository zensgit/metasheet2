import { describe, expect, it } from 'vitest'
import { defaultPlan, evaluateDisposition } from '../src/services/integration/stockPreparation/materialDisposition'
import {
  assessProposalRecord, proposalDisposition, proposalFieldLevels, proposalPageGuard, quantityTrialSeed, totalQuantityDelta,
} from '../src/services/integration/stockPreparation/proposalDisposition'
import type { StockPrepChangePlanProposal } from '../src/services/integration/stockPreparation/refreshChangePlan'

const record = {
  recordId: 'not-for-the-editor',
  key: 'synthetic-material-key',
  dispositionCheck: 'verified' as const,
  present: true,
  humanColumnsPresent: { notes: false, stockPreparationStatus: false },
  fields: { sourceVersion: { before: 'old', after: 'new' } },
}

describe('proposal rows to material disposition', () => {
  it('gives the same source record different suggestions by order without copying identifiers and cells', () => {
    const row = proposalDisposition(record, false)
    expect(row).toEqual({ rowCount: 1, reviewStatus: 'held', diffType: 'changed', changeTypes: ['version_changed'] })
    expect(evaluateDisposition(row, defaultPlan('std')).level).toBe('warn')
    expect(evaluateDisposition(row, defaultPlan('custom')).level).toBe('must')
    expect(evaluateDisposition(row, defaultPlan('spare')).level).toBe('log')
  })

  it('resolves overlapping quantity and specification changes once, at the strictest level', () => {
    const row = proposalDisposition({ ...record, fields: {
      ...record.fields,
      rawQuantity: { before: 2, after: 3 },
      totalQuantity: { before: 4, after: 6 },
      componentSpec: { before: 'A', after: 'B' },
    } }, false)
    expect(row.changeTypes).toEqual(['version_changed', 'quantity_changed', 'spec_changed'])
    expect(evaluateDisposition(row, defaultPlan('spare'))).toEqual({ level: 'must', protected: true })
  })

  it.each(['componentCode', 'componentName', 'material', 'sourceVersion'])(
    'does not reduce a %s change to a comparison of quantities or models', key => {
      const identity = { [key]: { before: 'A', after: 'B' } }
      const totalQuantity = { before: 4, after: 6 }
      for (const fields of [
        { totalQuantity, ...identity },
        { ...identity, componentSpec: { before: 'M6', after: 'M8' }, rawQuantity: { before: 2, after: 3 }, totalQuantity },
      ]) {
        const item = { ...record, fields }
        expect(assessProposalRecord(item, null).guard).toBeNull()
        expect(evaluateDisposition(proposalDisposition(item, false), defaultPlan('spare'))).toEqual({ level: 'must', protected: true })
        expect(quantityTrialSeed(item)).toBeNull()
      }
    },
  )

  it('uses only the total when single-level usage also changes, without treating it as a total by itself', () => {
    const rawQuantity = { before: 2, after: 3 }
    const totalQuantity = { before: 4, after: 6 }
    const componentSpec = { before: 'M6', after: 'M8' }
    expect(quantityTrialSeed({ ...record, fields: { rawQuantity, componentSpec } })).toBeNull()
    expect(quantityTrialSeed({ ...record, fields: { rawQuantity, componentSpec, totalQuantity } }))
      .toEqual({ before: 4, after: 6, oldSpec: 'M6', newSpec: 'M8' })
    expect(quantityTrialSeed({ ...record, fields: { rawQuantity, totalQuantity, designUnit: { before: 'kg', after: 'g' } } })).toBeNull()
  })

  it('explains each changed field while keeping the strictest suggestion for the entire record', () => {
    const pair = { before: 'SYN-OLD', after: 'SYN-NEW' }
    const technical = { componentName: pair, componentSpec: pair, material: pair, sourceVersion: pair }
    const config = defaultPlan('spare')
    config.overrides = { material_changed: 'warn', spec_changed: 'warn', version_changed: 'warn' }
    const item = { ...record, fields: technical }
    expect(Object.fromEntries(proposalFieldLevels(item, null, config))).toEqual({
      componentName: 'log', componentSpec: 'warn', material: 'warn', sourceVersion: 'warn',
    })
    expect(evaluateDisposition(proposalDisposition(item, false), config).level).toBe('warn')
    expect(proposalFieldLevels(item, null, defaultPlan('custom')).get('componentName')).toBe('must')

    const combined = { ...record, fields: {
      ...technical, componentCode: pair, rawQuantity: { before: 2, after: 3 }, totalQuantity: { before: 4, after: 6 },
    } }
    // Even a malformed in-memory override cannot lower a protected field.
    config.overrides.quantity_changed = 'log'
    expect(Object.fromEntries(proposalFieldLevels(combined, null, config))).toEqual({
      componentName: 'log', componentSpec: 'warn', material: 'warn', sourceVersion: 'warn',
      componentCode: 'must', rawQuantity: 'must', totalQuantity: 'must',
    })
    expect(evaluateDisposition(proposalDisposition(combined, false), config)).toEqual({ level: 'must', protected: true })
  })

  it('withholds all field suggestions without an active plan or while the page needs review', () => {
    const item = { ...record, fields: { ...record.fields, totalQuantity: { before: 2, after: 5 } } }
    const manual = { sourceVersion: null, totalQuantity: null }
    expect(Object.fromEntries(proposalFieldLevels(item, null, null))).toEqual(manual)
    for (const guard of ['blocked', 'relationship'] as const) {
      expect(Object.fromEntries(proposalFieldLevels(item, guard, defaultPlan('spare')))).toEqual(manual)
    }
    expect(proposalFieldLevels({ ...record, fields: undefined }, null, defaultPlan('spare')).size).toBe(0)
  })

  it('never downgrades a blocked plan, hand-filled or unverified row, ambiguous allocation or unrecognised change', () => {
    for (const row of [
      proposalDisposition(record, true),
      ...[
        { present: false }, { humanColumnsPresent: null }, { humanColumnsPresent: { notes: true } },
        { inContinuation: 'existing' }, { fields: { ...record.fields, unknown: { before: 1, after: 2 } } },
        { fields: { sourceVersion: { before: 'unknown' } } }, { fields: {} },
      ].map(change => proposalDisposition({ ...record, ...change }, false)),
    ]) {
      expect(evaluateDisposition(row, defaultPlan('spare'))).toEqual({ level: 'must', protected: true })
    }
  })

  it('only labels unambiguous integer total differences, with no purchase or delivery assumptions', () => {
    expect(totalQuantityDelta('totalQuantity', 2, 5)).toBe('+3')
    expect(totalQuantityDelta('totalQuantity', 4, 6)).toBe('+2')
    expect(totalQuantityDelta('totalQuantity', 6, 5)).toBe('-1')
    expect(totalQuantityDelta('totalQuantity', 3, 0)).toBe('-3')
    expect(totalQuantityDelta('rawQuantity', 2, 5)).toBeNull()
    for (const bad of [-1, '3', null, undefined, Infinity, Number.NaN, 2.35, 5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(totalQuantityDelta('totalQuantity', bad, 5)).toBeNull()
    }
  })

  it('keeps unknown, absent and human-owned data out of lighter levels and returns only a reason token', () => {
    const config = defaultPlan('spare')
    config.overrides = { material_type_changed: 'warn', blank_type_changed: 'warn', spec_changed: 'warn' }
    const pair = { before: 'SYN-OLD', after: 'SYN-NEW' }
    for (const [guard, change] of [
      ['unverifiedSource', { dispositionCheck: undefined }], ['unverifiedSource', { dispositionCheck: 'manual' }],
      ['missingRecord', { key: '' }], ['missingRecord', { recordId: ' ' }], ['missingRecord', { present: false }],
      ['unverifiedStatus', { humanColumnsPresent: {} }], ['unverifiedStatus', { humanColumnsPresent: { notes: false } }],
      ['unverifiedStatus', { humanColumnsPresent: { stockPreparationStatus: 'false' } }],
      ['unverifiedStatus', { humanColumnsPresent: { stockPreparationStatus: false, notes: null } }],
      ['human', { humanColumnsPresent: { stockPreparationStatus: true } }],
      ['human', { humanColumnsPresent: { stockPreparationStatus: false, notes: true } }],
      ['relationship', { inContinuation: 'SYN-RELATIONSHIP' }],
      ['missingFields', { fields: {} }], ['unknown', { fields: { ...record.fields, extension_syn: pair } }],
      ['humanOwned', { fields: { materialType: pair, ...record.fields } }],
      ['humanOwned', { fields: { blankType: pair, ...record.fields } }],
      ['incomplete', { fields: { ...record.fields, componentName: null } }],
      ['incomplete', { fields: { ...record.fields, componentSpec: { before: 'SYN-OLD' } } }],
      ['incomplete', { fields: { componentSpec: { before: 'SYN-OLD', after: '  ' } } }],
      ['incomplete', { fields: { sourceVersion: { before: 'SYN-OLD', after: null } } }],
      ['incomplete', { fields: { componentName: { before: 'A', after: ' A ' } } }],
      ['incomplete', { fields: { sourceVersion: { before: 'A', after: { value: 'SYN-NEW' } } } }],
      ['incomplete', { fields: { totalQuantity: { before: '4', after: 6 }, ...record.fields } }],
    ] as const) {
      const item = { ...record, ...change }
      const result = assessProposalRecord(item, null)
      expect(result.guard).toBe(guard)
      expect([...proposalFieldLevels(item, null, config)]).toEqual(Object.keys(item.fields).map(key => [key, null]))
      expect(JSON.stringify(result)).not.toMatch(/SYN-|extension_syn|not-for-the-editor|synthetic-material-key/)
      expect(evaluateDisposition(result.row, config)).toEqual({ level: 'must', protected: true })
      expect(result.row.reviewStatus).toBe('held')
    }
  })

  it('requires a verified plan without unresolved candidates before applying a lighter order setting', () => {
    const plan: StockPrepChangePlanProposal = {
      blocked: null, holdIds: ['syn'], holdSetFingerprint: 'a', planFingerprint: 'b', sourceContentDigest: 'c',
      candidates: [], recordCount: 1, structureHoldOpen: false, runbookHoldOpen: false, records: [record],
      recordPage: { index: 0, count: 1, size: 20, next: null },
    }
    expect(proposalPageGuard(plan, false)).toBeNull()
    expect(proposalPageGuard(plan, true)).toBe('blocked')
    for (const missing of ['holdSetFingerprint', 'planFingerprint', 'sourceContentDigest']) {
      expect(proposalPageGuard({ ...plan, [missing]: null }, false)).toBe('blocked')
    }
    const guard = proposalPageGuard({ ...plan, candidates: [{ holdId: 'syn', candidateId: 'id', history: 'unknown' }] }, false)
    expect(guard).toBe('relationship')
    const { row } = assessProposalRecord({ ...record, inContinuation: null }, guard)
    expect(evaluateDisposition(row, defaultPlan('spare'))).toEqual({ level: 'must', protected: true })
  })
})
