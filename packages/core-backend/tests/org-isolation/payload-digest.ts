/**
 * MO-S2b, acceptance item E11: a new reference path inside an already registered JSON column must be found, not only
 * a new column. Every json row names its writer(s) (`writer`, one binding or a list):
 *   - `type`: the type the code serializes into the column;
 *   - `function` / `method`: the function, `Class.method` or unique named member of a plugin factory that builds the payload;
 *   - `callers`: every call, anywhere in the backend, of a producer function (`symbol`), taking its argument number
 *     `arg` — for columns many call sites fill through one seam (the automation outbox), where the declared type is
 *     `unknown` and only the call sites know the payload.
 * The row pins a digest (`writerDigest`) of the bound declarations TOGETHER WITH everything they reach inside this
 * repository (not node_modules, not the TypeScript lib): type references, heritage, `typeof`, and — review round 2 —
 * the functions and methods they call or hand over by reference (`rows.map(helper)`), and the declarations of
 * identifiers handed to a caller-bound producer. A field
 * added anywhere on that path — in a nested type, in a helper that assembles the output, in an object literal at a call
 * site — changes the digest, so the row must be reviewed again (its `refs` re-confirmed) before the guard is green.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

export interface PayloadBinding { kind?: 'type' | 'function' | 'method' | 'callers'; file: string; symbol?: string; type?: string; arg?: number }
export type PayloadWriter = PayloadBinding | PayloadBinding[]

const printer = ts.createPrinter({ removeComments: true })
const text = (node: ts.Node, source: ts.SourceFile) => printer.printNode(ts.EmitHint.Unspecified, node, source).replace(/\s+/g, ' ').trim()

/** How a declaration appears in a closure (and so in the digest): its file and its printed text without comments. */
export function closureEntry(root: string, node: ts.Node): string {
  const file = node.getSourceFile()
  return `${path.relative(root, file.fileName).split(path.sep).join('/')}#${text(node, file)}`
}

function topLevel(source: ts.SourceFile, name: string, kind: PayloadBinding['kind']): ts.Node | undefined {
  if (kind === 'method' || name.includes('.')) {
    // `Class.method`, or for a caller binding also `Interface.method` (a seam whose implementations are injected).
    const [owner, member, extra] = name.split('.')
    if (!member || extra !== undefined) return undefined
    for (const node of source.statements) {
      if (ts.isClassDeclaration(node) && node.name?.text === owner) {
        return node.members.find(m => (ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m)) && m.name.getText(source) === member)
      }
      if (ts.isInterfaceDeclaration(node) && node.name.text === owner) {
        return node.members.find(m => (ts.isMethodSignature(m) || ts.isPropertySignature(m)) && m.name.getText(source) === member)
      }
      // A plugin factory can declare local functions and return object methods. Bind the named producer
      // at this function scope without pulling in unrelated handlers or matching a nested callback.
      if (kind === 'method' && ts.isFunctionDeclaration(node) && node.name?.text === owner && node.body) {
        const matches: ts.Node[] = []
        const visit = (child: ts.Node): void => {
          if (ts.isFunctionLike(child)) {
            if ((ts.isFunctionDeclaration(child) || ts.isMethodDeclaration(child)) && child.name?.getText(source) === member) {
              matches.push(child)
            }
            return
          }
          ts.forEachChild(child, visit)
        }
        ts.forEachChild(node.body, visit)
        return matches.length === 1 ? matches[0] : undefined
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

function backendSources(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.ts$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) out.push(full)
    }
  }
  const src = path.join(root, 'packages/core-backend/src')
  if (fs.existsSync(src)) walk(src)
  return out
}

/** A program over the bound files (their imports resolve); with `callers` bindings, over the whole backend source. */
export function createPayloadProgram(root: string, files: string[], withCallers = false): ts.Program {
  const roots = [...new Set(files)].map(file => path.join(root, file)).filter(file => fs.existsSync(file))
  return ts.createProgram(withCallers ? [...new Set([...roots, ...backendSources(root)])] : roots, {
    allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true, types: [], target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS, moduleResolution: ts.ModuleResolutionKind.Node10, esModuleInterop: true,
  })
}

const bindingsOf = (writer: PayloadWriter): PayloadBinding[] => Array.isArray(writer) ? writer : [writer]

// Closures computed on one program are reused (the static guard reads every row's closure twice: digest and writer sites).
const closures = new WeakMap<ts.Program, Map<string, string[] | null>>()

/** The bindings' in-repo closure (file#declaration text per node), or null when a binding (or, for `callers`, any call) is not found. */
export function payloadWriterClosure(root: string, writer: PayloadWriter, program?: ts.Program): string[] | null {
  if (!program) return computeClosure(root, writer)
  if (!closures.has(program)) closures.set(program, new Map())
  const cache = closures.get(program)!
  const key = `${root}\n${JSON.stringify(writer)}`
  if (!cache.has(key)) cache.set(key, computeClosure(root, writer, program))
  return cache.get(key)!
}

