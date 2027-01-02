/**
 * What each write of the records table means for a realtime record document that is open on the
 * record.
 *
 * A document of a record stands on a version of that record. Whoever else writes the record has to
 * be noticed by the holder of the document, and the holder notices by the version: a write that
 * advances it is seen at the next record write of the document, at the next heartbeat and at the
 * next subscription. So every update and every delete of the records table is listed here with its
 * class, and the class is checked against the statement:
 *
 *   - `record-write`: the record write service. The bridge of the documents writes through it, and
 *     so do the ordinary writes. Advances the version and leaves a revision.
 *   - `automation-update`: an update by an automation. Advances the version and leaves a revision
 *     whose source is the automation and whose action is an update, with the fields it changed.
 *   - `lock`: locking or unlocking a record. Advances the version and leaves a version marker.
 *   - `authoritative`: any other write of record content. Advances the version and leaves a revision.
 *   - `delete`: removes the record and leaves a revision.
 *   - `derived`: values computed from stored inputs. Does not advance the version; the fields are
 *     ones no document write can write back.
 *   - `system-field`: a value the system assigns to a field no document write can write.
 *   - `field-removed`: the key of a deleted field is stripped from every record of the sheet.
 *   - `system-sheet`: a write on a sheet the system keeps (a projection, the people directory).
 *     Realtime editing is not offered on those sheets.
 *
 * The rule the list enforces: a write that does not advance the version is one of `derived`,
 * `system-field` and `field-removed`. A new write of record content that leaves the version alone
 * fails here; it has to advance the version, or change the generation of the record document in
 * its own transaction.
 *
 * The population is the one of the revision disposition guard: the same scanner, the same sites.
 * Inserts are covered by the guard on the source of record ids.
 */
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { enumerateSites, listRuntimeTsFiles, readSrcFile, type Site } from './lib/multitable-revision-disposition-scanner'

const SRC = join(__dirname, '../../src')

type WriterClass = 'record-write' | 'automation-update' | 'lock' | 'authoritative' | 'delete' | 'derived' | 'system-field' | 'field-removed' | 'system-sheet' | 'incarnation'
type WriterEntry = Readonly<{ where: string; klass: WriterClass }>

