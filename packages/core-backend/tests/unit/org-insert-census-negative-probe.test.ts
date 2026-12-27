/**
 * MO-H0 negative probe (attack test; not part of the shipped suite — for merge it needs review).
 *
 * The insert census claims a closed world: EVERY insert into an organization-owned table is a site,
 * so a new one nobody registered turns the guard red (org-insert-sites.guard.test.ts). The guard's
 * own negative controls cover the shapes its header lists. This probe plants an unregistered insert
 * in FURTHER shapes and asserts the same closed-world promise:
 *
 *   - controls (expected to be seen): SQL written in the odd corners of its own grammar — a
 *     comment inside the statement, `ONLY`, a schema qualifier, an alias, no space before the
 *     column list, a CTE in front, `OVERRIDING SYSTEM VALUE`, lowercase keywords;
 *   - suspects (the closed world must not pass them silently): an insert whose method name is not
 *     one the census knows (`knex(...).insert(...)`, `db.insert(...)`, a fresh helper verb). The
 *     table is right there in the call; if these produce no site at all, a developer writing a new
 *     write helper bypasses the census without the guard ever saying so.
 *
 * The file is scanned only through the census's override mechanism: nothing is written into the
 * real tree.
 */
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { insertCensus, type InsertSite } from '../org-isolation/insert-sites'
import { TABLE_CLASSES } from '../org-isolation/manifests/table-classes'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const PLANT = 'packages/core-backend/src/services/zz-negative-probe-plant.ts'

/** The sites the census reads in the planted file (nothing on disk is touched). */
const seen = (plant: string): InsertSite[] =>
  insertCensus(REPO_ROOT, TABLE_CLASSES, { [PLANT]: plant }, [PLANT]).sites

/** The promise under probe: an insert into an organization-owned table is a site, whoever wrote it. */
const listed = (plant: string, what: string): InsertSite => {
  const sites = seen(plant)
  expect(sites, `${what}: the census lists the planted insert`).toHaveLength(1)
  return sites[0]
}

const q = (sql: string): string => `export const plant = (q: (sql: string) => unknown) => { q(${JSON.stringify(sql)}) }`

describe('MO-H0 negative probe: the insert census sees a new insert, in any spelling', () => {
  it.each([
    ['lowercase keywords', q('insert into meta_sheets (id, base_id) values ($1, $2)'), 'meta_sheets'],
    ['a comment inside the statement', q('INSERT /* the census blanks comments */ INTO meta_sheets (id, base_id) VALUES ($1, $2)'), 'meta_sheets'],
    ['ONLY, a schema qualifier, an alias and no space', q('INSERT INTO ONLY public."meta_sheets" AS t (id) VALUES ($1)'), 'meta_sheets'],
    ['a CTE in front of the insert', q('WITH moved AS (SELECT 1) INSERT INTO meta_sheets (id) VALUES ($1)'), 'meta_sheets'],
    ['OVERRIDING SYSTEM VALUE', q('INSERT INTO meta_sheets (id) OVERRIDING SYSTEM VALUE VALUES ($1)'), 'meta_sheets'],
    ['a table named by a constant of the file, spliced into a template', [
      "const T = 'meta_sheets'",
      'export const plant = (q: (sql: string) => unknown) => { q(`INSERT INTO public.${T} (id) VALUES ($1)`) }',
    ].join('\n'), 'meta_sheets'],
  ])('sees %s', (_name, plant, table) => {
    expect(listed(plant, String(_name)).table).toBe(table)
  })

  it.each([
    ['a knex-style builder (insert, not insertInto)', [
      "export const plant = (knex: any) => knex('meta_sheets').insert({ id: 'x', org_id: 'o' })",
    ].join('\n')],
    ['an ORM-style db.insert(table).values(row)', [
      "export const plant = (db: any) => db.insert('meta_sheets').values({ id: 'x', org_id: 'o' })",
    ].join('\n')],
    ['a helper verb the census has not been taught', [
      "export const plant = (db: any) => db.persist('meta_sheets', { id: 'x', org_id: 'o' })",
    ].join('\n')],
  ])('must not silently pass %s: the table is named, so the closed world needs a site (a `?` at least)', (_name, plant) => {
    const site = listed(plant, String(_name))
    // A shape the census cannot read is allowed to say `?`, never to be absent.
    expect(['meta_sheets', '?']).toContain(site.table)
  })
})
