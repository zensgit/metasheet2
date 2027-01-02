/**
 * MO-H10-P: the stock-preparation table action (MX-40), per-project sheets on.
 *
 * Every set gets real objects made through the server: a registered project sheet, a data source that reads a small PLM
 * in the scratch database, and, where a route works on them, dry-run jobs, large-BOM jobs, plans, apply jobs and stored
 * conflict policies. The other organization asks with the owner's project number and job ids.
 */
import { randomBytes } from 'node:crypto'
import { expect } from 'vitest'
import type { ActorKey, MultiOrgFixture, ObjectSet, Reply } from '../../helpers/multi-org-fixture'
import type { ObjectCases, ObjectRead, ObjectWrite } from './runner'

const ACTION = 'plm.stock-preparation.pull-bom.v1'
export const BASE = `/api/integration/table-actions/${ACTION}`
const ROW = '/api/integration/table-actions/:actionId'
const PLUGIN = 'plugin-integration-core'

/** Lower case throughout: the reader does not quote the names it is given. */
const READ_PLAN = {
  matchField: 'filecode',
  pathExAttr: { object: 'dn_pdm_pathexattrinfo', matchField: 'filecode', pathIdField: 'parent_obj_id' },
  pathInfo: { object: 'dn_pdm_pathinfo', idField: 'obj_id' },
  orderHead: { object: 'dn_pdm_orderheadinfo', idField: 'obj_id', pathIdField: 'path_id' },
  orderDetail: {
    object: 'dn_pdm_orderdetailinfo', orderIdField: 'order_id', componentIdField: 'part_id',
    quantityField: 'quantity', sortField: 'sort_id',
  },
  part: {
    object: 'dn_pdm_partlibraryinfo', idField: 'obj_id', codeField: 'identityno', nameField: 'identityname',
    materialField: 'material', versionField: 'sysver',
  },
  bomHead: {
    object: 'dn_pdm_bomheadinfo', parentPartField: 'part_id', bomIdField: 'bom_id', versionField: 'sysver',
    activeField: 'bom_able',
  },
  bomDetail: {
    object: 'dn_pdm_bomdetailsinfo', bomParentField: 'bom_pid', componentIdField: 'part_id',
    quantityField: 'bom_exattr1', sortField: 'sort_id',
  },
}

/** What the deployment sets; the plugin reads the action when it starts. */
export const ACTION_ENV: Record<string, string> = {
  MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED: 'true',
  MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED: 'true',
  STOCK_PREP_SANDBOX_MODE: 'true',
  STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS: 'plm_stock_preparation_sandbox',
  INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: JSON.stringify([{
    actionId: ACTION,
    source: { externalSystemId: 'h10p-plm', kind: 'data-source:sql-readonly', readPlan: READ_PLAN },
    target: { sheetId: 'h10p-deployment-sheet', objectId: 'plm_stock_preparation_sandbox' },
  }]),
}

const memberOf = (set: ObjectSet): ActorKey => (set === 'a' ? 'aMember' : set === 'b' ? 'bMember' : 'moved')
const adminOf = (set: ObjectSet): ActorKey => (set === 'b' ? 'bAdmin' : 'aAdmin')
const hex = (bytes: number): string => randomBytes(bytes).toString('hex')

async function made(fx: MultiOrgFixture, actor: ActorKey, method: string, url: string, body?: unknown): Promise<Reply> {
  const reply = await fx.call(actor, method, url, { body })
  if (reply.status < 200 || reply.status >= 300) {
    throw new Error(`h10p setup: ${actor} ${method} ${url} -> ${reply.status} ${reply.text.slice(0, 600)}`)
  }
  return reply
}

const PLM_DDL = [
  'CREATE TABLE dn_pdm_pathexattrinfo (filecode text, parent_obj_id text)',
  'CREATE TABLE dn_pdm_pathinfo (obj_id text)',
  'CREATE TABLE dn_pdm_orderheadinfo (obj_id text, path_id text)',
  'CREATE TABLE dn_pdm_orderdetailinfo (order_id text, part_id text, quantity text, sort_id int)',
  'CREATE TABLE dn_pdm_partlibraryinfo (obj_id text, identityno text, identityname text, material text, sysver text)',
  'CREATE TABLE dn_pdm_bomheadinfo (part_id text, bom_id text, sysver text, bom_able boolean)',
  'CREATE TABLE dn_pdm_bomdetailsinfo (bom_pid text, part_id text, bom_exattr1 text, sort_id int)',
]

