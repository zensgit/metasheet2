/**
 * MO-H10-P: the hand-overs of a stock-preparation project sheet (MX-21), on both mounts. Each case has a registered
 * project sheet of its own, with real rows, and a real batch where the route works on one.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getObjectFieldId, getObjectViewId } from '../../../src/multitable/provisioning'
import type { ActorKey, MultiOrgFixture, ObjectSet } from '../../helpers/multi-org-fixture'
import type { ObjectCases, ObjectRead, ObjectWrite } from './runner'

const chainFile = join(mkdtempSync(join(tmpdir(), 'h10p-handoff-')), 'chain.json')
const templateId = randomUUID()

/** The deployment has one chain, and it belongs to `default`. */
function writeChain(first: readonly string[]): void {
  writeFileSync(chainFile, JSON.stringify({
    tenantId: 'default',
    steps: [
      { key: 'prep_entry', handlerUserIds: first },
      { key: 'process', handlerUserIds: first, editableFieldKeys: ['material'] },
      { key: 'planning', handlerUserIds: first, editableFieldKeys: ['material'] },
    ],
    // No such template: a retried notice is stored as blocked again.
    completionCc: { templateId },
  }))
}
writeChain(['nobody'])

export const HANDOFF_ENV: Record<string, string> = {
  MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED: 'true',
  INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH: chainFile,
  PUBLIC_APP_URL: '',
  APP_BASE_URL: '',
}

const memberOf = (set: ObjectSet): ActorKey => (set === 'a' ? 'aMember' : set === 'b' ? 'bMember' : 'moved')
const hex = (): string => randomBytes(12).toString('hex')
type Ids = Record<string, string>

/** A project sheet of the set's organization as the host and the plugin register it, with two rows. */
async function sheet(fx: MultiOrgFixture, set: ObjectSet): Promise<Ids> {
  writeChain([fx.users.aMember, fx.users.moved])
  const org = set === 'b' ? fx.orgs.b : fx.orgs.a
  const user = fx.users[memberOf(set)]
  const project = `${org}:integration-core`
  const object = `plm_stock_preparation_sandbox_p_${hex()}`
  const hsheet = `h10p-s-${randomUUID()}`
  const view = getObjectViewId(project, object, 'default')
  await fx.db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [hsheet, fx.objects[set].ids.base])
  await fx.db.query(`INSERT INTO meta_views (id, sheet_id, name, type) VALUES ($1, $2, 'all', 'grid')`, [view, hsheet])
  await fx.db.query(`INSERT INTO plugin_multitable_object_registry (sheet_id, project_id, object_id, plugin_name)
    VALUES ($1, $2, $3, 'plugin-integration-core')`, [hsheet, project, object])
  await fx.db.query(`INSERT INTO integration_stock_prep_project_target (id, tenant_id, project_no, sheet_id, object_id)
    VALUES ($1, $2, $3, $4, $5)`, [randomUUID(), org, `H10PH-${hex()}`, hsheet, object])
  for (const [logical, type] of [['material', 'string'], ['active', 'boolean'], ['idempotencyKey', 'string']] as const) {
    await fx.db.query('INSERT INTO meta_fields (id, sheet_id, name, type) VALUES ($1, $2, $3, $4)',
      [getObjectFieldId(project, object, logical), hsheet, logical, type])
  }
  const record = `h10p-r-${randomUUID()}`
  await fx.db.query('INSERT INTO meta_records (id, sheet_id, data, created_by, version) VALUES ($1, $2, $3::jsonb, $4, 1)',
    [record, hsheet, JSON.stringify({
      [getObjectFieldId(project, object, 'material')]: 'original',
      [getObjectFieldId(project, object, 'active')]: true,
      [getObjectFieldId(project, object, 'idempotencyKey')]: `plm-${record}`,
    }), user])
  return { hsheet, record, view, org, user }
}

/** A batch of that sheet, waiting at its second step for the set's member. */
async function batch(fx: MultiOrgFixture, set: ObjectSet, outcomes: object = {}): Promise<Ids> {
  const ids = await sheet(fx, set)
  ids.batch = randomUUID()
  const steps = ['prep_entry', 'process', 'planning'].map(key => ({ key, handlerUserIds: [ids.user] }))
  await fx.db.query(`INSERT INTO stock_prep_row_handoffs (id, tenant_id, project_no, sheet_id, view_id, creator, steps, step_index)
    SELECT $1, $2, project_no, $3, $4, $5, $6::jsonb, 1 FROM integration_stock_prep_project_target WHERE sheet_id = $3`,
  [ids.batch, ids.org, ids.hsheet, ids.view, ids.user, JSON.stringify(steps)])
  await fx.db.query(`INSERT INTO stock_prep_row_handoff_items (batch_id, record_id, sheet_id, position, is_manual, outcomes)
    VALUES ($1, $2, $3, 1, false, $4::jsonb)`, [ids.batch, ids.record, ids.hsheet, JSON.stringify(outcomes)])
  return ids
}

