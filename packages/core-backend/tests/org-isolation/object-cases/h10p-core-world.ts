/**
 * MO-H10-P, group `core`: what the integration-core object cases need besides the fixture. Sheets are made through the
 * plugin's own provisioning (so that the plugin owns them and their organization's base holds them); the integration rows
 * that no route of this group creates are written to the database in the shape the plugin stores them.
 */
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { ActorKey, MultiOrgFixture, ObjectSet } from '../../helpers/multi-org-fixture'

export const orgOf = (fx: MultiOrgFixture, set: ObjectSet): string => (set === 'b' ? fx.orgs.b : fx.orgs.a)
export const creatorOf = (set: ObjectSet): ActorKey => (set === 'b' ? 'bMember' : set === 'mover' ? 'moved' : 'aMember')
export const adminOf = (set: ObjectSet): ActorKey => (set === 'b' ? 'bAdmin' : 'aAdmin')

export const pluginOf = (fx: MultiOrgFixture): any => fx.pluginContext('plugin-integration-core')

/** The host's tenant context, as a request or a job of that organization has it. */
export async function asOrg<T>(org: string, work: () => Promise<T>): Promise<T> {
  // Imported late: the fixture resets the module registry before it builds the server.
  const { tenantContext } = await import('../../../src/db/sharding/tenant-context')
  return tenantContext.runAsync(org, work)
}

export interface Sheet {
  objectId: string
  sheetId: string
  projectId: string
  /** Logical field name to stored field id. */
  fields: Record<string, string>
}

export async function makeSheet(fx: MultiOrgFixture, org: string, names: readonly string[]): Promise<Sheet> {
  const { provisioning } = pluginOf(fx).api.multitable
  const objectId = `h10pc_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const projectId = `${org}:integration-core`
  return asOrg(org, async () => {
    const made = await provisioning.ensureObject({
      projectId, descriptor: { id: objectId, name: objectId, fields: names.map(id => ({ id, name: id, type: 'string' })) },
    })
    const fields = await provisioning.resolveFieldIds({ projectId, objectId, fieldIds: [...names] })
    return { objectId, sheetId: made.sheet.id as string, projectId, fields }
  })
}

export async function addRecord(fx: MultiOrgFixture, org: string, sheet: Sheet, values: Record<string, string>): Promise<void> {
  const data = Object.fromEntries(Object.entries(values).map(([name, value]) => [sheet.fields[name]!, value]))
  await asOrg(org, () => pluginOf(fx).api.multitable.records.createRecord({ sheetId: sheet.sheetId, data }))
}

/** The configuration entry of an external system that reads or writes this sheet. */
export const sheetConfig = (sheet: Sheet, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  objects: { [sheet.objectId]: { sheetId: sheet.sheetId, projectId: sheet.projectId, fields: Object.keys(sheet.fields), ...extra } },
})

export async function insertSystem(
  fx: MultiOrgFixture, org: string, system: { name: string; kind: string; role: string; config?: unknown },
): Promise<string> {
  const id = randomUUID()
  await fx.db.query(`INSERT INTO integration_external_systems (id, tenant_id, name, kind, role, config, status)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'active')`,
  [id, org, `${system.name} ${id.slice(0, 8)}`, system.kind, system.role, JSON.stringify(system.config ?? {})])
  return id
}

export interface Flow {
  sourceSheet: Sheet
  targetSheet: Sheet
  source: string
  target: string
  pipeline: string
}

/** A staging source with one record, a multitable target, and a pipeline between them that maps `code` and `name`. */
export async function makeFlow(fx: MultiOrgFixture, set: ObjectSet): Promise<Flow> {
  const org = orgOf(fx, set)
  const { marker } = fx.objects[set]
  const sourceSheet = await makeSheet(fx, org, ['code', 'name'])
  const targetSheet = await makeSheet(fx, org, ['code', 'name'])
  await addRecord(fx, org, sourceSheet, { code: `${marker}-code`, name: `${marker}-name` })
  const source = await insertSystem(fx, org, {
    name: `${marker} source`, kind: 'metasheet:staging', role: 'source', config: sheetConfig(sourceSheet),
  })
  const target = await insertSystem(fx, org, {
    name: `${marker} target`, kind: 'metasheet:multitable', role: 'target', config: sheetConfig(targetSheet, { keyFields: ['code'] }),
  })
  const pipeline = randomUUID()
  await fx.db.query(`INSERT INTO integration_pipelines (id, tenant_id, name, source_system_id, source_object,
      target_system_id, target_object, mode, idempotency_key_fields, status, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, 'manual', '["code"]'::jsonb, 'active', $8)`,
  [pipeline, org, `${marker} pipeline ${pipeline.slice(0, 8)}`, source, sourceSheet.objectId, target, targetSheet.objectId,
    fx.users[creatorOf(set)]])
  for (const field of ['code', 'name']) {
    await fx.db.query('INSERT INTO integration_field_mappings (id, pipeline_id, source_field, target_field) VALUES ($1, $2, $3, $3)',
      [randomUUID(), pipeline, field])
  }
  return { sourceSheet, targetSheet, source, target, pipeline }
}

export interface FakeK3 {
  url: string
  /** The path of every request that reached it. */
  readonly calls: string[]
  close(): Promise<void>
}

/** A K3 WISE WebAPI on a loopback port: what reaches it is what a read of a stored system really sent out. */
export async function fakeK3(): Promise<FakeK3> {
  const calls: string[] = []
  const server = createServer((request, response) => {
    calls.push(request.url ?? '')
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ StatusCode: 200, Message: 'Successful', Data: { FNumber: 'M-001', FName: 'synthetic' } }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}
