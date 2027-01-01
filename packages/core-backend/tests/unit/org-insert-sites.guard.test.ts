/**
 * MO-H0, insert census (closed world): every INSERT into an organization-owned table — every O-direct and O-parent
 * table of the MO-S2b table classes, which is everything `org_scoped_tables` can come to hold — is listed with where
 * the row's organization comes from (tests/org-isolation/manifests/insert-sites.ts). A new, removed or rewritten insert
 * turns this red, as does a table registered into `org_scoped_tables` from outside the census.
 *
 * Every negative control changes a real file, or adds one, in memory.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  censusScope,
  HELPER_METHODS,
  insertCensus,
  readSource,
  scopedTableRegistrations,
  sqlInserts,
  type InsertSite,
  type Overrides,
} from '../org-isolation/insert-sites'
import {
  HAND_WRITTEN_INSERT_SITES,
  STATEMENT_INSERT_SITES,
  type HandRow,
  type InsertSiteRow,
} from '../org-isolation/manifests/insert-sites'
import { TABLE_CLASSES } from '../org-isolation/manifests/table-classes'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const SRC = 'packages/core-backend/src'
/** The only files whose unreadable target is a table of an outside database. */
const EXTERNAL_TARGET_FILES = new Set(['MSSQLAdapter', 'MySQLAdapter', 'PostgresAdapter'].map(name => `${SRC}/data-adapters/${name}.ts`))

const ROWS: Readonly<Record<string, InsertSiteRow>> = { ...STATEMENT_INSERT_SITES, ...HAND_WRITTEN_INSERT_SITES }
const SCOPE = censusScope(TABLE_CLASSES)
const census = insertCensus(REPO_ROOT, TABLE_CLASSES)

/** The row a site's own statement calls for, or null when it has to be written by hand. */
const statementRow = (site: InsertSite): string | null =>
  site.auto === 'pending-column' ? `pending-column:${TABLE_CLASSES[site.table].owner}` : site.auto

const reachedTables = (pattern: string): string[] => pattern.endsWith('*')
  ? [...SCOPE].filter(table => table.startsWith(pattern.slice(0, -1)))
  : SCOPE.has(pattern) ? [pattern] : []

function handProblems(site: InsertSite, row: HandRow): string[] {
  const out: string[] = []
  const fail = (what: string) => out.push(`${site.id}: ${what}`)
  if (!row.why.trim()) fail('a hand row says why')
  if (site.auto === 'pending-column') {
    if (row.from !== 'pending-column') fail('the organization column does not exist yet, so the row is from pending-column')
  } else if (site.auto !== null) {
    fail(`the statement says ${site.auto} itself, so the row is that string`)
  } else if (row.from === 'pending-column') {
    fail('the organization column exists')
  }
  if (site.table !== '?') {
    if (row.from === 'external' || row.from === 'helper') fail(`the target is readable, so it is not ${row.from}`)
    if (row.owner !== TABLE_CLASSES[site.table].owner) fail(`table-classes gives this table to ${TABLE_CLASSES[site.table].owner}`)
    return out
  }
  if (row.from === 'external') {
    if (!EXTERNAL_TARGET_FILES.has(site.file)) fail('only the external data source adapters write outside the platform')
    if (row.owner !== 'none') fail('an outside table has no owning slice')
    return out
  }
  // Any other unreadable target is a helper whose callers the census reads; a new kind of one has to teach the census.
  if (row.from !== 'helper') fail('an unreadable target is a helper or an outside table')
  const reached = (row.reaches ?? []).map(reachedTables)
  if (reached.length === 0 || reached.some(tables => tables.length === 0)) fail('reaches names the organization-owned tables of the target')
  const owners = [...new Set(reached.flat().map(table => TABLE_CLASSES[table].owner))]
  if (owners.length !== 1 || owners[0] !== row.owner) fail(`the tables it reaches belong to ${owners.join(', ') || 'no slice'}`)
  if (!(row.helper && HELPER_METHODS.has(row.helper) && site.fn.split('.').pop() === row.helper)) {
    fail('a helper row sits inside a helper the census follows to its callers')
  }
  return out
}

