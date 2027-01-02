/**
 * MO-H0, insert census: every place that inserts a row into an organization-owned table, read from the syntax tree.
 *
 * The census scope is the full potential content of `org_scoped_tables`: every table the MO-S2b table classes mark
 * O-direct or O-parent. Later slices register rows there one by one; their writers are named here before that.
 *
 * Read: packages/core-backend/src (not src/db/migrations: a migration runs once and is history), packages/core-backend
 * core and plugins, and every plugin under plugins/ (their own code, not node_modules or tests). Shapes:
 *   - SQL text: a string or template literal, or a `+` chain, holding `INSERT INTO <table>`; a substituted table or
 *     column list that is a constant of this repository (also `TABLES.key` and a schema qualifier around one) is folded;
 *   - Kysely: `insertInto` / `replaceInto` / `mergeInto`, the table also behind a type assertion, values handed over as
 *     a local variable or mapped rows;
 *   - the structured helpers of the integration plugin, `insertOne` / `insertMany` / `upsertOne` /
 *     `insertOneIfAbsent`, called with the table as their first argument;
 *   - any other call handed an organization-owned table's name as its first argument, unless the method is one known
 *     not to insert (`NOT_INSERTS`): another query builder, or a helper the census was not taught.
 * A target that cannot be read is a site of table `?`: it is listed and registered like any other.
 *
 * A site's organization source is read from the statement when the column list names the table's organization column
 * (O-direct), or its parent key or an organization column of its own (O-parent); a table whose organization column does
 * not exist yet is read as pending. Everything else is written by hand in manifests/insert-sites.ts. A site is named by
 * table, file, enclosing declaration and a digest of the statement, never by line number.
 *
 * Only the column list is read: a column that is listed and handed an empty variable at run time counts as given. Inserts
 * made by database functions are in the migrations and are not read here, nor are the script trees.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { blankSqlComments, calledMethod, listFiles, SOURCE_EXTENSIONS } from '../helpers/authorization-input-scan'
import type { TableClassEntry } from './manifests/types'

const BACKEND = 'packages/core-backend'
export const CENSUS_ROOTS = [`${BACKEND}/src`, `${BACKEND}/core`, `${BACKEND}/plugins`, 'plugins']
export const CENSUS_EXCLUDED = [`${BACKEND}/src/db/migrations`]
/** Where a table can be registered into `org_scoped_tables`. */
export const REGISTRATION_ROOTS = [`${BACKEND}/src/db/migrations`, `${BACKEND}/migrations`, 'plugins']

export const HELPER_METHODS: ReadonlySet<string> = new Set(['insertOne', 'insertMany', 'upsertOne', 'insertOneIfAbsent'])
const BUILDER_METHODS: ReadonlySet<string> = new Set(['insertInto', 'replaceInto', 'mergeInto'])
/** Methods that take a table's name, or a word that is also one, and insert nothing: reads, joins, updates, deletes. */
export const NOT_INSERTS: ReadonlySet<string> = new Set([
  'select', 'selectFrom', 'selectOne', 'selectOneForUpdate', 'selectOneForKeyShare', 'selectUnmatched', 'countRows',
  'probeTableReadable', 'innerJoin', 'leftJoin', 'rightJoin', 'fullJoin', 'updateTable', 'updateRow', 'deleteFrom',
  'deleteRows', 'includes', 'rbacGuard',
])
/** Helpers of one file, under names too common to pass everywhere: they read, or build a condition or a description. */
export const NOT_INSERTS_IN: Readonly<Record<string, readonly string[]>> = {
  [`${BACKEND}/src/org/hard-rule-scanner.ts`]: ['org', 'orgless', 'type'],
  [`${BACKEND}/src/rbac/authorization-input-writers.ts`]: ['st'],
  [`${BACKEND}/src/multitable/stock-preparation-manual-row-parent-options.ts`]: ['manualRowParentOptionsSql'],
  [`${BACKEND}/src/routes/admin-users.ts`]: ['inviteAccountOnboardedSql'],
  [`${BACKEND}/src/services/ApprovalBridgeService.ts`]: ['handoffApprovalOrgCondition', 'attendanceRequestPartyExclusionCondition'],
  'plugins/plugin-integration-core/lib/stock-preparation-continuation-store.cjs': ['count', 'read', 'readScoped'],
  'plugins/plugin-integration-core/lib/stock-preparation-project-delete-sheets.cjs': ['read'],
}
/** The table a literal names, alone (a schema or an alias around it aside), so that `sync.users` names none. */
const BARE_TABLE = /^(?:public\.)?"?([a-z0-9_]+)"?(?:\s+as\s+\w+)?$/i
/** Calls that only quote or schema-qualify their last argument. */
const QUALIFIERS: ReadonlySet<string> = new Set(['qualify', 'qualified', 'quoteIdent', 'quoteIdentifier', 'sql.table', 'sql.id', 'sql.ref'])

