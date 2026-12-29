/**
 * MO-S2a: what the source says is registered or started (ADR v5 C.1). Two uses:
 *
 * - HTTP: every registration call site must be reached by the runtime walk (collect-runtime.ts). A route behind a
 *   switch nobody turned on, or a router nobody mounts, shows up here as an unreached site and has to be named.
 * - Everything that is not HTTP (timers, delayed calls, queue processors, cron schedules, socket events, bus
 *   subscriptions, background starts, ports): these cannot be enumerated from a running server without a database, so
 *   the call sites themselves are the entries. A site is identified by file, enclosing function and call text, never by
 *   line number.
 * - Background jobs, by name: several jobs share one scheduler start and one timer, so a job added to a scheduler adds no
 *   call site of the kinds above. A job is what the schedulers take — an object or class with a `name` and a `run` —
 *   and each one is its own entry, identified by file and name.
 *
 * Shapes are matched by what is called, not by who is called, and err towards reporting: an entry written another way
 * (a route through `context.app`, a bound or destructured verb, a timer kept under another name, a queue or an emitter
 * held in a variable) has to show up, and what turns out not to be an entry is named with its reason by the guard. A
 * timer behind another name or a wrapper is listed at each place it is set, not once at the wrapper.
 *
 * What it still does not see: a loop written as `while (…) { await sleep() }`; a `setTimeout` written inside a Promise,
 * which is read as a sleep or a time limit whatever its callback does; `queueMicrotask` and `process.nextTick`; a
 * callback assigned to a property (`x.onmessage = handle`) or handed to a method of any other name (`run(onDone)`,
 * `new Thing({ onDone })`); an `onSomething` handed a function under a name that does not say it is one; a consumer
 * registered as an object with a method (one more durable-dispatch consumer, `consumer.run({ eachMessage })`); another
 * HTTP server handed its handler (`createServer((req, res) => …)`); work started in a worker thread or a child process
 * (`new Worker`, `fork`, `spawn`); a file watcher (`fs.watch`); a method name computed at run time on a receiver that
 * is not a router, or spelled in brackets (`globalThis['setInterval']`); a verb on such a receiver whose path is not a
 * literal starting with `/`; a timer handed to another file (a wrapper called from outside the file that wraps it, or a
 * timer function passed as an argument and called there); and two timers of one shape changing places inside a function,
 * since a site is told by its text and its order.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { collectModuleGraph, runtimePaths } from '../../helpers/runtime-module-closure'
import { REPO_DIR, type RuntimeInventory } from './collect-runtime'

export interface SourceSite {
  /** Repo-relative, posix separators. */
  file: string
  line: number
  /** `Class.method` / function name chain around the call; '(module)' at top level. */
  within: string
  /** `receiver.method` (or the bare function name). */
  callee: string
  /** The first argument when it is a literal, its source text (shortened) otherwise. */
  arg: string
}

export type NonHttpKind =
  | 'timer' | 'delay' | 'timer-alias' | 'timer-call' | 'queue' | 'schedule' | 'scheduler-lib' | 'socket' | 'listener' | 'subscription'
  | 'start' | 'port' | 'job' | 'push'

export interface StaticScan {
  /** `x.get/post/…(path, …)`, `x.route(p)`, `addRoute(method, path, …)` */
  routeSites: SourceSite[]
  /** `x.use(…)` on an app or a router */
  useSites: SourceSite[]
  nonHttp: Array<SourceSite & { kind: NonHttpKind }>
  jobs: JobSite[]
}

/** A background job; `name` is `(dynamic …)` when the source does not spell it, which no row should settle for. */
export interface JobSite {
  file: string
  line: number
  name: string
}

/** Functions that build a job from a name passed in: function name to the position of that parameter. */
export type JobFactories = Map<string, number>

const CODE_FILE = /\.(ts|js|cjs|mjs)$/

/** The host's entry and what each bundled plugin's loader requires (`main` in its manifest). */
function loaderRoots(): string[] {
  const pluginsDir = path.join(REPO_DIR, 'plugins')
  const plugins = readdirSync(pluginsDir).sort().flatMap((name) => {
    const dir = path.join(pluginsDir, name)
    if (!statSync(dir).isDirectory()) return []
    for (const manifest of ['plugin.json', 'package.json']) {
      const file = path.join(dir, manifest)
      if (!existsSync(file)) continue
      const main = (JSON.parse(readFileSync(file, 'utf8')) as { main?: unknown }).main
      if (typeof main === 'string') return [`plugins/${name}/${main.replace(/^\.\//, '')}`]
      if (main && typeof main === 'object') {
        return Object.values(main as Record<string, unknown>).filter((v): v is string => typeof v === 'string')
          .map(v => `plugins/${name}/${v.replace(/^\.\//, '')}`)
      }
    }
    return []
  })
  return ['packages/core-backend/src/index.ts', ...plugins]
}