/** One assembly with one child, under the project number. */
async function seedPlm(fx: MultiOrgFixture, projectNo: string): Promise<void> {
  const tag = hex(6)
  const [path, order, part, child, bom] = ['path', 'order', 'part', 'child', 'bom'].map(kind => `${kind}-${tag}`)
  await fx.db.query('INSERT INTO dn_pdm_pathexattrinfo VALUES ($1, $2)', [projectNo, path])
  await fx.db.query('INSERT INTO dn_pdm_pathinfo VALUES ($1)', [path])
  await fx.db.query('INSERT INTO dn_pdm_orderheadinfo VALUES ($1, $2)', [order, path])
  await fx.db.query(`INSERT INTO dn_pdm_orderdetailinfo VALUES ($1, $2, '2', 1)`, [order, part])
  for (const id of [part, child]) {
    await fx.db.query(`INSERT INTO dn_pdm_partlibraryinfo VALUES ($1, $2, $3, 'steel', 'V1')`, [id, `C-${id}`, `N ${id}`])
  }
  await fx.db.query(`INSERT INTO dn_pdm_bomheadinfo VALUES ($1, $2, 'V1', true)`, [part, bom])
  await fx.db.query(`INSERT INTO dn_pdm_bomdetailsinfo VALUES ($1, $2, '3', 2)`, [bom, child])
}

const sources = new WeakMap<MultiOrgFixture, Promise<void>>()

/**
 * Once per fixture: the PLM tables, each organization's connection to them (`b` through a source binding of its own,
 * since the deployment names one system).
 */
export function prepareSources(fx: MultiOrgFixture): Promise<void> {
  const found = sources.get(fx) ?? (async () => {
    for (const statement of PLM_DDL) await fx.db.query(statement)
    const url = new URL(process.env.DATABASE_URL!)
    for (const [set, system] of [['a', 'h10p-plm'], ['b', 'h10p-plm-b']] as const) {
      const dataSource = `ds-h10p-${set}-${hex(6)}`
      const source = await made(fx, adminOf(set), 'POST', '/api/data-sources', {
        id: dataSource, name: dataSource, type: 'postgres',
        connection: { host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1) },
        credentials: { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) },
        options: { readOnly: true },
        poolConfig: { min: 0, max: 2, idleTimeout: 1000 },
      })
      await made(fx, adminOf(set), 'POST', '/api/integration/external-systems', {
        id: system, name: system, kind: 'data-source:sql-readonly', role: 'source', status: 'active',
        config: { dataSourceId: source.data.data?.id ?? source.data.id },
      })
    }
    await fx.db.query(`INSERT INTO integration_stock_prep_source_binding (id, tenant_id, action_id, external_system_id)
      VALUES ('h10p-binding-b', $1, $2, 'h10p-plm-b')`, [fx.orgs.b, ACTION])
  })()
  sources.set(fx, found)
  return found
}

const ensured = new WeakMap<MultiOrgFixture, Set<string>>()
/** A project of the set, with the tables of `a` that the control of one route writes into made first. */
const projectWithTables = (family: 'mvp' | 'confirmation-decisions') => async (fx: MultiOrgFixture, set: ObjectSet): Promise<Ids> => {
  const done = ensured.get(fx) ?? new Set<string>()
  ensured.set(fx, done)
  if (set === 'a' && !done.has(family)) {
    await made(fx, 'aAdmin', 'POST', `/api/integration/stock-preparation/${family}/ensure`, {})
    done.add(family)
  }
  return project(fx, set)
}

type Ids = Record<string, string>

/** A registered project sheet of the set's organization, with its rows in the PLM. */
export async function project(fx: MultiOrgFixture, set: ObjectSet): Promise<Ids> {
  await prepareSources(fx)
  const projectNo = `H10P-${hex(12)}`
  const reply = await made(fx, memberOf(set), 'POST', `/api/integration/stock-preparation/projects/${projectNo}/target`, {})
  await seedPlm(fx, projectNo)
  return { projectNo, projectSheet: reply.data.data.sheetId as string, fingerprint: `sha16:${hex(8)}` }
}

