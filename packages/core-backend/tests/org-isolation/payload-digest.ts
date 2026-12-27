/**
 * MO-S2b, acceptance item E11: a new reference path inside an already registered JSON column must be found, not only
 * a new column. Every json row names its writer(s) (`writer`, one binding or a list):
 *   - `type`: the type the code serializes into the column;
 *   - `function` / `method`: the function or `Class.method` that builds the payload;
 *   - `callers`: every call, anywhere in the backend, of a producer function (`symbol`), taking its argument number
 *     `arg` — for columns many call sites fill through one seam (the automation outbox), where the declared type is
 *     `unknown` and only the call sites know the payload;
 *   - `write`: one write and what flows into it, for a write no declaration can stand for (a route table, a dispatcher,
 *     an anonymous handler): `symbol` is the function the site list names it by, `write` the id of its own text,
 *     `column` the bound column whose value is followed (MO-H0 E11; see writeSlice).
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

export interface PayloadBinding { kind?: 'type' | 'function' | 'method' | 'callers' | 'write'; file: string; symbol?: string; type?: string; arg?: number; write?: string; column?: string }
export type PayloadWriter = PayloadBinding | PayloadBinding[]

const printer = ts.createPrinter({ removeComments: true })
const text = (node: ts.Node, source: ts.SourceFile) => printer.printNode(ts.EmitHint.Unspecified, node, source).replace(/\s+/g, ' ').trim()

/** How a declaration appears in a closure (and so in the digest): its file and its printed text without comments. */
export function closureEntry(root: string, node: ts.Node): string {
  const file = node.getSourceFile()
  return `${path.relative(root, file.fileName).split(path.sep).join('/')}#${text(node, file)}`
}

/* ───────────────────────────── one write ───────────────────────────── */

export function sqlText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => ` $X ${span.literal.text}`).join('')
  return null
}

/** The write itself, as text that does not move with the lines around it: SQL with its whitespace collapsed, a Kysely
 *  call printed without comments. */
export function siteText(node: ts.Node, source: ts.SourceFile): string {
  return (sqlText(node) ?? printer.printNode(ts.EmitHint.Unspecified, node, source)).replace(/\s+/g, ' ').trim()
}

export const writeId = (textOfWrite: string): string => createHash('sha256').update(textOfWrite).digest('hex').slice(0, 8)

/** `Class.method` / `function` / `const` names from the outermost declaration in, for the site's name. */
export function enclosingName(node: ts.Node, source: ts.SourceFile): string {
  const names: string[] = []
  for (let at: ts.Node | undefined = node; at; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at) || ts.isPropertyDeclaration(at)) && at.name) names.push(at.name.getText(source))
    else if (ts.isClassDeclaration(at) && at.name) names.push(at.name.text)
    else if (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name) && at.initializer
      && (ts.isArrowFunction(at.initializer) || ts.isFunctionExpression(at.initializer))) names.push(at.name.text)
  }
  return names.reverse().join('.') || '<module>'
}

/** The structured writes of the integration plugin's db helper (lib/db.cjs): `(table, row | set, …)`, no SQL at the
 *  call. */
const HELPER_WRITES = new Set(['insertOne', 'insertOneIfAbsent', 'upsertOne', 'insertMany', 'updateRow'])

export const helperWriteName = (name: string): boolean => HELPER_WRITES.has(name)

export function isHelperWrite(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node) || node.arguments.length < 2) return false
  const callee = node.expression
  return HELPER_WRITES.has(ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : '')
}

const isValuesCall = (node: ts.Node): boolean => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
  && (node.expression.name.text === 'values' || node.expression.name.text === 'set')

