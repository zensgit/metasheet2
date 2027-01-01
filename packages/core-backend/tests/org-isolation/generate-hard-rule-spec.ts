// MO-H0: derive the hard-rule scan specification (src/org/hard-rule-spec-generated.ts) from the MO-S2b manifests.
//
//   pnpm --filter @metasheet/core-backend exec tsx tests/org-isolation/generate-hard-rule-spec.ts
//
// The static guard (tests/unit/org-hard-rule-spec.guard.test.ts) runs the same derivation and compares, so a manifest
// change that is not regenerated is red. It lives next to the manifests so no production code imports test code.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND_TABLES, OBJECT_TABLES } from '../../src/org/hard-rule-kinds'
import type { ScanCheck, ScanSpec, ScanTableOrg, ScanTarget } from '../../src/org/hard-rule-types'
import { PERSISTED_REFERENCES } from './manifests/persisted-references'
import { REFERENCE_COLUMNS } from './manifests/reference-columns'
import { SCAN_JSON_PATHS, type JsonScanDecl } from './manifests/scan-json-paths'
import {
  SCAN_ANCHORS, SCAN_HISTORY, SCAN_NOTHING_TO_COMPARE, SCAN_OPTIONAL_ORG_COLUMNS, SCAN_ORG_COLUMNS, SCAN_ORG_THROUGH, SCAN_ORGLESS_ROWS,
  SCAN_PERSON_ROWS, SCAN_PERSON_WHEN, SCAN_RETIRED, SCAN_TARGETS,
} from './manifests/scan-overrides'
import { TABLE_CLASSES } from './manifests/table-classes'
import type { PersistedReferenceEntry, ReferenceColumnEntry, TableClassEntry } from './manifests/types'

export interface SpecInputs {
  classes: Readonly<Record<string, TableClassEntry>>
  columns: Readonly<Record<string, ReferenceColumnEntry>>
  json: Readonly<Record<string, PersistedReferenceEntry>>
  jsonPaths: Readonly<Record<string, JsonScanDecl>>
  targets: Readonly<Record<string, ScanTarget>>
}

export const SPEC_INPUTS: SpecInputs = {
  classes: TABLE_CLASSES, columns: REFERENCE_COLUMNS, json: PERSISTED_REFERENCES, jsonPaths: SCAN_JSON_PATHS, targets: SCAN_TARGETS,
}

/** Tables the hand-written checks of hard-rule-vectors.ts read through the scanner's organization chains. */
const HAND_WRITTEN_TABLES = ['automation_rules', 'multitable_api_tokens', 'multitable_webhooks']

const FOREIGN_KEY = /^[^:]+: \(([^)]*)\) -> ([a-z0-9_]+)\(([^)]*)\)$/
const names = (list: string): string[] => list.split(',').map(name => name.trim())

/** The column pairs of the foreign key of `table.column` that reaches `target`: the widest one (it identifies the row). */
function foreignKeyTo(columns: SpecInputs['columns'], table: string, column: string, target: string): Array<[string, string]> | null {
  let best: Array<[string, string]> | null = null
  for (const fk of columns[`${table}.${column}`]?.fks ?? []) {
    const m = fk.match(FOREIGN_KEY)
    if (!m || m[2] !== target) continue
    const local = names(m[1])
    const remote = names(m[3])
    if (!local.includes(column)) continue
    const pairs = local.map((name, i) => [name, remote[i]] as [string, string])
    if (!best || pairs.length > best.length) best = pairs
  }
  return best
}

function tableOrg(inputs: SpecInputs, table: string): ScanTableOrg {
  const entry = inputs.classes[table]
  if (entry?.class === 'O-direct' && entry.orgColumn) {
    const toAdd = / \(to add\)$/.test(entry.orgColumn)
    const column = entry.orgColumn.replace(/ \(to add\)$/, '')
    const special = {
      ...(SCAN_ORGLESS_ROWS[table] ? { orgless: SCAN_ORGLESS_ROWS[table] } : {}),
      ...(SCAN_ORG_THROUGH[table] ? { through: SCAN_ORG_THROUGH[table] } : {}),
    }
    return toAdd ? { via: 'column', column, addedBy: entry.owner, ...special } : { via: 'column', column, ...special }
  }
  if (entry?.class === 'O-parent') {
    const m = entry.parent?.match(/^([a-z0-9_,]+) -> ([a-z0-9_]+)$/)
    if (!m) throw new Error(`${table}: parent chain "${entry.parent}" is not readable`)
    const cols = names(m[1])
    const parent = m[2]
    const fk = cols.map(column => foreignKeyTo(inputs.columns, table, column, parent)).find(Boolean)
    const on = cols.map(column => [column, fk?.find(([local]) => local === column)?.[1] ?? null] as const)
    if (table === 'meta_record_subscription_notifications') {
      const learningVersionMessages = (entry.variants ?? [])
        .filter(v => v.resolve === 'learning-version-in-record').map(v => v.when.message)
      if (!learningVersionMessages.length || learningVersionMessages.some(message => !message)) {
        throw new Error(`${table}: missing course-version notice discriminator`)
      }
      return { via: 'parent', parent, on, learningVersionMessages }
    }
    return { via: 'parent', parent, on }
  }
  const own = SCAN_ORG_COLUMNS[table] ?? Object.entries(inputs.columns)
    .find(([key, row]) => key.startsWith(`${table}.`) && row.scan?.startsWith('org:'))?.[0].split('.')[1]
  return own ? { via: 'column', column: own } : { via: 'none' }
}

