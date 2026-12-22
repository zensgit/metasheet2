import { describe, expect, it } from 'vitest'
import {
  STOCK_PREP_CHANGE_TYPES,
  type StockPreparationDiffChangeType as ChangeType,
  type StockPreparationSnapshotDiffRow as DiffRow,
} from '../src/services/integration/stockPreparation/bomSnapshotDiff'
import {
  allowedLevels,
  configuredLevel,
  defaultPlan,
  evaluateDisposition,
  levels,
  parsePlan,
  presetIds,
  previewDispositionLevel,
  type DispositionPlan,
} from '../src/services/integration/stockPreparation/materialDisposition'

const protectedReview = { level: 'must', protected: true }

function row(changeTypes: ChangeType[], extra: Partial<DiffRow> = {}): DiffRow {
  return {
    diffId: 'stockprep_diff_0123456789abcdef',
    diffType: 'changed',
    reviewStatus: 'held',
    changeTypes,
    rowCount: 1,
    keyFingerprint: 'sha16:0123456789abcdef',
    ...extra,
  }
}

describe('material disposition presets and overrides', () => {
  it('omits only a clean unchanged record from the preview and protects ambiguous matches', () => {
    const clean = row([], { diffType: 'unchanged', reviewStatus: 'ready' })
    const plan = defaultPlan('spare')
    expect(previewDispositionLevel(clean, plan)).toBeNull()
    expect(previewDispositionLevel({ ...clean, rowCount: 2 }, plan)).toBe('must')
    expect(previewDispositionLevel({ ...clean, reviewStatus: 'held' }, plan)).toBe('must')
    expect(previewDispositionLevel(row(['version_changed']), plan)).toBe('log')
    expect(previewDispositionLevel(row(['version_changed', 'quantity_changed']), plan)).toBe('must')
  })

  it('keeps a local copy of each preset and covers the complete snapshot vocabulary', () => {
    expect(presetIds).toEqual(['std', 'custom', 'spare'])
    expect(levels).toEqual(['must', 'warn', 'auto', 'log'])
    expect(presetIds.map(id => defaultPlan(id).name)).toEqual(['标准设备', '非标设备', '售后备件'])
    for (const preset of presetIds) {
      const plan = defaultPlan(preset)
      expect(parsePlan(plan)).toEqual(plan)
      for (const type of STOCK_PREP_CHANGE_TYPES) {
        expect(allowedLevels(type)).toContain(configuredLevel(plan, type))
        expect(Object.isFrozen(allowedLevels(type))).toBe(true)
      }
      plan.overrides.version_changed = 'log'
      expect(defaultPlan(preset).overrides).toEqual({})
    }
  })

  it('applies technical overrides to specification-only reviews without relaxing a quantity hold', () => {
    const plan = defaultPlan('std')
    const spec = row(['spec_changed'], { reviewStatus: 'ready' })
    const combined = row(['quantity_changed', 'spec_changed'])
    expect(previewDispositionLevel(spec, plan)).toBe('must')
    plan.overrides.spec_changed = 'warn'
    expect(previewDispositionLevel(spec, plan)).toBe('warn')
    expect(evaluateDisposition(combined, plan)).toEqual(protectedReview)
    expect([spec.reviewStatus, combined.reviewStatus]).toEqual(['ready', 'held'])
    expect(allowedLevels('spec_changed')).toEqual(['must', 'warn'])
  })

  it.each([
    ['std', 'auto', 'warn'],
    ['custom', 'must', 'must'],
    ['spare', 'auto', 'log'],
  ] as const)('previews %s without treating every backend hold as a matching error', (preset, added, revision) => {
    const plan = defaultPlan(preset)
    expect(evaluateDisposition(row(['added'], { diffType: 'added' }), plan)).toEqual({ level: added, protected: false })
    for (const type of ['parent_changed', 'version_changed'] as const) {
      expect(evaluateDisposition(row([type]), plan)).toEqual({ level: revision, protected: false })
    }
    expect(configuredLevel(plan, 'material_changed')).toBe('must')
    expect(configuredLevel(plan, 'path_changed')).toBe('must')
  })

  it('restricts each editable field and never applies a forged lower level', () => {
    expect(allowedLevels('added')).toEqual(['must', 'warn', 'auto'])
    for (const type of ['version_changed', 'parent_changed'] as const) {
      expect(allowedLevels(type)).toEqual(['must', 'warn', 'log'])
    }
    for (const type of ['material_changed', 'path_changed'] as const) {
      expect(allowedLevels(type)).toEqual(['must', 'warn'])
    }
    for (const type of STOCK_PREP_CHANGE_TYPES) {
      for (const level of levels) {
        const plan = { ...defaultPlan('std'), overrides: { [type]: level } }
        if (allowedLevels(type).includes(level)) {
          expect(parsePlan(plan)).toEqual(plan)
          expect(configuredLevel(plan, type)).toBe(level)
        } else {
          expect(parsePlan(plan)).toBeNull()
          expect(configuredLevel(plan, type)).toBe('must')
        }
      }
    }
  })

  it('validates and copies only plan settings', () => {
    const settings = { ...defaultPlan('custom'), name: '  第二方案  ', overrides: { parent_changed: 'warn' } }
    const plan = parsePlan(settings)
    settings.overrides.parent_changed = 'must'
    expect(plan).toEqual({ preset: 'custom', name: '第二方案', overrides: { parent_changed: 'warn' } })
  })

  it('rejects malformed, inherited, unknown and value-bearing configuration', () => {
    const std = defaultPlan('std')
    for (const invalid of [
      null, true, 42, [], 'std', {}, Object.create(std),
      { ...std, preset: 'other' }, { ...std, preset: 'constructor' },
      { ...std, name: ' ' }, { ...std, name: 12 }, { ...std, name: 'a'.repeat(33) },
      { ...std, name: 'a\nb' }, { ...std, name: '<html>' }, { ...std, name: 'a\u202eb' },
      { ...std, rowCount: 3 }, { ...std, overrides: null }, { ...std, overrides: [] },
      { ...std, overrides: Object.create({ added: 'auto' }) },
      { ...std, overrides: { version_changed: 'warn', extra: 'log' } },
      { ...std, overrides: { added: 'accept' } }, { ...std, overrides: { added: 1 } },
      { ...std, overrides: { constructor: 'must' } },
      { ...std, overrides: JSON.parse('{"__proto__":"must"}') },
    ]) expect(parsePlan(invalid)).toBeNull()
  })
})

