/**
 * MO-H1: the writes of what works on sheets from outside the grid (batches sent into approvals, the assistant and its
 * models, AI columns, copies, buttons) and of the project table, whose rows only its own routes may add. Asked as
 * sealed-writes.ts says; as in multitable-writes.ts, no refusal is named.
 */
import { randomUUID } from 'node:crypto'
import type { ActorKey, MultiOrgFixture, ObjectSet, OrgObjects } from '../../helpers/multi-org-fixture'
import { noModels } from '../../../src/services/qian-tenant'
import {
  approvalRequest, chosenModel, emptyTable, followUpDraft, followUpTable, handledBatch, learningDay, manualRow, modelProfile, modelsOf,
  openPurchases, ownBatch, ownModel, projectTable, sharedViewDraft, spareModel, tableDraft,
} from './multitable-objects'
import { M, changed, fresh, ownSheet, withAliases, write, type Own } from './multitable-writes'
import { column, creatorOf, idOf, type Row, type SealedWrite } from './sealed-writes'
import { rowsOf } from './state'

export type Seat = NonNullable<SealedWrite['seat']>

/** A batch is its sender's and a draft its author's alone: for the refused request the caller takes that place. */
export const inPlaceOf = (table: string, person: string, kind: string, key = 'id'): Seat => async (fx, actor, _set, _body, { ids }) => {
  const before = await column(fx, `SELECT ${person} FROM ${table} WHERE ${key} = $1`, [ids[kind]])
  const give = (user: unknown) => fx.db.query(`UPDATE ${table} SET ${person} = $2 WHERE ${key} = $1`, [ids[kind], user])
  await give(fx.users[actor])
  return async () => { await give(before) }
}

const named = (rows: Row[], sent: any): boolean => rows.some(row => row.name === sent.name)
const drafted = (rows: Row[], sent: any): boolean => rows.some(row => row.definition?.name === sent.name)
const sheetRow = rowsOf('meta_sheets', 'id', 'sheet')
const recordRow = rowsOf('meta_records', 'id', 'record')
const recordsOfSheet = rowsOf('meta_records', 'sheet_id', 'sheet')

// ── The project table ────────────────────────────────────────────────────────────────────────────────

const PROJECT_TABLE_WRITES: Readonly<Record<string, SealedWrite>> = {
  [`POST ${M}/sheets/:sheetId/manual-rows`]: write({
    objects: projectTable, state: recordsOfSheet,
    body: (_fx, _set, { ids }) => ({ data: { [ids.componentName!]: fresh('added-by-owner'), [ids.totalQuantity!]: 1 } }),
    shows: (rows, sent, _fx, { ids }) => rows.some(row => row.data[ids.componentName!] === sent.data[ids.componentName!]),
  }),
  [`POST ${M}/records/:recordId/manual-copy`]: write({
    objects: manualRow, state: recordsOfSheet,
    shows: (rows, _sent, _fx, { ids }) => {
      const name = rows.find(row => row.id === ids.record)!.data[ids.componentName!]
      return rows.filter(row => row.data[ids.componentName!] === name).length === 2
    },
  }),
  [`PATCH ${M}/records/:recordId/manual-fields`]: write({
    objects: manualRow, state: recordRow,
    body: (_fx, _set, { ids }) => ({ data: { [ids.componentName!]: fresh('renamed-by-owner') } }),
    shows: (rows, sent, _fx, { ids }) => rows.some(row => row.data[ids.componentName!] === sent.data[ids.componentName!]),
  }),
}

// ── Batches ──────────────────────────────────────────────────────────────────────────────────────────

const sender = inPlaceOf('multitable_batch_pushes', 'actor_id', 'batchPush')
const groups = rowsOf('multitable_batch_push_groups', 'push_id', 'batchPush')
const request = (fx: MultiOrgFixture, set: ObjectSet) => approvalRequest(fx, idOf(fx, set, 'approvalTemplate'))