async function blockedNotice(fx: MultiOrgFixture, set: ObjectSet): Promise<Ids> {
  const ids = await batch(fx, set)
  ids.flow = randomUUID()
  await fx.db.query(`INSERT INTO stock_prep_row_handoff_flows
      (id, batch_id, actor_id, phase, attempt_no, config, form_data, template_id, status, error_code)
    VALUES ($1, $2, $3, 'completion_cc', 1, $4::jsonb, '{}', $5, 'blocked', 'HANDOFF_FLOW_TEMPLATE_UNAVAILABLE')`,
  [ids.flow, ids.batch, ids.user, JSON.stringify({ templateId }), templateId])
  return ids
}

function casesOn(mount: 'multitable' | 'univer-meta'): ObjectCases {
  const row = `/api/${mount}/sheets/:sheetId/stock-prep-handoffs`
  const path = (ids: Ids, rest = ''): string => `/api/${mount}/sheets/${ids.hsheet}/stock-prep-handoffs${rest}`
  const at = (rest: (ids: Ids) => string): ObjectWrite['url'] => (_fx, _set, objects) =>
    ({ url: path(objects.ids, rest(objects.ids)), byId: true })
  const write = (one: Pick<ObjectWrite, 'url' | 'objects' | 'state' | 'body' | 'shows'>): ObjectWrite =>
    ({ owner: 'aMember', ...one })

  const detail: ObjectRead = {
    url: at(ids => `/${ids.batch}`),
    objects: batch,
    shows: (reply, objects) => reply.data?.data?.id === objects.ids.batch,
  }
  return {
    reads: { [`GET ${row}/:batchId`]: detail },
    writes: {
      [`POST ${row}`]: write({
        url: at(() => ''),
        objects: sheet,
        state: objects => [['SELECT to_jsonb(t) AS row FROM stock_prep_row_handoffs t WHERE t.sheet_id = $1', objects.ids.hsheet]],
        body: (_fx, _set, objects) => ({ operationId: randomUUID(), recordIds: [objects.ids.record] }),
        shows: rows => rows.length === 1,
      }),
      [`POST ${row}/:batchId/rows/:recordId`]: write({
        url: at(ids => `/${ids.batch}/rows/${ids.record}`),
        objects: batch,
        state: objects => [['SELECT to_jsonb(t) AS row FROM stock_prep_row_handoff_items t WHERE t.batch_id::text = $1', objects.ids.batch]],
        body: () => ({ operationId: randomUUID(), action: 'save', result: 'done by its handler', expectedVersion: 1, recordVersion: 1 }),
        shows: rows => rows.some(item => item.outcomes.process?.status === 'saved'),
      }),
      [`POST ${row}/:batchId/complete`]: write({
        url: at(ids => `/${ids.batch}/complete`),
        objects: (fx, set) => batch(fx, set, { process: { status: 'saved', result: 'ready', recordVersion: 1 } }),
        state: objects => [['SELECT to_jsonb(t) AS row FROM stock_prep_row_handoffs t WHERE t.id::text = $1', objects.ids.batch]],
        body: () => ({ operationId: randomUUID(), expectedVersion: 1 }),
        shows: rows => rows.some(one => one.step_index === 2),
      }),
      [`POST ${row}/:batchId/retry-flow`]: write({
        url: at(ids => `/${ids.batch}/retry-flow`),
        objects: blockedNotice,
        state: objects => [['SELECT to_jsonb(t) AS row FROM stock_prep_row_handoff_flows t WHERE t.batch_id::text = $1', objects.ids.batch]],
        body: (_fx, _set, objects) =>
          ({ operationId: randomUUID(), phase: 'completion_cc', expectedFlowId: objects.ids.flow, expectedVersion: 1 }),
        shows: rows => rows.some(flow => flow.attempt_no === 2),
      }),
    },
  }
}

const multitable = casesOn('multitable')
const alias = casesOn('univer-meta')
export const HANDOFF_CASES: ObjectCases = {
  reads: { ...multitable.reads, ...alias.reads },
  writes: { ...multitable.writes, ...alias.writes },
}
