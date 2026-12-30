/**
 * MO-H1: what the multitable cases need besides the fixture's own objects: the switches, the language model, the robot of
 * a DingTalk group and the store for archives, and the objects only some of them ask about (a batch sent into an
 * approval, a project table of the stock-preparation plugin, tables made by the assistant, an organization's own model).
 * An object is made by the creator of its set, once per set when a case first asks for it; those of `mover` have to be
 * asked for before the move.
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { ActorKey, MultiOrgFixture, ObjectSet, OrgObjects, Reply } from '../../helpers/multi-org-fixture'
import { createFixtureKeyCustody } from '../../utils/recovery-archive-durable-fixture'
import { getObjectViewId } from '../../../src/multitable/provisioning'
import type { RecoveryArchiveApplicationComposition } from '../../../src/multitable/recovery-archive-application'
import { createLocalRecoveryArchiveObjectStoreProvider } from '../../../src/multitable/recovery-archive-object-store'
import { editQianProfile, writeQianVault } from '../../../src/services/qian-model-vault'
import { loadQianCenter } from '../../../src/services/qian-tenant'
import { answerForRobot } from './fake-dingtalk'
import { startFakeModel } from './fake-model'
import { M, changed, fresh, ownAttachment, ownBase, ownSheet, type Own } from './multitable-writes'
import { colleagueOf, column, creatorOf, idOf, made } from './sealed-writes'

/** The sheets a deployment names whose history may be trusted; recovery-cases.ts adds its own. */
export const TRUSTED_SHEETS = 'MULTITABLE_TRUST_CHECKPOINT_SHEET_ALLOWLIST'

/** The key archives are sealed with; nothing outside this process has it. */
export const ARCHIVE_KEY = 's2a-archive-key'

const [HOUR, DAY] = [3_600_000, 86_400_000]
const never = async (): Promise<boolean> => false

/** What a deployment that keeps archives starts its server with. The worker looks for a job at the start and not again. */
const archiveIn = (basePath: string): RecoveryArchiveApplicationComposition => ({
  keyCustody: createFixtureKeyCustody(ARCHIVE_KEY, []),
  objectStore: createLocalRecoveryArchiveObjectStoreProvider({ environment: 'test', basePath }),
  manualCapture: { keyId: ARCHIVE_KEY, keyRowVersion: '1', leaseSeconds: HOUR / 1000, expiresAfterSeconds: DAY / 1000 },
  auditedReplayHorizonMs: HOUR, asyncResumeHorizonMs: HOUR, workerIntervalMs: DAY,
  worker: {
    recheckAuthority: never, processDerivedWork: never, leaseMs: HOUR, replayHorizonMs: HOUR,
    apply: {
      preliminaryFullRead: never, stabilizeAuthorization: async () => 'unavailable',
      finalLockedFullRead: never, evaluatePlanAuthorization: never,
    },
  },
})

export interface Multitable {
  env: Readonly<Record<string, string>>
  archive: RecoveryArchiveApplicationComposition
  close(): Promise<void>
}

/** Set before the server starts; a route that answers "switched off" says nothing about the organization. */
export async function openMultitable(): Promise<Multitable> {
  const [files, model, hangUp] = [await mkdtemp(path.join(os.tmpdir(), 's2a-files-')), await startFakeModel(), answerForRobot()]
  return {
    archive: archiveIn(path.join(files, 'archives')),
    env: {
      ATTACHMENT_PATH: path.join(files, 'attachments'),
      ENCRYPTION_KEY: 's2a-matrix-encryption-key-0123456789',
      ENCRYPTION_SALT: 's2a-matrix-encryption-salt-0123456789',
      BUSINESS_ASSISTANT_ENABLED: 'true',
      STOCK_PREP_BOARD_ASSISTANT_ENABLED: 'true',
      STOCK_PREP_ASSISTANT_PUBLIC_MODELS_ENABLED: 'true',
      MULTITABLE_AI_ENABLED: '1',
      MULTITABLE_AI_CONFIRM_LIVE_REQUESTS: '1',
      MULTITABLE_AI_PROVIDER: 'local-openai-compat',
      MULTITABLE_AI_BASE_URL: model.url,
      MULTITABLE_AI_MODEL: 's2a-model',
      MULTITABLE_AI_TENANT_BURST_RPM: '100000',
      MULTITABLE_ENABLE_PERSONAL_VIEWS: 'true',
      MULTITABLE_ENABLE_SHEET_REVERT: 'true',
      MULTITABLE_ENABLE_PIT_RESET: 'true',
      MULTITABLE_ENABLE_TRUST_CHECKPOINT_ACTIVATION: 'true',
      MULTITABLE_HISTORY_CONTIGUITY_STRICT: 'true',
      MULTITABLE_ENABLE_WRITER_FENCE: 'true',
      MULTITABLE_RECOVERY_ARCHIVE_ENABLED: 'true',
      MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT: 'true',
      MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED: 'true',
      [TRUSTED_SHEETS]: '',
    },
    async close() {
      hangUp()
      await model.close()
      await rm(files, { recursive: true, force: true })
    },
  }
}