const BATCH_WRITES: Readonly<Record<string, SealedWrite>> = {
  [`PUT ${M}/sheets/:sheetId/batch-result-config`]: write({
    objects: ownSheet, state: rowsOf('multitable_batch_result_configs', 'sheet_id', 'sheet'),
    body: (fx, set, { ids }) => ({ version: 0, fields: [], workflow: { templateId: idOf(fx, set, 'approvalTemplate'), groupFieldIds: [ids.field] } }),
    shows: (rows, sent) => rows.some(({ workflow }) =>
      workflow.templateId === sent.workflow.templateId && workflow.groupFieldIds[0] === sent.workflow.groupFieldIds[0]),
  }),
  [`PUT ${M}/sheets/:sheetId/batch-workflow-links`]: write({
    objects: ownSheet, state: rowsOf('multitable_batch_workflow_links', 'sheet_id', 'sheet'),
    body: async (fx, set) => {
      const { templateId, definitionId } = await request(fx, set)
      return { version: 0, links: [{ templateId, definitionId, posts: [] }] }
    },
    shows: (rows, sent) => rows.some(row => row.links[0]?.templateId === sent.links[0].templateId),
  }),
  [`POST ${M}/sheets/:sheetId/batch-workflow-dry-run`]: write({
    state: recordRow,
    body: async (fx, set, { ids }) => ({ recordIds: [ids.record], configVersion: 0, ...await request(fx, set) }),
    answers: () => '"recordCount":1',
  }),
  [`POST ${M}/sheets/:sheetId/batch-pushes/preview`]: write({
    state: rowsOf('multitable_batch_pushes', 'sheet_id', 'sheet'),
    body: (_fx, _set, { ids }) => ({ operationId: randomUUID(), recordIds: [ids.record], groupFieldIds: [] }),
    shows: (rows, sent) => rows.some(row => row.id === sent.operationId),
  }),
  [`POST ${M}/batch-pushes/:pushId/route-preview`]: write({
    objects: ownBatch, state: groups, seat: sender,
    body: async (fx, set, { ids }) => ({ ...await request(fx, set), groupIds: [ids.batchPushGroup] }),
    answers: (_marker, { ids }) => `"groupId":"${ids.batchPushGroup}"`,
  }),
  [`POST ${M}/batch-pushes/:pushId/groups/:groupId/refresh`]: write({
    objects: async (fx, set) => {
      const batch = await ownBatch(fx, set)
      await changed(fx, creatorOf(set), 'PATCH', `${M}/records/${batch.record}`, { sheetId: batch.sheet, data: { [batch.field!]: 'changed since' } })
      return batch
    },
    state: groups, seat: sender,
    shows: rows => rows.some(row => row.records[0].version === 2),
  }),
  [`POST ${M}/batch-pushes/:pushId/groups/:groupId/send`]: write({
    objects: ownBatch, state: groups, seat: sender,
    body: request,
    shows: rows => rows.some(row => row.instance_id !== null),
  }),
  [`POST ${M}/batch-push-context/:instanceId/results`]: write({
    objects: handledBatch, state: recordRow,
    seat: inPlaceOf('approval_assignments', 'assignee_id', 'batchPushApproval', 'instance_id'),
    body: async (fx, _set, { ids }) => ({
      operationId: randomUUID(), nodeKey: 'handle',
      entryEpoch: Number(await column(fx, 'SELECT entry_epoch FROM approval_assignments WHERE instance_id = $1', [ids.batchPushApproval])),
      rows: [{
        id: ids.record, version: Number(await column(fx, 'SELECT version FROM meta_records WHERE id = $1', [ids.record])),
        data: { [ids.field!]: fresh('filled-in-by-owner') },
      }],
    }),
    shows: (rows, sent, _fx, { ids }) => rows.some(row => row.data[ids.field!] === sent.rows[0].data[ids.field!]),
  }),
}

// ── The assistant ────────────────────────────────────────────────────────────────────────────────────

const ASSISTANT = `${M}/business-assistant`
const firstVersion = (): unknown => ({ version: 1 })
const consent = async (fx: MultiOrgFixture, actor: ActorKey): Promise<any> => (await changed(fx, actor, 'GET', `${ASSISTANT}/model-center`)).data

/** The set's own model is there too: without it the caller's own organization would be the reason for the refusal. */
const withModels = (own: Own): Own => async (fx, set) => {
  for (const one of ['a', 'b'] as const) await chosenModel(fx, one)
  return own(fx, set)
}
const theSheet: Own = async (fx, set) => ({ sheet: idOf(fx, set, 'sheet') })
const purchases = (ids: OrgObjects['ids']) => ({ ...openPurchases(ids), projectFieldId: ids.projectNo, fieldId: ids.makeOrBuy, filters: {} })

