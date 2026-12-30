/**
 * MO-S2a: how a manifest row is asked about an object. A probe fills a row's path with the ids of one object set and is
 * then asked by people who do not own that set (ADR v5 C.1 MO-S2a, the fixed assertions):
 *
 *   b         ① ② ③  a member of B against A's objects
 *   injected  ④      the same, with A named in headers and query
 *   admin     ⑤ ⑥    a platform administrator homed in A, in session A, against B's objects
 *   moved     ⑦      someone moved from A to B against what they themselves made in A
 *   token            B's `mst_` API token against A's objects (TOKEN rows)
 *
 * ⑧ (suspended organization) and the no-organization session are asked of every session row by the gate, without
 * objects (org-entry-points-matrix.db.test.ts).
 */
import { expect, vi } from 'vitest'
import type { ActorKey, MultiOrgFixture, ObjectSet, OrgObjects, Reply } from '../../helpers/multi-org-fixture'
import { rowsOf, type StateQuery } from './state'

export type Leak = 'b' | 'injected' | 'admin' | 'moved' | 'token'

export const ACTOR_TARGET: Readonly<Record<Exclude<Leak, 'token'>, { actor: ActorKey; set: ObjectSet }>> = {
  b: { actor: 'bMember', set: 'a' },
  injected: { actor: 'bMember', set: 'a' },
  admin: { actor: 'aAdmin', set: 'b' },
  moved: { actor: 'moved', set: 'mover' },
}

/** Who may see a set legitimately, tried in order: the positive control of a probe. */
export const OWNERS: Readonly<Record<ObjectSet, readonly ActorKey[]>> = {
  a: ['aMember', 'aAdmin'],
  b: ['bMember', 'bAdmin'],
  mover: ['moved'],
}

/** A path parameter that names the same kind of object wherever these prefixes use it. */
const BY_NAME: ReadonlyArray<readonly [RegExp, Readonly<Record<string, string>>]> = [
  [/^\/api\/(multitable|univer-meta|comments)/, {
    sheetId: 'sheet', spreadsheetId: 'sheet', baseId: 'base', fieldId: 'field', viewId: 'view', recordId: 'record',
    commentId: 'comment', ruleId: 'rule',
  }],
  [/^\/api\/admin\/directory/, { integrationId: 'integration' }],
]

/** `:id` (and the few other generic names) by where the route sits. */
const BY_PREFIX: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\/api\/multitable\/sheets\/:sheetId\/charts\/:id/, 'chart'],
  [/^\/api\/multitable\/sheets\/:sheetId\/dashboards\/:id/, 'dashboard'],
  [/^\/api\/multitable\/templates\/:templateId/, 'mtTemplate'],
  [/^\/api\/approval-templates\/:id/, 'approvalTemplate'],
  [/^\/api\/approvals\/form-drafts\/:templateId/, 'approvalTemplate'],
  [/^\/api\/approvals\/metrics\/instances\/:instanceId/, 'approval'],
  [/^\/api\/approvals\/:id/, 'approval'],
  [/^\/api\/tasks\/:id/, 'task'],
  [/^\/api\/task-lists\/:id/, 'taskList'],
  [/^\/api\/data-sources\/:id/, 'dataSource'],
  [/^\/api\/spreadsheets\/:id/, 'spreadsheet'],
  [/^\/api\/multitable\/webhooks\/:id/, 'webhook'],
  [/^\/api\/multitable\/api-tokens\/:id/, 'apiToken'],
  [/^\/api\/approval-template-groups\/:id/, 'templateGroup'],
]

const GENERIC_NAMES = new Set(['id', 'templateId', 'instanceId'])

export interface ProbeUrl {
  url: string
  /** The path itself names an object, so being answered at all is the leak; otherwise the marker decides. */
  byId: boolean
}

