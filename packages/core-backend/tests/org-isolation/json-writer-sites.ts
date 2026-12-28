/**
 * MO-S2b, acceptance item E11, closed world (attack round 4, 2026-12-16): the writer bound to a json row is only proof
 * if every place that writes the column is inside that writer's closure. Attack round 4 found two real SQL writers
 * (the after-sales approval bridge's INSERT into approval_instances, RecordWriteService.patchRecords' UPDATE of
 * meta_records.data) outside their rows' bindings: a reference field added there left the guard green.
 *
 * This finds every write of a json column whose row names a writer, in packages/core-backend/src (not
 * src/db/migrations: a migration runs once and is history) and — attack round 5 — in every plugin under plugins/ (their
 * own code, not node_modules or tests), in these shapes:
 *   - SQL text (a string or template literal, or a `+` chain): `INSERT INTO <table> [AS alias] (... <column> ...)` and
 *     `UPDATE <table> [alias] SET ... <column> = ...`; a SET whose assignments are spliced in (`SET ${clauses}`) counts
 *     every literal `<column> = …` of the enclosing function (attack round 5: ApprovalProductService.updateTemplate),
 *     and an INSERT whose column list is spliced in counts every bound column of its table. A constant that names a
 *     table or a column list is folded in; an INSERT with no column list (a copy of whole rows) counts every bound
 *     column. A `write` binding names one literal, not a `+` chain;
 *   - Kysely: `.insertInto('<table>') ... .values({ <column>: ... })` and `.updateTable('<table>') ... .set({ <column>: ... })`,
 *     the table name also behind a type assertion (`'data_sources' as never`, attack round 5); values handed over as a
 *     variable count for every bound json column of the table;
 *   - the integration plugin's db helper (final review of MO-H0): `insertOne` / `insertOneIfAbsent` / `upsertOne` /
 *     `insertMany` / `updateRow (<table>, <row>)`; a row whose keys cannot be read counts for every bound column of its
 *     table, and a table that cannot be read is reported on its own (`unread`).
 * A site is bound when one of its enclosing declarations (function, method, class, variable statement) is in the
 * closure of its row's writer (payload-digest.ts), so a change there changes the pinned digest, or when a `write`
 * binding of the row names it. The sites that are not
 * are named one by one, `<row key> | <file> | <enclosing function> | <id of the write>`; the guard compares them with the
 * known backlog (manifests/unbound-json-writers.ts), so a new unbound write turns it red and the backlog only shrinks.
 */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import type { PersistedReferenceEntry } from './manifests/types'
import {
  closureEntry, enclosingName, helperWriteName, isHelperWrite, payloadWriterClosure, setAssignments, siteText,
  sqlText, writeId, type PayloadBinding, type PayloadWriter,
} from './payload-digest'

export interface JsonWriterSite { key: string; file: string; fn: string; line: number; ancestors: string[]; text: string }

const SQL_INSERT = /INSERT INTO (?:public\.)?"?(\w+)"?(?: AS (?:"\w+"|\w+))? ?\(([^)]*)\)/gi
const SQL_UPDATE = /(?:^|[^\w])UPDATE (?:public\.)?"?(\w+)"?(?: (?:AS )?(?!SET\b)\w+)? SET /gi
const SQL_CONFLICT_UPDATE = /\bON CONFLICT\b.*?\bDO UPDATE SET /gi
// `INSERT INTO <table> SELECT …`, or `VALUES` with no column list: the rows carry every column.
const SQL_INSERT_ALL = /INSERT INTO (?:public\.)?"?(\w+)"?(?: AS \w+)? ?(?:\(\s*)?(?=(?:SELECT|VALUES|WITH|TABLE)\b)/gi

function ancestorsOf(root: string, node: ts.Node): string[] {
  const out: string[] = []
  for (let at: ts.Node | undefined = node; at; at = at.parent) {
    if (ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at) || ts.isClassDeclaration(at)
      || ts.isVariableStatement(at) || ts.isPropertyDeclaration(at)) out.push(closureEntry(root, at))
  }
  return out
}

