/**
 * MO-S2b closed-world checks, shared by the guards and by their own negative cases (mutation round): every check
 * returns the problems it finds, so a test can prove it reports a planted violation, and the guard asserts none.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { PersistedReferenceEntry, ReferenceColumnEntry, TableClassEntry } from './manifests/types'

export interface Manifests {
  classes: Readonly<Record<string, TableClassEntry>>
  columns: Readonly<Record<string, ReferenceColumnEntry>>
  json: Readonly<Record<string, PersistedReferenceEntry>>
}

/** Attendance alignment (coordination §7): exactly AOI's attendance tables (plus `aoiPending` ones) are AOI, owned by
 *  AOI, and their columns and json rows carry no MO rule. */
export function aoiAlignmentProblems(m: Manifests, buckets: Readonly<Record<string, string>>): string[] {
  const problems: string[] = []
  const owned = Object.entries(buckets).filter(([table, bucket]) => bucket !== 'shared_hook' || table.startsWith('attendance_')).map(([table]) => table)
  const expected = new Set(owned.filter(table => m.classes[table]))
  for (const [table, row] of Object.entries(m.classes)) {
    if (row.aoiPending) {
      if (buckets[table]) problems.push(`${table}: aoiPending but AOI's classification lists it`)
      else expected.add(table)
    }
  }
  const marked = new Set(Object.entries(m.classes).filter(([, row]) => row.class === 'AOI').map(([table]) => table))
  for (const table of expected) if (!marked.has(table)) problems.push(`${table}: attendance-owned but not marked AOI`)
  for (const table of marked) if (!expected.has(table)) problems.push(`${table}: marked AOI but not attendance-owned`)
  for (const table of marked) if (m.classes[table].owner !== 'AOI') problems.push(`${table}: AOI table owned by ${m.classes[table].owner}`)
  for (const [key, row] of Object.entries(m.columns)) {
    if (!marked.has(key.split('.')[0])) continue
    if (row.rule !== 'AOI' || row.owner !== 'AOI' || row.target !== 'AOI') problems.push(`${key}: AOI column with rule ${row.rule} / owner ${row.owner} / target ${row.target}`)
  }
  for (const [key, row] of Object.entries(m.json)) {
    if (!marked.has(key.split('.')[0])) continue
    if (row.refs !== 'AOI' || row.owner !== 'AOI') problems.push(`${key}: AOI json column with refs ${JSON.stringify(row.refs)} / owner ${row.owner}`)
  }
  return problems
}

/** Table names a migration file creates (SQL `CREATE TABLE` and Kysely `createTable`). */
export function tablesCreatedIn(dirs: string[]): Set<string> {
  const created = new Set<string>()
  for (const dir of dirs) {
    for (const file of fs.readdirSync(dir)) {
      const full = path.join(dir, file)
      if (fs.statSync(full).isDirectory()) continue
      const text = fs.readFileSync(full, 'utf8')
      for (const m of text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?"?([a-z_][a-z0-9_]*)"?\s*\(/gi)) created.add(m[1].toLowerCase())
      for (const m of text.matchAll(/\.createTable\(\s*['"`]([a-z_][a-z0-9_]*)['"`]/g)) created.add(m[1])
    }
  }
  return created
}

/** MO-H0 E11: every row of the unbound-writer backlog says why it stays, naming each function it excuses (so a further
 *  write in another function cannot sit under an old reason), and no reason is left without a backlog row. */
export function unboundReasonProblems(sites: readonly string[], reasons: Readonly<Record<string, string>>): string[] {
  const rows = new Map<string, Set<string>>()
  for (const site of sites) {
    const [key, , fn] = site.split(' | ')
    if (!rows.has(key)) rows.set(key, new Set())
    rows.get(key)!.add(fn)
  }
  const problems: string[] = []
  for (const [key, functions] of rows) {
    const reason = reasons[key]
    if (!reason?.trim()) { problems.push(`${key}: no reason`); continue }
    for (const fn of functions) {
      const named = new RegExp(`(?<![\\w.])${fn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.])`)
      if (!named.test(reason)) problems.push(`${key}: the reason does not name ${fn}`)
    }
  }
  for (const key of Object.keys(reasons)) if (!rows.has(key)) problems.push(`${key}: a reason without a backlog row`)
  return problems
}

/** MO-H0 E11: each owner slice of a row left unbound has its acceptance on record ('pending' until it accepts). */
export function unboundAcceptanceProblems(sites: readonly string[], json: Manifests['json'], acceptance: Readonly<Record<string, string>>): string[] {
  const owners = new Set(sites.map(site => json[site.split(' | ')[0]]?.owner ?? '?'))
  const problems = [...owners].filter(owner => !acceptance[owner]).map(owner => `${owner}: rows left unbound without an acceptance record`)
  for (const [owner, state] of Object.entries(acceptance)) {
    if (!owners.has(owner)) problems.push(`${owner}: an acceptance record without a backlog row`)
    else if (state !== 'pending' && !/^accepted: \S/.test(state)) problems.push(`${owner}: "${state}" is neither pending nor accepted: <who, when>`)
  }
  return problems.sort()
}

/** Tables a migration creates with no table-class row and no retirement entry, and retirement entries gone stale. */
export function migrationRegistrationProblems(created: Set<string>, classes: Manifests['classes'], retired: readonly string[]): { missing: string[]; staleRetired: string[] } {
  return {
    missing: [...created].filter(table => !classes[table] && !retired.includes(table)).sort(),
    staleRetired: retired.filter(table => Boolean(classes[table]) || !created.has(table)),
  }
}