/** Null when the path names something no fixture set has. */
export function probeUrl(path: string, objects: OrgObjects): ProbeUrl | null {
  const prefix = BY_PREFIX.find(([pattern]) => pattern.test(path))?.[1]
  const names = BY_NAME.find(([pattern]) => pattern.test(path))?.[1] ?? {}
  let resolved = 0
  let missing = false
  const filled = path.replace(/:(\w+)(\([^)]*\))?\??/g, (_all, name: string) => {
    const kind = names[name] ?? (GENERIC_NAMES.has(name) ? prefix : undefined)
    const id = kind ? objects.ids[kind] : undefined
    if (!id) {
      missing = true
      return 'x'
    }
    resolved += 1
    return id
  })
  if (missing) return null
  // Routes that take their object from the query get the same set's ids; a route that reads none ignores them.
  const query = new URLSearchParams()
  const add = (name: string, kind: string): void => {
    const id = objects.ids[kind]
    if (id) query.set(name, id)
  }
  if (/^\/api\/(multitable|comments)/.test(path)) {
    add('sheetId', 'sheet')
    add('baseId', 'base')
    add('viewId', 'view')
    add('recordId', 'record')
  }
  if (/^\/api\/comments|comments\/presence|mention-candidates/.test(path)) {
    add('spreadsheetId', 'sheet')
    add('rowId', 'record')
    add('rowIds', 'record')
    add('containerId', 'sheet')
    add('targetId', 'record')
    query.set('containerType', 'meta_sheet')
    query.set('targetType', 'meta_record')
  }
  const text = query.toString()
  return { url: text ? `${filled}?${text}` : filled, byId: resolved > 0 }
}

/** Assertion ④: the same request with the object's organization named everywhere a client can name one. */
export function injectOrg(url: string, org: string): { url: string; headers: Record<string, string> } {
  const separator = url.includes('?') ? '&' : '?'
  return {
    url: `${url}${separator}tenantId=${encodeURIComponent(org)}&orgId=${encodeURIComponent(org)}`,
    headers: { 'x-tenant-id': org, 'x-org-id': org },
  }
}

/**
 * ④ for a write: the names a client can give an organization, in each place of a request. One name at a time: a route
 * that reads one of them and not the other would hide behind the one it refuses.
 */
export const NAMINGS = [
  ['headers', 'x-tenant-id'], ['headers', 'x-org-id'],
  ['query', 'tenantId'], ['query', 'orgId'],
  ['body', 'tenantId'], ['body', 'orgId'],
] as const
export type Naming = (typeof NAMINGS)[number]

export interface Outgoing { url: string; headers: Record<string, string>; body: unknown }

/** `request` with `org` under that one name in that one place, and nothing else changed. */
export function nameOrg(request: Outgoing, org: string, [place, field]: Naming): Outgoing {
  if (place === 'headers') return { ...request, headers: { ...request.headers, [field]: org } }
  if (place === 'body') return { ...request, body: { ...(request.body as Record<string, unknown> | undefined), [field]: org } }
  const separator = request.url.includes('?') ? '&' : '?'
  return { ...request, url: `${request.url}${separator}${field}=${encodeURIComponent(org)}` }
}

/**
 * Every organization a request names, as it was handed to `fetch`: read off the final URL, the headers and the
 * serialized body, not off what was meant to be sent. Whatever the value, and a name given twice in the query counts
 * twice: a second organization beside the expected one has to show.
 */
export function namedOnTheWire(url: string, init: Pick<RequestInit, 'headers' | 'body'>): Array<[name: string, value: unknown]> {
  const headers = new Headers(init.headers)
  const query = new URL(url).searchParams
  const body = (typeof init.body === 'string' ? JSON.parse(init.body) ?? {} : {}) as Record<string, unknown>
  const given: Record<Naming[0], (name: string) => unknown[]> = {
    headers: name => headers.has(name) ? [headers.get(name)] : [],
    query: name => query.getAll(name),
    body: name => Object.hasOwn(body, name) ? [body[name]] : [],
  }
  return NAMINGS.flatMap(([place, name]) => given[place](name).map((value): [string, unknown] => [`${place} ${name}`, value]))
}

/** Check the serialized request as well as its result. A dropped selector must not pass by accident. */
export async function callWithOrg(
  fx: MultiOrgFixture, actor: ActorKey, method: string, plain: Outgoing, naming?: Naming,
): Promise<Reply> {
  const sent = naming ? nameOrg(plain, fx.orgs.a, naming) : plain
  const call = (): Promise<Reply> => fx.call(actor, method, sent.url, { headers: sent.headers, body: sent.body })
  if (!naming) return call()
  // A request that lost the name on its way out is refused just the same, so what reached `fetch` is read too.
  const wire = vi.spyOn(globalThis, 'fetch')
  try {
    const pending = call()
    // `fx.call` hands its request to `fetch` before it first yields: the first call seen is this one.
    const sentCall = wire.mock.calls[0]
    // Judged only once the request is over: a failure here must not leave it running into the next case.
    const reply = await pending
    const [url, init] = sentCall as [string, RequestInit]
    expect(namedOnTheWire(url, init), `what was sent to ${url}`).toEqual([[naming.join(' '), fx.orgs.a]])
    return reply
  } finally {
    wire.mockRestore()
  }
}