const kept = new WeakMap<MultiOrgFixture, Map<string, Promise<Record<string, string>>>>()
export const once = (name: string, own: Own): Own => (fx, set) => {
  const all = kept.get(fx) ?? new Map<string, Promise<Record<string, string>>>()
  kept.set(fx, all)
  const key = `${name} ${set}`
  const found = all.get(key) ?? own(fx, set)
  all.set(key, found)
  return found
}

export const orgOf = (fx: MultiOrgFixture, set: ObjectSet): string => (set === 'b' ? fx.orgs.b : fx.orgs.a)
export const adminOf = (set: ObjectSet): ActorKey => (set === 'b' ? 'bAdmin' : 'aAdmin')

// ── Batches ──────────────────────────────────────────────────────────────────────────────────────────

/** What a batch is sent with: a published template and its one field. */
export async function approvalRequest(fx: MultiOrgFixture, templateId: string): Promise<Record<string, unknown>> {
  const definitionId = await column(fx, `SELECT d.id FROM approval_published_definitions d
    JOIN approval_templates t ON t.active_version_id = d.template_version_id WHERE t.id = $1
    ORDER BY d.is_active DESC, d.published_at DESC LIMIT 1`, [templateId])
  return { templateId, definitionId, formData: { reason: 'sent-by-owner' } }
}

/** A batch over the record of a sheet of its own, not sent yet. */
export const ownBatch: Own = async (fx, set) => {
  const own = await ownSheet(fx, set)
  const batchPush = randomUUID()
  const { data } = await made(fx, creatorOf(set), `${M}/sheets/${own.sheet}/batch-pushes/preview`,
    { operationId: batchPush, recordIds: [own.record], groupFieldIds: [] })
  return { ...own, batchPush, batchPushGroup: data.groups[0].id }
}

const send = async (fx: MultiOrgFixture, set: ObjectSet, batch: Record<string, string>, templateId: string): Promise<string> => {
  const { data } = await made(fx, creatorOf(set), `${M}/batch-pushes/${batch.batchPush}/groups/${batch.batchPushGroup}/send`,
    await approvalRequest(fx, templateId))
  return data.groups[0].instanceId
}

export const sentBatch = once('sentBatch', async (fx, set) => {
  const batch = await ownBatch(fx, set)
  return { ...batch, batchPushApproval: await send(fx, set, batch, idOf(fx, set, 'approvalTemplate')) }
})

/** A sent batch that waits for its creator to fill in the sheet's field. */
export const handledBatch: Own = async (fx, set) => {
  const creator = creatorOf(set)
  const own = await ownSheet(fx, set)
  await changed(fx, creator, 'PUT', `${M}/sheets/${own.sheet}/batch-result-config`, { version: 0, fields: [{ id: own.field, required: false }] })
  const template = await made(fx, creator, '/api/approval-templates', {
    key: fresh(`${fx.objects[set].marker}-handled`), name: 'handled',
    formSchema: { fields: [{ id: 'reason', type: 'text', label: 'reason', required: true }] },
    approvalGraph: {
      nodes: [
        { key: 'start', type: 'start', config: {} },
        { key: 'handle', type: 'handler', name: 'handle', config: { assigneeSources: [{ kind: 'static_user', userIds: [fx.users[creator]] }] } },
        { key: 'end', type: 'end', config: {} },
      ],
      edges: [{ key: 'e1', source: 'start', target: 'handle' }, { key: 'e2', source: 'handle', target: 'end' }],
    },
  })
  await made(fx, creator, `/api/approval-templates/${template.id}/publish`, { policy: { allowRevoke: true } })
  const batchPush = randomUUID()
  const { data } = await made(fx, creator, `${M}/sheets/${own.sheet}/batch-pushes/preview`,
    { operationId: batchPush, recordIds: [own.record], groupFieldIds: [] })
  const batch = { ...own, batchPush, batchPushGroup: data.groups[0].id }
  return { ...batch, batchPushApproval: await send(fx, set, batch, template.id) }
}

