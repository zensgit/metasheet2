/**
 * MO-H10-P, stock preparation: what the cases are made from. Everything is written straight into the scratch database or
 * through the plugin's own library with the host's plugin context, never through the routes under test for `b`: what a
 * case starts from must not depend on the code the case is about.
 */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { MultiOrgFixture, ObjectSet, OrgKey, Reply } from '../../helpers/multi-org-fixture'
import type { StateQuery } from '../entry-points/state'
import type { ObjectRead, ObjectWrite } from './runner'

const require = createRequire(import.meta.url)
export const lib = (name: string): any => require(`../../../../../plugins/plugin-integration-core/lib/${name}.cjs`)

export const ROOT = '/api/integration/stock-preparation'
export const ACTION = 'plm.stock-preparation.pull-bom.v1'
export const BRIDGE_KIND = 'bridge:legacy-sql-readonly'
export const PACK_ID = 'h10p-pack'
export const PACK_FIELD_LABEL = 'H10P pack column'
export const PACKS = {
  [PACK_ID]: {
    packId: PACK_ID, packVersion: 1,
    extensionFields: [{ id: 'ext_h10pNote', label: PACK_FIELD_LABEL, type: 'string', ownership: 'human_preserved' }],
  },
}
export const SANDBOX_OBJECT = 'plm_stock_preparation_sandbox_h10p'

export const MVP = {
  project: 'plm_stock_preparation_project',
  batch: 'plm_stock_preparation_bom_snapshot_batch',
  line: 'plm_stock_preparation_bom_snapshot_line',
  material: 'plm_stock_preparation_erp_material_master',
  mapping: 'plm_stock_preparation_material_mapping',
  rule: 'plm_stock_preparation_unit_conversion_rule',
  prep: 'plm_stock_preparation_line',
  exception: 'plm_stock_preparation_exception_confirmation',
  run: 'plm_stock_preparation_run',
} as const
export const LEDGER = (): string => lib('stock-preparation-templates').STOCK_PREPARATION_CONFIRMATION_DECISION_TABLE_TEMPLATE.objectId
export const MAIN = (): string => lib('stock-preparation-templates').STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId

/** The person to be moved starts in `a`: what they see and name there is `a`'s. */
export const keyOf = (set: ObjectSet): OrgKey => (set === 'b' ? 'b' : 'a')
export const projectOf = (fx: MultiOrgFixture, set: ObjectSet): string => `${fx.orgs[keyOf(set)]}:integration-core`
export const pluginOf = (fx: MultiOrgFixture): any => fx.pluginContext('plugin-integration-core')

export async function sheetOf(fx: MultiOrgFixture, set: ObjectSet, objectId: string): Promise<string> {
  const sheet = await pluginOf(fx).api.multitable.provisioning.findObjectSheet({ projectId: projectOf(fx, set), objectId })
  if (!sheet) throw new Error(`no table ${objectId} for set ${set}`)
  return sheet.id as string
}
export async function fieldsOf(fx: MultiOrgFixture, set: ObjectSet, objectId: string, names: string[]): Promise<Record<string, string>> {
  return pluginOf(fx).api.multitable.provisioning.resolveFieldIds({ projectId: projectOf(fx, set), objectId, fieldIds: names })
}
/** One row of a managed table, by logical field names. */
export async function insert(fx: MultiOrgFixture, set: ObjectSet, objectId: string, data: Record<string, unknown>): Promise<string> {
  const sheetId = await sheetOf(fx, set, objectId)
  const ids = await fieldsOf(fx, set, objectId, Object.keys(data))
  const record = await pluginOf(fx).api.multitable.records.createRecord({
    sheetId, data: Object.fromEntries(Object.entries(data).map(([name, value]) => [ids[name]!, value])),
  })
  return record.id as string
}

export async function ensureCanonical(fx: MultiOrgFixture, set: ObjectSet): Promise<void> {
  await lib('stock-preparation-target-provisioning').ensureStockPreparationCanonicalTarget({
    context: pluginOf(fx), projectId: projectOf(fx, set), permission: 'admin', tenantId: fx.orgs[keyOf(set)], resolveOwnBase: true,
  })
}
export async function ensureMvp(fx: MultiOrgFixture, set: ObjectSet): Promise<void> {
  await lib('stock-preparation-mvp-provisioning').ensureStockPreparationMvpTargets({
    context: pluginOf(fx), projectId: projectOf(fx, set), permission: 'admin',
  })
}
export async function ensureLedger(fx: MultiOrgFixture, set: ObjectSet): Promise<void> {
  await lib('stock-preparation-confirmation-decisions').ensureConfirmationDecisionTarget({
    context: pluginOf(fx), projectId: projectOf(fx, set), permission: 'admin', tenantId: fx.orgs[keyOf(set)], resolveOwnBase: true,
  })
}

