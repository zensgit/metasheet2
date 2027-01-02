/**
 * Consumer registry guard: every call of a privilege-class read outside the classifier module is a
 * registered consumer, a `LOCKED_DECISION` consumer's function takes the branded transaction typed
 * as the contract token or asserts it (or the call sits inside an entry-point work closure), and
 * every registered consumer still exists. The scanned call-site keys equal a literal list, and the
 * set of decision points still outside a contract transaction is pinned and may only shrink by
 * becoming locked decisions. A call is recognised by the imported name it resolves to:
 * a renamed import (`import { classifyPrivilege as cp }`) and a namespace import
 * (`import * as p`, then `p.classifyPrivilege(…)`) are call sites of the original function.
 */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import {
  AUTHORIZATION_INPUT_CLASSIFIER_MODULE,
  AUTHORIZATION_INPUT_CONSUMER_FUNCTIONS,
  AUTHORIZATION_INPUT_CONSUMERS,
  hasPendingConsumers,
} from '../../src/rbac/authorization-input-consumers'
import type { AuthorizationInputConsumerEntry } from '../../src/rbac/authorization-input-consumers'
import { enclosingFunctionAt, listFiles, SOURCE_EXTENSIONS } from '../helpers/authorization-input-scan'

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..')
const SRC = 'packages/core-backend/src'
const read = (file: string) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')

type CallSite = { file: string; line: number; position: number; call: string; insideWorkClosure: boolean }

const CONSUMER_FUNCTIONS = AUTHORIZATION_INPUT_CONSUMER_FUNCTIONS as readonly string[]

const PROOF_MODULE = `${SRC}/auth/security-action-proof.ts`
const ROLE_PLAN_MODULE = `${SRC}/rbac/authorization-privilege-witness-plan.ts`
const ROLE_PLAN_CONSUMER: AuthorizationInputConsumerEntry = {
  id: 'K-03', file: ROLE_PLAN_MODULE, symbol: 'revalidatePrivilegeRolePlan', call: 'readPrivilegeInputs', count: 1,
  mode: 'ADVISORY', reason: 'role-plan consistency only; success does not authorize; a complete consumer must reassess inputs',
}
const RECEIVING_MODULE = `${SRC}/auth/admin-grant-receiving-reader.ts`
const RECEIVING_CONSUMER: AuthorizationInputConsumerEntry = {
  id: 'K-04', file: RECEIVING_MODULE, symbol: 'readPreparedTarget', call: 'assessSecurityActionPrivilege', count: 1,
  mode: 'ADVISORY', reason: 'unmounted prepared receiver may only refuse; success neither authorizes nor enables a purpose',
}
const RECEIVING_ACTOR_CONSUMER: AuthorizationInputConsumerEntry = {
  id: 'K-05', file: RECEIVING_MODULE, symbol: 'resolveAdminGrantTargetSet', call: 'assessSecurityActionPrivilege', count: 1,
  mode: 'ADVISORY', reason: 'Prepares the actor privilege witness on the same locked receiving transaction; does not authorize a proof or grant',
}
const B2_CONSUMERS: readonly AuthorizationInputConsumerEntry[] = [
  { id: 'K-06', file: `${SRC}/auth/admin-grant-target-ceremony.ts`, symbol: 'lockAndRead', call: 'assessSecurityActionPrivilege', count: 1, mode: 'LOCKED_DECISION' },
  { id: 'K-07', file: `${SRC}/auth/admin-grant-proof.ts`, symbol: 'readIssueSnapshot', call: 'assessSecurityActionPrivilege', count: 1, mode: 'LOCKED_DECISION' },
  { id: 'K-08', file: `${SRC}/auth/strict-dingtalk-entry.ts`, symbol: 'callback:withAuthorizationInputTransaction', call: 'assessSecurityActionPrivilege', count: 1, mode: 'LOCKED_DECISION' },
  { id: 'K-09', file: `${SRC}/auth/strict-dingtalk-entry.ts`, symbol: 'currentPrivilegeRemainsEligible', call: 'assessSecurityActionPrivilege', count: 1, mode: 'ADVISORY', reason: 'Current eligibility veto for an existing strict grant/session only; success does not authorize a new grant or initial session' },
]
/** Every production call site outside the classifier, as `file|function|call`, one item per site. */
const CALL_SITE_KEYS: readonly string[] = [
  `${PROOF_MODULE}|consume|assessSecurityActionPrivilege`,
  `${PROOF_MODULE}|readIssueInputs|assessSecurityActionPrivilege`,
  `${SRC}/admin/authorization-operation-service.ts|callback:consistentRead|evaluateAuthorizationOperationAccess`,
  `${SRC}/admin/authorization-operation-service.ts|callback:consistentRead|evaluateAuthorizationOperationAccess`,
  `${SRC}/admin/authorization-operation-service.ts|callback:consistentRead|evaluateAuthorizationOperationAccess`,
  `${SRC}/admin/authorization-operation-service.ts|callback:consistentRead|readActorOnly`,
  `${SRC}/admin/authorization-operation-service.ts|callback:withAuthorizationInputTransaction|evaluateAuthorizationOperationAccess`,
  `${SRC}/admin/authorization-operation-service.ts|callback:withAuthorizationInputTransaction|evaluateAuthorizationOperationAccess`,
  `${SRC}/admin/authorization-operation-service.ts|commitAuthorizationOperationWithinDeadline|readActorOnly`,
  `${ROLE_PLAN_MODULE}|revalidatePrivilegeRolePlan|readPrivilegeInputs`,
  `${RECEIVING_MODULE}|readPreparedTarget|assessSecurityActionPrivilege`,
  `${RECEIVING_MODULE}|resolveAdminGrantTargetSet|assessSecurityActionPrivilege`,
  `${SRC}/auth/admin-grant-target-ceremony.ts|lockAndRead|assessSecurityActionPrivilege`,
  `${SRC}/auth/admin-grant-proof.ts|readIssueSnapshot|assessSecurityActionPrivilege`,
  `${SRC}/auth/strict-dingtalk-entry.ts|callback:withAuthorizationInputTransaction|assessSecurityActionPrivilege`,
  `${SRC}/auth/strict-dingtalk-entry.ts|currentPrivilegeRemainsEligible|assessSecurityActionPrivilege`,
  `${SRC}/directory/directory-sync.ts|assertExistingAccountLinkable|assessSecurityActionPrivilege`,
]
/** Decision points not yet inside a contract transaction. An item leaves this list only by becoming a locked decision; none may be added. */
const PENDING_CONSUMER_KEYS: readonly string[] = [`${PROOF_MODULE}|consume|assessSecurityActionPrivilege`]