/** A `table` target as the manifest's foreign key says it, or on the column itself with the key left to the schema. */
function tableTarget(inputs: SpecInputs, table: string, column: string, target: string): ScanTarget {
  const fk = foreignKeyTo(inputs.columns, table, column, target)
  return { kind: 'table', table: target, on: fk ?? [[column, null]] }
}

function overrideTarget(column: string, target: ScanTarget): ScanTarget {
  if (target.kind === 'table') return { ...target, on: target.on.map(([local, remote]) => [local || column, remote] as const) }
  if (target.kind !== 'polymorphic') return target
  return {
    ...target,
    cases: Object.fromEntries(Object.entries(target.cases).map(([value, one]) =>
      [value, one && one.kind !== 'person' ? overrideTarget(column, one) : one])),
  }
}

/** A `refs` path as written in the manifest and a scan path, in one comparable form. */
export function normalizedPath(value: string): string {
  return value
    // a jsonpath filter (parentheses nest), then the prose note after a `refs` path
    .replace(/ \? \((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g, '')
    .replace(/ \((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)$/, '')
    .replace(/\.keyvalue\(\)\.key$/, '.*')
    .replace(/<[^>]*>/g, '*')
    .trim()
}

/** `.name`, `.*`, `.**` and `[*]` steps of a normalized path. */
const stepsOf = (value: string): string[] => value.slice(1).match(/\.\*\*|\.\*|\.[^.[\]]+|\[[^\]]*\]/g) ?? []

/**
 * True when `scan` yields the values a `refs` entry names. A path that stops at an array yields the array, which the
 * scan does not read as an id: `$.x` does not cover `$.x[*]`.
 */
export function covers(scan: string, ref: string): boolean {
  const s = stepsOf(normalizedPath(scan))
  const r = stepsOf(normalizedPath(ref))
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '.**') return true
    const step = r[i]
    if (step === undefined) return false
    if (s[i] === '.*' ? !step.startsWith('.') : s[i] !== step) return false
  }
  return s.length === r.length
}

/** Paths of `refs` rows that no scan path reads and no `skip` explains. */
export function uncoveredRefs(inputs: SpecInputs): string[] {
  const problems: string[] = []
  for (const [key, row] of Object.entries(inputs.json)) {
    if (!row.scan || !Array.isArray(row.refs)) continue
    const decl = inputs.jsonPaths[key]
    if (!decl || !('paths' in decl)) continue
    for (const ref of row.refs) {
      if (decl.paths.some(([scan]) => covers(scan, ref)) || decl.skip?.[normalizedPath(ref)]) continue
      problems.push(`${key}: ${ref}`)
    }
  }
  return problems
}

