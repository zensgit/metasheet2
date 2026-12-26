// Temporary (never merged): writer digests on the merged tree, and proof that the sync statistics closure differs from
// main's pinned one only by the one function this slice moved.
import { createHash } from 'node:crypto'
import path from 'node:path'
import { PERSISTED_REFERENCES } from '../packages/core-backend/tests/org-isolation/manifests/persisted-references'
import { checkPayloadWriters, payloadWriterClosure } from '../packages/core-backend/tests/org-isolation/payload-digest'

const sha = (parts: string[]) => createHash('sha256').update(parts.join('\n')).digest('hex')
const repo = path.resolve(process.argv[2])
for (const m of checkPayloadWriters(repo, PERSISTED_REFERENCES)) console.log(`MISMATCH ${m.key} pinned ${m.expected} current ${m.actual}`)
const from = 'packages/core-backend/src/directory/deprovision-flag.ts#export function isDirectoryDeprovisionEnabled'
const to = 'packages/core-backend/src/directory/directory-sync.ts#export function isDirectoryDeprovisionEnabled'
for (const key of ['directory_sync_runs.meta', 'directory_sync_runs.stats']) {
  const entries = payloadWriterClosure(repo, PERSISTED_REFERENCES[key]!.writer!)!
  const moved = entries.filter(e => e.startsWith(from)).length
  console.log(`CLOSURE ${key} entries ${entries.length} moved ${moved} merged ${sha(entries)}`)
  console.log(`RESTORED ${key} ${sha(entries.map(e => e.startsWith(from) ? to + e.slice(from.length) : e).sort())}`)
}