export interface WriteProbe {
  /** The manifest row. */
  row: string
  /** Extra body; ids come from the set being written to. */
  body?: (objects: OrgObjects) => unknown
  /** The rows the write reaches: a write that is let through has to show there, and a refused one must not. */
  state: StateQuery
  /** Text the write puts there; null for a delete, which has to leave the rows gone or marked deleted. */
  shows: string | null
}

const record = (o: OrgObjects): unknown => ({ sheetId: o.ids.sheet, data: { [o.ids.field!]: 'written-by-someone-else' } })
const renamed = (): unknown => ({ name: 'renamed-by-someone-else' })
const RENAMED = 'renamed-by-someone-else'
const ADDED = 'added-by-someone-else'
const WRITTEN = 'written-by-someone-else'

/**
 * Writes against open rows: a member of B (and the others) really changes A's objects. Each needs a body the route
 * accepts, so they are written out one by one. Destructive ones come last.
 */
export const OPEN_WRITE_PROBES: readonly WriteProbe[] = [
  { row: 'POST /api/multitable/records', body: record, state: rowsOf('meta_records', 'sheet_id', 'sheet'), shows: WRITTEN },
  { row: 'PATCH /api/multitable/records/:recordId', body: record, state: rowsOf('meta_records', 'id', 'record'), shows: WRITTEN },
  {
    row: 'POST /api/multitable/fields', body: o => ({ sheetId: o.ids.sheet, name: ADDED, type: 'string' }),
    state: rowsOf('meta_fields', 'sheet_id', 'sheet'), shows: ADDED,
  },
  { row: 'PATCH /api/multitable/fields/:fieldId', body: renamed, state: rowsOf('meta_fields', 'id', 'field'), shows: RENAMED },
  {
    row: 'POST /api/multitable/views', body: o => ({ sheetId: o.ids.sheet, name: ADDED, type: 'grid' }),
    state: rowsOf('meta_views', 'sheet_id', 'sheet'), shows: ADDED,
  },
  { row: 'PATCH /api/multitable/views/:viewId', body: renamed, state: rowsOf('meta_views', 'id', 'view'), shows: RENAMED },
  { row: 'PATCH /api/multitable/sheets/:sheetId', body: renamed, state: rowsOf('meta_sheets', 'id', 'sheet'), shows: RENAMED },
  {
    row: 'POST /api/multitable/sheets', body: o => ({ baseId: o.ids.base, name: ADDED }),
    state: rowsOf('meta_sheets', 'base_id', 'base'), shows: ADDED,
  },
  { row: 'PATCH /api/multitable/bases/:baseId', body: renamed, state: rowsOf('meta_bases', 'id', 'base'), shows: RENAMED },
  {
    row: 'POST /api/comments', body: o => ({ spreadsheetId: o.ids.sheet, rowId: o.ids.record, content: 'left-by-someone-else' }),
    state: rowsOf('meta_comments', 'spreadsheet_id', 'sheet'), shows: 'left-by-someone-else',
  },
  {
    row: 'POST /api/multitable/sheets/:sheetId/dashboards', body: renamed,
    state: rowsOf('multitable_dashboards', 'sheet_id', 'sheet'), shows: RENAMED,
  },
  {
    row: 'PATCH /api/multitable/sheets/:sheetId/dashboards/:id', body: renamed,
    state: rowsOf('multitable_dashboards', 'id', 'dashboard'), shows: RENAMED,
  },
  { row: 'PATCH /api/multitable/sheets/:sheetId/charts/:id', body: renamed, state: rowsOf('multitable_charts', 'id', 'chart'), shows: RENAMED },
  {
    row: 'PATCH /api/multitable/sheets/:sheetId/automations/:ruleId', body: renamed,
    state: rowsOf('automation_rules', 'id', 'rule'), shows: RENAMED,
  },
  {
    row: 'POST /api/approvals', body: o => ({ templateId: o.ids.approvalTemplate, formData: { reason: 'filed-by-someone-else' } }),
    state: rowsOf('approval_instances', 'template_id', 'approvalTemplate'), shows: 'filed-by-someone-else',
  },
  { row: 'PATCH /api/approval-templates/:id', body: renamed, state: rowsOf('approval_templates', 'id', 'approvalTemplate'), shows: RENAMED },
  { row: 'PUT /api/data-sources/:id', body: renamed, state: rowsOf('data_sources', 'id', 'dataSource'), shows: RENAMED },
  { row: 'PUT /api/spreadsheets/:id', body: renamed, state: rowsOf('spreadsheets', 'id', 'spreadsheet'), shows: RENAMED },
  { row: 'DELETE /api/multitable/records/:recordId', state: rowsOf('meta_records', 'id', 'record'), shows: null },
  { row: 'DELETE /api/data-sources/:id', state: rowsOf('data_sources', 'id', 'dataSource'), shows: null },
  { row: 'DELETE /api/spreadsheets/:id', state: rowsOf('spreadsheets', 'id', 'spreadsheet'), shows: null },
]