/**
 * `const data = { … }` in the same function, handed to `.values(data)` / `.set(data)`: its keys, plus every
 * `data.key = …` there. A computed key (`data[k] = …`) makes it dynamic (every bound column counts).
 */
function localObject(id: ts.Identifier): { literal: ts.ObjectLiteralExpression; assigned: string[]; dynamic: boolean } | null {
  const scope = enclosingFunction(id)
  if (!scope) return null
  let literal: ts.ObjectLiteralExpression | null = null
  const assigned: string[] = []
  let dynamic = false
  const look = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === id.text && node.initializer) {
      let init: ts.Expression = node.initializer
      while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression
      if (ts.isObjectLiteralExpression(init)) literal = init
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const target = node.left
      if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) && target.expression.text === id.text) assigned.push(target.name.text)
      if (ts.isElementAccessExpression(target) && ts.isIdentifier(target.expression) && target.expression.text === id.text) {
        if (ts.isStringLiteralLike(target.argumentExpression)) assigned.push(target.argumentExpression.text)
        else dynamic = true
      }
    }
    ts.forEachChild(node, look)
  }
  look(scope)
  return literal ? { literal, assigned, dynamic } : null
}

/** Every write of a bound json column in the backend source (see the header for the shapes). */
const PLUGIN_SOURCE = /\.(?:c|m)?[jt]s$/
const NOT_PLUGIN_SOURCE = /\.(?:test|spec)\.|\.d\.ts$/
const NOT_PLUGIN_DIR = new Set(['node_modules', 'dist', 'build', 'coverage', 'test', 'tests', '__tests__'])

/** Every plugin's own source files (absolute paths). */
function pluginSources(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { if (!NOT_PLUGIN_DIR.has(entry.name)) walk(full) }
      else if (PLUGIN_SOURCE.test(entry.name) && !NOT_PLUGIN_SOURCE.test(entry.name)) out.push(full)
    }
  }
  const plugins = path.join(root, 'plugins')
  if (fs.existsSync(plugins)) walk(plugins)
  return out.sort()
}

const isPlus = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken

const plusOperands = (node: ts.Expression): ts.Expression[] =>
  isPlus(node) ? [...plusOperands(node.left), ...plusOperands(node.right)] : [node]

const unwrapped = (node: ts.Expression): ts.Expression => {
  let at = node
  while (ts.isAsExpression(at) || ts.isTypeAssertionExpression(at) || ts.isParenthesizedExpression(at)
    || ts.isSatisfiesExpression(at) || ts.isNonNullExpression(at)) at = at.expression
  return at
}

/** What a `const` of this file, or the one a name is imported from, is initialized with. */
function constantInitializer(node: ts.Identifier, checker: ts.TypeChecker | undefined): ts.Expression | null {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (!ts.isBlock(at) && !ts.isSourceFile(at) && !ts.isModuleBlock(at)) continue
    for (const statement of at.statements) {
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue
      const found = statement.declarationList.declarations.find(d => ts.isIdentifier(d.name) && d.name.text === node.text)
      if (found) return found.initializer ?? null
    }
  }
  let symbol = checker?.getSymbolAtLocation(node)
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker!.getAliasedSymbol(symbol)
  const declared = symbol?.valueDeclaration
  return declared && ts.isVariableDeclaration(declared) && ts.getCombinedNodeFlags(declared) & ts.NodeFlags.Const
    ? declared.initializer ?? null : null
}

/**
 * The string an expression stands for: a literal, or a constant of this repository, also one that is itself put
 * together from constants; null when any part of it cannot be read.
 */