const keyOfEntry = (entry: AuthorizationInputConsumerEntry) => `${entry.file}|${entry.symbol}|${entry.call}`

function rolePlanConsumerProblems(registry: readonly AuthorizationInputConsumerEntry[]): string[] {
  return advisoryConsumerProblems(registry, ROLE_PLAN_CONSUMER, 'role-plan reader')
}

function receivingConsumerProblems(registry: readonly AuthorizationInputConsumerEntry[]): string[] {
  return advisoryConsumerProblems(registry, RECEIVING_CONSUMER, 'prepared receiving reader', RECEIVING_ACTOR_CONSUMER)
}

function receivingActorConsumerProblems(registry: readonly AuthorizationInputConsumerEntry[]): string[] {
  return advisoryConsumerProblems(registry, RECEIVING_ACTOR_CONSUMER, 'prepared actor reader', RECEIVING_CONSUMER)
}

function exactConsumer(entry: AuthorizationInputConsumerEntry, expected: AuthorizationInputConsumerEntry): boolean {
  const keys = Object.keys(entry).sort()
  const expectedKeys = Object.keys(expected).sort()
  return keys.length === expectedKeys.length && keys.every((key, index) => key === expectedKeys[index])
    && expectedKeys.every((key) => entry[key as keyof AuthorizationInputConsumerEntry] === expected[key as keyof AuthorizationInputConsumerEntry])
}

function advisoryConsumerProblems(registry: readonly AuthorizationInputConsumerEntry[], expected: AuthorizationInputConsumerEntry, label: string, sibling?: AuthorizationInputConsumerEntry): string[] {
  const refusal = `${expected.id} must be the exact advisory ${label}`
  const entries = registry.filter((entry) => entry.id === expected.id || (entry.file === expected.file && !(sibling && exactConsumer(entry, sibling))))
  if (entries.length !== 1) return [refusal]
  const entry = entries[0]
  if (!exactConsumer(entry, expected)) {
    return [refusal]
  }
  return []
}