function problems(sites: readonly InsertSite[], rows: Readonly<Record<string, InsertSiteRow>> = ROWS): string[] {
  const out: string[] = []
  const found = new Set(sites.map(site => site.id))
  for (const site of sites) {
    const row = rows[site.id]
    const read = statementRow(site)
    if (row === undefined) {
      const add = read ? `add '${site.id}': '${read}'` : `write a hand row for '${site.id}'`
      out.push(`unregistered insert at ${site.file}:${site.line}: ${add}`)
    } else if (typeof row === 'string') {
      if (row !== read) out.push(`${site.id}: the manifest says ${row}, the statement says ${read ?? 'nothing, so write the row by hand'}`)
    } else {
      out.push(...handProblems(site, row))
    }
  }
  for (const id of Object.keys(rows)) if (!found.has(id)) out.push(`row without an insert (removed or rewritten): ${id}`)
  return out.sort()
}

/** The census with the given files replaced or added. */
const censusWith = (overrides: Overrides): InsertSite[] => [
  ...census.sites.filter(site => !(site.file in overrides)),
  ...insertCensus(REPO_ROOT, TABLE_CLASSES, overrides, Object.keys(overrides)).sites,
]

/** A real file with one passage changed; the passage has to be there, so a control cannot go quiet. */
function mutated(file: string, passage: string, replacement: string): Overrides {
  const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
  expect(text, `${file} no longer holds the passage of this control`).toContain(passage)
  return { [file]: text.replace(passage, replacement) }
}

const PLANT = `${SRC}/services/zz-planted-writer.ts`
// A negative case asserts only what its own change adds: one unregistered insert in the real tree reds the case that
// compares the whole tree, not every control as well.
const BASELINE = new Set(problems(census.sites))
const added = (sites: readonly InsertSite[], rows: Readonly<Record<string, InsertSiteRow>> = ROWS): string[] =>
  problems(sites, rows).filter(problem => !BASELINE.has(problem))
const planted = (...lines: string[]) => added(censusWith({ [PLANT]: lines.join('\n') }))

describe('MO-H0 insert census', () => {
  it('reads the real trees', () => {
    expect(SCOPE.size).toBeGreaterThan(300)
    expect(census.files.length).toBeGreaterThan(1500)
    expect(census.files.some(file => file.startsWith(`${SRC}/db/migrations/`))).toBe(false)
    expect(census.files.some(file => file.startsWith('plugins/plugin-integration-core/lib/'))).toBe(true)
    expect(census.sites.length).toBeGreaterThan(550)
    expect(new Set(census.sites.map(site => site.form))).toEqual(new Set(['sql', 'kysely', 'helper']))
    for (const [table, fn] of [
      ['platform_member_groups', 'syncProjectedDepartmentMemberGroupsInTransaction'],
      ['multitable_api_tokens', 'ApiTokenService.rotateToken'],
    ]) {
      expect(census.sites.some(site => site.table === table && site.fn === fn), `${table} in ${fn}`).toBe(true)
    }
  })

  it('lists every insert into an organization-owned table with where its organization comes from', () => {
    expect(Object.keys(STATEMENT_INSERT_SITES).filter(id => id in HAND_WRITTEN_INSERT_SITES)).toEqual([])
    expect(problems(census.sites)).toEqual([])
  })

  it('covers every table a migration registers into org_scoped_tables', () => {
    const registrations = scopedTableRegistrations(REPO_ROOT)
    expect(registrations.files).toContain(`${SRC}/db/migrations/zzzz20261217100000_org_registry.ts`)
    expect(registrations.unreadable).toEqual([])
    expect(registrations.tables.filter(({ table }) => !SCOPE.has(table))).toEqual([])
  })
})