export const PENDING_COLUMN = '(to add)'
/** The unreadable part of a statement. */
export const HOLE = '\u0000'

export interface InsertSite {
  /** `<table> | <file> | <enclosing declaration> | <digest>`, `~2`… for identical statements in one declaration. */
  id: string
  /** An in-scope table, or `?` when the target cannot be read. */
  table: string
  file: string
  line: number
  fn: string
  form: 'sql' | 'kysely' | 'helper' | 'call'
  /** Columns the statement gives a value, as far as they can be read. */
  columns: string[]
  /** The organization source read from the statement, or null: then the manifest says it by hand. */
  auto: string | null
  /** The statement, whitespace collapsed (for reports). */
  text: string
}

export type TableClasses = Readonly<Record<string, TableClassEntry>>
/** File contents that replace or add to what is on disk, by repository-relative path (the guard's negative controls). */
export type Overrides = Readonly<Record<string, string>>

export function censusScope(classes: TableClasses): Set<string> {
  return new Set(Object.entries(classes).filter(([, row]) => row.class === 'O-direct' || row.class === 'O-parent').map(([table]) => table))
}

/** `column:org_id`, `parent:sheet_id`, `pending-column`, or null. */
export function readSource(row: TableClassEntry, columns: ReadonlySet<string>): string | null {
  // Such a row belongs somewhere else for some column values, so the column list alone does not say whose it is.
  if (row.variants) return null
  if (row.class === 'O-direct') {
    const column = row.orgColumn ?? ''
    if (column.endsWith(PENDING_COLUMN)) return columns.has(column.split(' ')[0]) ? null : 'pending-column'
    return columns.has(column) ? `column:${column}` : null
  }
  const keys = (row.parent ?? '').split(' -> ')[0].split(',')
  if (keys.every(key => columns.has(key))) return `parent:${keys.join(',')}`
  const own = ['org_id', 'tenant_id'].find(column => columns.has(column))
  return own ? `column:${own}` : null
}

const printer = ts.createPrinter({ removeComments: true })
const collapse = (text: string) => text.replace(/\s+/g, ' ').trim()

export function unwrap(node: ts.Expression): ts.Expression {
  let at = node
  while (ts.isAsExpression(at) || ts.isTypeAssertionExpression(at) || ts.isParenthesizedExpression(at)
    || ts.isSatisfiesExpression(at) || ts.isNonNullExpression(at)) at = at.expression
  return at
}

export const isPlus = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken

export function plusOperands(node: ts.Expression): ts.Expression[] {
  return isPlus(node) ? [...plusOperands(node.left), ...plusOperands(node.right)] : [node]
}

const propertyKey = (name: ts.PropertyName | undefined): string | null =>
  name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) ? name.text : null

/* ───────────────────────────── names ───────────────────────────── */

type Binding =
  | { kind: 'value'; value: ts.Expression; declaration: ts.VariableDeclaration }
  | { kind: 'import'; specifier: string; name: string | null }
  /** The variable of `for (const x of list)`. */
  | { kind: 'each'; list: ts.Expression }
  | { kind: 'opaque' }

function requiredModule(node: ts.Expression): string | null {
  const at = unwrap(node)
  if (ts.isCallExpression(at) && ts.isIdentifier(at.expression) && at.expression.text === 'require'
    && at.arguments.length === 1 && ts.isStringLiteralLike(at.arguments[0])) return at.arguments[0].text
  return null
}

const bindsName = (name: ts.BindingName, wanted: string): boolean =>
  ts.isIdentifier(name) ? name.text === wanted
    : name.elements.some(element => ts.isBindingElement(element) && bindsName(element.name, wanted))

function defaultImport(statements: ts.NodeArray<ts.Statement>, name: string): string | null {
  for (const statement of statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)
      && statement.importClause?.name?.text === name) return statement.moduleSpecifier.text
  }
  return null
}