function b2ConsumerProblems(registry: readonly AuthorizationInputConsumerEntry[]): string[] {
  const entries = registry.filter(entry => B2_CONSUMERS.some(expected => entry.id === expected.id || entry.file === expected.file))
  if (entries.length !== B2_CONSUMERS.length
    || B2_CONSUMERS.some(expected => !entries.some(entry => exactConsumer(entry, expected)))) {
    return ['B2 consumers must retain the exact locked issuance and advisory continuation entries']
  }
  return []
}

/** Problems with the pending set: a pending entry outside the pin, or a pinned item that left the pending set without becoming a locked decision. */
function pendingProblems(registry: readonly AuthorizationInputConsumerEntry[], pinned: readonly string[]): string[] {
  const problems: string[] = []
  for (const entry of registry) {
    if (entry.mode === 'PENDING_LOCKED' && !pinned.includes(keyOfEntry(entry))) problems.push(`${keyOfEntry(entry)}: pending consumer outside the pinned set`)
  }
  for (const key of pinned) {
    const entry = registry.find((e) => keyOfEntry(e) === key)
    if (!entry) problems.push(`${key}: pinned pending consumer is not registered`)
    else if (entry.mode !== 'PENDING_LOCKED' && entry.mode !== 'LOCKED_DECISION') problems.push(`${key}: pinned pending consumer became ${entry.mode}`)
  }
  return problems
}

/** Local names bound by the file's imports: renamed imports map to the original name, namespace imports to `*`. */
function importBindings(tree: ts.SourceFile): Map<string, string> {
  const bindings = new Map<string, string>()
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause?.namedBindings) continue
    const named = statement.importClause.namedBindings
    if (ts.isNamespaceImport(named)) bindings.set(named.name.text, '*')
    else for (const element of named.elements) bindings.set(element.name.text, (element.propertyName ?? element.name).text)
  }
  return bindings
}

/** The consumer function a callee expression resolves to, or null: a bare name, a renamed import, or a member of a namespace import. */
function resolveCallee(callee: ts.Expression, bindings: Map<string, string>): string | null {
  if (ts.isIdentifier(callee)) {
    const original = bindings.get(callee.text) ?? callee.text
    return CONSUMER_FUNCTIONS.includes(original) ? original : null
  }
  if (ts.isPropertyAccessExpression(callee)) {
    const member = callee.name.text
    if (!CONSUMER_FUNCTIONS.includes(member)) return null
    return member
  }
  return null
}

function callSites(file: string, source: string): CallSite[] {
  const sites: CallSite[] = []
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS)
  const bindings = importBindings(tree)
  const visit = (node: ts.Node, insideWorkClosure: boolean) => {
    let inside = insideWorkClosure
    if (ts.isCallExpression(node)) {
      const name = resolveCallee(node.expression, bindings)
      if (name !== null) {
        sites.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, position: node.getStart(tree), call: name, insideWorkClosure })
      }
      if (/^(?:withAuthorizationInput(?:Deadline)?Transaction|enterAuthorizationInputTransaction)$/.test(node.expression.getText(tree))) inside = true
    }
    ts.forEachChild(node, (child) => visit(child, inside))
  }
  visit(tree, false)
  return sites
}

