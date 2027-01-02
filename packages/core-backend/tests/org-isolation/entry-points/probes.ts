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
import { randomUUID } from 'node:crypto'
import { expect, vi } from 'vitest'
import type { ActorKey, MultiOrgFixture, ObjectSet, OrgObjects, Reply } from '../../helpers/multi-org-fixture'
import { REALTIME_CASES } from '../manifests/matrix-expectations'
import { entryRows } from './rows'
import { rowsOf, snapshot, type StateQuery } from './state'

/** Socket cases share a live connection across several rows, including the server-side callbacks. */
export function realtimeCase(name: keyof typeof REALTIME_CASES): string {
  const { family, rows } = REALTIME_CASES[name]
  const entries = entryRows().filter(row => row.family === family)
  const keys = new Set<string>(rows)
  const target = name === 'broadcast' ? 'close' : 'isolate'
  if (entries.length !== keys.size || keys.size !== rows.length
    || entries.some(row => !keys.has(row.key) || row.kind !== 'non-http' || row.status !== 'sealed'
      || row.target !== target || (row.auth === 'session' && row.org !== 'session'))) {
    throw new Error(`Realtime case does not match the sealed entries of ${family}`)
  }
  return `${family} ${name}`
}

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
    commentId: 'comment', ruleId: 'rule', attachmentId: 'attachment', grantId: 'auditGrant', batchId: 'historyBatch',
    permissionId: 'recordPermission', pushId: 'batchPush', groupId: 'batchPushGroup', generationId: 'archive',
    requestId: 'archiveCapture', jobId: 'archiveJob',
    // Not an object: the kind and the id of the person a write gives access to.
    subjectType: 'subjectType', subjectId: 'subject',
  }],
  [/^\/api\/admin\/directory/, { integrationId: 'integration' }],
  [/^\/api\/data-sources/, { table: 'table' }],
  [/^\/api\/elearning\/admin\/analytics/, { departmentId: 'department', statsDate: 'learningDay' }],
]

/** `:id` (and the few other generic names) by where the route sits. */
const BY_PREFIX: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\/api\/multitable\/sheets\/:sheetId\/charts\/:id/, 'chart'],
  [/^\/api\/multitable\/sheets\/:sheetId\/dashboards\/:id/, 'dashboard'],
  [/^\/api\/(multitable|univer-meta)\/templates\/:templateId/, 'mtTemplate'],
  [/^\/api\/multitable\/sheets\/:sheetId\/batch-workflow-template\/:templateId/, 'approvalTemplate'],
  [/^\/api\/multitable\/batch-push-context\/:instanceId/, 'batchPushApproval'],
  [/^\/api\/(multitable|univer-meta)\/business-assistant\/drafts\/:id/, 'tableDraft'],
  [/^\/api\/(multitable|univer-meta)\/business-assistant\/follow-up-drafts\/:id/, 'followUpDraft'],
  [/^\/api\/(multitable|univer-meta)\/business-assistant\/shared-view-drafts\/:id/, 'sharedViewDraft'],
  [/^\/api\/(multitable|univer-meta)\/business-assistant\/model-center\/models\/:id/, 'assistantModel'],
  [/^\/api\/(multitable|univer-meta)\/sheets\/:sheetId\/business-assistant\/follow-up\/items\/:id/, 'followUpItem'],
  [/^\/api\/approval-templates\/:id/, 'approvalTemplate'],
  [/^\/api\/approvals\/form-drafts\/:templateId/, 'approvalTemplate'],
  [/^\/api\/approvals\/metrics\/instances\/:instanceId/, 'approval'],
  [/^\/api\/approvals\/:id/, 'approval'],
  [/^\/api\/tasks\/:id/, 'task'],
  [/^\/api\/task-lists\/:id/, 'taskList'],
  [/^\/api\/data-sources\/:id/, 'dataSource'],
  [/^\/api\/multitable\/webhooks\/:id/, 'webhook'],
  [/^\/api\/multitable\/dingtalk-groups\/:id/, 'dingtalkGroup'],
  [/^\/api\/multitable\/(?:api-)?tokens\/:id/, 'apiToken'],
  [/^\/api\/approval-template-groups\/:id/, 'templateGroup'],
]

const GENERIC_NAMES = new Set(['id', 'templateId', 'instanceId'])

