/**
 * Where an inserted record takes its id from.
 *
 * The realtime record documents rely on one thing about the version of a record: it only grows.
 * An id that was used comes back only through the restore from the recycle bin, which continues the
 * version line of the record it restores. An insert under an id that is not new can put a record
 * back at version 1 under an id that was at a higher version before.
 *
 * So every statement that inserts into the records table is listed here with the source of its id:
 *   - `generated`: a new random id, made in the same function;
 *   - `restored`: the restore from the recycle bin, which writes the version the record was deleted
 *     at plus one;
 *   - `projection`: a system read model whose record ids are derived from what it projects. Such a
 *     record can come back at version 1; realtime editing is not offered on those sheets.
 * A new insert that is not listed, a listed one that is gone, an insert listed as `generated` whose
 * function makes no id, and an upsert that is not a projection all fail here.
 *
 * The population is the one of the revision disposition guard: the same scanner, the same sites.
 */
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { enumerateSites, listRuntimeTsFiles, readSrcFile, type Site } from './lib/multitable-revision-disposition-scanner'

const SRC = join(__dirname, '../../src')

type IdSource = 'generated' | 'restored' | 'projection'
type InsertEntry = Readonly<{
  where: string
  idSource: IdSource
  /** For `generated`: how far above the statement the id is made, at most. */
  madeWithin?: number
}>

/** Keyed by the stable id of the site (file, enclosing anchor, statement, occurrence), not by its line. */
const INSERTS: Readonly<Record<string, InsertEntry>> = {
  c5a6c9a70a6889ee: { where: 'multitable/approval-record-projection-service.ts reconcile', idSource: 'projection' },
  fcf3e7a1d1f4a55c: { where: 'services/elearning-assignment-results-snapshot.ts learner within the private assignment sheet', idSource: 'projection' },
  '3b7ca7ff58a478c3': { where: 'services/elearning-stats-multitable-projection.ts', idSource: 'projection' },
  '8dcc3fa03ef2984b': { where: 'multitable/record-service.ts restore from the recycle bin', idSource: 'restored' },
  '225f220e16819907': { where: 'multitable/automation-executor.ts create_record', idSource: 'generated', madeWithin: 80 },
  '768252c5e7a68c59': { where: 'multitable/automation-executor.ts create from a form snapshot', idSource: 'generated', madeWithin: 10 },
  '12a72e01c2ce2883': { where: 'multitable/record-service.ts createRecord (copy of a sheet)', idSource: 'generated', madeWithin: 300 },
  f11ce1de31bd16f5: { where: 'multitable/record-service.ts createRecord', idSource: 'generated', madeWithin: 300 },
  b86f5dc77f358523: { where: 'multitable/records.ts createRecord', idSource: 'generated', madeWithin: 10 },
  '13a991a50ac6ad10': { where: 'routes/univer-meta.ts people directory sync', idSource: 'generated', madeWithin: 5 },
  '07bdc50c646cd760': { where: 'multitable/people-sheet-sync.ts people directory of one organization', idSource: 'generated', madeWithin: 5 },
  '20a0567e75818501': { where: 'routes/univer-meta.ts seeded sheet scaffold', idSource: 'generated', madeWithin: 130 },
  '9f046e562f239484': { where: 'routes/univer-meta.ts form submit, create', idSource: 'generated', madeWithin: 200 },
}

/** The only inserts under an id that is not new. */
const NOT_NEW = ['fcf3e7a1d1f4a55c', '3b7ca7ff58a478c3', '8dcc3fa03ef2984b', 'c5a6c9a70a6889ee']

const MAKES_AN_ID = /rec_\$\{randomUUID\(\)\}|buildId\('rec'\)/
const isInsert = (site: Site): boolean => /\binsert\s+into\b/i.test(site.sql)