function registryProblems(sites: readonly CallSite[], registry: readonly AuthorizationInputConsumerEntry[], sourceOf: (file: string) => string): string[] {
  const problems: string[] = []
  const expected = new Map<string, number>()
  for (const entry of registry) expected.set(`${entry.file}|${entry.symbol}|${entry.call}`, (expected.get(`${entry.file}|${entry.symbol}|${entry.call}`) ?? 0) + entry.count)
  const found = new Map<string, number>()
  for (const site of sites) {
    const fn = enclosingFunctionAt(site.file, sourceOf(site.file), site.position)
    const key = `${site.file}|${fn?.name ?? '<module>'}|${site.call}`
    found.set(key, (found.get(key) ?? 0) + 1)
    const entry = registry.find((e) => `${e.file}|${e.symbol}|${e.call}` === key)
    if (!entry) {
      problems.push(`unregistered consumer ${key} at line ${site.line}`)
      continue
    }
    const holdsToken = fn !== null && (fn.brandedParameters.length > 0 || fn.assertsToken)
    if (entry.mode === 'LOCKED_DECISION' && !(holdsToken || site.insideWorkClosure)) problems.push(`${key}: locked decision without the token`)
    if (entry.mode === 'ADVISORY' && !entry.reason) problems.push(`${key}: advisory consumer without a reason`)
    if (entry.mode === 'PENDING_LOCKED' && !entry.slice) problems.push(`${key}: pending consumer without a slice`)
  }
  for (const [key, count] of expected) if (found.get(key) !== count) problems.push(`registered consumer ${key} expected ${count} site(s), found ${found.get(key) ?? 0}`)
  return problems
}