/** Keyed by the stable id of the site, not by its line. */
const WRITERS: Readonly<Record<string, WriterEntry>> = {
  'e7b318218c8e64e9': { where: 'collab/yjs-record-incarnation.ts retire captured records', klass: 'incarnation' },
  '43c81d5bb7b8df8b': { where: 'multitable/record-write-service.ts patch, unset and set', klass: 'record-write' },
  '6ddb3a4b200cc121': { where: 'multitable/record-write-service.ts patch, set only', klass: 'record-write' },
  b20c252fb8612579: { where: 'multitable/automation-executor.ts update_record', klass: 'automation-update' },
  d48f36c4ef0fc5aa: { where: 'multitable/automation-executor.ts update of the record bound to a form snapshot', klass: 'automation-update' },
  '9f713271c3ba0d39': { where: 'multitable/automation-executor.ts lock', klass: 'lock' },
  '1e179ab1da5d2302': { where: 'multitable/automation-executor.ts unlock', klass: 'lock' },
  d8a95d006291f703: { where: 'routes/univer-meta.ts lock', klass: 'lock' },
  '50b5ef0eef02168e': { where: 'routes/univer-meta.ts unlock', klass: 'lock' },
  '352702c1a5692567': { where: 'multitable/automation-service.ts approval result written back', klass: 'authoritative' },
  '5c5cbde4558cac39': { where: 'multitable/exact-anchor-recovery-execute.ts revert', klass: 'authoritative' },
  '7f4f099abed07383': { where: 'multitable/field-retype-convert-execute.ts convert', klass: 'authoritative' },
  '0aade6cb11a5782f': { where: 'multitable/field-retype-convert-execute.ts undo', klass: 'authoritative' },
  b6d67d663964cac5: { where: 'multitable/record-service.ts patchRecord', klass: 'authoritative' },
  f4656b5bf3e257be: { where: 'multitable/records.ts patchRecord', klass: 'authoritative' },
  '8c530ec786e55a1b': { where: 'routes/univer-meta.ts lossy retype rewrite', klass: 'authoritative' },
  '6e01b8ef1f05b110': { where: 'routes/univer-meta.ts values of a restored field', klass: 'authoritative' },
  '975206aa804ae3ab': { where: 'routes/univer-meta.ts form submit, edit', klass: 'authoritative' },
  '3dd7953baf881ebe': { where: 'routes/univer-meta.ts attachment removed from a record', klass: 'authoritative' },
  a9331d6f89c792b0: { where: 'multitable/automation-executor.ts delete_record', klass: 'delete' },
  'd697222039327efb': { where: 'multitable/exact-anchor-recovery-execute.ts reset', klass: 'delete' },
  c68e471b89086952: { where: 'multitable/record-service.ts deleteRecord', klass: 'delete' },
  '80fda95c4f51aac7': { where: 'multitable/records.ts delete, recoverable', klass: 'delete' },
  '757a1e9b4b03efdb': { where: 'multitable/records.ts delete', klass: 'delete' },
  '9492a435c65cf6a6': { where: 'multitable/derived-write-fence.ts recomputed inputs under the sheet fence', klass: 'derived' },
  '4453c32675facefd': { where: 'multitable/derived-write-fence.ts derived values', klass: 'derived' },
  '1a429e6382aced3a': { where: 'multitable/derived-write-fence.ts derived values', klass: 'derived' },
  b6cfd470ec576ac8: { where: 'multitable/derived-write-fence.ts checked derived values after a single-record patch', klass: 'derived' },
  '972ae67e158b779e': { where: 'multitable/auto-number-service.ts backfill', klass: 'system-field' },
  bd624b8f017b4fc6: { where: 'routes/univer-meta.ts key of a deleted field', klass: 'field-removed' },
  a057729a0bfb582a: { where: 'services/elearning-assignment-results-snapshot.ts refresh', klass: 'system-sheet' },
  'e426edb96b3ddea6': { where: 'routes/univer-meta.ts people directory sync', klass: 'system-sheet' },
  cb471e280f20acd0: { where: 'multitable/people-sheet-sync.ts people directory of one organization', klass: 'system-sheet' },
}

const LEAVES_THE_VERSION_ALONE: readonly WriterClass[] = ['derived', 'system-field', 'field-removed']
const LEAVES_A_REVISION: readonly WriterClass[] = ['record-write', 'automation-update', 'authoritative', 'delete']
const isInsert = (site: Site): boolean => /\binsert\s+into\b/i.test(site.sql)
const isDelete = (site: Site): boolean => /\bdelete\s+from\b/i.test(site.sql)
const ADVANCES = /\bversion\s*=\s*(?:[a-z_]+\.)?version\s*\+\s*1\b/i