/**
 * The files a server can load: the static import closure of the host entry and every plugin entry. A file nothing
 * imports (an unmounted router, an example, a second build of a plugin) is not scanned; the day something imports it,
 * its sites appear here.
 */
export function runtimeSourceFiles(): string[] {
  const { edges } = collectModuleGraph(REPO_DIR)
  const loaded = new Set<string>()
  for (const root of loaderRoots()) {
    for (const file of runtimePaths(edges, root).keys()) loaded.add(file)
  }
  return [...loaded].filter(file => CODE_FILE.test(file) && !file.endsWith('.d.ts')).sort()
}

const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'options', 'head'])
const ROUTER_RECEIVER = /^(this\.)?r$|(^|\.)(app|router|authRouter)$|[Rr]outer$|[Rr]outes$/

function textOf(node: ts.Node, source: ts.SourceFile): string {
  const text = node.getText(source).replace(/\s+/g, ' ')
  return text.length > 80 ? `${text.slice(0, 77)}...` : text
}

function argText(node: ts.Node | undefined, source: ts.SourceFile): string {
  if (!node) return ''
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return '(function)'
  return textOf(node, source)
}

function nameOfScope(node: ts.Node, source: ts.SourceFile): string | null {
  if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
    return node.name.getText(source)
  }
  if (ts.isConstructorDeclaration(node)) return 'constructor'
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node))
    && (ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent) || ts.isPropertyDeclaration(node.parent))) {
    return node.parent.name.getText(source)
  }
  return null
}

function looksLikePath(node: ts.Node | undefined): boolean {
  if (!node) return false
  if (ts.isStringLiteralLike(node)) return node.text.startsWith('/') || node.text === '*'
  if (ts.isTemplateExpression(node)) return true
  if (ts.isArrayLiteralExpression(node)) return node.elements.some(looksLikePath)
  if (ts.isRegularExpressionLiteral(node)) return true
  if (ts.isBinaryExpression(node)) return looksLikePath(node.left)
  // A path held in a constant or a table row (`ROUTE_PATH`, `route.path`).
  if (ts.isIdentifier(node)) return /path|route|prefix|url/i.test(node.text)
  if (ts.isPropertyAccessExpression(node)) return /path|route|prefix|url/i.test(node.name.text)
  return false
}

const SOCKET_RECEIVER = /(^|\.)(socket|io|nsp|namespace|client|wss|server)$|Socket$|Namespace$|\.io$/i
const BUS_RECEIVER = /(eventBus|events|messageBus|messaging|bus)$/i
const BUS_METHODS = new Set(['on', 'once', 'subscribe', 'subscribePattern', 'createRpcHandler', 'handle'])
const QUEUE_RECEIVER = /([Qq]ueue|(^|\.)provider)$/
const SCHEDULE_RECEIVER = /(cron|[Ss]cheduler|delayService|^this)$/
const ROUTER_FACTORY = /^(express\.)?Router$|^express$/
const ROUTER_TYPE = /^(express\.)?(Router|IRouter|Express|Application)$/
const LISTEN_METHODS = new Set(['on', 'once', 'addListener', 'prependListener', 'prependOnceListener', 'addEventListener'])
const SUBSCRIBE_METHODS = new Set(['subscribe', 'subscribePattern', 'createRpcHandler', 'rpcHandler'])
/** `registerCallbackListener`, `addAbortListener`, `registerShutdownCallback`: the name says a function is kept to be called. */
const REGISTERS_CALLBACK = /^(register|add)\w*(Listener|Callback)s?$/
/** A query builder's `on…` takes a function too, and registers nothing. */
const QUERY_CLAUSE = /^on(Conflict|DuplicateKeyUpdate|Ref)$/
const TIMER_NAME = /^(setInterval|setTimeout|setImmediate)$/
const SCHEDULER_LIBRARY = /^(cron|node-cron|croner|node-schedule|bull|bullmq|agenda|bree|toad-scheduler)$/
const START_NAME = /^(start|boot|subscribe|resume|recover|reconcile|requeue|schedule)([A-Z]|$)|^initialize$/
const PORT_NAME = /^(register[A-Z]\w*(Port|Provider|Resolver|Source|Handler|Sink)|set[A-Z]\w*(Checker|Broadcaster|Resolver|Provider|Port|Interceptor))$/