function constantString(node: ts.Expression, checker: ts.TypeChecker | undefined, depth = 0): string | null {
  if (depth > 6) return null
  const at = unwrapped(node)
  if (ts.isStringLiteralLike(at)) return at.text
  const read = (part: ts.Expression) => constantString(part, checker, depth + 1)
  if (isPlus(at)) {
    const parts = plusOperands(at).map(read)
    return parts.some(part => part === null) ? null : parts.join('')
  }
  if (ts.isTemplateExpression(at)) {
    const parts = at.templateSpans.map(span => read(span.expression))
    return parts.some(part => part === null) ? null
      : at.head.text + at.templateSpans.map((span, i) => parts[i] + span.literal.text).join('')
  }
  if (!ts.isIdentifier(at) && !ts.isPropertyAccessExpression(at)) return null
  const initializer = ts.isIdentifier(at) ? constantInitializer(at, checker) : null
  if (initializer) return constantString(initializer, checker, depth + 1)
  const type = checker?.getTypeAtLocation(at)
  return type?.isStringLiteral() ? type.value : null
}

/** A plugin source file by its absolute path, among the files given. */
type ReadSource = (file: string) => ts.SourceFile | undefined

/** What a name stands for, as far as the syntax says: an expression, or (a source file) everything that file exports. */
type SyntaxValue = ts.Expression | ts.SourceFile

/** The file a relative specifier names, seen from the file of `at`. */
function moduleAt(at: ts.Node, specifier: string, read: ReadSource): ts.SourceFile | null {
  if (!specifier.startsWith('.')) return null
  const from = path.resolve(path.dirname(at.getSourceFile().fileName), specifier)
  const endings = ['', '.cjs', '.js', '.mjs', '.ts', '/index.cjs', '/index.js', '/index.ts']
  return endings.map(ending => read(from + ending)).find(Boolean) ?? null
}

/**
 * What an expression of a plugin file is initialized with, read from the syntax alone: a `const`, a destructured or
 * imported name, a property of an object (also behind `Object.freeze`), and what a relative module exports. A plugin
 * file that no row binds has no types in the program, and the helper's table names are mostly constants of another file.
 */
function syntaxValue(node: ts.Expression, read: ReadSource, depth = 0): SyntaxValue | null {
  if (depth > 8) return null
  let at = unwrapped(node)
  if (ts.isCallExpression(at) && ts.isPropertyAccessExpression(at.expression) && at.expression.name.text === 'freeze' && at.arguments[0]) {
    at = unwrapped(at.arguments[0])
  }
  if (ts.isStringLiteralLike(at) || ts.isObjectLiteralExpression(at)) return at
  if (ts.isCallExpression(at)) {
    const [first] = at.arguments
    return ts.isIdentifier(at.expression) && at.expression.text === 'require' && first && ts.isStringLiteralLike(first)
      ? moduleAt(at, first.text, read) : null
  }
  if (ts.isPropertyAccessExpression(at)) {
    const base = syntaxValue(at.expression, read, depth + 1)
    return base && memberValue(base, at.name.text, read, depth + 1)
  }
  if (!ts.isIdentifier(at)) return null
  for (let scope: ts.Node | undefined = at.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue
    for (const statement of scope.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier)) {
        const clause = statement.importClause
        const module = () => moduleAt(statement, (statement.moduleSpecifier as ts.StringLiteral).text, read)
        if (clause?.name?.text === at.text) return module()
        const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings)
          ? clause.namedBindings.elements.find(one => one.name.text === at.text) : undefined
        if (named) {
          const from = module()
          return from && memberValue(from, (named.propertyName ?? named.name).text, read, depth + 1)
        }
      }
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (!initializer) continue
        if (ts.isIdentifier(name)) { if (name.text === at.text) return syntaxValue(initializer, read, depth + 1) }
        if (!ts.isObjectBindingPattern(name)) continue
        const element = name.elements.find(one => ts.isIdentifier(one.name) && one.name.text === at.text)
        if (!element) continue
        const key = element.propertyName ?? element.name
        const base = syntaxValue(initializer, read, depth + 1)
        return base && ts.isIdentifier(key) ? memberValue(base, key.text, read, depth + 1) : null
      }
    }
  }
  return null
}

