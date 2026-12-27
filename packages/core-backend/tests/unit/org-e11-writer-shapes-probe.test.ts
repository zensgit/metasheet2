/**
 * MO-H0 negative probe (attack test; not part of the shipped suite — for merge it needs review).
 *
 * The E11 closed world claims: every write of a bound json column is either inside its row's writer
 * closure or named by a `write` binding, and anything else turns the guard red
 * (org-reference-manifests.guard.test.ts, json-writer-sites.ts). The scanner's header promises the
 * shapes: SQL text (a string or template literal) and Kysely `.values()`/`.set()`.
 *
 * This probe plants NEW writes of a really bound column (approval_instances.policy_snapshot) in
 * shapes the scanner does not fold:
 *   - SQL split across a `+` chain of fragments (the sibling insert census folds `+` chains; the
 *     ADR's own blind-spot history made it do so — insert-sites.ts statementText);
 *   - a Kysely `.updateTable(<a constant>)` (the census folds constants; json-writer-sites does not);
 *   - an INSERT whose column list is spliced into the statement.
 * Each suspect asserts the closed-world promise — the write must appear as an unbound site — and
 * turns red while the scanner is blind to the shape. The controls next to them are the same writes
 * in the promised shapes and must appear; they prove the plant, the row and the program are sound.
 *
 * Everything is planted inside a throwaway copy of the backend source; the real tree is not touched.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createPayloadProgram, type PayloadBinding } from '../org-isolation/payload-digest'
import { unboundJsonWriterSiteList } from '../org-isolation/json-writer-sites'
import { PERSISTED_REFERENCES } from '../org-isolation/manifests/persisted-references'

const backend = path.resolve(__dirname, '../..')
const repo = path.resolve(backend, '../..')

const KEY = 'approval_instances.policy_snapshot'
const PROBE = 'packages/core-backend/src/services/zz-e11-shape-probe.ts'

/** A throwaway copy of the backend source (and of the plugins the bound row names), like the guard's. */
function scratchBackend(): string {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-h0-e11-probe-'))
  const be = path.join(scratch, 'packages/core-backend')
  fs.mkdirSync(be, { recursive: true })
  fs.cpSync(path.join(backend, 'src'), path.join(be, 'src'), { recursive: true })
  for (const file of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(backend, file), path.join(be, file))
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  fs.symlinkSync(path.join(backend, 'node_modules'), path.join(be, 'node_modules'), linkType)
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(scratch, 'node_modules'), linkType)
  const pluginFiles = new Set(Object.values(PERSISTED_REFERENCES).flatMap(row => row.writer
    ? ([] as PayloadBinding[]).concat(row.writer as never) : [])
    .map(binding => binding.file).filter(file => file.startsWith('plugins/')))
  for (const plugin of new Set([...pluginFiles].map(file => file.split('/').slice(0, 2).join('/')))) {
    fs.cpSync(path.join(repo, plugin), path.join(scratch, plugin), { recursive: true, filter: source => !source.includes(`${path.sep}node_modules`) })
  }
  return scratch
}

/** Every write of the bound column, in both a promised shape (controls) and a suspect one. */
const PROBE_SOURCE = [
  'type Query = (sql: string, params: unknown[]) => Promise<unknown>',
  '',
  'export async function probeTemplate(query: Query): Promise<void> {',
  "  await query(`UPDATE approval_instances SET policy_snapshot = $2::jsonb WHERE id = $1`, ['apv', '{}'])",
  '}',
  'export async function probeSingleString(query: Query): Promise<void> {',
  "  await query('UPDATE approval_instances SET policy_snapshot = $2::jsonb WHERE id = $1', ['apv', '{}'])",
  '}',
  'export async function probeKyselyUpdate(db: any): Promise<void> {',
  "  await db.updateTable('approval_instances').set({ policy_snapshot: '{}', updated_by: 'u' }).execute()",
  '}',
  'export async function probeAlias(query: Query): Promise<void> {',
  "  await query('UPDATE approval_instances AS t SET policy_snapshot = $2::jsonb WHERE t.id = $1', ['apv', '{}'])",
  '}',
  '',
  '// The suspects: the same write, spelled in a shape the site scanner does not fold.',
  'export async function probeSplitConcat(query: Query): Promise<void> {',
  "  await query('UPDATE approval_instances SET ' + 'policy_snapshot = $2::jsonb ' + 'WHERE id = $1', ['apv', '{}'])",
  '}',
  'export async function probeConstantTable(db: any): Promise<void> {',
  "  const TABLE = 'approval_instances'",
  "  await db.updateTable(TABLE).set({ policy_snapshot: '{}', updated_by: 'u' }).execute()",
  '}',
  'export async function probeSplicedInsertColumns(query: Query, cols: string[]): Promise<void> {',
  '  await query(`INSERT INTO approval_instances (${cols.join(\', \')}) VALUES ($1, $2)`, [\'apv\', \'{}\'])',
  '}',
  '',
].join('\n')