/** Every name in the file that holds a router or an app, whatever it is called. */
function routerNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  const isFactory = (node: ts.Expression | undefined): boolean =>
    !!node && ts.isCallExpression(bare(node)) && ROUTER_FACTORY.test((bare(node) as ts.CallExpression).expression.getText(source))
  const visit = (node: ts.Node): void => {
    if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && isFactory(node.initializer)) names.add(node.name.getText(source))
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && isFactory(node.right)) names.add(node.left.getText(source))
    if (ts.isParameter(node) && node.type && ROUTER_TYPE.test(node.type.getText(source))) names.add(node.name.getText(source))
    ts.forEachChild(node, visit)
  }
  visit(source)
  return names
}

/** What only tells the compiler something: brackets, `as`, `<T>`, `satisfies`, `!`. None changes what runs. */
const isShell = (node: ts.Node): node is ts.ParenthesizedExpression | ts.AsExpression | ts.TypeAssertion
  | ts.SatisfiesExpression | ts.NonNullExpression => ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
  || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)

/** The expression inside its shells. Every rule that asks what something is asks this one; ids keep the text as written. */
function bare(node: ts.Expression): ts.Expression
function bare(node: ts.Expression | undefined): ts.Expression | undefined
function bare(node: ts.Expression | undefined): ts.Expression | undefined {
  let inner = node
  while (inner && isShell(inner)) inner = inner.expression
  return inner
}

const isFunction = (node: ts.Node): boolean => {
  const inner = bare(node as ts.Expression)
  return ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)
}

/** A value that is plainly data, so it cannot be what gets called back. */
const isData = (node: ts.Expression): boolean => ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)
  || ts.isNumericLiteral(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)
  || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword

/** A path held somewhere else, whatever its name is. A literal that does not look like a path is not one. */
const isHeldElsewhere = (node: ts.Node | undefined): boolean => !!node
  && (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isCallExpression(node))

const startsWithSlash = (node: ts.Node | undefined): boolean => !!node
  && ((ts.isStringLiteralLike(node) && node.text.startsWith('/')) || (ts.isTemplateExpression(node) && node.head.text.startsWith('/')))

/**
 * `emitter.on(event, handler)`: the handler second, so a query builder's `.on(column, '=', value)` is not one. Every
 * event counts, the ones any stream has among them: a `finish` can write an audit row. The handler may be written any
 * way (a name, a cast, a `.bind`, a factory's result): only plain data is not one. Which callbacks only look after their
 * own connection is said one by one, by the guard.
 */
function isListener(call: ts.CallExpression): boolean {
  const [event, handler] = call.arguments
  return !!event && !!handler && !isData(bare(handler))
}

/** `bus.subscribe(…, handler, …)`: something handed over that can be called, after a topic or on its own. */
function isSubscription(call: ts.CallExpression): boolean {
  return call.arguments.some(isFunction) || call.arguments.slice(1).some(argument => !isData(bare(argument)))
}

/** The last name of `a` or `a.b`. */
const lastName = (node: ts.Expression): string | undefined => {
  const inner = bare(node)
  if (ts.isIdentifier(inner)) return inner.text
  return ts.isPropertyAccessExpression(inner) ? inner.name.text : undefined
}

/** What a binding can end up holding: each side of `??` and `||`, each branch of `?:`. */
function heldValues(node: ts.Expression): ts.Expression[] {
  if (isShell(node)) return heldValues(node.expression)
  if (ts.isConditionalExpression(node)) return [...heldValues(node.whenTrue), ...heldValues(node.whenFalse)]
  if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return [...heldValues(node.left), ...heldValues(node.right)]
  return [node]
}

