/**
 * MO-H10-P, group `projects`: what the stock-preparation project cases need besides the fixture.
 *
 * A project number is not a uuid and two organizations may use the same one, so both are seeded with the SAME numbers,
 * each with its own sheet, rows and ledgers. Numbers only one organization has (`*-ONLY`) are for the routes that take
 * no other object id: there the other organization must be answered as for a number nobody has.
 *
 * Sheets and registrations are made through the plugin's own provisioning and registry store, the MVP archive through
 * the server's own routes, and the ledger rows that no short route creates are written to the database in the shape the
 * plugin stores them. Nothing here goes through the organization derivation of the routes under test, except the MVP
 * archive writes, which derive it on their own path.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type { ActorKey, MultiOrgFixture, ObjectSet } from '../../helpers/multi-org-fixture'

const require = createRequire(import.meta.url)
export const lib = (name: string): any => require(`../../../../../plugins/plugin-integration-core/lib/${name}.cjs`)

export const ROOT = '/api/integration/stock-preparation'
export const BUSINESS_PROJECT = 'h10p-bp'
export const N = {
  shared: 'H10P-SHARED',
  aOnly: 'H10P-A-ONLY',
  bOnly: 'H10P-B-ONLY',
  moverOnly: 'H10P-M-ONLY',
  archive: 'H10P-ARCHIVE',
  restore: 'H10P-RESTORE',
  rules: 'H10P-RULES',
  plan: 'H10P-PLAN',
  repair: 'H10P-REPAIR',
  hold: 'H10P-HOLD',
  done: 'H10P-DONE',
  exec: 'H10P-EXEC',
  del: 'H10P-DEL',
  recreate: 'H10P-RECREATE',
} as const

/** The number nobody has, in the place of a number only one organization has. */
export const nobodysNumber = (text: string): string => text.replace(/H10P-[ABM]-ONLY/g, 'H10P-NOBODY')

const ACTION = 'plm.stock-preparation.pull-bom.v1'
const SHARED_OBJECT = 'plm_stock_preparation_sandbox_h10p'
const hex = (algorithm: 'sha1' | 'sha256' | 'md5', text: string): string => createHash(algorithm).update(text).digest('hex')
/** The id the host gives a plugin's sheet or field. */
const physical = (prefix: string, ...parts: string[]): string => `${prefix}_${hex('sha1', parts.join(':')).slice(0, 24)}`

/**
 * The switches the routes need. The deployment table (used while project sheets are off, and as the base action of the
 * per-project ones) is a sheet of `a`; its ids follow from the names, so they can be configured before the server starts.
 */
export function projectsEnv(): Record<string, string> {
  const stage = 'default:integration-core'
  return {
    MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED: 'true',
    STOCK_PREPARATION_PROJECT_DELETE_ENABLED: 'true',
    STOCK_PREP_PULL_BATCH_ENABLED: 'true',
    MULTITABLE_STOCK_PREP_SHEET_REPAIR_WRITE_ENABLED: 'true',
    INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: JSON.stringify([{
      actionId: ACTION, source: { externalSystemId: 'plm', kind: 'data-source:sql-readonly' },
      target: {
        sheetId: physical('sheet', stage, SHARED_OBJECT), objectId: SHARED_OBJECT,
        fieldIdMap: Object.fromEntries(['projectNo', 'idempotencyKey'].map(id => [id, physical('fld', stage, SHARED_OBJECT, id)])),
      },
    }]),
  }
}

export async function asOrg<T>(org: string, work: () => Promise<T>): Promise<T> {
  // Imported late: the fixture resets the module registry before it builds the server.
  const { tenantContext } = await import('../../../src/db/sharding/tenant-context')
  return tenantContext.runAsync(org, work)
}

export interface Sheet {
  projectNo: string
  targetId: string
  sheetId: string
  objectId: string
  /** Logical field name to stored field id. */
  fields: Record<string, string>
}

export interface OrgWorld {
  org: string
  marker: string
  sheets: Record<string, Sheet>
  ids: Record<string, string>
}

