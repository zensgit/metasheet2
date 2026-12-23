import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import Ajv from 'ajv'
import yaml from 'js-yaml'
import ts from 'typescript'
import { beforeAll, describe, expect, it } from 'vitest'

type Parameter = {
  name?: string
  in?: string
  required?: boolean
  schema?: unknown
  description?: string
}
type Operation = {
  operationId?: string
  requestBody?: { required?: boolean }
  security?: Array<Record<string, string[]>>
  parameters?: Parameter[]
  responses?: Record<string, { content?: Record<string, { schema?: unknown }> }>
}
type PathItem = { parameters?: Parameter[] } & Partial<Record<string, Operation | Parameter[]>>
type Paths = Record<string, PathItem>
type Document = { paths?: Paths; components?: { schemas?: Record<string, unknown> } }

const backend = resolve(__dirname, '../..')
const openapi = resolve(backend, '../openapi')
const routeVerbs = new Set(['get', 'post', 'put', 'patch', 'delete'])
const openApiVerbs = new Set([...routeVerbs, 'head', 'options', 'trace'])
const recordMount = '/api/multitable'

function calls(file: string): ts.CallExpression[] {
  const source = ts.createSourceFile(file, readFileSync(resolve(backend, file), 'utf8'), ts.ScriptTarget.Latest, true)
  const found: ts.CallExpression[] = []
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) found.push(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function readRoutes(): Set<string> {
  const mountCalls = calls('src/index.ts')
  expect(mountCalls.some(({ expression, parent }) =>
    ts.isIdentifier(expression) && expression.text === 'createMultitableRecordTaskRoutes'
    && ts.isVariableDeclaration(parent) && parent.name.getText() === 'recordTaskRoutes',
  ), 'Record tasks router is created').toBe(true)
  const mounts = mountCalls.filter(({ expression, arguments: args }) =>
    ts.isPropertyAccessExpression(expression) && expression.expression.getText() === 'this.app'
    && expression.name.text === 'use' && args.some(arg => ts.isIdentifier(arg) && arg.text === 'recordTaskRoutes'),
  )
  expect(mounts.map(({ arguments: args }) => {
    const [prefix] = args
    return prefix && ts.isStringLiteral(prefix) ? prefix.text : null
  }), 'Record tasks router mount').toEqual([recordMount])

  const routes = [
    ['tasks', 'router', 25],
    ['tasks-lists', 'router', 27],
    ['task-group-order', 'router', 2],
    ['tasks-settings', 'router', 2],
    ['todo', 'r', 2],
    ['multitable-record-tasks', 'router', 1],
  ] as const
  const pairs = routes.flatMap(([file, router, count]) => {
    const registrations = calls(`src/routes/${file}.ts`).filter(({ expression }) =>
      ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)
      && expression.expression.text === router && routeVerbs.has(expression.name.text),
    )
    const literalRoutes = registrations.flatMap(({ expression, arguments: args }) => {
      const [path] = args
      if (!path || !ts.isStringLiteral(path)) return []
      const method = (expression as ts.PropertyAccessExpression).name.text.toUpperCase()
      const prefix = file === 'multitable-record-tasks' ? recordMount : ''
      return [`${method} ${prefix}${path.text.replace(/:([A-Za-z_][\w]*)/g, '{$1}')}`]
    })
    expect(literalRoutes, `${file} registrations must use string literals`).toHaveLength(registrations.length)
    expect(literalRoutes, `${file} route count`).toHaveLength(count)
    return literalRoutes
  })
  const unique = new Set(pairs)
  expect(unique.size, 'Unique task registrations').toBe(59)
  return unique
}

function taskPath(path: string): boolean {
  return /^\/api\/(?:tasks|task-lists|task-groups|task-settings)(?:\/|$)|^\/api\/todo\/|^\/api\/multitable\/sheets\/[^/]+\/records\/[^/]+\/tasks$/.test(path)
}

function difference(routes: Set<string>, documented: Set<string>) {
  return {
    missing: [...routes].filter(pair => !documented.has(pair)).sort(),
    extra: [...documented].filter(pair => !routes.has(pair)).sort(),
  }
}

const readYaml = (path: string) => yaml.load(readFileSync(resolve(openapi, path), 'utf8')) as Document