/** The writes a `write` binding names: the SQL literal or Kysely call of `symbol` whose own text has that id. */
function writeNodes(source: ts.SourceFile, symbol: string, write: string): ts.Node[] {
  const found: ts.Node[] = []
  const visit = (node: ts.Node): void => {
    if ((sqlText(node) !== null || isValuesCall(node) || isHelperWrite(node)) && writeId(siteText(node, source)) === write
      && enclosingName(node, source) === symbol) found.push(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

const statementOf = (node: ts.Node): ts.Node => {
  let at = node
  while (at.parent && !(ts.isStatement(at) && !ts.isBlock(at))) at = at.parent
  return at
}

/** The name a chain like `a.b[c].d` starts at; null when it starts at a call or anything else. */
function baseName(node: ts.Expression): ts.Identifier | null {
  let at = node
  while (ts.isPropertyAccessExpression(at) || ts.isElementAccessExpression(at) || ts.isParenthesizedExpression(at)
    || ts.isNonNullExpression(at) || ts.isAsExpression(at)) at = at.expression
  return ts.isIdentifier(at) ? at : null
}

const MUTATORS = new Set(['push', 'unshift', 'splice', 'set', 'add', 'append'])

// A route table holds many writes: its mutations are read once.
const mutationsOf = new WeakMap<ts.Node, Map<ts.Symbol, ts.Node[]>>()

/** For each name of `root`, the statements that change what it holds (assignments, `push`, `Object.assign`, …). */
function mutationsIn(root: ts.Node, checker: ts.TypeChecker): Map<ts.Symbol, ts.Node[]> {
  const known = mutationsOf.get(root)
  if (known) return known
  const out = new Map<ts.Symbol, ts.Node[]>()
  mutationsOf.set(root, out)
  const note = (target: ts.Expression, at: ts.Node): void => {
    const name = baseName(target)
    const symbol = name && checker.getSymbolAtLocation(name)
    if (!symbol) return
    if (!out.has(symbol)) out.set(symbol, [])
    out.get(symbol)!.push(statementOf(at))
  }
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) note(node.left, node)
    else if (ts.isDeleteExpression(node)) note(node.expression, node)
    else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text
      if (method === 'assign' && node.expression.expression.getText() === 'Object' && node.arguments[0]) note(node.arguments[0], node)
      else if (MUTATORS.has(method)) note(node.expression.expression, node)
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return out
}

/** `name` in `name.method(…)`. */
const isReceiver = (name: ts.Identifier): boolean => ts.isPropertyAccessExpression(name.parent) && name.parent.expression === name
  && ts.isCallExpression(name.parent.parent) && name.parent.parent.expression === name.parent

/** An identifier that reads a value: not a property name, a key or the name being declared. */
function isRead(id: ts.Identifier): boolean {
  const parent = id.parent
  if (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent)
    || ts.isParameter(parent) || ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) return parent.name !== id
  if (ts.isBindingElement(parent)) return parent.name !== id && parent.propertyName !== id
  return !ts.isQualifiedName(parent)
}

/** `text` cut at the commas that are outside parentheses, brackets and quotes; stops where `end` matches there. */
function splitTopLevel(text: string, end?: RegExp): string[] {
  const parts: string[] = []
  let depth = 0
  let quote = ''
  let from = 0
  let at = 0
  for (; at < text.length; at += 1) {
    const ch = text[at]
    if (quote) { if (ch === quote) quote = ''; continue }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '(' || ch === '[') depth += 1
    else if (ch === ')' || ch === ']') { if (depth === 0) break; depth -= 1 }
    else if (depth === 0 && ch === ',') { parts.push(text.slice(from, at)); from = at + 1 }
    else if (depth === 0 && end && end.test(text.slice(at)) && !/\w/.test(text[at - 1] ?? '')) break
  }
  parts.push(text.slice(from, at))
  return parts.map(part => part.trim())
}

/** `IS [NOT] DISTINCT FROM` is one operator: its `FROM` does not end a `SET` list. */
const DISTINCT_FROM = /\bDISTINCT\s+FROM\b/gi

/** The assignments of a `SET` list that starts at `from`: cut at the commas of its own level, up to the clause after it. */
export function setAssignments(sql: string, from: number): string[] {
  return splitTopLevel(sql.slice(from).replace(DISTINCT_FROM, 'DISTINCT_FROM'), /^(?:WHERE|RETURNING|FROM)\b|^;/i)
}

