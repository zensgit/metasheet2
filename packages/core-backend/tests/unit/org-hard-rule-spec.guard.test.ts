/**
 * MO-H0: the scan specification is the manifests', in both directions.
 *  - the generated file is what the generator makes of the manifests today;
 *  - every scan item of the reference manifests is a check or says why there is nothing to compare;
 *  - a new scan item, a new JSON reference path or a new string handle cannot slip in unread.
 * The checks themselves are proved on the migrated schema by tests/integration/org-hard-rule-scanner.db.test.ts.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { HARD_RULE_SPEC } from '../../src/org/hard-rule-spec.generated'
import { buildHardRuleSpec, renderHardRuleSpec, SPEC_FILE, SPEC_INPUTS, type SpecInputs } from '../org-isolation/generate-hard-rule-spec'
import { PERSISTED_REFERENCES } from '../org-isolation/manifests/persisted-references'
import { REFERENCE_COLUMNS } from '../org-isolation/manifests/reference-columns'

const scanItems = [...Object.values(REFERENCE_COLUMNS), ...Object.values(PERSISTED_REFERENCES)].flatMap(row => (row.scan ? [row.scan] : []))

describe('MO-H0 hard-rule scan specification', () => {
  it('is what the generator makes of the manifests (regenerate after changing them)', () => {
    expect(fs.readFileSync(SPEC_FILE, 'utf8')).toBe(renderHardRuleSpec(buildHardRuleSpec()))
  })

  it('answers every scan item of the manifests exactly once', () => {
    const answered = [...HARD_RULE_SPEC.checks.map(check => check.id), ...Object.keys(HARD_RULE_SPEC.nothingToCompare)]
    expect(scanItems.filter(item => !answered.includes(item))).toEqual([])
    expect(answered.filter(item => !scanItems.includes(item))).toEqual([])
    expect(new Set(answered).size).toBe(answered.length)
    expect(scanItems.length).toBeGreaterThan(1100)
  })

  it('gives a reason wherever there is nothing to compare', () => {
    for (const [item, why] of Object.entries(HARD_RULE_SPEC.nothingToCompare)) expect(why.length, item).toBeGreaterThan(10)
  })

  it('only reads: no statement in the scan modules writes', () => {
    for (const file of ['hard-rule-kinds.ts', 'hard-rule-scanner.ts', 'hard-rule-spec.generated.ts', 'hard-rule-vectors.ts']) {
      const source = fs.readFileSync(path.resolve(__dirname, '../../src/org', file), 'utf8')
      expect(source.match(/\b(INSERT\s+INTO|UPDATE\s+[\w."]+\s+SET|DELETE\s+FROM|TRUNCATE|ALTER\s+TABLE|DROP\s+\w+|CREATE\s+\w+|FOR\s+UPDATE|FOR\s+SHARE)\b/i), file).toBeNull()
    }
  })

  const withColumn = (key: string, row: SpecInputs['columns'][string]): SpecInputs =>
    ({ ...SPEC_INPUTS, columns: { ...SPEC_INPUTS.columns, [key]: row } })

  it('turns red for a new reference column whose target is a string handle nobody resolved', () => {
    const planted = withColumn('tasks.planted_handle', { target: 'handle:planted', rule: 'X', owner: 'MO-H14', scan: 'x:tasks.planted_handle' })
    expect(() => buildHardRuleSpec(planted)).toThrow(/tasks\.planted_handle: handle:planted needs an entry/)
  })

  it('turns red for a new scanned JSON column without typed paths', () => {
    const planted: SpecInputs = {
      ...SPEC_INPUTS,
      json: { ...SPEC_INPUTS.json, 'tasks.planted_payload': { refs: ['$.sheetId'], owner: 'MO-H14', scan: 'json:tasks.planted_payload' } },
    }
    expect(() => buildHardRuleSpec(planted)).toThrow(/tasks\.planted_payload: scanned persisted reference without an entry/)
  })

  it('turns red for a new reference path in a scanned JSON column that no scan path reads', () => {
    const row = SPEC_INPUTS.json['meta_views.config']
    const refs = [...(row.refs as string[]), '$.publicForm.plantedOwnerId']
    const planted: SpecInputs = { ...SPEC_INPUTS, json: { ...SPEC_INPUTS.json, 'meta_views.config': { ...row, refs } } }
    // `meta_views.config` reads `$.*`, which does not reach a nested key.
    expect(() => buildHardRuleSpec(planted)).toThrow(/meta_views\.config: \$\.publicForm\.plantedOwnerId/)
  })

  it('turns red for typed paths of a row the manifest no longer scans', () => {
    const planted: SpecInputs = { ...SPEC_INPUTS, jsonPaths: { ...SPEC_INPUTS.jsonPaths, 'tasks.gone': { paths: [['$.id', 'task']] } } }
    expect(() => buildHardRuleSpec(planted)).toThrow(/rows the manifest no longer scans: tasks\.gone/)
  })
})