export type World = Record<ObjectSet, OrgWorld>

const built = new WeakMap<MultiOrgFixture, Promise<World>>()
export function world(fx: MultiOrgFixture): Promise<World> {
  const found = built.get(fx) ?? build(fx)
  built.set(fx, found)
  return found
}

async function send(fx: MultiOrgFixture, actor: ActorKey, method: string, route: string, body?: unknown): Promise<any> {
  const reply = await fx.call(actor, method, route, { body })
  if (reply.status < 200 || reply.status >= 300) throw new Error(`preparing: ${actor} ${method} ${route} -> ${reply.status} ${reply.text.slice(0, 500)}`)
  return reply.data?.data
}

export async function insert(fx: MultiOrgFixture, table: string, row: Record<string, unknown>): Promise<void> {
  const names = Object.keys(row)
  const values = names.map((name) => {
    const value = row[name]
    return value !== null && typeof value === 'object' && !(value instanceof Date) ? JSON.stringify(value) : value
  })
  await fx.db.query(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, values)
}

async function makeProject(fx: MultiOrgFixture, org: string, projectNo: string): Promise<Sheet> {
  const plugin: any = fx.pluginContext('plugin-integration-core')
  const projectId = `${org}:integration-core`
  const targets = lib('stock-preparation-project-targets')
  const { createDb } = lib('db')
  const store = lib('stock-preparation-project-target-store').createStockPreparationProjectTargetStore({ db: createDb({ database: plugin.api.database }) })
  return asOrg(org, async () => {
    const made = await targets.provisionProjectSheet({ context: plugin, projectId, tenantId: org, projectNo })
    await store.create({ tenantId: org, projectNo, sheetId: made.sheetId, objectId: made.objectId, createdBy: 'h10p' })
    const { rows } = await fx.db.query('SELECT id FROM integration_stock_prep_project_target WHERE tenant_id = $1 AND project_no = $2', [org, projectNo])
    const fields = await plugin.api.multitable.provisioning.resolveFieldIds({
      projectId, objectId: made.objectId,
      fieldIds: ['projectNo', 'idempotencyKey', 'componentSourceId', 'parentSourceId', 'active', 'componentCode', 'componentName', 'totalQuantity'],
    })
    return { projectNo, targetId: rows[0].id as string, sheetId: made.sheetId as string, objectId: made.objectId as string, fields }
  })
}

/** One row of a project sheet, written as the plugin writes it. */
async function addRow(fx: MultiOrgFixture, org: string, sheet: Sheet, cells: Record<string, unknown>): Promise<void> {
  const plugin: any = fx.pluginContext('plugin-integration-core')
  const created: any = await asOrg(org, () => plugin.api.multitable.records.createRecord({
    sheetId: sheet.sheetId, data: { [sheet.fields.projectNo!]: sheet.projectNo },
  }))
  const data = Object.fromEntries(Object.entries(cells).map(([name, value]) => [sheet.fields[name]!, value]))
  await fx.db.query('UPDATE meta_records SET data = data || $2::jsonb WHERE id = $1', [created.id, JSON.stringify(data)])
}

/**
 * The sheet of the shared number: one component that is both a root and a nested line (`TC`), and one whose root is
 * inactive while a nested line is live (`RM`, the remnant an administrator acknowledges). `a` has one line more, so that
 * a count alone tells whose sheet was read.
 */
async function fillShared(fx: MultiOrgFixture, set: ObjectSet, org: string, marker: string, sheet: Sheet): Promise<void> {
  const lines: Array<[key: string, component: string, parent: string, active: boolean]> = [
    ['1', 'TC', '', true], ['2', 'TC', 'P1', true], ['3', 'RM', '', false], ['4', 'RM', 'P1', true],
    ...(set === 'a' ? [['5', 'X5', '', true] as [string, string, string, boolean]] : []),
  ]
  for (const [key, component, parent, active] of lines) {
    await addRow(fx, org, sheet, {
      idempotencyKey: `${marker}-k${key}`, componentSourceId: component, parentSourceId: parent, active,
      componentCode: `${marker}-c${key}`, componentName: `${marker}-part${key}`, totalQuantity: 1,
    })
  }
}