describe('MO-H0 negative probe: the E11 closed world sees a new write in every shape', () => {
  it('controls: the same write in the promised shapes is listed as unbound', () => {
    const scratch = scratchBackend()
    try {
      fs.mkdirSync(path.dirname(path.join(scratch, PROBE)), { recursive: true })
      fs.writeFileSync(path.join(scratch, PROBE), PROBE_SOURCE)
      const rows = { [KEY]: PERSISTED_REFERENCES[KEY] }
      const files = [...([] as PayloadBinding[]).concat(rows[KEY].writer as never).map(b => b.file), PROBE]
      const program = createPayloadProgram(scratch, files)
      const unbound = unboundJsonWriterSiteList(scratch, rows, program).map(site => site.id)
      const inProbe = (fn: string): string[] => unbound.filter(id => id.includes(`| ${PROBE} | ${fn} |`))
      for (const fn of ['probeTemplate', 'probeSingleString', 'probeKyselyUpdate', 'probeAlias']) {
        expect(inProbe(fn), `${fn}: a new write in a promised shape must be listed`).toHaveLength(1)
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  }, 300_000)

  it('suspect: SQL split across a + chain of fragments — the insert census folds + chains, the E11 site scanner must not lose the write', () => {
    const scratch = scratchBackend()
    try {
      fs.mkdirSync(path.dirname(path.join(scratch, PROBE)), { recursive: true })
      fs.writeFileSync(path.join(scratch, PROBE), PROBE_SOURCE)
      const rows = { [KEY]: PERSISTED_REFERENCES[KEY] }
      const files = [...([] as PayloadBinding[]).concat(rows[KEY].writer as never).map(b => b.file), PROBE]
      const program = createPayloadProgram(scratch, files)
      const unbound = unboundJsonWriterSiteList(scratch, rows, program).map(site => site.id)
      expect(unbound.filter(id => id.includes(`| ${PROBE} | probeSplitConcat |`)),
        'a write of a bound column split across + must appear as an unbound site').toHaveLength(1)
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  }, 300_000)

  it('suspect: a Kysely updateTable whose table comes from a constant — the census folds constants, the E11 site scanner must not lose the write', () => {
    const scratch = scratchBackend()
    try {
      fs.mkdirSync(path.dirname(path.join(scratch, PROBE)), { recursive: true })
      fs.writeFileSync(path.join(scratch, PROBE), PROBE_SOURCE)
      const rows = { [KEY]: PERSISTED_REFERENCES[KEY] }
      const files = [...([] as PayloadBinding[]).concat(rows[KEY].writer as never).map(b => b.file), PROBE]
      const program = createPayloadProgram(scratch, files)
      const unbound = unboundJsonWriterSiteList(scratch, rows, program).map(site => site.id)
      expect(unbound.filter(id => id.includes(`| ${PROBE} | probeConstantTable |`)),
        'a write of a bound column through a constant table name must appear as an unbound site').toHaveLength(1)
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  }, 300_000)

  it('suspect: an INSERT whose column list is spliced into the statement must appear as an unbound site', () => {
    const scratch = scratchBackend()
    try {
      fs.mkdirSync(path.dirname(path.join(scratch, PROBE)), { recursive: true })
      fs.writeFileSync(path.join(scratch, PROBE), PROBE_SOURCE)
      const rows = { [KEY]: PERSISTED_REFERENCES[KEY] }
      const files = [...([] as PayloadBinding[]).concat(rows[KEY].writer as never).map(b => b.file), PROBE]
      const program = createPayloadProgram(scratch, files)
      const unbound = unboundJsonWriterSiteList(scratch, rows, program).map(site => site.id)
      expect(unbound.filter(id => id.includes(`| ${PROBE} | probeSplicedInsertColumns |`)),
        'a write of a bound column with a spliced column list must appear as an unbound site').toHaveLength(1)
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  }, 300_000)
})
