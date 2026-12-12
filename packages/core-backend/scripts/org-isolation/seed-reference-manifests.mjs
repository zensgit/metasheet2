#!/usr/bin/env node
// MO-S2b: seed / refresh the three reference manifests from schema facts.
//
//   psql "$DATABASE_URL" -f scripts/org-isolation/schema-facts.sql > /tmp/schema-facts.json   (all migrations applied)
//   node scripts/org-isolation/seed-reference-manifests.mjs /tmp/schema-facts.json
//
// Existing manifest rows are kept exactly as reviewed. Rows for tables / columns that appeared since are added with a
// structural seed (organization column, foreign-key chain, well-known names); whatever the seed cannot decide is
// written as `unclassified` / owner `TBD`. Every generated row carries `seed: true` until a person reviews it (and
// removes the flag); the closed-world tests refuse seeds, `unclassified` and `TBD`. Rows for
// tables / columns that no longer exist are reported and dropped. Attendance-owned tables are only marked as owned by
// AOI, aligned with scripts/attendance/w4c0-dml-inventory/table-classification.cjs (two-machine coordination §7).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import attendanceClassification from '../../../../scripts/attendance/w4c0-dml-inventory/table-classification.cjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const backend = path.resolve(here, '../..')
const manifestDir = path.join(backend, 'tests/org-isolation/manifests')
const { TABLE_BUCKETS } = attendanceClassification

const facts = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const tables = facts.tables.map(t => t.table)
const columnsOf = new Map(tables.map(t => [t, []]))
for (const c of facts.columns) columnsOf.get(c.table)?.push(c)
const fkOf = new Map()
const fksOf = new Map()
const tableSet = new Set(tables)
for (const fk of facts.fks) for (const [i, column] of fk.columns.entries()) {
  if (!tableSet.has(fk.table)) continue // partitions inherit their parent's keys
  const key = `${fk.table}.${column}`
  if (!fkOf.has(key)) fkOf.set(key, { target: fk.target, targetColumn: fk.targetColumns[i], constraint: fk.name })
  fksOf.set(key, [...(fksOf.get(key) ?? []), `${fk.name}: (${fk.columns.join(',')}) -> ${fk.target}(${fk.targetColumns.join(',')})`].sort())
}

// Attendance-owned: every attendance table of the AOI classification, including its shared ledgers (leave balances,
// accruals); the approval tables it hooks into (bucket shared_hook, not attendance_*) stay with the MO slices.
const aoiOwned = t => Boolean(TABLE_BUCKETS[t]) && (TABLE_BUCKETS[t] !== 'shared_hook' || t.startsWith('attendance_'))

// ---- table classes ------------------------------------------------------------------------------------------
const RBAC = new Set(['permissions', 'role_permissions', 'roles', 'user_roles', 'user_permissions', 'user_namespace_admissions'])
const RELATION = new Set(['user_orgs', 'org_profiles', 'org_profile_logos', 'org_directory_sources'])
const INFRA = [/^kysely_/, /_locks?$/, /_leases?$/, /idempotenc/, /^org_isolation_rules$/, /^org_directory_source_shadow_log$/]
const PEOPLE = [/^users$/, /^user_sessions$/, /^user_session_/, /^user_external_/, /^user_credential/, /^user_mfa/]
const OWNER_BY_PREFIX = [
  [/^(meta_|multitable_)/, 'MO-H1'], [/^approval_template/, 'MO-H7a'], [/^approval_/, 'MO-H6a'],
  [/^directory_/, 'MO-H14'], [/^(integration_|stock_)/, 'MO-H10'], [/^(task_|tasks$)/, 'MO-H14'],
  [/^automation_/, 'MO-H5'], [/^(dingtalk_|notification_)/, 'MO-H11'], [/^(audit_|operation_audit|files$)/, 'MO-H12'],
  [/^yjs_/, 'MO-H3'],
]
const ownerOf = t => OWNER_BY_PREFIX.find(([re]) => re.test(t))?.[1] ?? 'TBD'

function seedTables(existing) {
  const out = {}
  const known = new Map()
  for (const t of tables) {
    if (existing[t]) { out[t] = existing[t]; known.set(t, existing[t].class); continue }
    let entry
    const cols = columnsOf.get(t).map(c => c.column)
    const orgColumn = cols.includes('org_id') ? 'org_id' : cols.includes('tenant_id') ? 'tenant_id' : null
    if (aoiOwned(t)) entry = { class: 'AOI', owner: 'AOI' }
    else if (RBAC.has(t) || /^delegated_role_admin_/.test(t) || /^platform_member_group/.test(t)) entry = { class: 'RBAC-global', owner: 'MO-A3b' }
    else if (RELATION.has(t)) entry = { class: 'R-relation', owner: 'MO-A2a' }
    else if (PEOPLE.some(re => re.test(t))) entry = { class: 'U-global', owner: 'MO-H8a' }
    else if (INFRA.some(re => re.test(t))) entry = { class: 'P-infra', owner: 'none' }
    else if (orgColumn) entry = { class: 'O-direct', owner: ownerOf(t), orgColumn }
    if (entry) { out[t] = entry.class === 'AOI' ? entry : { ...entry, seed: true }; known.set(t, entry.class) }
  }
  // Children: a foreign key to an organization-owned table makes a table O-parent (iterated to a fixed point).
  for (let changed = true; changed;) {
    changed = false
    for (const t of tables) {
      if (out[t]) continue
      const parent = facts.fks.find(fk => fk.table === t && ['O-direct', 'O-parent'].includes(known.get(fk.target)))
      if (parent) {
        out[t] = { class: 'O-parent', owner: ownerOf(t), parent: `${parent.columns.join(',')} -> ${parent.target}`, seed: true }
        known.set(t, 'O-parent'); changed = true
      }
    }
  }
  for (const t of tables) if (!out[t]) out[t] = { class: 'unclassified', owner: ownerOf(t), seed: true }
  return out
}