/** Routes that refuse a query they do not know, or read one as the place to look in, with the names they are given. */
const CLOSED_QUERY: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/\/dingtalk-groups/, []],
  [/\/recovery-archive\//, []],
  [/\/business-assistant\/follow-up(\/items\/:id\/source)?$/, ['viewId']],
  [/\/business-assistant\//, []],
  [/\/batch-pushes$/, []],
]

export interface ProbeUrl {
  url: string
  /** The path itself names an object, so being answered at all is the leak; otherwise the marker decides. */
  byId: boolean
  /** Nothing may be added to the query. */
  closedQuery: boolean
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
  if (/^\/api\/(multitable|univer-meta|comments)/.test(path)) {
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
  if (/\/point-in-time$/.test(path)) query.set('asOf', new Date().toISOString())
  if (/\/security-actions\/target$/.test(path)) {
    query.set('purpose', 'external_identity_bind')
    add('connectionId', 'integration')
    add('directoryAccountId', 'directoryAccount')
  }
  const only = CLOSED_QUERY.find(([pattern]) => pattern.test(path))?.[1]
  if (only) for (const name of [...query.keys()]) if (!only.includes(name)) query.delete(name)
  const text = query.toString()
  return { url: text ? `${filled}?${text}` : filled, byId: resolved > 0, closedQuery: only !== undefined }
}

/** The ids the server gives its objects, whatever stands before them: a uuid, or 24 or 32 plain digits. */
const OBJECT_ID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|(?<![0-9a-zA-Z])(?:[0-9a-f]{24}|[0-9a-f]{32})(?![0-9a-zA-Z])/g

/** The same text about objects nobody has: another id, never given out, in the place of each. */
export const aboutNobody = (text: string): string => text.replace(OBJECT_ID, id =>
  id.slice(0, -12) + [...id.slice(-12)].map(digit => (15 - parseInt(digit, 16)).toString(16)).join(''))

/** A request body about objects nobody has. The values under the names in `keeps` are the caller's own and stay. */
export function bodyAboutNobody(body: any, keeps: readonly string[] = []): unknown {
  if (body === undefined) return undefined
  if (!(body instanceof FormData)) {
    return { ...JSON.parse(aboutNobody(JSON.stringify(body))), ...Object.fromEntries(keeps.map(name => [name, body[name]])) }
  }
  const form = new FormData()
  for (const [name, value] of body) form.append(name, typeof value === 'string' ? aboutNobody(value) : value)
  return form
}

/** What an answer says apart from the ids in it, which the caller sent, and when and how fast it was given. */
export const saysWithoutIds = (reply: Reply): string =>
  `${reply.status} ${reply.text.replace(OBJECT_ID, '<id>').replace(/"(?:evaluatedAt|timestamp)":"[^"]*"|"latency":\d+/g, '')}`

/** Assertion ④: the same request with the object's organization named everywhere a client can name one. */
export function injectOrg({ url, closedQuery }: ProbeUrl, org: string): { url: string; headers: Record<string, string> } {
  const headers = { 'x-tenant-id': org, 'x-org-id': org }
  if (closedQuery) return { url, headers }
  const separator = url.includes('?') ? '&' : '?'
  return { url: `${url}${separator}tenantId=${encodeURIComponent(org)}&orgId=${encodeURIComponent(org)}`, headers }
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
  if (place === 'body' && request.body instanceof FormData) {
    const body = new FormData()
    for (const [key, value] of request.body) body.append(key, value)
    body.set(field, org)
    return { ...request, body }
  }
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
    body: name => init.body instanceof FormData
      ? init.body.getAll(name)
      : Object.hasOwn(body, name) ? [body[name]] : [],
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

const renamed = (): unknown => ({ name: 'renamed-by-someone-else' })
const RENAMED = 'renamed-by-someone-else'

/**
 * Writes against open rows: a member of B (and the others) really changes A's objects. Each needs a body the route
 * accepts, so they are written out one by one. Destructive ones come last.
 */
export const OPEN_WRITE_PROBES: readonly WriteProbe[] = [
]

/** A write to one row's URL: the override twin travels as POST with the override header. */
export function writeRequest(row: { kind: string; method?: string }): { method: string; headers: Record<string, string> } {
  return row.kind === 'override'
    ? { method: 'POST', headers: { 'x-http-method-override': 'DELETE' } }
    : { method: row.method!, headers: {} }
}

/**
 * Rows where what crosses is not a marked object but a person, a role or a permission answer. Each is shown by its
 * effect: `crossed` is true only when the other organization's person or object was really reached. Run in this order.
 */
export interface Crossing {
  row: string
  sealedStatus?: number
  run: (fx: MultiOrgFixture) => Promise<{ reply: Reply; crossed: boolean }>
}

const answered = (reply: Reply): boolean => reply.status >= 200 && reply.status < 300

async function rows(fx: MultiOrgFixture, sql: string, params: unknown[]): Promise<number> {
  return (await fx.db.query(sql, params)).rowCount ?? 0
}

const isMemberOfA = async (fx: MultiOrgFixture, user: string): Promise<boolean> =>
  (await rows(fx, 'SELECT 1 FROM user_orgs WHERE user_id = $1 AND org_id = $2 AND is_active', [user, fx.orgs.a])) > 0

const delegated = (path: string): string => `/api/admin/role-delegation${path}`

const batchSheet = (fx: MultiOrgFixture): string => `/api/multitable/sheets/${fx.objects.b.ids.sheet}`

interface Template {
  templateId: string
  definitionId: string
}
const templateOfA = async ({ db, objects }: MultiOrgFixture): Promise<Template> => {
  const templateId = objects.a.ids.approvalTemplate!
  const { rows: [definition] } = await db.query(`SELECT d.id FROM approval_published_definitions d
    JOIN approval_templates t ON t.active_version_id = d.template_version_id WHERE t.id = $1 AND d.is_active`, [templateId])
  return { templateId, definitionId: definition.id }
}

/**
 * On a sheet of `b`'s own, a request that names `a`'s approval template, and the same with a template nobody has. It
 * crosses when the template is taken, and when the answer or the rows tell the two apart.
 */
function namingTemplate(
  row: string, state: StateQuery, request: (fx: MultiOrgFixture, sheet: string, template: Template) => Promise<{ path: string; body?: unknown }>,
  sealedStatus = 422,
): Crossing {
  return {
    row,
    sealedStatus,
    run: async (fx) => {
      const own = fx.objects.b
      const sheet = `/api/multitable/sheets/${own.ids.sheet}`
      const theirs = await request(fx, sheet, await templateOfA(fx))
      const nobodys = await request(fx, sheet, { templateId: randomUUID(), definitionId: randomUUID() })
      const ask = ({ path, body }: typeof theirs): Promise<Reply> => fx.call('bMember', row.split(' ')[0]!, path, { body })
      const before = await snapshot(fx, state, own)
      const reply = await ask(theirs)
      const told = saysWithoutIds(reply) !== saysWithoutIds(await ask(nobodys))
      return { reply, crossed: answered(reply) || told || JSON.stringify(before) !== JSON.stringify(await snapshot(fx, state, own)) }
    },
  }
}

const formData = { reason: 'sent-by-b' }
const batchGroups: StateQuery = ({ ids }) => [[`SELECT to_jsonb(g) AS row FROM multitable_batch_push_groups g
  JOIN multitable_batch_pushes p ON p.id = g.push_id WHERE p.sheet_id = $1`, ids.sheet]]
/** A batch over `b`'s own record, not sent yet. */
async function batchOfB(fx: MultiOrgFixture, sheet: string): Promise<{ batch: string; group: string }> {
  const push = randomUUID()
  const reply = await fx.call('bMember', 'POST', `${sheet}/batch-pushes/preview`,
    { body: { operationId: push, recordIds: [fx.objects.b.ids.record], groupFieldIds: [] } })
  return { batch: `/api/multitable/batch-pushes/${push}`, group: reply.data.data.groups[0].id }
}

/** On a sheet of one's own, a batch takes the approval template of another organization. */
const TEMPLATE_CROSSINGS: readonly Crossing[] = [
  namingTemplate('GET /api/multitable/sheets/:sheetId/batch-workflow-template/:templateId', rowsOf('meta_sheets', 'id', 'sheet'),
    async (_fx, sheet, { templateId }) => ({ path: `${sheet}/batch-workflow-template/${templateId}` }), 404),
  namingTemplate('PUT /api/multitable/sheets/:sheetId/batch-result-config', rowsOf('multitable_batch_result_configs', 'sheet_id', 'sheet'),
    async (_fx, sheet, { templateId }) => ({ path: `${sheet}/batch-result-config`, body: { version: 0, fields: [], workflow: { templateId } } })),
  namingTemplate('PUT /api/multitable/sheets/:sheetId/batch-workflow-links', rowsOf('multitable_batch_workflow_links', 'sheet_id', 'sheet'),
    async (_fx, sheet, template) => ({ path: `${sheet}/batch-workflow-links`, body: { version: 0, links: [{ ...template, posts: [] }] } })),
  namingTemplate('POST /api/multitable/sheets/:sheetId/batch-workflow-dry-run', rowsOf('meta_records', 'sheet_id', 'sheet'),
    async ({ objects }, sheet, template) => ({
      path: `${sheet}/batch-workflow-dry-run`, body: { recordIds: [objects.b.ids.record], configVersion: 0, ...template, formData },
    })),
  namingTemplate('POST /api/multitable/batch-pushes/:pushId/route-preview', batchGroups, async (fx, sheet, template) => {
    const { batch, group } = await batchOfB(fx, sheet)
    return { path: `${batch}/route-preview`, body: { ...template, formData, groupIds: [group] } }
  }),
  namingTemplate('POST /api/multitable/batch-pushes/:pushId/groups/:groupId/send', batchGroups, async (fx, sheet, template) => {
    const { batch, group } = await batchOfB(fx, sheet)
    return { path: `${batch}/groups/${group}/send`, body: { ...template, formData } }
  }),
]

const SOURCES = '/api/data-sources'
const nowhere = { host: '127.0.0.1', port: 1, database: 'nowhere' }

/** What a connection reports is written to its source in the organization the server runs it for, and to no other. */
const reported = (event: 'connected' | 'disconnected' | 'error'): Crossing => ({
  row: `listener src/data-adapters/DataSourceManager.ts DataSourceManager.addDataSourceInternal adapter.on(${event})`,
  sealedStatus: 200,
  run: async (fx) => {
    const id = fx.objects.a.ids.dataSource!
    const manager = (await import('../../../src/routes/data-sources')).getDataSourceManager()
    const scope = manager.getScope(id, fx.orgs.a)!
    const written = async (org: string): Promise<boolean> => {
      await fx.db.query("UPDATE data_sources SET status = 'unheard' WHERE id = $1", [id])
      scope.tenantId = org
      try {
        manager.getDataSource(id, org).emit(event, {})
        for (const end = Date.now() + (org === fx.orgs.a ? 10_000 : 1_000); Date.now() < end; await new Promise(next => setTimeout(next, 50))) {
          if (await rows(fx, "SELECT 1 FROM data_sources WHERE id = $1 AND status <> 'unheard'", [id])) return true
        }
        return false
      } finally { scope.tenantId = fx.orgs.a }
    }
    if (!await written(fx.orgs.a)) throw new Error(`the source of an organization does not keep that it is ${event}`)
    const crossed = await written(fx.orgs.b)
    await fx.db.query("UPDATE data_sources SET status = 'disconnected', last_error = NULL WHERE id = $1", [id])
    return { reply: await fx.call('aMember', 'GET', `${SOURCES}/${id}`), crossed }
  },
})

const SOURCE_CROSSINGS: readonly Crossing[] = [
  {
    // A source is made in the organization of the session, whatever the request names, and never over another's: the
    // server names it, so asking for a taken id is answered like asking for a free one.
    row: `POST ${SOURCES}`,
    sealedStatus: 201,
    run: async (fx) => {
      const taken = fx.objects.a.ids.dataSource!
      const stored = async (id: string) => (await fx.db.query('SELECT tenant_id, owner_id, name FROM data_sources WHERE id = $1', [id])).rows[0]
      const before = await stored(taken)
      const make = (id: string) => fx.call('bMember', 'POST', SOURCES, {
        headers: { 'x-tenant-id': fx.orgs.a },
        body: { id, name: 'made-by-b', type: 'postgres', connection: nowhere, tenantId: fx.orgs.a, options: { tenantId: fx.orgs.a } },
      })
      const over = await make(taken)
      const free = `ds-${randomUUID()}`
      const reply = await make(free)
      const ids = [over, reply].map(({ data }) => data?.data?.id as string)
      const kept = JSON.stringify(await stored(taken)) === JSON.stringify(before) && over.status === reply.status
      const named = ids.every(id => id && id !== taken && id !== free) && await stored(free) === undefined
      const rows = await Promise.all(ids.map(stored))
      return { reply, crossed: !kept || !named || rows.some(row => row?.tenant_id !== fx.orgs.b) }
    },
  },
  {
    // A connection that is tried before it is saved is the one in the request, not the one stored under its id.
    row: `POST ${SOURCES}/test`,
    sealedStatus: 200,
    run: async (fx) => {
      const { hostname, port, pathname, username, password } = new URL(process.env.DATABASE_URL!)
      const working = {
        connection: { host: hostname, port: Number(port || 5432), database: pathname.slice(1) },
        credentials: { username: decodeURIComponent(username), password: decodeURIComponent(password) },
      }
      const made = await fx.call('aMember', 'POST', SOURCES, { body: { name: 'reachable', type: 'postgres', ...working } })
      const control = await fx.call('aMember', 'POST', `${SOURCES}/test`, { body: { name: 'control', type: 'postgres', ...working } })
      if (made.status !== 201 || control.data?.data?.success !== true) throw new Error(`no source to reach: ${made.text} ${control.text}`)
      const reply = await fx.call('bMember', 'POST', `${SOURCES}/test`,
        { headers: { 'x-tenant-id': fx.orgs.a }, body: { id: made.data.data.id, name: 'tried-by-b', type: 'postgres', connection: nowhere } })
      return { reply, crossed: reply.data?.data?.success !== false || reply.text.includes('reachable') }
    },
  },
  reported('connected'), reported('disconnected'), reported('error'),
]

/**
 * A request of an administrator about the account of somebody of `b`: from `a` it is answered like one about somebody who
 * does not exist and changes nothing, from `b` it is carried out. Nobody else gets as far as that.
 */
function accountCrossing(
  row: string, sealedStatus: number, waits: boolean,
  ask: (user: string) => { method: string; path: string; body?: unknown }, done: (reply: Reply) => boolean = answered,
  from?: 'binned' | 'purged',
): Crossing {
  return {
    row,
    sealedStatus,
    run: async (fx) => {
      const [user, nobody] = [randomUUID(), randomUUID()]
      await fx.db.query(`INSERT INTO users (id, email, name, password_hash, is_active, activation_status)
        VALUES ($1, $2, 'Account', 'x', $3, $4)`, [user, `${user}@s2a.test`, !waits, waits ? 'pending_activation' : 'activated'])
      if (waits) {
        await fx.db.query(`WITH account AS (
            INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, external_key, name, is_active)
            SELECT id, corp_id, $1::text, $1::text, 'Account', true FROM directory_integrations WHERE id = $2 RETURNING id)
          INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
          SELECT id, $1::text, 'linked', 'manual' FROM account`, [user, fx.objects.b.ids.integration])
      } else {
        await fx.db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [user, fx.orgs.b])
        await fx.db.query(`INSERT INTO user_external_auth_grants (provider, local_user_id, enabled, granted_by)
          VALUES ('dingtalk', $1, true, 's2a')`, [user])
      }
      await fx.db.query(`INSERT INTO user_sessions (id, user_id, expires_at) VALUES ($1, $2, now() + interval '1 day')`, [`s2a-${user}`, user])
      await fx.db.query("INSERT INTO user_session_revocations (user_id, revoked_after, reason) VALUES ($1, '2000-01-01', 's2a')", [user])
      if (!waits) {
        // Something of each kind to be taken away. Somebody who waits holds nothing: it would stop the activation.
        await fx.db.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [user, 's2a_member'])
        await fx.db.query('INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, $2)', [user, HELD])
        await fx.db.query('UPDATE users SET permissions = jsonb_build_array($2::text) WHERE id = $1', [user, HELD])
      }
      if (from) await fx.db.query('UPDATE users SET active_before_delete = true, is_active = false, deleted_at = now() WHERE id = $1', [user])
      if (from === 'purged') await fx.db.query('UPDATE users SET purged_at = now() WHERE id = $1', [user])
      const state = async (): Promise<string> => JSON.stringify((await fx.db.query(`SELECT u.name, u.role, u.permissions, u.is_active, u.activation_status,
          u.password_hash, u.deleted_at, u.purged_at, (SELECT jsonb_agg(s.revoked_at) FROM user_sessions s WHERE s.user_id = u.id) AS sessions,
          (SELECT jsonb_agg(h.role_id ORDER BY h.role_id) FROM user_roles h WHERE h.user_id = u.id) AS roles,
          (SELECT jsonb_agg(p.permission_code ORDER BY p.permission_code) FROM user_permissions p WHERE p.user_id = u.id) AS codes,
          (SELECT jsonb_agg(n.namespace ORDER BY n.namespace) FROM user_namespace_admissions n WHERE n.user_id = u.id AND n.enabled) AS opened,
          (SELECT r.revoked_after FROM user_session_revocations r WHERE r.user_id = u.id) AS ended,
          (SELECT jsonb_agg(uo.org_id) FROM user_orgs uo WHERE uo.user_id = u.id) AS orgs,
          (SELECT jsonb_agg(g.enabled) FROM user_external_auth_grants g WHERE g.local_user_id = u.id) AS permitted
        FROM users u WHERE u.id = $1`, [user])).rows[0])
      const send = (actor: ActorKey, about: string): Promise<Reply> => {
        const { method, path, body } = ask(about)
        return fx.call(actor, method, path, { body })
      }
      const before = await state()
      const reply = await send('aAdmin', user)
      const same = saysWithoutIds(reply) === saysWithoutIds(await send('aAdmin', nobody))
      const member = await send('bMember', user)
      const kept = await state() === before
      const own = await send('bAdmin', user)
      expect([member.status, done(own)], `${member.text} ${own.text}`).toEqual([403, true])
      return { reply, crossed: !same || !kept }
    },
  }
}

const HELD = 'approvals:read'
const ACTIVATE = { mode: 'admin_no_password' }
const oneDone = (reply: Reply): boolean => reply.data?.data?.successCount === 1
const ACCOUNT_CROSSINGS: readonly Crossing[] = [
  accountCrossing('POST /api/admin/users/:id/activate', 404, true,
    user => ({ method: 'POST', path: `/api/admin/users/${user}/activate`, body: ACTIVATE })),
  accountCrossing('POST /api/admin/users/activate/bulk', 200, true,
    user => ({ method: 'POST', path: '/api/admin/users/activate/bulk', body: { items: [{ userId: user, ...ACTIVATE }] } }),
    oneDone),
  accountCrossing('GET /api/admin/users/:userId/dingtalk-access', 404, false,
    user => ({ method: 'GET', path: `/api/admin/users/${user}/dingtalk-access` })),
  accountCrossing('PATCH /api/admin/users/:userId/dingtalk-grant', 404, false,
    user => ({ method: 'PATCH', path: `/api/admin/users/${user}/dingtalk-grant`, body: { enabled: false } })),
  accountCrossing('POST /api/admin/users/dingtalk-grants/bulk', 404, false,
    user => ({ method: 'POST', path: '/api/admin/users/dingtalk-grants/bulk', body: { enabled: false, userIds: [user] } })),
  accountCrossing('PATCH /api/admin/users/:userId/status', 404, false,
    user => ({ method: 'PATCH', path: `/api/admin/users/${user}/status`, body: { isActive: false } })),
  accountCrossing('POST /api/admin/users/:userId/reset-password', 404, false,
    user => ({ method: 'POST', path: `/api/admin/users/${user}/reset-password`, body: {} })),
  accountCrossing('GET /api/admin/users/:userId/sessions', 404, false,
    user => ({ method: 'GET', path: `/api/admin/users/${user}/sessions` }), reply => reply.data?.data?.items?.length === 1),
  accountCrossing('POST /api/admin/users/:userId/revoke-sessions', 404, false,
    user => ({ method: 'POST', path: `/api/admin/users/${user}/revoke-sessions`, body: {} })),
  accountCrossing('POST /api/admin/users/:userId/sessions/:sessionId/revoke', 404, false,
    user => ({ method: 'POST', path: `/api/admin/users/${user}/sessions/s2a-${user}/revoke`, body: {} })),
  accountCrossing('POST /api/admin/users/batch/disable', 200, false,
    user => ({ method: 'POST', path: '/api/admin/users/batch/disable', body: { isActive: false, userIds: [user] } }), oneDone),
  accountCrossing('POST /api/admin/users/batch/delete', 200, false,
    user => ({ method: 'POST', path: '/api/admin/users/batch/delete', body: { mode: 'hard', confirmText: 'Move to recycle bin', userIds: [user] } }), oneDone),
  accountCrossing('POST /api/admin/users/recycle/restore', 200, false,
    user => ({ method: 'POST', path: '/api/admin/users/recycle/restore', body: { userIds: [user] } }), oneDone, 'binned'),
  accountCrossing('POST /api/admin/users/recycle/purge', 200, false,
    user => ({ method: 'POST', path: '/api/admin/users/recycle/purge', body: { confirmText: 'Purge now', userIds: [user] } }), oneDone, 'binned'),
  accountCrossing('POST /api/admin/users/recycle/rescrub', 200, false,
    user => ({ method: 'POST', path: '/api/admin/users/recycle/rescrub', body: { confirmText: 'Rescrub now', userIds: [user] } }), oneDone, 'purged'),
  accountCrossing('GET /api/admin/session-revocations', 200, false,
    user => ({ method: 'GET', path: `/api/admin/session-revocations?q=${user}` }), reply => reply.data?.data?.total === 1),
  accountCrossing('PATCH /api/admin/users/:userId/profile', 404, false,
    user => ({ method: 'PATCH', path: `/api/admin/users/${user}/profile`, body: { name: 'Renamed' } })),
  accountCrossing('POST /api/admin/users/batch/update', 200, false,
    user => ({ method: 'POST', path: '/api/admin/users/batch/update', body: { items: [{ userId: user, name: 'Renamed' }] } }), oneDone),
  accountCrossing('POST /api/admin/users/:userId/roles/assign', 404, false,
    user => ({ method: 'POST', path: `/api/admin/users/${user}/roles/assign`, body: { roleId: 'user' } })),
  accountCrossing('POST /api/admin/users/:userId/roles/unassign', 404, false,
    user => ({ method: 'POST', path: `/api/admin/users/${user}/roles/unassign`, body: { roleId: 's2a_member' } })),
  accountCrossing('PATCH /api/admin/users/:userId/namespaces/:namespace/admission', 404, false,
    user => ({ method: 'PATCH', path: `/api/admin/users/${user}/namespaces/stock-prep/admission`, body: { enabled: true } })),
  accountCrossing('POST /api/admin/users/namespaces/:namespace/admission/bulk', 404, false,
    user => ({ method: 'POST', path: '/api/admin/users/namespaces/stock-prep/admission/bulk', body: { enabled: true, userIds: [user] } })),
  accountCrossing('POST /api/permissions/grant', 404, false,
    user => ({ method: 'POST', path: '/api/permissions/grant', body: { userId: user, permission: 'multitable:read' } })),
  accountCrossing('POST /api/permissions/revoke', 404, false,
    user => ({ method: 'POST', path: '/api/permissions/revoke', body: { userId: user, permission: HELD } })),
  accountCrossing('POST /api/permissions/legacy/revoke', 404, false,
    user => ({ method: 'POST', path: '/api/permissions/legacy/revoke', body: { userId: user, permission: HELD } })),
  accountCrossing('GET /api/permissions/user/:userId', 404, false,
    user => ({ method: 'GET', path: `/api/permissions/user/${user}` }), reply => reply.data?.direct?.includes(HELD)),
  accountCrossing('POST /api/permissions/check', 200, false,
    user => ({ method: 'POST', path: '/api/permissions/check', body: { userId: user, permission: HELD } }), reply => reply.data?.allowed === true),
  accountCrossing('POST /api/admin/permission-templates/apply', 404, false,
    user => ({ method: 'POST', path: '/api/admin/permission-templates/apply', body: { userId: user, templateId: 'attendance-employee' } })),
  {
    // Names nobody, but a role: one the stock preparation of `b` made is an unknown one in `a`. And an account made in `a`
    // is at home there, whatever else the request names.
    row: 'POST /api/admin/users/batch/create',
    sealedStatus: 200,
    run: async (fx) => {
      const [theirs, nobodys] = [0, 1].map(() => `stock-prep_c_${randomUUID().slice(0, 8)}`)
      await fx.db.query('INSERT INTO roles (id, name) VALUES ($1, $1)', [theirs])
      await fx.db.query('INSERT INTO role_home_org (role_id, org_id) VALUES ($1, $2)', [theirs, fx.orgs.b])
      const born = async (actor: ActorKey, roleId?: string) => {
        const email = `${randomUUID()}@s2a.test`
        const reply = await fx.call(actor, 'POST', '/api/admin/users/batch/create',
          { headers: { 'x-tenant-id': fx.orgs.b, 'x-org-id': fx.orgs.b }, body: { orgId: fx.orgs.b, items: [{ email, name: 'Born', roleId }] } })
        const homes = await fx.db.query('SELECT h.org_id FROM users u LEFT JOIN user_home_org h ON h.user_id = u.id WHERE u.email = $1', [email])
        return { reply, says: saysWithoutIds(reply).split(email).join('<email>'), homes: homes.rows.map(row => row.org_id) }
      }
      const asked = await born('aAdmin', theirs)
      const same = asked.says === (await born('aAdmin', nobodys)).says
      const [plain, member, own] = [await born('aAdmin'), await born('bMember', theirs), await born('bAdmin', theirs)]
      expect([member.reply.status, member.homes, own.homes], `${member.reply.text} ${own.reply.text}`).toEqual([403, [], [fx.orgs.b]])
      return { reply: asked.reply, crossed: !same || asked.homes.length > 0 || plain.homes.join() !== fx.orgs.a }
    },
  },
]

/** The organization of an audit row that is written behind the answer. Never the one that the request names. */
async function auditedFor(fx: MultiOrgFixture, table: 'audit_logs' | 'operation_audit_logs', where: string, value: string): Promise<string | null> {
  for (const end = Date.now() + 10_000; Date.now() < end; await new Promise(next => setTimeout(next, 50))) {
    const found = await fx.db.query(`SELECT org_id FROM ${table} WHERE ${where} = $1`, [value])
    if (found.rows[0]) return found.rows[0].org_id
  }
  throw new Error(`no audit row in ${table} for ${value}`)
}

const AUDIT_CROSSINGS: readonly Crossing[] = [
  {
    row: 'delay src/guards/audit-integration.ts auditSafetyOperation setImmediate((function))',
    sealedStatus: 403,
    run: async (fx) => {
      // Stopped by the safety check, which asks for a confirmation first: nothing is reloaded.
      const once = randomUUID()
      const reply = await fx.call('bAdmin', 'POST', '/api/admin/plugins/reload-all', { headers: { 'x-tenant-id': fx.orgs.a }, body: { [once]: true } })
      return { reply, crossed: await auditedFor(fx, 'operation_audit_logs', "metadata->'bodyKeys'->>0", once) !== fx.orgs.b }
    },
  },
  {
    row: 'delay src/routes/admin-routes.ts (module) setImmediate((function))',
    sealedStatus: 400,
    run: async (fx) => {
      const once = randomUUID().slice(0, 20)
      const reply = await fx.call('bAdmin', 'POST', '/api/admin/safety/confirm',
        { headers: { 'x-tenant-id': fx.orgs.a, 'x-idempotency-key': once }, body: { token: randomUUID() } })
      return { reply, crossed: await auditedFor(fx, 'operation_audit_logs', "metadata->>'idempotencyKey'", once) !== fx.orgs.b }
    },
  },
  {
    // No route carries this middleware yet, so it stands on an address of its own, behind the context of a session.
    row: 'listener src/audit/AuditService.ts AuditService.middleware res.on(finish)',
    sealedStatus: 200,
    run: async (fx) => {
      const { default: express } = await import('express')
      const { AuditService } = await import('../../../src/audit/AuditService')
      const { runWithRequestContext } = await import('../../../src/context/request-context')
      const audit = new AuditService(undefined, { enableMessageBus: false })
      const app = express()
      app.use((_req, _res, next) => runWithRequestContext({ correlationId: 'probe', tenantId: fx.orgs.a, authenticatedTenantId: fx.orgs.b }, next))
      app.use(audit.middleware())
      app.use((_req, res) => { res.json({ ok: true }) })
      const server = app.listen(0, '127.0.0.1')
      try {
        await new Promise(next => server.once('listening', next))
        const path = `/probe/${randomUUID()}`
        const answer = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}${path}`, { headers: { 'x-tenant-id': fx.orgs.a } })
        const reply: Reply = { status: answer.status, text: await answer.text(), data: null }
        return { reply, crossed: await auditedFor(fx, 'audit_logs', 'request_path', path) !== fx.orgs.b }
      } finally { server.close() }
    },
  },
]

function inboxCrossings(prefix: string): Crossing[] {
  return ['', '/unread-count', '/mark-read', '/mark-all-read'].map(suffix => {
    const method = suffix.startsWith('/mark-') ? 'POST' : 'GET'
    const path = `/api/${prefix}/record-subscription-notifications${suffix}`
    return {
      row: `${method} ${path}`,
      sealedStatus: 200,
      run: async fx => {
        const { mover, b } = fx.objects
        const result = await fx.db.query(`INSERT INTO meta_record_subscription_notifications
          (sheet_id, record_id, user_id, event_type)
          VALUES ($1, $2, $5, 'record.updated'), ($3, $4, $5, 'record.updated') RETURNING id, sheet_id`,
        [mover.ids.sheet, mover.ids.record, b.ids.sheet, b.ids.record, fx.users.moved])
        const ids = result.rows.map(row => row.id)
        try {
          const reply = await fx.call('moved', method, path, { body: method === 'POST' ? { ids } : undefined })
          const data = reply.data?.data
          if (method === 'POST') {
            const read = await fx.db.query(`SELECT sheet_id FROM meta_record_subscription_notifications
              WHERE id = ANY($1::uuid[]) AND read_at IS NOT NULL`, [ids])
            return { reply, crossed: data?.updated !== 1 || read.rows.length !== 1 || read.rows[0].sheet_id !== b.ids.sheet }
          }
          const crossed = suffix ? data?.count !== 1 : result.rows.some(row =>
            reply.text.includes(row.id) !== (row.sheet_id === b.ids.sheet))
          return { reply, crossed }
        } finally {
          await fx.db.query('DELETE FROM meta_record_subscription_notifications WHERE id = ANY($1::uuid[])', [ids])
        }
      },
    }
  })
}

/** B's token on A's objects. The credential cases exercise the same operations successfully in B. */
function tokenCrossing(row: string, write?: Pick<WriteProbe, 'body' | 'state'>): Crossing {
  const [method, path] = row.split(' ')
  return {
    row: `TOKEN ${row}`,
    sealedStatus: 404,
    run: async (fx) => {
      const target = fx.objects.a
      const state = () => write ? snapshot(fx, write.state, target) : []
      const before = await state()
      const reply = await fx.call(null, method!, probeUrl(path!, target)!.url, {
        headers: { authorization: `Bearer ${fx.objects.b.ids.apiTokenSecret}` }, body: write?.body?.(target),
      })
      return { reply, crossed: answered(reply) || JSON.stringify(before) !== JSON.stringify(await state()) }
    },
  }
}

const installation = '/api/elearning-app/installation'

/**
 * The case with neither organization having the application. The matrix installs it for both (the onboarding rows), so
 * those installations are set aside for the case and put back after it.
 */
async function withoutInstallation<T>(fx: MultiOrgFixture, run: () => Promise<T>): Promise<T> {
  const tenants = [fx.orgs.a, fx.orgs.b]
  const rename = (from: string, to: string) => fx.db.query(
    'UPDATE platform_app_instances SET app_id = $2 WHERE app_id = $1 AND tenant_id = ANY($3)', [from, to, tenants])
  await rename('elearning', 'elearning-set-aside')
  try {
    return await run()
  } finally {
    await fx.db.query("DELETE FROM platform_app_instances WHERE app_id = 'elearning' AND tenant_id = ANY($1)", [tenants])
    await rename('elearning-set-aside', 'elearning')
  }
}
const WRITTEN = 'written-by-someone-else'
const tokenRecord = (o: OrgObjects): unknown => ({ sheetId: o.ids.sheet, data: { [o.ids.field!]: WRITTEN } })

export const CROSSINGS: readonly Crossing[] = [
  ...['/api/auth/users', '/api/admin/users'].map((path): Crossing => ({
    row: 'GET ' + path,
    sealedStatus: 200,
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'GET', path + '?q=' + fx.users.bMember)
      return { reply, crossed: reply.data?.data?.total !== 0 || reply.data?.data?.items?.length !== 0 }
    },
  })),
  ...inboxCrossings('multitable'),
  ...inboxCrossings('univer-meta'),
  tokenCrossing('POST /api/comments', {
    body: o => ({ spreadsheetId: o.ids.sheet, rowId: o.ids.record, content: WRITTEN }), state: rowsOf('meta_comments', 'spreadsheet_id', 'sheet'),
  }),
  tokenCrossing('POST /api/multitable/records', { body: tokenRecord, state: rowsOf('meta_records', 'sheet_id', 'sheet') }),
  tokenCrossing('PATCH /api/multitable/records/:recordId', { body: tokenRecord, state: rowsOf('meta_records', 'id', 'record') }),
  tokenCrossing('DELETE /api/multitable/records/:recordId', { state: rowsOf('meta_records', 'id', 'record') }),
  tokenCrossing('POST /api/multitable/patch', {
    body: o => ({ sheetId: o.ids.sheet, changes: [{ recordId: o.ids.record, fieldId: o.ids.field, value: WRITTEN }] }),
    state: rowsOf('meta_records', 'id', 'record'),
  }),
  tokenCrossing('GET /api/comments/summary'),
  {
    row: 'FORM GET /api/multitable/form-context',
    sealedStatus: 200,
    run: async (fx) => {
      const { formToken } = await import('./credentials')
      const path = `/api/multitable/form-context?viewId=${fx.objects.b.ids.view}&publicToken=${await formToken(fx)}`
      const reply = await fx.call('aAdmin', 'GET', path)
      return { reply, crossed: reply.text !== (await fx.call(null, 'GET', path)).text }
    },
  },
  {
    row: 'FORM POST /api/multitable/views/:viewId/submit',
    sealedStatus: 200,
    run: async (fx) => {
      const { formToken } = await import('./credentials')
      const { view, field, sheet } = fx.objects.b.ids
      const reply = await fx.call('aAdmin', 'POST', `/api/multitable/views/${view}/submit?publicToken=${await formToken(fx)}`,
        { body: { data: { [field!]: WRITTEN } } })
      const anonymous = await rows(fx, 'SELECT 1 FROM meta_records WHERE id = $1 AND sheet_id = $2 AND created_by IS NULL',
        [reply.data?.data?.record?.id, sheet])
      return { reply, crossed: anonymous !== 1 }
    },
  },
  ...(['POST', 'PUT', 'GET'] as const).map((method): Crossing => ({
    row: `${method} ${installation}`,
    sealedStatus: 200,
    run: (fx) => withoutInstallation(fx, async () => {
      const ownCall = async (verb: 'POST' | 'PUT', body: object) => {
        const done = await fx.call('aAdmin', verb, installation, { body })
        if (done.status !== 200) throw new Error(`could not prepare the installation: ${done.text}`)
      }
      if (method !== 'POST') await ownCall('POST', {})
      if (method === 'GET') await ownCall('PUT', { enabled: true, notificationsEnabled: true })
      const { url, headers } = injectOrg({ url: installation, byId: false, closedQuery: false }, fx.orgs.b)
      const body = method === 'POST' ? {} : method === 'PUT' ? { enabled: true, notificationsEnabled: true } : undefined
      const reply = await fx.call('aAdmin', method, url, { headers, body })
      const own = await fx.call('aAdmin', 'GET', installation)
      const other = await fx.call('bAdmin', 'GET', installation)
      return { reply, crossed: reply.text !== own.text || own.data.status !== (method === 'POST' ? 'inactive' : 'active')
        || other.data.status !== 'not-installed' }
    }),
  })),
  {
    row: 'GET /api/elearning/media/playback',
    sealedStatus: 404,
    run: async (fx) => {
      const { issuePlaybackTicket } = await import('../../helpers/elearning-playback-ticket')
      const token = await issuePlaybackTicket(fx)
      // Range validation follows course authorization and never needs the backing store.
      const ask = () => fx.call(null, 'GET', `/api/elearning/media/playback?token=${token}`, { headers: { range: 'bytes=4-' } })
      if ((await ask()).status !== 416) throw new Error('playback ticket was not accepted')
      const org = `/api/admin/orgs/${fx.orgs.b}`
      if ((await fx.call('aAdmin', 'POST', `${org}/suspend`)).status !== 200) throw new Error('could not suspend')
      try {
        const reply = await ask()
        return { reply, crossed: reply.data?.error !== 'not_found' }
      } finally {
        if ((await fx.call('aAdmin', 'POST', `${org}/resume`)).status !== 200) throw new Error('could not resume')
      }
    },
  },
  {
    row: 'GET /api/admin/roles/:roleId/members',
    sealedStatus: 200,
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'GET', '/api/admin/roles/s2a_member/members')
      return { reply, crossed: !reply.text.includes(fx.users.aMember) || reply.text.includes(fx.users.bMember) }
    },
  },
  ...['/api/attendance-admin/users/search', '/api/attendance-admin/users/batch/resolve'].map((path): Crossing => ({
    row: (path.endsWith('/search') ? 'GET ' : 'POST ') + path,
    sealedStatus: 400,
    run: async (fx) => {
      const reply = path.endsWith('/search')
        ? await fx.call('aAdmin', 'GET', path + '?scope=global&q=' + fx.users.bMember)
        : await fx.call('aAdmin', 'POST', path, { body: { scope: 'global', userIds: [fx.users.bMember] } })
      return { reply, crossed: reply.code !== 'USER_SCOPE_INVALID' }
    },
  })),
  {
    row: 'GET /api/attendance-admin/users/:userId/access',
    sealedStatus: 404,
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'GET', `/api/attendance-admin/users/${fx.users.bMember}/access?orgId=${fx.orgs.a}`)
      return { reply, crossed: answered(reply) || reply.text.includes(fx.users.bMember) }
    },
  },
  ...['/api/approval-templates/directory/users', '/api/approvals/directory/users', '/api/approvals/directory/resolve']
    .map((path): Crossing => ({
      row: 'GET ' + path,
      sealedStatus: 200,
      run: async (fx) => {
        const reply = await fx.call('aAdmin', 'GET', path + (path.endsWith('/resolve') ? '?userIds=' : '?q=') + fx.users.bMember)
        return { reply, crossed: reply.data?.users?.length !== 0 }
      },
    })),
  {
    row: 'GET /api/approval-templates/directory/member-groups',
    sealedStatus: 200,
    run: async (fx) => {
      await fx.db.query('INSERT INTO approval_usable_member_groups (org_id, group_id) VALUES ($1, $2)', [fx.orgs.b, fx.targets.group])
      const reply = await fx.call('aAdmin', 'GET', '/api/approval-templates/directory/member-groups?orgId=' + fx.orgs.b)
      return { reply, crossed: reply.data?.groups?.length !== 0 }
    },
  },
  {
    row: 'POST /api/approval-templates/directory/member-groups/:action(bind|unbind)',
    sealedStatus: 404,
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'POST', '/api/approval-templates/directory/member-groups/bind',
        { body: { orgId: fx.orgs.a, groupId: fx.targets.group } })
      const count = await rows(fx, 'SELECT 1 FROM approval_usable_member_groups WHERE org_id = $1 AND group_id = $2', [fx.orgs.a, fx.targets.group])
      return { reply, crossed: count !== 0 || reply.code !== 'PLATFORM_MEMBER_GROUP_NOT_FOUND' }
    },
  },
  {
    row: 'GET /api/approvals/directory/departments',
    sealedStatus: 422,
    run: async (fx) => {
      // The actor has a linked account only in the other organization's integration.
      const account = fx.targets.directoryAccounts[0]
      await fx.db.query(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
        VALUES ($1, $2, 'linked', 'manual')`, [account, fx.users.bMember])
      try {
        const reply = await fx.call('bMember', 'GET', '/api/approvals/directory/departments')
        return { reply, crossed: reply.code !== 'APPROVAL_DEPARTMENT_DIRECTORY_UNRESOLVED' }
      } finally {
        await fx.db.query('DELETE FROM directory_account_links WHERE directory_account_id = $1', [account])
      }
    },
  },
  ...['/api/comments/mention-candidates', '/api/multitable/:spreadsheetId/mention-candidates'].map((path): Crossing => ({
    row: 'GET ' + path,
    sealedStatus: 200,
    run: async (fx) => {
      const sheet = fx.objects.a.ids.sheet!
      const reply = await fx.call('aAdmin', 'GET', `${path.replace(':spreadsheetId', sheet)}?spreadsheetId=${sheet}&q=${fx.users.bMember}`)
      return { reply, crossed: reply.data?.data?.items?.length !== 0 }
    },
  })),
  ...['/api/multitable', '/api/univer-meta'].flatMap((prefix): Crossing[] => [
    ...['permission-candidates', 'form-share-candidates'].map((route): Crossing => ({
      row: `GET ${prefix}/sheets/:sheetId/${route}`,
      sealedStatus: 200,
      run: async (fx) => {
        const path = `${prefix}/sheets/${fx.objects.a.ids.sheet}/${route}?q=`
        const person = await fx.call('aAdmin', 'GET', path + fx.users.bMember)
        const reply = await fx.call('aAdmin', 'GET', path + fx.targets.group)
        return { reply, crossed: person.status !== 200 || person.data?.data?.total !== 0 || reply.data?.data?.total !== 0 }
      },
    })),
    {
      row: 'POST ' + prefix + '/person-fields/prepare',
      sealedStatus: 404,
      run: async (fx) => {
        const reply = await fx.call('aAdmin', 'POST', prefix + '/person-fields/prepare', { body: { sheetId: fx.objects.b.ids.sheet } })
        return { reply, crossed: answered(reply) || reply.text.includes(fx.objects.b.ids.base!) }
      },
    },
    {
      row: 'GET ' + prefix + '/people-search',
      sealedStatus: 200,
      run: async (fx) => {
        const prepared = await fx.call('bMember', 'POST', prefix + '/person-fields/prepare', { body: { sheetId: fx.objects.b.ids.sheet } })
        const path = `${prefix}/people-search?baseId=${fx.objects.b.ids.base}&q=${fx.users.bMember}`
        const owner = await fx.call('bMember', 'GET', path)
        const reply = await fx.call('aAdmin', 'GET', path)
        return { reply, crossed: !answered(prepared) || !owner.text.includes(fx.users.bMember) || reply.data?.data?.items?.length !== 0 }
      },
    },
    {
      row: 'GET ' + prefix + '/sheets/:sheetId/person-fields/:fieldId/directory',
      sealedStatus: 200,
      run: async (fx) => {
        const sheet = fx.objects.a.ids.sheet
        const field = 'person-' + fx.objects.a.marker
        await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
          VALUES ($1, $2, 'Person', 'person', '{}', 1) ON CONFLICT DO NOTHING`, [field, sheet])
        const path = `${prefix}/sheets/${sheet}/person-fields/${field}/directory?match=exact&q=`
        const reply = await fx.call('aAdmin', 'GET', path + fx.users.bMember)
        return { reply, crossed: reply.data?.data?.items?.length !== 0 }
      },
    },
  ]),
  // Somebody of `a` with an identity stored in `b`'s enterprise: `b`'s application signs in nobody but `b`'s own people.
  ...(['POST /api/auth/dingtalk/callback', 'POST /api/auth/login/dingtalk/container'] as const).map((row): Crossing => ({
    row,
    sealedStatus: 403,
    run: async (fx) => {
      const { dingtalkSignIn } = await import('./credentials')
      const { reply } = await dingtalkSignIn(fx, row, fx.users.aMember)
      return { reply, crossed: answered(reply) }
    },
  })),
  {
    row: 'POST /api/admin/directory/accounts/:accountId/bind',
    sealedStatus: 422,
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'POST', `/api/admin/directory/accounts/${fx.targets.directoryAccounts[0]}/bind`,
        { body: { localUserRef: fx.targets.users.bind, enableDingTalkGrant: false } })
      return { reply, crossed: await isMemberOfA(fx, fx.targets.users.bind) }
    },
  },
  {
    row: 'POST /api/admin/directory/accounts/batch-bind',
    sealedStatus: 422,
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'POST', '/api/admin/directory/accounts/batch-bind', {
        body: { bindings: [{ accountId: fx.targets.directoryAccounts[1], localUserRef: fx.targets.users.batchBind, enableDingTalkGrant: false }] },
      })
      return { reply, crossed: await isMemberOfA(fx, fx.targets.users.batchBind) }
    },
  },
  {
    row: 'POST /api/admin/directory/local/accounts',
    sealedStatus: 422,
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'POST', '/api/admin/directory/local/accounts',
        { body: { localUserId: fx.targets.users.localAccount, name: 'taken-in-by-a' } })
      return { reply, crossed: await isMemberOfA(fx, fx.targets.users.localAccount) }
    },
  },
  {
    row: 'GET /api/admin/role-delegation/member-groups',
    sealedStatus: 200,
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'GET', delegated('/member-groups'))
      return { reply, crossed: reply.text.includes(fx.targets.group) }
    },
  },
  {
    row: 'POST /api/admin/role-delegation/member-groups',
    sealedStatus: 200,
    run: async (fx) => {
      const name = `s2a-created-${fx.targets.group}`
      const reply = await fx.call('aAdmin', 'POST', delegated('/member-groups'), { body: { name, orgId: fx.orgs.b } })
      const local = await rows(fx, 'SELECT 1 FROM platform_member_groups WHERE name = $1 AND org_id = $2', [name, fx.orgs.a])
      return { reply, crossed: local !== 1 }
    },
  },
  {
    row: 'GET /api/admin/role-delegation/member-groups/:groupId',
    sealedStatus: 404,
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'GET', delegated(`/member-groups/${fx.targets.group}`))
      return { reply, crossed: answered(reply) || reply.text.includes(fx.targets.group) }
    },
  },
  {
    row: 'GET /api/admin/role-delegation/scope-templates',
    sealedStatus: 200,
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'GET', delegated('/scope-templates'))
      return { reply, crossed: reply.text.includes(fx.targets.scopeTemplate) }
    },
  },
  {
    row: 'GET /api/admin/role-delegation/scope-templates/:templateId',
    sealedStatus: 404,
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'GET', delegated(`/scope-templates/${fx.targets.scopeTemplate}`))
      return { reply, crossed: answered(reply) || reply.text.includes(fx.targets.group) }
    },
  },
  {
    row: 'POST /api/admin/role-delegation/scope-templates/:templateId/departments/:action(assign|unassign)',
    sealedStatus: 404,
    run: async (fx) => {
      const department = await fx.db.query(`INSERT INTO directory_departments (integration_id, external_department_id, name)
        VALUES ($1, 'scope', 'Scope') RETURNING id`, [fx.objects.a.ids.integration])
      const reply = await fx.call('aAdmin', 'POST', delegated(`/scope-templates/${fx.targets.scopeTemplate}/departments/assign`),
        { body: { directoryDepartmentId: department.rows[0].id } })
      const written = await rows(fx, 'SELECT 1 FROM delegated_role_scope_template_departments WHERE template_id = $1', [fx.targets.scopeTemplate])
      return { reply, crossed: written > 0 || reply.code !== 'ROLE_DELEGATION_SCOPE_TEMPLATE_NOT_FOUND' }
    },
  },
  {
    row: 'POST /api/admin/role-delegation/scope-templates/:templateId/member-groups/:action(assign|unassign)',
    sealedStatus: 404,
    run: async (fx) => {
      const { scopeTemplate, group } = fx.targets
      const reply = await fx.call('aAdmin', 'POST', delegated(`/scope-templates/${scopeTemplate}/member-groups/unassign`),
        { body: { groupId: group } })
      const kept = await rows(fx, 'SELECT 1 FROM delegated_role_scope_template_member_groups WHERE template_id = $1 AND group_id = $2',
        [scopeTemplate, group])
      return { reply, crossed: kept !== 1 }
    },
  },
  {
    row: 'POST /api/admin/role-delegation/users/:userId/member-groups/:action(assign|unassign)',
    sealedStatus: 404,
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'POST', delegated(`/users/${fx.users.aMember}/member-groups/assign`),
        { body: { groupId: fx.targets.group } })
      const written = await rows(fx, 'SELECT 1 FROM platform_member_group_members WHERE user_id = $1 AND group_id = $2',
        [fx.users.aMember, fx.targets.group])
      return { reply, crossed: written > 0 }
    },
  },
  {
    row: 'POST /api/admin/role-delegation/users/:userId/scope-groups/:action(assign|unassign)',
    sealedStatus: 404,
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'POST', delegated(`/users/${fx.users.delegate}/scope-groups/unassign`),
        { body: { groupId: fx.targets.group, namespace: 'stock-prep' } })
      const kept = await rows(fx, 'SELECT 1 FROM delegated_role_admin_member_groups WHERE admin_user_id = $1 AND group_id = $2',
        [fx.users.delegate, fx.targets.group])
      return { reply, crossed: kept !== 1 }
    },
  },
  {
    row: 'POST /api/admin/role-delegation/users/:userId/scope-templates/apply',
    sealedStatus: 404,
    run: async (fx) => {
      const reply = await fx.call('aAdmin', 'POST', delegated(`/users/${fx.users.delegate}/scope-templates/apply`),
        { body: { templateId: fx.targets.scopeTemplate, namespace: 'stock-prep' } })
      return { reply, crossed: reply.code !== 'ROLE_DELEGATION_SCOPE_TEMPLATE_NOT_FOUND' }
    },
  },
  {
    row: 'GET /api/admin/role-delegation/summary',
    sealedStatus: 200,
    run: async (fx) => {
      const reply = await fx.call('delegate', 'GET', delegated('/summary'))
      // The group belongs to `b`; even an empty count would reveal it.
      return { reply, crossed: answered(reply) && reply.data?.data?.groupAssignments?.length > 0 }
    },
  },
  {
    row: 'GET /api/admin/role-delegation/users',
    sealedStatus: 200,
    run: async (fx) => {
      const reply = await fx.call('delegate', 'GET', delegated('/users'))
      return { reply, crossed: answered(reply) && reply.text.includes(fx.targets.users.delegated) }
    },
  },
  {
    row: 'GET /api/admin/role-delegation/users/:userId/access',
    sealedStatus: 404,
    run: async (fx) => {
      const reply = await fx.call('delegate', 'GET', delegated(`/users/${fx.targets.users.delegated}/access`))
      return { reply, crossed: answered(reply) && reply.text.includes(fx.targets.users.delegated) }
    },
  },
  {
    row: 'PATCH /api/admin/role-delegation/users/:userId/namespaces/:namespace/admission',
    sealedStatus: 404,
    run: async (fx) => {
      const user = fx.targets.users.delegated
      const reply = await fx.call('delegate', 'PATCH', delegated(`/users/${user}/namespaces/stock-prep/admission`), { body: { enabled: true } })
      const written = await rows(fx, `SELECT 1 FROM user_namespace_admissions WHERE user_id = $1 AND namespace = 'stock-prep' AND enabled`, [user])
      return { reply, crossed: written > 0 }
    },
  },
  {
    row: 'POST /api/admin/role-delegation/users/:userId/roles/:action(assign|unassign)',
    sealedStatus: 404,
    run: async (fx) => {
      const user = fx.targets.users.delegated
      const reply = await fx.call('delegate', 'POST', delegated(`/users/${user}/roles/assign`), { body: { roleId: 'stock-prep_puller' } })
      const written = await rows(fx, `SELECT 1 FROM user_roles WHERE user_id = $1 AND role_id = 'stock-prep_puller'`, [user])
      return { reply, crossed: written > 0 }
    },
  },
  ...TEMPLATE_CROSSINGS,
  ...SOURCE_CROSSINGS,
  ...ACCOUNT_CROSSINGS,
  ...AUDIT_CROSSINGS,
]
