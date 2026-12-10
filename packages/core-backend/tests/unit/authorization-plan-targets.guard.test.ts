/**
 * Guard: where the targets of an authorization input plan come from.
 *
 * The central entry takes the top-level users of a plan exclusive and the users named only as
 * witnesses shared. The operator of a change is a witness. It is a target only when it is itself
 * the user the change writes, which is decided by the request, never by who submits it.
 *
 * This guard reads the source. For every plan literal that names top-level users it requires both
 * lists to be the one binding `targets`, follows that binding to the request values it is built
 * from, and compares them with the values registered here. A builder that derives its targets from
 * anything else, the operator included, fails until it is registered, and an operator-shaped root
 * can never be registered.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const SRC = path.resolve(__dirname, '../../src')

/** The request values each builder derives its targets from. */
const TARGET_ROOTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'admin/attendance-role-commands.ts': ['input.userIds'],
  'admin/authorization-exception-compat.ts': ['userId'],
  'admin/authorization-operation-service.ts': ['actual.targetUserId'],
  'admin/delegated-scope-commands.ts': ['request.userId'],
  'admin/platform-namespace-admission-bulk-command.ts': ['input.userIds'],
  'admin/platform-namespace-admission-command.ts': ['input.userId'],
  'admin/platform-role-assign-command.ts': ['userId'],
  'admin/platform-role-unassign-command.ts': ['userId'],
  'admin/role-delegation-namespace-admission-command.ts': ['input.userId'],
})

/** A root that names who submits the change. */
const OPERATOR_SHAPED = /actor|operator|admin(?:User)?Id|submitter|requester|caller/i

type Finding = { file: string; problems: string[]; roots: string[] }

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '__tests__') sourceFiles(full, out)
    } else if (entry.name.endsWith('.ts') && !/\.(test|spec|d)\.ts$/.test(entry.name)) out.push(full)
  }
  return out
}