function bindingIn(statements: ts.NodeArray<ts.Statement>, name: string): Binding | null {
  for (const statement of statements) {
    if (ts.isVariableStatement(statement)) {
      const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
      for (const declaration of statement.declarationList.declarations) {
        if (!bindsName(declaration.name, name)) continue
        const init = declaration.initializer
        const required = init ? requiredModule(init) : null
        if (required && ts.isIdentifier(declaration.name)) return { kind: 'import', specifier: required, name: null }
        if (required && ts.isObjectBindingPattern(declaration.name)) {
          const element = declaration.name.elements.find(e => ts.isIdentifier(e.name) && e.name.text === name)
          if (element) return { kind: 'import', specifier: required, name: propertyKey(element.propertyName) ?? name }
        }
        if (init && ts.isIdentifier(init) && ts.isObjectBindingPattern(declaration.name)) {
          const whole = defaultImport(statements, init.text)
          const element = declaration.name.elements.find(e => ts.isIdentifier(e.name) && e.name.text === name)
          if (whole && element) return { kind: 'import', specifier: whole, name: propertyKey(element.propertyName) ?? name }
        }
        return isConst && ts.isIdentifier(declaration.name) && init ? { kind: 'value', value: init, declaration } : { kind: 'opaque' }
      }
    } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === name) {
      return { kind: 'opaque' }
    } else if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const clause = statement.importClause
      const named = clause?.namedBindings
      const specifier = statement.moduleSpecifier.text
      if (clause?.name?.text === name) return { kind: 'import', specifier, name: null }
      if (named && ts.isNamespaceImport(named) && named.name.text === name) return { kind: 'import', specifier, name: null }
      if (named && ts.isNamedImports(named)) {
        const element = named.elements.find(e => e.name.text === name)
        if (element) return { kind: 'import', specifier, name: (element.propertyName ?? element.name).text }
      }
    }
  }
  return null
}

/** What `name` refers to at `from`: the innermost declaration wins, a parameter or a `let` is opaque. */
function bindingOf(name: string, from: ts.Node): Binding {
  for (let at: ts.Node | undefined = from; at; at = at.parent) {
    if (ts.isFunctionLike(at) && at.parameters?.some(p => bindsName(p.name, name))) return { kind: 'opaque' }
    if ((ts.isForStatement(at) || ts.isForOfStatement(at) || ts.isForInStatement(at)) && at.initializer
      && ts.isVariableDeclarationList(at.initializer) && at.initializer.declarations.some(d => bindsName(d.name, name))) {
      return ts.isForOfStatement(at) && at.initializer.declarations.every(d => ts.isIdentifier(d.name))
        ? { kind: 'each', list: at.expression } : { kind: 'opaque' }
    }
    if (ts.isBlock(at) || ts.isSourceFile(at) || ts.isModuleBlock(at) || ts.isCaseClause(at) || ts.isDefaultClause(at)) {
      const found = bindingIn(at.statements, name)
      if (found) return found
    }
  }
  return { kind: 'opaque' }
}

export class Sources {
  private readonly parsed = new Map<string, ts.SourceFile | null>()
  constructor(readonly root: string, readonly overrides: Overrides) {}

  text(file: string): string | null {
    if (file in this.overrides) return this.overrides[file]
    const full = path.join(this.root, file)
    return fs.existsSync(full) && fs.statSync(full).isFile() ? fs.readFileSync(full, 'utf8') : null
  }