/** The property `name` of an object literal, or what a file exports under `name`. */
function memberValue(base: SyntaxValue, name: string, read: ReadSource, depth: number): SyntaxValue | null {
  if (depth > 8) return null
  if (!ts.isSourceFile(base)) {
    if (!ts.isObjectLiteralExpression(base)) return null
    for (const property of [...base.properties].reverse()) {
      if (ts.isSpreadAssignment(property)) {
        const spread = syntaxValue(property.expression, read, depth + 1)
        const found = spread && memberValue(spread, name, read, depth + 1)
        if (found) return found
      } else if (propertyKey(property.name) === name) {
        if (ts.isPropertyAssignment(property)) return syntaxValue(property.initializer, read, depth + 1)
        return ts.isShorthandPropertyAssignment(property) ? syntaxValue(property.name, read, depth + 1) : null
      }
    }
    return null
  }
  for (const statement of base.statements) {
    if (ts.isVariableStatement(statement) && statement.modifiers?.some(one => one.kind === ts.SyntaxKind.ExportKeyword)) {
      const declared = statement.declarationList.declarations.find(one => ts.isIdentifier(one.name) && one.name.text === name)
      if (declared?.initializer) return syntaxValue(declared.initializer, read, depth + 1)
    }
    if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression)
      || statement.expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue
    const target = statement.expression.left.getText(base)
    if (target === 'module.exports') {
      const all = syntaxValue(statement.expression.right, read, depth + 1)
      return all && memberValue(all, name, read, depth + 1)
    }
    if (target === `exports.${name}` || target === `module.exports.${name}`) return syntaxValue(statement.expression.right, read, depth + 1)
  }
  return null
}

/** The name a property is written under, when it is not computed. */
const propertyKey = (name: ts.PropertyName): string | null =>
  ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : null

/** Whether `name` is given another value, or merged into, somewhere in its function. */
function replaced(name: ts.Identifier): boolean {
  const scope = enclosingFunction(name)
  if (!scope) return true
  let found = false
  const look = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)
      && node.left.text === name.text) found = true
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'assign'
      && node.arguments[0] && ts.isIdentifier(node.arguments[0]) && node.arguments[0].text === name.text) found = true
    ts.forEachChild(node, look)
  }
  look(scope)
  return found
}

/** The keys the row of a helper write can carry; null when they cannot all be read. */
function rowKeys(row: ts.Expression, depth = 0): Set<string> | null {
  if (depth > 6) return null
  const at = unwrapped(row)
  const union = (parts: Array<Set<string> | null>): Set<string> | null =>
    parts.some(part => part === null) ? null : new Set(parts.flatMap(part => [...part!]))
  if (ts.isConditionalExpression(at)) return union([rowKeys(at.whenTrue, depth + 1), rowKeys(at.whenFalse, depth + 1)])
  if (ts.isArrayLiteralExpression(at)) return union(at.elements.map(element => rowKeys(element, depth + 1)))
  if (ts.isObjectLiteralExpression(at)) {
    return union(at.properties.map(property => {
      if (ts.isSpreadAssignment(property)) return rowKeys(property.expression, depth + 1)
      const key = property.name ? propertyKey(property.name) : null
      return key === null ? null : new Set([key])
    }))
  }
  if (!ts.isIdentifier(at) || replaced(at)) return null
  const local = localObject(at)
  if (!local || local.dynamic) return null
  return union([rowKeys(local.literal, depth + 1), new Set(local.assigned)])
}

/**
 * A helper that only passes another helper write on (`async insertOne(table, row) { return db.insertOne(table, row) }`):
 * the table and the row are its caller's, whose own call is a site. It may add columns, none of them a bound one.
 */
function forwards(call: ts.CallExpression, bound: ReadonlySet<string>): boolean {
  const table = unwrapped(call.arguments[0])
  let scope = enclosingFunction(call)
  while (scope && !((ts.isMethodDeclaration(scope) || ts.isFunctionDeclaration(scope)) && scope.name
    && ts.isIdentifier(scope.name) && helperWriteName(scope.name.text))) scope = enclosingFunction(scope)
  if (!scope || !ts.isFunctionLike(scope) || !ts.isIdentifier(table)) return false
  const [tableName, rowName] = scope.parameters.map(parameter => (ts.isIdentifier(parameter.name) ? parameter.name.text : ''))
  if (table.text !== tableName) return false
  const passed = (node: ts.Expression): boolean => {
    const at = unwrapped(node)
    if (ts.isIdentifier(at)) return at.text === rowName
    if (ts.isConditionalExpression(at)) return passed(at.whenTrue) && passed(at.whenFalse)
    if (!ts.isObjectLiteralExpression(at)) return false
    return at.properties.every(property => {
      if (ts.isSpreadAssignment(property)) return passed(property.expression)
      const key = property.name ? propertyKey(property.name) : null
      return key !== null && !bound.has(key)
    })
  }
  return passed(call.arguments[1])
}