const parameters = (ids: Ids): { parameters: { projectNo: string } } => ({ parameters: { projectNo: ids.projectNo! } })

async function dryRunToken(fx: MultiOrgFixture, set: ObjectSet, ids: Ids): Promise<string> {
  const reply = await made(fx, memberOf(set), 'POST', `${BASE}/dry-run`, parameters(ids))
  const token = reply.data.data.dryRunToken
  if (typeof token !== 'string' || !token) throw new Error(`h10p setup: no dry-run token: ${reply.text.slice(0, 600)}`)
  return token
}

type Stage = 'queued' | 'expanded' | 'planned' | 'approved'
/** A large-BOM job of the set, taken as far as `stage` by the set's own member. */
async function job(fx: MultiOrgFixture, set: ObjectSet, stage: Stage): Promise<Ids> {
  const ids = await project(fx, set)
  const member = memberOf(set)
  const jobs = `${BASE}/large-bom/expansion-jobs`
  const started = await made(fx, member, 'POST', jobs, parameters(ids))
  ids.jobId = started.data.data.jobId as string
  if (stage === 'queued') return ids
  const run = await made(fx, member, 'POST', `${jobs}/${ids.jobId}/run`, {})
  if (run.data.data.status !== 'completed') throw new Error(`h10p setup: the expansion did not complete: ${run.text.slice(0, 600)}`)
  if (stage === 'expanded') return ids
  await made(fx, member, 'POST', `${jobs}/${ids.jobId}/plan`, {})
  if (stage === 'planned') return ids
  const apply = await made(fx, member, 'POST', `${jobs}/${ids.jobId}/apply-jobs`, { confirm: { acceptManualConfirmHold: true } })
  ids.applyJobId = apply.data.data.jobId as string
  return ids
}

async function backgroundTrial(fx: MultiOrgFixture, set: ObjectSet): Promise<Ids> {
  const ids = await project(fx, set)
  await made(fx, memberOf(set), 'POST', `${BASE}/dry-run-jobs`, parameters(ids))
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const reply = await made(fx, memberOf(set), 'GET', `${BASE}/dry-run-jobs?projectNo=${ids.projectNo}`)
    if (reply.data.data.status !== 'running') return ids
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('h10p setup: the background dry-run did not finish')
}

/**
 * Refused for the organization: the project is not registered in it (409), a job is not found in it, or the request
 * named another one. A route with a closed body answers a body `orgId` before it looks at anything.
 */
const refusedAs = (reply: Reply): boolean => [403, 404].includes(reply.status)
  || (reply.status === 409 && reply.code === 'STOCK_PREPARATION_PROJECT_ABSENT')
  || (reply.status === 400 && reply.code === 'TABLE_ACTION_REQUEST_INVALID' && reply.text.includes('orgId'))
  || (reply.status === 400 && reply.code === 'STOCK_PREPARATION_TABLE_ACTION_MVP_PERSIST_STEERING_NOT_ALLOWED')

const kv = (where: string): string => `SELECT to_jsonb(t) AS row FROM plugin_kv t WHERE t.plugin = '${PLUGIN}' AND ${where}`
const JOB_ROW = kv('right(t.key, length($1)) = $1')
const records = 'SELECT to_jsonb(r) AS row FROM meta_records r WHERE position($1 in r.data::text) > 0'
const recordsOfProject: ObjectWrite['state'] = objects => [[records, objects.ids.projectNo]]
/** The project's own sheet: other tables carry the project number as soon as the project is registered. */
const projectRows: ObjectWrite['state'] = objects =>
  [['SELECT to_jsonb(r) AS row FROM meta_records r WHERE r.sheet_id = $1', objects.ids.projectSheet]]
const jobRow: ObjectWrite['state'] = objects => [[JOB_ROW, objects.ids.jobId]]
const registryRow: ObjectWrite['state'] = objects =>
  [['SELECT to_jsonb(t) AS row FROM integration_stock_prep_project_target t WHERE t.project_no = $1', objects.ids.projectNo]]