  parse(file: string): ts.SourceFile | null {
    if (!this.parsed.has(file)) {
      const text = this.text(file)
      const kind = /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS
      this.parsed.set(file, text === null ? null : ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind))
    }
    return this.parsed.get(file)!
  }

  module(from: string, specifier: string): ts.SourceFile | null {
    if (!specifier.startsWith('.')) return null
    const base = path.posix.join(path.posix.dirname(from), specifier)
    const stem = base.replace(/\.[cm]?js$/, '')
    for (const candidate of [base, ...['.ts', '.cjs', '.mjs', '.js', '/index.ts', '/index.cjs', '/index.js'].map(end => stem + end)]) {
      if (SOURCE_EXTENSIONS.has(path.posix.extname(candidate)) && this.text(candidate) !== null) return this.parse(candidate)
    }
    return null
  }

  /** The value of the top-level constant `name` of a module, through its re-exports. */
  exported(source: ts.SourceFile, name: string, seen: Set<string> = new Set()): ts.Expression | null {
    if (seen.has(source.fileName)) return null
    seen.add(source.fileName)
    const own = bindingIn(source.statements, name)
    if (own?.kind === 'value') return own.value
    if (own?.kind === 'import' && own.name) {
      const next = this.module(source.fileName, own.specifier)
      return next ? this.exported(next, own.name, seen) : null
    }
    for (const statement of source.statements) {
      if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue
      const clause = statement.exportClause
      const element = clause && ts.isNamedExports(clause) ? clause.elements.find(e => e.name.text === name) : undefined
      if (clause && !element) continue
      const next = this.module(source.fileName, statement.moduleSpecifier.text)
      const found = next ? this.exported(next, (element?.propertyName ?? element?.name)?.text ?? name, seen) : null
      if (found) return found
    }
    return null
  }

  /** The expression a constant name or `OBJECT.key` stands for. */
  definition(node: ts.Expression, depth = 0): ts.Expression | null {
    if (depth > 6) return null
    const at = unwrap(node)
    if (ts.isIdentifier(at)) {
      const binding = bindingOf(at.text, at)
      if (binding.kind === 'value') return this.definition(binding.value, depth + 1) ?? binding.value
      if (binding.kind === 'import' && binding.name) {
        const module = this.module(at.getSourceFile().fileName, binding.specifier)
        const value = module ? this.exported(module, binding.name) : null
        return value ? this.definition(value, depth + 1) ?? value : null
      }
      return null
    }
    if (ts.isPropertyAccessExpression(at) && ts.isIdentifier(at.expression)) {
      const binding = bindingOf(at.expression.text, at)
      if (binding.kind === 'import' && !binding.name) {
        const module = this.module(at.getSourceFile().fileName, binding.specifier)
        const value = module ? this.exported(module, at.name.text) : null
        return value ? this.definition(value, depth + 1) ?? value : null
      }
    }
    if (ts.isPropertyAccessExpression(at)) {
      let owner = this.definition(at.expression, depth + 1)
      if (owner) owner = unwrap(owner)
      if (owner && ts.isCallExpression(owner) && owner.expression.getText(owner.getSourceFile()) === 'Object.freeze') {
        owner = unwrap(owner.arguments[0])
      }
      if (!owner || !ts.isObjectLiteralExpression(owner)) return null
      const property = owner.properties.find(p => propertyKey(p.name) === at.name.text)
      if (property && ts.isPropertyAssignment(property)) return this.definition(property.initializer, depth + 1) ?? property.initializer
      return null
    }
    return ts.isStringLiteralLike(at) || ts.isTemplateExpression(at) || ts.isObjectLiteralExpression(at) ? at : null
  }

  /** The strings of a list that cannot change: `[…] as const` or `Object.freeze([…])`. */
  private frozenList(node: ts.Expression): string[] | null {
    const at = unwrap(node)
    if (!ts.isIdentifier(at)) return null
    const binding = bindingOf(at.text, at)
    if (binding.kind !== 'value') return null
    let value = binding.value
    let frozen = false
    if (ts.isCallExpression(value) && value.expression.getText(value.getSourceFile()) === 'Object.freeze') {
      value = value.arguments[0]
      frozen = true
    }
    if (ts.isAsExpression(value) && value.type.getText(value.getSourceFile()) === 'const') frozen = true
    const list = unwrap(value)
    if (!frozen || !ts.isArrayLiteralExpression(list) || !list.elements.every(ts.isStringLiteralLike)) return null
    return list.elements.map(element => (element as ts.StringLiteralLike).text)
  }

  /** The string an expression stands for, or null. */
  constant(node: ts.Expression, depth = 0): string | null {
    if (depth > 6) return null
    const at = unwrap(node)
    if (ts.isStringLiteralLike(at)) return at.text
    if (isPlus(at)) {
      const parts = plusOperands(at).map(operand => this.constant(operand, depth + 1))
      return parts.some(part => part === null) ? null : parts.join('')
    }
    if (ts.isTemplateExpression(at)) {
      let text = at.head.text
      for (const span of at.templateSpans) {
        const part = this.constant(span.expression, depth + 1)
        if (part === null) return null
        text += part + span.literal.text
      }
      return text
    }
    if (ts.isCallExpression(at)) {
      if (calledMethod(at) === 'join' && ts.isPropertyAccessExpression(at.expression)) {
        const items = this.frozenList(at.expression.expression)
        const separator = at.arguments.length === 0 ? ',' : this.constant(at.arguments[0], depth + 1)
        return items && separator !== null ? items.join(separator) : null
      }
      const callee = at.expression.getText(at.getSourceFile())
      if (!QUALIFIERS.has(callee) || at.arguments.length === 0) return null
      return this.constant(at.arguments[at.arguments.length - 1], depth + 1)
    }
    if (ts.isIdentifier(at) || ts.isPropertyAccessExpression(at)) {
      const definition = this.definition(at)
      return definition && definition !== at ? this.constant(definition, depth + 1) : null
    }
    return null
  }
}

/* ───────────────────────────── SQL text ───────────────────────────── */

const NAME_PART = `(?:"(?:[^"]|"")*"|[A-Za-z0-9_${HOLE}]+)`
const TARGET = new RegExp(`^\\s*(?:ONLY\\s+)?(${NAME_PART}(?:\\s*\\.\\s*${NAME_PART})*)`, 'i')

