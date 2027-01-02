import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import * as gate from '../../src/approvals/approval-cancel-round-central-decision-gate'

/**
 * AOI-12 (attendance org isolation, decision D15 (a)) — the cancel-round central-decision gate, pinned
 * without a database:
 *
 *   1. the capability leaf: a request counts as dispatched by the entry port only when it is the very
 *      object that was registered, and only for the engine instance it was registered for;
 *   2. where the approval service calls the gate (order inside `dispatchAction`), that the call is a
 *      statement no caller, role or request field can skip, and the gate's whole body: what it does
 *      before it reads anything, and that nothing else is in it;
 *   3. a census: the registration is called once in production, by the entry port, and the check once,
 *      by the approval service. A second registration anywhere would be a second door. So would a
 *      second production caller of the dispatcher that registers, or of the factory that mints the port.
 *
 * The behaviour itself (four doors, both switch states) is in the real-DB suite
 * `tests/integration/attendance-cancel-round-decision-session-org.db.test.ts`.
 */

const REPO_ROOT = join(__dirname, '../../../..')
const LEAF_FILE = join('packages', 'core-backend', 'src', 'approvals', 'approval-cancel-round-central-decision-gate.ts')
const ENTRY_PORT_FILE = join('packages', 'core-backend', 'src', 'approvals', 'approval-cancel-round-entry-port.ts')
const SERVICE_FILE = join('packages', 'core-backend', 'src', 'services', 'ApprovalProductService.ts')
const SERVER_ENTRY_FILE = join('packages', 'core-backend', 'src', 'index.ts')

const GRANT = 'grantCancelRoundEntryPortDispatchV1'
const CHECK = 'isCancelRoundEntryPortDispatchV1'
const HELPER = 'assertCancelRoundCentralDecisionAllowed'
/** The entry port's one dispatch path: it builds the request, registers it, and hands it to the service. */
const DISPATCHER = 'dispatchOnLatestCancelRound'
/** The factory that mints the entry port the host hands to the attendance plugin. */
const FACTORY = 'buildApprovalCancelRoundEntryPort'

const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

/** Removes block and line comments (a text stripper; the census below reads the syntax tree instead). */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
}

const squash = (text: string) => text.replace(/\s+/g, ' ').trim()

/** A node's own source text with comments removed and whitespace squashed: layout never moves a pin. */
const textOf = (node: ts.Node, tree: ts.SourceFile) => squash(stripComments(node.getText(tree)))

const parse = (rel: string, source: string) => ts.createSourceFile(rel, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)

const hasModifier = (node: ts.HasModifiers, kind: ts.SyntaxKind) => (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind)