function insertIdentityProblems(sites: readonly Site[], sourceOf: (file: string) => string, registry: Readonly<Record<string, InsertEntry>>): string[] {
  const problems: string[] = []
  const inserts = sites.filter(isInsert)
  const found = new Set(inserts.map((site) => site.siteId))
  for (const site of inserts) {
    const entry = registry[site.siteId]
    const at = `${site.file}:${site.line} [${site.siteId}]`
    if (!entry) {
      problems.push(`${at}: an insert into the records table that is not listed with the source of its id`)
      continue
    }
    const lines = sourceOf(site.file).split('\n')
    const statement = lines.slice(site.line - 1, site.line + 6).join('\n')
    const upsert = /on\s+conflict[\s\S]*do\s+update/i.test(statement)
    if (upsert && entry.idSource !== 'projection') problems.push(`${at}: an upsert is listed as ${entry.idSource}`)
    if (entry.idSource === 'generated') {
      const above = lines.slice(Math.max(0, site.line - 1 - (entry.madeWithin ?? 0)), site.line + 6).join('\n')
      if (!MAKES_AN_ID.test(above)) problems.push(`${at}: listed as generated, and no id is made within ${entry.madeWithin ?? 0} lines above it`)
    }
    if (entry.idSource === 'restored' && !/restoreAtVersion/.test(statement)) problems.push(`${at}: listed as restored, and the statement does not write the version to restore at`)
  }
  for (const siteId of Object.keys(registry)) {
    if (!found.has(siteId)) problems.push(`[${siteId}] ${registry[siteId].where}: listed, and no such insert is found`)
  }
  return problems
}

describe('every insert into the records table says where its id comes from', () => {
  const files = listRuntimeTsFiles(SRC)
  const sites: Site[] = files.flatMap((file) => enumerateSites(file, readSrcFile(SRC, file)))

  it('the list is complete and true to the source', () => {
    expect(sites.filter(isInsert).length).toBeGreaterThanOrEqual(8)
    expect(insertIdentityProblems(sites, (file) => readSrcFile(SRC, file), INSERTS)).toEqual([])
  })

  it('an id that is not new is inserted only by the restore from the recycle bin and the three projections', () => {
    const notNew = Object.entries(INSERTS).filter(([, entry]) => entry.idSource !== 'generated').map(([siteId]) => siteId).sort()
    expect(notNew).toEqual([...NOT_NEW].sort())
  })

  it('POSITIVE CONTROL — an insert that is not listed, one whose function makes no id, an upsert that is not a projection, and a listed insert that is gone are each a problem', () => {
    const file = 'multitable/example.ts'
    const insert = (id: string, tail = '') => `export async function createExample(query: Query, sheetId: string) {\n  ${id}\n  await query(\n    \`INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, '{}'::jsonb, 1)${tail}\`,\n    [recordId, sheetId],\n  )\n}\n`
    const good = insert("const recordId = `rec_${randomUUID()}`")
    const [site] = enumerateSites(file, good)
    expect(site).toBeDefined()
    const listed = { [site.siteId]: { where: 'example', idSource: 'generated' as const, madeWithin: 5 } }
    expect(insertIdentityProblems([site], () => good, listed)).toEqual([])
    // Not listed.
    expect(insertIdentityProblems([site], () => good, {})).toHaveLength(1)
    // The id is handed in by the caller.
    const handedIn = insert('const recordId = input.recordId')
    const [handedSite] = enumerateSites(file, handedIn)
    expect(insertIdentityProblems([handedSite], () => handedIn, { [handedSite.siteId]: listed[site.siteId] })).toEqual([expect.stringContaining('no id is made')])
    // An upsert under a generated id.
    const upsert = insert("const recordId = `rec_${randomUUID()}`", ' ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data')
    const [upsertSite] = enumerateSites(file, upsert)
    expect(insertIdentityProblems([upsertSite], () => upsert, { [upsertSite.siteId]: listed[site.siteId] })).toEqual([expect.stringContaining('an upsert is listed as generated')])
    // An insert that only leaves existing rows alone is not an upsert.
    const leaveAlone = insert("const recordId = `rec_${randomUUID()}`", ' ON CONFLICT (id) DO NOTHING')
    const [leaveSite] = enumerateSites(file, leaveAlone)
    expect(insertIdentityProblems([leaveSite], () => leaveAlone, { [leaveSite.siteId]: listed[site.siteId] })).toEqual([])
    // Listed, and gone.
    expect(insertIdentityProblems([], () => '', listed)).toEqual([expect.stringContaining('no such insert is found')])
    // A restore that does not continue the version line.
    expect(insertIdentityProblems([site], () => good, { [site.siteId]: { where: 'example', idSource: 'restored' } })).toEqual([expect.stringContaining('does not write the version to restore at')])
  })
})