interface Archive { batch1: string; batch2: string; line: string }

/** The MVP archive of one project: two consecutive batches, through the server's own persist route. */
async function archive(
  fx: MultiOrgFixture, admin: ActorKey, marker: string, projectId: string, projectNo: string,
): Promise<{ batch1: string; batch2: string }> {
  const batches = [randomUUID(), randomUUID()]
  for (const [index, snapshotBatchId] of batches.entries()) {
    const version = index + 1
    await send(fx, admin, 'POST', `${ROOT}/mvp/sync/persist`, {
      projectId, syncRunId: `${marker}-run${version}`, snapshotBatchId, snapshotVersion: version,
      sourceSystem: 'h10p-plm', sourceProjectNo: projectNo, projectName: `${marker}-name`, defaultDesignUnit: 'pcs',
      expansionResult: [
        { componentSourceId: 'CS1', componentCode: `${marker}-A`, sourceVersion: 'V1', path: '/root/CS1', rawQuantity: version, totalQuantity: version },
        { componentSourceId: 'CS2', componentCode: `${marker}-B`, sourceVersion: 'V1', path: '/root/CS2', rawQuantity: 5, totalQuantity: 5 },
      ],
    })
  }
  return { batch1: batches[0]!, batch2: batches[1]! }
}

async function prepLine(fx: MultiOrgFixture, org: string, marker: string, batch: string): Promise<string> {
  const plugin: any = fx.pluginContext('plugin-integration-core')
  const { provisioning, records } = plugin.api.multitable
  const projectId = `${org}:integration-core`
  const objectId = lib('stock-preparation-project-reads').PREP_LINE_OBJECT_ID
  const line = `${marker}-line`
  await asOrg(org, async () => {
    const sheet = await provisioning.findObjectSheet({ projectId, objectId })
    const values = { stockPrepLineId: line, projectId: BUSINESS_PROJECT, snapshotBatchId: batch, snapshotLineId: `${marker}-snapshot-line`, prepStatus: 'draft' }
    const fields = await provisioning.resolveFieldIds({ projectId, objectId, fieldIds: Object.keys(values) })
    await records.createRecord({ sheetId: sheet.id, data: Object.fromEntries(Object.entries(values).map(([name, value]) => [fields[name], value])) })
  })
  return line
}

/** What the selected-source intake keeps of a batch: the received lines and the comparison ask for it. */
async function retainBatch(fx: MultiOrgFixture, org: string, sheet: Sheet, batch: string, version: number): Promise<void> {
  await insert(fx, 'integration_stock_prep_selected_source', {
    registration_id: sheet.targetId, tenant_id: org, project_no: sheet.projectNo, sheet_id: sheet.sheetId, state_id: `state-${batch}`,
    occurrence_digest: hex('sha256', `o${batch}`), source_content_digest: hex('md5', `c${batch}`), source_binding: hex('sha256', `b${batch}`),
    source_batch_id: batch, source_version: version, payload: '{}', payload_digest: hex('sha256', '{}'),
  })
}

const scopeKey = (sheet: Sheet): string => lib('stock-preparation-project-write-lock').sheetWriteScopeKey(sheet.sheetId)
const scoped = (org: string, sheet: Sheet): Record<string, unknown> =>
  ({ tenant_id: org, sheet_id: sheet.sheetId, project_no: sheet.projectNo, write_scope_key: scopeKey(sheet) })