/** The text inside the parenthesis opening at `open`, split on its top-level commas, and where it closes. */
function group(text: string, open: number): { items: string[]; end: number } {
  const items: string[] = []
  let depth = 0
  let from = open + 1
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === "'" || ch === '"') {
      const close = text.indexOf(ch, i + 1)
      i = close < 0 ? text.length : close
    } else if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return { items: [...items, text.slice(from, i)].map(item => item.trim()), end: i + 1 }
    } else if (ch === ',' && depth === 1) {
      items.push(text.slice(from, i))
      from = i + 1
    }
  }
  return { items: [...items, text.slice(from)].map(item => item.trim()), end: text.length }
}

export interface SqlInsert {
  /** Null when the target cannot be read. */
  table: string | null
  /** The column list, lower-cased; columns handed `NULL`, `DEFAULT` or an empty string are left out. */
  columns: string[]
  /** The literal tuples of `VALUES`, one list per row, aligned with `listed`. */
  rows: string[][]
  listed: string[]
}

export function sqlInserts(raw: string): SqlInsert[] {
  const text = blankSqlComments(raw)
  const out: SqlInsert[] = []
  for (const head of text.matchAll(/\bINSERT\s+INTO\b/gi)) {
    let at = (head.index ?? 0) + head[0].length
    const target = TARGET.exec(text.slice(at))
    if (!target) {
      out.push({ table: null, columns: [], rows: [], listed: [] })
      continue
    }
    at += target[0].length
    const last = target[1].match(new RegExp(NAME_PART, 'g'))!.pop()!
    const table = last.includes(HOLE) ? null : last.replace(/"/g, '').toLowerCase()
    const open = /^\s*(?:AS\s+[A-Za-z_][A-Za-z0-9_]*\s*)?\(/i.exec(text.slice(at))
    let listed: string[] = []
    const rows: string[][] = []
    if (open) {
      const list = group(text, at + open[0].length - 1)
      if (!/^(?:SELECT|WITH)\b/i.test(list.items[0] ?? '')) {
        listed = list.items.map(column => column.replace(/"/g, '').toLowerCase())
        let cursor = list.end
        const values = /^\s*(?:OVERRIDING\s+\w+\s+VALUE\s+)?VALUES\s*(?=\()/i.exec(text.slice(cursor))
        if (values) {
          cursor += values[0].length
          while (text[cursor] === '(') {
            const tuple = group(text, cursor)
            rows.push(tuple.items)
            cursor = tuple.end + (/^\s*,\s*(?=\()/.exec(text.slice(tuple.end))?.[0].length ?? text.length)
          }
        }
      }
    }
    const empty = (value: string | undefined) => value !== undefined && /^(?:NULL|DEFAULT|'')(?:\s*::\s*\w+)?$/i.test(value)
    const columns = listed.filter((column, index) => !column.includes(HOLE) && !rows.some(row => empty(row[index])))
    out.push({ table, columns, rows, listed })
  }
  return out
}

/* ───────────────────────────── builder and helper rows ───────────────────────────── */

const intersection = (sets: string[][]): string[] =>
  sets.length === 0 ? [] : sets.reduce((kept, next) => kept.filter(column => next.includes(column)))

const givesNothing = (value: ts.Expression): boolean => {
  const at = unwrap(value)
  return at.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(at) && at.text === 'undefined')
}

function returnedExpression(fn: ts.Expression): ts.Expression | null {
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return null
  if (!ts.isBlock(fn.body)) return fn.body
  const returns = fn.body.statements.filter(ts.isReturnStatement)
  return returns.length === 1 ? returns[0].expression ?? null : null
}

/** The function of the same file a name refers to: a top-level declaration, or a `const` arrow in scope. */
function localFunction(name: ts.Identifier): ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | null {
  const binding = bindingOf(name.text, name)
  if (binding.kind === 'value') {
    const value = unwrap(binding.value)
    return ts.isArrowFunction(value) || ts.isFunctionExpression(value) ? value : null
  }
  if (binding.kind !== 'opaque') return null
  const found = name.getSourceFile().statements.find(
    (statement): statement is ts.FunctionDeclaration => ts.isFunctionDeclaration(statement) && statement.name?.text === name.text)
  return found ?? null
}

/**
 * The columns a row value certainly carries: the keys of an object literal (spreads of local or constant objects
 * followed), of a local variable's literal plus the assignments made next to it, of mapped rows, of both branches, of
 * what a function of the same file returns.
 * `deps` collects the declarations read elsewhere, so that a change there changes the site's digest.
 */
function rowColumns(sources: Sources, node: ts.Expression, deps: ts.Node[], depth = 0): string[] {
  if (depth > 6) return []
  const at = unwrap(node)
  if (ts.isObjectLiteralExpression(at)) {
    const out: string[] = []
    for (const property of at.properties) {
      if (ts.isSpreadAssignment(property)) out.push(...rowColumns(sources, property.expression, deps, depth + 1))
      else if (ts.isShorthandPropertyAssignment(property)) out.push(property.name.text)
      else if (ts.isPropertyAssignment(property)) {
        const key = propertyKey(property.name)
        if (key && !givesNothing(property.initializer)) out.push(key)
      }
    }
    return out
  }
  if (ts.isArrayLiteralExpression(at)) return intersection(at.elements.map(e => rowColumns(sources, e, deps, depth + 1)))
  if (ts.isConditionalExpression(at)) {
    return intersection([rowColumns(sources, at.whenTrue, deps, depth + 1), rowColumns(sources, at.whenFalse, deps, depth + 1)])
  }
  if (ts.isCallExpression(at) && calledMethod(at) === 'map' && at.arguments.length > 0) {
    const row = returnedExpression(at.arguments[0])
    return row ? rowColumns(sources, row, deps, depth + 1) : []
  }
  if (ts.isCallExpression(at) && ts.isIdentifier(at.expression)) {
    const builder = localFunction(at.expression)
    if (!builder) return []
    const returns: ts.ReturnStatement[] = []
    const collect = (child: ts.Node): void => {
      if (ts.isReturnStatement(child)) returns.push(child)
      else if (!ts.isFunctionLike(child)) ts.forEachChild(child, collect)
    }
    if (builder.body && ts.isBlock(builder.body)) ts.forEachChild(builder.body, collect)
    const rows = builder.body && !ts.isBlock(builder.body) ? [builder.body] : returns.map(r => r.expression).filter((e): e is ts.Expression => !!e)
    if (rows.length === 0) return []
    deps.push(builder)
    return intersection(rows.map(row => rowColumns(sources, row, deps, depth + 1)))
  }
  if (ts.isIdentifier(at)) {
    const binding = bindingOf(at.text, at)
    if (binding.kind === 'each') return rowColumns(sources, binding.list, deps, depth + 1)
    if (binding.kind !== 'value') return []
    deps.push(binding.declaration)
    const out = rowColumns(sources, binding.value, deps, depth + 1)
    const block = binding.declaration.parent.parent.parent
    if (ts.isBlock(block) || ts.isSourceFile(block)) {
      for (const statement of block.statements) {
        if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression)
          || statement.expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue
        const { left, right } = statement.expression
        if (ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.expression) && left.expression.text === at.text && !givesNothing(right)) {
          out.push(left.name.text)
          deps.push(statement)
        }
      }
    }
    return out
  }
  return []
}

/** The whole `insertInto … execute` chain a builder call starts. */
function chainOf(call: ts.CallExpression): ts.Node {
  let at: ts.Node = call
  while (at.parent && ((ts.isPropertyAccessExpression(at.parent) && at.parent.expression === at)
    || (ts.isCallExpression(at.parent) && at.parent.expression === at))) at = at.parent
  return at
}

function builderColumns(sources: Sources, call: ts.CallExpression, deps: ts.Node[]): string[] {
  const out: string[] = []
  let at: ts.Node = call
  while (at.parent && ts.isPropertyAccessExpression(at.parent) && at.parent.expression === at
    && at.parent.parent && ts.isCallExpression(at.parent.parent)) {
    const method = at.parent.name.text
    const next: ts.CallExpression = at.parent.parent
    const argument = next.arguments[0]
    if (argument && method === 'values') out.push(...rowColumns(sources, argument, deps))
    if (argument && method === 'columns' && ts.isArrayLiteralExpression(argument)) {
      out.push(...argument.elements.filter(ts.isStringLiteralLike).map(e => e.text))
    }
    at = next
  }
  return out
}

/* ───────────────────────────── the census ───────────────────────────── */

/** `Class.method` / `function` / `const` names from the outermost declaration in. */
export function enclosingName(node: ts.Node, source: ts.SourceFile): string {
  const names: string[] = []
  for (let at: ts.Node | undefined = node; at; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at) || ts.isPropertyDeclaration(at) || ts.isFunctionExpression(at))
      && at.name) names.push(at.name.getText(source))
    else if (ts.isClassDeclaration(at) && at.name) names.push(at.name.text)
    else if (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name) && at.initializer
      && (ts.isArrowFunction(at.initializer) || ts.isFunctionExpression(at.initializer))) names.push(at.name.text)
  }
  return names.reverse().join('.') || '<module>'
}