const written: ObjectWrite['shows'] = rows => rows.length > 0

const at = (path: string): ObjectWrite['url'] => (_fx, _set, objects) =>
  ({ url: `${BASE}${path.replace(':jobId', objects.ids.jobId!).replace(':applyJobId', objects.ids.applyJobId!)}`, byId: true })

const onProject = (write: Pick<ObjectWrite, 'url' | 'state'> & Partial<ObjectWrite>): ObjectWrite => ({
  owner: 'aMember', objects: project, body: async (_fx, _set, objects) => parameters(objects.ids), refusedAs, ...write,
})

const onJob = (stage: Stage, write: Pick<ObjectWrite, 'url' | 'state' | 'shows'> & Partial<ObjectWrite>): ObjectWrite => ({
  owner: 'aMember', objects: (fx, set) => job(fx, set, stage), body: () => ({}), refusedAs, ...write,
})

/** Platform administration is asked for: the other organization asks as its own administrator. */
const ADMINS_ONLY: Pick<ObjectWrite, 'owner' | 'leaks' | 'actors'> = {
  owner: 'aAdmin', leaks: ['b', 'injected', 'admin'], actors: { b: 'bAdmin' },
}

const policiesUrl: ObjectWrite['url'] = (_fx, _set, objects) =>
  ({ url: `${BASE}/conflict-policies?projectNo=${objects.ids.projectNo}`, byId: true })
const policies = (ids: Ids): unknown => ({ policies: [{ fingerprint: ids.fingerprint, policy: 'source_correction_required' }] })
export const savePolicies = (fx: MultiOrgFixture, set: ObjectSet, ids: Ids): Promise<Reply> =>
  made(fx, adminOf(set), 'PUT', `${BASE}/conflict-policies?projectNo=${ids.projectNo}`, policies(ids))
const policyRows: ObjectWrite['state'] = objects => [[kv(
  `starts_with(t.key, 'integration:table-action:conflict-policies:') AND position($1 in t.value::text) > 0`), objects.ids.fingerprint]]

const removePolicy: ObjectWrite = onProject({
  ...ADMINS_ONLY,
  url: policiesUrl,
  state: policyRows,
  objects: async (fx, set) => {
    const ids = await project(fx, set)
    await savePolicies(fx, set, ids)
    return ids
  },
  body: (_fx, _set, objects) => ({ fingerprints: [objects.ids.fingerprint] }),
  shows: rows => rows.length === 0,
})

const jobRead = (stage: Stage, path: string): ObjectRead => ({ url: at(path), objects: (fx, set) => job(fx, set, stage) })