/** A function that puts what it was handed on a timer: the parameter itself, or a callback that calls it. */
function timesItsArgument(node: ts.Node, timers: ReadonlySet<string>): boolean {
  if (!ts.isFunctionLike(node)) return false
  const body = (node as ts.FunctionLikeDeclaration).body
  if (!body) return false
  const parameters = new Set(node.parameters.map(parameter => parameter.name.getText()))
  const some = (from: ts.Node, test: (child: ts.Node) => boolean): boolean =>
    test(from) || ts.forEachChild(from, child => some(child, test) || undefined) === true
  return some(body, (child) => {
    if (!ts.isCallExpression(child)) return false
    const callee = lastName(child.expression)
    const first = bare(child.arguments[0])
    if (!callee || !first || !(TIMER_NAME.test(callee) || timers.has(callee))) return false
    if (ts.isIdentifier(first)) return parameters.has(first.text)
    return isFunction(first) && some(first, (inner) => {
      if (!ts.isCallExpression(inner)) return false
      const called = bare(inner.expression)
      return ts.isIdentifier(called) && parameters.has(called.text)
    })
  })
}

/** The names that hold a `Map` or a `Set` here: their `set` is not a timer's, even where a timer's is called `set`. */
function collectionNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isParameter(node)) {
      const made = node.initializer && bare(node.initializer)
      if ((made && ts.isNewExpression(made) && /^(Weak)?(Map|Set)$/.test(made.expression.getText(source)))
        || (node.type && /^(Readonly|Weak)?(Map|Set)</.test(node.type.getText(source)))) names.add(node.name.getText(source))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return names
}

/** The names that hold a listener method taken off its object: `const add = EventTarget.prototype.addEventListener`. */
function listenerNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>(LISTEN_METHODS)
  const isMethod = (value: ts.Expression): boolean => {
    const inner = bare(value)
    if (ts.isPropertyAccessExpression(inner)) return LISTEN_METHODS.has(inner.name.text)
    if (!ts.isCallExpression(inner)) return false
    const called = bare(inner.expression)
    return ts.isPropertyAccessExpression(called) && called.name.text === 'bind' && isMethod(called.expression)
  }
  const visit = (node: ts.Node): void => {
    if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isParameter(node))
      && node.initializer && isMethod(node.initializer)) names.add(node.name.getText(source))
    if (ts.isBindingElement(node) && node.propertyName && ts.isIdentifier(node.name)
      && LISTEN_METHODS.has(node.propertyName.getText(source))) names.add(node.name.text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return names
}

/** Something other than plain data is handed over. */
const handsOver = (call: ts.CallExpression): boolean => call.arguments.some(argument => !isData(bare(argument)))

/** A function handed to an `onSomething`: written there, or named as what it is. */
function isHandedCallback(argument: ts.Expression): boolean {
  const inner = bare(argument)
  return isFunction(inner) || (ts.isIdentifier(inner) && /handler|callback|listener/i.test(inner.text))
}

/**
 * The other names this file sets timers under: a timer function kept in a variable, a parameter, a property or a field;
 * a wrapper that times what it is handed; and either of those kept under a further name.
 */
function timerNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  const add = (name: string | undefined): void => {
    if (name && !TIMER_NAME.test(name)) names.add(name)
  }
  const isTimerName = (name: string): boolean => TIMER_NAME.test(name) || names.has(name)
  const isTimer = (value: ts.Expression): boolean => {
    const name = lastName(value)
    if (name) return isTimerName(name)
    const inner = bare(value)
    if (ts.isCallExpression(inner)) {
      const called = bare(inner.expression)
      if (ts.isPropertyAccessExpression(called) && called.name.text === 'bind') return isTimer(called.expression)
    }
    return timesItsArgument(inner, names)
  }
  const visit = (node: ts.Node): void => {
    // `const { setTimeout: later } = globalThis` and `import { setInterval as every } from 'node:timers'`.
    if ((ts.isBindingElement(node) || ts.isImportSpecifier(node)) && node.propertyName && ts.isIdentifier(node.name)
      && isTimerName(node.propertyName.getText(source))
      && !(ts.isImportSpecifier(node) && /promises/.test(node.parent.parent.parent.moduleSpecifier.getText(source)))) {
      add(node.name.getText(source))
    }
    // Handed in from outside, and said to be a timer by its type.
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node) || ts.isPropertySignature(node))
      && node.type && /^typeof (globalThis\.)?set(Timeout|Interval|Immediate)$/.test(node.type.getText(source))) {
      add(node.name.getText(source))
    }
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node) || ts.isBindingElement(node)
      || ts.isPropertyAssignment(node)) && node.initializer && heldValues(node.initializer).some(isTimer)) {
      add(node.name.getText(source))
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && heldValues(node.right).some(isTimer)) {
      add(lastName(node.left))
    }
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && timesItsArgument(node, names)) {
      add(node.name.getText(source))
    }
    ts.forEachChild(node, visit)
  }
  // Again until nothing is added: a name can be built on one declared further down.
  for (let before = -1; before !== names.size;) {
    before = names.size
    visit(source)
  }
  return names
}