// ── The project table of the stock-preparation plugin ────────────────────────────────────────────────

const PLUGIN = 'plugin-integration-core'
const library = (file: string): any =>
  createRequire(import.meta.url)(path.resolve(__dirname, `../../../../../plugins/${PLUGIN}/lib/${file}.cjs`))

/**
 * A project table as the plugin provisions one, with one row from the product data system and one added by hand. Besides
 * the usual names it gives the ids of its columns by the plugin's names for them, its project number and the option that
 * marks a purchased part.
 */
export const projectTable = once('projectTable', async (fx, set) => {
  const org = orgOf(fx, set)
  const projectNumber = fresh(`${fx.objects[set].marker}-project`)
  const projectId = `${org}:integration-core`
  const objectId: string = library('stock-preparation-own-base').deriveStockPreparationProjectSheetObjectId(org, projectNumber)
  const { api } = fx.pluginContext(PLUGIN)
  const { provisioning } = api.multitable
  const { target } = await library('stock-preparation-target-provisioning').ensureStockPreparationSandboxTarget(
    { context: { api: { multitable: api.multitable } }, projectId, baseId: idOf(fx, set, 'base'), permission: 'admin', objectId })
  const purchased = 'buy'
  // The template leaves this choice to the deployment.
  await provisioning.patchObjectFieldProperty(
    { projectId, objectId, fieldId: 'makeOrBuy', propertyPatch: { options: [{ value: purchased }, { value: 'make' }] } })
  await library('stock-preparation-project-targets').markProjectSheetPlmSystemColumns({ provisioning, projectId, objectId })
  await library('stock-preparation-project-target-store').createStockPreparationProjectTargetStore(
    { db: library('db').createDb({ database: api.database }) },
  ).create({ tenantId: org, projectNo: projectNumber, sheetId: target.sheetId, objectId, createdBy: fx.users[creatorOf(set)] })

  const sheet: string = target.sheetId
  const fields: Record<string, string> = target.fieldIdMap
  const record = `rec_${randomUUID()}`
  const cells = {
    projectNo: projectNumber, idempotencyKey: JSON.stringify({ projectNo: projectNumber, componentSourceId: 'part' }), componentSourceId: 'part',
    componentCode: 'P-1', componentName: `${fx.objects[set].marker}-part`, totalQuantity: 1, active: true,
    makeOrBuy: purchased, procurementReply: '', procurementDone: false,
  }
  await fx.db.query(`INSERT INTO meta_records (id, sheet_id, data, version, created_by, modified_by) VALUES ($1, $2, $3::jsonb, 1, NULL, NULL)`,
    [record, sheet, JSON.stringify(Object.fromEntries(Object.entries(cells).map(([name, value]) => [fields[name], value])))])
  return { ...fields, sheet, view: getObjectViewId(projectId, objectId, 'prep-fill'), record, projectNumber, purchased }
})

/** A row of the project table added by hand. */
export const manualRow: Own = async (fx, set) => {
  const table = await projectTable(fx, set)
  const { data } = await made(fx, creatorOf(set), `${M}/sheets/${table.sheet}/manual-rows`,
    { data: { [table.componentName!]: fresh('by-hand'), [table.totalQuantity!]: 1 } })
  return { ...table, record: data.record.id }
}

/** The purchased parts of the project that nobody has answered for. */
export const openPurchases = (ids: OrgObjects['ids']) => ({
  sheetId: ids.sheet, viewId: ids.view, projectNo: ids.projectNumber, purchaseOption: ids.purchased, intent: 'unanswered_purchases',
})

// ── Drafts and tables of the assistant ───────────────────────────────────────────────────────────────