/** For what only an administrator does; someone who merely moved away could not have done it before either. */
const byAdministrators: Partial<SealedWrite> = { owner: 'aAdmin', actors: { b: 'bAdmin' }, leaks: ['b', 'admin'] }

const VAULTS = 'qian_model_vault:v1:'

const ASSISTANT_WRITES: Readonly<Record<string, SealedWrite>> = {
  [`PUT ${M}/sheets/:sheetId/business-assistant`]: write({
    objects: ownSheet, state: sheetRow, body: () => ({ mode: 'disabled' }), shows: rows => rows.some(row => row.business_assistant_disabled === true),
  }),
  [`POST ${ASSISTANT}/drafts`]: write({
    state: rowsOf('business_assistant_empty_table_drafts', 'base_id', 'base'),
    body: (_fx, _set, { ids }) => emptyTable(ids.base),
    shows: drafted,
  }),
  [`POST ${ASSISTANT}/drafts/:id/commit`]: write({
    objects: tableDraft, state: rowsOf('business_assistant_empty_table_drafts', 'id', 'tableDraft'),
    seat: inPlaceOf('business_assistant_empty_table_drafts', 'actor_id', 'tableDraft'),
    body: firstVersion, shows: rows => rows.some(row => row.sheet_id !== null),
  }),
  [`POST ${ASSISTANT}/follow-up-drafts`]: write({
    objects: projectTable, state: rowsOf('business_assistant_follow_up_drafts', 'base_id', 'base'),
    body: (_fx, _set, { ids }) => ({ baseId: ids.base, name: fresh('drafted-by-owner'), source: openPurchases(ids) }),
    shows: drafted,
  }),
  [`POST ${ASSISTANT}/follow-up-drafts/:id/commit`]: write({
    objects: followUpDraft, state: rowsOf('business_assistant_follow_up_drafts', 'id', 'followUpDraft'),
    seat: inPlaceOf('business_assistant_follow_up_drafts', 'actor_id', 'followUpDraft'),
    body: firstVersion, shows: rows => rows.some(row => row.sheet_id !== null),
  }),
  [`POST ${ASSISTANT}/shared-view-drafts`]: write({
    ...byAdministrators,
    objects: projectTable, state: rowsOf('business_assistant_shared_view_drafts', 'sheet_id', 'sheet'),
    body: (_fx, _set, { ids }) => ({ name: fresh('drafted-by-owner'), source: openPurchases(ids) }),
    shows: drafted,
  }),
  [`POST ${ASSISTANT}/shared-view-drafts/:id/commit`]: write({
    ...byAdministrators,
    objects: sharedViewDraft, state: rowsOf('business_assistant_shared_view_drafts', 'id', 'sharedViewDraft'),
    seat: inPlaceOf('business_assistant_shared_view_drafts', 'actor_id', 'sharedViewDraft'),
    body: firstVersion, shows: rows => rows.some(row => row.view_id !== null),
  }),
  [`PATCH ${M}/sheets/:sheetId/business-assistant/follow-up/items/:id`]: write({
    objects: followUpTable, state: rowsOf('business_assistant_follow_up_items', 'id', 'followUpItem'),
    body: async (fx, _set, { ids }) => ({
      viewId: ids.view, note: fresh('noted-by-owner'),
      version: Number(await column(fx, 'SELECT version FROM business_assistant_follow_up_items WHERE id = $1', [ids.followUpItem])),
    }),
    shows: (rows, sent) => rows.some(row => row.note === sent.note),
  }),
  [`POST ${ASSISTANT}/purchase-query`]: write({
    objects: projectTable, state: sheetRow, body: (_fx, _set, { ids }) => purchases(ids), answers: () => '"matched":1',
  }),
  [`POST ${ASSISTANT}/purchase-analysis`]: write({
    objects: withModels(projectTable), state: sheetRow,
    body: async (fx, _set, { ids }, actor) =>
      ({ source: purchases(ids), mode: 'summary', cloudConsent: true, cloudModelId: (await consent(fx, actor)).cloudModelId }),
    answers: () => '"available":true',
  }),
  [`POST ${M}/sheets/:sheetId/business-assistant/interpret`]: write({
    state: sheetRow, body: () => ({ question: 'How many records are in this view?' }), answers: () => '"available":true',
  }),
  [`POST ${M}/sheets/:sheetId/business-assistant/table-structure`]: write({
    state: sheetRow, body: () => ({ question: 'create a procurement tracking table' }), answers: () => '"name":"Procurement tracker"',
  }),
  [`POST ${M}/sheets/:sheetId/business-assistant/stock-preparation-interpret`]: write({
    objects: withModels(theSheet), state: sheetRow,
    body: async (fx, _set, _objects, actor) => ({
      question: 'How many rows are active?', cloudConsent: true, cloudModelId: (await consent(fx, actor)).quickCloudModelId,
    }),
    answers: () => '"intent":"active_rows"',
  }),
  [`POST ${M}/sheets/:sheetId/business-assistant/stock-preparation-chat`]: write({
    objects: withModels(theSheet), state: sheetRow,
    body: async (fx, _set, _objects, actor) => ({ question: 'Hello', cloudConsent: true, cloudModelId: (await consent(fx, actor)).cloudModelId }),
    answers: () => '"available":true',
  }),
  // Answered by the deployment's model, and only while the organization has chosen none of its own.
  [`POST ${M}/sheets/:sheetId/business-assistant/procurement-brief`]: write({
    state: sheetRow, body: () => ({ focus: 'routine' }), answers: () => '"action":"',
    prepare: async (fx) => { await fx.db.query(`UPDATE system_configs SET key = 'aside:' || key WHERE key LIKE $1`, [`${VAULTS}%`]) },
    restore: async (fx) => { await fx.db.query(`UPDATE system_configs SET key = substr(key, 7) WHERE key LIKE $1`, [`aside:${VAULTS}%`]) },
  }),
}