describe('AOI-12 capability leaf', () => {
  it('names the refusal with one stable code and a values-free message', () => {
    expect(gate.CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE).toBe('ATTENDANCE_CANCEL_ROUND_CENTRAL_DECISION_UNSUPPORTED')
    expect(gate.CANCEL_ROUND_CENTRAL_DECISION_REFUSED_MESSAGE).toBe('This cancellation is handled in the attendance application')
    expect(Object.keys(gate).sort()).toEqual([
      'CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE',
      'CANCEL_ROUND_CENTRAL_DECISION_REFUSED_MESSAGE',
      GRANT,
      CHECK,
    ])
  })

  it('recognises only the registered object, and only for the instance it was registered for', () => {
    const request = { action: 'reject', comment: 'no' }
    expect(gate.isCancelRoundEntryPortDispatchV1(request, 'round-a')).toBe(false)
    gate.grantCancelRoundEntryPortDispatchV1(request, 'round-a')
    expect(gate.isCancelRoundEntryPortDispatchV1(request, 'round-a')).toBe(true)
    expect(gate.isCancelRoundEntryPortDispatchV1(request, 'round-b')).toBe(false)
    expect(gate.isCancelRoundEntryPortDispatchV1(request, '')).toBe(false)
    expect(gate.isCancelRoundEntryPortDispatchV1(request, 'ROUND-A')).toBe(false)
  })

  it('a copy of a registered object is not registered, however it was copied', () => {
    const request = { action: 'approve', comment: 'ok' }
    gate.grantCancelRoundEntryPortDispatchV1(request, 'round-a')
    const copies: unknown[] = [
      { ...request },
      JSON.parse(JSON.stringify(request)),
      Object.assign({}, request),
      Object.create(Object.getPrototypeOf(request), Object.getOwnPropertyDescriptors(request)),
      structuredClone(request),
      Object.create(request),
      new Proxy(request, {}),
    ]
    for (const copy of copies) expect(gate.isCancelRoundEntryPortDispatchV1(copy, 'round-a')).toBe(false)
    // The registration left nothing on the object for a copy to carry.
    expect(Reflect.ownKeys(request)).toEqual(['action', 'comment'])
    expect(JSON.stringify(request)).toBe('{"action":"approve","comment":"ok"}')
    expect(gate.isCancelRoundEntryPortDispatchV1(request, 'round-a')).toBe(true)
  })

  it('nothing that is not an object is ever recognised', () => {
    for (const value of [null, undefined, '', 'round-a', 0, 1, true, Symbol('request'), BigInt(10), () => undefined]) {
      expect(gate.isCancelRoundEntryPortDispatchV1(value, 'round-a')).toBe(false)
    }
  })

  it('a registration names one instance: registering the same object again moves it', () => {
    const request = { action: 'revoke' }
    gate.grantCancelRoundEntryPortDispatchV1(request, 'round-a')
    gate.grantCancelRoundEntryPortDispatchV1(request, 'round-b')
    expect(gate.isCancelRoundEntryPortDispatchV1(request, 'round-a')).toBe(false)
    expect(gate.isCancelRoundEntryPortDispatchV1(request, 'round-b')).toBe(true)
  })

  it('is a leaf: no import, no environment read, and its registry is a private weak map', () => {
    const source = read(LEAF_FILE)
    const code = stripComments(source)
    expect(code).not.toMatch(/\bimport\b|\brequire\s*\(/)
    expect(code).not.toContain('process.env')
    expect(squash(code)).toContain('const entryPortDispatches = new WeakMap<object, string>()')
    expect(code).not.toMatch(/export\s+(const|let|var)\s+entryPortDispatches\b/)
    expect(code.match(/entryPortDispatches/g)).toHaveLength(3)
    // Neither the org-isolation discovery scan nor the route-closure scan may pick this file up.
    expect(source).not.toContain('attendance_')
    expect(source).not.toMatch(/addRoute\s*\(/)
  })

  it('is closed: two constants, one private registry, two functions, and the exact body of each function', () => {
    // The behaviour tests above try the copies they know of. This pins the text, so a check relaxed
    // in a way no test here thought of (another key, another field of the request, another lookup)
    // still has to change this file.
    const tree = parse(LEAF_FILE, read(LEAF_FILE))
    const shape = tree.statements.map((statement) => {
      if (ts.isVariableStatement(statement)) {
        const keyword = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0 ? 'const' : 'not const'
        const names = statement.declarationList.declarations.map((declaration) => declaration.name.getText(tree)).join(', ')
        return `${hasModifier(statement, ts.SyntaxKind.ExportKeyword) ? 'export ' : ''}${keyword} ${names}`
      }
      if (ts.isFunctionDeclaration(statement)) {
        return `${hasModifier(statement, ts.SyntaxKind.ExportKeyword) ? 'export ' : ''}function ${statement.name?.text}`
      }
      return `unexpected statement: ${textOf(statement, tree).slice(0, 80)}`
    })
    expect(shape).toEqual([
      'export const CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE',
      'export const CANCEL_ROUND_CENTRAL_DECISION_REFUSED_MESSAGE',
      'const entryPortDispatches',
      `export function ${GRANT}`,
      `export function ${CHECK}`,
    ])
    const functionNamed = (name: string) =>
      tree.statements.find((statement): statement is ts.FunctionDeclaration => ts.isFunctionDeclaration(statement) && statement.name?.text === name)!
    const grant = functionNamed(GRANT)
    expect(grant.parameters.map((parameter) => textOf(parameter, tree))).toEqual(['request: object', 'engineInstanceId: string'])
    expect(textOf(grant.body!, tree)).toBe('{ entryPortDispatches.set(request, engineInstanceId) }')
    const check = functionNamed(CHECK)
    expect(check.parameters.map((parameter) => textOf(parameter, tree))).toEqual(['request: unknown', 'engineInstanceId: string'])
    expect(textOf(check.body!, tree)).toBe(
      "{ if (typeof request !== 'object' || request === null) return false "
        + 'const grantedFor = entryPortDispatches.get(request) '
        + "return typeof grantedFor === 'string' && grantedFor === engineInstanceId }",
    )
  })
})

describe('AOI-12 gate placement in the approval service', () => {
  const service = read(SERVICE_FILE)
  const start = service.indexOf('  async dispatchAction(')
  const end = service.indexOf('      await cleanup?.rollbackAfterError()', start)
  const body = service.slice(start, end)
  const GATE_CALL = `await ${HELPER}(client, instance, request)`
  const ROW_LOCK = "await lockApprovalInstance<ApprovalInstanceRow>(client, 'platform', id, actor)"
  const offsets = {
    rowRead: body.indexOf(ROW_LOCK),
    attendanceGuard: body.indexOf('await guardAttendanceCentralMutationOrThrow(client, instance)'),
    versionPrecondition: body.indexOf('request.expectedVersion !== undefined'),
    verbGate: body.indexOf('assertCancelRoundActionAllowed(instance, request.action)'),
    gate: body.indexOf(GATE_CALL),
    requester: body.indexOf('assertCancelRoundRequesterNotDeciding(instance, request.action, actor.userId)'),
    runtimeCheck: body.indexOf("'APPROVAL_RUNTIME_UNSUPPORTED'"),
    seatCheck: body.indexOf("if (request.action !== 'revoke' && !actorCanAct)"),
  }

  it('finds the dispatch body and every anchor in it', () => {
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    for (const [name, offset] of Object.entries(offsets)) expect(offset, name).toBeGreaterThan(-1)
  })

  it('order: row lock, attendance guard, version precondition, verb gate, THE GATE, requester answer, runtime check, seat check', () => {
    const order = Object.entries(offsets).sort((a, b) => a[1] - b[1]).map(([name]) => name)
    expect(order).toEqual([
      'rowRead',
      'attendanceGuard',
      'versionPrecondition',
      'verbGate',
      'gate',
      'requester',
      'runtimeCheck',
      'seatCheck',
    ])
  })

  it('the gate is declared once and called once, awaited, inside the dispatch', () => {
    const tree = ts.createSourceFile(SERVICE_FILE, service, ts.ScriptTarget.ES2022, false, ts.ScriptKind.TS)
    let declarations = 0
    const calls: number[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === HELPER) declarations += 1
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === HELPER) {
        calls.push(node.getStart(tree))
      }
      ts.forEachChild(node, visit)
    }
    visit(tree)
    expect(declarations).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toBe(start + offsets.gate + 'await '.length)
    expect(stripComments(service).split(`${HELPER}(`).length - 1).toBe(2)
    expect(body.split(GATE_CALL).length - 1).toBe(1)
  })

  it('the gate call is unconditional: a statement of its own in the one try block of the dispatch, whoever the caller is', () => {
    // The text pins above still hold when the call is wrapped (`if (...) await gate(...)`, `x || await
    // gate(...)`, a callback, a try of its own). This reads the syntax tree from the method down:
    // the call must be one of the try block's own statements, so no caller, role or request field
    // decides whether it runs.
    const tree = parse(SERVICE_FILE, service)
    const methods: ts.MethodDeclaration[] = []
    const everyCall: ts.CallExpression[] = []
    const scan = (node: ts.Node): void => {
      if (ts.isMethodDeclaration(node) && node.name.getText(tree) === 'dispatchAction') methods.push(node)
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === HELPER) everyCall.push(node)
      ts.forEachChild(node, scan)
    }
    scan(tree)
    expect(methods).toHaveLength(1)
    const [method] = methods
    expect(ts.isClassDeclaration(method.parent) && method.parent.name?.text).toBe('ApprovalProductService')
    expect(method.parameters.map((parameter) => textOf(parameter.name, tree))).toEqual([
      'id',
      'request',
      '{ inboxDecision, ...actor }',
      'settlementCoordinationHandover',
    ])
    const attempts = method.body!.statements.filter(ts.isTryStatement)
    expect(attempts).toHaveLength(1)
    const statements = attempts[0].tryBlock.statements

    const gateCallOf = (statement: ts.Statement): ts.CallExpression | null => {
      if (!ts.isExpressionStatement(statement) || !ts.isAwaitExpression(statement.expression)) return null
      const awaited = statement.expression.expression
      return ts.isCallExpression(awaited) && ts.isIdentifier(awaited.expression) && awaited.expression.text === HELPER ? awaited : null
    }
    const gateStatements = statements.filter((statement) => gateCallOf(statement) !== null)
    expect(gateStatements, 'exactly one statement of the try block is `await gate(...)`').toHaveLength(1)
    const call = gateCallOf(gateStatements[0])!
    // It is handed the locked client, the locked row and the dispatch's own request, as bare names.
    expect(call.arguments.map((argument) => (ts.isIdentifier(argument) ? argument.text : `not a bare name: ${textOf(argument, tree)}`))).toEqual([
      'client',
      'instance',
      'request',
    ])
    // ... and it is the only call to the helper in the file (compared by position, not by node).
    expect(everyCall.map((node) => node.getStart(tree))).toEqual([call.getStart(tree)])

    // Before the gate the try block is left only by a refusal that is thrown: nothing returns, and
    // there is no loop to break out of. Bodies of nested functions are not part of this path.
    const exits: string[] = []
    const findExits = (node: ts.Node): void => {
      if (ts.isFunctionLike(node)) return
      if (ts.isReturnStatement(node) || ts.isBreakStatement(node) || ts.isContinueStatement(node)) exits.push(textOf(node, tree))
      ts.forEachChild(node, findExits)
    }
    const before = statements.slice(0, statements.indexOf(gateStatements[0]))
    expect(before.length).toBeGreaterThan(0)
    for (const statement of before) findExits(statement)
    expect(exits).toEqual([])
  })

  it('no write statement and no inline query sits between the instance row lock and the gate', () => {
    const between = stripComments(body.slice(offsets.rowRead + ROW_LOCK.length, offsets.gate))
    expect(between.match(/\b(INSERT|UPDATE|DELETE)\b/g)).toBeNull()
    expect(between).not.toMatch(/client\s*\.\s*query\b/)
  })

  describe('the helper', () => {
    const helperAt = service.indexOf(`async function ${HELPER}(`)
    const helper = service.slice(helperAt, service.indexOf('\n}\n', helperAt) + 3)
    const code = stripComments(helper)

    it('returns before any statement unless: a cancel round, one of the three verbs, enforcement on, not the port', () => {
      expect(helperAt).toBeGreaterThan(-1)
      const steps = [
        'if (!isCancelRoundInstance(instance)) return',
        "if (request.action !== 'approve' && request.action !== 'reject' && request.action !== 'revoke') return",
        'if (!readAttendanceSessionOrgEnforceFlagV1()) return',
        `if (${CHECK}(request, instance.id)) return`,
        'await client.query',
        // AOI-14: no original found is refused before the loop (the first of the two refusals).
        'if (originals.rows.length === 0)',
        'throw new ServiceError(',
        'classifyAttendanceRequestForInstanceV1(',
      ]
      const at = steps.map((step) => code.indexOf(step))
      for (const [index, offset] of at.entries()) expect(offset, steps[index]).toBeGreaterThan(-1)
      expect([...at].sort((a, b) => a - b)).toEqual(at)
      for (const step of steps.slice(0, 6)) expect(code.split(step).length - 1, step).toBe(1)
      expect(code.split('throw new ServiceError(').length - 1).toBe(2)
    })

    it('is closed: three parameters, four bare early returns with exactly these conditions, one read, the zero-row refusal, one loop, nothing else', () => {
      // The ordered-steps pin above does not see a statement ADDED between its steps, so one more
      // early return (keyed on the caller, or on a field of the request a client fills in) would pass
      // it. Here the whole body is pinned on the syntax tree.
      const tree = parse(SERVICE_FILE, service)
      const declarations = tree.statements.filter(
        (statement): statement is ts.FunctionDeclaration => ts.isFunctionDeclaration(statement) && statement.name?.text === HELPER,
      )
      expect(declarations).toHaveLength(1)
      const [declaration] = declarations
      // Private to the module, and the caller is not among its parameters: it cannot tell callers apart.
      expect((ts.getModifiers(declaration) ?? []).map((modifier) => modifier.getText(tree))).toEqual(['async'])
      expect(declaration.parameters.map((parameter) => textOf(parameter, tree))).toEqual([
        "client: Pick<ApprovalDbClient, 'query'>",
        'instance: { id: string; workflow_key?: string | null }',
        'request: ApprovalActionRequest',
      ])

      const statements = [...declaration.body!.statements]
      expect(statements).toHaveLength(7)
      const guards = statements.slice(0, 4)
      for (const guard of guards) {
        const bareEarlyReturn =
          ts.isIfStatement(guard)
          && guard.elseStatement === undefined
          && ts.isReturnStatement(guard.thenStatement)
          && guard.thenStatement.expression === undefined
        expect(bareEarlyReturn, textOf(guard, tree)).toBe(true)
      }
      expect(guards.map((guard) => textOf((guard as ts.IfStatement).expression, tree))).toEqual([
        '!isCancelRoundInstance(instance)',
        "request.action !== 'approve' && request.action !== 'reject' && request.action !== 'revoke'",
        '!readAttendanceSessionOrgEnforceFlagV1()',
        `${CHECK}(request, instance.id)`,
      ])
      expect(ts.isVariableStatement(statements[4])).toBe(true)
      expect(textOf(statements[4], tree)).toBe(
        'const originals = await client.query<{ id: string; workflow_key: string | null; business_key: string | null }>( '
          + '`SELECT o.id, o.workflow_key, o.business_key FROM approval_rounds r JOIN approval_instances o ON o.id = r.document_id '
          + 'WHERE r.engine_instance_id = $1`, [instance.id], )',
      )
      expect(ts.isIfStatement(statements[5])).toBe(true)
      expect(textOf(statements[5], tree)).toBe(
        'if (originals.rows.length === 0) { '
          + 'throw new ServiceError( CANCEL_ROUND_CENTRAL_DECISION_REFUSED_MESSAGE, 409, CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE, ) '
          + '}',
      )
      expect(ts.isForOfStatement(statements[6])).toBe(true)
      expect(textOf(statements[6], tree)).toBe(
        'for (const original of originals.rows) { '
          + "const classification = await classifyAttendanceRequestForInstanceV1(client, original, { lock: 'none' }) "
          + "if (classification.kind === 'attendance') { "
          + 'throw new ServiceError( CANCEL_ROUND_CENTRAL_DECISION_REFUSED_MESSAGE, 409, CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE, ) '
          + '} }',
      )

      // The whole body, counted: the four early returns and the two refusals are its only exits.
      const counts = { returns: 0, ifs: 0, throws: 0, loops: 0, otherBranchesOrExits: 0, nestedFunctions: 0 }
      const requestUses: string[] = []
      const count = (node: ts.Node): void => {
        if (ts.isReturnStatement(node)) counts.returns += 1
        else if (ts.isIfStatement(node)) counts.ifs += 1
        else if (ts.isThrowStatement(node)) counts.throws += 1
        else if (ts.isForOfStatement(node)) counts.loops += 1
        else if (ts.isFunctionLike(node)) counts.nestedFunctions += 1
        else if (
          ts.isConditionalExpression(node) || ts.isSwitchStatement(node) || ts.isTryStatement(node) || ts.isLabeledStatement(node)
          || ts.isBreakStatement(node) || ts.isContinueStatement(node) || ts.isIterationStatement(node, false)
        ) {
          counts.otherBranchesOrExits += 1
        }
        if (ts.isIdentifier(node) && node.text === 'request') requestUses.push(textOf(node.parent, tree))
        ts.forEachChild(node, count)
      }
      count(declaration.body!)
      expect(counts).toEqual({ returns: 4, ifs: 6, throws: 2, loops: 1, otherBranchesOrExits: 0, nestedFunctions: 0 })
      // Of the request, only the verb is read; the object itself goes to the capability check and
      // nowhere else. No other field of it (comment, targets, anything a client sends) is consulted.
      expect(requestUses).toEqual(['request.action', 'request.action', 'request.action', `${CHECK}(request, instance.id)`])
    })

    it('reads the switch through the canonical reader only', () => {
      expect(code).not.toContain('process.env')
      expect(code.split('readAttendanceSessionOrgEnforceFlagV1()').length - 1).toBe(1)
      expect(service).toContain("import { readAttendanceSessionOrgEnforceFlagV1 } from '../attendance/notification-membership'")
      expect(stripComments(service)).not.toMatch(/process\s*\.\s*env\s*\.\s*ATTENDANCE_SESSION_ORG_ENFORCE_V1/)
    })

    it('identifies the original in one statement of its own: no row lock, no outcome filter, no round count', () => {
      expect(code.split('client.query').length - 1).toBe(1)
      const sql = /client\.query<[^>]*>\(\s*`([^`]*)`/.exec(code)
      expect(sql).not.toBeNull()
      expect(squash(sql![1])).toBe(
        'SELECT o.id, o.workflow_key, o.business_key FROM approval_rounds r JOIN approval_instances o ON o.id = r.document_id WHERE r.engine_instance_id = $1',
      )
      expect(code).toContain("classifyAttendanceRequestForInstanceV1(client, original, { lock: 'none' })")
      expect(code).not.toMatch(/\bFOR\s+(NO\s+KEY\s+UPDATE|KEY\s+SHARE|UPDATE|SHARE)\b/i)
      expect(code).not.toContain('for_update')
      expect(code).not.toContain('classifyAndLockAttendanceRequestForInstance')
      expect(code).not.toMatch(/outcome/i)
      // No round count: the one length comparison is the AOI-14 "no original found" refusal.
      expect(squash(code).match(/\S+\.length\s*(?:!==|===|>=|<=|>|<)\s*\S+/g)).toEqual(['(originals.rows.length === 0)'])
    })

    it('AOI-14 fails closed on zero rows: no original found is refused with the classified refusal, before any classification', () => {
      // The read can come back empty only when no round row names this instance as its engine (a link
      // the application writes with the instance and never removes). The gate then cannot tell what the
      // round cancels, so it refuses, with exactly the throw the attendance classification uses.
      const tree = parse(SERVICE_FILE, service)
      const declaration = tree.statements.find(
        (statement): statement is ts.FunctionDeclaration => ts.isFunctionDeclaration(statement) && statement.name?.text === HELPER,
      )!
      const statements = declaration.body!.statements
      const readAt = statements.findIndex((statement) => ts.isVariableStatement(statement) && textOf(statement, tree).startsWith('const originals = await client.query'))
      expect(readAt).toBe(4)
      const zeroRows = statements[readAt + 1]
      expect(ts.isIfStatement(zeroRows) && zeroRows.elseStatement === undefined).toBe(true)
      const { expression, thenStatement } = zeroRows as ts.IfStatement
      expect(textOf(expression, tree)).toBe('originals.rows.length === 0')
      expect(ts.isBlock(thenStatement) && thenStatement.statements.length).toBe(1)
      const refusal = (thenStatement as ts.Block).statements[0]
      expect(ts.isThrowStatement(refusal)).toBe(true)
      // The same refusal as the classified one: one code, one message, one status.
      const throws: string[] = []
      const collect = (node: ts.Node): void => {
        if (ts.isThrowStatement(node)) throws.push(textOf(node, tree))
        ts.forEachChild(node, collect)
      }
      collect(statements[readAt + 2])
      expect(throws).toEqual([textOf(refusal, tree)])
      expect(textOf(refusal, tree)).toBe(
        'throw new ServiceError( CANCEL_ROUND_CENTRAL_DECISION_REFUSED_MESSAGE, 409, CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE, )',
      )
      // Still behind the switch: every early return comes before the read, so with the switch off
      // neither the read nor this refusal is reached.
      expect(statements.slice(0, readAt).every((statement) => ts.isIfStatement(statement) && ts.isReturnStatement(statement.thenStatement))).toBe(true)
    })

    it('AOI-14 verb cross-pin: the gate handles exactly the allowed cancel-round verbs except comment', () => {
      // The verb gate's allowed set and the three verbs this gate refuses, both read from the source. A
      // verb added to the allowed set without being gated here, or removed from either list, turns this red.
      const tree = parse(SERVICE_FILE, service)
      const allowedDeclarations: ts.VariableDeclaration[] = []
      const scan = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'CANCEL_ROUND_ALLOWED_ACTIONS') allowedDeclarations.push(node)
        ts.forEachChild(node, scan)
      }
      scan(tree)
      expect(allowedDeclarations).toHaveLength(1)
      const initializer = allowedDeclarations[0].initializer!
      expect(ts.isNewExpression(initializer) && textOf(initializer.expression, tree)).toBe('Set')
      const [list] = (initializer as ts.NewExpression).arguments ?? []
      expect(list && ts.isArrayLiteralExpression(list)).toBe(true)
      const allowed = (list as ts.ArrayLiteralExpression).elements.map((element) =>
        ts.isStringLiteral(element) ? element.text : `not a string literal: ${textOf(element, tree)}`,
      )

      const declaration = tree.statements.find(
        (statement): statement is ts.FunctionDeclaration => ts.isFunctionDeclaration(statement) && statement.name?.text === HELPER,
      )!
      const verbGuard = declaration.body!.statements[1] as ts.IfStatement
      const gated: string[] = []
      const readVerbs = (node: ts.Expression): void => {
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
          readVerbs(node.left)
          readVerbs(node.right)
          return
        }
        if (
          ts.isBinaryExpression(node)
          && node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
          && textOf(node.left, tree) === 'request.action'
          && ts.isStringLiteral(node.right)
        ) {
          gated.push(node.right.text)
          return
        }
        gated.push(`not a verb comparison: ${textOf(node, tree)}`)
      }
      readVerbs(verbGuard.expression)

      // Comment stays open on the central route (real-DB A7); it is the only allowed verb not gated.
      // Compared as sets: reordering either list is not a change.
      const NOT_GATED = ['comment']
      const sorted = (verbs: string[]) => [...verbs].sort()
      expect(sorted(gated)).toEqual(['approve', 'reject', 'revoke'])
      expect(sorted(allowed)).toEqual(['approve', 'comment', 'reject', 'revoke'])
      expect(sorted(gated)).toEqual(sorted(allowed.filter((verb) => !NOT_GATED.includes(verb))))

      // The verb gate lets a verb through only when it is in that set: its allow condition is exactly
      // the set lookup. Where the dispatch calls the verb gate is not pinned here; the real-DB outlet
      // suite covers it (its action-gate case and its allow-set member pin).
      const verbGate = tree.statements.find(
        (statement): statement is ts.FunctionDeclaration =>
          ts.isFunctionDeclaration(statement) && statement.name?.text === 'assertCancelRoundActionAllowed',
      )
      expect(verbGate).toBeDefined()
      const verbGateBody = verbGate!.body!.statements
      expect(verbGateBody).toHaveLength(2)
      const allow = verbGateBody[0]
      expect(ts.isIfStatement(allow) && allow.elseStatement === undefined && ts.isReturnStatement(allow.thenStatement)).toBe(true)
      expect(textOf((allow as ts.IfStatement).expression, tree)).toBe('!isCancelRoundInstance(instance) || CANCEL_ROUND_ALLOWED_ACTIONS.has(action)')
      const refusal = verbGateBody[1]
      expect(ts.isThrowStatement(refusal) && textOf(refusal.expression, tree).startsWith('new CancelRoundOutletForbiddenError(')).toBe(true)
      // The set is read there and nowhere else.
      expect(stripComments(service).match(/\bCANCEL_ROUND_ALLOWED_ACTIONS\b/g)).toHaveLength(2)
    })

    it('refuses on the classification alone, with or without a request row, and never consults the lock resolver', () => {
      expect(code).toContain("if (classification.kind === 'attendance') {")
      expect(code).not.toContain('classification.request')
      expect(code).not.toContain('resolveCancelRoundRolloutLockRequirementV1')
      expect(code).not.toContain('rolloutLock')
      expect(squash(code)).toContain(
        'throw new ServiceError( CANCEL_ROUND_CENTRAL_DECISION_REFUSED_MESSAGE, 409, CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE, )',
      )
    })
  })

  it('the lock resolver is untouched: the action axis is still its first statement and it is called exactly twice', () => {
    const resolverAt = service.indexOf('export async function resolveCancelRoundRolloutLockRequirementV1(')
    expect(resolverAt).toBeGreaterThan(-1)
    const opening = service.indexOf('{\n', service.indexOf('): Promise<CancelRoundRolloutLockRequirementV1>', resolverAt))
    const firstStatement = stripComments(service.slice(opening + 1, opening + 400)).trim().split('\n')[0]
    expect(firstStatement).toBe("if (action !== 'approve') return { kind: 'none' }")
    expect(service.split('resolveCancelRoundRolloutLockRequirementV1(client, id, request.action)').length - 1).toBe(2)
    expect(stripComments(service).split('resolveCancelRoundRolloutLockRequirementV1').length - 1).toBe(3)
  })
})

describe('AOI-12 the entry port registers the very request it dispatches', () => {
  const port = read(ENTRY_PORT_FILE)

  it('one const object literal, registered for the round instance, then handed over as the second of three arguments', () => {
    const tree = ts.createSourceFile(ENTRY_PORT_FILE, port, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
    const grants: ts.CallExpression[] = []
    const dispatches: ts.CallExpression[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        if (ts.isIdentifier(node.expression) && node.expression.text === GRANT) grants.push(node)
        if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'dispatchAction') dispatches.push(node)
      }
      ts.forEachChild(node, visit)
    }
    visit(tree)
    expect(grants).toHaveLength(1)
    expect(dispatches).toHaveLength(1)
    const [grant] = grants
    const [dispatch] = dispatches
    expect(grant.arguments.map((argument) => argument.getText(tree))).toEqual(['dispatchRequest', 'row.engine_instance_id'])
    expect(dispatch.arguments).toHaveLength(3)
    expect(dispatch.arguments[0].getText(tree)).toBe('row.engine_instance_id')
    expect(dispatch.arguments[1].getText(tree)).toBe('dispatchRequest')
    expect(grant.getStart(tree)).toBeLessThan(dispatch.getStart(tree))
    // Same enclosing function, and the name is a const bound to an object literal there.
    const enclosing = (node: ts.Node): ts.Node => {
      let current = node.parent
      while (current && !ts.isFunctionLike(current)) current = current.parent
      return current
    }
    expect(enclosing(grant)).toBe(enclosing(dispatch))
    const declarations: ts.VariableDeclaration[] = []
    const collect = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'dispatchRequest') declarations.push(node)
      ts.forEachChild(node, collect)
    }
    collect(enclosing(grant))
    expect(declarations).toHaveLength(1)
    expect(declarations[0].initializer && ts.isObjectLiteralExpression(declarations[0].initializer)).toBe(true)
    expect((declarations[0].parent.flags & ts.NodeFlags.Const) !== 0).toBe(true)
    expect(stripComments(port).match(/\bdispatchRequest\b/g)).toHaveLength(3)
  })
})

// ── census ──────────────────────────────────────────────────────────────────────────────────────

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.cjs', '.mjs', '.vue']
const AST_EXTENSIONS = ['.ts', '.tsx', '.js', '.cjs', '.mjs']
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', '.turbo', '.next', '.vite'])
const TEST_PATH_MARKERS = [`${sep}tests${sep}`, `${sep}test${sep}`, `${sep}__tests__${sep}`, `${sep}e2e${sep}`, '.test.', '.spec.']
/** A walk that finds nothing would make every "zero" below true; the real count is several thousand. */
const MIN_PRODUCTION_FILES = 1500

function walk(dir: string, out: string[]): void {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue
    const full = join(dir, entry)
    let stats
    try {
      stats = statSync(full)
    } catch {
      continue
    }
    if (stats.isDirectory()) walk(full, out)
    else if (SOURCE_EXTENSIONS.some((extension) => entry.endsWith(extension))) out.push(full)
  }
}

const isTestPath = (rel: string) => TEST_PATH_MARKERS.some((marker) => `${sep}${rel}`.includes(marker))

function scriptKindFor(rel: string): ts.ScriptKind {
  if (rel.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (rel.endsWith('.ts')) return ts.ScriptKind.TS
  return ts.ScriptKind.JS
}

type Census = { calls: number; declarations: number; references: number; stringDispatch: boolean }

/**
 * Syntax-tree census of one name in one file: calls (`name(...)`, `x.name(...)`), declarations,
 * every other identifier reference (an alias, a re-export, `.call` / `.apply` / `.bind` receivers),
 * and a string or template literal that is exactly the name (string-keyed dispatch).
 */
function census(rel: string, code: string, name: string): Census {
  const tree = ts.createSourceFile(rel, code, ts.ScriptTarget.ES2022, false, scriptKindFor(rel))
  const result: Census = { calls: 0, declarations: 0, references: 0, stringDispatch: false }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      if ((ts.isIdentifier(callee) && callee.text === name) || (ts.isPropertyAccessExpression(callee) && callee.name.text === name)) {
        result.calls += 1
      }
    }
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name) && node.name.text === name) {
      result.declarations += 1
    }
    if (ts.isIdentifier(node) && node.text === name) result.references += 1
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === name) result.stringDispatch = true
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return result
}

/** The production files under the four roots and their text, walked once for every census below. */
let productionTree: { production: string[]; sources: Map<string, string> } | null = null
function readProductionTree() {
  if (productionTree) return productionTree
  const files: string[] = []
  for (const root of ['packages', 'apps', 'plugins', 'scripts']) walk(join(REPO_ROOT, root), files)
  const production = files.map((full) => relative(REPO_ROOT, full)).filter((rel) => !isTestPath(rel))
  productionTree = { production, sources: new Map(production.map((rel) => [rel, readFileSync(join(REPO_ROOT, rel), 'utf8')])) }
  return productionTree
}

describe('AOI-12 census: one registration site, one check site', () => {
  const { production, sources } = readProductionTree()
  const mentioning = (name: string) => production.filter((rel) => sources.get(rel)!.includes(name)).sort()
  const censusOf = (rel: string, name: string) => census(rel, sources.get(rel)!, name)

  it('the walk is real: a population floor, and the three files this slice touches are in it', () => {
    expect(production.length).toBeGreaterThan(MIN_PRODUCTION_FILES)
    for (const rel of [LEAF_FILE, ENTRY_PORT_FILE, SERVICE_FILE]) expect(production, rel).toContain(rel)
    expect(production.some((rel) => rel.startsWith(join('plugins', 'plugin-attendance') + sep))).toBe(true)
    expect(production.some((rel) => rel.startsWith(join('packages', 'core-backend', 'src', 'routes') + sep))).toBe(true)
    expect(production.some((rel) => rel.startsWith(join('packages', 'core-backend', 'src', 'integrations') + sep))).toBe(true)
    expect(SOURCE_EXTENSIONS.filter((extension) => !AST_EXTENSIONS.includes(extension))).toEqual(['.vue'])
  })

  it('positive controls: the census sees a call after a string holding //, an alias, and a string-keyed dispatch', () => {
    expect(census('probe.ts', `const s = "a//b"; ${GRANT}(request, id)`, GRANT)).toMatchObject({ calls: 1, references: 1 })
    expect(census('probe.ts', `port.${GRANT}(request, id)`, GRANT)).toMatchObject({ calls: 1 })
    expect(census('probe.ts', `const again = ${GRANT}; again(request, id)`, GRANT)).toMatchObject({ calls: 0, references: 1 })
    expect(census('probe.ts', `registry['${GRANT}'](request, id)`, GRANT)).toMatchObject({ calls: 0, stringDispatch: true })
    expect(census('probe.ts', `// ${GRANT}(request, id)\nexport function ${GRANT}() {}`, GRANT)).toMatchObject({ calls: 0, declarations: 1 })
    expect(census('probe.cjs', `const { ${GRANT} } = require('./gate'); ${GRANT}(request, id)`, GRANT)).toMatchObject({ calls: 1 })
  })

  it('the registration is named in exactly two production files: its leaf and the entry port', () => {
    // Raw text, comments included: any other mention (even a comment) is a reason to look.
    expect(mentioning(GRANT)).toEqual([ENTRY_PORT_FILE, LEAF_FILE].sort())
    expect(censusOf(LEAF_FILE, GRANT)).toEqual({ calls: 0, declarations: 1, references: 1, stringDispatch: false })
    // The port: one import and one call, nothing else (no alias, no re-export, no second call).
    expect(censusOf(ENTRY_PORT_FILE, GRANT)).toEqual({ calls: 1, declarations: 0, references: 2, stringDispatch: false })
  })

  it('the dispatcher that registers is named in one production file: the entry port, which calls it twice', () => {
    // The registration sits inside the dispatcher, so a production caller anywhere else would dispatch
    // with the port's credential without the attendance routes' session-org lookup in front of it.
    expect(mentioning(DISPATCHER)).toEqual([ENTRY_PORT_FILE])
    // Declared once and called by the port's decide and withdraw: no alias, no re-export, no third call.
    expect(censusOf(ENTRY_PORT_FILE, DISPATCHER)).toEqual({ calls: 2, declarations: 1, references: 3, stringDispatch: false })
  })

  it('the factory that mints the port is named in two production files: the entry port and the server entry, which calls it once', () => {
    expect(mentioning(FACTORY)).toEqual([ENTRY_PORT_FILE, SERVER_ENTRY_FILE].sort())
    expect(censusOf(ENTRY_PORT_FILE, FACTORY)).toEqual({ calls: 0, declarations: 1, references: 1, stringDispatch: false })
    // The server entry: one import and one call, nothing else.
    expect(censusOf(SERVER_ENTRY_FILE, FACTORY)).toEqual({ calls: 1, declarations: 0, references: 2, stringDispatch: false })
  })

  it('no route module, no integration module and no plugin registers a request', () => {
    const forbidden = [
      join('packages', 'core-backend', 'src', 'routes') + sep,
      join('packages', 'core-backend', 'src', 'integrations') + sep,
      `plugins${sep}`,
    ]
    const offenders = mentioning(GRANT).filter((rel) => forbidden.some((prefix) => rel.startsWith(prefix)))
    expect(offenders).toEqual([])
    // The leaf itself is reachable from those trees only for its code constant.
    const importers = production.filter((rel) => rel !== LEAF_FILE && sources.get(rel)!.includes('approval-cancel-round-central-decision-gate')).sort()
    expect(importers).toEqual(
      [ENTRY_PORT_FILE, SERVICE_FILE, join('packages', 'core-backend', 'src', 'integrations', 'dingtalk', 'interactive-card-update.ts')].sort(),
    )
  })

  it('the check is named in exactly two production files: its leaf and the approval service, which calls it once', () => {
    expect(mentioning(CHECK)).toEqual([LEAF_FILE, SERVICE_FILE].sort())
    expect(censusOf(LEAF_FILE, CHECK)).toEqual({ calls: 0, declarations: 1, references: 1, stringDispatch: false })
    expect(censusOf(SERVICE_FILE, CHECK)).toEqual({ calls: 1, declarations: 0, references: 2, stringDispatch: false })
  })

  it('the refusal code is minted in one place: outside the web client the literal lives in the leaf only', () => {
    // A client may name the code to translate it (the web copy table, in a slice of its own); a
    // client cannot mint a refusal. Everything else under the four roots stays pinned to the leaf:
    // the server, every plugin, the other packages and the ops scripts.
    const WEB_CLIENT = join('apps', 'web') + sep
    expect(production.some((rel) => rel.startsWith(WEB_CLIENT))).toBe(true)
    const holders = mentioning(gate.CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE)
    expect(holders.filter((rel) => !rel.startsWith(WEB_CLIENT))).toEqual([LEAF_FILE])
  })
})