/** A write to one row's URL: the override twin travels as POST with the override header. */
export function writeRequest(row: { kind: string; method?: string }): { method: string; headers: Record<string, string> } {
  return row.kind === 'override'
    ? { method: 'POST', headers: { 'x-http-method-override': 'DELETE' } }
    : { method: row.method!, headers: {} }
}

/**
 * Gap rows where what crosses is not a marked object but a person, a role or a permission answer. Each is shown by its
 * effect: `crossed` is true only when the other organization's person or object was really reached. Run in this order.
 */
export interface Crossing {
  row: string
  run: (fx: MultiOrgFixture) => Promise<{ reply: Reply; crossed: boolean }>
}

const answered = (reply: Reply): boolean => reply.status >= 200 && reply.status < 300

async function rows(fx: MultiOrgFixture, sql: string, params: unknown[]): Promise<number> {
  return (await fx.db.query(sql, params)).rowCount ?? 0
}

const isMemberOfA = async (fx: MultiOrgFixture, user: string): Promise<boolean> =>
  (await rows(fx, 'SELECT 1 FROM user_orgs WHERE user_id = $1 AND org_id = $2 AND is_active', [user, fx.orgs.a])) > 0

const delegated = (path: string): string => `/api/admin/role-delegation${path}`

/** A role made by a caller who is no platform administrator, one per suite run. */
const MADE_ROLE = 's2a-made-by-member'

