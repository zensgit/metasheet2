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
  const end = service.indexOf('      await rollbackQuietly(client)', start)
  const body = service.slice(start, end)
  const GATE_CALL = `await ${HELPER}(client, instance, request)`
  const offsets = {
    rowRead: body.indexOf('FOR UPDATE`'),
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
    const between = stripComments(body.slice(offsets.rowRead + 'FOR UPDATE`'.length, offsets.gate))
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
        'classifyAttendanceRequestForInstanceV1(',
        'throw new ServiceError(',
      ]
      const at = steps.map((step) => code.indexOf(step))
      for (const [index, offset] of at.entries()) expect(offset, steps[index]).toBeGreaterThan(-1)
      expect([...at].sort((a, b) => a - b)).toEqual(at)
      for (const step of steps.slice(0, 5)) expect(code.split(step).length - 1, step).toBe(1)
    })

    it('is closed: three parameters, four bare early returns with exactly these conditions, one read, one loop, nothing else', () => {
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
      expect(statements).toHaveLength(6)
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
      expect(ts.isForOfStatement(statements[5])).toBe(true)
      expect(textOf(statements[5], tree)).toBe(
        'for (const original of originals.rows) { '
          + "const classification = await classifyAttendanceRequestForInstanceV1(client, original, { lock: 'none' }) "
          + "if (classification.kind === 'attendance') { "
          + 'throw new ServiceError( CANCEL_ROUND_CENTRAL_DECISION_REFUSED_MESSAGE, 409, CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE, ) '
          + '} }',
      )

      // The whole body, counted: the four early returns and the refusal are its only exits.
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
      expect(counts).toEqual({ returns: 4, ifs: 5, throws: 1, loops: 1, otherBranchesOrExits: 0, nestedFunctions: 0 })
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
      expect(code).not.toMatch(/\.length\s*(!==|===|>|<)/)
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

describe('AOI-12 census: one registration site, one check site', () => {
  const files: string[] = []
  for (const root of ['packages', 'apps', 'plugins', 'scripts']) walk(join(REPO_ROOT, root), files)
  const production = files.map((full) => relative(REPO_ROOT, full)).filter((rel) => !isTestPath(rel))
  const sources = new Map(production.map((rel) => [rel, readFileSync(join(REPO_ROOT, rel), 'utf8')]))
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