function readSource() {
  const source = readYaml('src/base.yml')
  const paths = { ...source.paths }
  const owners = new Map<string, string[]>()
  for (const file of readdirSync(resolve(openapi, 'src/paths')).filter(file => file.endsWith('.yml')).sort()) {
    for (const [path, item] of Object.entries(readYaml(`src/paths/${file}`).paths ?? {})) {
      if (taskPath(path)) owners.set(path, [...(owners.get(path) ?? []), file])
      paths[path] = item
    }
  }
  return { paths, owners, basePaths: source.paths ?? {}, components: source.components }
}

function operations(paths: Paths) {
  return Object.entries(paths).flatMap(([path, item]) =>
    Object.entries(item).flatMap(([verb, operation]) =>
      openApiVerbs.has(verb) ? [{ path, item, operation: operation as Operation, pair: `${verb.toUpperCase()} ${path}` }] : [],
    ),
  )
}

function checkParameters(path: string, groups: Array<Parameter[] | undefined>, pair: string) {
  const expected = [...path.matchAll(/\{([^}]+)\}/g)].map(match => match[1]).sort()
  const names = new Set<string>()
  for (const group of groups) {
    const params = (group ?? []).filter(parameter => parameter.in === 'path')
    expect(new Set(params.map(parameter => parameter.name)).size, pair).toBe(params.length)
    for (const parameter of params) {
      expect(typeof parameter.name, pair).toBe('string')
      expect(parameter.required, pair).toBe(true)
      expect(parameter.schema, pair).toEqual({ type: 'string' })
      expect(parameter, pair).not.toHaveProperty('description')
      names.add(parameter.name!)
    }
  }
  expect([...names].sort(), pair).toEqual(expected)
}

