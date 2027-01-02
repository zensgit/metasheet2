/**
 * An approval is locked for one organization, by src/services/approval-instance-org-loader.ts. Every other statement
 * outside of tests that locks a row of `approval_instances` is listed below with the reason why it may.
 *
 * Read from the syntax tree of packages/, plugins/ and scripts/:
 *   - SQL in a string, a template, a `+` chain or a joined list, constants of the repository folded in and both
 *     branches of a condition read: the table and `FOR [NO KEY] UPDATE` or `FOR [KEY] SHARE` in one statement, however
 *     long, or `LOCK TABLE`;
 *   - a statement on the table that ends in a part handed in, because that part may be the lock;
 *   - the table in one text and a lock without a table in another text of the same function;
 *   - a statement that locks a table handed in: every call of its function that is given this table;
 *   - Kysely: the table and `forUpdate()`, `forShare()`, `forNoKeyUpdate()` or `forKeyShare()` in one function.
 * A write locks the row too: an UPDATE, a DELETE or an upsert stands in a function that has called the loader, or on
 * the second list.
 *
 * Not seen: a lock handed in that is followed by more text, and parts of a statement that meet only at run time.
 */
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { blankSqlComments, calledMethod, listFiles, SOURCE_EXTENSIONS } from '../helpers/authorization-input-scan'
import { enclosingName, HOLE, isPlus, plusOperands, Sources, unwrap, type Overrides } from '../org-isolation/insert-sites'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const ROOTS = ['packages', 'plugins', 'scripts']
const SRC = 'packages/core-backend/src'
const LOADER_FILE = `${SRC}/services/approval-instance-org-loader.ts`
const LOADER = 'lockApprovalInstance'
/**
 * A migration writes rows once, with the schema, and is not read for that. What it locks is: a trigger stays. Code that takes
 * statements from a migration can run them again, so a file that imports from one that writes approvals counts as a writer.
 */
const MIGRATIONS = `${SRC}/db/migrations/`

/** `file | function`, `(2)` for its second statement: locks the table and does not go through the loader. */
const LOCKED_ELSEWHERE: Readonly<Record<string, string>> = {
  [`${SRC}/multitable/stock-preparation-handoff-flow.ts | applyNodeResult`]:
    'names the organization of the handoff flow in the same statement',
  [`${SRC}/multitable/automation-executor.ts | AutomationExecutor.executeWriteApprovalFormValuesCreateAction`]:
    'reads the form of the finished approval that started the rule; decides nothing',
  [`${SRC}/multitable/automation-executor.ts | AutomationExecutor.executeWriteApprovalFormValuesUpdateAction`]:
    'reads the form of the finished approval that started the rule; decides nothing',
  [`${SRC}/services/approval-personal-worker.ts | beginSend`]:
    'names the organization of the notice in the same statement',
  [`${SRC}/services/approval-instance-readability.ts | canAccessBoundHandoffOrg`]:
    'locks the membership and the account (FOR SHARE OF o,u), not the approval',
  [`${SRC}/attendance/w4c3a-rollout-control.ts | classifyAttendanceRequestSnapshotDefectsV1`]:
    'the id comes from a request row read by its organization; reads the status only',
  // Three ways to an attendance request, each with its own order. They rest on the request, which belongs to one organization.
  'plugins/plugin-attendance/index.cjs | activate.executeRequestCancel':
    'the id comes from the request row read while the cancellation was prepared; the approval is locked first, then the request by its '
    + 'id, both must still be the rows that were read, and the actor is authorized again. The organization narrows that reading only '
    + 'where the route hands one in, as the session branch of attendance always does; until AOI turns that on (MX-41) the '
    + 'authorization of attendance is all there is',
  'plugins/plugin-attendance/index.cjs | activate.executeShiftSwapConsent':
    'the id comes from the request row this transaction has locked before by its organization, together with the swap',
  'plugins/plugin-attendance/index.cjs | activate.executeRequestDecisionInTransaction':
    'the transaction locks the request by its id alone, authorizes the actor for that row again, and then locks the approval the row '
    + 'names. The organization narrows the request while the decision is prepared only where the route hands one in, and a platform '
    + 'administrator is authorized whatever it is; until AOI turns the session branch on (MX-41) attendance answers for that',
  [`${MIGRATIONS}zzzz20261229238000_org_approvals.ts | <module>`]: 'the migration that adds the organization',
  [`${MIGRATIONS}zzzz20261229238000_org_approvals.ts | <module> (2)`]: 'the migration that adds the organization',
}