describe('MO-H0 insert census: negative controls', () => {
  it('turns red on an insert nobody listed', () => {
    expect(planted('export const plant = (query: (sql: string) => unknown) =>', '  query(`INSERT INTO meta_sheets (id, base_id) VALUES ($1, $2)`)'))
      .toEqual([expect.stringMatching(new RegExp(`^unregistered insert at ${PLANT}:2: add 'meta_sheets \\| .*': 'parent:base_id'$`))])
  })

  it.each([
    ['a concatenated statement', ["export const plant = 'INSERT INTO ' + 'meta_bases (id) ' + 'VALUES ($1)'"], 'meta_bases'],
    ['a table named by a constant', ["const TABLE = 'meta_bases'", 'export const plant = `INSERT INTO public.${TABLE} (id) VALUES ($1)`'], 'meta_bases'],
    ['the query builder behind an assertion, values in a variable', [
      'export function plant(db: any, id: string) {',
      '  const row = { id }',
      "  return db.insertInto('data_sources' as never).values(row as never).execute()",
      '}',
    ], 'data_sources'],
    ['the structured plugin helper', ["export const plant = (db: any) => db.insertOne('integration_runs', { id: 1 })"], 'integration_runs'],
    ['a helper taken off its object', ["export const plant = ({ upsertOne }: any) => upsertOne('integration_runs', { id: 1 })"], 'integration_runs'],
    ['a table the census cannot read', ['export const plant = (table: string) => `INSERT INTO ${table} (id) VALUES ($1)`'], '\\?'],
    ['a helper called with a table it cannot read', ['export const plant = (db: any, table: string) => db.insertMany(table, [])'], '\\?'],
  ])('sees %s', (_shape, lines, table) => {
    expect(planted(...lines)).toEqual([expect.stringMatching(new RegExp(`^unregistered insert at ${PLANT}:\\d+: .*'${table} \\| `))])
  })

  // Attack test F3: a table handed to a call the census does not know is a site, never nothing.
  it.each([
    ['another query builder', ["export const plant = (knex: any) => knex('meta_sheets').insert({ id: 'x' })"]],
    ['a builder verb the census does not read', ["export const plant = (db: any) => db.insert('meta_sheets').values({ id: 'x' })"]],
    ['a helper it was not taught', ["export const plant = (db: any) => db.persist('meta_sheets', { id: 'x' })"]],
    ['a helper handed the table by a constant', ["const TARGET_TABLE = 'meta_sheets'", 'export const plant = (db: any) => db.persist(TARGET_TABLE, {})']],
    ['a helper handed the table with an alias', ["export const plant = (db: any) => db.persist('meta_sheets as s', {})"]],
    ['a helper handed a table name put together from constants', [
      "const PREFIX = 'meta_'", "const TARGET = PREFIX + 'sheets'", 'export const plant = (db: any) => db.persist(TARGET, {})']],
  ])('sees an insert through %s', (_shape, lines) => {
    expect(planted(...lines)).toEqual([expect.stringMatching(new RegExp(`^unregistered insert at ${PLANT}:\\d+: .*'meta_sheets \\| `))])
  })

  // Nothing in the calling file says that it writes a table: neither an insert word nor the table's name.
  it('sees an insert whose table is a constant another file exports', () => {
    const tables = `${SRC}/services/zz-planted-tables.ts`
    const sites = censusWith({
      [tables]: "export const TARGET_TABLE = 'meta_sheets'",
      [PLANT]: "import { TARGET_TABLE } from './zz-planted-tables'\nexport const plant = (db: any) => db.persist(TARGET_TABLE, {})",
    })
    expect(added(sites)).toEqual([expect.stringMatching(new RegExp(`^unregistered insert at ${PLANT}:2: .*'meta_sheets \\| `))])
  })

  it('makes no site of a read, an update, or a word that only ends like a table', () => {
    expect(planted("export const plant = (db: any, on: any) => { db.select('meta_sheets', {}); db.updateRow('meta_sheets', {}, {}); on('sync.users') }"))
      .toEqual([])
  })

  it('turns red when a row is deleted', () => {
    const [id] = Object.keys(STATEMENT_INSERT_SITES)
    const { [id]: _deleted, ...rest } = ROWS
    expect(added(census.sites, rest)).toEqual([expect.stringContaining(id)])
    expect(added(census.sites, rest)[0]).toMatch(/^unregistered insert at /)
  })

  it('turns red when an insert is removed', () => {
    const file = `${SRC}/multitable/copy-sheet-service.ts`
    expect(added(censusWith(mutated(file, 'INSERT INTO record_permissions (', 'SELECT record_permissions ('))))
      .toEqual([expect.stringMatching(/^row without an insert \(removed or rewritten\): record_permissions \| /)])
  })

  it.each([
    ['the organization column of a query builder insert', `${SRC}/multitable/dingtalk-group-destination-service.ts`,
      '      owner_org_id: isMultiOrgStrict() ? sessionOrgId : undefined,\n      created_by: userId,', '      created_by: userId,', 'dingtalk_group_destinations'],
    ['the parent key of a SQL insert', `${SRC}/multitable/copy-sheet-service.ts`,
      'INSERT INTO record_permissions (sheet_id, ', 'INSERT INTO record_permissions (', 'record_permissions'],
  ])('turns red when %s goes away', (_what, file, passage, replacement, table) => {
    expect(added(censusWith(mutated(file, passage, replacement)))).toEqual([
      expect.stringMatching(new RegExp(`^row without an insert \\(removed or rewritten\\): ${table} \\| `)),
      expect.stringMatching(new RegExp(`^unregistered insert at ${file}:\\d+: write a hand row for '${table} \\| `)),
    ])
  })

  it('holds a hand row to the slice of the table and to what the statement says', () => {
    const [handId, hand] = Object.entries(HAND_WRITTEN_INSERT_SITES).find(([id]) => id.startsWith('approval_instances |'))!
    expect(added(census.sites, { ...ROWS, [handId]: { ...hand, owner: 'MO-H1' } }))
      .toEqual([`${handId}: table-classes gives this table to MO-H6a`])
    expect(added(census.sites, { ...ROWS, [handId]: 'column:org_id' }))
      .toEqual([`${handId}: the manifest says column:org_id, the statement says nothing, so write the row by hand`])
    const [readId] = Object.entries(STATEMENT_INSERT_SITES).find(([, row]) => row === 'column:org_id')!
    expect(added(census.sites, { ...ROWS, [readId]: { from: 'none', owner: 'MO-H6a', why: 'x' } }))
      .toContain(`${readId}: the statement says column:org_id itself, so the row is that string`)
  })

  it('does not let an unreadable target pass as anything but a followed helper or an outside table', () => {
    const [id, row] = Object.entries(HAND_WRITTEN_INSERT_SITES).find(([key]) => key.includes('| createDb.insertOne |'))!
    expect(added(census.sites, { ...ROWS, [id]: { ...row, from: 'input' } })).toEqual([`${id}: an unreadable target is a helper or an outside table`])
    expect(added(census.sites, { ...ROWS, [id]: { ...row, helper: 'insertMany' } }))
      .toEqual([`${id}: a helper row sits inside a helper the census follows to its callers`])
    expect(added(census.sites, { ...ROWS, [id]: { ...row, from: 'external', owner: 'none' } }))
      .toEqual([`${id}: only the external data source adapters write outside the platform`])
  })

  it('turns red on a registration outside the census, and on one it cannot read', () => {
    const migration = `${SRC}/db/migrations/zzzz29990101000000_planted.ts`
    const register = (values: string) => scopedTableRegistrations(REPO_ROOT, {
      [migration]: 'export const up = `INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy) VALUES ' + values + '`',
    })
    const outside = register("('meta_sheets', 'base_id', 'forbidden'), ('users', 'id', 'forbidden')")
    expect(outside.tables.filter(({ table }) => !SCOPE.has(table))).toEqual([{ file: migration, table: 'users' }])
    expect(register('(${table}, 1, 2)').unreadable).toEqual([`${migration}: org_scoped_tables values are not literals`])
  })
})

