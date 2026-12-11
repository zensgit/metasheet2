/**
 * MO-S2b static guard over the three reference manifests (no database).
 *
 * - Every row is decided: no `unclassified`, no owner `TBD`, no unreviewed `seed`.
 * - Values are well formed: known classes and rules, owners are a slice id, `AOI` or `none`; O-direct names its
 *   organization column, O-parent its chain; reference targets are a classified table or a known word.
 * - Attendance: exactly the attendance-owned tables of scripts/attendance/w4c0-dml-inventory/table-classification.cjs
 *   (every bucket except `shared_hook`, plus its attendance_* shared ledgers) are marked AOI, and nothing else is (two-machine coordination §7).
 * - Both migration directories: every table a migration creates has a row, or is listed as retired.
 * - E11: a json row that names its writer's payload type pins that declaration; a new field turns the guard red.
 * The real-database comparison (org-reference-manifests.db.test.ts) checks the rows against the migrated schema.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import os from 'node:os'
import { describe, expect, it } from 'vitest'
import { checkPayloadWriters, payloadTypeDigest, payloadWriterDigest } from '../org-isolation/payload-digest'
import { OWNERSHIP_RESOLVERS } from '../org-isolation/ownership'
import { PERSISTED_REFERENCES } from '../org-isolation/manifests/persisted-references'
import { REFERENCE_COLUMNS } from '../org-isolation/manifests/reference-columns'
import { RETIRED_TABLES } from '../org-isolation/manifests/retired-tables'
import { TABLE_CLASSES } from '../org-isolation/manifests/table-classes'

const backend = path.resolve(__dirname, '../..')
const repo = path.resolve(backend, '../..')
const { TABLE_BUCKETS } = createRequire(__filename)(path.join(repo, 'scripts/attendance/w4c0-dml-inventory/table-classification.cjs')) as { TABLE_BUCKETS: Record<string, string> }

const CLASSES = new Set(['O-direct', 'O-parent', 'O-system', 'U-global', 'R-relation', 'P-catalog', 'P-infra', 'RBAC-global', 'legacy-off', 'AOI'])
const RULES = new Set(['P', 'X', 'org-column', 'none', 'AOI'])
// A slice, AOI, none (infrastructure), or existing (isolated by today's code; MO-S2a / MO-H0 cases pin it).
const OWNER = /^(MO-[A-Z][0-9]*[a-z]?|AOI|none|existing)$/
const undecided = (rows: Record<string, { seed?: true; owner: string }>, decided: (row: never) => boolean) =>
  Object.entries(rows).filter(([, row]) => row.seed || row.owner === 'TBD' || !decided(row as never)).map(([key]) => key)

describe('MO-S2b reference manifests (static)', () => {
  it('has no undecided row in any of the three manifests', () => {
    const tables = undecided(TABLE_CLASSES, (row: { class: string }) => CLASSES.has(row.class))
    const columns = undecided(REFERENCE_COLUMNS, (row: { rule: string }) => RULES.has(row.rule))
    const json = undecided(PERSISTED_REFERENCES, (row: { refs: unknown }) => row.refs !== 'unclassified')
    // `open` payloads (untyped, caller-defined) are decided: any id inside may be a reference, so the owner scans or types them.
    expect({ tables: tables.length, columns: columns.length, json: json.length }, [...tables, ...columns, ...json].slice(0, 40).join('\n'))
      .toEqual({ tables: 0, columns: 0, json: 0 })
  })

  it('keeps every value well formed', () => {
    for (const [table, row] of Object.entries(TABLE_CLASSES)) {
      expect(row.class === 'unclassified' || CLASSES.has(row.class), table).toBe(true)
      expect(row.owner === 'TBD' || OWNER.test(row.owner), table).toBe(true)
      if (row.class === 'O-direct' && !row.seed) expect(row.orgColumn, `${table} names its organization column`).toMatch(/^[a-z_]+( \(to add\))?$/)
      if (row.class === 'O-parent' && !row.seed) expect(row.parent, `${table} names its chain`).toMatch(/^[a-z0-9_, ]+ -> [a-z0-9_]+/)
    }
    for (const [key, row] of Object.entries(REFERENCE_COLUMNS)) {
      expect(key, 'table.column').toMatch(/^[a-z0-9_]+\.[a-z0-9_]+$/)
      expect(TABLE_CLASSES[key.split('.')[0]], `${key}: its table has a class`).toBeDefined()
      const knownTarget = ['organization', 'external', 'AOI', 'unclassified', 'none'].includes(row.target) || Boolean(TABLE_CLASSES[row.target])
        || /^handle:[a-z-]+$/.test(row.target) || /^polymorphic:\S+$/.test(row.target)
      expect(knownTarget, `${key} -> ${row.target}`).toBe(true)
    }
    for (const key of Object.keys(PERSISTED_REFERENCES)) expect(TABLE_CLASSES[key.split('.')[0]], key).toBeDefined()
  })

  it('marks exactly the attendance-owned tables as AOI and gives them no rules of their own', () => {
    // Attendance tables of the AOI classification, including its shared ledgers; the approval tables it hooks into stay MO's.
    const owned = Object.entries(TABLE_BUCKETS).filter(([table, bucket]) => bucket !== 'shared_hook' || table.startsWith('attendance_')).map(([table]) => table)
    const inSchema = owned.filter(table => TABLE_CLASSES[table])
    // AOI decides its own tables (coordination §7): a table AOI owns but has not classified yet is marked `aoiPending`
    // here and carries no MO rule; once AOI's classification lists it, the pending flag is stale and this goes red.
    const pending = Object.entries(TABLE_CLASSES).filter(([, row]) => row.aoiPending).map(([table]) => table)
    expect(pending.filter(table => TABLE_BUCKETS[table]), 'stale aoiPending').toEqual([])
    const marked = Object.entries(TABLE_CLASSES).filter(([, row]) => row.class === 'AOI').map(([table]) => table)
    expect(marked.sort()).toEqual([...inSchema, ...pending].sort())
    for (const table of marked) expect(TABLE_CLASSES[table].owner, table).toBe('AOI')
    for (const [key, row] of Object.entries(REFERENCE_COLUMNS)) if (marked.includes(key.split('.')[0])) expect(row, key).toMatchObject({ rule: 'AOI', owner: 'AOI' })
    for (const [key, row] of Object.entries(PERSISTED_REFERENCES)) if (marked.includes(key.split('.')[0])) expect(row, key).toMatchObject({ refs: 'AOI', owner: 'AOI' })
  })

  it('registers every table either migration directory creates, or lists it as retired', () => {
    const created = new Set<string>()
    for (const dir of ['src/db/migrations', 'migrations']) {
      for (const file of fs.readdirSync(path.join(backend, dir))) {
        const full = path.join(backend, dir, file)
        if (fs.statSync(full).isDirectory()) continue
        const text = fs.readFileSync(full, 'utf8')
        for (const m of text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?"?([a-z_][a-z0-9_]*)"?\s*\(/gi)) created.add(m[1].toLowerCase())
        for (const m of text.matchAll(/\.createTable\(\s*['"`]([a-z_][a-z0-9_]*)['"`]/g)) created.add(m[1])
      }
    }
    const missing = [...created].filter(table => !TABLE_CLASSES[table] && !RETIRED_TABLES.includes(table)).sort()
    expect(missing).toEqual([])
    const staleRetired = RETIRED_TABLES.filter(table => TABLE_CLASSES[table] || !created.has(table))
    expect(staleRetired).toEqual([])
  })

  it('E11: every json row that names its writer still matches the pinned payload declaration', () => {
    expect(checkPayloadWriters(repo, PERSISTED_REFERENCES)).toEqual([])
  })

  it('E11 acceptance: adding a reference field to a registered payload type turns the check red', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-s2b-e11-'))
    const file = 'payload.ts'
    const write = (body: string) => fs.writeFileSync(path.join(root, file), `export interface ButtonConfig {\n${body}\n}\n`)
    write('  label: string\n  recipients: Array<{ userId: string }>')
    const writer = { file, type: 'ButtonConfig' }
    const rows = { 'meta_buttons.config': { writer, writerDigest: payloadTypeDigest(root, writer)! } }
    expect(checkPayloadWriters(root, rows)).toEqual([])
    write('  // comments and layout do not matter\n  label: string\n\n  recipients: Array<{ userId: string }>')
    expect(checkPayloadWriters(root, rows)).toEqual([])
    write('  label: string\n  recipients: Array<{ userId: string }>\n  targetSheetId?: string')
    expect(checkPayloadWriters(root, rows)).toMatchObject([{ key: 'meta_buttons.config', expected: rows['meta_buttons.config'].writerDigest }])
    fs.rmSync(root, { recursive: true, force: true })
  })

  // E11 against the real writers (review round 1): a reference field added deep inside a registered payload must be found.
  function copyIntoScratch(files: string[]): string {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-s2b-e11-real-'))
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(scratch, file)), { recursive: true })
      fs.copyFileSync(path.join(repo, file), path.join(scratch, file))
    }
    return scratch
  }
  function inject(root: string, file: string, anchor: RegExp, addition: string): void {
    const full = path.join(root, file)
    const source = fs.readFileSync(full, 'utf8')
    expect(anchor.test(source), `${file} has ${anchor}`).toBe(true)
    fs.writeFileSync(full, source.replace(anchor, match => `${match}\n${addition}`))
  }

  it('E11 acceptance (approval graph): a person field added to ApprovalNodeConfig, nested under ApprovalGraph, turns the bound row red', () => {
    const file = 'packages/core-backend/src/types/approval-product.ts'
    const writer = { file, type: 'ApprovalGraph' }
    const scratch = copyIntoScratch([file])
    try {
      const rows = { 'approval_template_versions.approval_graph': { writer, writerDigest: payloadTypeDigest(scratch, writer)! } }
      expect(checkPayloadWriters(scratch, rows)).toEqual([])
      inject(scratch, file, /export interface ApprovalNodeConfig \{/, '  escalationApproverUserId?: string')
      expect(checkPayloadWriters(scratch, rows)).toMatchObject([{ key: 'approval_template_versions.approval_graph' }])
    } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
  })

  it('E11 acceptance (field configuration): a reference field added by the field-property writer turns the bound row red', () => {
    const file = 'packages/core-backend/src/multitable/field-codecs.ts'
    const writer = { kind: 'function' as const, file, symbol: 'sanitizeFieldProperty' }
    const scratch = copyIntoScratch([file])
    try {
      const rows = { 'meta_fields.property': { writer, writerDigest: payloadWriterDigest(scratch, writer) ?? 'unbound' } }
      expect(checkPayloadWriters(scratch, rows)).toEqual([])
      inject(scratch, file, /export function sanitizeFieldProperty\([^)]*\)[^{]*\{/, '  const escalationSheetId = (property as Record<string, unknown> | null)?.escalationSheetId; void escalationSheetId')
      expect(checkPayloadWriters(scratch, rows)).toMatchObject([{ key: 'meta_fields.property' }])
    } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
  })

  it('E11: every json row is bound to its writer, or says why it cannot be', () => {
    const unbound = Object.entries(PERSISTED_REFERENCES)
      .filter(([, row]) => row.refs !== 'AOI' && !row.writer && !(row as { exempt?: string }).exempt)
      .map(([key]) => key)
    expect(unbound).toEqual([])
  })

  it('gives every reference row a scan item and case, or a reason it needs none (review round 1)', () => {
    const problems: string[] = []
    const scans = new Set<string>()
    const check = (key: string, row: { scan?: string; case?: string; exempt?: string; owner: string; rule?: string }) => {
      if (row.scan) {
        if (!row.case) problems.push(`${key}: scan without case`)
        if (row.exempt) problems.push(`${key}: both scan and exempt`)
        if (scans.has(row.scan)) problems.push(`${key}: duplicate scan ${row.scan}`)
        scans.add(row.scan)
      } else if (!row.exempt) problems.push(`${key}: neither scan nor exempt`)
      if (['X', 'P', 'org-column'].includes(row.rule ?? '') && !/^(MO-[A-Z][0-9]*[a-z]?|existing)$/.test(row.owner)) problems.push(`${key}: ${row.rule} needs an owning slice, not ${row.owner}`)
    }
    for (const [key, row] of Object.entries(REFERENCE_COLUMNS)) check(key, row)
    for (const [key, row] of Object.entries(PERSISTED_REFERENCES)) {
      if (Array.isArray(row.refs) || row.refs === 'open') { if (!row.scan || !row.case) problems.push(`${key}: json references need a scan item`) }
      else if (row.scan) problems.push(`${key}: scan on a column without references`)
    }
    expect(problems).toEqual([])
  })

  it('resolves every table variant with a known resolver and real columns', () => {
    for (const [table, row] of Object.entries(TABLE_CLASSES)) for (const variant of row.variants ?? []) {
      expect(OWNERSHIP_RESOLVERS, `${table}/${variant.name}`).toContain(variant.resolve)
      expect(TABLE_CLASSES[variant.target], `${table}/${variant.name} -> ${variant.target}`).toBeDefined()
      expect(Object.keys(variant.when).length, `${table}/${variant.name}`).toBeGreaterThan(0)
    }
  })
})