const ASSISTANT = `${M}/business-assistant`

export const emptyTable = (base: string | undefined) =>
  ({ kind: 'emptyTable', baseId: base, name: fresh('drafted'), fields: [{ name: 'part', type: 'string' }] })
export const tableDraft: Own = async (fx, set) =>
  ({ tableDraft: (await made(fx, creatorOf(set), `${ASSISTANT}/drafts`, emptyTable(idOf(fx, set, 'base')))).data.draftId })

export const followUpDraft: Own = async (fx, set) => {
  const ids = await projectTable(fx, set)
  const { data } = await made(fx, creatorOf(set), `${ASSISTANT}/follow-up-drafts`,
    { baseId: idOf(fx, set, 'base'), name: fresh('drafted'), source: openPurchases(ids) })
  return { ...ids, followUpDraft: data.draftId }
}
/** The views of a project table are its administrators' to manage. */
export const sharedViewDraft: Own = async (fx, set) => {
  const ids = await projectTable(fx, set)
  const { data } = await made(fx, adminOf(set), `${ASSISTANT}/shared-view-drafts`, { name: fresh('drafted'), source: openPurchases(ids) })
  return { ...ids, sharedViewDraft: data.draftId }
}

export const followUpTable = once('followUpTable', async (fx, set) => {
  const draft = await followUpDraft(fx, set)
  const { data } = await made(fx, creatorOf(set), `${ASSISTANT}/follow-up-drafts/${draft.followUpDraft}/commit`, { version: 1 })
  const item = await column(fx, 'SELECT id FROM business_assistant_follow_up_items WHERE sheet_id = $1', [data.sheetId])
  return { sheet: data.sheetId, view: data.viewId, followUpItem: item as string }
})

// ── An organization's own models ─────────────────────────────────────────────────────────────────────

export const modelProfile = (label: string) => ({
  label, baseUrl: 'https://models.example.com', model: 's2a-model', quick: true, chat: true, timeoutSeconds: 30,
  cloudAuthorized: true, history: true, results: true, details: true, apiKey: `s2a-key-${randomUUID()}`,
})
export const modelsOf = (fx: MultiOrgFixture, set: ObjectSet) =>
  loadQianCenter(fx.db.query.bind(fx.db), { userId: fx.users[adminOf(set)], tenantId: orgOf(fx, set) })

/** Written past the interface, which takes twenty changes a minute. The first one becomes the organization's model. */
export const ownModel: Own = async (fx, set): Promise<Record<string, string>> => {
  if (set === 'mover') return {}
  const { scope, vault } = await modelsOf(fx, set)
  const profile = editQianProfile(modelProfile(fresh(`${fx.objects[set].marker}-model`)))!
  const settings = vault.profiles.length === 0 ? { ...vault.settings, defaultModel: profile.id } : vault.settings
  const written = await writeQianVault(
    fx.db.query.bind(fx.db), scope, vault.revision, { profiles: [...vault.profiles, profile], settings }, fx.users[adminOf(set)])
  if (!written) throw new Error('preparing: the model was not kept')
  return { assistantModel: profile.id }
}
export const chosenModel = once('chosenModel', ownModel)
export const spareModel = once('spareModel', async (fx, set) => {
  await chosenModel(fx, set)
  return ownModel(fx, set)
})

/** A day of a department's learning figures, in an organization that uses the learning center. */
export const learningDay: Own = async (fx, set) => {
  const app = '/api/elearning-app/installation'
  const day = '2026-08-30'
  await made(fx, adminOf(set), app, {})
  await changed(fx, adminOf(set), 'PUT', app, { enabled: true, notificationsEnabled: false })
  const department = await column(fx, `WITH department AS (
      INSERT INTO directory_departments (integration_id, provider, external_department_id, name)
      VALUES ($1, 'dingtalk', $3, 'Learners') RETURNING id, integration_id, provider)
    INSERT INTO elearning_stats_daily (org_id, directory_integration_id, directory_provider, department_id, dataset, stats_date,
      period_start, period_end, source_version, payload_digest, suppressed, min_group_size)
    SELECT $2, integration_id, provider, id, 'department_overview', $4::date, $5::timestamptz, $5::timestamptz + interval '1 day', '1',
           repeat('a', 64), true, 5
      FROM department RETURNING department_id`, [idOf(fx, set, 'integration'), orgOf(fx, set), fresh('learners'), day, `${day}T00:00:00Z`])
  return { department: department as string, learningDay: day }
}