/** The SQL expressions a statement stores in `column`: from its VALUES tuples and its SET lists; null when unclear. */
function storedExpressions(sql: string, column: string): string[] | null {
  const out: string[] = []
  const named = (name: string) => name.trim().replace(/"/g, '').split('.').pop()!.toLowerCase() === column
  const insert = /\bINSERT\s+INTO\s+[\w."]+(?:\s+AS\s+\w+)?\s*\(([^)]*)\)\s*/i.exec(sql)
  if (insert) {
    const index = insert[1].split(',').findIndex(named)
    let at = insert.index + insert[0].length
    const values = /^VALUES\s*/i.exec(sql.slice(at))
    if (index >= 0) {
      if (!values) return null
      at += values[0].length
      while (sql[at] === '(') {
        const tuple = splitTopLevel(sql.slice(at + 1))
        if (tuple[index] === undefined) return null
        out.push(tuple[index])
        let depth = 0
        for (; at < sql.length; at += 1) {
          if (sql[at] === '(') depth += 1
          else if (sql[at] === ')' && --depth === 0) break
        }
        at += 1 + (/^\s*,\s*(?=\()/.exec(sql.slice(at + 1))?.[0].length ?? sql.length)
      }
    }
  }
  for (const set of sql.matchAll(/\bSET\s+/gi)) {
    for (const assignment of setAssignments(sql, set.index! + set[0].length)) {
      const equals = assignment.indexOf('=')
      if (equals > 0 && named(assignment.slice(0, equals))) out.push(assignment.slice(equals + 1))
    }
  }
  return out.length ? out : null
}

/**
 * The expressions of the code whose values a write stores in `column`: the property of a Kysely row, or the parameters
 * of the SQL placeholders in that column's place. Null when it cannot be told (a spliced or stored statement, a
 * parameter list built elsewhere): the whole statement is followed then.
 */
function boundValues(write: ts.Node, column: string): ts.Expression[] | null {
  if (ts.isCallExpression(write) && (isValuesCall(write) || isHelperWrite(write))) {
    const row = write.arguments[isValuesCall(write) ? 0 : 1]
    if (!row || !ts.isObjectLiteralExpression(row)) return row ? [row] : null
    const found: ts.Expression[] = []
    for (const property of row.properties) {
      if (ts.isSpreadAssignment(property)) found.push(property.expression)
      else if (property.name && property.name.getText().replace(/['"]/g, '') === column) {
        if (ts.isPropertyAssignment(property)) found.push(property.initializer)
        else if (ts.isShorthandPropertyAssignment(property)) found.push(property.name)
        else return null
      }
    }
    return found.length ? found : null
  }
  const sql = sqlText(write)
  const call = write.parent
  if (sql === null || !call || !ts.isCallExpression(call)) return null
  const params = call.arguments[call.arguments.indexOf(write as ts.Expression) + 1]
  if (!params || !ts.isArrayLiteralExpression(params) || params.elements.some(ts.isSpreadElement)) return null
  const stored = storedExpressions(sql.replace(/\s+/g, ' '), column)
  if (!stored || stored.some(expression => expression.includes('$X'))) return null
  const numbers = stored.flatMap(expression => [...expression.matchAll(/\$(\d+)/g)].map(match => Number(match[1])))
  if (numbers.some(n => !params.elements[n - 1])) return null
  // No placeholder: the column takes a constant of the statement text, which the write's id already names.
  return [...new Set(numbers)].map(n => params.elements[n - 1])
}

/**
 * The variable a write that is not itself a whole statement lands in: `sets.push(`col = $1`)`, `const sql = …`,
 * `sql += …`. Null for SQL handed to a call as a whole.
 */
function sinkOf(write: ts.Node): ts.Identifier | null {
  const sql = sqlText(write)
  if (sql === null) return null
  const statement = statementOf(write)
  for (let at: ts.Node = write; at !== statement && at.parent; at = at.parent) {
    const parent = at.parent
    if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && MUTATORS.has(parent.expression.name.text)) {
      return baseName(parent.expression.expression)
    }
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return baseName(parent.left)
  }
  return null
}

/**
 * What flows into one write: the values it stores in the bound column (the statement that holds it, when they cannot be
 * told apart), the declaration of every local name they read, and every statement that changes one of those, followed
 * the same way; a fragment spliced into a statement elsewhere also
 * brings the statements that read where it was put. Names declared outside the top-level declaration holding the write
 * are followed as in any other closure (types, calls, functions), and so are local functions. A parameter is in the
 * slice with its type; what a caller passes is not, as for a `function` binding.
 */
function writeSlice(write: ts.Node, column: string, checker: ts.TypeChecker): ts.Node[] {
  let root: ts.Node = write
  while (root.parent && !ts.isSourceFile(root.parent)) root = root.parent
  const local = (node: ts.Node): boolean => node.getSourceFile() === root.getSourceFile() && node.pos >= root.pos && node.end <= root.end
  const mutations = mutationsIn(root, checker)
  const out = new Set<ts.Node>()
  const pending: ts.Node[] = []
  const flow = (node: ts.Node): void => { if (!out.has(node)) { out.add(node); pending.push(node) } }

  const isRepositoryClass = (name: ts.Identifier): boolean => (checker.getTypeAtLocation(name).getSymbol()?.declarations ?? [])
    .some(declaration => ts.isClassDeclaration(declaration) && !declaration.getSourceFile().isDeclarationFile)
  const values = boundValues(write, column)
  if (values) values.forEach(flow)
  else flow(statementOf(write))
  const sink = values ? null : sinkOf(write)
  if (sink) {
    const symbol = checker.getSymbolAtLocation(sink)
    const block = statementOf(write).parent
    if (block && ts.isBlock(block)) for (const sibling of block.statements) flow(sibling)
    const readers = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && isRead(node) && checker.getSymbolAtLocation(node) === symbol) flow(statementOf(node))
      ts.forEachChild(node, readers)
    }
    readers(root)
  }

  while (pending.length) {
    const statement = pending.pop()!
    const visit = (node: ts.Node): void => {
      // `service.method(…)`: the method is followed from the call itself, not everything the service's class holds.
      if (ts.isIdentifier(node) && isRead(node) && !(isReceiver(node) && isRepositoryClass(node))) {
        const symbol = ts.isShorthandPropertyAssignment(node.parent)
          ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node)
        for (const declaration of symbol?.declarations ?? []) {
          if (!local(declaration)) continue
          let at: ts.Node = declaration
          while (ts.isBindingElement(at) || ts.isObjectBindingPattern(at) || ts.isArrayBindingPattern(at)) at = at.parent
          if (ts.isVariableDeclaration(at)) {
            const isFunction = at.initializer && (ts.isArrowFunction(at.initializer) || ts.isFunctionExpression(at.initializer))
            if (isFunction) out.add(at.parent.parent)
            else flow(at.parent.parent)
          } else if (ts.isParameter(at)) {
            out.add(at)
            // The parameter of a callback holds what the call hands it: `items.forEach(item => …)`.
            const callback = at.parent
            if ((ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && ts.isCallExpression(callback.parent)
              && callback.parent.arguments.includes(callback)) {
              const receiver = callback.parent.expression
              if (ts.isPropertyAccessExpression(receiver)) visit(receiver.expression)
            }
          } else if (ts.isFunctionDeclaration(at)) out.add(at)
        }
        for (const changed of (symbol && mutations.get(symbol)) ?? []) flow(changed)
      }
      ts.forEachChild(node, visit)
    }
    visit(statement)
  }
  return [...out]
}

function topLevel(source: ts.SourceFile, name: string, kind: PayloadBinding['kind']): ts.Node | undefined {
  if (kind === 'method' || name.includes('.')) {
    // `Class.method`, or for a caller binding also `Interface.method` (a seam whose implementations are injected).
    const [owner, member] = name.split('.')
    for (const node of source.statements) {
      if (ts.isClassDeclaration(node) && node.name?.text === owner) {
        return node.members.find(m => (ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m)) && m.name.getText(source) === member)
      }
      if (ts.isInterfaceDeclaration(node) && node.name.text === owner) {
        return node.members.find(m => (ts.isMethodSignature(m) || ts.isPropertySignature(m)) && m.name.getText(source) === member)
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
  const listed: string[] = []
  for (const binding of bindings) {
    const name = binding.symbol ?? binding.type
    const source = program.getSourceFile(path.join(root, binding.file))
    if (!source || !name) return null
    if (binding.kind === 'write') {
      const writes = writeNodes(source, name, binding.write ?? '')
      if (writes.length === 0 || !binding.column) return null
      // Each write's own text is listed too, so a second identical write moves the digest even when it stores a constant.
      for (const write of writes) {
        listed.push(`${binding.file}#write ${siteText(write, source)}`)
        queue.push(...writeSlice(write, binding.column, checker))
      }
      continue
    }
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
  return [...seen.values(), ...listed].sort()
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