// ── AOI-14: the plugin's calls of the entry port ─────────────────────────────────────────────────

const PLUGIN_FILE = join('plugins', 'plugin-attendance', 'index.cjs')
const PLUGIN_TYPES_FILE = join('packages', 'core-backend', 'src', 'types', 'plugin.ts')
/** The host service key the port is injected under (`src/index.ts`), and the plugin's one name for it. */
const PORT_SERVICE = 'approvalCancelRoundEntry'
const PORT = 'cancelRoundEntryPort'
/** The six methods of `ApprovalCancelRoundEntryPort`, and how many times the plugin calls each one. */
const PORT_CALLS: Record<string, number> = {
  canReadDocument: 1,
  readRoundSummary: 2,
  launch: 1,
  decide: 1,
  withdraw: 1,
  listSeatedPendingRounds: 1,
}
/**
 * The two calls that dispatch a decision through the port, and what binds each one. A call is bound
 * when the document id it hands the port is `request.documentInstanceId`, where `request` is the
 * handler's own const from an org-scoped loader called with the path's request id and
 * `tripScope.orgId`, and `tripScope` is the handler's own const from the session-org resolver for its
 * route, each followed by its refusal. The handler is the one registered for that route, behind that
 * permission. Under enforcement the resolver answers the verified session org only (real-DB A14).
 */