export function buildHardRuleSpec(inputs: SpecInputs = SPEC_INPUTS): ScanSpec {
  const checks: ScanCheck[] = []
  const nothingToCompare: Record<string, string> = {}
  for (const [key, row] of Object.entries(inputs.columns)) {
    if (!row.scan) continue
    if (SCAN_NOTHING_TO_COMPARE[row.scan]) { nothingToCompare[row.scan] = SCAN_NOTHING_TO_COMPARE[row.scan]; continue }
    const [table, column] = key.split('.')
    const kind = row.scan.slice(0, row.scan.indexOf(':'))
    if (row.scan !== `${kind}:${key}`) throw new Error(`${key}: scan "${row.scan}" does not name its row`)
    const base = { id: row.scan, table, column, owner: row.owner }
    const special = /^(polymorphic|handle):/.test(row.target)
    const override = inputs.targets[key]
    if (kind === 'org') {
      checks.push({ ...base, kind: 'org', ...(SCAN_OPTIONAL_ORG_COLUMNS[key] ? { optional: true as const } : {}) })
    } else if (kind === 'p-live') {
      const retired = SCAN_RETIRED[table] ? { retired: SCAN_RETIRED[table] } : {}
      if (row.target.startsWith('polymorphic:users')) {
        checks.push({ ...base, kind: 'p-live', person: { kind: 'user' }, when: { column: 'subject_type', value: 'user' }, group: { value: 'member-group' }, ...retired })
      } else {
        const person = row.target === 'users' ? { kind: 'user' as const } : SCAN_PERSON_ROWS[row.target]
        if (!person) throw new Error(`${key}: no way to name the person behind ${row.target}`)
        const when = SCAN_PERSON_WHEN[key] ? { when: SCAN_PERSON_WHEN[key] } : {}
        checks.push({ ...base, kind: 'p-live', person, ...when, ...retired })
      }
    } else if (kind === 'x') {
      const history = SCAN_HISTORY[key] ? { history: true as const } : {}
      if (override) checks.push({ ...base, kind: 'x', target: overrideTarget(column, override), ...history })
      else if (special) throw new Error(`${key}: ${row.target} needs an entry in scan-overrides.ts`)
      else if (inputs.classes[row.target]) checks.push({ ...base, kind: 'x', target: tableTarget(inputs, table, column, row.target), ...history })
      else throw new Error(`${key}: target ${row.target} is not a table`)
    } else {
      throw new Error(`${key}: unknown scan kind ${kind}`)
    }
  }

  for (const [key, row] of Object.entries(inputs.json)) {
    if (!row.scan) continue
    const [table, column] = key.split('.')
    const decl = inputs.jsonPaths[key]
    if (!decl) throw new Error(`${key}: scanned persisted reference without an entry in scan-json-paths.ts`)
    if ('none' in decl) { nothingToCompare[row.scan] = decl.none; continue }
    const paths = 'open' in decl ? [['$.**', decl.open] as const] : decl.paths
    checks.push({ id: row.scan, kind: 'json', table, column, owner: row.owner, paths })
  }
  const stale = Object.keys(inputs.jsonPaths).filter(key => !inputs.json[key]?.scan)
  if (stale.length) throw new Error(`scan-json-paths.ts has rows the manifest no longer scans: ${stale.join(', ')}`)
  const uncovered = uncoveredRefs(inputs)
  if (uncovered.length) throw new Error(`refs paths no scan path reads:\n${uncovered.join('\n')}`)

  // Only the tables a check can reach: its own, its targets', the kinds JSON values name, and their parent chains.
  const reached = new Set<string>([...Object.values(KIND_TABLES), ...OBJECT_TABLES, ...HAND_WRITTEN_TABLES])
  const reach = (target: ScanTarget): void => {
    if (target.kind === 'table') reached.add(target.table)
    else if (target.kind === 'polymorphic') {
      for (const one of Object.values(target.cases)) if (one && one.kind !== 'person') reach(one)
      for (const one of target.except ?? []) for (const table of 'encoded' in one ? one.encoded : [one.table]) reached.add(table)
    }
  }
  for (const check of checks) {
    if (check.kind !== 'sql') reached.add(check.table)
    if (check.kind === 'x') reach(check.target)
    if (check.kind === 'p-live' && check.person.kind === 'row') reached.add(check.person.table)
  }
  const tables: Record<string, ScanTableOrg> = {}
  const pending = [...reached]
  while (pending.length) {
    const table = pending.pop()!
    if (tables[table] || !inputs.classes[table] || inputs.classes[table].class === 'AOI') continue
    const org = tableOrg(inputs, table)
    tables[table] = org
    if (org.via === 'parent') pending.push(org.parent)
    if (org.via === 'column' && org.through) pending.push(org.through.parent)
  }
  const sorted = Object.fromEntries(Object.keys(tables).sort().map(table => [table, tables[table]]))
  checks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { tables: sorted, anchors: SCAN_ANCHORS, checks, nothingToCompare }
}

const line = (value: unknown): string => JSON.stringify(value)

export function renderHardRuleSpec(spec: ScanSpec): string {
  const entries = (record: Readonly<Record<string, unknown>>): string =>
    Object.entries(record).map(([key, value]) => `    ${line(key)}: ${line(value)},`).join('\n')
  return `// MO-H0 hard-rule scan specification — GENERATED by tests/org-isolation/generate-hard-rule-spec.ts from the MO-S2b
// reference manifests. Do not edit: change the manifests (or their scan-*.ts companions) and regenerate.
import type { ScanSpec } from './hard-rule-types'

export const HARD_RULE_SPEC: ScanSpec = {
  tables: {
${entries(spec.tables)}
  },
  anchors: ${line(spec.anchors)},
  checks: [
${spec.checks.map(check => `    ${line(check)},`).join('\n')}
  ],
  nothingToCompare: {
${entries(spec.nothingToCompare)}
  },
}
`
}

const here = path.dirname(fileURLToPath(import.meta.url))
export const SPEC_FILE = path.resolve(here, '../../src/org/hard-rule-spec-generated.ts')

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const spec = buildHardRuleSpec()
  fs.writeFileSync(SPEC_FILE, renderHardRuleSpec(spec))
  console.log(`${spec.checks.length} checks, ${Object.keys(spec.tables).length} tables`)
}