/** `file | function`: writes approvals and has not called the loader itself. */
const WRITTEN_ELSEWHERE: Readonly<Record<string, string>> = {
  [`${SRC}/services/ApprovalProductService.ts | ApprovalProductService.persistParallelFrontier`]: 'the row its caller has locked with the loader',
  [`${SRC}/services/ApprovalProductService.ts | ApprovalProductService.closeCancelRoundSystemTerminalInTxn`]: 'the row its caller has locked with the loader',
  [`${SRC}/services/ApprovalProductService.ts | ApprovalProductService.applyHandlerFieldWrites`]: 'the row its caller has locked with the loader',
  [`${SRC}/services/ApprovalProductService.ts | ApprovalProductService.bumpNodeActivationSeq`]:
    'the row its caller has locked with the loader, or has just made',
  [`${SRC}/services/ApprovalBridgeService.ts | ApprovalBridgeService.upsertPlmMirror`]: 'the copy of an approval of another system, which has no organization',
  [`${SRC}/services/ApprovalBridgeService.ts | ApprovalBridgeService.markSyncError`]: 'the copy of an approval of another system, which has no organization',
  'plugins/plugin-attendance/index.cjs | upsertAttendanceApprovalInstance':
    'the approval of the request row being written, stamped with its organization when it is made; one that exists keeps its own',
  'plugins/plugin-attendance/index.cjs | activate.executeRequestCancel':
    'the approval it has locked before the request; the version and the status it read are in the statement',
  'plugins/plugin-attendance/index.cjs | activate.executeShiftSwapConsent':
    'the approval it has locked after the swap and its request; the version and the status it read are in the statement',
  'plugins/plugin-attendance/index.cjs | activate.executeRequestDecisionInTransaction':
    'the approval of the request it has locked and authorized, locked after it',
  'packages/core-backend/scripts/copy-shared-approval-templates.ts | copyFor': 'an operator hands the approvals of one organization over to its copy of a template',
  'packages/core-backend/scripts/copy-shared-approval-templates.ts | zzzz20261229238000_org_approvals.ts':
    'the backfill of the migration once more: gives an organization to approvals without one, and corrects one that came from a template or a document that has another by now; refused by the database once isolation is enforced',
  'packages/core-backend/scripts/test-approvals-contract.mjs | setupTestInstance': 'a check against a test database, the rows it makes',
  'packages/core-backend/scripts/test-approvals-contract.mjs | cleanup': 'a check against a test database, every id that begins with `test-`',
  'scripts/ops/staging-attendance-dispatch-d5-smoke.mjs | cleanup': 'removes the rows of its own run',
  'scripts/ops/staging-attendance-makeup-punch-mp6-smoke.mjs | cleanup': 'removes the rows of its own run',
  'scripts/ops/staging-attendance-overtime-bank-v18-smoke.mjs | cleanup': 'removes the rows of its own run',
  'scripts/ops/staging-attendance-shift-swap-sw5-smoke.mjs | cleanup': 'removes the rows of its own run',
}

