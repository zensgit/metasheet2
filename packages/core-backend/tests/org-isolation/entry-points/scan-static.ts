/**
 * MO-S2a: what the source says is registered or started (ADR v5 C.1). Two uses:
 *
 * - HTTP: every registration call site must be reached by the runtime walk (collect-runtime.ts). A route behind a
 *   switch nobody turned on, or a router nobody mounts, shows up here as an unreached site and has to be named.
 * - Everything that is not HTTP (timers, socket events, bus subscriptions, background starts, ports): these cannot be
 *   enumerated from a running server without a database, so the call sites themselves are the entries. A site is
 *   identified by file, enclosing function and call text, never by line number.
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

export type NonHttpKind = 'timer' | 'socket' | 'subscription' | 'start' | 'port' | 'job' | 'push'

export interface StaticScan {
  /** `x.get/post/…(path, …)`, `x.route(p)`, `addRoute(method, path, …)` */
  routeSites: SourceSite[]
  /** `x.use(…)` on an app or a router */
  useSites: SourceSite[]
  nonHttp: Array<SourceSite & { kind: NonHttpKind }>
}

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
const ROUTER_RECEIVER = /^(this\.)?(app|r|router|authRouter)$|[Rr]outer$|[Rr]outes$/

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
const BUS_METHODS = new Set(['on', 'once', 'subscribe', 'createRpcHandler', 'handle'])
const START_NAME = /^(start|boot|subscribe|resume|recover|reconcile|requeue|schedule)([A-Z]|$)|^initialize$/
const PORT_NAME = /^(register[A-Z]\w*(Port|Provider|Resolver|Source|Handler|Sink)|set[A-Z]\w*(Checker|Broadcaster|Resolver|Provider|Port|Interceptor))$/

export function scanSource(files: string[] = runtimeSourceFiles()): StaticScan {
  const result: StaticScan = { routeSites: [], useSites: [], nonHttp: [] }
  for (const file of files) {
    const text = readFileSync(path.join(REPO_DIR, file), 'utf8')
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true,
      file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS)
    const usesSockets = /socket\.io|from 'ws'|require\('ws'\)|WebSocketServer/.test(text)
    const scope: string[] = []

    const site = (node: ts.Node, callee: string, first: ts.Node | undefined): SourceSite => ({
      file,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      within: scope.join('.') || '(module)',
      callee,
      arg: argText(first, source),
    })

    const visit = (node: ts.Node): void => {
      const scopeName = nameOfScope(node, source)
      if (scopeName) scope.push(scopeName)
      if (ts.isCallExpression(node)) {
        const target = node.expression
        const [first] = node.arguments
        if (ts.isIdentifier(target)) {
          const name = target.text
          if (name === 'setInterval') result.nonHttp.push({ kind: 'timer', ...site(target, name, first) })
          else if (name === 'addRoute') result.routeSites.push(site(target, name, first))
          else if (PORT_NAME.test(name)) result.nonHttp.push({ kind: 'port', ...site(target, name, first) })
          else if (START_NAME.test(name) && file === 'packages/core-backend/src/index.ts') result.nonHttp.push({ kind: 'start', ...site(target, name, first) })
        } else if (ts.isPropertyAccessExpression(target)) {
          const method = target.name.text
          const receiver = textOf(target.expression, source)
          const callee = `${receiver}.${method}`
          const here = () => site(target.name, callee, first)
          if (method === 'setInterval') result.nonHttp.push({ kind: 'timer', ...here() })
          else if (method === 'addRoute') result.routeSites.push(here())
          else if (method === 'registerJob') result.nonHttp.push({ kind: 'job', ...here() })
          else if (VERBS.has(method) && ROUTER_RECEIVER.test(receiver) && looksLikePath(first) && node.arguments.length >= 2) result.routeSites.push(here())
          else if (method === 'route' && ROUTER_RECEIVER.test(receiver) && looksLikePath(first)) result.routeSites.push(here())
          else if (method === 'use' && ROUTER_RECEIVER.test(receiver)) result.useSites.push(here())
          if (PORT_NAME.test(method)) result.nonHttp.push({ kind: 'port', ...here() })
          if (usesSockets && (method === 'on' || method === 'of') && SOCKET_RECEIVER.test(receiver) && first && ts.isStringLiteralLike(first)) {
            result.nonHttp.push({ kind: 'socket', ...here() })
          } else if (BUS_METHODS.has(method) && BUS_RECEIVER.test(receiver)) {
            result.nonHttp.push({ kind: 'subscription', ...here() })
          } else if (file === 'packages/core-backend/src/index.ts' && START_NAME.test(method)) {
            result.nonHttp.push({ kind: 'start', ...here() })
          }
          // Where something is sent to a user or a room: the outbound side of the realtime surface.
          if (method === 'sendTo' || method === 'broadcastTo') result.nonHttp.push({ kind: 'push', ...here() })
        } else if (ts.isElementAccessExpression(target)) {
          const receiver = textOf(target.expression, source)
          if (ROUTER_RECEIVER.test(receiver) && node.arguments.length >= 2) {
            result.routeSites.push(site(target.argumentExpression, `${receiver}[${textOf(target.argumentExpression, source)}]`, first))
          }
        }
      }
      ts.forEachChild(node, visit)
      if (scopeName) scope.pop()
    }
    visit(source)
  }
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

/** The entries a server has that are not HTTP, as the manifest names them. */
export function nonHttpEntryIds(scan: StaticScan, runtime: RuntimeInventory): string[] {
  return [
    ...siteIds(scan.nonHttp),
    ...Object.entries(runtime.pluginApis).flatMap(([namespace, methods]) => methods.map(method => `plugin-api ${namespace}.${method}`)),
    ...[...new Set(runtime.attendanceJobs)].map(job => `attendance-job ${job}`),
    ...[...new Set(runtime.workdayProviders)].map(plugin => `workday-provider ${plugin}`),
    ...runtime.hostServiceKeys.map(key => `host-service ${key}`),
    ...runtime.coreApiKeys.map(key => `core-api ${key}`),
  ]
}