/** Two open holds and two relationships of the hold number, one of each to read and one to decide. */
async function holds(fx: MultiOrgFixture, org: string, marker: string, sheet: Sheet): Promise<Record<string, string>> {
  const ids = { holdRead: randomUUID(), holdKeep: randomUUID(), holdEnd: randomUUID(), contRead: randomUUID(), contEnd: randomUUID() }
  await insert(fx, 'integration_stock_prep_refresh_state', { id: randomUUID(), ...scoped(org, sheet) })
  for (const [index, id] of [ids.contRead, ids.contEnd].entries()) {
    const digest = (what: string): string => hex('sha256', `${id}-${what}`)
    await insert(fx, 'integration_stock_prep_continuation', {
      id, ...scoped(org, sheet), status: 'needs_reconfirmation', status_reason: 'evidence_changed', revision: 1,
      old_root_record_id: `old-${index}`, old_root_key: `${marker}-old${index}`, old_root_component_source_id: 'S',
      new_parent_component_source_id: 'P', new_root_path_tokens: '[]', new_root_key: `${marker}-new${index}`,
      new_root_key_digest: digest('root'), external_system_id: 'plm', source_scope_digest: digest('scope'),
      read_plan_digest: digest('plan'), pairing_fingerprint: digest('pairing'), comparison_fingerprint: digest('comparison'),
      evidence_fingerprint: digest('evidence'), evidence_snapshot: {}, demand_basis: 'puller_confirmed_same_demand',
      confirmed_by: 'h10p', confirmed_at: new Date(), confirmed_generation: 0, confirmed_generation_token: 't', confirmed_fencing_epoch: 0,
    })
    await insert(fx, 'integration_stock_prep_continuation_member', {
      id: randomUUID(), continuation_id: id, ...scoped(org, sheet), position: 0, relative_path_tokens: '[]', component_source_id: 'S',
      old_record_id: `old-${index}`, old_key: `${marker}-old${index}`, old_key_digest: digest('oldkey'),
      new_key: `${marker}-new${index}`, new_key_digest: digest('newkey'), old_row_content_digest: digest('content'),
    })
  }
  const hold = (id: string, kind: string, continuation: string | null): Promise<void> => insert(fx, 'integration_stock_prep_refresh_hold', {
    id, ...scoped(org, sheet), kind, fingerprint: hex('sha256', id), status: 'open', confirmable: false,
    not_confirmable_reason: 'needs_step5', continuation_id: continuation, subject: {}, detail: {}, opened_lane: 'reconcile',
  })
  await hold(ids.holdRead, 'content_change', null)
  await hold(ids.holdKeep, 'content_change', null)
  await hold(ids.holdEnd, 'relationship_reconfirm', ids.contEnd)
  return ids
}

const execution = (org: string, sheet: Sheet, id: string, extra: Record<string, unknown>): Record<string, unknown> => ({
  id, ...scoped(org, sheet), lane: 'small_apply', lease_run_id: `run-${id}`, lease_id: `lease-${id}`, fencing_epoch: 0, generation: 0,
  generation_token: 't', token_revision: 'r', plan_digest: hex('sha256', id), planned_counts: {}, started_by: 'h10p',
  finished_at: new Date(), ...extra,
})

/** One execution that wrote what was confirmed, with its change plan. */
async function finishedExecution(fx: MultiOrgFixture, org: string, marker: string, sheet: Sheet): Promise<string> {
  const id = randomUUID()
  const plan = randomUUID()
  const records = [{ recordId: `rec-${marker}`, key: `${marker}-key`, fields: { componentSpec: { before: 'old', after: `${marker}-spec` } } }]
  const sourceContentDigest = hex('md5', marker)
  const fingerprint = lib('stock-preparation-continuation-pairing').changePlanFingerprintOf({ projectNo: sheet.projectNo, records, sourceContentDigest })
  const at = new Date()
  await insert(fx, 'integration_stock_prep_refresh_execution',
    execution(org, sheet, id, { status: 'succeeded', written: 1, refresh_binding: { changePlanId: plan } }))
  await insert(fx, 'integration_stock_prep_change_plan', {
    id: plan, ...scoped(org, sheet), status: 'written', plan_fingerprint: fingerprint, source_content_digest: sourceContentDigest,
    planned_content_digest: hex('sha256', 'planned'), record_count: 1, write_record_count: 1, record_set: JSON.stringify(records),
    absorbed_change_plan_ids: '[]', hold_ids: '[]', hold_set_fingerprint: 'h', continuation_ids: '[]',
    review_baseline_digest: hex('sha256', 'baseline'), confirmed_by: 'h10p', confirmed_at: at, confirmed_generation: 0,
    confirmed_generation_token: 't', confirmed_fencing_epoch: 0, execution_id: id, written_at: at,
    written_content_digest: hex('sha256', 'planned'),
  })
  return id
}