// ---- reference columns ----------------------------------------------------------------------------------------
const NAME_TARGETS = [
  [/^(user_id|.*_user_id|actor_id|owner_id|creator_id|assignee_id|requester_id|approver_id|local_user_id)$/, 'users'],
  [/^(sheet_id|source_sheet_id|target_sheet_id)$/, 'meta_sheets'], [/^base_id$/, 'meta_bases'],
  [/^record_id$/, 'meta_records'], [/^field_id$/, 'meta_fields'], [/^view_id$/, 'meta_views'],
]
function ruleFor(targetClass) {
  if (targetClass === 'U-global') return 'P'
  if (targetClass === 'O-direct' || targetClass === 'O-parent' || targetClass === 'O-system') return 'X'
  if (targetClass === 'AOI') return 'AOI'
  if (targetClass === 'R-relation' || targetClass === 'RBAC-global' || targetClass === 'P-catalog' || targetClass === 'P-infra') return 'none'
  return 'unclassified'
}
function seedColumns(existing, classes) {
  const out = {}
  for (const t of tables) for (const c of columnsOf.get(t)) {
    const key = `${t}.${c.column}`
    const fk = fkOf.get(key)
    if (!fk && !/_ids?$/.test(c.column)) continue
    if (existing[key]) { out[key] = existing[key]; continue }
    const fks = fksOf.has(key) ? { fks: fksOf.get(key) } : {}
    if (classes[t].class === 'AOI') { out[key] = { target: 'AOI', rule: 'AOI', owner: 'AOI', ...fks, exempt: 'AOI' }; continue }  // follows the table
    if (c.column === 'org_id' || c.column === 'tenant_id') { out[key] = { target: 'organization', rule: 'org-column', owner: classes[t].owner, ...fks, seed: true }; continue }
    const target = fk?.target ?? NAME_TARGETS.find(([re]) => re.test(c.column))?.[1]
    if (!target) { out[key] = { target: 'unclassified', rule: 'unclassified', owner: classes[t].owner, ...fks, seed: true }; continue }
    out[key] = { target, rule: ruleFor(classes[target]?.class), owner: classes[t].owner, ...fks, seed: true }
  }
  return out
}

// ---- persisted references (json / jsonb) -----------------------------------------------------------------------
function seedJson(existing, classes) {
  const out = {}
  for (const t of tables) for (const c of columnsOf.get(t)) {
    if (!/^jsonb?$/.test(c.type)) continue
    const key = `${t}.${c.column}`
    if (existing[key]) out[key] = existing[key]
    else out[key] = classes[t].class === 'AOI' ? { refs: 'AOI', owner: 'AOI', exempt: 'AOI' } : { refs: 'unclassified', owner: classes[t].owner, seed: true }
  }
  return out
}

// ---- read / write ----------------------------------------------------------------------------------------------
function readExisting(file, name) {
  const full = path.join(manifestDir, file)
  if (!fs.existsSync(full)) return {}
  const text = fs.readFileSync(full, 'utf8')
  const start = text.indexOf(`export const ${name}`)
  // One row per line, written by writeManifest below: `  "key": {...JSON...},`.
  const rows = {}
  for (const line of text.slice(start).split('\n')) {
    const m = line.match(/^  ("[^"]+"): (\{.*\}),$/)
    if (m) rows[JSON.parse(m[1])] = JSON.parse(m[2])
  }
  return rows
}
function writeManifest(file, name, type, header, data) {
  const lines = Object.keys(data).sort().map(key => `  ${JSON.stringify(key)}: ${JSON.stringify(data[key])},`)
  fs.writeFileSync(path.join(manifestDir, file), `${header}\nimport type { ${type} } from './types'\n\nexport const ${name}: Readonly<Record<string, ${type}>> = {\n${lines.join('\n')}\n}\n`)
}
const header = what => `// MO-S2b ${what} — closed world: generated rows are refreshed by scripts/org-isolation/seed-reference-manifests.mjs,\n// reviewed rows are kept as written. \`unclassified\` / owner \`TBD\` rows are refused by the manifest tests.`

const classes = seedTables(readExisting('table-classes.ts', 'TABLE_CLASSES'))
const columns = seedColumns(readExisting('reference-columns.ts', 'REFERENCE_COLUMNS'), classes)
const json = seedJson(readExisting('persisted-references.ts', 'PERSISTED_REFERENCES'), classes)
writeManifest('table-classes.ts', 'TABLE_CLASSES', 'TableClassEntry', header('table classes (one class per public table)'), classes)
writeManifest('reference-columns.ts', 'REFERENCE_COLUMNS', 'ReferenceColumnEntry', header('reference columns (every _id/_ids column and every foreign-key column)'), columns)
writeManifest('persisted-references.ts', 'PERSISTED_REFERENCES', 'PersistedReferenceEntry', header('persisted references (every json/jsonb column)'), json)

const count = (data, field, value) => Object.values(data).filter(v => v[field] === value).length
console.log(JSON.stringify({
  seeds: [classes, columns, json].map(d => Object.values(d).filter(v => v.seed).length),
  tables: Object.keys(classes).length, unclassifiedTables: count(classes, 'class', 'unclassified'), tbdOwners: count(classes, 'owner', 'TBD'),
  columns: Object.keys(columns).length, unclassifiedColumns: count(columns, 'rule', 'unclassified'),
  json: Object.keys(json).length, unclassifiedJson: count(json, 'refs', 'unclassified'),
}))