const BOUND_CALLS: Record<'decide' | 'withdraw', { route: [string, string, string]; request: string }> = {
  decide: {
    route: ['POST', '/api/attendance/requests/:id/cancel-round/actions', 'attendance:approve'],
    request: 'await loadCancelRoundRequestRow(requestId, tripScope.orgId)',
  },
  withdraw: {
    route: ['POST', '/api/attendance/requests/:id/cancel-round/withdraw', 'attendance:write'],
    request: 'await loadCancelRoundRequestForViewer(requestId, tripScope.orgId, viewerId)',
  },
}

describe('AOI-14 census: the plugin reaches the entry port at two bound decision call sites', () => {
  const source = read(PLUGIN_FILE)
  const tree = ts.createSourceFile(PLUGIN_FILE, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS)

  type Use = { kind: 'declaration' | 'presence' | 'typeof' | 'call' | 'other'; method?: string; node: ts.Node }
  const uses: Use[] = []
  const classify = (node: ts.Identifier): Use => {
    const parent = node.parent
    if (ts.isVariableDeclaration(parent) && parent.name === node) return { kind: 'declaration', node: parent }
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
      const method = parent.name.text
      const outer = parent.parent
      if (ts.isCallExpression(outer) && outer.expression === parent) return { kind: 'call', method, node: outer }
      if (ts.isTypeOfExpression(outer)) return { kind: 'typeof', method, node: outer }
      return { kind: 'other', method, node: parent }
    }
    if (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      return { kind: 'presence', node: parent }
    }
    return { kind: 'other', node: parent }
  }
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === PORT) uses.push(classify(node))
    ts.forEachChild(node, visit)
  }
  visit(tree)
  const usesOf = (kind: Use['kind']) => uses.filter((use) => use.kind === kind)
  const callsOf = (method: string) => usesOf('call').filter((use) => use.method === method).map((use) => use.node as ts.CallExpression)

  const enclosingFunction = (node: ts.Node): ts.FunctionLikeDeclaration => {
    let current = node.parent
    while (current && !ts.isFunctionLike(current)) current = current.parent
    return current as ts.FunctionLikeDeclaration
  }
  /** The variable declarations of a function body, without the bodies of the functions nested in it. */
  const ownDeclarations = (fn: ts.FunctionLikeDeclaration) => {
    const found: ts.VariableDeclaration[] = []
    const collect = (node: ts.Node): void => {
      if (node !== fn && ts.isFunctionLike(node)) return
      if (ts.isVariableDeclaration(node)) found.push(node)
      ts.forEachChild(node, collect)
    }
    collect(fn)
    return found
  }
  const constDeclarationsOf = (scope: ts.Node, name: string) => {
    const found: ts.VariableDeclaration[] = []
    const collect = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found.push(node)
      ts.forEachChild(node, collect)
    }
    collect(scope)
    return found
  }
  const isConst = (declaration: ts.VariableDeclaration) =>
    ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) !== 0
  /** The statement after the one that holds `declaration`, in the same block. */
  const statementAfter = (declaration: ts.VariableDeclaration) => {
    const statement = declaration.parent.parent as ts.VariableStatement
    const block = statement.parent as ts.Block
    return block.statements[block.statements.indexOf(statement) + 1]
  }

  it('the port reaches the plugin under one service key, read once into one const', () => {
    const { production, sources } = readProductionTree()
    // Raw text, comments included: the host injects it, the plugin types declare it, the plugin reads it.
    expect(production.filter((rel) => sources.get(rel)!.includes(PORT_SERVICE)).sort()).toEqual(
      [PLUGIN_FILE, PLUGIN_TYPES_FILE, SERVER_ENTRY_FILE].sort(),
    )
    // In the plugin: one property read, no string-keyed read, no alias of the key.
    expect(census(PLUGIN_FILE, source, PORT_SERVICE)).toEqual({ calls: 0, declarations: 0, references: 1, stringDispatch: false })
    const declarations = usesOf('declaration').map((use) => use.node as ts.VariableDeclaration)
    expect(declarations).toHaveLength(1)
    expect(isConst(declarations[0])).toBe(true)
    expect(textOf(declarations[0].initializer!, tree)).toBe(`context?.services?.${PORT_SERVICE} ?? null`)
    expect(constDeclarationsOf(tree, PORT)).toHaveLength(1)
  })

  it('every use of the port is its presence check, a typeof check of one method or a call of one method, all inside that check', () => {
    // Anything else (an alias, an argument, a spread, an element access) would be a way to call it
    // that the rows below do not see.
    expect(usesOf('other').map((use) => textOf(use.node, tree))).toEqual([])
    const presence = usesOf('presence')
    expect(presence).toHaveLength(1)
    expect(usesOf('typeof').map((use) => use.method).sort()).toEqual(Object.keys(PORT_CALLS).sort())
    const counted: Record<string, number> = {}
    for (const use of usesOf('call')) counted[use.method!] = (counted[use.method!] ?? 0) + 1
    expect(counted).toEqual(PORT_CALLS)
    // The presence check guards the route block: every call sits in its then-branch.
    let guard: ts.Node = presence[0].node
    while (!ts.isIfStatement(guard)) guard = guard.parent
    const then = (guard as ts.IfStatement).thenStatement
    for (const use of usesOf('call')) {
      expect(use.node.getStart(tree) > then.getStart(tree) && use.node.getEnd() < then.getEnd(), `${use.method} is guarded`).toBe(true)
    }
  })

  for (const method of ['decide', 'withdraw'] as const) {
    it(`the ${method} call is bound to the request row its route found in the session org`, () => {
      const { route, request: requestInit } = BOUND_CALLS[method]
      const calls = callsOf(method)
      expect(calls).toHaveLength(1)
      const [call] = calls
      // The document id the port is handed.
      expect(call.arguments.map((argument) => textOf(argument, tree))[0]).toBe('request.documentInstanceId')

      // The handler is the one registered for this route, behind this permission.
      const handler = enclosingFunction(call)
      const permission = handler.parent
      expect(ts.isCallExpression(permission) && textOf(permission.expression, tree)).toBe('withPermission')
      const permissionArgs = (permission as ts.CallExpression).arguments
      expect(permissionArgs).toHaveLength(2)
      expect(permissionArgs[1]).toBe(handler)
      const registration = permission.parent
      expect(ts.isCallExpression(registration) && textOf(registration.expression, tree)).toBe('context.api.http.addRoute')
      const routeArgs = (registration as ts.CallExpression).arguments
      expect(routeArgs).toHaveLength(3)
      expect(routeArgs[2]).toBe(permission)
      const literal = (node: ts.Node) => (ts.isStringLiteral(node) ? node.text : `not a string literal: ${textOf(node, tree)}`)
      expect([literal(routeArgs[0]), literal(routeArgs[1]), literal(permissionArgs[0])]).toEqual(route)

      // Its own consts, each declared once in the handler and none in a nested function.
      const own = ownDeclarations(handler)
      const single = (name: string) => {
        const named = own.filter((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name)
        expect(named, name).toHaveLength(1)
        expect(isConst(named[0]), `${name} is const`).toBe(true)
        expect(constDeclarationsOf(handler, name), `${name} is not shadowed`).toHaveLength(1)
        return named[0]
      }
      const requestId = single('requestId')
      const tripScope = single('tripScope')
      const request = single('request')
      expect(textOf(requestId.initializer!, tree)).toBe('normalizeUuidString(req.params.id)')
      expect(textOf(tripScope.initializer!, tree)).toBe(
        `await resolveAttendanceRouteScope(req, res, '${route[0]} ${route[1]}', 'tripAction')`,
      )
      expect(textOf(request.initializer!, tree)).toBe(requestInit)
      // Each is followed by its refusal: no scope, no row in that org.
      expect(textOf(statementAfter(tripScope), tree)).toBe('if (!tripScope) return')
      const notFound = statementAfter(request)
      expect(ts.isIfStatement(notFound) && textOf(notFound.expression, tree)).toBe('!request')
      const notFoundThen = (notFound as ts.IfStatement).thenStatement
      expect(ts.isBlock(notFoundThen) && ts.isReturnStatement(notFoundThen.statements[notFoundThen.statements.length - 1])).toBe(true)
      // In this order, and all before the call.
      expect(requestId.getStart(tree)).toBeLessThan(tripScope.getStart(tree))
      expect(tripScope.getStart(tree)).toBeLessThan(request.getStart(tree))
      expect(request.getStart(tree)).toBeLessThan(call.getStart(tree))
    })

    it(`the ${method} handler only reads its bound request and scope: no write to them and no hand-off of either`, () => {
      // The rows above pin where the two objects come from; this pins that the handler leaves them as
      // the loader and the resolver returned them. Every reference is a property read, the refusal
      // check, or the declaration. A write to either object or to a property of it (assignment,
      // compound assignment, update, delete, destructuring target), a method call on it, handing it to
      // a call (Object.assign, Object.defineProperty or anything else), a spread, an alias or a return
      // turns this red. The walk reads the source: a target in parentheses and a pattern in a loop head
      // are followed. Code built at run time is not read: the 'never rebound' row below keeps `eval` out
      // of the file.
      const calls = callsOf(method)
      expect(calls).toHaveLength(1)
      const handler = enclosingFunction(calls[0])
      const MUTATORS = new Set([
        'Object.assign',
        'Object.defineProperty',
        'Object.defineProperties',
        'Object.setPrototypeOf',
        'Reflect.set',
        'Reflect.defineProperty',
        'Reflect.deleteProperty',
        'Reflect.setPrototypeOf',
      ])
      const isAssignment = (kind: ts.SyntaxKind) => kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment
      const useOf = (node: ts.Identifier): string | null => {
        const parent = node.parent
        // Not a reference: a property name (`x.request`) or an object key (`{ request: ... }`).
        if (ts.isPropertyAccessExpression(parent) && parent.name === node) return null
        if (ts.isPropertyAssignment(parent) && parent.name === node) return null
        if (ts.isVariableDeclaration(parent) && parent.name === node) return 'declaration'
        if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) return 'refusal check'
        if (!((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node)) {
          return `not a property read (${ts.SyntaxKind[parent.kind]})`
        }
        // The whole access chain rooted at the name: `request.a.b`. Parentheses around it do not make a
        // write a read: `(request.a) = ...` is followed out to the assignment.
        let top: ts.Expression = parent
        while (
          ((ts.isPropertyAccessExpression(top.parent) || ts.isElementAccessExpression(top.parent)) && top.parent.expression === top)
          || ts.isParenthesizedExpression(top.parent)
        ) {
          top = top.parent
        }
        const outer = top.parent
        if (ts.isBinaryExpression(outer) && outer.left === top && isAssignment(outer.operatorToken.kind)) return 'assignment target'
        if ((ts.isPrefixUnaryExpression(outer) || ts.isPostfixUnaryExpression(outer))
          && (outer.operator === ts.SyntaxKind.PlusPlusToken || outer.operator === ts.SyntaxKind.MinusMinusToken)) return 'update target'
        if (ts.isDeleteExpression(outer)) return 'delete target'
        if (ts.isForInStatement(outer) || ts.isForOfStatement(outer)) {
          if (outer.initializer === top) return 'loop assignment target'
        }
        if (ts.isCallExpression(outer) && outer.expression === top) return 'method call'
        if (ts.isCallExpression(outer) && MUTATORS.has(textOf(outer.expression, tree))) return `${textOf(outer.expression, tree)} argument`
        // A destructuring assignment target: `({ x: request.a } = ...)`, `[request.a] = ...`.
        let pattern: ts.Node = top
        while (
          ts.isArrayLiteralExpression(pattern.parent) || ts.isObjectLiteralExpression(pattern.parent)
          || ts.isPropertyAssignment(pattern.parent) || ts.isShorthandPropertyAssignment(pattern.parent)
          || ts.isSpreadElement(pattern.parent) || ts.isSpreadAssignment(pattern.parent)
        ) {
          pattern = pattern.parent
        }
        const holder = pattern.parent
        const assigned = ts.isBinaryExpression(holder) && holder.left === pattern && isAssignment(holder.operatorToken.kind)
        // `for ([request.a] of ...)`: the loop head assigns through the pattern.
        const looped = (ts.isForInStatement(holder) || ts.isForOfStatement(holder)) && holder.initializer === pattern
        if (pattern !== top && (assigned || looped)) return 'destructuring target'
        return 'read'
      }
      const uses: string[] = []
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && (node.text === 'request' || node.text === 'tripScope')) {
          const use = useOf(node)
          if (use) uses.push(`${node.text}: ${use} at ${textOf(node.parent, tree).slice(0, 80)}`)
        }
        ts.forEachChild(node, visit)
      }
      visit(handler.body!)
      // Matched at the start of the entry: what follows ` at ` is source text and may hold any words.
      const allowed = (use: string) => /^(?:request|tripScope): (?:read|declaration|refusal check) at /.test(use)
      expect(uses.filter((use) => !allowed(use))).toEqual([])
      // Positive control: the walk sees the two declarations, the two refusal checks and the reads.
      expect(uses.filter((use) => /^(?:request|tripScope): declaration at /.test(use))).toHaveLength(2)
      expect(uses.filter((use) => /^(?:request|tripScope): refusal check at /.test(use))).toHaveLength(2)
      expect(uses.some((use) => use.startsWith('request: read at request.documentInstanceId'))).toBe(true)
      expect(uses.some((use) => use.startsWith('tripScope: read at tripScope.orgId'))).toBe(true)
    })
  }

  it('the resolver, the loaders and the mapper are each declared once in the plugin, only ever called, and never rebound', () => {
    // The rows above pin the text of each call. A function, parameter or variable of the same name
    // declared closer to the call (inside a handler, or in the route block) would be called in its
    // place with that text unchanged; so would the outer name once something else is assigned to it.
    // So each name has one declaration in the file, and every other reference to it is a call: an
    // assignment target in any form, an alias or an argument is red. A `with` block and a direct `eval`
    // rebind a name without declaring it (the file is not in strict mode), so the file has neither.
    const CALLED = ['resolveAttendanceRouteScope', 'loadCancelRoundRequestRow', 'loadCancelRoundRequestForViewer', 'toCancelRoundRequest']
    const PINNED = [...CALLED, PORT]
    const declared: Record<string, number> = Object.fromEntries(PINNED.map((name) => [name, 0]))
    const called: Record<string, number> = Object.fromEntries(CALLED.map((name) => [name, 0]))
    const other: string[] = []
    const rebinders: string[] = []
    const scan = (node: ts.Node): void => {
      const declares =
        ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node)
        || ts.isVariableDeclaration(node) || ts.isBindingElement(node) || ts.isParameter(node)
      if (declares && node.name && ts.isIdentifier(node.name) && PINNED.includes(node.name.text)) declared[node.name.text] += 1
      if (ts.isIdentifier(node) && CALLED.includes(node.text)) {
        const parent = node.parent
        // Not a reference: the declared name itself (counted above), a property name or an object key.
        const key = ts.isBindingElement(parent) && parent.propertyName === node
        const named =
          (ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isClassDeclaration(parent) || ts.isClassExpression(parent)
            || ts.isVariableDeclaration(parent) || ts.isBindingElement(parent) || ts.isParameter(parent)
            || ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent))
          && parent.name === node
        if (!named && !key) {
          if (ts.isCallExpression(parent) && parent.expression === node) called[node.text] += 1
          else other.push(`${node.text}: ${ts.SyntaxKind[parent.kind]} at ${textOf(parent, tree).slice(0, 80)}`)
        }
      }
      const evalName = ts.isIdentifier(node) && node.text === 'eval' && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
      if (ts.isWithStatement(node) || evalName) rebinders.push(textOf(evalName ? node.parent : node, tree).slice(0, 80))
      ts.forEachChild(node, scan)
    }
    scan(tree)
    expect(declared).toEqual(Object.fromEntries(PINNED.map((name) => [name, 1])))
    expect(other).toEqual([])
    expect(rebinders).toEqual([])
    // Positive control: the walk sees the calls the rows above pin.
    for (const name of CALLED) expect(called[name], name).toBeGreaterThan(0)
  })

  it('the loaders find the request row by its id and the org they are handed, and nothing else', () => {
    const initializerOf = (name: string) => {
      const declarations = constDeclarationsOf(tree, name)
      expect(declarations, name).toHaveLength(1)
      return textOf(declarations[0].initializer!, tree)
    }
    expect(initializerOf('loadCancelRoundRequestRow')).toBe(
      'async (requestId, orgId) => { const rows = await db.query( '
        + "'SELECT id, user_id, status, request_type, approval_instance_id FROM attendance_requests WHERE id = $1 AND org_id = $2', "
        + '[requestId, orgId] ) return toCancelRoundRequest(rows[0]) }',
    )
    expect(initializerOf('loadCancelRoundRequestForViewer')).toBe(
      'async (requestId, orgId, viewerId) => { const request = await loadCancelRoundRequestRow(requestId, orgId) '
        + 'if (!request) return null '
        + `const readable = await ${PORT}.canReadDocument(viewerId, request.documentInstanceId) `
        + 'if (!readable) return null return request }',
    )
    expect(initializerOf('toCancelRoundRequest')).toBe(
      '(row) => { if (!row || !row.approval_instance_id) return null '
        + "if (row.request_type !== 'leave' && row.request_type !== 'business_trip') return null "
        + 'return { requestId: String(row.id), userId: row.user_id, status: row.status, documentInstanceId: String(row.approval_instance_id), } }',
    )
  })
})