function writerClassProblems(sites: readonly Site[], sourceOf: (file: string) => string, registry: Readonly<Record<string, WriterEntry>>): string[] {
  const problems: string[] = []
  const writes = sites.filter((site) => !isInsert(site))
  const found = new Set(writes.map((site) => site.siteId))
  for (const site of writes) {
    const entry = registry[site.siteId]
    const at = `${site.file}:${site.line} [${site.siteId}]`
    if (!entry) {
      problems.push(`${at}: a write of the records table that is not listed with its class`)
      continue
    }
    const lines = sourceOf(site.file).split('\n')
    const statement = lines.slice(site.line - 1, site.line + 8).join('\n')
    // What follows the statement, up to the next write of the records table in the same file: what
    // one write leaves behind is never counted for the write before it.
    const nextSite = Math.min(...sites.filter((other) => other.file === site.file && other.line > site.line).map((other) => other.line), site.line + 41)
    const after = lines.slice(site.line - 1, nextSite - 1).join('\n')
    const advances = ADVANCES.test(statement)
    if (isDelete(site) !== (entry.klass === 'delete')) problems.push(`${at}: listed as ${entry.klass}, and the statement is ${isDelete(site) ? 'a delete' : 'not a delete'}`)
    if (!isDelete(site)) {
      const mayLeaveAlone = LEAVES_THE_VERSION_ALONE.includes(entry.klass) || entry.klass === 'incarnation'
      if (entry.klass === 'incarnation' && !statement.replace(/\s+/g, ' ').includes(
        'UPDATE meta_records SET yjs_incarnation = DEFAULT FROM unnest($1::text[], $2::uuid[]) AS target(record_id, incarnation) WHERE meta_records.id = target.record_id AND meta_records.yjs_incarnation IS NOT DISTINCT FROM target.incarnation RETURNING meta_records.id',
      )) {
        problems.push(`${at}: not an incarnation-only change of the captured rows`)
      }
      if (entry.klass === 'incarnation' && !(/DELETE FROM meta_record_yjs_states WHERE record_id IN \(SELECT id FROM retired\)[\s\S]+SELECT id FROM retired[\s\S]+rotated\.rows[\s\S]+await query\('DELETE FROM meta_record_yjs_updates WHERE record_id = ANY\(\$1::text\[\]\)'[,] \[ids\]\)/.test(after))) {
        problems.push(`${at}: a rotated record retains old document bytes`)
      }
      if (!advances && !mayLeaveAlone) problems.push(`${at}: listed as ${entry.klass}, and the statement does not advance the version`)
      if (advances && mayLeaveAlone) problems.push(`${at}: listed as ${entry.klass}, and the statement advances the version`)
    }
    const wantsRevision = LEAVES_A_REVISION.includes(entry.klass)
    if (wantsRevision && site.disposition !== 'EMITTED') problems.push(`${at}: listed as ${entry.klass}, and the site is not marked as leaving a revision`)
    if (!wantsRevision && site.disposition !== 'EXEMPT') problems.push(`${at}: listed as ${entry.klass}, and the site is not marked as exempt from revisions`)
    if (entry.klass === 'lock' && !/recordVersionMarker\(/.test(after)) problems.push(`${at}: listed as lock, and no version marker is written after the statement`)
    if (entry.klass === 'automation-update' && !(/source:\s*'automation'/.test(after) && /action:\s*'update'/.test(after) && /changedFieldIds:/.test(after))) {
      problems.push(`${at}: listed as automation-update, and the revision after the statement is not an update by the automation with its changed fields`)
    }
  }
  for (const siteId of Object.keys(registry)) {
    if (!found.has(siteId)) problems.push(`[${siteId}] ${registry[siteId].where}: listed, and no such write is found`)
  }
  return problems
}

describe('every update and delete of the records table has a class a realtime record document can rely on', () => {
  const files = listRuntimeTsFiles(SRC)
  const sites: Site[] = files.flatMap((file) => enumerateSites(file, readSrcFile(SRC, file)))

  it('the list is complete and true to the source', () => {
    expect(sites.filter((site) => !isInsert(site)).length).toBeGreaterThanOrEqual(25)
    expect(writerClassProblems(sites, (file) => readSrcFile(SRC, file), WRITERS)).toEqual([])
  })

  it('the writes that leave the version alone are derived values, the number backfill and the key of a deleted field', () => {
    const alone = Object.entries(WRITERS).filter(([, entry]) => LEAVES_THE_VERSION_ALONE.includes(entry.klass)).map(([, entry]) => `${entry.klass}: ${entry.where}`).sort()
    expect(alone).toEqual([
      'derived: multitable/derived-write-fence.ts checked derived values after a single-record patch',
      'derived: multitable/derived-write-fence.ts derived values',
      'derived: multitable/derived-write-fence.ts derived values',
      'derived: multitable/derived-write-fence.ts recomputed inputs under the sheet fence',
      'field-removed: routes/univer-meta.ts key of a deleted field',
      'system-field: multitable/auto-number-service.ts backfill',
    ])
  })

  it('the writes a document may catch up with are the two updates by an automation and the four lock statements', () => {
    const mergeable = Object.entries(WRITERS).filter(([, entry]) => entry.klass === 'automation-update' || entry.klass === 'lock').map(([, entry]) => entry.where).sort()
    expect(mergeable).toEqual([
      'multitable/automation-executor.ts lock',
      'multitable/automation-executor.ts unlock',
      'multitable/automation-executor.ts update of the record bound to a form snapshot',
      'multitable/automation-executor.ts update_record',
      'routes/univer-meta.ts lock',
      'routes/univer-meta.ts unlock',
    ])
  })

  it('POSITIVE CONTROL — a write that is not listed, one whose class does not match its statement, and a listed write that is gone are each a problem', () => {
    const file = 'multitable/example.ts'
    const update = (set: string, marker: string, tail = '') => `export async function writeExample(query: Query, recordId: string) {\n  // ${marker}\n  await query(\n    \`UPDATE meta_records\n     SET ${set}\n     WHERE id = $2\`,\n    [recordId],\n  )\n${tail}}\n`
    const advancing = update("data = data || $1::jsonb, version = version + 1", 'revision-emitted: example')
    const [site] = enumerateSites(file, advancing)
    expect(site).toBeDefined()
    const as = (klass: WriterClass) => ({ [site.siteId]: { where: 'example', klass } })
    expect(writerClassProblems([site], () => advancing, as('authoritative'))).toEqual([])
    // Not listed.
    expect(writerClassProblems([site], () => advancing, {})).toEqual([expect.stringContaining('not listed with its class')])
    // Listed as a class that leaves the version alone, and it advances.
    expect(writerClassProblems([site], () => advancing, as('derived'))).toEqual(expect.arrayContaining([expect.stringContaining('advances the version')]))
    // A write of record content that leaves the version alone.
    const silent = update('data = data || $1::jsonb', 'revision-emitted: example')
    const [silentSite] = enumerateSites(file, silent)
    expect(writerClassProblems([silentSite], () => silent, { [silentSite.siteId]: { where: 'example', klass: 'authoritative' } })).toEqual([expect.stringContaining('does not advance the version')])
    // A lock that writes no marker; with the marker it passes.
    const lock = update('locked = true, version = version + 1', 'revision-exempt: example')
    const [lockSite] = enumerateSites(file, lock)
    expect(writerClassProblems([lockSite], () => lock, { [lockSite.siteId]: { where: 'example', klass: 'lock' } })).toEqual([expect.stringContaining('no version marker')])
    const marked = update('locked = true, version = version + 1', 'revision-exempt: example', "  await recordVersionMarker(query, { kind: 'lock' })\n")
    const [markedSite] = enumerateSites(file, marked)
    expect(writerClassProblems([markedSite], () => marked, { [markedSite.siteId]: { where: 'example', klass: 'lock' } })).toEqual([])
    // Two locks in one file, and only the second writes a marker: the first is a problem.
    const two = `${lock}${marked.replace('writeExample', 'writeExampleAgain')}`
    const twoSites = enumerateSites(file, two)
    expect(twoSites).toHaveLength(2)
    const bothLocks = Object.fromEntries(twoSites.map((each) => [each.siteId, { where: 'example', klass: 'lock' as const }]))
    expect(writerClassProblems(twoSites, () => two, bothLocks)).toEqual([expect.stringContaining(`${file}:${twoSites[0].line} `)])
    // An update by an automation whose revision names another source.
    const other = update("data = data || $1::jsonb, version = version + 1", 'revision-emitted: example', "  await recordRecordRevision(query, { action: 'update', source: 'rest', changedFieldIds: [] })\n")
    const [otherSite] = enumerateSites(file, other)
    expect(writerClassProblems([otherSite], () => other, { [otherSite.siteId]: { where: 'example', klass: 'automation-update' } })).toEqual([expect.stringContaining('not an update by the automation')])
    // A class that leaves a revision on a site marked exempt.
    const exempt = update("data = data || $1::jsonb, version = version + 1", 'revision-exempt: example')
    const [exemptSite] = enumerateSites(file, exempt)
    expect(writerClassProblems([exemptSite], () => exempt, { [exemptSite.siteId]: { where: 'example', klass: 'authoritative' } })).toEqual([expect.stringContaining('not marked as leaving a revision')])
    // Listed, and gone.
    expect(writerClassProblems([], () => '', as('authoritative'))).toEqual([expect.stringContaining('no such write is found')])
  })
})