/**
 * The models of the session's organization, which only its administrator changes. Nothing in these routes names an
 * organization: what can be another's is the model and the version of the settings a request goes out from.
 */
const models = (one: Partial<SealedWrite>): SealedWrite => write({
  ...byAdministrators, objects: spareModel,
  state: () => [[`SELECT to_jsonb(t) AS row FROM system_configs t WHERE starts_with(key, $1)`, VAULTS]],
  ...one,
})
const ownSettings = async (fx: MultiOrgFixture, actor: ActorKey): Promise<any> => (await modelsOf(fx, actor === 'bAdmin' ? 'b' : 'a')).vault

const MODEL_WRITES: Readonly<Record<string, SealedWrite>> = {
  [`PUT ${ASSISTANT}/model-center`]: models({
    objects: chosenModel, keeps: ['revision'],
    refusedAs: reply => reply.status === 400 && reply.code === 'INVALID_MODEL_SETTINGS',
    body: async (fx, _set, { ids }, actor) => {
      const { revision, settings } = await ownSettings(fx, actor)
      return { revision, settings: { ...noModels, ...settings, chatModel: ids.assistantModel } }
    },
    answers: (_marker, { ids }) => `"chatModel":"${ids.assistantModel}"`,
  }),
  [`POST ${ASSISTANT}/model-center/models`]: models({
    refusedAs: reply => reply.status === 409 && reply.code === 'MODEL_SETTINGS_CHANGED',
    body: async (fx, set) => ({ revision: (await modelsOf(fx, set)).vault.revision, ...modelProfile(fresh('added-by-owner')) }),
    answers: () => '"label":"added-by-owner',
  }),
  [`PUT ${ASSISTANT}/model-center/models/:id`]: models({
    keeps: ['revision'],
    body: async (fx, _set, _objects, actor) => ({ revision: (await ownSettings(fx, actor)).revision, ...modelProfile(fresh('renamed-by-owner')) }),
    answers: () => '"label":"renamed-by-owner',
  }),
  [`DELETE ${ASSISTANT}/model-center/models/:id`]: models({
    objects: async (fx, set) => ({ ...await spareModel(fx, set), ...await ownModel(fx, set) }), keeps: ['revision'],
    body: async (fx, _set, _objects, actor) => ({ revision: (await ownSettings(fx, actor)).revision }),
    answers: () => '"models":[',
  }),
  [`POST ${ASSISTANT}/model-center/test`]: models({
    objects: chosenModel,
    refusedAs: reply => reply.status === 400 && reply.code === 'MODEL_UNAVAILABLE',
    body: (_fx, _set, { ids }) => ({ modelId: ids.assistantModel }),
    answers: () => '"connected":true',
  }),
}

