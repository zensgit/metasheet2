/**
 * MO-H10-P, group `core` (MX-40): the integration-core routes whose object cases fit the runner's shapes. The rest of the
 * group is in tests/integration/org-object-cases-h10p-core-extra.db.test.ts and ...-core-plugin.db.test.ts.
 */
import { randomUUID } from 'node:crypto'
import type { ActorKey, MultiOrgFixture, ObjectSet } from '../../helpers/multi-org-fixture'
import { rowsOf, together } from '../entry-points/state'
import type { ObjectCases, ObjectRead, ObjectWrite } from './runner'
import {
  addRecord, adminOf, creatorOf, insertSystem, makeFlow, makeSheet, orgOf, sheetConfig,
} from './h10p-core-world'

const ROOT = '/api/integration'

// ---- GET /provenance?rowId= ----------------------------------------------------------------------------------------

const timeline: ObjectRead = {
  objects: async (fx, set) => {
    const { pipeline } = await makeFlow(fx, set)
    const rowId = randomUUID()
    const event = { rowId, eventType: 'written', at: new Date().toISOString(), attrs: { note: `${fx.objects[set].marker}-prov` } }
    await fx.db.query(`INSERT INTO integration_runs (id, tenant_id, pipeline_id, mode, triggered_by, status, provenance_events)
      VALUES ($1, $2, $3, 'manual', 'api', 'succeeded', $4::jsonb)`,
    [randomUUID(), orgOf(fx, set), pipeline, JSON.stringify([event])])
    return { rowId }
  },
  url: (_fx, _set, objects) => ({ url: `${ROOT}/provenance?rowId=${objects.ids.rowId}`, byId: true }),
  // A row nobody has is an empty timeline, answered 200: what counts is whether the events are in it.
  shows: (reply, objects) => reply.text.includes(`${objects.marker}-prov`),
}

// ---- POST and DELETE /external-systems/:id/share -------------------------------------------------------------------

/** A SQL read-only system of the set's organization, bound to a connection and owned by the set's creator. */
async function ownedSystem(fx: MultiOrgFixture, set: ObjectSet): Promise<string> {
  const connection = `ds-h10pc-${randomUUID()}`
  const made = await fx.call(adminOf(set), 'POST', '/api/data-sources', {
    body: { id: connection, name: connection, type: 'postgres', connection: { host: '127.0.0.1', port: 1, database: 'h10pc' } },
  })
  if (made.status >= 300) throw new Error(`data source: ${made.status} ${made.text.slice(0, 300)}`)
  const system = await insertSystem(fx, orgOf(fx, set), {
    name: `${fx.objects[set].marker} shared`, kind: 'data-source:sql-readonly', role: 'source',
    config: { dataSourceOwnerId: fx.users[creatorOf(set)] },
  })
  await fx.db.query('UPDATE integration_external_systems SET connection_id = $2 WHERE id = $1',
    [system, made.data.data?.id ?? made.data.id])
  return system
}

const shares = (objects: { ids: Readonly<Record<string, string>> }) =>
  [['SELECT to_jsonb(t) AS row FROM integration_connection_shares t WHERE t.system_id = $1', objects.ids.shareSystem]] as const

const shareUrl: ObjectWrite['url'] = (_fx, _set, objects) => ({ url: `${ROOT}/external-systems/${objects.ids.shareSystem}/share`, byId: true })

const setOwner = (fx: MultiOrgFixture, system: string, owner: string): Promise<unknown> =>
  fx.db.query(`UPDATE integration_external_systems SET config = config || jsonb_build_object('dataSourceOwnerId', $2::text)
    WHERE id = $1`, [system, owner])

const share: ObjectWrite = {
  objects: async (fx, set) => ({ shareSystem: await ownedSystem(fx, set) }),
  url: shareUrl,
  state: shares,
  owner: 'aMember',
  body: () => ({ shared: true }),
  // Only the connection's owner may share it. Whoever reaches across is made its owner for the request, so that nothing
  // but the organization is left to refuse them (the moved person already is the owner of theirs).
  seat: async (fx, actor: ActorKey, set, _body, objects) => {
    await setOwner(fx, objects.ids.shareSystem!, fx.users[actor])
    return async () => { await setOwner(fx, objects.ids.shareSystem!, fx.users[creatorOf(set)]) }
  },
  shows: rows => rows.some(row => row.revoked_at === null),
}

