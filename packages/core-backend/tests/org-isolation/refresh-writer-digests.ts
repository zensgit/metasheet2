// MO-S2b, acceptance item E11: re-pin `writerDigest` on persisted-reference rows after their writer changed.
//
//   pnpm --filter @metasheet/core-backend exec tsx tests/org-isolation/refresh-writer-digests.ts --check
//   pnpm --filter @metasheet/core-backend exec tsx tests/org-isolation/refresh-writer-digests.ts <row key> [...]
//
// `--check` lists the rows whose writer closure no longer matches (what the static guard reports) and writes nothing.
// With row keys, those rows get the digest of their current writer closure; `--all` re-pins every bound row (only when
// the digest algorithm itself changed). It lives next to the manifests, not under scripts/, so no production script
// imports test code. Re-pinning says the row's `refs` were re-read against the changed writer:
// never re-pin a row only to turn the guard green.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PERSISTED_REFERENCES } from './manifests/persisted-references'
import { checkPayloadWriters, createPayloadProgram, payloadWriterDigest, type PayloadBinding } from './payload-digest'

const here = path.dirname(fileURLToPath(import.meta.url))
const backend = path.resolve(here, '../..')
const repo = path.resolve(backend, '../..')
const manifest = path.join(backend, 'tests/org-isolation/manifests/persisted-references.ts')

const args = process.argv.slice(2)
if (args.includes('--check')) {
  const mismatches = checkPayloadWriters(repo, PERSISTED_REFERENCES)
  for (const m of mismatches) console.log(`${m.key}\n  pinned  ${m.expected ?? '(none)'}\n  current ${m.actual ?? '(writer not found)'}`)
  console.log(mismatches.length ? `${mismatches.length} row(s) to review` : 'every bound row matches its writer')
  process.exit(mismatches.length ? 1 : 0)
}

const bound = Object.entries(PERSISTED_REFERENCES).filter(([, row]) => row.writer)
const keys = args.includes('--all') ? bound.map(([key]) => key) : args.filter(arg => !arg.startsWith('--'))
if (keys.length === 0) {
  console.error('usage: refresh-writer-digests.ts --check | --all | <row key> [...]')
  process.exit(2)
}
const bindings = (writer: PayloadBinding | PayloadBinding[]) => Array.isArray(writer) ? writer : [writer]
const all = bound.flatMap(([, row]) => bindings(row.writer!))
const program = createPayloadProgram(repo, all.map(b => b.file), all.some(b => b.kind === 'callers'))

const lines = fs.readFileSync(manifest, 'utf8').split('\n')
let changed = 0
for (const key of keys) {
  const row = PERSISTED_REFERENCES[key]
  if (!row?.writer) throw new Error(`${key}: no such row, or it has no writer`)
  const digest = payloadWriterDigest(repo, row.writer, program)
  if (!digest) throw new Error(`${key}: writer not found — fix the binding first`)
  const at = lines.findIndex(line => line.startsWith(`  ${JSON.stringify(key)}: `))
  if (at < 0 || !/"writerDigest":"[0-9a-f]{64}"/.test(lines[at])) throw new Error(`${key}: row line or its writerDigest not found`)
  const next = lines[at].replace(/"writerDigest":"[0-9a-f]{64}"/, `"writerDigest":"${digest}"`)
  if (next !== lines[at]) { lines[at] = next; changed++ }
}
fs.writeFileSync(manifest, lines.join('\n'))
console.log(`re-pinned ${changed} of ${keys.length} row(s)`)