/** What `made` builds for a fixture is built once per key. */
const memo = new WeakMap<MultiOrgFixture, Map<string, Promise<unknown>>>()
export function once<T>(fx: MultiOrgFixture, key: string, made: () => Promise<T>): Promise<T> {
  const ofFixture = memo.get(fx) ?? new Map<string, Promise<unknown>>()
  memo.set(fx, ofFixture)
  const found = (ofFixture.get(key) as Promise<T> | undefined) ?? made()
  ofFixture.set(key, found)
  return found
}

// -- The readonly source ------------------------------------------------------------------------------------------------

const SOURCE_ROWS: Readonly<Record<string, ReadonlyArray<Record<string, string>>>> = {
  materials: [{ FItemID: '1001', FNumber: 'ERP-H10P-1', FName: 'part' }],
  bom: [{ pathKey: 'root/1', childDrawingNo: 'DRW-H10P-1' }],
}
let sourceUrl = ''
export const sourceBaseUrl = (): string => sourceUrl

/** A local stand-in of the readonly Bridge Agent: the two tables the source runs read, nothing else. */
export async function startSource(): Promise<() => Promise<void>> {
  const server = createServer((request, response) => {
    let text = ''
    request.on('data', chunk => { text += chunk })
    request.on('end', () => {
      const rows = SOURCE_ROWS[(request.url ?? '').split('/').pop() ?? '']
      response.setHeader('content-type', 'application/json')
      if (!rows) {
        response.statusCode = 404
        response.end(JSON.stringify({ error: { code: 'UNKNOWN_OBJECT', message: 'no such object' } }))
        return
      }
      response.end(JSON.stringify({ records: rows, limit: JSON.parse(text || '{}').limit, done: true, hasMore: false }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  sourceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  return async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

export async function insertSystem(fx: MultiOrgFixture, set: ObjectSet, id: string): Promise<void> {
  await fx.db.query(`INSERT INTO integration_external_systems (id, tenant_id, name, kind, role, config, status)
    VALUES ($1, $2, $3, $4, 'source', $5::jsonb, 'active')`,
  [id, fx.orgs[keyOf(set)], `h10p ${id}`, BRIDGE_KIND, JSON.stringify({ baseUrl: sourceBaseUrl(), maxLimit: 500, authMode: 'none' })])
}

// -- States, answers and the two kinds of case --------------------------------------------------------------------------

export const oneRecord = (kind: string): StateQuery => objects =>
  [['SELECT to_jsonb(t) - \'updated_at\' AS row FROM meta_records t WHERE t.id = $1', objects.ids[kind]]]
export const tableRows = (kind: string): StateQuery => objects =>
  [['SELECT to_jsonb(t) - \'updated_at\' AS row FROM meta_records t WHERE t.sheet_id = $1', objects.ids[kind]]]
export const tableFields = (kind: string): StateQuery => objects =>
  [['SELECT to_jsonb(t) - \'updated_at\' AS row FROM meta_fields t WHERE t.sheet_id = $1', objects.ids[kind]]]
export const byColumn = (table: string, column: string, kind: string): StateQuery => objects =>
  [[`SELECT to_jsonb(t) - 'updated_at' AS row FROM ${table} t WHERE t.${column} = $1`, objects.ids[kind]]]

/** Refused for a key the route does not know, in the request that names the organization under `orgId`. */
const namedKeyRefused = (reply: Reply): boolean =>
  reply.status === 400 && ['orgId', '<unexpected>'].includes(reply.data?.error?.details?.field)
export const notTheirs = (reply: Reply): boolean => [403, 404].includes(reply.status) || namedKeyRefused(reply)

export const replyData = (reply: Reply): any => reply.data?.data

/** The administrator routes: a member is turned away for being no administrator, which says nothing about the organization. */
export const ADMINS_ONLY: Partial<ObjectRead> = { leaks: ['b', 'injected', 'admin'], actors: { b: 'bAdmin', injected: 'bAdmin' } }

type Write = Partial<ObjectWrite> & Pick<ObjectWrite, 'state' | 'url' | 'body' | 'objects'>
/** A write naming an object: another organization's is nobody's. */
export const onObject = (write: Write): ObjectWrite => ({
  owner: 'aAdmin', actors: { b: 'bAdmin' }, leaks: ['b', 'admin'], refusedAs: notTheirs, ...write,
})
/** A write on the caller's own organization: the other one can only be named beside it. */
export const onOwnOrg = (write: Write): ObjectWrite => ({
  names: 'nothing', owner: 'aAdmin', actors: { b: 'bAdmin' }, leaks: ['b'], ...write,
})

export const at = (path: string): (() => { url: string; byId: boolean }) => () => ({ url: `${ROOT}${path}`, byId: false })
export const uuid = (): string => randomUUID()