async function unfinishedExecution(fx: MultiOrgFixture, org: string, sheet: Sheet): Promise<string> {
  const id = randomUUID()
  await insert(fx, 'integration_stock_prep_refresh_execution', execution(org, sheet, id, { status: 'failed', refresh_binding: {} }))
  return id
}

async function ledgers(fx: MultiOrgFixture, org: string, marker: string, sheets: Record<string, Sheet>): Promise<Record<string, string>> {
  const plugin: any = fx.pluginContext('plugin-integration-core')
  const { createDb } = lib('db')
  const db = createDb({ database: plugin.api.database })

  const plans = lib('stock-preparation-material-rule-plan-store').createStockPreparationMaterialRulePlanStore({ db })
  const saved = await asOrg(org, () => plans.save({
    tenantId: org, planId: null, expectedVersion: 0, status: 'active', actorId: 'h10p',
    plan: { preset: 'custom', name: `${marker}-plan`, overrides: {} },
    recheckAccess: async () => true, onSaved: async () => {},
  })) as any

  const repair = sheets[N.repair]!
  const rulings = lib('stock-preparation-component-ruling-store').createStockPreparationComponentRulingStore({ db })
  const ruling = await asOrg(org, () => rulings.recordRemnantAcknowledgement({
    tenantId: org, sheetId: repair.sheetId, projectNo: repair.projectNo, componentDigest: hex('sha256', marker).slice(0, 24),
    basis: 'head_not_ordered', runbookRef: 'H10P-1', recordedBy: 'h10p', auditWithin: async () => {},
  })) as any

  const repairRun = `sheet-repair:${randomUUID()}`
  await insert(fx, 'integration_stock_prep_sheet_repair_run', {
    id: repairRun, ...scoped(org, repair), recipe: 'retire_superseded_root_subtree', sequence_no: 1, plan_digest: hex('sha256', repairRun),
    approval_ref: 'H10P-1', component_handle: hex('sha256', marker).slice(0, 24), backup: '[]', planned_count: 1, written_count: 1,
    status: 'completed', lease_id: 'lease', fencing_epoch: 0, started_by: 'h10p', finished_at: new Date(),
  })
  return { planId: saved.item.id as string, ackId: ruling.id as string, repairRun }
}

/** A sheet's captured batch settings, as a pull would have left them before anything is labelled. */
async function batchSettings(fx: MultiOrgFixture, org: string, sheet: Sheet): Promise<void> {
  await insert(fx, 'integration_stock_prep_pull_batch_sheet', {
    id: randomUUID(), tenant_id: org, sheet_id: sheet.sheetId, project_no: sheet.projectNo, history_status: 'pending', label_locale: 'en',
    first_pull_batch_rule: 'material', label_format: 'ordinal_date',
  })
}

