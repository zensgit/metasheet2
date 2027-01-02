/**
 * MO-H10-P: object cases of the stock preparation rows (MX-40) over the managed tables and stores, both organizations
 * holding their own. What a request names or is answered with is a real object of the other one.
 *
 * Most routes carry no organization but the session's: their proof is that the caller gets their own rows, or "not
 * found" for the other one's ids, while the owner gets the object and the owner's write moves it.
 */
import { randomBytes } from 'node:crypto'
import type { ActorKey, MultiOrgFixture, ObjectSet, OrgKey } from '../../helpers/multi-org-fixture'
import { together } from '../entry-points/state'
import type { ObjectCases, ObjectRead } from './runner'
import {
  ADMINS_ONLY, BRIDGE_KIND, LEDGER, MAIN, MVP, ROOT, at, byColumn, ensureCanonical, ensureLedger, ensureMvp, fieldsOf,
  insert, insertSystem, keyOf, notTheirs, onObject, onOwnOrg, oneRecord, once, replyData, sheetOf, tableRows, uuid,
} from './h10p-prep-world'

/** The handoff chain the test file gives the server: bound to `a`, its handlers filled in once the accounts exist. */
export interface HandoffChain { steps: Array<{ key: string; handlerUserIds: string[] }> }

const now = (): string => new Date().toISOString()