/**
 * The text a string, template or `+` chain writes, constants folded in and `$X` where a part cannot be read; null for
 * anything else. `rest` are the parts read on their own: they can hold statements too.
 */
function foldedSql(node: ts.Node, checker: ts.TypeChecker | undefined): { text: string; rest: ts.Node[] } | null {
  const rest: ts.Node[] = []
  const hole = (expression: ts.Expression): string => {
    const constant = constantString(expression, checker)
    if (constant !== null) return constant
    rest.push(expression)
    return ' $X '
  }
  const part = (expression: ts.Expression): string => {
    if (ts.isStringLiteralLike(expression)) return expression.text
    if (ts.isTemplateExpression(expression)) {
      return expression.head.text + expression.templateSpans.map(span => hole(span.expression) + span.literal.text).join('')
    }
    return ts.isParenthesizedExpression(expression) ? part(expression.expression) : hole(expression)
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
    return { text: part(node), rest }
  }
  if (!isPlus(node)) return null
  const operands = plusOperands(node)
  // A sum of numbers is not a statement: one operand has to be a string, or stand for one.
  if (!operands.some(operand => ts.isTemplateExpression(operand) || constantString(operand, checker) !== null)) return null
  return { text: operands.map(part).join(''), rest }
}

/** A table name behind `as …`, `<…>`, `satisfies …`, `!` or parentheses. */
function tableLiteral(node: ts.Expression | undefined, checker: ts.TypeChecker | undefined): string | null {
  let at: ts.Expression | undefined = node
  while (at && (ts.isAsExpression(at) || ts.isTypeAssertionExpression(at) || ts.isParenthesizedExpression(at)
    || ts.isSatisfiesExpression(at) || ts.isNonNullExpression(at))) at = at.expression
  return at ? constantString(at, checker)?.split(' ')[0] ?? null : null
}

function enclosingFunction(node: ts.Node): ts.Node | undefined {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isFunctionLike(at) && !ts.isFunctionTypeNode(at)) return at
  }
  return undefined
}

/** Every write of a bound json column in the backend source and the plugins (see the header for the shapes). `unread`
 *  collects the helper writes whose table cannot be read: `<file> | <enclosing function> | <id of the write>`. */