async function build(fx: MultiOrgFixture): Promise<World> {
  const plugin: any = fx.pluginContext('plugin-integration-core')
  const a = fx.orgs.a
  // The deployment table: a sheet of `a` that the plugin owns.
  await asOrg(a, () => plugin.api.multitable.provisioning.ensureObject({
    projectId: `${a}:integration-core`,
    descriptor: { id: SHARED_OBJECT, name: 'h10p shared', fields: ['projectNo', 'idempotencyKey'].map(id => ({ id, name: id, type: 'string' })) },
  }))

  const made = {} as Record<'a' | 'b', OrgWorld>
  const archives = {} as Record<'a' | 'b', Archive>
  for (const set of ['a', 'b'] as const) {
    const org = set === 'a' ? fx.orgs.a : fx.orgs.b
    const admin: ActorKey = set === 'a' ? 'aAdmin' : 'bAdmin'
    const marker = fx.objects[set].marker

    await send(fx, admin, 'POST', `${ROOT}/mvp/ensure`, {})
    await send(fx, admin, 'POST', `${ROOT}/mvp/options/sync`, {})
    const batches = await archive(fx, admin, marker, BUSINESS_PROJECT, N.shared)
    archives[set] = { ...batches, line: await prepLine(fx, org, marker, batches.batch2) }

    const numbers = [
      // Created first: the census lists registrations in the order they were made.
      N.shared, set === 'a' ? N.aOnly : N.bOnly, ...(set === 'a' ? [N.moverOnly] : []),
      N.archive, N.restore, N.rules, N.plan, N.repair, N.hold, N.done, N.exec, N.del,
    ]
    const sheets: Record<string, Sheet> = {}
    for (const number of numbers) sheets[number] = await makeProject(fx, org, number)
    const shared = sheets[N.shared]!
    await fillShared(fx, set, org, marker, shared)
    await retainBatch(fx, org, shared, batches.batch1, 1)
    await retainBatch(fx, org, shared, batches.batch2, 2)
    await fx.db.query(`UPDATE integration_stock_prep_project_target SET status = 'archived', archived_at = now(), archived_by = 'h10p'
      WHERE id = $1`, [sheets[N.restore]!.targetId])
    const only = sheets[set === 'a' ? N.aOnly : N.bOnly]!
    await addRow(fx, org, only, {
      idempotencyKey: `${marker}-only`, componentSourceId: 'X1', parentSourceId: '', active: true,
      componentCode: `${marker}-only`, componentName: `${marker}-only`, totalQuantity: 1,
    })
    await batchSettings(fx, org, shared)
    await batchSettings(fx, org, only)

    const handle = (component: string): string => hex('sha256', `${org}:${N.shared}:${component}`).slice(0, 24)
    const ids: Record<string, string> = {
      ...archives[set],
      ...await holds(fx, org, marker, sheets[N.hold]!),
      execDone: await finishedExecution(fx, org, marker, sheets[N.done]!),
      execOpen: await unfinishedExecution(fx, org, sheets[N.exec]!),
      ...await ledgers(fx, org, marker, sheets),
      twoCopy: handle('TC'), remnant: handle('RM'),
      onlyNumber: only.projectNo, onlyTarget: only.targetId, onlySheet: only.sheetId,
      boardNumber: N.shared, shownSheet: shared.sheetId, shownObject: shared.objectId,
      sharedTarget: shared.targetId, sharedSheet: shared.sheetId,
      archiveTarget: sheets[N.archive]!.targetId, restoreTarget: sheets[N.restore]!.targetId,
      rulesTarget: sheets[N.rules]!.targetId, planTarget: sheets[N.plan]!.targetId,
    }
    made[set] = { org, marker, sheets, ids }
  }

  // What the person to be moved sees while still in `a` and nobody of `b` may see afterwards: a project of its own in
  // the archive and in the registry, under a number only `a` has. Everything else of `a` is theirs to see too.
  const mine = made.a.sheets[N.moverOnly]!
  await archive(fx, 'aAdmin', fx.objects.mover.marker, `${BUSINESS_PROJECT}-m`, N.moverOnly)
  const mover: OrgWorld = {
    org: a,
    marker: fx.objects.mover.marker,
    sheets: made.a.sheets,
    ids: {
      ...made.a.ids, onlyNumber: mine.projectNo, onlyTarget: mine.targetId, onlySheet: mine.sheetId,
      boardNumber: mine.projectNo, shownSheet: mine.sheetId, shownObject: mine.objectId,
    },
  }

  // The list brings the counts of edited sheets up to date behind the answer: once before anything is compared.
  for (const actor of ['aMember', 'bMember', 'moved'] as const) await send(fx, actor, 'GET', `${ROOT}/project-targets`)
  await new Promise(resolve => setTimeout(resolve, 2_000))
  return { a: made.a, b: made.b, mover }
}