function propertyNamed(literal: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralElementLike | undefined {
  return literal.properties.find((property) => property.name !== undefined && property.name.getText() === name)
}

/** The innermost function, or the file, that contains a node. */
function scopeOf(node: ts.Node): ts.Node {
  let current: ts.Node | undefined = node.parent
  while (current && !ts.isFunctionLike(current) && !ts.isSourceFile(current)) current = current.parent
  return current ?? node.getSourceFile()
}

function declarationsIn(scope: ts.Node, name: string): ts.VariableDeclaration[] {
  const found: ts.VariableDeclaration[] = []
  const visit = (node: ts.Node) => {
    if (node !== scope && ts.isFunctionLike(node)) return
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found.push(node)
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(scope, visit)
  return found
}

function parameterIndex(scope: ts.Node, name: string): number {
  if (!ts.isFunctionLike(scope)) return -1
  return scope.parameters.findIndex((parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === name)
}

/** Every call of a named function in the file, as the argument at one position. */
function argumentsAt(file: ts.SourceFile, functionName: string, index: number): ts.Expression[] {
  const found: ts.Expression[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === functionName && node.arguments[index]) found.push(node.arguments[index])
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

function functionNamed(file: ts.SourceFile, name: string): ts.FunctionDeclaration | undefined {
  let found: ts.FunctionDeclaration | undefined
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

/**
 * The request values an expression is built from. A local binding is followed to its initializer, a
 * parameter to the arguments of every call in the file, a call of a function of the file to its
 * arguments. A property chain is kept whole. What cannot be followed is reported, never skipped.
 */
function rootsOf(expression: ts.Expression, file: ts.SourceFile, problems: string[], depth = 0, seen = new Set<ts.Node>()): string[] {
  if (depth > 32) { problems.push('followed too deep'); return [] }
  if (seen.has(expression)) return []
  seen.add(expression)
  const again = (next: ts.Expression) => rootsOf(next, file, problems, depth + 1, seen)
  if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isNonNullExpression(expression)) return again(expression.expression)
  if (ts.isSpreadElement(expression)) return again(expression.expression)
  if (ts.isArrayLiteralExpression(expression)) return expression.elements.flatMap((element) => again(element as ts.Expression))
  if (ts.isStringLiteralLike(expression) || ts.isNumericLiteral(expression)) return []
  if (ts.isNewExpression(expression)) return (expression.arguments ?? []).flatMap(again)
  if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)) return []
  if (ts.isCallExpression(expression)) {
    const callee = expression.expression
    // A method call keeps the roots of its receiver: `[...].sort(compare)`, `targets.map(...)`.
    const receiver = ts.isPropertyAccessExpression(callee) && !ts.isIdentifier(callee.expression) ? again(callee.expression)
      : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && !['Object', 'Array'].includes(callee.expression.text) ? again(callee.expression)
        : []
    return [...receiver, ...expression.arguments.flatMap(again)]
  }
  if (ts.isPropertyAccessExpression(expression)) {
    // A property of a local binding that is itself built in the file is followed through the binding.
    return [expression.getText(file)]
  }
  if (ts.isIdentifier(expression)) {
    const name = expression.text
    const scope = scopeOf(expression)
    const local = declarationsIn(scope, name)
    if (local.length === 1 && local[0].initializer) return again(local[0].initializer)
    if (local.length > 1) { problems.push(`${name}: declared more than once`); return [] }
    const index = parameterIndex(scope, name)
    if (index >= 0 && ts.isFunctionDeclaration(scope) && scope.name) {
      const passed = argumentsAt(file, scope.name.text, index)
      if (passed.length === 0) return [name]
      return passed.flatMap(again)
    }
    if (functionNamed(file, name)) return []
    return [name]
  }
  problems.push(`cannot follow ${ts.SyntaxKind[expression.kind]}: ${expression.getText(file).slice(0, 60)}`)
  return []
}

/** A spread is harmless when it is written in place and names neither list nor the witness. */
function spreadsOnlyOtherKeys(expression: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(expression)) return spreadsOnlyOtherKeys(expression.expression)
  if (ts.isConditionalExpression(expression)) return spreadsOnlyOtherKeys(expression.whenTrue) && spreadsOnlyOtherKeys(expression.whenFalse)
  if (!ts.isObjectLiteralExpression(expression)) return false
  return expression.properties.every((property) => !ts.isSpreadAssignment(property) && !['userIds', 'admissionUserIds', 'witness'].includes(property.name?.getText() ?? ''))
}

function inspect(relative: string, text: string): Finding | null {
  const file = ts.createSourceFile(relative, text, ts.ScriptTarget.Latest, true)
  const problems: string[] = []
  const roots = new Set<string>()
  let plans = 0
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node) && propertyNamed(node, 'intent') && (propertyNamed(node, 'userIds') || propertyNamed(node, 'admissionUserIds'))) {
      plans += 1
      if (node.properties.filter(ts.isSpreadAssignment).some((spread) => !spreadsOnlyOtherKeys(spread.expression))) problems.push('a plan literal spreads an object that may carry its users')
      for (const key of ['userIds', 'admissionUserIds']) {
        const property = propertyNamed(node, key)
        if (!property) continue
        const value = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : undefined
        if (!value || !ts.isIdentifier(value) || value.text !== 'targets') {
          problems.push(`${key} is not the binding targets: ${property.getText(file).slice(0, 60)}`)
          // The roots are still collected, so that what the list is built from is shown.
          if (value) for (const root of rootsOf(value, file, problems)) roots.add(root)
          continue
        }
        for (const root of rootsOf(value, file, problems)) roots.add(root)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  if (plans === 0) return null
  // A function of the file that only normalizes its argument is transparent: its own parameter is not a root.
  return { file: relative, problems, roots: [...roots].sort() }
}

function findings(): Finding[] {
  return sourceFiles(SRC)
    .map((full) => inspect(path.relative(SRC, full).split(path.sep).join('/'), fs.readFileSync(full, 'utf8')))
    .filter((finding): finding is Finding => finding !== null)
    // The entry itself normalizes plans; it builds none.
    .filter((finding) => finding.file !== 'rbac/authorization-input-lock.ts')
    .sort((left, right) => left.file.localeCompare(right.file))
}

describe('targets of authorization input plans', () => {
  const found = findings()

  it('the builders of plans with top-level users are exactly the registered ones', () => {
    expect(found.map((finding) => finding.file)).toEqual(Object.keys(TARGET_ROOTS).sort())
  })

  it('every builder names both lists through the one binding targets, and nothing about it is left unfollowed', () => {
    expect(found.filter((finding) => finding.problems.length > 0)).toEqual([])
  })

  it('the targets of every builder are built from the registered request values and from nothing else', () => {
    expect(Object.fromEntries(found.map((finding) => [finding.file, finding.roots]))).toEqual(
      Object.fromEntries(Object.entries(TARGET_ROOTS).map(([file, roots]) => [file, [...roots].sort()])),
    )
  })

  it('no registered value names who submits the change', () => {
    expect(Object.values(TARGET_ROOTS).flat().filter((root) => OPERATOR_SHAPED.test(root))).toEqual([])
    expect(Object.values(TARGET_ROOTS).flat().length).toBeGreaterThanOrEqual(Object.keys(TARGET_ROOTS).length)
  })

  describe('POSITIVE CONTROL — a builder that puts the operator among its targets is found', () => {
    const plan = (lists: string) => `const plan = Object.freeze({ intent: 'GRANT_ROLE' as const, roleIds, ${lists}, witness })`
    const rootsIn = (text: string) => inspect('synthetic.ts', text)

    it('a baseline builder yields the written user and no problem', () => {
      expect(rootsIn(`function f(actorId: string, userId: string) { const targets = Object.freeze([userId])\n${plan('userIds: targets, admissionUserIds: targets')} }`)).toEqual({ file: 'synthetic.ts', problems: [], roots: ['userId'] })
    })

    it.each([
      ['the operator inside the binding', `function f(actorId: string, userId: string) { const targets = Object.freeze([actorId, userId])\n${plan('userIds: targets, admissionUserIds: targets')} }`],
      ['the operator through another binding', `function f(actorId: string, userId: string) { const subjects = [...new Set([actorId, userId])].sort()\nconst targets = Object.freeze(subjects)\n${plan('userIds: targets, admissionUserIds: targets')} }`],
      ['the operator as a property of the request', `function f(request: { actorId: string; userId: string }) { const targets = Object.freeze([request.userId, request.actorId])\n${plan('userIds: targets, admissionUserIds: targets')} }`],
      ['the operator added by a method call', `function f(actorId: string, userId: string) { const targets = [userId].concat(actorId)\n${plan('userIds: targets, admissionUserIds: targets')} }`],
      ['the operator passed to a builder function', `function build(targets: readonly string[]) { return Object.freeze({ intent: 'GRANT_ROLE' as const, userIds: targets, admissionUserIds: targets }) }\nfunction f(actorId: string, userId: string) { return build([actorId, userId]) }`],
    ])('%s', (_label, text) => {
      const finding = rootsIn(text)
      expect(finding?.roots.some((root) => OPERATOR_SHAPED.test(root))).toBe(true)
    })

    it.each([
      ['a list that is not the binding targets', `function f(actorId: string, userId: string) { const subjects = Object.freeze([actorId, userId])\n${plan('userIds: subjects, admissionUserIds: subjects')} }`, /is not the binding targets/],
      ['a list written in place', `function f(actorId: string, userId: string) { ${plan('userIds: [actorId], admissionUserIds: [actorId]')} }`, /is not the binding targets/],
      ['a plan that spreads another object', `function f(base: object, userId: string) { const targets = [userId]\nconst plan = { ...base, intent: 'GRANT_ROLE' as const, userIds: targets, admissionUserIds: targets } }`, /spreads an object that may carry its users/],
    ])('%s is a problem', (_label, text, problem) => {
      expect(rootsIn(text)?.problems.join('; ')).toMatch(problem)
    })

    it('a spread written in place that names neither list nor the witness is not a problem', () => {
      expect(rootsIn(`function f(userId: string, strict: boolean) { const targets = [userId]\nconst plan = { intent: 'REVOKE_ROLE' as const, userIds: targets, admissionUserIds: targets, ...(strict ? { platformAdminInvariant: true } : {}) } }`)).toEqual({ file: 'synthetic.ts', problems: [], roots: ['userId'] })
      expect(rootsIn(`function f(userId: string, actorId: string) { const targets = [userId]\nconst plan = { intent: 'REVOKE_ROLE' as const, userIds: targets, admissionUserIds: targets, ...{ userIds: [actorId] } } }`)?.problems.join('; ')).toMatch(/spreads an object that may carry its users/)
    })

    it('a witness list and an object that is not a plan are not plan targets', () => {
      expect(rootsIn(`const witness = Object.freeze({ userIds: subjects, admissionUserIds: subjects })`)).toBeNull()
      expect(rootsIn(`const plan = { intent: 'BIRTH' as const, roleIds, witness }`)).toBeNull()
    })
  })
})
