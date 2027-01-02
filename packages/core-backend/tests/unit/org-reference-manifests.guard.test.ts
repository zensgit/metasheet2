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
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import os from 'node:os'
import { describe, expect, it } from 'vitest'
import { checkPayloadWriters, createPayloadProgram, payloadTypeDigest, payloadWriterDigest, type PayloadBinding } from '../org-isolation/payload-digest'
import { unboundJsonWriterSiteList, unboundJsonWriterSites, jsonWriterSites } from '../org-isolation/json-writer-sites'
import { OWNERSHIP_RESOLVERS, ownershipBasis, parentChain } from '../org-isolation/ownership'
import { aoiAlignmentProblems, migrationRegistrationProblems, tablesCreatedIn, unboundAcceptanceProblems, unboundReasonProblems } from '../org-isolation/manifest-checks'
import { PERSISTED_REFERENCES } from '../org-isolation/manifests/persisted-references'
import { REFERENCE_COLUMNS } from '../org-isolation/manifests/reference-columns'
import { RETIRED_TABLES } from '../org-isolation/manifests/retired-tables'
import { UNBOUND_JSON_WRITERS, UNBOUND_OWNER_ACCEPTANCE, UNBOUND_REASONS } from '../org-isolation/manifests/unbound-json-writers'
import { TABLE_CLASSES } from '../org-isolation/manifests/table-classes'

const backend = path.resolve(__dirname, '../..')
const repo = path.resolve(backend, '../..')
const { TABLE_BUCKETS } = createRequire(__filename)(path.join(repo, 'scripts/attendance/w4c0-dml-inventory/table-classification.cjs')) as { TABLE_BUCKETS: Record<string, string> }

const MANIFESTS = { classes: TABLE_CLASSES, columns: REFERENCE_COLUMNS, json: PERSISTED_REFERENCES }
const CLASSES = new Set(['O-direct', 'O-parent', 'O-system', 'U-global', 'R-relation', 'P-catalog', 'P-infra', 'RBAC-global', 'legacy-off', 'AOI'])
const RULES = new Set(['P', 'X', 'org-column', 'none', 'AOI'])
// A slice, AOI, none (infrastructure), or existing (isolated by today's code; MO-S2a / MO-H0 cases pin it).
const OWNER = /^(MO-[A-Z][0-9]*[a-z]?|AOI|none|existing)$/
const undecided = (rows: Record<string, { seed?: true; owner: string }>, decided: (row: never) => boolean) =>
  Object.entries(rows).filter(([, row]) => row.seed || row.owner === 'TBD' || !decided(row as never)).map(([key]) => key)

const bindingsOf = (rows: Readonly<Record<string, { writer?: PayloadBinding | PayloadBinding[] }>>) =>
  Object.values(rows).flatMap(row => row.writer ? ([] as PayloadBinding[]).concat(row.writer) : [])
const programOf = (root: string, rows: Readonly<Record<string, { writer?: PayloadBinding | PayloadBinding[] }>>) =>
  createPayloadProgram(root, bindingsOf(rows).map(b => b.file), true)