export function jsonWriterSites(root: string, rows: Readonly<Record<string, PersistedReferenceEntry>>, program: ts.Program, unread: string[] = []): JsonWriterSite[] {
  const checker = program.getTypeChecker() // binds every file: parent pointers for the enclosing declarations
  const columns = new Map<string, Set<string>>()
  for (const [key, row] of Object.entries(rows)) {
    if (!row.writer) continue
    const [table, column] = key.split('.')
    if (!columns.has(table)) columns.set(table, new Set())
    columns.get(table)!.add(column)
  }
  const src = path.join(root, 'packages/core-backend/src') + path.sep
  const migrations = path.join(src, 'db/migrations') + path.sep
  const sources: ts.SourceFile[] = []
  for (const source of program.getSourceFiles()) {
    const fileName = path.resolve(source.fileName)
    if (!fileName.startsWith(src) || fileName.startsWith(migrations) || source.isDeclarationFile) continue
    sources.push(source)
  }
  const pluginFiles = new Map<string, ts.SourceFile>()
  for (const fileName of pluginSources(root)) {
    // A plugin file the program holds (a bound writer) is read from it, so its declarations print as in the closures.
    const held = program.getSourceFile(fileName)
    const kind = /\.ts$/.test(fileName) ? ts.ScriptKind.TS : ts.ScriptKind.JS
    const source = held ?? ts.createSourceFile(fileName, fs.readFileSync(fileName, 'utf8'), ts.ScriptTarget.ES2022, true, kind)
    pluginFiles.set(path.resolve(fileName), source)
    sources.push(source)
  }
  const inPlugins = new Set(pluginFiles.values())
  const readPlugin: ReadSource = file => pluginFiles.get(file)
  const boundColumns = new Set([...columns.values()].flatMap(set => [...set]))
  const sites: JsonWriterSite[] = []
  for (const source of sources) {
    // Repository-relative with `/` on every OS, as payload-digest.ts and manifests/unbound-json-writers.ts write it.
    const file = path.relative(root, path.resolve(source.fileName)).split(path.sep).join('/')
    const add = (table: string, column: string, node: ts.Node) => sites.push({
      key: `${table}.${column}`, file, fn: enclosingName(node, source),
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, ancestors: ancestorsOf(root, node),
      text: siteText(node, source),
    })
    // `UPDATE t SET ${clauses}`: the assignments are literals elsewhere in the same function.
    const splicedAssignments = (table: string, bound: Set<string>, at: ts.Node) => {
      const scope = enclosingFunction(at) ?? source
      const look = (node: ts.Node): void => {
        const text = sqlText(node)
        if (text) for (const column of bound) if (new RegExp(`^\\s*"?${column}"?\\s*=`).test(text)) add(table, column, node)
        ts.forEachChild(node, look)
      }
      look(scope)
    }
    const inPlugin = inPlugins.has(source)
    // A plugin file the program does not hold has no types: its constants are read from the syntax.
    const types = program.getSourceFile(source.fileName) ? checker : undefined
    const visit = (node: ts.Node): void => {
      const folded = foldedSql(node, types)
      if (folded) {
        const sql = folded.text.replace(/\s+/g, ' ')
        for (const m of sql.matchAll(SQL_INSERT)) {
          const bound = columns.get(m[1].toLowerCase())
          // A parenthesized query is no column list: it is counted below, as a copy of whole rows.
          if (!bound || /^\s*(?:SELECT|WITH)\b/i.test(m[2])) continue
          const listed = m[2].split(',').map(c => c.trim().replace(/"/g, ''))
          // A spliced column list can hold any column of the table.
          const spliced = listed.some(c => c.includes('$X'))
          for (const column of bound) if (spliced || listed.includes(column)) add(m[1].toLowerCase(), column, node)
        }
        for (const m of sql.matchAll(SQL_INSERT_ALL)) for (const column of columns.get(m[1].toLowerCase()) ?? []) add(m[1].toLowerCase(), column, node)
        const assigns = (table: string, from: number) => {
          const bound = columns.get(table)
          if (!bound) return
          const assignments = setAssignments(sql, from)
          if (/^\$X/.test(assignments[0])) { splicedAssignments(table, bound, node); return }
          // `column = …`, or `(a, b) = (…)`.
          const named = new Set(assignments.flatMap(assignment => assignment.slice(0, assignment.indexOf('=') + 1)
            .replace(/[()"=]/g, ' ').split(',').map(name => name.trim().toLowerCase())))
          for (const column of bound) if (named.has(column)) add(table, column, node)
        }
        for (const m of sql.matchAll(SQL_UPDATE)) assigns(m[1].toLowerCase(), m.index! + m[0].length)
        // `ON CONFLICT … DO UPDATE SET` writes the table of the insert it belongs to.
        for (const m of sql.matchAll(SQL_CONFLICT_UPDATE)) {
          const into = [...sql.slice(0, m.index).matchAll(/INSERT INTO (?:public\.)?"?(\w+)"?/gi)].pop()
          if (into) assigns(into[1].toLowerCase(), m.index! + m[0].length)
        }
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && (node.expression.name.text === 'values' || node.expression.name.text === 'set')) {
        let inner: ts.Expression = node.expression.expression
        let table: string | null = null
        while (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression)) {
          const name = inner.expression.name.text
          if (name === 'insertInto' || name === 'updateTable') { table = tableLiteral(inner.arguments[0], types); break }
          inner = inner.expression.expression
        }
        const bound = table ? columns.get(table) : undefined
        let value: ts.Expression | undefined = node.arguments[0]
        while (value && (ts.isAsExpression(value) || ts.isTypeAssertionExpression(value) || ts.isParenthesizedExpression(value)
          || ts.isSatisfiesExpression(value))) value = value.expression
        if (table && bound && value) {
          const local = ts.isIdentifier(value) ? localObject(value) : null
          const objects = local ? [local.literal] : ts.isObjectLiteralExpression(value) ? [value]
            : ts.isArrayLiteralExpression(value) ? value.elements.filter(ts.isObjectLiteralExpression) : []
          const names = new Set(objects.flatMap(o => o.properties.map(p => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : '')))
          for (const name of local?.assigned ?? []) names.add(name)
          const spread = objects.some(o => o.properties.some(p => ts.isSpreadAssignment(p))) || !!local?.dynamic
          for (const column of bound) if (objects.length === 0 || spread || names.has(column)) add(table, column, node)
        }
      }
      if (inPlugin && isHelperWrite(node)) {
        const value = syntaxValue(node.arguments[0], readPlugin)
        const table = tableLiteral(node.arguments[0], types)
          ?? (value && !ts.isSourceFile(value) && ts.isStringLiteralLike(value) ? value.text : null)
        if (table === null) {
          if (!forwards(node, boundColumns)) unread.push(`${file} | ${enclosingName(node, source)} | ${writeId(siteText(node, source))}`)
        } else {
          const bound = columns.get(table.toLowerCase())
          const keys = bound ? rowKeys(node.arguments[1]) : null
          for (const column of bound ?? []) if (keys === null || keys.has(column)) add(table.toLowerCase(), column, node)
        }
      }
      // The literals of a folded `+` chain are not statements of their own.
      if (folded && isPlus(node)) folded.rest.forEach(visit)
      else ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return sites
}

/**
 * The sites outside their row's writer closure, one entry per write (final review: one entry per function hid a second
 * write in the same function): `<row key> | <file> | <enclosing function> | <id>`, sorted. The id is the first 8 hex
 * digits of the SHA-256 of the write's text (siteText), so it does not move with the lines around it; identical writes
 * in one function are told apart by order (`~2`, `~3`). A new write anywhere, also a second one beside a listed one, is a
 * new entry; a changed write is a new id (its row's refs are re-read), a removed one leaves the list.
 */
export function unboundJsonWriterSites(root: string, rows: Readonly<Record<string, PersistedReferenceEntry>>, program: ts.Program): string[] {
  return unboundJsonWriterSiteList(root, rows, program).map(site => site.id)
}

/** The same sites with where they are (for reports and for checking an id against the source). */
export function unboundJsonWriterSiteList(root: string, rows: Readonly<Record<string, PersistedReferenceEntry>>, program: ts.Program): Array<JsonWriterSite & { id: string }> {
  const closures = new Map<string, Set<string>>()
  const closureOf = (key: string) => {
    if (!closures.has(key)) closures.set(key, new Set(payloadWriterClosure(root, rows[key].writer as PayloadWriter, program) ?? []))
    return closures.get(key)!
  }
  // A `write` binding holds exactly the writes it names; every other kind holds the writes inside its closure.
  const named = (site: JsonWriterSite) => ([] as PayloadBinding[]).concat(rows[site.key].writer ?? [])
    .some(b => b.kind === 'write' && b.file === site.file && b.symbol === site.fn && b.write === writeId(site.text)
      && b.column === site.key.split('.')[1])
  const unbound = jsonWriterSites(root, rows, program)
    .filter(site => !named(site) && !site.ancestors.some(entry => closureOf(site.key).has(entry)))
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.key.localeCompare(b.key))
  const seen = new Map<string, number>()
  const out: Array<JsonWriterSite & { id: string }> = []
  for (const site of unbound) {
    const base = `${site.key} | ${site.file} | ${site.fn} | ${writeId(site.text)}`
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    out.push({ ...site, id: n === 1 ? base : `${base}~${n}` })
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}