/** Called right here, whatever shells are around it. */
function isCalled(value: ts.Node): boolean {
  let outer = value
  while (isShell(outer.parent)) outer = outer.parent
  return ts.isCallExpression(outer.parent) && outer.parent.expression === outer
}

/**
 * A timer function named without being called there: kept, passed on or renamed, to be called under a name no other
 * rule knows. Not a member of a type and not a property being named.
 */
function isTimerAlias(node: ts.Identifier): boolean {
  if (!TIMER_NAME.test(node.text)) return false
  const parent = node.parent
  if (isCalled(node)) return false
  if (ts.isPropertyAccessExpression(parent) && parent.name === node && isCalled(parent)) return false
  if (ts.isImportSpecifier(parent)) return parent.propertyName === node
  if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)
    || ts.isMethodSignature(parent) || ts.isPropertySignature(parent)) && parent.name === node) return false
  return true
}

/** A `setTimeout` that only bounds or sleeps an await: written inside a Promise, or settling one. */
function onlyWaits(node: ts.CallExpression, source: ts.SourceFile): boolean {
  for (let parent: ts.Node | undefined = node.parent; parent; parent = parent.parent) {
    if (ts.isNewExpression(parent) && parent.expression.getText(source) === 'Promise') return true
  }
  return /\b(resolve|reject|abort)\(/.test(node.arguments[0]?.getText(source) ?? '')
}

/**
 * `new Promise(resolve => setImmediate(resolve))` only yields: what is put off is that promise's own settling. A
 * `setImmediate` with anything else is work put off, inside a promise or not.
 */
function onlyYields(node: ts.CallExpression, source: ts.SourceFile): boolean {
  const first = bare(node.arguments[0])
  if (!first || !ts.isIdentifier(first)) return false
  for (let parent: ts.Node | undefined = node.parent; parent; parent = parent.parent) {
    if (!ts.isNewExpression(parent) || parent.expression.getText(source) !== 'Promise') continue
    const executor = bare(parent.arguments?.[0])
    return !!executor && (ts.isArrowFunction(executor) || ts.isFunctionExpression(executor))
      && executor.parameters.some(parameter => parameter.name.getText(source) === first.text)
  }
  return false
}

type JobShape = ts.ObjectLiteralExpression | ts.ClassLikeDeclaration

/** The `name` of an object or class that also has a runnable `run`: what a scheduler takes as a job. */
function jobNameOf(node: ts.Node, source: ts.SourceFile): ts.Expression | undefined {
  if (!ts.isObjectLiteralExpression(node) && !ts.isClassDeclaration(node) && !ts.isClassExpression(node)) return undefined
  const members: ts.NodeArray<ts.ObjectLiteralElementLike | ts.ClassElement> = ts.isObjectLiteralExpression(node as JobShape)
    ? (node as ts.ObjectLiteralExpression).properties
    : (node as ts.ClassLikeDeclaration).members
  const member = (wanted: string) => members.find(entry => entry.name?.getText(source) === wanted)
  const run = member('run')
  const name = member('name')
  if (!run || !name) return undefined
  if (ts.isPropertyAssignment(run) || ts.isPropertyDeclaration(run)) {
    const value = run.initializer
    // `run: \`A=${b}\`` is a command line someone is shown, not something a scheduler calls.
    if (!value || ts.isStringLiteralLike(value) || ts.isTemplateExpression(value)) return undefined
  }
  if (ts.isShorthandPropertyAssignment(name)) return name.name
  if (ts.isPropertyAssignment(name) || ts.isPropertyDeclaration(name)) return name.initializer
  return undefined
}

function createSource(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS)
}

/** The parameter of an enclosing function that `name` is, if it is one: then the callers spell the job's name. */
function factoryParameter(node: ts.Node, name: ts.Expression, source: ts.SourceFile): [string, number] | undefined {
  if (!ts.isIdentifier(name)) return undefined
  for (let parent: ts.Node | undefined = node.parent; parent; parent = parent.parent) {
    if (!ts.isFunctionLike(parent)) continue
    const index = parent.parameters.findIndex(parameter => parameter.name.getText(source) === name.text)
    if (index === -1) continue
    const factory = nameOfScope(parent, source)
    return factory ? [factory, index] : undefined
  }
  return undefined
}