function computeClosure(root: string, writer: PayloadWriter, program?: ts.Program): string[] | null {
  const bindings = bindingsOf(writer)
  program ??= createPayloadProgram(root, bindings.map(b => b.file), bindings.some(b => b.kind === 'callers'))
  const checker = program.getTypeChecker()
  // TypeScript uses forward slashes even when the checkout and Node use Windows paths.
  // Match the repository boundary and hash the same relative names on all platforms.
  const portable = (name: string) => name.split(path.sep).join('/')
  const repoPrefix = portable(path.join(root, path.sep))
  const inRepo = (file: ts.SourceFile) => {
    const name = portable(file.fileName)
    return !file.isDeclarationFile && name.startsWith(repoPrefix) && !name.includes('/node_modules/')
  }
  const declarationsOf = (at: ts.Node): ts.Node[] => {
    // `{ payload }`: the name of a shorthand property resolves to the property; the value is the local it reads.
    let symbol = at.parent && ts.isShorthandPropertyAssignment(at.parent) && at.parent.name === at
      ? checker.getShorthandAssignmentValueSymbol(at.parent)
      : checker.getSymbolAtLocation(at)
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
    return (symbol?.declarations ?? []).map(decl => ts.isVariableDeclaration(decl) ? decl.parent.parent : decl)
      .filter(decl => inRepo(decl.getSourceFile()))
  }
  const functionDeclarationsOf = (at: ts.Identifier): ts.Node[] => {
    let symbol = checker.getSymbolAtLocation(at)
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
    return (symbol?.declarations ?? [])
      .filter(decl => inRepo(decl.getSourceFile()) && (ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl)
        || (ts.isVariableDeclaration(decl) && !!decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)))))
      .map(decl => ts.isVariableDeclaration(decl) ? decl.parent.parent : decl)
  }
  const queue: ts.Node[] = []
  for (const binding of bindings) {
    const name = binding.symbol ?? binding.type
    const source = program.getSourceFile(path.join(root, binding.file))
    if (!source || !name) return null
    const start = topLevel(source, name, binding.kind === 'callers' ? 'function' : binding.kind ?? 'type')
    if (!start) return null
    if (binding.kind !== 'callers') { queue.push(start); continue }
    // Every call of the producer: the argument it stores, and what that argument is built from.
    const target = start
    let calls = 0
    for (const file of program.getSourceFiles()) {
      if (!inRepo(file)) continue
      const find = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && declarationsOf(node.expression).includes(target)) {
          const arg = node.arguments[binding.arg ?? 0]
          if (arg) { queue.push(arg); calls++ }
        }
        ts.forEachChild(node, find)
      }
      find(file)
    }
    if (calls === 0) return null
  }
  const seen = new Map<ts.Node, string>()
  while (queue.length) {
    const node = queue.shift()!
    if (seen.has(node)) continue
    seen.set(node, closureEntry(root, node))
    // An expression-level node (a caller-bound argument, a parameter, an object member): follow every identifier it reads.
    const isArgument = !ts.isStatement(node) && !ts.isDeclarationStatement(node) && !ts.isClassElement(node) && !ts.isTypeElement(node)
    const visit = (child: ts.Node): void => {
      const refs: ts.Node[] = []
      if (ts.isTypeReferenceNode(child)) refs.push(child.typeName)
      else if (ts.isExpressionWithTypeArguments(child)) refs.push(child.expression)
      else if (ts.isTypeQueryNode(child)) refs.push(child.exprName)
      else if (ts.isCallExpression(child) || ts.isNewExpression(child)) refs.push(child.expression)
      // A caller-bound argument is usually a local built just before the call: follow its declaration.
      else if (isArgument && ts.isIdentifier(child)) refs.push(child)
      // A function handed over by reference (`rows.map(serializeFieldRow)`, a callback, `this.helper`) is called later:
      // follow it like a call. Only function-like declarations, so plain values read by a writer stay out.
      else if (ts.isIdentifier(child) && !(ts.isCallExpression(child.parent) && child.parent.expression === child)) {
        for (const decl of functionDeclarationsOf(child)) if (!seen.has(decl)) queue.push(decl)
      }
      for (const ref of refs) for (const decl of declarationsOf(ref)) if (!seen.has(decl)) queue.push(decl)
      ts.forEachChild(child, visit)
    }
    if (isArgument && ts.isIdentifier(node)) { for (const decl of declarationsOf(node)) if (!seen.has(decl)) queue.push(decl) }
    ts.forEachChild(node, visit)
  }
  return [...seen.values()].sort()
}

/** Digest of the bindings and their in-repo closure, or null when a binding (or, for `callers`, any call) is not found. */
export function payloadWriterDigest(root: string, writer: PayloadWriter, program?: ts.Program): string | null {
  const parts = payloadWriterClosure(root, writer, program)
  return parts && createHash('sha256').update(parts.join('\n')).digest('hex')
}

/** Backwards-compatible name: a named type and its closure. */
export function payloadTypeDigest(root: string, writer: { file: string; type: string }): string | null {
  return payloadWriterDigest(root, { kind: 'type', file: writer.file, symbol: writer.type })
}

export interface WriterMismatch { key: string; expected?: string; actual: string | null }

/** Rows whose writer is missing or whose closure no longer matches the pinned digest (on `program` when given: it must hold every bound file). */
export function checkPayloadWriters(root: string, rows: Record<string, { writer?: PayloadWriter; writerDigest?: string }>, given?: ts.Program): WriterMismatch[] {
  const bound = Object.entries(rows).filter(([, row]) => row.writer)
  const all = bound.flatMap(([, row]) => bindingsOf(row.writer!))
  const program = given ?? createPayloadProgram(root, all.map(b => b.file), all.some(b => b.kind === 'callers'))
  const out: WriterMismatch[] = []
  for (const [key, row] of bound) {
    const actual = payloadWriterDigest(root, row.writer!, program)
    if (actual === null || actual !== row.writerDigest) out.push({ key, expected: row.writerDigest, actual })
  }
  return out
}
