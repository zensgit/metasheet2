/**
 * MO-H10-P: object cases of the stock preparation rows (MX-40) that need `a` to hold what `b` does not (the readiness
 * reports and the pack ledger), and of the project-sheet settings, where both hold their own.
 */
import { createHash } from 'node:crypto'
import type { MultiOrgFixture, ObjectSet, OrgKey } from '../../helpers/multi-org-fixture'
import type { ObjectCases, ObjectRead } from './runner'
import {
  ADMINS_ONLY, MAIN, PACK_ID, SANDBOX_OBJECT, at, byColumn, ensureCanonical, ensureLedger, ensureMvp,
  keyOf, lib, notTheirs, onObject, onOwnOrg, once, pluginOf, projectOf, replyData, sheetOf, uuid,
} from './h10p-prep-world'

/** The tables and the pack ledger row that only `a` has. */
async function seedProvisioned(fx: MultiOrgFixture): Promise<Record<string, string>> {
  await ensureCanonical(fx, 'a')
  await ensureMvp(fx, 'a')
  await ensureLedger(fx, 'a')
  await lib('stock-preparation-target-provisioning').ensureStockPreparationSandboxTarget({
    context: pluginOf(fx), projectId: projectOf(fx, 'a'), permission: 'admin', objectId: SANDBOX_OBJECT,
  })
  await fx.db.query(`INSERT INTO integration_stock_prep_pack_installs (id, tenant_id, project_id, object_id, pack_id, pack_version, mode, status)
    VALUES ($1, $2, $3, $4, $5, '1', 'install', 'installed')`, [uuid(), fx.orgs.a, projectOf(fx, 'a'), MAIN(), PACK_ID])
  return {
    mainSheet: await sheetOf(fx, 'a', MAIN()),
    sandboxSheet: await sheetOf(fx, 'a', SANDBOX_OBJECT),
  }
}

/** One organization's pull-batch default, shared rule plan and registered project sheet. */
async function seedSettings(fx: MultiOrgFixture, key: OrgKey): Promise<Record<string, string>> {
  const org = fx.orgs[key]
  const marker = fx.objects[key].marker
  const ids: Record<string, string> = {
    org, projectNo: `P-${uuid()}`, planId: `srp_${uuid()}`, planName: `${marker}-plan`, targetId: uuid(),
    settingsVersion: key === 'a' ? '3' : '7',
  }
  await fx.db.query(`INSERT INTO integration_stock_prep_pull_batch_settings
      (tenant_id, first_pull_batch_rule, label_format, landing_mode, band_placement, version)
    VALUES ($1, 'material', 'ordinal_date', 'promote_prep_fill', 'left', $2)`, [org, Number(ids.settingsVersion)])
  const plan = { preset: 'custom', name: ids.planName, overrides: {} }
  await fx.db.query(`INSERT INTO integration_stock_prep_rule_plan (id, tenant_id, name_key, plan, version, status)
    VALUES ($1, $2, $3, $4::jsonb, 1, 'active')`, [ids.planId, org, ids.planName!.toLowerCase(), JSON.stringify(plan)])
  // The registry shows a project only with a sheet of its own organization.
  const digest = createHash('sha256').update(org).digest('hex').slice(0, 8)
  const made = await pluginOf(fx).api.multitable.provisioning.ensureObject({
    projectId: projectOf(fx, key),
    descriptor: { id: `h10p_registered_${digest}`, name: 'registered', fields: [{ id: 'code', name: 'code', type: 'string' }] },
  })
  await fx.db.query(`INSERT INTO integration_stock_prep_project_target (id, tenant_id, project_no, sheet_id, object_id)
    VALUES ($1, $2, $3, $4, $5)`, [ids.targetId, org, ids.projectNo, made.sheet.id, `h10p_registered_${digest}`])
  return ids
}