describe('consumer registry', () => {
  it('pins the four B2 consumer sites without changing K-02 or existing advisory semantics', () => {
    expect(b2ConsumerProblems(AUTHORIZATION_INPUT_CONSUMERS)).toEqual([])
    for (const expected of B2_CONSUMERS) {
      const omitted = AUTHORIZATION_INPUT_CONSUMERS.filter(entry => entry.id !== expected.id)
      expect(b2ConsumerProblems(omitted)).not.toEqual([])
      expect(b2ConsumerProblems([...AUTHORIZATION_INPUT_CONSUMERS, expected])).not.toEqual([])
      expect(b2ConsumerProblems([...AUTHORIZATION_INPUT_CONSUMERS, { ...expected, id: 'K-extra', symbol: 'otherRead' }])).not.toEqual([])
      for (const patch of [
        { id: 'K-extra' }, { file: `${SRC}/auth/other.ts` }, { symbol: 'otherRead' },
        { call: 'readPrivilegeInputs' as const }, { count: 2 }, { reason: 'changed' },
        { mode: expected.mode === 'ADVISORY' ? 'LOCKED_DECISION' as const : 'ADVISORY' as const },
        { mode: 'PENDING_LOCKED' as const, slice: 'future' },
      ]) expect(b2ConsumerProblems([...omitted, { ...expected, ...patch }])).not.toEqual([])
    }
    expect(AUTHORIZATION_INPUT_CONSUMERS.find(entry => entry.id === 'K-02')).toEqual({
      id: 'K-02', file: PROOF_MODULE, symbol: 'consume', call: 'assessSecurityActionPrivilege', count: 1, mode: 'PENDING_LOCKED', slice: 'AIS-3b',
    })
    expect(rolePlanConsumerProblems(AUTHORIZATION_INPUT_CONSUMERS)).toEqual([])
    expect(receivingConsumerProblems(AUTHORIZATION_INPUT_CONSUMERS)).toEqual([])
    expect(receivingActorConsumerProblems(AUTHORIZATION_INPUT_CONSUMERS)).toEqual([])
    expect(hasPendingConsumers()).toBe(true)
  })

  it('pins the same-file K-04 and K-05 pair without admitting a third reader or changing the pending set', () => {
    expect(receivingActorConsumerProblems(AUTHORIZATION_INPUT_CONSUMERS)).toEqual([])
    expect(AUTHORIZATION_INPUT_CONSUMERS.find(entry => entry.id === 'K-05')).toEqual(RECEIVING_ACTOR_CONSUMER)
    const omitted = AUTHORIZATION_INPUT_CONSUMERS.filter(entry => entry.id !== 'K-05')
    const refusal = ['K-05 must be the exact advisory prepared actor reader']
    expect(receivingActorConsumerProblems(omitted)).toEqual(refusal)
    for (const patch of [
      { mode: 'LOCKED_DECISION' as const }, { mode: 'PENDING_LOCKED' as const, slice: 'AIS-3b' },
      { id: 'K-04' }, { file: `${SRC}/auth/other.ts` }, { symbol: 'readPreparedTarget' },
      { call: 'readPrivilegeInputs' as const }, { count: 2 }, { reason: '' }, { reason: 'changed' }, { slice: 'future' },
    ]) expect(receivingActorConsumerProblems([...omitted, { ...RECEIVING_ACTOR_CONSUMER, ...patch }])).toEqual(refusal)
    expect(receivingActorConsumerProblems([...AUTHORIZATION_INPUT_CONSUMERS, RECEIVING_ACTOR_CONSUMER])).toEqual(refusal)
    const third = [...AUTHORIZATION_INPUT_CONSUMERS, { ...RECEIVING_ACTOR_CONSUMER, id: 'K-06', symbol: 'otherRead' }]
    expect(receivingConsumerProblems(third)).not.toEqual([])
    expect(receivingActorConsumerProblems(third)).toEqual(refusal)
    const source = "import { assessSecurityActionPrivilege as assess } from './security-action-privilege'\nasync function resolveAdminGrantTargetSet(tx: AuthorizationInputTx) { await assess(tx, 'u1') }\nasync function readPreparedTarget(tx: AuthorizationInputTx) { await assess(tx, 'u2') }"
    const sites = callSites(RECEIVING_MODULE, source)
    const pair = [RECEIVING_CONSUMER, RECEIVING_ACTOR_CONSUMER]
    expect(registryProblems(sites, pair, () => source)).toEqual([])
    expect(registryProblems(sites, [RECEIVING_CONSUMER], () => source)).not.toEqual([])
    expect(registryProblems([...sites, sites[0]], pair, () => source)).not.toEqual([])
    expect(pendingProblems(AUTHORIZATION_INPUT_CONSUMERS, PENDING_CONSUMER_KEYS)).toEqual([])
    expect(hasPendingConsumers()).toBe(true)
  })

  it('pins K-04 as one advisory prepared target read without closing a pending consumer', () => {
    expect(receivingConsumerProblems(AUTHORIZATION_INPUT_CONSUMERS)).toEqual([])
    expect(AUTHORIZATION_INPUT_CONSUMERS.find(entry => entry.id === 'K-04')).toEqual(RECEIVING_CONSUMER)
    const omitted = AUTHORIZATION_INPUT_CONSUMERS.filter(entry => entry.id !== 'K-04')
    const refusal = ['K-04 must be the exact advisory prepared receiving reader']
    expect(receivingConsumerProblems(omitted)).toEqual(refusal)
    for (const patch of [
      { mode: 'LOCKED_DECISION' as const }, { mode: 'PENDING_LOCKED' as const, slice: 'AIS-3b' },
      { id: 'K-05' }, { file: `${SRC}/auth/other.ts` }, { symbol: 'renamed' },
      { call: 'readPrivilegeInputs' as const }, { count: 2 }, { reason: '' }, { reason: 'changed' }, { slice: 'future' },
    ]) expect(receivingConsumerProblems([...omitted, { ...RECEIVING_CONSUMER, ...patch }])).toEqual(refusal)
    const missingReason = { ...RECEIVING_CONSUMER }
    delete missingReason.reason
    expect(receivingConsumerProblems([...omitted, missingReason])).toEqual(refusal)
    expect(receivingConsumerProblems([...AUTHORIZATION_INPUT_CONSUMERS, RECEIVING_CONSUMER])).toEqual(refusal)
    for (const source of [
      "import { assessSecurityActionPrivilege as assess } from './security-action-privilege'\nasync function readPreparedTarget(tx: AuthorizationInputTx) { await assess(tx, 'u1') }",
      "import * as privilege from './security-action-privilege'\nasync function readPreparedTarget(tx: AuthorizationInputTx) { await privilege.assessSecurityActionPrivilege(tx, 'u1') }",
    ]) {
      const sites = callSites(RECEIVING_MODULE, source)
      expect(sites.map(site => site.call)).toEqual(['assessSecurityActionPrivilege'])
      expect(registryProblems(sites, [RECEIVING_CONSUMER], () => source)).toEqual([])
      expect(registryProblems(sites, [], () => source)).not.toEqual([])
      expect(registryProblems([...sites, ...sites], [RECEIVING_CONSUMER], () => source)).not.toEqual([])
      const renamed = source.replace('function readPreparedTarget', 'function renamed')
      expect(registryProblems(callSites(RECEIVING_MODULE, renamed), [RECEIVING_CONSUMER], () => renamed)).not.toEqual([])
    }
    expect(hasPendingConsumers()).toBe(true)
  })

  it('pins K-03 as advisory even though its function takes a branded token', () => {
    expect(rolePlanConsumerProblems(AUTHORIZATION_INPUT_CONSUMERS)).toEqual([])
    expect(AUTHORIZATION_INPUT_CONSUMERS.find((entry) => entry.id === 'K-03')).toEqual(ROLE_PLAN_CONSUMER)
    expect(AUTHORIZATION_INPUT_CONSUMERS.find((entry) => entry.id === 'K-02')).toEqual({
      id: 'K-02', file: PROOF_MODULE, symbol: 'consume', call: 'assessSecurityActionPrivilege', count: 1, mode: 'PENDING_LOCKED', slice: 'AIS-3b',
    })
    const omitted = AUTHORIZATION_INPUT_CONSUMERS.filter((entry) => entry.id !== 'K-03')
    const bad = ['K-03 must be the exact advisory role-plan reader']
    expect(rolePlanConsumerProblems(omitted)).toEqual(bad)
    for (const replacement of [
      { ...ROLE_PLAN_CONSUMER, mode: 'LOCKED_DECISION' as const },
      { ...ROLE_PLAN_CONSUMER, mode: 'PENDING_LOCKED' as const, slice: 'future' },
      { ...ROLE_PLAN_CONSUMER, symbol: 'renamed' },
      { ...ROLE_PLAN_CONSUMER, id: 'K-04' },
      { ...ROLE_PLAN_CONSUMER, count: 2 },
      { ...ROLE_PLAN_CONSUMER, reason: '' },
      { ...ROLE_PLAN_CONSUMER, slice: 'unexpected' },
    ]) expect(rolePlanConsumerProblems([...omitted, replacement])).toEqual(bad)
    expect(rolePlanConsumerProblems([...AUTHORIZATION_INPUT_CONSUMERS, ROLE_PLAN_CONSUMER])).toEqual(bad)
  })

  it('detects renamed and namespace helper reads and refuses omission, symbol drift or duplicate calls', () => {
    for (const source of [
      "import { readPrivilegeInputs as read } from '../auth/security-action-privilege'\nexport async function revalidatePrivilegeRolePlan(tx: AuthorizationInputTx) { await read(tx, 'u1') }",
      "import * as privilege from '../auth/security-action-privilege'\nexport async function revalidatePrivilegeRolePlan(tx: AuthorizationInputTx) { await privilege.readPrivilegeInputs(tx, 'u1') }",
    ]) {
      const sites = callSites(ROLE_PLAN_MODULE, source)
      expect(sites.map((site) => site.call)).toEqual(['readPrivilegeInputs'])
      expect(registryProblems(sites, [ROLE_PLAN_CONSUMER], () => source)).toEqual([])
      expect(registryProblems(sites, [], () => source)).toEqual([
        `unregistered consumer ${ROLE_PLAN_MODULE}|revalidatePrivilegeRolePlan|readPrivilegeInputs at line 2`,
      ])
      const renamed = source.replace('function revalidatePrivilegeRolePlan', 'function renamed')
      expect(registryProblems(callSites(ROLE_PLAN_MODULE, renamed), [ROLE_PLAN_CONSUMER], () => renamed)).toHaveLength(2)
      expect(registryProblems([...sites, ...sites], [ROLE_PLAN_CONSUMER], () => source)).toEqual([
        `registered consumer ${ROLE_PLAN_MODULE}|revalidatePrivilegeRolePlan|readPrivilegeInputs expected 1 site(s), found 2`,
      ])
    }
  })

  const files = listFiles(REPO_ROOT, { roots: [SRC, 'plugins'], exclude: [] }).filter((file) => SOURCE_EXTENSIONS.has(path.extname(file)) && file !== AUTHORIZATION_INPUT_CLASSIFIER_MODULE)

  it('every privilege-class read outside the classifier is a registered consumer, and every registered consumer exists', () => {
    expect(files.length).toBeGreaterThan(900)
    expect(fs.existsSync(path.join(REPO_ROOT, AUTHORIZATION_INPUT_CLASSIFIER_MODULE))).toBe(true)
    // A renamed import still spells the original name in its import clause, and a namespace member
    // spells it at the call, so the text pre-filter loses no site.
    const pattern = new RegExp(AUTHORIZATION_INPUT_CONSUMER_FUNCTIONS.join('|'))
    const sites = files.flatMap((file) => {
      const source = read(file)
      return pattern.test(source) ? callSites(file, source) : []
    })
    expect(registryProblems(sites, AUTHORIZATION_INPUT_CONSUMERS, read)).toEqual([])
    const keys = sites.map((site) => `${site.file}|${enclosingFunctionAt(site.file, read(site.file), site.position)?.name ?? '<module>'}|${site.call}`).sort()
    expect(keys).toEqual([...CALL_SITE_KEYS].sort())
  })

  it('the authorization command write decision is registered as locked', () => {
    expect(AUTHORIZATION_INPUT_CONSUMERS.find(entry => entry.id === 'K-12')).toMatchObject({
      symbol: 'callback:withAuthorizationInputTransaction', call: 'evaluateAuthorizationOperationAccess', count: 2, mode: 'LOCKED_DECISION',
    })
  })

  it('the decision points still outside a contract transaction are the pinned set, each names its slice, and the pending flag follows them', () => {
    expect(pendingProblems(AUTHORIZATION_INPUT_CONSUMERS, PENDING_CONSUMER_KEYS)).toEqual([])
    const pending = AUTHORIZATION_INPUT_CONSUMERS.filter((entry) => entry.mode === 'PENDING_LOCKED')
    expect(pending.map(keyOfEntry)).toEqual([...PENDING_CONSUMER_KEYS])
    for (const entry of pending) expect(entry.slice, entry.id).toBe('AIS-3b')
    expect(hasPendingConsumers()).toBe(pending.length > 0)
    expect(hasPendingConsumers()).toBe(true)
    expect(new Set(AUTHORIZATION_INPUT_CONSUMERS.map((entry) => entry.id)).size).toBe(AUTHORIZATION_INPUT_CONSUMERS.length)
    for (const key of PENDING_CONSUMER_KEYS) expect(CALL_SITE_KEYS).toContain(key)
  })

  it('the classifier module itself calls its own functions, and the scan finds that call shape', () => {
    const sites = callSites(AUTHORIZATION_INPUT_CLASSIFIER_MODULE, read(AUTHORIZATION_INPUT_CLASSIFIER_MODULE))
    expect(sites.map((site) => site.call)).toContain('readPrivilegeInputs')
  })

  it('POSITIVE CONTROL — an unregistered call, a locked decision without the token, and a vanished registered site are each a problem', () => {
    const file = `${SRC}/x.ts`
    const unregistered = "async function decide(tx: AuthorizationInputTx) { return assessSecurityActionPrivilege(tx, 'u') }"
    expect(registryProblems(callSites(file, unregistered), [], () => unregistered)).toHaveLength(1)
    const locked: AuthorizationInputConsumerEntry = { id: 'C-X', file, symbol: 'decide', call: 'assessSecurityActionPrivilege', count: 1, mode: 'LOCKED_DECISION' }
    expect(registryProblems(callSites(file, unregistered), [locked], () => unregistered)).toEqual([])
    const noToken = unregistered.replace('decide(tx: AuthorizationInputTx)', 'decide(client: PoolClient)').replace('(tx,', '(client,')
    expect(registryProblems(callSites(file, noToken), [locked], () => noToken)).toHaveLength(1)
    const renamedOnly = unregistered.replace('decide(tx: AuthorizationInputTx)', 'decide(tx)')
    expect(registryProblems(callSites(file, renamedOnly), [locked], () => renamedOnly)).toHaveLength(1)
    const asserted = "async function decide(client: PoolClient, tx: unknown) { assertAuthorizationInputTx(tx, { client, userId: 'u' }); return assessSecurityActionPrivilege(client, 'u') }"
    expect(registryProblems(callSites(file, asserted), [locked], () => asserted)).toEqual([])
    const inClosure = "async function decide(client) { return withAuthorizationInputTransaction(plan, async (tx) => assessSecurityActionPrivilege(tx, 'u')) }"
    const closureEntry: AuthorizationInputConsumerEntry = { ...locked, symbol: 'callback:withAuthorizationInputTransaction' }
    expect(registryProblems(callSites(file, inClosure), [closureEntry], () => inClosure)).toEqual([])
    // The work closure of the deadline entry holds the token as well; a callback of anything else does not.
    const inDeadlineClosure = "async function decide(client) { return withAuthorizationInputDeadlineTransaction(plan, async (tx, owned) => assessSecurityActionPrivilege(tx, 'u'), { deadlineAt }) }"
    const deadlineClosureEntry: AuthorizationInputConsumerEntry = { ...locked, symbol: 'callback:withAuthorizationInputDeadlineTransaction' }
    expect(registryProblems(callSites(file, inDeadlineClosure), [deadlineClosureEntry], () => inDeadlineClosure)).toEqual([])
    const inOtherClosure = inDeadlineClosure.replace('withAuthorizationInputDeadlineTransaction', 'withSomethingElse')
    expect(registryProblems(callSites(file, inOtherClosure), [{ ...locked, symbol: 'callback:withSomethingElse' }], () => inOtherClosure)).toEqual(['packages/core-backend/src/x.ts|callback:withSomethingElse|assessSecurityActionPrivilege: locked decision without the token'])
    expect(registryProblems([], [locked], () => '')).toHaveLength(1)
    const advisory: AuthorizationInputConsumerEntry = { ...locked, mode: 'ADVISORY' }
    expect(registryProblems(callSites(file, noToken), [advisory], () => noToken)).toHaveLength(1)
    expect(registryProblems(callSites(file, noToken), [{ ...advisory, reason: 'issue-time pre-read; consume re-reads under the lock' }], () => noToken)).toEqual([])
  })

  it('POSITIVE CONTROL — a pending consumer needs a slice and no token; outside the pinned set it is a problem, and a pinned one may only become a locked decision', () => {
    const file = `${SRC}/x.ts`
    const noToken = "async function decide(client: PoolClient) { return assessSecurityActionPrivilege(client, 'u') }"
    const pending: AuthorizationInputConsumerEntry = { id: 'K-X', file, symbol: 'decide', call: 'assessSecurityActionPrivilege', count: 1, mode: 'PENDING_LOCKED', slice: 'AIS-3b' }
    expect(registryProblems(callSites(file, noToken), [pending], () => noToken)).toEqual([])
    const { slice: _slice, ...withoutSlice } = pending
    expect(registryProblems(callSites(file, noToken), [withoutSlice], () => noToken)).toEqual([`${keyOfEntry(pending)}: pending consumer without a slice`])
    expect(pendingProblems([pending], [keyOfEntry(pending)])).toEqual([])
    expect(pendingProblems([pending], [])).toEqual([`${keyOfEntry(pending)}: pending consumer outside the pinned set`])
    expect(pendingProblems([{ ...pending, mode: 'LOCKED_DECISION' }], [keyOfEntry(pending)])).toEqual([])
    expect(pendingProblems([{ ...pending, mode: 'ADVISORY', reason: 'r' }], [keyOfEntry(pending)])).toEqual([`${keyOfEntry(pending)}: pinned pending consumer became ADVISORY`])
    expect(pendingProblems([], [keyOfEntry(pending)])).toEqual([`${keyOfEntry(pending)}: pinned pending consumer is not registered`])
  })

  it('POSITIVE CONTROL — a renamed import, a namespace import and a member call are call sites of the original function; an unrelated name is not', () => {
    const file = `${SRC}/x.ts`
    const renamed = "import { classifyPrivilege as cp } from '../auth/security-action-privilege'\nexport function f(i) { return cp(i) }"
    expect(callSites(file, renamed).map((site) => site.call)).toEqual(['classifyPrivilege'])
    const namespace = "import * as privilege from '../auth/security-action-privilege'\nexport function f(i) { return privilege.classifyPrivilege(i) }"
    expect(callSites(file, namespace).map((site) => site.call)).toEqual(['classifyPrivilege'])
    const member = 'export function f(s, i) { return s.readPrivilegeInputs(i) }'
    expect(callSites(file, member).map((site) => site.call)).toEqual(['readPrivilegeInputs'])
    const unrelated = "import { classifyPrivilege as cp } from '../auth/security-action-privilege'\nexport function f(i) { return cpx(i) + classify(i) }"
    expect(callSites(file, unrelated)).toEqual([])
    expect(registryProblems(callSites(file, renamed), [], () => renamed)).toHaveLength(1)
  })
})