describe('values-free material disposition simulation', () => {
  const std = defaultPlan('std')

  it('takes the highest suggestion regardless of order and keeps mandatory overrides distinct from protection', () => {
    const plan: DispositionPlan = {
      ...std,
      overrides: { parent_changed: 'log', version_changed: 'warn', material_changed: 'must' },
    }
    const fields: ChangeType[] = ['version_changed', 'parent_changed']
    expect(evaluateDisposition(row(fields), plan)).toEqual({ level: 'warn', protected: false })
    expect(evaluateDisposition(row([...fields].reverse()), plan)).toEqual({ level: 'warn', protected: false })
    expect(evaluateDisposition(row(['material_changed', ...fields]), plan)).toEqual({ level: 'must', protected: false })
    expect(evaluateDisposition(row([...fields, 'material_changed', 'unit_changed']), plan)).toEqual(protectedReview)
  })

  it('never assumes a revision or parent accounts for all the inputs to a source fingerprint', () => {
    const fingerprint = 'source_fingerprint_changed'
    expect(evaluateDisposition(row([fingerprint]), std)).toEqual(protectedReview)
    expect(evaluateDisposition(row([fingerprint, fingerprint]), std)).toEqual(protectedReview)
    for (const id of ['std', 'custom', 'spare'] as const) {
      const plan = defaultPlan(id)
      expect(evaluateDisposition(row([fingerprint, 'version_changed']), plan)).toEqual(protectedReview)
      expect(evaluateDisposition(row(['version_changed', 'parent_changed', fingerprint]), plan)).toEqual(protectedReview)
      expect(evaluateDisposition(row(['version_changed', 'quantity_changed', fingerprint]), plan)).toEqual(protectedReview)
    }
    expect(evaluateDisposition(row(['version_changed']), std)).toEqual({ level: 'warn', protected: false })
    expect(evaluateDisposition(row(['component_code_changed', fingerprint]), std)).toEqual(protectedReview)
  })

  it('locks removals, unknown quantity direction, substitutions of drawing numbers or units, and exceptions', () => {
    for (const type of [
      'removed', 'quantity_changed', 'component_code_changed', 'unit_changed', 'invalid_qty',
      'missing_child_bom', 'duplicate_path_key', 'missing_path_key', 'source_fingerprint_changed',
    ] as const) {
      expect(allowedLevels(type)).toEqual(['must'])
      const tampered = { ...defaultPlan('spare'), overrides: { [type]: 'log' } } as DispositionPlan
      const diff = row([type], { diffType: type === 'removed' ? 'removed' : 'changed' })
      expect(evaluateDisposition(diff, tampered)).toEqual(protectedReview)
    }
    for (const type of ['invalid_qty', 'missing_child_bom'] as const) {
      expect(evaluateDisposition(row(['added', type], { diffType: 'added' }), std)).toEqual(protectedReview)
    }
  })

  it('never assumes an ambiguous match, a malformed row or a held no-op is safe', () => {
    for (const diff of [
      row(['version_changed'], { diffType: 'held' }), row(['version_changed'], { rowCount: 2 }),
      row(['version_changed'], { rowCount: 0 }), row([]), row([], { diffType: 'unchanged' }),
      row(['version_changed'], { diffType: 'unchanged', reviewStatus: 'ready' }),
      row(['parent_changed'], { diffType: 'added' }), row(['added']), row(['removed']),
      row(['parent_changed', 'unknown' as ChangeType]),
    ]) expect(evaluateDisposition(diff, std)).toEqual(protectedReview)

    expect(evaluateDisposition(row([], { diffType: 'unchanged', reviewStatus: 'ready' }), std))
      .toEqual({ level: 'log', protected: false })
  })

  it('does not mutate frozen inputs, expose planted data or return a backend review decision', () => {
    const diff = Object.freeze({ ...row(['parent_changed']), sourceMaterial: 'synthetic-extra-field' })
    Object.freeze(diff.changeTypes)
    const plan = Object.freeze(defaultPlan('spare'))
    Object.freeze(plan.overrides)
    const result = evaluateDisposition(diff, plan)
    expect(result).toStrictEqual({ level: 'log', protected: false })
    expect(diff.reviewStatus).toBe('held')
    expect(result).not.toHaveProperty('reviewStatus')
    expect(JSON.stringify(result)).not.toContain('synthetic-extra-field')
  })
})