const provisioned = (fx: MultiOrgFixture): Promise<Record<string, string>> => once(fx, 'provisioned', () => seedProvisioned(fx))
const settingsOf = (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> =>
  once(fx, `settings ${keyOf(set)}`, () => seedSettings(fx, keyOf(set)))

const value = async (fx: MultiOrgFixture, sql: string, params: unknown[]): Promise<number> =>
  Number(Object.values((await fx.db.query(sql, params)).rows[0] ?? {})[0] ?? 0)

/** `a` is provisioned and `b` is not: the report that says "there it is" is `a`'s. */
const ofProvisioned = (path: string, shows: NonNullable<ObjectRead['shows']>): ObjectRead => ({
  objects: fx => provisioned(fx),
  url: at(path),
  shows,
  leaks: ['b', 'injected'],
  actors: { b: 'bAdmin', injected: 'bAdmin' },
})
/** Each organization is answered with its own. */
const ofSettings = (path: string, shows: NonNullable<ObjectRead['shows']>, extra: Partial<ObjectRead> = {}): ObjectRead => ({
  objects: settingsOf, url: at(path), shows, ...extra,
})

export const PREP_SHEET_CASES: ObjectCases = {
  reads: {
    'GET /api/integration/stock-preparation/target/readiness': ofProvisioned('/target/readiness',
      (reply, objects) => replyData(reply)?.targetBinding?.sheetId === objects.ids.mainSheet),
    'GET /api/integration/stock-preparation/sandbox-target/readiness': ofProvisioned(
      `/sandbox-target/readiness?objectId=${SANDBOX_OBJECT}`,
      (reply, objects) => replyData(reply)?.targetBinding?.sheetId === objects.ids.sandboxSheet),
    'GET /api/integration/stock-preparation/mvp/readiness': ofProvisioned('/mvp/readiness',
      reply => replyData(reply)?.ready === true),
    // The operator read tier: asked by `b`'s member and by the moved person too.
    'GET /api/integration/stock-preparation/confirmation-decisions/readiness': {
      objects: fx => provisioned(fx),
      url: at('/confirmation-decisions/readiness'),
      shows: reply => replyData(reply)?.ready === true,
      leaks: ['b', 'injected', 'moved'],
    },
    'GET /api/integration/stock-preparation/customer-packs/installs': ofProvisioned('/customer-packs/installs',
      reply => (replyData(reply)?.installs ?? []).some((entry: { packId?: string }) => entry.packId === PACK_ID)),
    'GET /api/integration/stock-preparation/pull-batch/settings': ofSettings('/pull-batch/settings',
      (reply, objects) => replyData(reply)?.tenant?.version === Number(objects.ids.settingsVersion)
        && reply.text.includes(objects.ids.projectNo!), ADMINS_ONLY),
    'GET /api/integration/stock-preparation/material-change-rules/plans': ofSettings('/material-change-rules/plans',
      (reply, objects) => reply.text.includes(objects.ids.planId!)),
    'GET /api/integration/stock-preparation/material-change-rules/usage': ofSettings('/material-change-rules/usage',
      (reply, objects) => reply.text.includes(objects.ids.targetId!)),
  },
  writes: {
    // Names nothing of anybody's. `b`'s administrator sends the version `a` is at: `a`'s default must not move.
    'POST /api/integration/stock-preparation/pull-batch/settings': onOwnOrg({
      objects: settingsOf,
      url: at('/pull-batch/settings'),
      state: byColumn('integration_stock_prep_pull_batch_settings', 'tenant_id', 'org'),
      body: async (fx, _set, objects) => ({
        expectedVersion: await value(fx, 'SELECT version FROM integration_stock_prep_pull_batch_settings WHERE tenant_id = $1', [objects.ids.org]),
        labelFormat: 'ordinal',
      }),
      shows: (rows, sent) => rows.some(row => row.label_format === sent.labelFormat),
    }),
    'POST /api/integration/stock-preparation/material-change-rules/plans': onObject({
      objects: settingsOf,
      url: at('/material-change-rules/plans'),
      state: byColumn('integration_stock_prep_rule_plan', 'id', 'planId'),
      body: async (fx, _set, objects) => ({
        planId: objects.ids.planId,
        expectedVersion: await value(fx, 'SELECT version FROM integration_stock_prep_rule_plan WHERE id = $1', [objects.ids.planId]),
        status: 'active',
        plan: { preset: 'std', name: objects.ids.planName, overrides: {} },
      }),
      // Another tenant's plan is absent. The closed query and body refuse a named `orgId` before looking at any plan.
      refusedAs: reply => (reply.status === 409 && reply.code === 'STOCK_PREP_RULE_PLAN_ABSENT')
        || (reply.status === 400 && reply.code === 'STOCK_PREP_RULE_PLAN_REQUEST_INVALID') || notTheirs(reply),
      shows: rows => rows.some(row => row.plan?.preset === 'std'),
    }),
  },
}