function jobFactories(source: ts.SourceFile, into: JobFactories): JobFactories {
  const visit = (node: ts.Node): void => {
    const name = jobNameOf(node, source)
    const factory = name && factoryParameter(node, name, source)
    if (factory) into.set(...factory)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return into
}

/** Every file under `directory` (repo-relative) that registers a route, whether or not anything loads it. */
export function filesWithRoutes(directory: string): string[] {
  return readdirSync(path.join(REPO_DIR, directory), { withFileTypes: true }).flatMap((entry) => {
    const file = `${directory}/${entry.name}`
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : filesWithRoutes(file)
    if (!CODE_FILE.test(file) || file.endsWith('.d.ts') || /\.(test|spec)\.[cm]?[jt]s$/.test(file)) return []
    return scanText(file, readFileSync(path.join(REPO_DIR, file), 'utf8')).routeSites.length > 0 ? [file] : []
  }).sort()
}

export function scanSource(files: string[] = runtimeSourceFiles()): StaticScan {
  const result: StaticScan = { routeSites: [], useSites: [], nonHttp: [], jobs: [] }
  const texts = files.map(file => [file, readFileSync(path.join(REPO_DIR, file), 'utf8')] as const)
  // First every job factory, wherever it is defined: a call to it from another file names a job too.
  const factories: JobFactories = new Map()
  for (const [file, text] of texts) if (/\brun\b/.test(text)) jobFactories(createSource(file, text), factories)
  for (const [file, text] of texts) scanText(file, text, result, factories)
  return result
}

/** One file's sites, from its text; the guard's self-test hands it snippets. */
export function scanText(
  file: string,
  text: string,
  result: StaticScan = { routeSites: [], useSites: [], nonHttp: [], jobs: [] },
  factories?: JobFactories,
): StaticScan {
  const source = createSource(file, text)
  const jobMakers = factories ?? jobFactories(source, new Map())
  const usesSockets = /socket\.io|from 'ws'|require\('ws'\)|WebSocketServer/.test(text)
  const routers = routerNames(source)
  const timers = timerNames(source)
  const collections = collectionNames(source)
  const listeners = listenerNames(source)
  const isRouter = (receiver: string): boolean => routers.has(receiver) || ROUTER_RECEIVER.test(receiver)
  const scope: string[] = []

  const site = (node: ts.Node, callee: string, first: ts.Node | undefined): SourceSite => ({
    file,
    line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
    within: scope.join('.') || '(module)',
    callee,
    arg: argText(first, source),
  })

  const job = (node: ts.Node, name: ts.Expression | undefined): void => {
    result.jobs.push({
      file,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      name: name && ts.isStringLiteralLike(name) ? name.text : `(dynamic ${name ? textOf(name, source) : 'missing'})`,
    })
  }

  const inType = (node: ts.Node): boolean => {
    for (let parent: ts.Node | undefined = node.parent; parent; parent = parent.parent) if (ts.isTypeNode(parent)) return true
    return false
  }

  const visit = (node: ts.Node): void => {
    const scopeName = nameOfScope(node, source)
    if (scopeName) scope.push(scopeName)
    const jobName = jobNameOf(node, source)
    if (jobName && !factoryParameter(node, jobName, source)) job(node, jobName)
    if (ts.isIdentifier(node) && isTimerAlias(node) && !inType(node)) {
      result.nonHttp.push({ kind: 'timer-alias', ...site(node, node.text, node.parent) })
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && SCHEDULER_LIBRARY.test(node.moduleSpecifier.text)
      && !node.importClause?.isTypeOnly) {
      result.nonHttp.push({ kind: 'scheduler-lib', ...site(node, 'import', node.moduleSpecifier) })
    }
    if (ts.isNewExpression(node) && /(Cron|CronJob)$/.test(node.expression.getText(source))) {
      result.nonHttp.push({ kind: 'schedule', ...site(node, `new ${textOf(node.expression, source)}`, node.arguments?.[0]) })
    }
    // A verb taken off a router without being called there: bound, kept, passed on or destructured.
    if (ts.isPropertyAccessExpression(node) && (VERBS.has(node.name.text) || node.name.text === 'route')
      && isRouter(textOf(node.expression, source)) && !isCalled(node)) {
      result.routeSites.push(site(node.name, `${textOf(node.expression, source)}.${node.name.text}`, undefined))
    }
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer
      && isRouter(textOf(node.initializer, source))
      && node.name.elements.some(element => VERBS.has((element.propertyName ?? element.name).getText(source)))) {
      result.routeSites.push(site(node.name, `${textOf(node.initializer, source)} destructured`, node.name))
    }
    if (ts.isCallExpression(node)) {
      const target = bare(node.expression)
      const [first] = node.arguments
      /** The first argument as what it is; `first` stays as written, for the id. */
      const head = bare(first)
      const listedBefore = result.nonHttp.length
      if (ts.isIdentifier(target)) {
        const name = target.text
        const position = jobMakers.get(name)
        if (position !== undefined) job(node, node.arguments[position])
        if (name === 'require' && head && ts.isStringLiteralLike(head) && SCHEDULER_LIBRARY.test(head.text)) {
          result.nonHttp.push({ kind: 'scheduler-lib', ...site(target, name, first) })
        }
        if (name === 'setInterval') result.nonHttp.push({ kind: 'timer', ...site(target, name, first) })
        else if (name === 'setTimeout') { if (!onlyWaits(node, source)) result.nonHttp.push({ kind: 'delay', ...site(target, name, first) }) }
        else if (name === 'setImmediate') { if (!onlyYields(node, source)) result.nonHttp.push({ kind: 'delay', ...site(target, name, first) }) }
        else if (name === 'addRoute') result.routeSites.push(site(target, name, first))
        else if (PORT_NAME.test(name)) result.nonHttp.push({ kind: 'port', ...site(target, name, first) })
        else if (REGISTERS_CALLBACK.test(name) && handsOver(node)) result.nonHttp.push({ kind: 'listener', ...site(target, name, first) })
        else if (START_NAME.test(name) && file === 'packages/core-backend/src/index.ts') result.nonHttp.push({ kind: 'start', ...site(target, name, first) })
      } else if (ts.isPropertyAccessExpression(target)) {
        const method = target.name.text
        const receiver = textOf(target.expression, source)
        const callee = `${receiver}.${method}`
        const here = () => site(target.name, callee, first)
        if (method === 'setInterval') result.nonHttp.push({ kind: 'timer', ...here() })
        else if (method === 'setTimeout') { if (!onlyWaits(node, source)) result.nonHttp.push({ kind: 'delay', ...here() }) }
        else if (method === 'setImmediate') { if (!onlyYields(node, source)) result.nonHttp.push({ kind: 'delay', ...here() }) }
        else if (method === 'process' && (QUEUE_RECEIVER.test(receiver) || node.arguments.some(isFunction)
          || (!!head && ts.isStringLiteralLike(head) && node.arguments.length >= 2))) result.nonHttp.push({ kind: 'queue', ...here() })
        else if (method === 'schedule' && (SCHEDULE_RECEIVER.test(receiver) || node.arguments.some(isFunction))) {
          result.nonHttp.push({ kind: 'schedule', ...here() })
        } else if (method === 'job' && /cron/i.test(receiver)) result.nonHttp.push({ kind: 'schedule', ...here() })
        else if (method === 'addRoute') result.routeSites.push(here())
        else if (method === 'registerJob') result.nonHttp.push({ kind: 'job', ...here() })
        else if (VERBS.has(method) && node.arguments.length >= 2
          && (isRouter(receiver) ? looksLikePath(head) || isHeldElsewhere(head) : startsWithSlash(head))) result.routeSites.push(here())
        else if (method === 'route' && isRouter(receiver) && (looksLikePath(head) || isHeldElsewhere(head))) result.routeSites.push(here())
        else if (method === 'use' && isRouter(receiver)) result.useSites.push(here())
        if (PORT_NAME.test(method)) result.nonHttp.push({ kind: 'port', ...here() })
        if (usesSockets && (method === 'on' || method === 'of') && SOCKET_RECEIVER.test(receiver) && head && ts.isStringLiteralLike(head)) {
          result.nonHttp.push({ kind: 'socket', ...here() })
        } else if (usesSockets && method === 'use' && /(^|\.)(io|nsp|namespace)$/.test(receiver)) {
          result.nonHttp.push({ kind: 'socket', ...here() })
        } else if (BUS_METHODS.has(method) && BUS_RECEIVER.test(receiver)) {
          result.nonHttp.push({ kind: 'subscription', ...here() })
        } else if (file === 'packages/core-backend/src/index.ts' && START_NAME.test(method)) {
          result.nonHttp.push({ kind: 'start', ...here() })
        } else if (LISTEN_METHODS.has(method) ? isListener(node) : REGISTERS_CALLBACK.test(method) && handsOver(node)) {
          result.nonHttp.push({ kind: 'listener', ...here() })
        } else if (SUBSCRIBE_METHODS.has(method) && isSubscription(node)) {
          result.nonHttp.push({ kind: 'subscription', ...here() })
        } else if (/^on[A-Z]/.test(method) && !QUERY_CLAUSE.test(method) && node.arguments.some(isHandedCallback)) {
          // `listener.onStateChange(…)`, `connections.onSweep(…)`: registered under the method's own name.
          result.nonHttp.push({ kind: 'subscription', ...here() })
        }
        // Where something is sent to a user, a room or all connections.
        if (method === 'sendTo' || method === 'broadcastTo' || method === 'broadcast') result.nonHttp.push({ kind: 'push', ...here() })
      } else if (ts.isElementAccessExpression(target)) {
        const receiver = textOf(target.expression, source)
        if (isRouter(receiver) && node.arguments.length >= 2) {
          result.routeSites.push(site(target.argumentExpression, `${receiver}[${textOf(target.argumentExpression, source)}]`, first))
        }
      }
      // `tick(…)`, `this.tick(…)` and `tick.call(…)`, where `tick` was resolved to a timer or a wrapper of one.
      const applied = ts.isPropertyAccessExpression(target) && /^(call|apply)$/.test(target.name.text)
      const called = lastName(applied ? target.expression : target)
      // A listener method kept under a name, or called through `.call`: `add.call(signal, 'abort', stop)`.
      if (result.nonHttp.length === listedBefore && called && listeners.has(called)
        && (applied ? node.arguments.length >= 2 : ts.isIdentifier(target) && isListener(node))) {
        result.nonHttp.push({ kind: 'listener', ...site(target, textOf(target, source), node.arguments[applied ? 1 : 0]) })
      }
      const onCollection = ts.isPropertyAccessExpression(target) && /^(set|add|get|has|delete)$/.test(target.name.text)
        && collections.has(lastName(target.expression) ?? '')
      if (result.nonHttp.length === listedBefore && first && called && !onCollection
        && (timers.has(called) || (applied && TIMER_NAME.test(called)))) {
        result.nonHttp.push({ kind: 'timer-call', ...site(target, textOf(target, source), first) })
      }
    }
    ts.forEachChild(node, visit)
    if (scopeName) scope.pop()
  }
  visit(source)
  return result
}