async function seed(fx: MultiOrgFixture, key: OrgKey): Promise<Record<string, string>> {
  const org = fx.orgs[key]
  const marker = fx.objects[key].marker
  const own = key === 'a'
  await ensureMvp(fx, key)
  await ensureLedger(fx, key)
  if (own) await ensureCanonical(fx, key)

  const ids: Record<string, string> = { org, biz: uuid(), batch: `batch-${uuid()}`, drawing: `DRW-${uuid()}` }
  for (const [name, objectId] of [
    ['batchSheet', MVP.batch], ['mappingSheet', MVP.mapping], ['materialSheet', MVP.material],
    ['prepSheet', MVP.prep], ['runSheet', MVP.run],
  ] as const) ids[name] = await sheetOf(fx, key, objectId)
  ids.mappingActiveField = (await fieldsOf(fx, key, MVP.mapping, ['isActive'])).isActive!
  ids.mappingStatusField = (await fieldsOf(fx, key, MVP.mapping, ['matchStatus'])).matchStatus!
  const ruleFields = await fieldsOf(fx, key, MVP.rule, ['isActive', 'confirmedBy'])
  ids.ruleActiveField = ruleFields.isActive!
  ids.ruleStampField = ruleFields.confirmedBy!
  ids.exceptionStatusField = (await fieldsOf(fx, key, MVP.exception, ['status'])).status!
  ids.decisionStatusField = (await fieldsOf(fx, key, LEDGER(), ['status'])).status!

  // One finished snapshot of the business project, with the material its one line matches by code.
  const syncRunId = `run-${uuid()}`
  await insert(fx, key, MVP.batch, { snapshotBatchId: ids.batch, projectId: ids.biz, snapshotVersion: 1, syncRunId, snapshotStatus: 'draft' })
  await insert(fx, key, MVP.line, {
    snapshotLineId: uuid(), snapshotBatchId: ids.batch, childDrawingNo: ids.drawing, pathKey: 'root/1', designQty: 2, designUnit: 'pcs', lineStatus: 'active',
  })
  await insert(fx, key, MVP.run, { runId: syncRunId, runType: 'plm_sync', status: 'succeeded', startedAt: now() })
  await insert(fx, key, MVP.material, {
    erpMaterialId: uuid(), erpMaterialCode: ids.drawing, erpMaterialInternalId: uuid(), materialStatus: 'active',
  })

  // `a` holds two mappings and two rules, `b` one of each: the counts alone tell whose summary was answered.
  const mapping = async (matchStatus: string): Promise<[id: string, record: string]> => {
    const mappingId = uuid()
    return [mappingId, await insert(fx, key, MVP.mapping, {
      mappingId, plmDrawingNo: `M-${uuid()}`, erpMaterialCode: 'ERP-1', erpMaterialInternalId: '1', versionPolicy: 'drawing_only',
      matchStatus, matchMethod: 'name_spec_candidate', isActive: true,
    })]
  }
  ;[ids.mappingPending, ids.mappingPendingRec] = await mapping('pending_confirm')
  ;[ids.mappingRetire, ids.mappingRetireRec] = own ? await mapping('matched') : [ids.mappingPending, ids.mappingPendingRec]
  ids.mappingCount = own ? '2' : '1'

  const rule = async (): Promise<[id: string, record: string]> => {
    const conversionRuleId = uuid()
    return [conversionRuleId, await insert(fx, key, MVP.rule, {
      conversionRuleId, plmUnit: 'pcs', erpIssueUnit: 'box', conversionFactor: 10, scopeType: 'generic', source: 'manual',
      roundingRule: 'none', requiresConfirmation: true, isActive: true,
    })]
  }
  ;[ids.ruleConfirm, ids.ruleConfirmRec] = await rule()
  ;[ids.ruleRetire, ids.ruleRetireRec] = own ? await rule() : [ids.ruleConfirm, ids.ruleConfirmRec]
  ids.ruleCount = own ? '2' : '1'

  for (const name of ['excResolve', 'excBulk']) {
    ids[name] = uuid()
    ids[`${name}Rec`] = await insert(fx, key, MVP.exception, {
      exceptionId: ids[name], projectId: ids.biz, exceptionType: 'missing_mapping', severity: 'blocking', status: 'open',
    })
  }

  Object.assign(ids, { decisionProject: `P-${uuid()}`, decisionId: uuid(), fingerprint: `fp-${uuid()}`, value: `${marker}-value` })
  ids.decisionRec = await insert(fx, key, LEDGER(), {
    decisionId: ids.decisionId, stableDecisionKey: uuid(), projectNo: ids.decisionProject, rowIdentity: uuid(),
    conflictType: 'duplicate_expanded_key', inputFingerprint: ids.fingerprint, status: 'pending', openedAt: now(), resolvedValue: ids.value,
  })

  ids.auditSubject = `${marker}-${uuid()}`
  await fx.db.query(`INSERT INTO integration_stock_prep_audit (id, tenant_id, project_id, action, subject_id, actor)
    VALUES ($1, $2, $3, 'mapping_confirm', $4, $5)`,
  [uuid(), org, ids.biz, ids.auditSubject, fx.users[own ? 'aAdmin' : 'bAdmin']])

  ids.system = uuid()
  await insertSystem(fx, key, ids.system)
  ids.system2 = own ? uuid() : ids.system
  if (own) await insertSystem(fx, key, ids.system2)
  await fx.db.query(`INSERT INTO integration_stock_prep_source_binding (id, tenant_id, action_id, external_system_id)
    VALUES ($1, $2, 'plm.stock-preparation.pull-bom.v1', $3)`, [uuid(), org, ids.system])

  // Only `a` has a deployment target and a handoff chain: `b` has nothing there to be answered with.
  ids.ownsTarget = own ? 'yes' : 'no'
  ids.handoffProject = `P-${uuid()}`
  ids.advanceProject = `P-${uuid()}`
  if (own) await seedTargetSheet(fx, ids, marker)

  ids.roleId = `stock-prep_c_${randomBytes(4).toString('hex')}`
  await fx.db.query('INSERT INTO roles (id, name) VALUES ($1, $2)', [ids.roleId, `${marker}-role`])
  await fx.db.query('INSERT INTO role_home_org (role_id, org_id) VALUES ($1, $2)', [ids.roleId, org])
  return ids
}

