/**
 * MO-S2b, acceptance item E11: a new reference path inside an already registered JSON column must be found, not only
 * a new column. Every json row names its writer (`writer`): the type the code serializes into the column, or — where
 * no named type exists — the function / method that builds the payload. The row pins a digest (`writerDigest`) of
 * that declaration TOGETHER WITH every declaration it reaches through type references, heritage clauses and calls'
 * declared types, transitively, inside this repository (not node_modules, not the TypeScript lib). Adding, removing or
 * retyping a field anywhere in that closure — e.g. a person field in ApprovalNodeConfig, nested under ApprovalGraph —
 * changes the digest, so the row must be reviewed again (its `refs` re-confirmed) before the guard is green.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

export interface PayloadWriter { kind?: 'type' | 'function' | 'method'; file: string; symbol?: string; type?: string }

const printer = ts.createPrinter({ removeComments: true })
const text = (node: ts.Node, source: ts.SourceFile) => printer.printNode(ts.EmitHint.Unspecified, node, source).replace(/\s+/g, ' ').trim()

function topLevel(source: ts.SourceFile, name: string, kind: PayloadWriter['kind']): ts.Node | undefined {
  if (kind === 'method') {
    const [cls, member] = name.split('.')
    for (const node of source.statements) {
      if (ts.isClassDeclaration(node) && node.name?.text === cls) {
        return node.members.find(m => (ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m)) && m.name.getText(source) === member)
      }
    }
    return undefined
  }
  for (const node of source.statements) {
    if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isFunctionDeclaration(node)
      || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) && node.name?.text === name) return node
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) if (ts.isIdentifier(decl.name) && decl.name.text === name) return node
    }
  }
  return undefined
}

/** A program over the given repo-relative files (their imports resolve), shared by every row of one check. */
export function createPayloadProgram(root: string, files: string[]): ts.Program {
  const roots = [...new Set(files)].map(file => path.join(root, file)).filter(file => fs.existsSync(file))
  return ts.createProgram(roots, {
    allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true, types: [], target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS, moduleResolution: ts.ModuleResolutionKind.Node10, esModuleInterop: true,
  })
}

/** Digest of the writer's declaration and its in-repo declaration closure, or null when the writer is not found. */
export function payloadWriterDigest(root: string, writer: PayloadWriter, program = createPayloadProgram(root, [writer.file])): string | null {
  const name = writer.symbol ?? writer.type
  const kind = writer.kind ?? 'type'
  const source = program.getSourceFile(path.join(root, writer.file))
  if (!source || !name) return null
  const start = topLevel(source, name, kind)
  if (!start) return null
  const checker = program.getTypeChecker()
  const inRepo = (file: ts.SourceFile) => !file.isDeclarationFile && !file.fileName.includes(`${path.sep}node_modules${path.sep}`)
    && file.fileName.startsWith(root)
  const seen = new Map<ts.Node, string>()
  const queue: ts.Node[] = [start]
  while (queue.length) {
    const node = queue.shift()!
    if (seen.has(node)) continue
    const file = node.getSourceFile()
    seen.set(node, `${path.relative(root, file.fileName)}#${text(node, file)}`)
    const visit = (child: ts.Node): void => {
      let ref: ts.Node | undefined
      if (ts.isTypeReferenceNode(child)) ref = child.typeName
      else if (ts.isExpressionWithTypeArguments(child)) ref = child.expression
      else if (ts.isTypeQueryNode(child)) ref = child.exprName
      if (ref) {
        let symbol = checker.getSymbolAtLocation(ref)
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
        for (const decl of symbol?.declarations ?? []) {
          const target = ts.isVariableDeclaration(decl) ? decl.parent.parent : decl
          if (inRepo(target.getSourceFile()) && !seen.has(target)) queue.push(target)
        }
      }
      ts.forEachChild(child, visit)
    }
    ts.forEachChild(node, visit)
  }
  const parts = [...seen.values()].sort()
  return createHash('sha256').update(parts.join('\n')).digest('hex')
}

/** Backwards-compatible name used by earlier rows: a named type and its closure. */
export function payloadTypeDigest(root: string, writer: { file: string; type: string }): string | null {
  return payloadWriterDigest(root, { kind: 'type', file: writer.file, symbol: writer.type })
}

export interface WriterMismatch { key: string; expected?: string; actual: string | null }

/** Rows whose writer is missing or whose declaration closure no longer matches the pinned digest. */
export function checkPayloadWriters(root: string, rows: Record<string, { writer?: PayloadWriter; writerDigest?: string }>): WriterMismatch[] {
  const bound = Object.entries(rows).filter(([, row]) => row.writer)
  const program = createPayloadProgram(root, bound.map(([, row]) => row.writer!.file))
  const out: WriterMismatch[] = []
  for (const [key, row] of bound) {
    const actual = payloadWriterDigest(root, row.writer!, program)
    if (actual === null || actual !== row.writerDigest) out.push({ key, expected: row.writerDigest, actual })
  }
  return out
}
