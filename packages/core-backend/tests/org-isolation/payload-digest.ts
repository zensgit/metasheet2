/**
 * MO-S2b, acceptance item E11: a new reference path inside an already registered JSON column must be found, not
 * only a new column. A persisted-reference row names the type its writer builds (`writer`), and pins a digest of that
 * type's declaration (`writerDigest`). Adding, removing or retyping a field changes the digest, so the row has to be
 * reviewed again (its `refs` re-confirmed) before the guard is green.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

export interface PayloadWriter { file: string; type: string }

/** sha256 of the named interface / type alias declaration, comments and whitespace removed. */
export function payloadTypeDigest(root: string, writer: PayloadWriter): string | null {
  const full = path.join(root, writer.file)
  if (!fs.existsSync(full)) return null
  const source = ts.createSourceFile(full, fs.readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true)
  let found: ts.Node | undefined
  source.forEachChild(node => {
    if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name.text === writer.type) found = node
  })
  if (!found) return null
  const printer = ts.createPrinter({ removeComments: true })
  const text = printer.printNode(ts.EmitHint.Unspecified, found, source).replace(/\s+/g, ' ').trim()
  return createHash('sha256').update(text).digest('hex')
}

export interface WriterMismatch { key: string; expected?: string; actual: string | null }

/** Rows whose writer type is missing or no longer matches the pinned digest. */
export function checkPayloadWriters(root: string, rows: Record<string, { writer?: PayloadWriter; writerDigest?: string }>): WriterMismatch[] {
  const out: WriterMismatch[] = []
  for (const [key, row] of Object.entries(rows)) {
    if (!row.writer) continue
    const actual = payloadTypeDigest(root, row.writer)
    if (actual === null || actual !== row.writerDigest) out.push({ key, expected: row.writerDigest, actual })
  }
  return out
}
