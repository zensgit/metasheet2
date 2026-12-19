import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ts from 'typescript'
import { createYidaInitializationClient, type YidaInitializationMaterial } from '../src/services/integration/yidaInitialization'

// Issue #7066 (R87 rehearsal): the page saved a connection at /initialization/connections while the server registers
// /connections at the owner-send root, so 保存并命名连接 answered NOT_FOUND. These checks tie the browser client to
// the routes the backend router actually declares, read from its source. Mocked HTTP only: no Express app, JWT,
// database or external request is claimed; the fake server answers 404 NOT_FOUND for any path the router lacks.
const backendRoot = resolve(__dirname, '../../../packages/core-backend/src')
const read = (path: string) => readFileSync(path, 'utf8')
const routerSource = read(resolve(backendRoot, 'routes/integration-yida-owner.ts'))
const serviceSource = read(resolve(__dirname, '../src/services/integration/yidaInitialization.ts'))

function parse(name: string, text: string) { return ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true) }
function visit(node: ts.Node, each: (node: ts.Node) => void) { each(node); node.forEachChild(child => visit(child, each)) }

/** The prefix the backend mounts the owner-send router at, from its own constant and the mount in index.ts. */
function mountedPrefix(): string {
  const prefix = /export const YIDA_OWNER_HTTP_PREFIX = '([^']+)'/u.exec(read(resolve(backendRoot, 'integration/yida-owner-http-observation.ts')))
  expect(prefix).not.toBeNull()
  expect(read(resolve(backendRoot, 'index.ts'))).toMatch(/this\.app\.use\(YIDA_OWNER_HTTP_PREFIX, createIntegrationYidaOwnerRouter\(/u)
  return prefix![1]
}
/** Every `router.get|post('<literal>', …)` the owner-send router registers. */
function backendRoutes(): readonly { method: string; path: string }[] {
  const routes: { method: string; path: string }[] = []
  visit(parse('router.ts', routerSource), node => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return
    const target = node.expression
    if (!ts.isIdentifier(target.expression) || target.expression.text !== 'router' || !['get', 'post'].includes(target.name.text)) return
    const [path] = node.arguments
    if (path && ts.isStringLiteral(path)) routes.push({ method: target.name.text.toUpperCase(), path: path.text })
  })
  return routes
}
/** Every `request('<METHOD>', <url>, …)` in the client, with `${value}` path segments written as ':param'. */
function clientCalls(): readonly { method: string; url: string }[] {
  const constants = new Map<string, string>()
  const calls: { method: string; url: string }[] = []
  const source = parse('client.ts', serviceSource)
  visit(source, node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isStringLiteral(node.initializer)
      && node.parent.parent.parent === source) constants.set(node.name.text, node.initializer.text)
  })
  const url = (node: ts.Expression): string => {
    if (ts.isIdentifier(node) && constants.has(node.text)) return constants.get(node.text)!
    if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    if (ts.isTemplateExpression(node)) {
      return node.head.text + node.templateSpans.map((span, index) => {
        const value = ts.isIdentifier(span.expression) && constants.has(span.expression.text) && index === 0 && node.head.text === ''
          ? constants.get(span.expression.text)! : ':param'
        return value + span.literal.text
      }).join('')
    }
    throw new Error(`UNRESOLVED_CLIENT_URL ${node.getText()}`)
  }
  visit(source, node => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'request') return
    const [method, target] = node.arguments
    if (method && ts.isStringLiteral(method) && target) calls.push({ method: method.text, url: url(target) })
  })
  return calls
}
const pattern = (prefix: string, path: string) => new RegExp(`^${(prefix + path).replace(/:[A-Za-z]+/gu, '[^/]+')}$`, 'u')

