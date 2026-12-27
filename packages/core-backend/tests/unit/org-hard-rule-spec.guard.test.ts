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
import { RECOVERY_ARCHIVE_COVERAGE_SOURCE_KINDS } from '../../src/multitable/recovery-archive-contract'
import { PROOF_KINDS } from '../../src/notifications/provider-notification-registry'
import { EVENT_REGISTRY, SOURCE_KINDS } from '../../src/security-events/registry'
import { resolveEventScope } from '../../src/security-events/validation'
import { HARD_RULE_SCAN_BUDGET } from '../../src/org/hard-rule-scan-run'
import { HARD_RULE_SPEC } from '../../src/org/hard-rule-spec-generated'
import { ELEARNING_AUDIENCE_SUBJECT_TYPES } from '../../src/services/elearning-audience-resolver'
import { TASK_NOTIFICATION_SOURCE_TYPES } from '../../src/tasks/task-notifications'
import { buildHardRuleSpec, covers, renderHardRuleSpec, SPEC_FILE, SPEC_INPUTS, type SpecInputs } from '../org-isolation/generate-hard-rule-spec'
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

  // A case under a value the product never writes counts nothing for ever and looks like a clean result.
  // The steps that carry no organization are the product's rule, not a list of this scan's own.
  it('takes as governance observations exactly the steps the product records without an organization', () => {
    const type = 'directory.projection_observed'
    const unscoped = EVENT_REGISTRY[type].steps.filter(step => {
      try {
        resolveEventScope(type, step, { kind: 'projection', orgId: null })
        return true
      } catch { return false }
    })
    const check = HARD_RULE_SPEC.checks.find(one => one.id === 'x:security_events.source_id')!
    const except = check.kind === 'x' && check.target.kind === 'polymorphic' ? check.target.except ?? [] : []
    expect(unscoped.length).toBeGreaterThan(0)
    expect(except.flatMap(one => one.where.source_step ?? [])).toEqual(unscoped)
    for (const one of except) {
      for (const event of one.where.event_type) expect(Object.keys(EVENT_REGISTRY), event).toContain(event)
    }
  })

  it('keys every polymorphic check by exactly the values the product writes', () => {
    // The kinds a security event's target may have are a constraint of its table.
    const migration = fs.readFileSync(path.resolve(__dirname, '../../src/db/migrations/zzzz20261122140000_security_events.ts'), 'utf8')
    const targetKinds = [...migration.match(/se_target_kind CHECK \(target_kind IN \(([^)]*)\)/)![1].matchAll(/'(\w+)'/g)].map(m => m[1])
    expect(targetKinds.length).toBeGreaterThan(5)
    const product: Record<string, readonly string[]> = {
      'x:security_events.source_id': SOURCE_KINDS,
      'x:security_events.target_id': targetKinds,
      'x:elearning_scope_revision_rules.subject_ref': ELEARNING_AUDIENCE_SUBJECT_TYPES,
      'x:meta_recovery_archive_coverage_items.source_id': RECOVERY_ARCHIVE_COVERAGE_SOURCE_KINDS,
      'x:task_notification_deliveries.source_id': TASK_NOTIFICATION_SOURCE_TYPES,
      'x:user_notification_endpoints.proof_id': PROOF_KINDS,
    }
    const declared = Object.fromEntries(HARD_RULE_SPEC.checks.flatMap(check =>
      check.kind === 'x' && check.target.kind === 'polymorphic' ? [[check.id, Object.keys(check.target.cases).sort()]] : []))
    expect(declared).toEqual(Object.fromEntries(Object.entries(product).map(([id, values]) => [id, [...values].sort()])))
  })

  // A report that takes longer than the proxy waits for is never seen.
  it('gives the whole scan clearly less time than the reverse proxy gives an API request', () => {
    const nginx = fs.readFileSync(path.resolve(__dirname, '../../../../docker/nginx.conf'), 'utf8')
    const seconds = Number(nginx.slice(nginx.indexOf('location ^~ /api/')).match(/proxy_read_timeout (\d+)s;/)![1])
    expect(HARD_RULE_SCAN_BUDGET.totalMs).toBeLessThanOrEqual(seconds * 1000 - 60_000)
  })

  it('gives a reason wherever there is nothing to compare', () => {
    for (const [item, why] of Object.entries(HARD_RULE_SPEC.nothingToCompare)) expect(why.length, item).toBeGreaterThan(10)
  })

  /** A statement, or a call, that could change something or send something. */
  const WRITES = new RegExp([
    'INSERT\\s+INTO', 'UPDATE\\s+(?:ONLY\\s+)?[\\w."$]+(?:\\s+(?:AS\\s+)?\\w+)?\\s+SET', 'DELETE\\s+FROM', 'MERGE\\s+INTO',
    'COPY\\s+[\\w."(]+[^;\\n]*\\s(?:FROM|TO)\\s', 'TRUNCATE\\s', 'ALTER\\s+TABLE', 'DROP\\s+\\w+', 'CREATE\\s+\\w+',
    'FOR\\s+UPDATE', 'FOR\\s+SHARE', 'insertInto\\s*\\(', 'updateTable\\s*\\(', 'deleteFrom\\s*\\(', '\\bfetch\\s*\\(',
  ].join('|'), 'i')

  it('recognizes each way of writing or sending', () => {
    for (const sample of [
      'INSERT INTO users (id) VALUES (1)', 'UPDATE users SET name = 1', 'UPDATE users u SET name = 1', 'update "users" as u set name = 1',
      'UPDATE ONLY public.users SET name = 1', 'DELETE FROM users', 'MERGE INTO users USING other ON true', 'COPY users FROM STDIN',
      'COPY (SELECT 1) TO STDOUT', 'TRUNCATE users', 'SELECT 1 FOR UPDATE', "db.deleteFrom('users')", "db.insertInto('users')",
      "db.updateTable('users')", "await fetch('https://example.invalid')",
    ]) expect(WRITES.test(sample), sample).toBe(true)
    for (const sample of ['SELECT count(*) FROM users', 'SAVEPOINT hard_rule_check', 'SET LOCAL jit = off', 'ROLLBACK TO SAVEPOINT x']) {
      expect(WRITES.test(sample), sample).toBe(false)
    }
  })

  it('only reads: no statement in the scan modules writes', () => {
    const files = ['hard-rule-kinds.ts', 'hard-rule-scan-run.ts', 'hard-rule-scanner.ts', 'hard-rule-spec-generated.ts', 'hard-rule-vectors.ts']
    for (const file of files) {
      const source = fs.readFileSync(path.resolve(__dirname, '../../src/org', file), 'utf8')
      expect(source.match(WRITES), file).toBeNull()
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
    const row = SPEC_INPUTS.json['meta_views.group_info']
    const refs = [...(row.refs as string[]), '$.nested.plantedOwnerId']
    const planted: SpecInputs = { ...SPEC_INPUTS, json: { ...SPEC_INPUTS.json, 'meta_views.group_info': { ...row, refs } } }
    // `meta_views.group_info` reads `$.fieldId` and `$.fieldIds[*]` only, which do not reach a nested key.
    expect(() => buildHardRuleSpec(planted)).toThrow(/meta_views\.group_info: \$\.nested\.plantedOwnerId/)
  })

  it('turns red for typed paths of a row the manifest no longer scans', () => {
    const planted: SpecInputs = { ...SPEC_INPUTS, jsonPaths: { ...SPEC_INPUTS.jsonPaths, 'tasks.gone': { paths: [['$.id', 'task']] } } }
    expect(() => buildHardRuleSpec(planted)).toThrow(/rows the manifest no longer scans: tasks\.gone/)
  })

  it('does not take a path that stops at an array for one that reads its elements', () => {
    expect(covers('$.ids', '$.ids[*]')).toBe(false)
    expect(covers('$.*', '$.<attachment-field>[*]')).toBe(false)
    expect(covers('$.*[*].*', '$.<detail-field>[*].<user-subfield>[*]')).toBe(false)
    expect(covers('$.ids[*]', '$.ids[*]')).toBe(true)
    expect(covers('$.**', '$.<detail-field>[*].<user-subfield>')).toBe(true)
    expect(covers('$.nodes[*].config ? (!(exists(@.assigneeType)) || @.assigneeType != "role").assigneeIds[*]', '$.nodes[*].config.assigneeIds[*]')).toBe(true)
  })

  it('does not compare a field of an approval form with the multitable fields', () => {
    const ids = HARD_RULE_SPEC.checks.map(check => check.id)
    expect(ids).not.toContain('x:approval_attachments.field_id')
    expect(ids).not.toContain('x:approval_form_field_revisions.field_id')
  })
})