const printed = (node: ts.Node) => collapse(printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile()))

/** The literal text of a string, template or `+` chain, with the constants of the repository folded in. */
function statementText(sources: Sources, node: ts.Expression): { text: string; nested: ts.Expression[] } {
  const nested: ts.Expression[] = []
  const part = (expression: ts.Expression): string => {
    const inner = unwrap(expression)
    if (ts.isStringLiteralLike(inner)) return inner.text
    if (ts.isTemplateExpression(inner)) {
      return inner.head.text + inner.templateSpans.map(span => part(span.expression) + span.literal.text).join('')
    }
    const constant = sources.constant(expression)
    // A constant that is itself a statement is counted where it is written.
    if (constant !== null && !/insert/i.test(constant)) return constant
    nested.push(expression)
    return HOLE
  }
  return { text: plusOperands(node).map(part).join(''), nested }
}

function censusOfFile(sources: Sources, file: string, classes: TableClasses, scope: ReadonlySet<string>, out: Array<InsertSite & { base: string }>): void {
  const source = sources.parse(file)!
  const add = (table: string, form: InsertSite['form'], node: ts.Node, columns: string[], statement: string) => {
    const fn = enclosingName(node, source)
    const base = `${table} | ${file} | ${fn} | ${createHash('sha256').update(statement).digest('hex').slice(0, 8)}`
    out.push({
      id: base, base, table, file, fn, form, columns: [...new Set(columns)].sort(), text: statement,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      auto: table === '?' ? null : readSource(classes[table], new Set(columns)),
    })
  }
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || isPlus(node)) {
      const { text, nested } = statementText(sources, node as ts.Expression)
      for (const insert of sqlInserts(text)) {
        if (insert.table !== null && !scope.has(insert.table)) continue
        add(insert.table ?? '?', 'sql', node, insert.columns, printed(node))
      }
      nested.forEach(visit)
      return
    }
    if (ts.isCallExpression(node)) {
      // A helper taken off its object (`const { insertOne } = db`) is still the helper.
      const method = calledMethod(node) ?? (ts.isIdentifier(node.expression) ? node.expression.text : null)
      const builder = method !== null && BUILDER_METHODS.has(method)
      const helper = method !== null && HELPER_METHODS.has(method) && node.arguments.length >= 2
      if ((builder && node.arguments.length > 0) || helper) {
        const named = sources.constant(node.arguments[0])
        const table = named === null ? null : named.replace(/"/g, '').trim().split(/\s+/)[0].split('.').pop()!.toLowerCase()
        if (table === null || scope.has(table)) {
          const deps: ts.Node[] = []
          const columns = builder ? builderColumns(sources, node, deps) : rowColumns(sources, node.arguments[1], deps)
          const statement = [builder ? chainOf(node) : node, ...deps].map(printed).join(' ;; ')
          add(table ?? '?', builder ? 'kysely' : 'helper', node, columns, statement)
        }
      } else if (!builder && !(method !== null && (HELPER_METHODS.has(method) || NOT_INSERTS.has(method)
        || NOT_INSERTS_IN[file]?.includes(method))) && node.arguments.length > 0) {
        // What it writes cannot be read from a call the census does not know, so its row says where the row comes from.
        const table = BARE_TABLE.exec(sources.constant(node.arguments[0])?.trim() ?? '')?.[1].toLowerCase()
        if (table && scope.has(table)) add(table, 'call', node, [], printed(chainOf(node as ts.CallExpression)))
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

export interface Census { files: string[]; sites: InsertSite[] }

/** `only` limits the files read (the guard's negative controls re-read just the file they change). */
export function insertCensus(root: string, classes: TableClasses, overrides: Overrides = {}, only?: readonly string[], roots = CENSUS_ROOTS): Census {
  const sources = new Sources(root, overrides)
  const scope = censusScope(classes)
  const listed = listFiles(root, { roots, exclude: CENSUS_EXCLUDED })
  const added = Object.keys(overrides).filter(file => !listed.includes(file)
    && roots.some(dir => file.startsWith(`${dir}/`)) && !CENSUS_EXCLUDED.some(dir => file.startsWith(`${dir}/`)))
  const files = [...listed, ...added].filter(file => !only || only.includes(file)).sort()
  const found: Array<InsertSite & { base: string }> = []
  for (const file of files) {
    // Every source file is read: the name of a table can come from another file, so nothing in the text of this one
    // need say that it writes one.
    if (SOURCE_EXTENSIONS.has(path.posix.extname(file))) {
      censusOfFile(sources, file, classes, scope, found)
      continue
    }
    const text = sources.text(file)!
    if (!/insert|upsertOne|replaceInto|mergeInto/i.test(text)) continue
    // SQL, shell and workflow text of a plugin: matched as a whole.
    for (const insert of sqlInserts(text)) {
      if (insert.table !== null && !scope.has(insert.table)) continue
      const table = insert.table ?? '?'
      const base = `${table} | ${file} | <text> | ${createHash('sha256').update(JSON.stringify(insert)).digest('hex').slice(0, 8)}`
      found.push({
        id: base, base, table, file, fn: '<text>', form: 'sql', columns: insert.columns, line: 1, text: insert.listed.join(', '),
        auto: table === '?' ? null : readSource(classes[table], new Set(insert.columns)),
      })
    }
  }
  found.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1))
  const seen = new Map<string, number>()
  const sites = found.map(({ base, ...site }) => {
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    return { ...site, id: n === 1 ? base : `${base}~${n}` }
  })
  return { files, sites }
}

/* ───────────────────────────── registrations ───────────────────────────── */

export interface Registrations { tables: Array<{ file: string; table: string }>; unreadable: string[]; files: string[] }

/** Every table a migration puts into `org_scoped_tables`; a registration that cannot be read is named. */
export function scopedTableRegistrations(root: string, overrides: Overrides = {}): Registrations {
  const sources = new Sources(root, overrides)
  const listed = listFiles(root, { roots: REGISTRATION_ROOTS, exclude: [] })
  const added = Object.keys(overrides).filter(file => !listed.includes(file) && REGISTRATION_ROOTS.some(dir => file.startsWith(`${dir}/`)))
  const out: Registrations = { tables: [], unreadable: [], files: [] }
  for (const file of [...listed, ...added]) {
    const text = sources.text(file)!
    if (!text.includes('org_scoped_tables')) continue
    out.files.push(file)
    const read = (statement: string) => {
      for (const insert of sqlInserts(statement)) {
        if (insert.table !== 'org_scoped_tables') {
          if (insert.table === null) out.unreadable.push(`${file}: an insert target cannot be read`)
          continue
        }
        const index = insert.listed.indexOf('table_name')
        const names = insert.rows.map(row => /^'([a-z0-9_]+)'$/.exec(row[index] ?? '')?.[1])
        if (names.length === 0 || names.includes(undefined)) out.unreadable.push(`${file}: org_scoped_tables values are not literals`)
        for (const table of names) if (table) out.tables.push({ file, table })
      }
    }
    if (!SOURCE_EXTENSIONS.has(path.posix.extname(file))) {
      read(text)
      continue
    }
    const source = sources.parse(file)!
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || isPlus(node)) {
        const statement = statementText(sources, node as ts.Expression)
        read(statement.text)
        statement.nested.forEach(visit)
        return
      }
      if (ts.isCallExpression(node) && BUILDER_METHODS.has(calledMethod(node) ?? '') && node.arguments.length > 0
        && sources.constant(node.arguments[0]) === 'org_scoped_tables') {
        out.unreadable.push(`${file}: org_scoped_tables is written through the query builder; teach the census to read it`)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return out
}

/** Where each statement of a function body ends: the semicolons outside quoted text. */
function statementEnds(code: string): number[] {
  const quotedOrEnd = /'(?:[^']|'')*'|"(?:[^"]|"")*"|(\$(?:[A-Za-z_]\w*)?\$)[\s\S]*?\1|;/g
  return [...code.matchAll(quotedOrEnd)].filter(match => match[0] === ';').map(match => match.index!)
}