/** One entry id per call site: stable under line drift, numbered when the same call is written twice in one place. */
export function siteIds(sites: Array<SourceSite & { kind: NonHttpKind }>): string[] {
  const seen = new Map<string, number>()
  return sites.map((entry) => {
    const base = `${entry.kind} ${entry.file.replace(/^packages\/core-backend\//, '')} ${entry.within} ${entry.callee}(${entry.arg})`
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    return count === 1 ? base : `${base} #${count}`
  })
}

/** One entry id per job: its file and name, numbered when one file spells the same name twice. */
export function jobIds(jobs: JobSite[]): string[] {
  const seen = new Map<string, number>()
  return jobs.map((entry) => {
    const base = `job-name ${entry.file.replace(/^packages\/core-backend\//, '')} ${entry.name}`
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    return count === 1 ? base : `${base} #${count}`
  })
}

/** The entries a server has that are not HTTP, as the manifest names them. */
export function nonHttpEntryIds(scan: StaticScan, runtime: RuntimeInventory): string[] {
  return [
    ...siteIds(scan.nonHttp),
    ...jobIds(scan.jobs),
    ...Object.entries(runtime.pluginApis).flatMap(([namespace, methods]) => methods.map(method => `plugin-api ${namespace}.${method}`)),
    ...[...new Set(runtime.attendanceJobs)].map(job => `attendance-job ${job}`),
    ...[...new Set(runtime.workdayProviders)].map(plugin => `workday-provider ${plugin}`),
    ...runtime.hostServiceKeys.map(key => `host-service ${key}`),
    ...runtime.coreApiKeys.map(key => `core-api ${key}`),
  ]
}