describe('Yida initialization client ↔ backend router (issue #7066)', () => {
  const prefix = mountedPrefix(), routes = backendRoutes()

  it('reads the router it checks against', () => {
    expect(routes).toEqual(expect.arrayContaining([
      { method: 'GET', path: '/initialization' }, { method: 'POST', path: '/initialization' },
      { method: 'GET', path: '/connections' }, { method: 'POST', path: '/connections' },
      { method: 'POST', path: '/connections/from-initialized' },
      { method: 'POST', path: '/connections/:connectionId/replace' }, { method: 'POST', path: '/connections/:connectionId/revoke' },
      { method: 'GET', path: '/initialization/draft' }, { method: 'POST', path: '/initialization/draft' },
      { method: 'POST', path: '/initialization/draft/discard' }, { method: 'POST', path: '/initialization/connection-test' },
    ]))
  })

  it('sends every client request to a route the backend registers with the same method', () => {
    const calls = clientCalls()
    expect(calls.length).toBeGreaterThanOrEqual(11)
    const unmatched = calls.filter(call => !routes.some(route => route.method === call.method
      && pattern(prefix, route.path).test(call.url.replace(/:param/gu, 'x'))))
    expect(unmatched).toEqual([])
    // Initialization and draft stay under /initialization; saved connections sit at the root beside it.
    expect(calls.filter(call => call.url.includes('/connections')).map(call => `${call.method} ${call.url}`)).toEqual([
      `GET ${prefix}/connections`, `POST ${prefix}/connections`, `POST ${prefix}/connections/from-initialized`,
      `POST ${prefix}/connections/:param/replace`, `POST ${prefix}/connections/:param/revoke`,
    ])
  })

  describe('save → list round trip against a server that only knows the registered routes', () => {
    const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTWU4tT1dORVIiLCJ0ZW5hbnRJZCI6IlNZTi1PUkcifQ.c3ludGhldGlj'
    const command = '11111111-1111-4111-8111-111111111111', connectionId = '77777777-7777-4777-8777-777777777777'
    const material: YidaInitializationMaterial = { appKey: 'SYN-KEY01', appSecret: 'SYN-SECRET', systemToken: 'SYN-TOKEN', userId: 'SYN-EXECUTION' }
    const clients: ReturnType<typeof createYidaInitializationClient>[] = []
    const hits: string[] = []
    let store: { connectionId: string; name: string; appType: string; organizationId?: string; appKeyHint: string; executorHint: string; version: number }[] = []
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    const ok = (data: unknown, status = 200) => reply(status, { ok: true, data })
    // Only routes the backend registers are answered; anything else is the live generic 404 seen on site.
    const handlers: Record<string, (body: Record<string, unknown>, id: string) => Response> = {
      'GET /initialization': () => ok({ commandId: command, status: 'ready', draft: null, canSend: false, tokenIssued: false,
        externalWriteAttempted: false, sendEnabled: false, connectionTestEnabled: true, formFieldsReadEnabled: true, savedConnectionsEnabled: true }),
      'GET /connections': () => ok({ connections: store }),
      'POST /connections': body => {
        const saved = { connectionId, name: body.name as string, appType: body.appType as string,
          ...(typeof body.organizationId === 'string' ? { organizationId: body.organizationId } : {}),
          appKeyHint: 'SY**01', executorHint: 'SY**ON', version: 1 }
        store = [...store, saved]
        return ok(saved, 201)
      },
      'POST /connections/from-initialized': body => {
        expect(body).toEqual({ commandId: command, name: '原表应用', confirm: true })
        if (!store.length) store = [{ connectionId, name: body.name as string, appType: 'APP_SYNTHETIC01',
          appKeyHint: 'SY**01', executorHint: 'SY**ON', version: 1 }]
        return ok(store[0])
      },
      'POST /connections/:connectionId/replace': (body, id) => {
        const current = store.find(row => row.connectionId === id)!
        const next = { ...current, version: current.version + 1 }
        expect(body.expectedVersion).toBe(current.version)
        store = store.map(row => row.connectionId === id ? next : row)
        return ok(next)
      },
      'POST /connections/:connectionId/revoke': (_body, id) => { store = store.filter(row => row.connectionId !== id); return ok({ connectionId: id, revoked: true }) },
    }
    const server = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input), method = init?.method ?? 'GET'
      hits.push(`${method} ${url}`)
      const route = routes.find(candidate => candidate.method === method && pattern(prefix, candidate.path).test(url))
      if (!route) return reply(404, { ok: false, error: { code: 'NOT_FOUND' } })
      const handler = handlers[`${route.method} ${route.path}`]
      if (!handler) throw new Error(`UNEXPECTED_ROUTE ${route.method} ${route.path}`)
      const id = /\/connections\/([^/]+)\//u.exec(url)?.[1] ?? ''
      return handler(init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}, id)
    })
    beforeEach(() => { localStorage.setItem('auth_token', token); store = []; hits.length = 0; server.mockClear(); vi.stubGlobal('fetch', server) })
    afterEach(() => { for (const client of clients.splice(0)) client.dispose(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

    it('uses the dedicated #7250 route and returns the same masked summary on retry', async () => {
      const client = createYidaInitializationClient(); clients.push(client)
      server.mockResolvedValueOnce(ok({ commandId: command, status: 'initialized', canSend: false, tokenIssued: false,
        externalWriteAttempted: false, sendEnabled: false, savedConnectionsEnabled: true, draft: {
          targetRef: command, operationId: connectionId, status: 'unverified', identityKind: 'local-unverified',
          canSend: false, canApply: false, tokenIssued: false, externalWriteAttempted: false, rowCount: 1,
          rows: [{ rowKey: command, index: 0 }], reused: false,
        } }))
      await client.observe()
      const input = { commandId: command, name: '原表应用', confirm: true as const }
      const first = await client.saveConnectionFromInitialized(input)
      expect(await client.saveConnectionFromInitialized(input)).toEqual(first)
      expect(await client.listConnections()).toEqual([first])
      expect(hits).toEqual([`POST ${prefix}/connections/from-initialized`, `POST ${prefix}/connections/from-initialized`,
        `GET ${prefix}/connections`])
    })

    it('finds the saved connection in the list once, then follows replace and revoke on the same id', async () => {
      const client = createYidaInitializationClient(); clients.push(client)
      expect((await client.observe()).savedConnectionsEnabled).toBe(true)
      await expect(client.listConnections()).resolves.toEqual([])
      const saved = await client.saveConnection({ name: '备料测试应用', appType: 'APP_SYNTHETIC01', material })
      const listed = await client.listConnections()
      expect(listed).toHaveLength(1)
      expect(listed[0]).toEqual(saved)
      const replaced = await client.replaceConnection(saved.connectionId, { expectedVersion: saved.version, material })
      expect(await client.listConnections()).toEqual([replaced])
      expect(replaced).toMatchObject({ connectionId: saved.connectionId, version: 2 })
      await expect(client.revokeConnection(saved.connectionId, replaced.version)).resolves.toBe(saved.connectionId)
      await expect(client.listConnections()).resolves.toEqual([])
      expect(hits).toEqual([
        `GET ${prefix}/initialization`, `GET ${prefix}/connections`, `POST ${prefix}/connections`, `GET ${prefix}/connections`,
        `POST ${prefix}/connections/${connectionId}/replace`, `GET ${prefix}/connections`,
        `POST ${prefix}/connections/${connectionId}/revoke`, `GET ${prefix}/connections`,
      ])
    })
  })
})