const unshare: ObjectWrite = {
  objects: async (fx, set) => {
    const system = await ownedSystem(fx, set)
    await fx.db.query(`INSERT INTO integration_connection_shares (id, tenant_id, system_id, owner_id, connection_id, scope)
      SELECT $1, tenant_id, id, config->>'dataSourceOwnerId', connection_id, 'tenant' FROM integration_external_systems WHERE id = $2`,
    [randomUUID(), system])
    return { shareSystem: system }
  },
  url: shareUrl,
  state: shares,
  owner: 'aMember',
  // A grant is also an administrator's to take back: asked by B's administrator, only the organization refuses.
  actors: { b: 'bAdmin' },
  shows: rows => rows.length > 0 && rows.every(row => row.revoked_at !== null),
}

// ---- POST /pipelines/:id/external-write/apply ----------------------------------------------------------------------

const apply: ObjectWrite = {
  objects: async (fx, set) => {
    const flow = await makeFlow(fx, set)
    return { applyPipeline: flow.pipeline, applyTargetSheet: flow.targetSheet.sheetId }
  },
  url: (_fx, _set, objects) => ({ url: `${ROOT}/pipelines/${objects.ids.applyPipeline}/external-write/apply`, byId: true }),
  state: together(rowsOf('meta_records', 'sheet_id', 'applyTargetSheet'), rowsOf('integration_runs', 'pipeline_id', 'applyPipeline')),
  owner: 'aAdmin',
  // Whoever asks first previews the pipeline themselves: the token is theirs alone. Who cannot preview it sends none that exists.
  body: async (fx, _set, objects, actor) => {
    const preview = await fx.call(actor, 'POST', `${ROOT}/pipelines/${objects.ids.applyPipeline}/external-write/dry-run`, { body: {} })
    return { confirm: { dryRunToken: preview.data?.data?.dryRunToken ?? 'no-token' } }
  },
  // The body's own schema refuses the key `orgId`, before any object is looked at.
  refusedAs: reply => [403, 404].includes(reply.status) || reply.code === 'C6_WRITE_APPLY_REQUEST_INVALID',
  shows: (rows, _sent, _fx, objects) => rows.some(row => JSON.stringify(row.data ?? {}).includes(`${objects.marker}-name`)),
  accepted: reply => reply.data?.data?.status === 'succeeded',
}

// ---- POST /templates/preview ---------------------------------------------------------------------------------------

const preview: ObjectWrite = {
  objects: async (fx, set) => {
    const org = orgOf(fx, set)
    const { marker } = fx.objects[set]
    const sheet = await makeSheet(fx, org, ['sourceCode', 'fNumber', 'fName'])
    await addRecord(fx, org, sheet, { sourceCode: 'STD', fNumber: `${marker}-fnum`, fName: 'Each' })
    const system = await insertSystem(fx, org, {
      name: `${marker} mapping`, kind: 'metasheet:staging', role: 'source', config: sheetConfig(sheet),
    })
    return { mappingSystem: system, mappingSheet: sheet.sheetId, mappingObject: sheet.objectId }
  },
  url: () => ({ url: `${ROOT}/templates/preview`, byId: false }),
  state: rowsOf('meta_records', 'sheet_id', 'mappingSheet'),
  owner: 'aMember',
  body: (_fx, _set, objects) => ({
    bodyKey: 'Data',
    payloadTemplate: {},
    sourceRecord: { unitSourceCode: 'STD' },
    fieldRules: [{
      targetField: 'FUnitID', sourceType: 'from_reference_table', domain: 'unit', sourceField: 'unitSourceCode',
      shape: 'object-passthrough', completeness: 'require-fnumber-fname',
    }],
    referenceMappingSources: [{ domain: 'unit', systemId: objects.ids.mappingSystem, object: objects.ids.mappingObject }],
  }),
  // The preview stores nothing; its answer resolves the code through the mapping sheet of the system it names.
  answers: marker => `${marker}-fnum`,
}

export const H10P_CORE_CASES: ObjectCases = {
  reads: {
    'GET /api/integration/provenance': timeline,
  },
  writes: {
    'POST /api/integration/external-systems/:id/share': share,
    'DELETE /api/integration/external-systems/:id/share': unshare,
    'OVERRIDE DELETE /api/integration/external-systems/:id/share': { ...unshare },
    'POST /api/integration/pipelines/:id/external-write/apply': apply,
    'POST /api/integration/templates/preview': preview,
  },
}