export const ACTION_CASES: ObjectCases = {
  reads: {
    [`GET ${ROW}/dry-run-jobs`]: {
      url: (_fx, _set, objects) => ({ url: `${BASE}/dry-run-jobs?projectNo=${objects.ids.projectNo}`, byId: true }),
      objects: backgroundTrial,
    },
    [`GET ${ROW}/large-bom/expansion-jobs/:jobId`]: jobRead('queued', '/large-bom/expansion-jobs/:jobId'),
    [`GET ${ROW}/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId`]:
      jobRead('approved', '/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId'),
  },
  writes: {
    [`POST ${ROW}/dry-run`]: onProject({
      url: at('/dry-run'),
      state: registryRow,
      shows: rows => rows.some(row => row.last_pull_outcome === 'previewed'),
    }),
    [`POST ${ROW}/dry-run-jobs`]: onProject({
      url: at('/dry-run-jobs'),
      state: registryRow,
      answers: () => '"jobId":"dry-run-',
    }),
    [`POST ${ROW}/apply`]: onProject({
      url: at('/apply'),
      state: projectRows,
      // The other organization presents a token that the owner's preview has just issued.
      objects: async (fx, set) => {
        const ids = await project(fx, set)
        if (set === 'mover') ids.token = await dryRunToken(fx, set, ids)
        return ids
      },
      body: async (fx, set, objects) => ({
        ...parameters(objects.ids),
        confirm: {
          dryRunToken: set === 'mover' ? objects.ids.token : await dryRunToken(fx, set, objects.ids),
          acceptManualConfirmHold: true,
        },
      }),
      shows: written,
    }),
    [`POST ${ROW}/confirmation-decisions/reconcile`]: onProject({
      url: at('/confirmation-decisions/reconcile'),
      objects: projectWithTables('confirmation-decisions'),
      state: objects => [[`SELECT to_jsonb(t) AS row FROM integration_stock_prep_audit t
        WHERE t.project_id = $1 AND t.mode = 'confirmation_reconcile_requested'`, objects.ids.projectNo]],
      shows: written,
    }),
    [`POST ${ROW}/mvp-persist`]: onProject({
      ...ADMINS_ONLY,
      // The archive refuses a key it does not know in its body before it looks at any object.
      strictInput: { bodyOrgId: 'TABLE_ACTION_REQUEST_INVALID' },
      url: at('/mvp-persist'),
      // The persist adds its batch, lines and run beside what already carries the project number.
      objects: async (fx, set) => {
        const ids = await projectWithTables('mvp')(fx, set)
        const { rows } = await fx.db.query(records, [ids.projectNo])
        return { ...ids, recordsBefore: String(rows.length) }
      },
      state: recordsOfProject,
      shows: (rows, _sent, _fx, objects) => rows.length > Number(objects.ids.recordsBefore),
    }),
    [`PUT ${ROW}/conflict-policies`]: onProject({
      ...ADMINS_ONLY,
      url: policiesUrl,
      state: policyRows,
      body: (_fx, _set, objects) => policies(objects.ids),
      shows: written,
    }),
    [`DELETE ${ROW}/conflict-policies`]: removePolicy,
    [`OVERRIDE DELETE ${ROW}/conflict-policies`]: removePolicy,
    [`POST ${ROW}/large-bom/expansion-jobs`]: onProject({
      url: at('/large-bom/expansion-jobs'),
      state: objects => [[kv(`starts_with(t.key, 'stock-preparation:large-bom:background:')
        AND t.value->'parameters'->>'projectNo' = $1`), objects.ids.projectNo]],
      shows: written,
    }),
    [`POST ${ROW}/large-bom/expansion-jobs/:jobId/run`]: onJob('queued', {
      url: at('/large-bom/expansion-jobs/:jobId/run'),
      state: jobRow,
      shows: rows => rows.some(row => row.value.status === 'completed'),
    }),
    [`POST ${ROW}/large-bom/expansion-jobs/:jobId/plan`]: onJob('expanded', {
      url: at('/large-bom/expansion-jobs/:jobId/plan'),
      state: jobRow,
      shows: rows => rows.some(row => Boolean(row.value.planArtifact)),
    }),
    [`POST ${ROW}/large-bom/expansion-jobs/:jobId/apply-jobs`]: onJob('planned', {
      url: at('/large-bom/expansion-jobs/:jobId/apply-jobs'),
      state: objects => [[kv(`starts_with(t.key, 'stock-preparation:large-bom:apply:')
        AND t.value->>'sourceJobId' = $1`), objects.ids.jobId]],
      body: () => ({ confirm: { acceptManualConfirmHold: true } }),
      shows: written,
    }),
    [`POST ${ROW}/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId/run`]: onJob('approved', {
      url: at('/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId/run'),
      state: projectRows,
      shows: written,
    }),
    [`POST ${ROW}/large-bom/expansion-jobs/:jobId/cancel`]: onJob('queued', {
      url: at('/large-bom/expansion-jobs/:jobId/cancel'),
      state: jobRow,
      shows: rows => rows.some(row => row.value.status === 'cancelled'),
    }),
  },
}

/** The setup of the dedicated case asks through here too, so that a failed step says which. */
export async function expectSaved(fx: MultiOrgFixture, actor: ActorKey, ids: Ids): Promise<void> {
  const reply = await fx.call(actor, 'GET', `${BASE}/conflict-policies?projectNo=${ids.projectNo}`)
  expect(reply.status, `${actor}: ${reply.text}`).toBe(200)
  expect(reply.data.data.policies.map((row: { fingerprint: string }) => row.fingerprint), actor).toEqual([ids.fingerprint])
}