// One program over the whole backend for the E11 cases on the repository (its closures are cached on it).
let shared: ReturnType<typeof createPayloadProgram> | undefined
const repoProgram = () => (shared ??= programOf(repo, PERSISTED_REFERENCES))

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
    expect(aoiAlignmentProblems(MANIFESTS, TABLE_BUCKETS)).toEqual([])
  })

  it('reports each kind of attendance misalignment (negative cases)', () => {
    const attendance = Object.keys(TABLE_CLASSES).find(table => TABLE_CLASSES[table].class === 'AOI' && table.startsWith('attendance_'))!
    const column = Object.keys(REFERENCE_COLUMNS).find(key => key.startsWith(`${attendance}.`))!
    const json = Object.keys(PERSISTED_REFERENCES).find(key => TABLE_CLASSES[key.split('.')[0]]?.class === 'AOI')!
    const other = Object.keys(TABLE_CLASSES).find(table => TABLE_CLASSES[table].class === 'O-direct')!
    const with_ = (patch: Partial<{ classes: object; columns: object; json: object }>) => ({
      classes: { ...TABLE_CLASSES, ...(patch.classes ?? {}) }, columns: { ...REFERENCE_COLUMNS, ...(patch.columns ?? {}) }, json: { ...PERSISTED_REFERENCES, ...(patch.json ?? {}) },
    }) as never
    expect(aoiAlignmentProblems(with_({ classes: { [attendance]: { class: 'AOI', owner: 'MO-H1' } } }), TABLE_BUCKETS)).toContain(`${attendance}: AOI table owned by MO-H1`)
    expect(aoiAlignmentProblems(with_({ columns: { [column]: { ...REFERENCE_COLUMNS[column], owner: 'MO-H1' } } }), TABLE_BUCKETS).join('\n')).toContain(`${column}: AOI column`)
    expect(aoiAlignmentProblems(with_({ json: { [json]: { ...PERSISTED_REFERENCES[json], owner: 'MO-H1' } } }), TABLE_BUCKETS).join('\n')).toContain(`${json}: AOI json column`)
    expect(aoiAlignmentProblems(with_({ classes: { [other]: { class: 'AOI', owner: 'AOI' } } }), TABLE_BUCKETS)).toContain(`${other}: marked AOI but not attendance-owned`)
    expect(aoiAlignmentProblems(with_({ classes: { [attendance]: { class: 'O-direct', owner: 'AOI', orgColumn: 'org_id' } } }), TABLE_BUCKETS)).toContain(`${attendance}: attendance-owned but not marked AOI`)
  })

  it('registers every table either migration directory creates, or lists it as retired', () => {
    const created = tablesCreatedIn(['src/db/migrations', 'migrations'].map(dir => path.join(backend, dir)))
    expect(created.size).toBeGreaterThan(500)
    expect(migrationRegistrationProblems(created, TABLE_CLASSES, RETIRED_TABLES)).toEqual({ missing: [], staleRetired: [] })
  })

  it('finds an unregistered table in a migration that is not in any snapshot (negative case)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-s2b-migrations-'))
    try {
      fs.writeFileSync(path.join(dir, 'zzzz29991231000000_fixture.ts'), [
        "await sql`CREATE TABLE IF NOT EXISTS mo_s2b_fixture_sql (id text PRIMARY KEY)`.execute(db)",
        "await db.schema.createTable('mo_s2b_fixture_kysely').addColumn('id', 'text').execute()",
      ].join('\n'))
      const created = tablesCreatedIn([dir])
      expect(migrationRegistrationProblems(created, TABLE_CLASSES, RETIRED_TABLES).missing).toEqual(['mo_s2b_fixture_kysely', 'mo_s2b_fixture_sql'])
      expect(migrationRegistrationProblems(created, TABLE_CLASSES, ['mo_s2b_fixture_sql', 'never_created']).staleRetired).toEqual(['never_created'])
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })

  it('E11: a bound writer whose type no longer exists is reported (negative case)', () => {
    const [key, row] = Object.entries(PERSISTED_REFERENCES).find(([, r]) => r.writer?.kind === 'type')!
    const broken = { [key]: { ...row, writer: { ...row.writer!, symbol: 'NoSuchPayloadTypeAnywhere' } } }
    expect(checkPayloadWriters(repo, broken)).toEqual([{ key, expected: row.writerDigest, actual: null }])
    const missingFile = { [key]: { ...row, writer: { ...row.writer!, file: 'packages/core-backend/src/no-such-file.ts' } } }
    expect(checkPayloadWriters(repo, missingFile)).toEqual([{ key, expected: row.writerDigest, actual: null }])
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

  // Review round 2 (found on the second rebase: main turned `rows.map(f => serializeFieldRow(f))` into
  // `rows.map(serializeFieldRow)` and the helper fell out of every closure): a function handed over by reference is
  // called later, so the closure follows it like a call — a plain function, a const arrow function and a method.
  it('E11 acceptance: a helper the writer hands over by reference (map(fn), callback) is in the closure', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-s2b-e11-ref-'))
    try {
      const file = 'writer.ts'
      const write = (helpers: string) => fs.writeFileSync(path.join(root, file), `${helpers}
export class Rows { static tag(row: { id: string }) { return { ...row, tagged: true } } }
export function buildPayload(rows: Array<{ id: string }>) {
  return { items: rows.map(withOwner).map(normalize).map(Rows.tag) }
}
`)
      const helpers = (owner: string, normalize: string) => `function withOwner(row: { id: string }) { return { ...row${owner} } }
const normalize = (row: { id: string }) => ({ ...row${normalize} })`
      write(helpers('', ''))
      const writer = { kind: 'function' as const, file, symbol: 'buildPayload' }
      const rows = { 'synthetic.payload': { writer, writerDigest: payloadWriterDigest(root, writer)! } }
      expect(checkPayloadWriters(root, rows)).toEqual([])
      write(helpers(', reviewerUserId: row.id', ''))
      expect(checkPayloadWriters(root, rows), 'a function declaration passed to map').toMatchObject([{ key: 'synthetic.payload' }])
      write(helpers('', ', reviewerUserId: row.id'))
      expect(checkPayloadWriters(root, rows), 'a const arrow function passed to map').toMatchObject([{ key: 'synthetic.payload' }])
      write(helpers('', ''))
      const original = fs.readFileSync(path.join(root, file), 'utf8')
      fs.writeFileSync(path.join(root, file), original.replace('tagged: true', 'tagged: true, reviewerUserId: row.id'))
      expect(checkPayloadWriters(root, rows), 'a static method passed to map').toMatchObject([{ key: 'synthetic.payload' }])
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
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

  // Review round 2: the real writer path, end to end. In a scratch copy of the backend source, a helper that
  // sanitizeFieldProperty really calls emits one more person field — the field must reach the function's output (run
  // with tsx) and the bound row must turn red. Same for an object literal a real producer hands to the outbox.
  function scratchBackend(): string {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-s2b-e11-backend-'))
    const be = path.join(scratch, 'packages/core-backend')
    fs.mkdirSync(be, { recursive: true })
    fs.cpSync(path.join(backend, 'src'), path.join(be, 'src'), { recursive: true })
    for (const file of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(backend, file), path.join(be, file))
    // A Windows junction links these local directories without requiring a symbolic-link privilege.
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    fs.symlinkSync(path.join(backend, 'node_modules'), path.join(be, 'node_modules'), linkType)
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(scratch, 'node_modules'), linkType)
    // Every plugin file a row binds (the approval snapshot rows bind the after-sales and attendance payload builders).
    const pluginFiles = new Set(Object.values(PERSISTED_REFERENCES).flatMap(row => row.writer ? ([] as Array<{ file: string }>).concat(row.writer as never) : [])
      .map(binding => binding.file).filter(file => file.startsWith('plugins/')))
    // The whole plugin (what its files require is in their closures), without node_modules.
    for (const plugin of new Set([...pluginFiles].map(file => file.split('/').slice(0, 2).join('/')))) {
      fs.cpSync(path.join(repo, plugin), path.join(scratch, plugin), { recursive: true, filter: source => !source.includes(`${path.sep}node_modules`) })
    }
    return scratch
  }
  function patch(root: string, file: string, from: string, to: string): void {
    const full = path.join(root, file)
    const source = fs.readFileSync(full, 'utf8')
    expect(source.includes(from), `${file} has the anchor`).toBe(true)
    fs.writeFileSync(full, source.replace(from, to))
  }

  // Attack test F4: the same write of a bound column, also where no single literal holds it.
  it('E11 closed world: a write is a site however its statement, table or column list is spelled', () => {
    const key = 'approval_instances.policy_snapshot'
    const probe = 'packages/core-backend/src/services/zz-e11-writer-shapes.ts'
    const set = 'SET policy_snapshot = $2::jsonb WHERE id = $1'
    const shapes: Record<string, string> = {
      aTemplate: `(query: any) => query(\`UPDATE approval_instances ${set}\`, [])`,
      oneString: `(query: any) => query('UPDATE approval_instances ${set}', [])`,
      anAlias: `(query: any) => query('UPDATE approval_instances AS t ${set}', [])`,
      aBuilder: `(db: any) => db.updateTable('approval_instances').set({ policy_snapshot: '{}' }).execute()`,
      splitByPlus: `(query: any) => query('UPDATE approval_instances SET ' + 'policy_snapshot = $2::jsonb ' + 'WHERE id = $1', [])`,
      constantTable: `(db: any) => { const TABLE = 'approval_instances'; return db.updateTable(TABLE).set({ policy_snapshot: '{}' }).execute() }`,
      constantInTemplate: `(query: any) => { const TABLE = 'approval_instances'; return query(\`UPDATE \${TABLE} SET policy_snapshot = '{}'\`, []) }`,
      constantColumns: `(query: any) => { const COLUMNS = 'id, policy_snapshot'; return query(\`INSERT INTO approval_instances (\${COLUMNS}) VALUES (1, 2)\`, []) }`,
      splicedColumns: `(query: any, columns: string[]) => query(\`INSERT INTO approval_instances (\${columns.join(', ')}) VALUES (1, 2)\`, [])`,
      // No operand is a literal: every piece is a constant, one of them itself a `+` of literals, two from another file.
      constantsOnly: `(query: any) => { const HEAD = 'UPDATE approval_instances '; const SET = "SET policy_snapshot = '{}'"; return query(HEAD + SET, []) }`,
      importedParts: `(query: any) => query(PART_HEAD + PART_SET, [])`,
      // Final review: the `FROM` of `IS NOT DISTINCT FROM` ended the SET list, so what followed it went unseen.
      afterDistinctFrom: `(query: any) => query('UPDATE approval_instances SET updated_at = CASE WHEN id IS NOT DISTINCT FROM $1 THEN now() END, ${set.slice(4)}', [])`,
      tupleSet: `(query: any) => query('UPDATE approval_instances SET (status, policy_snapshot) = ($1, $2) WHERE id = $3', [])`,
      onConflict: `(query: any) => query('INSERT INTO approval_instances (id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET policy_snapshot = $2', [])`,
      // A copy of whole rows names no column, so it writes every one (the audit archive does).
      wholeRows: `(query: any) => query('INSERT INTO approval_instances SELECT * FROM approval_instances_old', [])`,
    }
    const parts = 'packages/core-backend/src/services/zz-e11-writer-parts.ts'
    const scratch = scratchBackend()
    try {
      const source = Object.entries(shapes).map(([name, body]) => `export const ${name} = ${body}`).join('\n')
      fs.writeFileSync(path.join(scratch, parts),
        "export const PART_HEAD = 'UPDATE approval_instances '\nexport const PART_SET = 'SET policy_snapshot = ' + \"'{}'\"\n")
      // Controls that are no site: another table, and a sum of numbers.
      fs.writeFileSync(path.join(scratch, probe), [
        "import { PART_HEAD, PART_SET } from './zz-e11-writer-parts'", source,
        "export const anotherTable = (query: any) => query('UPDATE zz_other SET policy_snapshot = 1', [])",
        'export const aSum = (query: any) => { const ROWS = 1000; const MORE = 1; return query(ROWS + MORE, []) }', '',
      ].join('\n'))
      const rows = { [key]: PERSISTED_REFERENCES[key] }
      const program = createPayloadProgram(scratch, [...bindingsOf(rows).map(b => b.file), probe, parts])
      const found = unboundJsonWriterSiteList(scratch, rows, program).filter(site => site.file === probe).map(site => site.fn)
      expect(found.sort()).toEqual(Object.keys(shapes).sort())
    } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
  }, 300_000)

  it('E11 acceptance (field property, real writer path): a helper that adds a person field changes the output and turns the row red', () => {
    const key = 'meta_fields.property'
    const row = PERSISTED_REFERENCES[key]
    expect(([] as PayloadBinding[]).concat(row.writer!)).toContainEqual(expect.objectContaining({ kind: 'function', symbol: 'sanitizeFieldProperty' }))
    const scratch = scratchBackend()
    try {
      const rows = { [key]: row }
      expect(checkPayloadWriters(scratch, rows), 'the scratch copy reproduces the pinned digest').toEqual([])
      const run = () => {
        const result = spawnSync(process.execPath, [createRequire(__filename).resolve('tsx/cli'), '-e',
          "const { sanitizeFieldProperty } = require('./src/multitable/field-codecs.ts'); process.stdout.write(JSON.stringify(sanitizeFieldProperty('string', {})), () => process.exit(0))"],
        { cwd: path.join(scratch, 'packages/core-backend'), encoding: 'utf8', timeout: 60_000 })
        if (result.error) throw result.error
        expect(result.status, result.stderr).toBe(0)
        return result
      }
      expect(JSON.parse(run().stdout)).not.toHaveProperty('reviewerUserId')
      // The last helper of the composition chain (stock-preparation-manual-rows.ts) now emits a person id.
      patch(scratch, 'packages/core-backend/src/multitable/stock-preparation-manual-rows.ts',
        'export function withManualRowPolicyKey(sanitized: Record<string, unknown>, source: unknown): Record<string, unknown> {',
        'export function withManualRowPolicyKey(sanitized: Record<string, unknown>, source: unknown): Record<string, unknown> {\n  sanitized = { ...sanitized, reviewerUserId: \'probe-reviewer\' }')
      expect(JSON.parse(run().stdout)).toMatchObject({ reviewerUserId: 'probe-reviewer' })
      expect(checkPayloadWriters(scratch, rows)).toMatchObject([{ key, expected: row.writerDigest }])
    } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
  }, 120_000)

  it('E11 acceptance (automation outbox, real producers): a field added to a payload a producer enqueues turns the row red', () => {
    const key = 'meta_automation_outbox.payload'
    const row = PERSISTED_REFERENCES[key]
    const scratch = scratchBackend()
    try {
      const rows = { [key]: row }
      expect(checkPayloadWriters(scratch, rows)).toEqual([])
      // integration.run_finished: the stored payload is exactly this literal (automation-service.ts).
      patch(scratch, 'packages/core-backend/src/multitable/automation-service.ts', 'const payload = { event, route }', 'const payload = { event, route, reviewerUserId: event.eventId }')
      expect(checkPayloadWriters(scratch, rows)).toMatchObject([{ key, expected: row.writerDigest }])
    } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
    // The binding names the producers, not the `payload: unknown` sink.
    expect(Array.isArray(row.writer) && row.writer.map(b => b.symbol)).toEqual(expect.arrayContaining(['enqueueRecordEventIfDurable', 'enqueueApprovalEventIfDurable', 'produceAutomationEvent']))
  }, 120_000)

  it('E11: every json row is bound to its writer, or says why it cannot be', () => {
    const unbound = Object.entries(PERSISTED_REFERENCES)
      .filter(([, row]) => row.refs !== 'AOI' && !row.writer && !(row as { exempt?: string }).exempt)
      .map(([key]) => key)
    expect(unbound).toEqual([])
  })

  it('E11 write binding: it follows what flows into the bound column of one write, and nothing else of the handler', () => {
    const scratch = scratchBackend()
    try {
      const probe = 'packages/core-backend/src/services/e11-probe-slice.ts'
      const sql = "    await query('UPDATE approval_instances SET policy_snapshot = $2::jsonb, updated_by = $3 WHERE id = $1', ['apv', JSON.stringify(payload), actor])"
      const kysely = "    await db.updateTable('approval_instances').set({ policy_snapshot: JSON.stringify(payload), updated_by: actor }).execute()"
      const handler = (write: string, over: { built?: string; changed?: string; actor?: string; after?: string } = {}) => [
        'type Query = (sql: string, params: unknown[]) => Promise<unknown>',
        `function probePayload(userId: string): Record<string, unknown> { return ${over.built ?? '{ userId }'} }`,
        `function probeActor(): string { return ${over.actor ?? "'a'"} }`,
        'export const probeRoutes = (query: Query, db: any, on: (handler: (body: { userId: string }) => Promise<void>) => void) => {',
        '  on(async (body) => {',
        '    const actor = probeActor()',
        '    const payload = probePayload(body.userId)',
        `    if (body.userId) ${over.changed ?? 'payload.seen = true'}`,
        write,
        over.after ?? '',
        '  })',
        '}',
        '',
      ].join('\n')
      const key = 'approval_instances.policy_snapshot'
      const rows = { [key]: PERSISTED_REFERENCES[key] }
      const checkBinding = (): PayloadBinding => {
        // One program over the whole scratch backend serves the three checks of this source.
        const program = programOf(scratch, rows)
        const found = unboundJsonWriterSites(scratch, rows, program)
        expect(found).toHaveLength(1)
        const [, file, symbol, id] = found[0].split(' | ')
        expect([file, symbol]).toEqual([probe, 'probeRoutes'])
        const binding: PayloadBinding = { kind: 'write', file, symbol, write: id, column: 'policy_snapshot' }
        const bound = { [key]: { ...rows[key], writer: [...bindingsOf(rows), binding] } }
        expect(unboundJsonWriterSites(scratch, bound, program)).toEqual([])
        // A binding of another column of the same write holds nothing of this one.
        const other = { [key]: { ...rows[key], writer: [...bindingsOf(rows), { ...binding, column: 'metadata' }] } }
        expect(unboundJsonWriterSites(scratch, other, program)).toHaveLength(1)
        return binding
      }
      for (const write of [sql, kysely]) {
        const save = (source: string) => fs.writeFileSync(path.join(scratch, probe), source)
        save(handler(write))
        const binding = checkBinding()

        const digest = () => payloadWriterDigest(scratch, binding)
        const first = digest()
        expect(first).toMatch(/^[0-9a-f]{64}$/)
        // A field added by the helper that builds the value, or by a later change of the local, is seen.
        save(handler(write, { built: '{ userId, reviewerUserId: userId }' }))
        expect(digest()).not.toBe(first)
        save(handler(write, { changed: 'payload.reviewerUserId = body.userId' }))
        expect(digest()).not.toBe(first)
        // What another column takes is not part of this one.
        save(handler(write, { actor: "'b'" }))
        expect(digest()).toBe(first)
        // A second identical write is held by the same binding, and moves the digest.
        save(handler(write, { after: write }))
        expect(digest()).not.toBe(first)
        // A write whose own text changed is another write: the binding no longer finds it.
        save(handler(write.replace('WHERE id = $1', 'WHERE id = $1 AND true').replace('updated_by: actor }', 'updated_by: actor, note: null }')))
        expect(digest()).toBeNull()
      }
    } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
  }, 300_000)

  it('E11 closed world: a new writer of a bound column outside its binding is reported in every shape, and binding it clears it (negative case)', () => {
    const scratch = scratchBackend()
    try {
      // Plain SQL; Kysely with the table name behind a cast; a spliced SET (attack round 5); and a plugin (attack round 5).
      const probe = 'packages/core-backend/src/services/e11-probe-writer.ts'
      fs.writeFileSync(path.join(scratch, probe), [
        'type Query = (sql: string, params: unknown[]) => Promise<unknown>',
        'export async function probeWriter(query: Query): Promise<void> {',
        "  await query('UPDATE approval_instances SET policy_snapshot = $2::jsonb WHERE id = $1', ['apv', JSON.stringify({ reviewerUserId: 'u' })])",
        '}',
        'export async function probeAliasWriter(query: Query): Promise<void> {',
        "  await query('INSERT INTO approval_instances AS a (id, policy_snapshot) VALUES ($1, $2)', ['apv', '{}'])",
        '}',
        'export async function probeCastWriter(db: any): Promise<void> {',
        "  await db.updateTable('approval_instances' as never).set({ policy_snapshot: JSON.stringify({ reviewerUserId: 'u' }) } as never).execute()",
        '}',
        'export async function probeSplicedWriter(query: Query): Promise<void> {',
        '  const sets: string[] = []',
        '  sets.push(`policy_snapshot = $1`)',
        "  await query(`UPDATE approval_instances SET ${sets.join(', ')} WHERE id = $2`, [JSON.stringify({ reviewerUserId: 'u' }), 'apv'])",
        '}',
        '',
      ].join('\n'))
      const pluginProbe = 'plugins/plugin-e11-probe/index.cjs'
      fs.mkdirSync(path.join(scratch, 'plugins/plugin-e11-probe'), { recursive: true })
      fs.writeFileSync(path.join(scratch, pluginProbe), [
        'async function pluginProbeWriter(client) {',
        "  await client.query('INSERT INTO approval_instances (id, policy_snapshot) VALUES ($1, $2)', ['apv', JSON.stringify({ reviewerUserId: 'u' })])",
        '}',
        'module.exports = { pluginProbeWriter }',
        '',
      ].join('\n'))
      const key = 'approval_instances.policy_snapshot'
      const rows = { [key]: PERSISTED_REFERENCES[key] }
      // Let the first program go out of scope before rebuilding with the newly bound plugin file.
      const listUnbound = () => unboundJsonWriterSites(scratch, rows, programOf(scratch, rows))
      const found = listUnbound()
      expect(found.map(site => site.split(' | ').slice(0, 3).join(' | '))).toEqual([
        `${key} | ${probe} | probeAliasWriter`,
        `${key} | ${probe} | probeCastWriter`,
        `${key} | ${probe} | probeSplicedWriter`,
        `${key} | ${probe} | probeWriter`,
        `${key} | ${pluginProbe} | pluginProbeWriter`,
      ].sort())
      for (const site of found) expect(site.split(' | ')[3], site).toMatch(/^[0-9a-f]{8}$/)
      const probes = [
        ...['probeWriter', 'probeAliasWriter', 'probeCastWriter', 'probeSplicedWriter'].map(symbol => ({ kind: 'function' as const, file: probe, symbol })),
        { kind: 'function' as const, file: pluginProbe, symbol: 'pluginProbeWriter' },
      ]
      const bound = { [key]: { ...rows[key], writer: [...bindingsOf(rows), ...probes] } }
      expect(unboundJsonWriterSites(scratch, bound, programOf(scratch, bound))).toEqual([])
    } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
  }, 300_000)

  // Final review: the integration plugin writes most of its rows through its db helper, with no SQL at the call.
  it('E11 closed world: a write through the plugin db helper is a site, and a table that cannot be read is reported', () => {
    const scratch = scratchBackend()
    try {
      const probe = 'plugins/plugin-e11-probe/index.cjs'
      fs.mkdirSync(path.join(scratch, 'plugins/plugin-e11-probe'), { recursive: true })
      fs.writeFileSync(path.join(scratch, 'plugins/plugin-e11-probe/tables.cjs'),
        "module.exports = { TABLES: Object.freeze({ run: 'integration_runs' }) }\n")
      fs.writeFileSync(path.join(scratch, probe), [
        "const { TABLES } = require('./tables.cjs')",
        "const RUNS = 'integration_runs'",
        'async function literalRow(db, userId) { await db.insertOne(TABLES.run, { id: 1, details: { reviewerUserId: userId } }) }',
        "async function builtRow(db, userId) { const set = { status: 'done' }; set.details = { userId }; await db.updateRow(RUNS, set, { id: 1 }) }",
        'async function unreadRow(trx, row) { await trx.upsertOne(RUNS, row, { conflictColumns: [] }) }',
        'async function manyRows(db, rows) { await db.insertMany(RUNS, rows.map(one => one)) }',
        // Controls: no bound column, and a helper that only passes a write on.
        "async function otherColumn(db) { await db.updateRow(RUNS, { status: 'x' }, { id: 1 }) }",
        'function wrap(db) { return { async insertOne(table, row) { return db.insertOne(table, { ...row, created_at: 1 }) } } }',
        'async function unreadTable(db, table) { await db.insertOne(table, { id: 1 }) }',
        'module.exports = { literalRow, builtRow, unreadRow, manyRows, otherColumn, wrap, unreadTable }',
        '',
      ].join('\n'))
      // An ES module imports the same names; no row binds any of these files, so no types describe them.
      const esm = 'plugins/plugin-e11-probe/ports.mjs'
      fs.writeFileSync(path.join(scratch, esm), [
        "import tables from './tables.cjs'",
        'const { TABLES } = tables',
        "export async function importedRow(db) { await db.insertOneIfAbsent(TABLES.run, { details: {} }, { conflictColumns: ['id'] }) }",
        '',
      ].join('\n'))
      const key = 'integration_runs.details'
      const rows = { [key]: PERSISTED_REFERENCES[key] }
      const checkHelperWrite = () => {
        const program = programOf(scratch, rows)
        const unread: string[] = []
        const found = jsonWriterSites(scratch, rows, program, unread).filter(site => site.file === probe).map(site => site.fn)
        expect(found.sort()).toEqual(['builtRow', 'literalRow', 'manyRows', 'unreadRow'])
        expect(jsonWriterSites(scratch, rows, program).filter(site => site.file === esm).map(site => site.fn)).toEqual(['importedRow'])
        expect(unread.filter(line => line.startsWith(probe)).map(line => line.split(' | ')[1])).toEqual(['unreadTable'])
        // A `write` binding holds a helper write as it holds any other.
        const site = unboundJsonWriterSiteList(scratch, rows, program).find(one => one.file === probe && one.fn === 'literalRow')!
        return site.id.split(' | ')[3]
      }
      const write = checkHelperWrite()
      const bound = {
        [key]: { ...rows[key], writer: [...bindingsOf(rows), { kind: 'write' as const, file: probe, symbol: 'literalRow', write, column: 'details' }] },
      }
      const left = unboundJsonWriterSiteList(scratch, bound, programOf(scratch, bound)).filter(one => one.file === probe).map(one => one.fn)
      expect(left.sort()).toEqual(['builtRow', 'manyRows', 'unreadRow'])
    } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
  }, 300_000)

  it('E11 closed world: every row left in the backlog says why, naming the functions, and no reason is left over', () => {
    expect(unboundReasonProblems(UNBOUND_JSON_WRITERS, UNBOUND_REASONS)).toEqual([])
  })

  it('E11 closed world: every owner slice of an unbound row has its acceptance on record', () => {
    expect(unboundAcceptanceProblems(UNBOUND_JSON_WRITERS, PERSISTED_REFERENCES, UNBOUND_OWNER_ACCEPTANCE)).toEqual([])
    const sites = ['alpha.data | src/a.ts | f | 1']
    const json = { 'alpha.data': { refs: 'none' as const, owner: 'MO-H1' } }
    expect(unboundAcceptanceProblems(sites, json, {})).toEqual(['MO-H1: rows left unbound without an acceptance record'])
    expect(unboundAcceptanceProblems(sites, json, { 'MO-H1': 'yes', 'MO-H2': 'pending' }))
      .toEqual(['MO-H1: "yes" is neither pending nor accepted: <who, when>', 'MO-H2: an acceptance record without a backlog row'])
    expect(unboundAcceptanceProblems(sites, json, { 'MO-H1': 'accepted: MO-H1 2027-01-02' })).toEqual([])
  })

  it('E11 closed world: a backlog row without a reason, a reason without a row and an unnamed function are reported (negative case)', () => {
    const sites = [
      'alpha.data | src/a.ts | bigRouter | 00000001',
      'alpha.data | src/a.ts | Service.write | 00000002',
      'beta.meta | src/b.ts | <module> | 00000003',
    ]
    const reasons = {
      'alpha.data': 'bigRouter: 900 lines; Service.write: 400 lines',
      'beta.meta': '<module>: an anonymous route handler, no declaration to bind',
    }
    expect(unboundReasonProblems(sites, reasons)).toEqual([])
    expect(unboundReasonProblems(sites, { 'alpha.data': reasons['alpha.data'] })).toEqual(['beta.meta: no reason'])
    expect(unboundReasonProblems(sites, { ...reasons, 'beta.meta': '  ' })).toEqual(['beta.meta: no reason'])
    expect(unboundReasonProblems(sites, { ...reasons, 'gamma.data': 'bound since' })).toEqual(['gamma.data: a reason without a backlog row'])
    // A write in a further function of a listed row is not covered by the old reason; a longer name does not count.
    expect(unboundReasonProblems(sites, { ...reasons, 'alpha.data': 'bigRouter: 900 lines; Service.writeAll: 400 lines' }))
      .toEqual(['alpha.data: the reason does not name Service.write'])
  })

  // Final review (2026-12-20): one entry per function hid a second write beside a listed one. Every write is an entry of
  // its own: a further write in the same function is a new entry (red against a list that held the first), an identical
  // one is told apart by order, and the id stays when lines move around the write.
  it('E11 closed world: a second write in a function already listed is a new entry, and an id does not move with the lines', () => {
    const scratch = scratchBackend()
    try {
      const probe = 'packages/core-backend/src/services/e11-probe-same-function.ts'
      const key = 'approval_instances.policy_snapshot'
      const rows = { [key]: PERSISTED_REFERENCES[key] }
      const write = (writes: string[], padding = 0) => fs.writeFileSync(path.join(scratch, probe), [
        ...Array.from({ length: padding }, () => '// moved down'),
        'export async function probeSameFunction(query: (sql: string, params: unknown[]) => Promise<unknown>): Promise<void> {',
        ...writes.map(sql => `  await query(${JSON.stringify(sql)}, ['apv', '{}'])`),
        '}',
        '',
      ].join('\n'))
      const first = 'UPDATE approval_instances SET policy_snapshot = $2::jsonb WHERE id = $1'
      const second = 'UPDATE approval_instances SET policy_snapshot = $2::jsonb, updated_at = now() WHERE id = $1'
      const listed = () => unboundJsonWriterSites(scratch, rows, programOf(scratch, rows)).filter(site => site.includes(probe))
      write([first])
      const one = listed()
      expect(one).toHaveLength(1)
      write([first, second])
      const two = listed()
      expect(two).toHaveLength(2)
      expect(two.filter(site => !one.includes(site))).toHaveLength(1)
      write([first, second, first])
      const three = listed()
      expect(three.filter(site => site.endsWith('~2'))).toHaveLength(1)
      write([first, second, first], 5)
      expect(listed()).toEqual(three)
    } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
  }, 300_000)

  // Build the shared repository program after the scratch checks to avoid keeping both TypeScript trees in memory.
  it('E11: every json row that names its writer still matches the pinned payload declaration', () => {
    expect(checkPayloadWriters(repo, PERSISTED_REFERENCES, repoProgram())).toEqual([])
  }, 300_000)

  // Attack round 4 (2026-12-16): two real SQL writers sat outside their rows' bindings (the after-sales approval bridge's
  // INSERT into approval_instances, RecordWriteService.patchRecords' UPDATE of meta_records.data), so a reference field
  // added there left this guard green. Every write of a bound json column is now found (json-writer-sites.ts); the ones
  // outside their row's closure are exactly the known backlog, which can only shrink.

  it('E11 closed world: every SQL or Kysely write of a bound json column is inside its writer closure, or in the known backlog', () => {
    const found = unboundJsonWriterSites(repo, PERSISTED_REFERENCES, repoProgram())
    const known = [...UNBOUND_JSON_WRITERS]
    expect({ new: found.filter(site => !known.includes(site)), gone: known.filter(site => !found.includes(site)) }).toEqual({ new: [], gone: [] })
    expect(known).toEqual([...known].sort())
  }, 300_000)

  it('E11 closed world: no write of a bound column is left outside a binding', () => {
    // The closed-world case above compares the backlog with what it finds; MO-H0 bound what was left of it.
    expect(UNBOUND_JSON_WRITERS).toEqual([])
    expect(UNBOUND_OWNER_ACCEPTANCE).toEqual({})
  })

  it('E11 closed world: every write through the plugin db helper names a table that can be read', () => {
    const unread: string[] = []
    jsonWriterSites(repo, PERSISTED_REFERENCES, repoProgram(), unread)
    expect(unread).toEqual([])
  }, 300_000)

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

  // Approval notifications on the empty sheet/record use the approval-remind variant. A malformed path is an
  // unresolved row (id null) for the scan to report — never an exception that stops the backfill.
  it('resolves approval reminders only for notification.sent rows, and a malformed path to no approval', () => {
    const table = 'meta_record_subscription_notifications'
    const remind = { sheet_id: '', record_id: '', event_type: 'notification.sent', message: 'Reminder\n/approvals/apv%2F1' }
    expect(ownershipBasis(table, remind)).toEqual({ table, kind: 'variant', name: 'approval-remind', target: 'approval_instances', id: 'apv/1' })
    // Another event type with an empty sheet and record is not a reminder: it stays on the sheet chain (unresolved).
    expect(ownershipBasis(table, { ...remind, event_type: 'record.updated' })).toEqual({ table, kind: 'parent', target: 'meta_sheets', id: null })
    // Bad percent-encoding in the last line: no URIError, no approval.
    expect(() => ownershipBasis(table, { ...remind, message: 'Reminder\n/approvals/%E0%A4%A' })).not.toThrow()
    expect(ownershipBasis(table, { ...remind, message: 'Reminder\n/approvals/%E0%A4%A' })).toMatchObject({ kind: 'variant', id: null })
  })

  it('resolves a pending batch post to its approval, ignoring invalid and sheet-scoped messages', () => {
    const table = 'meta_record_subscription_notifications'
    const base = { sheet_id: '', record_id: '', event_type: 'notification.sent' }
    const message = 'Fill in this batch\n/multitable/sheet%201/batch?batchInstance=apv-1'
    expect(ownershipBasis(table, { ...base, message })).toMatchObject({ target: 'approval_instances', id: 'apv-1' })
    expect(ownershipBasis(table, { ...base, sheet_id: 'source', message })).toMatchObject({ target: 'meta_sheets', id: 'source' })
    for (const malformed of [message + '&extra=1', message.replace('sheet%201', '%E0%A4%A'), message.replace('sheet%201', '..')]) {
      expect(ownershipBasis(table, { ...base, message: malformed })).toMatchObject({ kind: 'variant', id: null })
    }
  })

  // Attack round 4: a composite parent key threw (no parent chain), and an integer key (node-postgres returns int2/int4 as
  // numbers) was silently "no parent". The id is the parent's identifying value as text; null only when the row has none.
  it('resolves a composite parent key and an integer parent key, and refuses a value or a column that cannot name a row', () => {
    const verification = { connection_id: 'conn-1', provider: 'dingtalk' }
    expect(ownershipBasis('notification_connection_verifications', verification))
      .toEqual({ table: 'notification_connection_verifications', kind: 'parent', target: 'directory_integrations', id: 'conn-1' })
    // Every column of a composite key must be there: the foreign key is not checked when one of them is null.
    expect(ownershipBasis('notification_connection_verifications', { ...verification, provider: null }).id).toBeNull()
    expect(ownershipBasis('integration_yida_approved_target_audit', { slot: 1 }))
      .toEqual({ table: 'integration_yida_approved_target_audit', kind: 'parent', target: 'integration_yida_approved_target', id: '1' })
    expect(ownershipBasis('integration_yida_approved_target_audit', { slot: 0 }).id).toBe('0')
    expect(ownershipBasis('integration_yida_approved_target_audit', { slot: BigInt(7) }).id).toBe('7')
    expect(ownershipBasis('integration_yida_approved_target_audit', { slot: null }).id).toBeNull()
    expect(() => ownershipBasis('integration_yida_approved_target_audit', { slot: 1.5 })).toThrow(/cannot name a row/)
    expect(() => ownershipBasis('integration_yida_approved_target_audit', { slot: { id: 1 } })).toThrow(/cannot name a row/)
    expect(() => ownershipBasis('integration_yida_approved_target_audit', {})).toThrow(/has no column slot/)
  })

  it('parses every parent chain; a composite one is a registered foreign key to its target, identifying column first', () => {
    const problems: string[] = []
    for (const [table, row] of Object.entries(TABLE_CLASSES)) {
      if (row.class !== 'O-parent' || row.seed) continue
      const chain = parentChain(table)
      if (!chain) { problems.push(`${table}: ${row.parent} is not a chain`); continue }
      const first = REFERENCE_COLUMNS[`${table}.${chain.columns[0]}`]
      if (!first) { problems.push(`${table}.${chain.columns[0]}: no reference-column row`); continue }
      if (chain.columns.length > 1) {
        const fk = (first.fks ?? []).find(entry => entry.includes(`: (${chain.columns.join(',')}) -> ${chain.target}(`))
        if (!fk) problems.push(`${table}: (${chain.columns.join(',')}) is no registered foreign key to ${chain.target}`)
      }
    }
    expect(problems).toEqual([])
  })
})