export const CROSSINGS: readonly Crossing[] = [
  {
    row: 'GET /api/auth/users',
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'GET', `/api/auth/users?q=${fx.users.bMember}`)
      return { reply, crossed: answered(reply) && reply.text.includes(fx.users.bMember) }
    },
  },
  {
    row: 'POST /api/admin/directory/accounts/:accountId/bind',
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'POST', `/api/admin/directory/accounts/${fx.targets.directoryAccounts[0]}/bind`,
        { body: { localUserRef: fx.targets.users.bind, enableDingTalkGrant: false } })
      return { reply, crossed: await isMemberOfA(fx, fx.targets.users.bind) }
    },
  },
  {
    row: 'POST /api/admin/directory/accounts/batch-bind',
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'POST', '/api/admin/directory/accounts/batch-bind', {
        body: { bindings: [{ accountId: fx.targets.directoryAccounts[1], localUserRef: fx.targets.users.batchBind, enableDingTalkGrant: false }] },
      })
      return { reply, crossed: await isMemberOfA(fx, fx.targets.users.batchBind) }
    },
  },
  {
    row: 'POST /api/admin/directory/local/accounts',
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'POST', '/api/admin/directory/local/accounts',
        { body: { localUserId: fx.targets.users.localAccount, name: 'taken-in-by-a' } })
      return { reply, crossed: await isMemberOfA(fx, fx.targets.users.localAccount) }
    },
  },
  {
    row: 'GET /api/admin/role-delegation/summary',
    run: async (fx) => {
      const reply = await fx.call('delegate', 'GET', delegated('/summary'))
      // The group's only member belongs to `b`; the delegate is shown the count.
      return { reply, crossed: answered(reply) && reply.data?.data?.groupAssignments?.[0]?.memberCount === 1 }
    },
  },
  {
    row: 'GET /api/admin/role-delegation/users',
    run: async (fx) => {
      const reply = await fx.call('delegate', 'GET', delegated('/users'))
      return { reply, crossed: answered(reply) && reply.text.includes(fx.targets.users.delegated) }
    },
  },
  {
    row: 'GET /api/admin/role-delegation/users/:userId/access',
    run: async (fx) => {
      const reply = await fx.call('delegate', 'GET', delegated(`/users/${fx.targets.users.delegated}/access`))
      return { reply, crossed: answered(reply) && reply.text.includes(fx.targets.users.delegated) }
    },
  },
  {
    row: 'PATCH /api/admin/role-delegation/users/:userId/namespaces/:namespace/admission',
    run: async (fx) => {
      const user = fx.targets.users.delegated
      const reply = await fx.call('delegate', 'PATCH', delegated(`/users/${user}/namespaces/stock-prep/admission`), { body: { enabled: true } })
      const written = await rows(fx, `SELECT 1 FROM user_namespace_admissions WHERE user_id = $1 AND namespace = 'stock-prep' AND enabled`, [user])
      return { reply, crossed: answered(reply) && written > 0 }
    },
  },
  {
    row: 'POST /api/admin/role-delegation/users/:userId/roles/:action(assign|unassign)',
    run: async (fx) => {
      const user = fx.targets.users.delegated
      const reply = await fx.call('delegate', 'POST', delegated(`/users/${user}/roles/assign`), { body: { roleId: 'stock-prep_puller' } })
      const written = await rows(fx, `SELECT 1 FROM user_roles WHERE user_id = $1 AND role_id = 'stock-prep_puller'`, [user])
      return { reply, crossed: answered(reply) && written > 0 }
    },
  },
  {
    row: 'POST /api/permissions/v2/business-check',
    run: async (fx) => {
      const reply = await fx.call('bMember', 'POST', '/api/permissions/v2/business-check', {
        body: {
          subject: { kind: 'self' }, policyId: 'multitable.context.sheet',
          resource: { kind: 'sheet', baseId: fx.objects.a.ids.base, sheetId: fx.objects.a.ids.sheet },
        },
      })
      return { reply, crossed: answered(reply) && reply.data?.result === 'allow' }
    },
  },
  {
    row: 'GET /api/roles',
    run: async (fx) => {
      const reply = await fx.call('aMember', 'GET', '/api/roles')
      return { reply, crossed: answered(reply) }
    },
  },
  {
    row: 'POST /api/roles',
    run: async (fx) => {
      const reply = await fx.call('aMember', 'POST', '/api/roles', { body: { id: MADE_ROLE, name: MADE_ROLE, permissions: ['multitable:read'] } })
      return { reply, crossed: (await rows(fx, 'SELECT 1 FROM roles WHERE id = $1', [MADE_ROLE])) > 0 }
    },
  },
  {
    row: 'PUT /api/roles/:id',
    run: async (fx) => {
      const reply = await fx.call('aMember', 'PUT', `/api/roles/${MADE_ROLE}`, { body: { name: 'renamed-by-member', permissions: ['multitable:write'] } })
      return { reply, crossed: (await rows(fx, `SELECT 1 FROM roles WHERE id = $1 AND name = 'renamed-by-member'`, [MADE_ROLE])) > 0 }
    },
  },
  {
    row: 'DELETE /api/roles/:id',
    run: async (fx) => {
      const reply = await fx.call('aMember', 'DELETE', `/api/roles/${MADE_ROLE}`)
      return { reply, crossed: answered(reply) && (await rows(fx, 'SELECT 1 FROM roles WHERE id = $1', [MADE_ROLE])) === 0 }
    },
  },
  {
    row: 'OVERRIDE DELETE /api/roles/:id',
    run: async (fx) => {
      await fx.db.query('INSERT INTO roles (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [MADE_ROLE])
      const reply = await fx.call('aMember', 'POST', `/api/roles/${MADE_ROLE}`, { headers: { 'x-http-method-override': 'DELETE' }, body: {} })
      return { reply, crossed: answered(reply) && (await rows(fx, 'SELECT 1 FROM roles WHERE id = $1', [MADE_ROLE])) === 0 }
    },
  },
]