describe('MO-H0 insert census: what one statement says', () => {
  const columns = (sql: string) => sqlInserts(sql).map(insert => [insert.table, insert.columns])

  it('does not count a column that is handed nothing', () => {
    expect(columns("INSERT INTO tasks (id, org_id) VALUES ($1, NULL)")).toEqual([['tasks', ['id']]])
    expect(columns("INSERT INTO tasks (id, org_id) VALUES ($1, ''), ($2, $3)")).toEqual([['tasks', ['id']]])
    expect(columns('INSERT INTO tasks (id, org_id) VALUES ($1, DEFAULT)')).toEqual([['tasks', ['id']]])
    expect(columns('INSERT INTO tasks (id, org_id) VALUES (coalesce($1, $2), $3)')).toEqual([['tasks', ['id', 'org_id']]])
  })

  it('reads no column list where there is none, and no statement from a comment', () => {
    expect(columns('INSERT INTO tasks SELECT * FROM staging_tasks')).toEqual([['tasks', []]])
    expect(columns('INSERT INTO tasks (SELECT * FROM staging_tasks)')).toEqual([['tasks', []]])
    expect(columns('SELECT 1 -- INSERT INTO tasks (org_id)')).toEqual([])
  })

  it('takes the parent key only when all of it is there, and never decides a table with variants', () => {
    const composite = TABLE_CLASSES.integration_stock_prep_selected_hold_receipt
    expect(readSource(composite, new Set(['registration_id']))).toBeNull()
    expect(readSource(composite, new Set(['registration_id', 'operation_id']))).toBe('parent:registration_id,operation_id')
    expect(readSource(TABLE_CLASSES.meta_record_subscription_notifications, new Set(['sheet_id']))).toBeNull()
  })
})