/** What lives on the deployment's own target sheet: the handoff's project, and the two rows a carry joins. */
async function seedTargetSheet(fx: MultiOrgFixture, ids: Record<string, string>, marker: string): Promise<void> {
  await fx.db.query('INSERT INTO integration_stock_prep_handoff (id, tenant_id, project_no, step_index) VALUES ($1, $2, $3, 1)',
    [uuid(), ids.org, ids.handoffProject])
  await insert(fx, 'a', MAIN(), { projectNo: ids.advanceProject, idempotencyKey: uuid(), componentSourceId: uuid(), active: true })

  const projectNo = `P-${uuid()}`
  ids.component = uuid()
  const keyFor = (path: string): string =>
    JSON.stringify({ projectNo, componentSourceId: ids.component, parentSourceId: null, path: [path] })
  ids.carryTargetKey = keyFor(uuid())
  ids.carrySourceKey = keyFor(uuid())
  ids.carryNote = `${marker}-note`
  ids.carryRec = await insert(fx, 'a', MAIN(), {
    projectNo, idempotencyKey: ids.carryTargetKey, componentSourceId: ids.component, active: true,
  })
  await insert(fx, 'a', MAIN(), {
    projectNo, idempotencyKey: ids.carrySourceKey, componentSourceId: ids.component, active: false, notes: ids.carryNote,
  })
}

/** The approved read configurations of `a`, saved and approved by its own administrator through the product. */
async function readConfigs(fx: MultiOrgFixture, system: string): Promise<Record<string, string>> {
  const made = async (object: string, fieldMap: Array<{ source: string; target: string }>): Promise<string> => {
    const saved = await fx.call('aAdmin', 'POST', '/api/integration/read-source-configs', {
      body: {
        config: {
          version: 1, systemId: system, requiredKind: BRIDGE_KIND, object, mode: 'list_page', readPath: `/query/${object}`,
          readMethod: 'POST', operations: ['read'], containerPaths: ['records'], fieldMap,
        },
      },
    })
    const id = saved.data?.data?.id
    if (typeof id !== 'string') throw new Error(`saving the ${object} config: ${saved.status} ${saved.text.slice(0, 400)}`)
    const approved = await fx.call('aAdmin', 'POST', `/api/integration/read-source-configs/${id}/approve`, { body: {} })
    if (approved.status !== 200) throw new Error(`approving the ${object} config: ${approved.status} ${approved.text.slice(0, 400)}`)
    return id
  }
  return {
    erpConfig: await made('materials', [
      { source: 'FItemID', target: 'erpMaterialInternalId' }, { source: 'FNumber', target: 'erpMaterialCode' },
      { source: 'FName', target: 'erpMaterialName' },
    ]),
    plmConfig: await made('bom', [{ source: 'pathKey', target: 'pathKey' }, { source: 'childDrawingNo', target: 'childDrawingNo' }]),
  }
}