// ── Reads ────────────────────────────────────────────────────────────────────────────────────────────

export interface MultitableRead {
  objects?: Own
  /** For a route that answers 2xx whatever it is asked about, and a list that does not show the set's marker. */
  shows?: (reply: Reply, objects: OrgObjects) => boolean
}

/** A comment that names the people who may see it and those who will ask from outside, so that only the sheet decides. */
const NAMED: Readonly<Record<ObjectSet, readonly ActorKey[]>> = { a: ['aMember', 'bMember'], b: ['bAdmin', 'aAdmin'], mover: ['moved'] }
const mention = once('mention', async (fx, set) => {
  const { sheet, record } = await ownSheet(fx, set)
  const author: ActorKey = set === 'b' ? 'bMember' : 'aAdmin'
  const { data } = await made(fx, author, '/api/comments', { spreadsheetId: sheet, rowId: record, content: 'for you' })
  await fx.db.query('UPDATE meta_comments SET mentions = $2::jsonb WHERE id = $1',
    [data.comment.id, JSON.stringify(NAMED[set].map(actor => fx.users[actor]))])
  return { sheet: sheet!, record: record! }
})

/** A record written once, by the id its history gives the write. */
const historyBatch = once('historyBatch', async (fx, set) => ({
  historyBatch: await column(fx, 'SELECT COALESCE(batch_id, id::text) FROM meta_record_revisions WHERE record_id = $1 LIMIT 1',
    [idOf(fx, set, 'record')]) as string,
}))
/** Giving someone access to the masked history is itself on record. */
const auditGrant = once('auditGrant', async (fx, set) => {
  const { base } = await ownBase(fx, set)
  const { data } = await made(fx, creatorOf(set), `${M}/bases/${base}/history-audit-grants`, { subjectType: 'user', subjectId: colleagueOf(fx, set) })
  return { base: base!, auditGrant: data.id }
})

export const some = (pick: (data: any) => unknown[] | undefined) => (reply: Reply): boolean => (pick(reply.data?.data)?.length ?? 0) > 0

export const MULTITABLE_READS: Readonly<Record<string, MultitableRead>> = {
  [`GET ${M}/attachments/:attachmentId`]: { objects: once('attachment', ownAttachment) },
  [`GET ${M}/bases/:baseId/history-audit-grants`]: { objects: auditGrant, shows: some(data => data?.grants) },
  [`GET ${M}/bases/:baseId/history-audit-log`]: { objects: auditGrant, shows: some(data => data?.entries) },
  [`GET ${M}/bases/:baseId/history/events`]: { shows: some(data => data?.batches) },
  [`GET ${M}/bases/:baseId/history/events/:batchId`]: { objects: historyBatch },
  [`GET ${M}/records/:recordId/manual-parent-dependents`]: { objects: once('manualRow', manualRow) },
  [`GET ${M}/sheets/:sheetId/manual-rows/copy-preview`]: { objects: projectTable },
  [`GET ${M}/sheets/:sheetId/manual-rows/parent-options`]: { objects: projectTable },
  [`GET ${M}/batch-push-context/:instanceId`]: { objects: sentBatch },
  [`GET ${M}/batch-pushes/:pushId`]: { objects: sentBatch },
  [`GET ${M}/sheets/:sheetId/batch-pushes`]: { objects: sentBatch },
  [`GET ${M}/business-assistant/model-center`]: { objects: chosenModel },
  [`GET ${M}/sheets/:sheetId/business-assistant/follow-up`]: { objects: followUpTable },
  [`GET ${M}/sheets/:sheetId/business-assistant/follow-up/items/:id/source`]: { objects: followUpTable },
  'GET /api/comments/mention-summary': { objects: mention, shows: reply => reply.data?.data?.mentionedRecordCount > 0 },
  'GET /api/comments/summary': { objects: mention, shows: reply => reply.data?.data?.total > 0 },
  'GET /api/comments/unread-count': { objects: mention, shows: reply => reply.data?.data?.mentionUnreadCount > 0 },
}