const TABLE = /\bapproval_instances\b/i
const LOCK = /\bFOR\s+(?:(?:NO\s+KEY\s+)?UPDATE|(?:KEY\s+)?SHARE)\b/i
const LOCK_TABLE = /\bLOCK\s+(?:TABLE\s+)?(?:ONLY\s+)?[\w.",\s]*\bapproval_instances\b/i
const WRITE = /\b(?:UPDATE|DELETE\s+FROM|MERGE\s+INTO)\s+(?:ONLY\s+)?(?:"?\w+"?\.)?"?approval_instances\b|\bINTO\s+(?:"?\w+"?\.)?"?approval_instances\b[\s\S]*\bDO\s+UPDATE\b/i
const ANY_TABLE = /\b(?:FROM|JOIN|INTO)\b/i
const TABLE_HANDED_IN = new RegExp(`\\b(?<!\\bDISTINCT\\s)(?:FROM|JOIN|UPDATE)\\s+(?:ONLY\\s+)?"?(?:\\w+"?\\."?)?${HOLE}(?!"?\\.)|^[^a-z]*${HOLE}`, 'i')
const ENDS_UNREAD = new RegExp(`\\s*${HOLE}[${HOLE}\\s]*$`)
/** After one of these an unreadable part is an operand, not the end of the statement. */
const WANTS_OPERAND = /(?:\b(?:AND|OR|WHERE|ON|NOT|IN|BY|LIMIT|OFFSET|SELECT|FROM|JOIN|SET|AS|THEN|ELSE|WHEN|LIKE|IS|VALUES)|[=<>(,|+\-*/$.:"'])$/i
const AGGREGATE = /^\s*SELECT\s+(?:COUNT|MAX|MIN|SUM|EXISTS|BOOL_AND|BOOL_OR)\s*\(/i
const BUILDER_TABLES = new Set(['selectFrom', 'from', 'innerJoin', 'leftJoin', 'rightJoin', 'fullJoin', 'updateTable', 'deleteFrom', 'mergeInto', 'using'])
const BUILDER_WRITES = new Set(['updateTable', 'deleteFrom', 'mergeInto'])
const BUILDER_LOCKS = new Set(['forUpdate', 'forShare', 'forNoKeyUpdate', 'forKeyShare'])
const BUILDER_LOCK_CALL = /\.for(?:NoKey|Key)?(?:Update|Share)\(/
const ROUTES = new Set(['get', 'post', 'put', 'patch', 'delete', 'use'])

interface Site { at: string; line: number; what: string }
interface Found { locks: Site[]; writes: Site[]; calls: Site[]; read: number }

const isJoined = (node: ts.Node): node is ts.CallExpression => ts.isCallExpression(node) && calledMethod(node) === 'join'
  && ts.isPropertyAccessExpression(node.expression) && ts.isArrayLiteralExpression(unwrap(node.expression.expression))
const isText = (node: ts.Node): node is ts.Expression =>
  ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || isPlus(node) || isJoined(node)
/** The function a call names, taken off an object or not. */
const nameOf = (call: ts.CallExpression): string | null => calledMethod(call) ?? (ts.isIdentifier(call.expression) ? call.expression.text : null)

/** The text an expression builds; what cannot be read is a HOLE, and handed to `unread`. */
function textOf(sources: Sources, node: ts.Expression, unread: ts.Expression[] = [], depth = 0): string {
  const part = (expression: ts.Expression) => textOf(sources, expression, unread, depth)
  const at = unwrap(node)
  if (ts.isStringLiteralLike(at)) return at.text
  if (ts.isTemplateExpression(at)) return at.head.text + at.templateSpans.map(span => part(span.expression) + span.literal.text).join('')
  if (isPlus(at)) return plusOperands(at).map(part).join('')
  if (ts.isConditionalExpression(at)) return `${part(at.whenTrue)} ${part(at.whenFalse)}`
  if (isJoined(at)) return (unwrap((at.expression as ts.PropertyAccessExpression).expression) as ts.ArrayLiteralExpression).elements.map(part).join(' ')
  // A condition on the organization, or nothing.
  if (ts.isCallExpression(at) && nameOf(at) === 'approvalInstanceOrgCondition') return ' AND TRUE'
  const definition = depth < 6 && (ts.isIdentifier(at) || ts.isPropertyAccessExpression(at)) ? sources.definition(at) : null
  if (definition && definition !== at) return textOf(sources, definition, [], depth + 1)
  unread.push(at)
  return HOLE
}

/** The functions around a node, the innermost first, up to the handler of its route. */
function functionsAround(node: ts.Node): ts.Node[] {
  const out: ts.Node[] = []
  for (let at = node.parent; at; at = at.parent) {
    if (!ts.isFunctionLike(at)) continue
    out.push(at)
    if (at.parent && ts.isCallExpression(at.parent) && ROUTES.has(calledMethod(at.parent) ?? '')) break
  }
  return out
}

function find(overrides: Overrides = {}, only?: readonly string[]): Found {
  const sources = new Sources(REPO_ROOT, overrides)
  const files = only ?? listFiles(REPO_ROOT, { roots: ROOTS, exclude: [] })
  const found: Found = { locks: [], writes: [], calls: [], read: files.length }
  /** Functions that lock what they are given. */
  const helpers = new Set<string>()
  const given: Array<{ helper: string; site: Site }> = []

  const readFile = (file: string, raw: string): void => {
    if (!SOURCE_EXTENSIONS.has(path.posix.extname(file))) {
      for (const statement of blankSqlComments(raw).split(';')) {
        const site = { at: `${file} | <text>`, line: 1, what: statement.trim() }
        if (TABLE.test(statement) && (LOCK.test(statement) || LOCK_TABLE.test(statement))) found.locks.push(site)
        else if (WRITE.test(statement)) found.writes.push(site)
      }
      return
    }
    const source = sources.parse(file)!
    const siteAt = (node: ts.Node, what: string): Site => ({
      at: `${file} | ${enclosingName(node, source)}`, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      what: what.replace(/\s+/g, ' ').trim().replaceAll(HOLE, '<?>'),
    })
    /** Per function: where the table is named, and where a lock is asked for without a table. */
    const parts = new Map<ts.Node, { table?: ts.Node; lock?: ts.Node }>()
    const note = (key: 'table' | 'lock', node: ts.Node, around: readonly ts.Node[]) => {
      for (const at of around) parts.set(at, { [key]: node, ...parts.get(at) })
    }
    const noteText = (key: 'table' | 'lock', node: ts.Node) => note(key, node, functionsAround(node).slice(0, 1))
    const noteCall = (key: 'table' | 'lock', node: ts.Node) => note(key, node, [...functionsAround(node), source])
    const covered = (node: ts.Node): boolean => functionsAround(node).some(around => {
      let calls = false
      const look = (child: ts.Node): void => {
        if (ts.isCallExpression(child) && nameOf(child) === LOADER) calls = true
        else if (!calls) ts.forEachChild(child, look)
      }
      ts.forEachChild(around, look)
      return calls
    })
    const write = (node: ts.Node, what: string) => { if (!file.startsWith(MIGRATIONS) && !covered(node)) found.writes.push(siteAt(node, what)) }

    const visit = (node: ts.Node): void => {
      if (isText(node)) {
        const unread: ts.Expression[] = []
        for (const statement of blankSqlComments(textOf(sources, node, unread)).split(';')) {
          const read = TABLE.test(statement) && /\bSELECT\b/i.test(statement) && !AGGREGATE.test(statement)
          if (TABLE.test(statement) && (LOCK.test(statement) || LOCK_TABLE.test(statement))) found.locks.push(siteAt(node, statement))
          else if (read && ENDS_UNREAD.test(statement) && !WANTS_OPERAND.test(statement.replace(ENDS_UNREAD, ''))) found.locks.push(siteAt(node, statement))
          else if (read) noteText('table', node)
          else if (LOCK.test(statement)) {
            if (TABLE_HANDED_IN.test(statement)) helpers.add(enclosingName(node, source).split('.').pop()!)
            else if (!ANY_TABLE.test(statement)) noteText('lock', node)
          }
          if (WRITE.test(statement)) write(node, statement)
        }
        unread.forEach(visit)
        return
      }
      if (ts.isCallExpression(node)) {
        const name = nameOf(node)
        if (name === LOADER) found.calls.push(siteAt(node, node.arguments.map(argument => argument.getText(source)).join(', ')))
        else if (name) {
          const first = node.arguments[0] && unwrap(node.arguments[0])
          const tables = first && ts.isArrayLiteralExpression(first) ? [...first.elements] : first ? [first] : []
          if (BUILDER_LOCKS.has(name)) noteCall('lock', node)
          if (BUILDER_TABLES.has(name) && tables.length) {
            const texts = tables.map(table => sources.constant(table))
            if (texts.some(text => text !== null && /^(?:"?\w+"?\.)?"?approval_instances"?(?:\s|$)/i.test(text))) {
              noteCall('table', node)
              if (BUILDER_WRITES.has(name)) write(node, node.getText(source))
            } else if (texts.includes(null) && functionsAround(node).some(around => BUILDER_LOCK_CALL.test(around.getText(source)))) {
              helpers.add(enclosingName(node, source).split('.').pop()!)
            }
          }
          if (node.arguments.some(argument => TABLE.test(isText(unwrap(argument)) || ts.isIdentifier(unwrap(argument)) || ts.isPropertyAccessExpression(unwrap(argument))
            ? textOf(sources, argument) : ''))) given.push({ helper: name, site: siteAt(node, node.getText(source)) })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    // The innermost function that holds both.
    const both = [...parts].filter(([, seen]) => seen.table && seen.lock).map(([around]) => around)
    for (const around of both) {
      if (!both.some(other => other !== around && functionsAround(other).includes(around)) && !(around === source && both.length > 1)) {
        found.locks.push(siteAt(parts.get(around)!.table!, parts.get(around)!.table!.getText(source)))
      }
    }
  }

  const wanted = (raw: string, names: ReadonlySet<string> = new Set()) => TABLE.test(raw) || LOCK.test(raw) || BUILDER_LOCK_CALL.test(raw)
    || raw.includes(LOADER) || [...names].some(name => raw.includes(name))
  const texts = files.map(file => [file, sources.text(file)!] as const)
  const first = texts.filter(([, raw]) => wanted(raw))
  for (const [file, raw] of first) readFile(file, raw)
  // Calls of the helpers found meanwhile, in files that name neither the table nor a lock themselves.
  helpers.delete('<module>')
  const read = new Set(first.map(([file]) => file))
  for (const [file, raw] of texts) if (!read.has(file) && SOURCE_EXTENSIONS.has(path.posix.extname(file)) && wanted(raw, helpers)) readFile(file, raw)
  for (const { helper, site } of given) if (helpers.has(helper)) found.locks.push(site)
  for (const [file, raw] of texts) {
    if (file.startsWith(MIGRATIONS) || !SOURCE_EXTENSIONS.has(path.posix.extname(file)) || !raw.includes('migrations/')) continue
    const taken = [...raw.matchAll(/\b(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g)].map(([, specifier]) => sources.module(file, specifier!)?.fileName)
    for (const migration of new Set(taken)) {
      if (!migration?.startsWith(MIGRATIONS) || !WRITE.test(blankSqlComments(sources.text(migration)!))) continue
      found.writes.push({ at: `${file} | ${path.posix.basename(migration)}`, line: 1, what: 'imports from a migration that writes approvals' })
    }
  }
  found.locks = found.locks.filter(site => !site.at.startsWith(`${LOADER_FILE} |`))
  const times = new Map<string, number>()
  for (const site of found.locks) {
    const time = (times.get(site.at) ?? 0) + 1
    times.set(site.at, time)
    if (time > 1) site.at += ` (${time})`
  }
  return found
}

/** What a list does not explain, and what it explains without need. */
function problems(sites: readonly Site[], listed: Readonly<Record<string, string>>): string[] {
  return [
    ...sites.filter(site => listed[site.at] === undefined).map(site => `${site.at}, line ${site.line}: ${site.what}`),
    ...Object.keys(listed).filter(at => !sites.some(site => site.at === at)).map(at => `listed, but not there: ${at}`),
  ]
}

/** Calls of the loader that hand in no organization, whatever it is. */
const unbound = (calls: readonly Site[]): Site[] => calls.filter(site => /(?:,\s*(?:\{\s*\}|undefined|null)|^[^,]*,[^,]*,[^,]*)$/.test(site.what))

const tree = find()

describe('statements that lock an approval', () => {
  it('stand in the loader, or on the list', () => {
    expect(tree.read).toBeGreaterThan(2500)
    expect(problems(tree.locks, LOCKED_ELSEWHERE)).toEqual([])
  })

  it('come before every write, or the writer is on the list', () => {
    expect(problems(tree.writes, WRITTEN_ELSEWHERE)).toEqual([])
  })

  it('are asked for with an organization', () => {
    expect(tree.calls).toHaveLength(12)
    expect(unbound(tree.calls)).toEqual([])
  })
})

describe('the guard itself, on made-up sources', () => {
  const FILE = `${SRC}/services/made-up.ts`
  const PARTS = `${SRC}/services/made-up-parts.ts`
  const ROW = 'SELECT * FROM approval_instances WHERE id = $1'
  const made = (body: string, parts = ''): Found => find({ [FILE]: body, [PARTS]: parts }, [FILE, PARTS])
  /** A statement inside one function. */
  const inside = (text: string): string => `export async function take(db, id, lock, end) { ${text} }`
  const query = (text: string): string => inside(`return db.query(${text}, [id])`)

  it.each<[string, string, string?]>([
    ['a string', query(`'${ROW} FOR UPDATE'`)],
    ['a template on several lines', query(`\`SELECT id\n  FROM approval_instances\n WHERE id = $1\n   FOR\n   UPDATE\``)],
    ['lower case', query(`'${ROW.toLowerCase()} for update'`)],
    ['FOR NO KEY UPDATE', query(`'${ROW} FOR NO KEY UPDATE'`)],
    ['FOR SHARE that does not wait', query(`'${ROW} FOR SHARE NOWAIT'`)],
    ['FOR KEY SHARE that skips', query(`'${ROW} FOR KEY SHARE SKIP LOCKED'`)],
    ['FOR UPDATE OF one of several tables', query(`'SELECT i.id FROM approval_assignments a JOIN approval_instances i ON i.id = a.instance_id WHERE a.id = $1 FOR UPDATE OF i'`)],
    ['a quoted name with its schema', query(`'SELECT * FROM "public"."approval_instances" WHERE id = $1 FOR UPDATE'`)],
    ['a comment between the words', query(`\`${ROW} -- the row\n FOR /* and */ UPDATE\``)],
    ['a longer statement', query(`\`WITH taken AS (${ROW} FOR UPDATE)\n UPDATE approval_assignments a SET is_active = FALSE FROM taken WHERE a.instance_id = taken.id\``)],
    ['the second of two statements', query(`'SET LOCAL lock_timeout = 1; ${ROW} FOR UPDATE'`)],
    ['LOCK TABLE', query(`'LOCK TABLE approval_assignments, approval_instances IN EXCLUSIVE MODE'`)],
    ['a constant of the file', `const TAKE = '${ROW} FOR UPDATE'\n${query('TAKE')}`],
    ['a constant of another file', `import { TAKE } from './made-up-parts'\n${query('TAKE')}`, `export const TAKE = '${ROW} FOR UPDATE'`],
    ['the lock as a constant', `const LOCK = 'FOR UPDATE'\n${query(`\`${ROW} \${LOCK}\``)}`],
    ['the lock as a constant of another file', `import { SQL } from './made-up-parts'\n${query(`\`${ROW} \${SQL.lock}\``)}`, `export const SQL = { lock: 'FOR UPDATE' } as const`],
    ['the table as a constant', `const TABLE = 'approval_instances'\n${query('`SELECT * FROM ${TABLE} WHERE id = $1 FOR UPDATE`')}`],
    ['the table as a constant of another file', `import { TABLE } from './made-up-parts'\n${query('`SELECT * FROM ${TABLE} WHERE id = $1 FOR UPDATE`')}`, `export const TABLE = 'approval_instances'`],
    ['a chain of strings', query(`'SELECT * FROM approval_instances ' + 'WHERE id = $1 ' + 'FOR UPDATE'`)],
    ['a joined list', query(`['SELECT *', 'FROM approval_instances', 'WHERE id = $1', 'FOR UPDATE'].join(' ')`)],
    ['a lock on a condition', query(`\`${ROW} \${lock ? 'FOR UPDATE' : ''}\``)],
    ['a lock that is handed in', query(`\`${ROW} \${end}\``)],
    ['a lock that a function returns', query(`\`${ROW} \${ending(lock)}\``)],
    ['a lock added later', inside(`let text = '${ROW}'; if (lock) text += ' FOR UPDATE'; return db.query(text, [id])`)],
    ['a list that grows', inside(`const parts = ['${ROW}']; if (lock) parts.push('FOR UPDATE'); return db.query(parts.join(' '), [id])`)],
    ['a tagged template', inside('return sql`SELECT * FROM approval_instances WHERE id = ${id} FOR UPDATE`.execute(db)')],
    ['a helper that is given the table', `${inside(`return lockRow(db, 'approval_instances', id)`)}
      async function lockRow(db, table, id) { return db.query(\`SELECT * FROM \${table} WHERE id = $1 FOR UPDATE\`, [id]) }`],
    ['a helper of another file that is given the table', `import { lockRow } from './made-up-parts'\n${inside(`return lockRow(db, 'approval_instances', id)`)}`,
      'export async function lockRow(db, table, id) { return db.query(`SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [id]) }'],
    ['a helper that is given the statement', `${inside(`return locked(db, '${ROW}', [id])`)}
      async function locked(db, text, values) { return db.query(\`\${text} FOR UPDATE\`, values) }`],
    ['a query builder', inside(`return db.selectFrom('approval_instances').selectAll().where('id', '=', id).forUpdate().executeTakeFirst()`)],
    ['a query builder with an alias', inside(`return db.selectFrom('approval_instances as i').select('i.id').forShare().execute()`)],
    ['a query builder that joins the table', inside(`return db.selectFrom('approval_assignments as a').innerJoin('approval_instances as i', 'i.id', 'a.instance_id').forKeyShare().execute()`)],
    ['a query builder in several statements', inside(`let rows = db.selectFrom('approval_instances').selectAll(); if (lock) rows = rows.forNoKeyUpdate(); return rows.execute()`)],
    ['a query builder that is given the table', `${inside(`return pick(db, 'approval_instances', id)`)}
      function pick(db, table, id) { return db.selectFrom(table).selectAll().where('id', '=', id).forUpdate().execute() }`],
  ])('finds %s', (_way, body, parts) => {
    expect(problems(made(body, parts).locks, {})).toHaveLength(1)
  })

  it('finds each statement of one function', () => {
    const { locks } = made(inside(`await db.query('${ROW} FOR UPDATE', [id]); await db.query('${ROW} FOR SHARE', [end])`))
    expect(problems(locks, { [`${FILE} | take`]: 'one of the two' })).toEqual([`${FILE} | take (2), line 1: ${ROW} FOR SHARE`])
  })

  it('finds a statement in a file of SQL', () => {
    const file = 'packages/core-backend/migrations/made-up.sql'
    const { locks, writes } = find({ [file]: `-- LOCK TABLE approval_instances;\nSELECT 1;\nLOCK TABLE approval_instances IN SHARE MODE;\nUPDATE approval_instances SET version = 1;` }, [file])
    expect([locks.length, writes.length]).toEqual([1, 1])
  })

  it.each([
    ['a plain read', query(`'${ROW}'`)],
    ['a read with parts that are values', query('`SELECT * FROM approval_instances WHERE org_id = $${end} ORDER BY id LIMIT $${lock + 1}`')],
    ['a read with a condition on the organization', query(`\`${ROW}\${approvalInstanceOrgCondition(end, 'i', [])}\``)],
    ['a number that is handed in', query('`SELECT COUNT(*) FROM approval_instances ${end}`')],
    ['a read beside a function with a lock', `${inside(`return db.query('${ROW}', [id])`)}
      const ending = (lock) => lock ? 'FOR UPDATE' : ''`],
    ['a lock on another table', inside(`await db.query('${ROW}', [id]); return db.query('SELECT * FROM approval_assignments WHERE instance_id = $1 FOR UPDATE', [id])`)],
    ['a table whose name only begins the same', query(`'SELECT * FROM approval_instances_archive WHERE id = $1 FOR UPDATE'`)],
    ['words in a comment', `// ${ROW} FOR UPDATE\n${query(`\`${ROW} -- FOR UPDATE\``)}`],
  ])('leaves %s alone', (_way, body) => {
    expect(made(body)).toMatchObject({ locks: [], writes: [] })
  })

  it.each([
    ['an UPDATE', query(`'UPDATE approval_instances SET version = 2 WHERE id = $1'`)],
    ['a DELETE', query(`'DELETE FROM public.approval_instances WHERE id = $1'`)],
    ['an upsert', query(`'INSERT INTO approval_instances (id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET version = 2'`)],
    ['an UPDATE by a query builder', inside(`return db.updateTable('approval_instances').set({ version: 2 }).where('id', '=', id).execute()`)],
    ['a DELETE by a query builder', inside(`return db.deleteFrom('approval_instances').where('id', '=', id).execute()`)],
  ])('finds %s without the loader before it', (_way, body) => {
    expect(made(body).writes).toHaveLength(1)
    expect(made(body.replace('{ return', `{ await lockApprovalInstance(db, 'any', id, end); return`)).writes).toEqual([])
  })

  it('finds code that takes the statements of a migration', () => {
    const migration = `${MIGRATIONS}zzzz-made-up.ts`
    const writers = (importing: string, statement: string) =>
      find({ [FILE]: importing, [migration]: `export const AGAIN = ['${statement}']` }, [FILE, migration]).writes.map(site => site.at)
    const fill = 'UPDATE approval_instances i SET org_id = $1'
    for (const importing of [`import { AGAIN } from '../db/migrations/zzzz-made-up'`, `import * as m from '../db/migrations/zzzz-made-up.js'`,
      `const { AGAIN } = await import('../db/migrations/zzzz-made-up')`, `const { AGAIN } = require('../db/migrations/zzzz-made-up')`,
      `export { AGAIN } from '../db/migrations/zzzz-made-up'`]) expect(writers(importing, fill), importing).toEqual([`${FILE} | zzzz-made-up.ts`])
    expect(writers(`import { AGAIN } from '../db/migrations/zzzz-made-up'`, 'UPDATE approval_templates SET org_id = $1')).toEqual([])
    expect(writers('export const nothing = 1', fill)).toEqual([])
  })

  it('finds a call of the loader without an organization', () => {
    const calls = (access: string) => unbound(made(inside(`return lockApprovalInstance<Row>(db, 'any', id${access})`)).calls)
    for (const access of ['', ', {}', ', { }', ', undefined', ', null']) expect(calls(access), access).toHaveLength(1)
    for (const access of [', actor', ', { actingOrgId: end }']) expect(calls(access), access).toEqual([])
  })

  it('finds an entry of a list that nothing needs', () => {
    expect(problems([], { 'a | b': 'a reason' })).toEqual(['listed, but not there: a | b'])
  })
})