export function prepCases(chain: HandoffChain): ObjectCases {
  const world = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> => {
    // Read from here once, on the first hand-over request: everybody who may try is a handler, so only the organization is left.
    for (const step of chain.steps) step.handlerUserIds.splice(0, step.handlerUserIds.length,
      ...(['aAdmin', 'bAdmin', 'bMember', 'moved'] as const satisfies readonly ActorKey[]).map(actor => fx.users[actor]))
    const key = keyOf(set)
    return once(fx, `prep ${key}`, async () => {
      const ids = await seed(fx, key)
      return key === 'a' ? { ...ids, ...await readConfigs(fx, ids.system!) } : ids
    })
  }

  /** A read named by what stands in its query; `shown` picks what only the owner's answer holds. */
  const read = (
    path: string, query: ((ids: Readonly<Record<string, string>>) => string) | null,
    shows: ObjectRead['shows'], extra: Partial<ObjectRead> = {},
  ): ObjectRead => ({
    objects: world,
    url: (_fx, _set, objects) => ({ url: `${ROOT}${path}${query ? `?${query(objects.ids)}` : ''}`, byId: query !== null }),
    shows,
    ...extra,
  })
  const carries = (name: string): NonNullable<ObjectRead['shows']> => (reply, objects) => reply.text.includes(objects.ids[name]!)
  const ofProject = (ids: Readonly<Record<string, string>>): string => `projectId=${ids.biz}`

  return {
    reads: {
      'GET /api/integration/stock-preparation/audit': read('/audit', ofProject, carries('auditSubject'), ADMINS_ONLY),
      'GET /api/integration/stock-preparation/confirmation-decisions': read(
        '/confirmation-decisions', ids => `projectNo=${ids.decisionProject}`, carries('decisionId')),
      'GET /api/integration/stock-preparation/confirmation-decisions/value-entry': read(
        '/confirmation-decisions/value-entry', ids => `decisionId=${ids.decisionId}`,
        (reply, objects) => replyData(reply)?.valueEntry?.resolvedValue === objects.ids.value),
      'GET /api/integration/stock-preparation/exceptions': read('/exceptions', ofProject, carries('excResolve'), ADMINS_ONLY),
      'GET /api/integration/stock-preparation/material-mappings/candidates': read(
        '/material-mappings/candidates', ofProject, carries('mappingPending'), ADMINS_ONLY),
      'GET /api/integration/stock-preparation/material-mappings/summary': read(
        '/material-mappings/summary', ofProject,
        (reply, objects) => replyData(reply)?.totalMappingCount === Number(objects.ids.mappingCount), ADMINS_ONLY),
      'GET /api/integration/stock-preparation/unit-conversions/candidates': read(
        '/unit-conversions/candidates', ofProject, carries('batch'), ADMINS_ONLY),
      'GET /api/integration/stock-preparation/unit-conversions/summary': read(
        '/unit-conversions/summary', ofProject,
        (reply, objects) => replyData(reply)?.totalRuleCount === Number(objects.ids.ruleCount), ADMINS_ONLY),
      // The chain is `a`'s: `b` has no turn of its own to be asked about, so no `admin` angle.
      'GET /api/integration/stock-preparation/handoff': read(
        '/handoff', ids => `projectNo=${ids.handoffProject}`,
        (reply) => replyData(reply)?.configured === true && replyData(reply)?.stepIndex === 1, { leaks: ['b', 'injected', 'moved'] }),
      // The deployment's target sheet is `a`'s: the same report says so to `a` and refuses the carry to `b`.
      'GET /api/integration/stock-preparation/preflight': read('/preflight', null, (reply, objects) => {
        const binding = replyData(reply)?.checks?.carryTargetBinding
        return binding?.configured === true && (binding.carryWouldRefuseWith === null) === (objects.ids.ownsTarget === 'yes')
      }),
      'GET /api/integration/stock-preparation/source-binding': read('/source-binding', null, carries('system'), ADMINS_ONLY),
      'GET /api/integration/stock-preparation/source-preflight': read(
        '/source-preflight', ids => `externalSystemId=${ids.system}`, carries('system')),
      'GET /api/integration/stock-preparation/members': read('/members', null, carries('roleId'), ADMINS_ONLY),
    },
    writes: {
      // `b`'s administrator submits `a`'s real decision: the deployment's sheet is not theirs, and `a`'s row stays.
      'POST /api/integration/stock-preparation/carry/confirm': onObject({
        leaks: ['b'], objects: world,
        url: at('/carry/confirm'),
        state: oneRecord('carryRec'),
        body: (_fx, _set, objects) => ({
          projectId: objects.ids.biz,
          decision: {
            decision: 'carry_via_confirm', idempotencyKey: objects.ids.carryTargetKey, sourceIdempotencyKey: objects.ids.carrySourceKey,
            componentSourceId: objects.ids.component, carryFields: ['notes'], writeVia: 'k2_confirm', requiresConfirm: true,
          },
        }),
        refusedAs: reply => (reply.status === 409 && reply.code === 'CONFIRM_CARRY_TARGET_TENANT_MISMATCH') || notTheirs(reply),
        shows: (rows, _sent, _fx, objects) => rows.some(row => Object.values(row.data).includes(objects.ids.carryNote)),
      }),
      'POST /api/integration/stock-preparation/confirmation-decisions/confirm': onObject({
        // The operator tier: members may confirm, so the other organization's member and the moved person are asked too.
        actors: {}, leaks: ['b', 'admin', 'moved'], objects: world,
        url: at('/confirmation-decisions/confirm'),
        state: oneRecord('decisionRec'),
        body: (_fx, _set, objects) => ({
          decisionId: objects.ids.decisionId, inputFingerprint: objects.ids.fingerprint, resolutionAction: 'manual_hold',
        }),
        shows: (rows, _sent, _fx, objects) => rows.some(row => row.data[objects.ids.decisionStatusField!] === 'confirmed'),
      }),
      'POST /api/integration/stock-preparation/exceptions/resolve': onObject({
        objects: world, url: at('/exceptions/resolve'), state: oneRecord('excResolveRec'),
        body: (_fx, _set, objects) => ({ projectId: objects.ids.biz, exceptionId: objects.ids.excResolve, resolutionAction: 'manual_hold' }),
        shows: (rows, _sent, _fx, objects) => rows.some(row => row.data[objects.ids.exceptionStatusField!] === 'resolved'),
      }),
      'POST /api/integration/stock-preparation/exceptions/bulk-resolve': onObject({
        objects: world, url: at('/exceptions/bulk-resolve'), state: oneRecord('excBulkRec'),
        body: (_fx, _set, objects) => ({ projectId: objects.ids.biz, exceptionIds: [objects.ids.excBulk], resolutionAction: 'manual_hold' }),
        shows: (rows, _sent, _fx, objects) => rows.some(row => row.data[objects.ids.exceptionStatusField!] === 'resolved'),
      }),
      'POST /api/integration/stock-preparation/generation/run': onObject({
        objects: world, url: at('/generation/run'), state: together(tableRows('prepSheet'), tableRows('runSheet')),
        body: (_fx, _set, objects) => ({ projectId: objects.ids.biz, snapshotBatchId: objects.ids.batch }),
        shows: rows => rows.some(row => Object.values(row.data).includes('prep_generate')),
      }),
      'POST /api/integration/stock-preparation/handoff/advance': onObject({
        actors: {}, leaks: ['b', 'admin', 'moved'], objects: world,
        url: at('/handoff/advance'),
        state: byColumn('integration_stock_prep_handoff', 'project_no', 'advanceProject'),
        // The registration the project's own organization is shown; `b`, which has no chain, is shown none.
        body: async (fx, set, objects) => {
          const shown = await fx.call(set === 'b' ? 'bMember' : 'aMember', 'GET',
            `/api/integration/stock-preparation/handoff?projectNo=${objects.ids.advanceProject}`)
          return {
            projectNo: objects.ids.advanceProject, fromStepKey: 'prep_entry',
            expectedTargetId: shown.data?.data?.expectedTargetId || 'h10p-no-registration',
          }
        },
        // Another organization has no chain here; `a`'s administrator naming `b`'s project has no registration of it.
        refusedAs: reply => (reply.status === 501 && reply.code === 'STOCK_PREPARATION_HANDOFF_NOT_CONFIGURED')
          || reply.code === 'STOCK_PREPARATION_PROJECT_RELOAD_REQUIRED' || notTheirs(reply),
        shows: rows => rows.some(row => row.step_index === 1),
      }),
      'POST /api/integration/stock-preparation/material-mappings/candidates/sync': onObject({
        objects: world, url: at('/material-mappings/candidates/sync'), state: tableRows('mappingSheet'),
        body: (_fx, _set, objects) => ({ projectId: objects.ids.biz, snapshotBatchId: objects.ids.batch, defaultVersionPolicy: 'drawing_only' }),
        shows: (rows, _sent, _fx, objects) => rows.some(row => Object.values(row.data).includes(objects.ids.drawing)),
      }),
      'POST /api/integration/stock-preparation/material-mappings/confirm': onObject({
        objects: world, url: at('/material-mappings/confirm'), state: oneRecord('mappingPendingRec'),
        body: (_fx, _set, objects) => ({ projectId: objects.ids.biz, mappingId: objects.ids.mappingPending }),
        shows: (rows, _sent, _fx, objects) => rows.some(row => row.data[objects.ids.mappingStatusField!] === 'matched'),
      }),
      'POST /api/integration/stock-preparation/material-mappings/retire': onObject({
        objects: world, url: at('/material-mappings/retire'), state: oneRecord('mappingRetireRec'),
        body: (_fx, _set, objects) => ({ projectId: objects.ids.biz, mappingId: objects.ids.mappingRetire }),
        shows: (rows, _sent, _fx, objects) => rows.some(row => row.data[objects.ids.mappingActiveField!] === false),
      }),
      'POST /api/integration/stock-preparation/unit-conversions/confirm': onObject({
        objects: world, url: at('/unit-conversions/confirm'), state: oneRecord('ruleConfirmRec'),
        body: (_fx, _set, objects) => ({ projectId: objects.ids.biz, conversionRuleId: objects.ids.ruleConfirm }),
        shows: (rows, _sent, _fx, objects) => rows.some(row => Boolean(row.data[objects.ids.ruleStampField!])),
      }),
      'POST /api/integration/stock-preparation/unit-conversions/retire': onObject({
        objects: world, url: at('/unit-conversions/retire'), state: oneRecord('ruleRetireRec'),
        body: (_fx, _set, objects) => ({ projectId: objects.ids.biz, conversionRuleId: objects.ids.ruleRetire }),
        shows: (rows, _sent, _fx, objects) => rows.some(row => row.data[objects.ids.ruleActiveField!] === false),
      }),
      // These two name nothing of anybody's: what has to hold is that `a`'s tables do not move for `b`'s request.
      'POST /api/integration/stock-preparation/mvp/erp-materials/sync': onOwnOrg({
        objects: world, url: at('/mvp/erp-materials/sync'), state: tableRows('materialSheet'),
        body: () => ({
          syncRunId: uuid(),
          erpMaterials: [{ erpMaterialId: uuid(), erpMaterialCode: `code-${uuid()}`, erpMaterialInternalId: uuid(), materialStatus: 'active' }],
        }),
        shows: (rows, sent) => rows.some(row => Object.values(row.data).includes(sent.erpMaterials[0].erpMaterialCode)),
      }),
      'POST /api/integration/stock-preparation/mvp/sync/persist': onOwnOrg({
        objects: world, url: at('/mvp/sync/persist'), state: tableRows('batchSheet'),
        body: () => ({
          projectId: uuid(), syncRunId: uuid(), snapshotBatchId: `batch-${uuid()}`, sourceProjectNo: `P-${uuid()}`,
          expansionResult: {
            rows: [{ componentSourceId: uuid(), componentCode: 'DRW-H10P-P', path: 'root/1', rawQuantity: 1, totalQuantity: 1, unit: 'pcs' }],
          },
        }),
        shows: (rows, sent) => rows.some(row => Object.values(row.data).includes(sent.snapshotBatchId)),
      }),
      // A read run stores nothing: the proof is that only `a` can run `a`'s approved configuration.
      'POST /api/integration/stock-preparation/mvp/source-runs/erp-materials': onObject({
        leaks: ['b'], objects: world, url: at('/mvp/source-runs/erp-materials'), state: tableRows('materialSheet'),
        body: (_fx, _set, objects) => ({ readSourceConfigId: objects.ids.erpConfig, syncRunId: uuid() }),
        answers: () => '"dry_run"',
      }),
      'POST /api/integration/stock-preparation/mvp/source-runs/plm-bom': onObject({
        leaks: ['b'], objects: world, url: at('/mvp/source-runs/plm-bom'), state: tableRows('batchSheet'),
        body: (_fx, _set, objects) => ({
          projectId: objects.ids.biz, sourceProjectNo: `P-${uuid()}`, readSourceConfigId: objects.ids.plmConfig, syncRunId: uuid(),
          snapshotBatchId: `batch-${uuid()}`, snapshotVersion: 1,
        }),
        answers: () => '"dry_run"',
      }),
      'POST /api/integration/stock-preparation/source-binding': onObject({
        objects: world, url: at('/source-binding'),
        state: byColumn('integration_stock_prep_source_binding', 'tenant_id', 'org'),
        body: (_fx, _set, objects) => ({ externalSystemId: objects.ids.system2 }),
        shows: (rows, sent) => rows.some(row => row.external_system_id === sent.externalSystemId),
      }),
    },
  }
}