describe('Task OpenAPI parity', () => {
  let routes: Set<string>
  let source: ReturnType<typeof readSource>

  beforeAll(() => {
    routes = readRoutes()
    source = readSource()
  })

  it('accepts an optional pending completion condition and documents stale or malformed writes', () => {
    const ajv = new Ajv({ strict: false, validateFormats: false })
    ajv.addSchema(source, 'tasks')
    const valid = ajv.getSchema('tasks#/paths/~1api~1tasks~1{id}~1complete/post/requestBody/content/application~1json/schema')
    expect(valid).toBeTypeOf('function')
    const pending = { version: 1, completionMode: 'all' }
    expect(valid!({})).toBe(true)
    expect(valid!({ pending })).toBe(true)
    expect(valid!({ pending: { ...pending, completionMode: 'any' } })).toBe(true)
    for (const value of [
      null, [], {}, { version: 1 }, { completionMode: 'all' }, { ...pending, completionMode: 'other' },
      ...[0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1].map(version => ({ ...pending, version })),
    ]) {
      expect(valid!({ pending: value })).toBe(false)
    }
    const operation = source.paths['/api/tasks/{id}/complete'].post as Operation
    expect(operation.requestBody?.required).toBe(false)
    for (const status of ['409', '422']) {
      expect(operation.responses?.[status]?.content?.['application/json']?.schema)
        .toEqual({ $ref: '#/components/schemas/TaskError' })
    }
  })

  it('C3 accepts an optional ordinary createKey and rejects null or record-dispatch combinations', () => {
    const ajv = new Ajv({ strict: false, validateFormats: false })
    ajv.addSchema(source, 'tasks')
    const valid = ajv.getSchema('tasks#/paths/~1api~1tasks/post/requestBody/content/application~1json/schema')!
    const createKey = '9d4c1b7e-2f3a-4c5d-8e6f-0a1b2c3d4e5f'
    expect(valid({ title: 't' })).toBe(true)
    expect(valid({ title: 't', createKey })).toBe(true)
    expect(valid({ title: 't', createKey: null })).toBe(false)
    expect(valid({ title: 't', createKey: 'short' })).toBe(false)
    expect(valid({ title: 't', createKey: 'k'.repeat(65) })).toBe(false)
    expect(valid({ title: 't', createKey, source: { sheetId: 'sht_1', recordId: 'rec_1' } })).toBe(false)
    expect(valid({ title: 't', createKey, dispatchKey: 'dispatch-key' })).toBe(false)
    const operation = source.paths['/api/tasks'].post as Operation
    expect(operation.responses?.['409']?.content?.['application/json']?.schema)
      .toEqual({ $ref: '#/components/schemas/TaskError' })
  })

  it('rejects enabling daily reminders while explicitly clearing the time zone', () => {
    const ajv = new Ajv({ strict: false, validateFormats: false })
    ajv.addSchema(source, 'tasks')
    const valid = ajv.getSchema('tasks#/paths/~1api~1task-settings/patch/requestBody/content/application~1json/schema')!
    expect(valid({ dailyReminderEnabled: true, timeZone: null })).toBe(false)
    expect(valid({ dailyReminderEnabled: true })).toBe(true)
    expect(valid({ timeZone: null })).toBe(true)
    expect(valid({ dailyReminderEnabled: true, timeZone: 'UTC' })).toBe(true)
    expect(valid({ dailyReminderEnabled: false, timeZone: null })).toBe(true)
  })

  it('documents cursor-only task activity with a safe exact response shape', () => {
    const operation = source.paths['/api/tasks/{id}/events'].get as Operation
    expect(operation.parameters?.map((parameter) => parameter.name)).toEqual(['id', 'limit', 'cursor'])
    const ajv = new Ajv({ strict: false, validateFormats: false })
    ajv.addSchema(source, 'tasks')
    const valid = ajv.getSchema('tasks#/paths/~1api~1tasks~1{id}~1events/get/responses/200/content/application~1json/schema')!
    const event = { eventType: 'created', occurredAt: '2026-12-18T00:00:00.123456Z', actorName: '备料员' }
    expect(valid({ items: [event], nextCursor: null })).toBe(true)
    expect(valid({ items: [{ ...event, actorName: null }], nextCursor: 'opaque' })).toBe(true)
    for (const body of [
      { items: [{ ...event, id: 'tev_1' }], nextCursor: null },
      { items: [{ ...event, actorId: 'usr_1' }], nextCursor: null },
      { items: [{ ...event, payload: {} }], nextCursor: null },
      { items: [{ ...event, eventType: 'unsafe_custom_event' }], nextCursor: null },
      { items: [event] },
    ]) expect(valid(body)).toBe(false)
  })

  it('documents both strict group-order writes, the 50-id ceiling and stale/invalid responses', () => {
    const ajv = new Ajv({ strict: false, validateFormats: false })
    ajv.addSchema(source, 'tasks')
    const valid = ajv.getSchema('tasks#/components/schemas/TaskGroupOrderInput')!
    const fifty = Array.from({ length: 50 }, (_, index) => `tgrp_${index}`)
    expect(valid({ expectedOrder: fifty, order: fifty })).toBe(true)
    for (const body of [
      { expectedOrder: [...fifty, 'tgrp_50'], order: fifty },
      { expectedOrder: fifty, order: [...fifty, 'tgrp_50'] },
      { expectedOrder: ['tgrp_a', 'tgrp_a'], order: ['tgrp_a'] },
      { expectedOrder: [], order: [], extra: true },
    ]) expect(valid(body)).toBe(false)
    for (const [path, response] of [
      ['/api/task-lists/{id}/groups/order', '#/components/schemas/TaskListGroupPage'],
      ['/api/task-groups/order', '#/components/schemas/TaskGroupPage'],
    ] as const) {
      const operation = source.paths[path].put as Operation
      expect(operation.requestBody?.required).toBe(true)
      for (const status of ['409', '422']) {
        expect(operation.responses?.[status]?.content?.['application/json']?.schema)
          .toEqual({ $ref: '#/components/schemas/TaskError' })
      }
      expect(operation.responses?.['200']?.content?.['application/json']?.schema).toEqual({ $ref: response })
    }
  })

  it('keeps required and optional task inputs distinct in the generated SDK', () => {
    const file = resolve(openapi, 'dist-sdk/index.d.ts')
    const program = ts.createProgram([file], { noLib: true, types: [], noResolve: true })
    const checker = program.getTypeChecker()
    const source = program.getSourceFile(file)!
    const components = source.statements.find(node => ts.isInterfaceDeclaration(node) && node.name.text === 'components')
    expect(components).toBeDefined()
    const schemas = checker.getTypeAtLocation(components!).getProperty('schemas')!
    const types = checker.getTypeOfSymbolAtLocation(schemas, source)
    for (const [input, required] of [['TaskCreate', ['title']], ['TaskReopen', []], ['TaskSettingsPatch', []]] as const) {
      const type = checker.getTypeOfSymbolAtLocation(types.getProperty(input)!, source)
      const properties = type.getProperties()
      expect(properties.length, input).toBeGreaterThan(0)
      expect(properties.filter(prop => !(prop.flags & ts.SymbolFlags.Optional)).map(prop => prop.name), input)
        .toEqual(required)
    }
  })

  it('defines every task path in exactly one source path file', () => {
    const paths = new Set([...routes].map(pair => pair.split(' ')[1]))
    for (const path of source.owners.keys()) paths.add(path)
    expect([...paths].filter(path => path in source.basePaths), 'Task paths defined in base.yml').toEqual([])
    expect([...paths].filter(path => source.owners.get(path)?.length !== 1)
      .map(path => ({ path, files: source.owners.get(path) ?? [] }))).toEqual([])
  })

  const documents: Array<[string, () => Document]> = [
    ['source', () => source],
    ['combined', () => readYaml('dist/combined.openapi.yml')],
    ['yaml', () => readYaml('dist/openapi.yaml')],
    ['json', () => JSON.parse(readFileSync(resolve(openapi, 'dist/openapi.json'), 'utf8')) as Document],
  ]
  for (const [name, load] of documents) {
    it(`${name} matches every registered task operation`, () => {
      const document = load()
      const all = operations(document.paths ?? {})
      const documented = all.filter(({ path }) => taskPath(path))
      expect(difference(routes, new Set(documented.map(({ pair }) => pair)))).toEqual({ missing: [], extra: [] })

      const idCounts = new Map<string, number>()
      for (const { operation } of all) {
        const id = operation?.operationId
        if (id) idCounts.set(id, (idCounts.get(id) ?? 0) + 1)
      }
      for (const { path, pair, item, operation } of documented) {
        expect(operation.operationId, pair).toMatch(/^[a-z][A-Za-z0-9]*$/)
        expect(idCounts.get(operation.operationId!), pair).toBe(1)
        expect(operation.security, pair).toEqual([{ bearerAuth: [] }])
        checkParameters(path, [item.parameters, operation.parameters], pair)
        const responses = operation.responses ?? {}
        expect(responses['401'], pair).toBeDefined()
        const success = Object.keys(responses).filter(status => /^2\d\d$/.test(status))
        expect(success.length, pair).toBeGreaterThan(0)
        for (const status of success) {
          if (status !== '204') {
            expect(responses[status]?.content?.['application/json']?.schema, `${pair} ${status}`).toBeTruthy()
          }
        }
        if (name !== 'source') expect(item, pair).toEqual(source.paths[path])
      }
      if (name !== 'source') {
        const taskSchemas = (doc: Document) => Object.fromEntries(
          Object.entries(doc.components?.schemas ?? {}).filter(([schema]) => /^(Task|Todo)/.test(schema)),
        )
        expect(taskSchemas(document)).toEqual(taskSchemas(source))
      }
    })
  }
})

describe('Task operation comparison', () => {
  const registered = new Set(['GET /api/tasks/{id}', 'DELETE /api/tasks/{id}'])
  const documented = [...registered]

  it.each([
    ['an extra registered route', new Set([...registered, 'POST /api/tasks']), documented,
      { missing: ['POST /api/tasks'], extra: [] }],
    ['a removed operation', registered, documented.slice(0, 1),
      { missing: ['DELETE /api/tasks/{id}'], extra: [] }],
    ['a wrong method', registered, [documented[0], 'PATCH /api/tasks/{id}'],
      { missing: ['DELETE /api/tasks/{id}'], extra: ['PATCH /api/tasks/{id}'] }],
    ['a renamed path parameter', registered, [documented[0], 'DELETE /api/tasks/{taskId}'],
      { missing: ['DELETE /api/tasks/{id}'], extra: ['DELETE /api/tasks/{taskId}'] }],
  ] as const)('reports %s', (_name, routes, operations, expected) => {
    expect(difference(routes, new Set(operations))).toEqual(expected)
  })
})
