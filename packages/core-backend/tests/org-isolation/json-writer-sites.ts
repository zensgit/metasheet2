/**
 * MO-S2b, acceptance item E11, closed world (attack round 4, 2026-12-16): the writer bound to a json row is only proof
 * if every place that writes the column is inside that writer's closure. Attack round 4 found two real SQL writers
 * (the after-sales approval bridge's INSERT into approval_instances, RecordWriteService.patchRecords' UPDATE of
 * meta_records.data) outside their rows' bindings: a reference field added there left the guard green.
 *
 * This finds every write of a json column whose row names a writer, in packages/core-backend/src (not
 * src/db/migrations: a migration runs once and is history), in two shapes:
 *   - SQL text (a string or template literal): `INSERT INTO <table> (... <column> ...)` and
 *     `UPDATE <table> [alias] SET ... <column> = ...`;
 *   - Kysely: `.insertInto('<table>') ... .values({ <column>: ... })` and `.updateTable('<table>') ... .set({ <column>: ... })`;
 *     values handed over as a variable count for every bound json column of the table.
 * A site is bound when one of its enclosing declarations (function, method, class, variable statement) is in the
 * closure of its row's writer (payload-digest.ts), so a change there changes the pinned digest. The sites that are not
 * are named `<row key> | <file> | <enclosing function>`; the guard compares them with the known backlog
 * (manifests/unbound-json-writers.ts), so a new unbound writer turns it red and the backlog only shrinks.
 */
import path from 'node:path'
import ts from 'typescript'
import type { PersistedReferenceEntry } from './manifests/types'
import { closureEntry, payloadWriterClosure, type PayloadWriter } from './payload-digest'

export interface JsonWriterSite { key: string; file: string; fn: string; line: number; ancestors: string[] }

const SQL_INSERT = /INSERT INTO (?:public\.)?"?(\w+)"? ?\(([^)]*)\)/gi
const SQL_UPDATE = /(?:^|[^\w])UPDATE (?:public\.)?"?(\w+)"?(?: (?:AS )?(?!SET\b)\w+)? SET (.*?)(?= WHERE | RETURNING | FROM |$)/gi

function sqlText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => ` $X ${span.literal.text}`).join('')
  return null
}

/** `Class.method` / `function` / `const` names from the outermost declaration in, for the site's name. */
function enclosingName(node: ts.Node, source: ts.SourceFile): string {
  const names: string[] = []
  for (let at: ts.Node | undefined = node; at; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at) || ts.isPropertyDeclaration(at)) && at.name) names.push(at.name.getText(source))
    else if (ts.isClassDeclaration(at) && at.name) names.push(at.name.text)
    else if (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name) && at.initializer
      && (ts.isArrowFunction(at.initializer) || ts.isFunctionExpression(at.initializer))) names.push(at.name.text)
  }
  return names.reverse().join('.') || '<module>'
}

function ancestorsOf(root: string, node: ts.Node): string[] {
  const out: string[] = []
  for (let at: ts.Node | undefined = node; at; at = at.parent) {
    if (ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at) || ts.isClassDeclaration(at)
      || ts.isVariableStatement(at) || ts.isPropertyDeclaration(at)) out.push(closureEntry(root, at))
  }
  return out
}

/** Every write of a bound json column in the backend source (see the header for the shapes). */
export function jsonWriterSites(root: string, rows: Readonly<Record<string, PersistedReferenceEntry>>, program: ts.Program): JsonWriterSite[] {
  program.getTypeChecker() // binds every file: parent pointers for the enclosing declarations
  const columns = new Map<string, Set<string>>()
  for (const [key, row] of Object.entries(rows)) {
    if (!row.writer) continue
    const [table, column] = key.split('.')
    if (!columns.has(table)) columns.set(table, new Set())
    columns.get(table)!.add(column)
  }
  const src = path.join(root, 'packages/core-backend/src') + path.sep
  const migrations = path.join(src, 'db/migrations') + path.sep
  const sites: JsonWriterSite[] = []
  for (const source of program.getSourceFiles()) {
    const fileName = path.resolve(source.fileName)
    if (!fileName.startsWith(src) || fileName.startsWith(migrations) || source.isDeclarationFile) continue
    const file = path.relative(root, fileName)
    const add = (table: string, column: string, node: ts.Node) => sites.push({
      key: `${table}.${column}`, file, fn: enclosingName(node, source),
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, ancestors: ancestorsOf(root, node),
    })
    const visit = (node: ts.Node): void => {
      const text = sqlText(node)
      if (text) {
        const sql = text.replace(/\s+/g, ' ')
        for (const m of sql.matchAll(SQL_INSERT)) {
          const bound = columns.get(m[1].toLowerCase())
          if (!bound) continue
          for (const column of m[2].split(',').map(c => c.trim().replace(/"/g, ''))) if (bound.has(column)) add(m[1].toLowerCase(), column, node)
        }
        for (const m of sql.matchAll(SQL_UPDATE)) {
          const bound = columns.get(m[1].toLowerCase())
          if (!bound) continue
          for (const column of bound) if (new RegExp(`(?:^|[ ,(])"?${column}"? ?=`).test(m[2])) add(m[1].toLowerCase(), column, node)
        }
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && (node.expression.name.text === 'values' || node.expression.name.text === 'set')) {
        let inner: ts.Expression = node.expression.expression
        let table: string | null = null
        while (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression)) {
          const name = inner.expression.name.text
          const first = inner.arguments[0]
          if ((name === 'insertInto' || name === 'updateTable') && first && ts.isStringLiteralLike(first)) { table = first.text.split(' ')[0]; break }
          inner = inner.expression.expression
        }
        const bound = table ? columns.get(table) : undefined
        const value = node.arguments[0]
        if (table && bound && value) {
          const objects = ts.isObjectLiteralExpression(value) ? [value]
            : ts.isArrayLiteralExpression(value) ? value.elements.filter(ts.isObjectLiteralExpression) : []
          const names = new Set(objects.flatMap(o => o.properties.map(p => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : '')))
          const spread = objects.some(o => o.properties.some(p => ts.isSpreadAssignment(p)))
          for (const column of bound) if (objects.length === 0 || spread || names.has(column)) add(table, column, node)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return sites
}

/** The sites outside their row's writer closure, as sorted unique `<row key> | <file> | <enclosing function>`. */
export function unboundJsonWriterSites(root: string, rows: Readonly<Record<string, PersistedReferenceEntry>>, program: ts.Program): string[] {
  const closures = new Map<string, Set<string>>()
  const closureOf = (key: string) => {
    if (!closures.has(key)) closures.set(key, new Set(payloadWriterClosure(root, rows[key].writer as PayloadWriter, program) ?? []))
    return closures.get(key)!
  }
  const out = new Set<string>()
  for (const site of jsonWriterSites(root, rows, program)) {
    const closure = closureOf(site.key)
    if (!site.ancestors.some(entry => closure.has(entry))) out.add(`${site.key} | ${site.file} | ${site.fn}`)
  }
  return [...out].sort()
}
