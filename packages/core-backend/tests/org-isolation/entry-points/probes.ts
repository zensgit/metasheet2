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
import type { ActorKey, ObjectSet, OrgObjects } from '../../helpers/multi-org-fixture'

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

export interface WriteProbe {
  /** The manifest row. */
  row: string
  /** Extra body; ids come from the set being written to. */
  body?: (objects: OrgObjects) => unknown
}

const record = (o: OrgObjects): unknown => ({ sheetId: o.ids.sheet, data: { [o.ids.field!]: 'written-by-someone-else' } })
const renamed = (): unknown => ({ name: 'renamed-by-someone-else' })

/**
 * Writes against open rows: a member of B (and the others) really changes A's objects. Each needs a body the route
 * accepts, so they are written out one by one. Destructive ones come last.
 */
export const OPEN_WRITE_PROBES: readonly WriteProbe[] = [
  { row: 'POST /api/multitable/records', body: record },
  { row: 'PATCH /api/multitable/records/:recordId', body: record },
  { row: 'POST /api/multitable/fields', body: o => ({ sheetId: o.ids.sheet, name: 'added-by-someone-else', type: 'string' }) },
  { row: 'PATCH /api/multitable/fields/:fieldId', body: renamed },
  { row: 'POST /api/multitable/views', body: o => ({ sheetId: o.ids.sheet, name: 'added-by-someone-else', type: 'grid' }) },
  { row: 'PATCH /api/multitable/views/:viewId', body: renamed },
  { row: 'PATCH /api/multitable/sheets/:sheetId', body: renamed },
  { row: 'POST /api/multitable/sheets', body: o => ({ baseId: o.ids.base, name: 'added-by-someone-else' }) },
  { row: 'PATCH /api/multitable/bases/:baseId', body: renamed },
  { row: 'POST /api/comments', body: o => ({ spreadsheetId: o.ids.sheet, rowId: o.ids.record, content: 'left-by-someone-else' }) },
  { row: 'POST /api/multitable/sheets/:sheetId/dashboards', body: renamed },
  { row: 'PATCH /api/multitable/sheets/:sheetId/dashboards/:id', body: renamed },
  { row: 'PATCH /api/multitable/sheets/:sheetId/charts/:id', body: renamed },
  { row: 'PATCH /api/multitable/sheets/:sheetId/automations/:ruleId', body: renamed },
  { row: 'POST /api/approvals', body: o => ({ templateId: o.ids.approvalTemplate, formData: { reason: 'filed-by-someone-else' } }) },
  { row: 'PATCH /api/approval-templates/:id', body: renamed },
  { row: 'PUT /api/data-sources/:id', body: renamed },
  { row: 'PUT /api/spreadsheets/:id', body: renamed },
  { row: 'DELETE /api/multitable/records/:recordId' },
  { row: 'DELETE /api/data-sources/:id' },
  { row: 'DELETE /api/spreadsheets/:id' },
]

/** Sealed rows whose route looks at the body before it looks at the object: the body it accepts. */
export const SEALED_WRITE_BODIES: Readonly<Record<string, (objects: OrgObjects) => unknown>> = {
  'PATCH /api/approval-template-groups/:id': renamed,
}

/** A write to one row's URL: the override twin travels as POST with the override header. */
export function writeRequest(row: { kind: string; method?: string }): { method: string; headers: Record<string, string> } {
  return row.kind === 'override'
    ? { method: 'POST', headers: { 'x-http-method-override': 'DELETE' } }
    : { method: row.method!, headers: {} }
}