/**
 * The INSERT statements of a database function, read from its body (`pg_proc.prosrc`): a migration's trigger functions
 * keep writing long after the migration ran, and the source scan above leaves migrations out. One site per statement,
 * `schema.function | table | <digest of the statement>`, `~2`… for identical statements of one function, so a second
 * or a rewritten insert into the same table is a site nobody has registered. `?` stands for a target the body builds
 * at run time (`EXECUTE format('INSERT INTO %I ...')`).
 */
export function functionInsertSites(functions: ReadonlyArray<{ name: string; body: string }>, scope: ReadonlySet<string>): string[] {
  const seen = new Map<string, number>()
  return functions.flatMap(({ name, body }) => {
    const code = blankSqlComments(body)
    const ends = statementEnds(code)
    const heads = [...code.matchAll(/\bINSERT\s+INTO\b/gi)]
    return sqlInserts(code).flatMap((insert, i) => {
      const table = insert.table ?? '?'
      if (table !== '?' && !scope.has(table)) return []
      const at = heads[i].index!
      const statement = code.slice(at, ends.find(end => end > at) ?? code.length).replace(/\s+/g, ' ').trim()
      const base = `${name} | ${table} | ${createHash('sha256').update(statement).digest('hex').slice(0, 8)}`
      const n = (seen.get(base) ?? 0) + 1
      seen.set(base, n)
      return [n === 1 ? base : `${base}~${n}`]
    })
  }).sort()
}
