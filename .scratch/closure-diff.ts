// usage (from packages/core-backend): tsx closure-diff.ts <oldRoot> <newRoot> <out.txt> [key ...]
// For each persisted-reference row whose writer digest differs between two trees: the closure entries added/removed,
// with a line diff for declarations that changed in place.
import fs from 'node:fs'
import path from 'node:path'
import { PERSISTED_REFERENCES } from '../packages/core-backend/tests/org-isolation/manifests/persisted-references'
import { createPayloadProgram, payloadWriterClosure, type PayloadBinding } from '../packages/core-backend/tests/org-isolation/payload-digest'
const [oldRoot, newRoot, out, ...only] = process.argv.slice(2)
const rows = Object.entries(PERSISTED_REFERENCES).filter(([k, r]) => r.writer && (only.length === 0 || only.includes(k)))
const bindings = (w: PayloadBinding | PayloadBinding[]) => Array.isArray(w) ? w : [w]
const all = rows.flatMap(([, r]) => bindings(r.writer as never))
const prog = (root: string) => createPayloadProgram(root, all.map(b => b.file), all.some(b => b.kind === 'callers'))
const po = prog(oldRoot), pn = prog(newRoot)
const lines: string[] = []
const json: Record<string, { refs: unknown; removed: string[]; added: string[] }> = {}
const split = (e: string) => { const i = e.indexOf('#'); return [e.slice(0, i), e.slice(i + 1)] as const }
for (const [key, row] of rows) {
  const a = payloadWriterClosure(oldRoot, row.writer as never, po) ?? [], b = payloadWriterClosure(newRoot, row.writer as never, pn) ?? []
  const sa = new Set(a), sb = new Set(b)
  const removed = a.filter(x => !sb.has(x)), added = b.filter(x => !sa.has(x))
  if (!removed.length && !added.length) continue
  json[key] = { refs: row.refs, removed, added }
  lines.push(`==== ${key}  (refs ${JSON.stringify(row.refs)})  -${removed.length} +${added.length}`)
  for (const x of removed) { const [f, t] = split(x); lines.push(`  - ${f}: ${t.slice(0, 400)}`) }
  for (const x of added) { const [f, t] = split(x); lines.push(`  + ${f}: ${t.slice(0, 400)}`) }
}
fs.writeFileSync(out, lines.join('\n') + '\n')
fs.writeFileSync(out + '.json', JSON.stringify(json))
console.log(`rows changed: ${lines.filter(l => l.startsWith('====')).length}`)