// ── AI columns, copies, buttons, the permission question ─────────────────────────────────────────────

const summary = (field: string | undefined) => ({ kind: 'summarize', sourceFieldIds: [field] })
/** A second field that the model fills from the first. */
const aiColumn: Own = async (fx, set) => {
  const own = await ownSheet(fx, set)
  const { data } = await changed(fx, creatorOf(set), 'POST', `${M}/fields`,
    { sheetId: own.sheet, name: 'summary', type: 'string', property: { aiShortcut: summary(own.field) } })
  return { ...own, source: own.field!, field: data.field.id }
}
/** A button that writes to its creator. No route makes such a field. */
const button: Own = async (fx, set) => {
  const own = await ownSheet(fx, set)
  const field = `fld_${randomUUID()}`
  const actionConfig = { userIds: [fx.users[creatorOf(set)]], message: 'pressed-by-owner' }
  const property = { actionType: 'send_notification', label: 'press', actionConfig }
  await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, 'button', 'button', $3::jsonb, 9)`,
    [field, own.sheet, JSON.stringify(property)])
  return { ...own, field }
}

const OTHER_WRITES: Readonly<Record<string, SealedWrite>> = {
  [`POST ${M}/sheets/:sheetId/ai/shortcut/preview`]: write({
    state: recordRow, body: (_fx, _set, { ids }) => ({ recordId: ids.record, config: summary(ids.field) }), answers: () => '"status":"succeeded"',
  }),
  [`POST ${M}/sheets/:sheetId/ai/shortcut/run`]: write({
    objects: aiColumn, state: recordRow,
    body: (_fx, _set, { ids }) => ({ recordId: ids.record, fieldId: ids.field }),
    shows: (rows, sent) => rows.some(row => Boolean(row.data[sent.fieldId])),
  }),
  [`POST ${M}/sheets/:sheetId/ai/suggest-formula`]: write({
    state: sheetRow, body: () => ({ instruction: 'one and one' }), answers: () => '"candidate":"=1+1"',
  }),
  [`POST ${M}/sheets/:sheetId/copy/dry-run`]: write({
    state: sheetRow, body: () => ({ withData: false, permissionMode: 'inherit' }), answers: () => '"fieldCount":',
  }),
  [`POST ${M}/sheets/:sheetId/copy`]: write({
    state: rowsOf('meta_sheets', 'base_id', 'base'),
    body: () => ({ name: fresh('copied-by-owner'), withData: false, permissionMode: 'inherit' }),
    shows: named,
  }),
  [`POST ${M}/sheets/:sheetId/records/:recordId/fields/:fieldId/button/run`]: write({
    objects: button, state: rowsOf('meta_record_subscription_notifications', 'record_id', 'record'),
    body: () => ({ requestId: randomUUID() }),
    shows: rows => rows.some(row => row.message === 'pressed-by-owner'),
  }),
  'POST /api/elearning/admin/analytics/departments/:departmentId/daily/:statsDate/multitable': write({
    ...byAdministrators, objects: learningDay,
    state: ({ ids }) => [['SELECT to_jsonb(t) AS row FROM meta_records t WHERE strpos(data::text, $1) > 0', ids.department]],
    shows: rows => rows.length === 1,
  }),
  'POST /api/permissions/v2/business-check': write({
    state: sheetRow,
    refusedAs: reply => reply.status === 200 && reply.data?.result === 'unknown',
    body: (_fx, _set, { ids }) => ({
      subject: { kind: 'self' }, policyId: 'multitable.context.sheet', resource: { kind: 'sheet', baseId: ids.base, sheetId: ids.sheet },
    }),
    answers: () => '"result":"allow","layers"',
  }),
}

export const TABLE_TOOL_WRITES: Readonly<Record<string, SealedWrite>> = withAliases({
  ...PROJECT_TABLE_WRITES, ...BATCH_WRITES, ...ASSISTANT_WRITES, ...MODEL_WRITES, ...OTHER_WRITES,
})
