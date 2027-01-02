/**
 * Shared material rule plans (migration zzzz20261224100000) on real PostgreSQL: what the memory database of the
 * plugin suites cannot show. Constraints, waits between two connections, rollback, and the migration both ways.
 *
 * A CASES MODULE, not a test file: stock-preparation-p4-repair-once-realdb.test.ts registers it, and the project
 * deletion cases register `registerMaterialRulePlanDeletionCases` over their own fixture. Synthetic values only.
 */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import type { LoadedPlugin } from '../../src/core/plugin-loader'
import { db as kysely } from '../../src/db/db'
import { down, up } from '../../src/db/migrations/zzzz20261224100000_stock_prep_rule_plans'
import { MetaSheetServer } from '../../src/index'
import { poolManager } from '../../src/integration/db/connection-pool'
import type { PluginContext } from '../../src/types/plugin'
import type { ProjectDeleteTestStack } from './stock-preparation-project-delete-realdb.cases'

/* eslint-disable @typescript-eslint/no-explicit-any -- the plugin modules are untyped CommonJS */
const require = createRequire(import.meta.url)
const plugin = '../../../../plugins/plugin-integration-core/'
const lib = (name: string): any => require(`${plugin}lib/${name}.cjs`)
const { createDb } = lib('db')
const { createStockPreparationProjectTargetStore } = lib('stock-preparation-project-target-store')
const { createStockPreparationMaterialRulePlanStore } = lib('stock-preparation-material-rule-plan-store')
const { RULE_PLAN_LIMIT, planDigest } = lib('stock-preparation-material-rule-plans')
const { STOCK_PREP_ADMIN } = lib('stock-preparation-workbench-access')

const PLANS = 'integration_stock_prep_rule_plan'
const TARGETS = 'integration_stock_prep_project_target'
const NAME_INDEX = 'stock_prep_rule_plan_active_name'
const SWITCH = 'MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED'
const PLANS_PATH = '/api/integration/stock-preparation/material-change-rules/plans'
const APPLY_PATH = '/api/integration/stock-preparation/projects/:projectNo/target/material-change-rules/apply-plan'

type Plan = { preset: string; name: string; overrides: Record<string, string> }
const q = (statement: string, values: unknown[] = []) => poolManager.get().query(statement, values)
const planOf = (name: string, overrides: Record<string, string> = {}): Plan => ({ preset: 'custom', name, overrides })
const granted = async () => true
const nothing = async () => undefined
const newPlanId = () => 'srp_' + randomUUID()

const tenants = new Set<string>()
function newTenant() {
  const id = 'rule_plans_' + randomUUID().replaceAll('-', '')
  tenants.add(id)
  return id
}

// The foreign key has no delete action, so the links go before the plans.
async function clearPlans(tenantIds: string[]) {
  await q(`UPDATE ${TARGETS} SET material_rule_plan_id = NULL, material_rule_plan_version = NULL, material_rule_plan_digest = NULL
    WHERE tenant_id = ANY($1::text[]) AND material_rule_plan_id IS NOT NULL`, [tenantIds])
  await q(`DELETE FROM ${PLANS} WHERE tenant_id = ANY($1::text[])`, [tenantIds])
}

function createPlan(store: any, tenantId: string, plan: Plan) {
  return store.save({ tenantId, planId: null, expectedVersion: 0, status: 'active', plan, actorId: 'synthetic-admin',
    recheckAccess: granted, onSaved: nothing })
}
function editPlan(store: any, tenantId: string, item: { id: string; version: number }, plan: Plan) {
  return store.save({ tenantId, planId: item.id, expectedVersion: item.version, status: 'active', plan, actorId: 'synthetic-admin',
    recheckAccess: granted, onSaved: nothing })
}
function applyPlan(store: any, row: any, planId: string, expectedPlanVersion: number, onUpdated: (...args: any[]) => Promise<unknown> = nothing) {
  return store.applyMaterialRulePlan({ tenantId: row.tenant_id, projectNo: row.project_no, expectedTargetId: row.id,
    expectedVersion: row.material_change_rules_version, planId, expectedPlanVersion, replaceExisting: false, recheckAccess: granted, onUpdated })
}

const registrationOf = async (tenantId: string, projectNo: string) =>
  (await q(`SELECT * FROM ${TARGETS} WHERE tenant_id = $1 AND project_no = $2`, [tenantId, projectNo])).rows[0]
const plansOf = async (tenantId: string) =>
  (await q(`SELECT id, name_key, plan, version, status FROM ${PLANS} WHERE tenant_id = $1 ORDER BY id`, [tenantId])).rows
const linkOf = (row: any) => [row.material_rule_plan_id, row.material_rule_plan_version, row.material_rule_plan_digest]

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

/** Both outcomes as a value, so an operation still waiting on a lock is never an unhandled rejection. */
const settle = (pending: Promise<any>): Promise<{ value?: any; error?: any }> =>
  pending.then(value => ({ value }), error => ({ error }))

/** Resolves once exactly one connection waits for this one. */
async function waitsFor(pid: number) {
  await vi.waitFor(async () => {
    const waiting = await q('SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))', [pid])
    expect(waiting.rows).toHaveLength(1)
  }, { timeout: 5000 })
}

export function defineStockPreparationMaterialRulePlansRealDbCases() {
  describe.skipIf(!process.env.DATABASE_URL)('shared material rule plans on PostgreSQL', () => {
    let context: PluginContext
    let targets: any
    let plans: any
    const originalSwitch = process.env[SWITCH]

    beforeAll(() => {
      const loaded: LoadedPlugin = {
        manifest: { name: 'plugin-integration-core', version: 'rule-plans-realdb' },
        plugin: { activate: async () => {} }, path: 'synthetic-rule-plans', loadedAt: new Date(),
      }
      const server = new MetaSheetServer({ port: 0, pluginDirs: [] })
      context = (server as unknown as { createPluginContext(p: LoadedPlugin): PluginContext }).createPluginContext(loaded)
      const db = createDb({ database: context.api.database })
      targets = createStockPreparationProjectTargetStore({ db })
      plans = createStockPreparationMaterialRulePlanStore({ db })
    })

    afterAll(async () => {
      if (originalSwitch === undefined) delete process.env[SWITCH]
      else process.env[SWITCH] = originalSwitch
      if (!tenants.size) return
      await clearPlans([...tenants])
      await q(`DELETE FROM ${TARGETS} WHERE tenant_id = ANY($1::text[])`, [[...tenants]])
    })

    async function register(tenantId: string, projectNo: string) {
      await targets.create({ tenantId, projectNo, sheetId: 'sheet_' + randomUUID(), objectId: 'object_' + randomUUID(), createdBy: 'synthetic-admin' })
      return registrationOf(tenantId, projectNo)
    }

    /**
     * Both stores on the host's database, recording the statements of their transactions. With `pauseAfter`, a
     * transaction stops right after its first statement with that beginning and keeps its locks until `resume`.
     */
    function observedStores(pauseAfter?: string) {
      const statements: string[] = []
      const held = deferred<number>()
      const resume = deferred()
      const { database } = context.api
      const db = createDb({ database: {
        query: (statement: string, args?: unknown[]) => database.query(statement, args),
        transaction: (work: (tx: any) => Promise<unknown>) => database.transaction(async tx => work({
          ...tx,
          async query(statement: string, args?: unknown[]) {
            const rows = await tx.query(statement, args)
            statements.push(statement)
            if (pauseAfter && statement.startsWith(pauseAfter)) {
              const [backend] = await tx.query('SELECT pg_backend_pid() AS pid') as Array<{ pid: number }>
              held.resolve(Number(backend.pid))
              await resume.promise
            }
            return rows
          },
        })),
      } })
      return {
        statements, held: held.promise, resume: resume.resolve,
        targets: createStockPreparationProjectTargetStore({ db }),
        plans: createStockPreparationMaterialRulePlanStore({ db }),
      }
    }

    /** Runs `act` while `first` holds its locks, then lets it finish. A `first` that never stops fails the case. */
    async function whileHeld(gate: ReturnType<typeof observedStores>, first: Promise<any>, act: (pid: number) => Promise<void>) {
      try {
        await act(await Promise.race([gate.held, first.then(() => { throw new Error('the transaction was expected to stop') })]))
      } finally {
        gate.resume()
        await first.catch(() => undefined)
      }
      return first
    }

    function insertPlanRow(change: { tenant_id: string } & Record<string, unknown>) {
      const row = { id: newPlanId(), name_key: randomUUID(), plan: planOf('Synthetic'), version: 1, status: 'active', ...change }
      return q(`INSERT INTO ${PLANS} (id, tenant_id, name_key, plan, version, status) VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
        [row.id, row.tenant_id, row.name_key, JSON.stringify(row.plan), row.version, row.status])
    }

    test('the table refuses malformed plans, and one tenant cannot have two active plans of one name', async () => {
      const tenantId = newTenant()
      const shape = { code: '23514', constraint: 'stock_prep_rule_plan_shape' }
      for (const change of [
        { tenant_id: '  ' }, { name_key: '' }, { name_key: 'x'.repeat(65) }, { plan: [] }, { version: 0 }, { status: 'deleted' },
      ]) {
        await expect(insertPlanRow({ tenant_id: tenantId, ...change as Record<string, unknown> }), JSON.stringify(Object.keys(change))).rejects.toMatchObject(shape)
      }
      await insertPlanRow({ tenant_id: tenantId, name_key: 'x'.repeat(64) })

      const taken = { code: '23505', constraint: NAME_INDEX }
      const retired = newPlanId()
      await insertPlanRow({ tenant_id: tenantId, name_key: 'shared' })
      await expect(insertPlanRow({ tenant_id: tenantId, name_key: 'shared' })).rejects.toMatchObject(taken)
      await insertPlanRow({ tenant_id: tenantId, name_key: 'shared', status: 'retired' })
      await insertPlanRow({ id: retired, tenant_id: tenantId, name_key: 'shared', status: 'retired' })
      await expect(q(`UPDATE ${PLANS} SET status = 'active' WHERE id = $1`, [retired])).rejects.toMatchObject(taken)
      await insertPlanRow({ tenant_id: newTenant(), name_key: 'shared' })
    })

    test('a registration names a plan completely or not at all, only a plan of its own tenant, and keeps that plan from being deleted', async () => {
      const tenantId = newTenant()
      const own = newPlanId()
      const foreign = newPlanId()
      await insertPlanRow({ id: own, tenant_id: tenantId })
      await insertPlanRow({ id: foreign, tenant_id: newTenant() })
      const row = await register(tenantId, 'SYN-LINK')
      const digest = 'a'.repeat(64)
      const link = (planId: string | null, version: number | null, planDigestText: string | null) => q(
        `UPDATE ${TARGETS} SET material_rule_plan_id = $2, material_rule_plan_version = $3, material_rule_plan_digest = $4 WHERE id = $1`,
        [row.id, planId, version, planDigestText])
      const state = { code: '23514', constraint: 'stock_prep_material_rule_plan_state' }
      // A sheet without saved rules has nothing that could have been copied.
      await expect(link(own, 1, digest)).rejects.toMatchObject(state)
      await targets.updateMaterialChangeRules({ tenantId, projectNo: 'SYN-LINK', expectedTargetId: row.id, expectedVersion: 0,
        rules: { active: planOf('Own'), saved: [planOf('Own')] }, recheckAccess: granted, onUpdated: nothing })
      for (const [planId, version, text] of [
        [own, null, null], [null, 1, null], [null, null, digest], [own, 1, null], [own, null, digest], [null, 1, digest],
        [own, 0, digest], [own, 1, 'A'.repeat(64)], [own, 1, 'a'.repeat(63)],
      ] as Array<[string | null, number | null, string | null]>) {
        await expect(link(planId, version, text), JSON.stringify([planId !== null, version, text?.length])).rejects.toMatchObject(state)
      }
      const reference = { code: '23503', constraint: 'stock_prep_material_rule_plan_fk' }
      await expect(link(foreign, 1, digest)).rejects.toMatchObject(reference)
      await expect(link(newPlanId(), 1, digest)).rejects.toMatchObject(reference)
      await link(own, 1, digest)
      await expect(q(`DELETE FROM ${PLANS} WHERE id = $1`, [own])).rejects.toMatchObject(reference)
      expect(linkOf(await registrationOf(tenantId, 'SYN-LINK'))).toEqual([own, 1, digest])
    })

    test('two simultaneous creates of one name leave one plan, whether the lock or only the index separates them', async () => {
      const tenantId = newTenant()
      const gate = observedStores(`INSERT INTO "${PLANS}"`)
      let second!: ReturnType<typeof settle>
      const first = await whileHeld(gate, createPlan(gate.plans, tenantId, planOf('Shared')), async pid => {
        second = settle(createPlan(plans, tenantId, planOf('SHARED')))
        await waitsFor(pid)
      })
      expect(first.written).toBe(true)
      expect((await second).error).toMatchObject({ status: 409, code: 'STOCK_PREP_RULE_PLAN_NAME_TAKEN' })
      expect((await plansOf(tenantId)).map(row => [row.id, row.name_key])).toEqual([[first.item.id, 'shared']])

      // A writer that never took the lock. The store cannot see its row, so the index has to answer.
      let third!: ReturnType<typeof settle>
      const unseen = newPlanId()
      await poolManager.get().transaction(async tx => {
        await tx.query(`INSERT INTO ${PLANS} (id, tenant_id, name_key, plan) VALUES ($1, $2, 'unseen', $3::jsonb)`,
          [unseen, tenantId, JSON.stringify(planOf('Unseen'))])
        const pid = Number((await tx.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
        third = settle(createPlan(plans, tenantId, planOf('Unseen')))
        await waitsFor(pid)
      })
      expect((await third).error).toMatchObject({ status: 409, code: 'STOCK_PREP_RULE_PLAN_NAME_TAKEN' })
      expect((await plansOf(tenantId)).filter(row => row.name_key === 'unseen').map(row => row.id)).toEqual([unseen])
    })

    test('two simultaneous creates cannot both take the last place under the limit', async () => {
      const tenantId = newTenant()
      await q(`INSERT INTO ${PLANS} (id, tenant_id, name_key, plan, status)
        SELECT 'srp_' || gen_random_uuid(), $1, 'used-' || n, $2::jsonb, 'retired' FROM generate_series(1, $3::int) n`,
      [tenantId, JSON.stringify(planOf('Used')), RULE_PLAN_LIMIT - 1])
      const gate = observedStores(`INSERT INTO "${PLANS}"`)
      let second!: ReturnType<typeof settle>
      await whileHeld(gate, createPlan(gate.plans, tenantId, planOf('Last')), async pid => {
        second = settle(createPlan(plans, tenantId, planOf('Too many')))
        await waitsFor(pid)
      })
      expect((await second).error).toMatchObject({ status: 409, code: 'STOCK_PREP_RULE_PLAN_LIMIT' })
      expect(await plansOf(tenantId)).toHaveLength(RULE_PLAN_LIMIT)
    })

    test('an apply racing an edit copies the old plan or the new one, and records the version it copied', async () => {
      const tenantId = newTenant()
      const contents = [planOf('Racing', { spec_changed: 'must' }), planOf('Racing', { spec_changed: 'warn' }),
        planOf('Racing', { name_changed: 'log' }), planOf('Racing', { name_changed: 'warn' })]
      let { item } = await createPlan(plans, tenantId, contents[0])
      const expectCopy = async (projectNo: string, version: number) => {
        const row = await registrationOf(tenantId, projectNo)
        expect(row.material_change_rules).toEqual({ active: contents[version - 1], saved: [contents[version - 1]] })
        expect(linkOf(row)).toEqual([item.id, version, planDigest(contents[version - 1])])
      }

      // The edit holds the plan's row. An apply that saw the old version is refused, one that expects the new version copies it.
      for (const [projectNo, seen] of [['SYN-OLD', 0], ['SYN-NEW', 1]] as Array<[string, number]>) {
        const row = await register(tenantId, projectNo)
        const gate = observedStores(`UPDATE "${PLANS}"`)
        let applied!: ReturnType<typeof settle>
        const before = item.version
        const saved = await whileHeld(gate, editPlan(gate.plans, tenantId, item, contents[before]), async pid => {
          applied = settle(applyPlan(targets, row, item.id, before + seen))
          await waitsFor(pid)
        })
        item = saved.item
        if (seen) {
          expect((await applied).value).toMatchObject({ written: true, version: 1, origin: { planVersion: item.version, planState: 'same' } })
          await expectCopy(projectNo, item.version)
        } else {
          expect((await applied).error).toMatchObject({ status: 409, code: 'STOCK_PREP_RULE_PLAN_CONFLICT' })
          expect(await registrationOf(tenantId, projectNo)).toEqual(row)
        }
      }

      // The apply holds the plan's row. The edit waits, and the sheet keeps what it copied.
      const row = await register(tenantId, 'SYN-FIRST')
      const gate = observedStores(`SELECT * FROM "${PLANS}"`)
      const copied = item.version
      let edited!: ReturnType<typeof settle>
      await whileHeld(gate, applyPlan(gate.targets, row, item.id, copied), async pid => {
        edited = settle(editPlan(plans, tenantId, item, contents[copied]))
        await waitsFor(pid)
      })
      expect((await edited).value).toMatchObject({ written: true, item: { version: copied + 1 } })
      await expectCopy('SYN-FIRST', copied)
      const usage = await targets.listMaterialChangeRulesUsage({ tenantId })
      expect(usage.find((entry: any) => entry.projectNo === 'SYN-FIRST').origin)
        .toEqual({ planId: item.id, planVersion: copied, sheetChanged: false, planState: 'updated' })
    })

    test('of two applies on one sheet version, one is written and audited and the other conflicts', async () => {
      const tenantId = newTenant()
      const { item: one } = await createPlan(plans, tenantId, planOf('One'))
      const { item: two } = await createPlan(plans, tenantId, planOf('Two'))
      const row = await register(tenantId, 'SYN-TWICE')
      const audited: string[] = []
      const audit = async (_trx: unknown, event: { planId: string }) => { audited.push(event.planId) }
      const gate = observedStores(`UPDATE "${TARGETS}"`)
      let second!: ReturnType<typeof settle>
      await whileHeld(gate, applyPlan(gate.targets, row, one.id, 1, audit), async pid => {
        second = settle(applyPlan(targets, row, two.id, 1, audit))
        await waitsFor(pid)
      })
      expect((await second).error).toMatchObject({ status: 409, code: 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT' })
      const after = await registrationOf(tenantId, 'SYN-TWICE')
      expect([after.material_change_rules_version, after.material_change_rules.active.name, after.material_rule_plan_id]).toEqual([1, 'One', one.id])
      expect(audited).toEqual([one.id])
    })

    test('through the routes, a failed audit leaves neither a plan nor a copy, and a good one is on the same transaction', async () => {
      const tenantId = newTenant()
      const { call, baseServices } = require(plugin + '__tests__/support/stock-preparation-project-sheet-harness.cjs')
      const routes = new Map<string, unknown>()
      lib('http-routes').registerIntegrationRoutes({
        context: { ...context, api: { ...context.api, http: {
          addRoute: (method: string, path: string, handler: unknown) => routes.set(`${method.toUpperCase()} ${path}`, handler),
        } } },
        services: {
          ...baseServices({}), stockPreparationProjectTargetStore: targets, stockPreparationMaterialRulePlanStore: plans,
          stockPreparationAuditStore: lib('stock-preparation-audit-store').createStockPreparationAuditStore({ db: createDb({ database: context.api.database }) }),
          tenantPrincipalDirectory: { async verifyTenantMembership() { return { member: true } } },
        },
      })
      const user = { id: 'synthetic-admin', tenantId, permissions: [STOCK_PREP_ADMIN] }
      const row = await register(tenantId, 'SYN-AUDIT')
      process.env[SWITCH] = 'true'
      const create = () => call(routes, 'POST', PLANS_PATH, { user,
        body: { planId: null, expectedVersion: 0, status: 'active', plan: planOf('Private name') } })
      const apply = (planId: string) => call(routes, 'POST', APPLY_PATH, { user, params: { projectNo: 'SYN-AUDIT' },
        body: { expectedTargetId: row.id, expectedVersion: 0, planId, expectedPlanVersion: 1, replaceExisting: false } })

      // The trigger is limited to this tenant and one mode, so no other row of the shared table is affected.
      const failing = async (mode: string, act: () => Promise<any>) => {
        const fn = 'rule_plan_audit_fault_' + randomUUID().replaceAll('-', '')
        await q(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $body$
          BEGIN IF NEW.tenant_id = TG_ARGV[0] AND NEW.mode = TG_ARGV[1] THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END; $body$`)
        try {
          await q(`CREATE TRIGGER ${fn} BEFORE INSERT ON integration_stock_prep_audit FOR EACH ROW EXECUTE FUNCTION ${fn}('${tenantId}', '${mode}')`)
          const refused = await act()
          expect(refused.statusCode).toBe(500)
          expect(JSON.stringify(refused.body)).not.toContain('Private name')
        } finally {
          await q(`DROP TRIGGER IF EXISTS ${fn} ON integration_stock_prep_audit`)
          await q(`DROP FUNCTION ${fn}()`)
        }
      }
      await failing('material_rule_plan_created', create)
      expect(await plansOf(tenantId)).toEqual([])
      const created = await create()
      expect(created.statusCode, JSON.stringify(created.body)).toBe(200)
      const planId: string = created.body.data.item.id
      // Rules, history, version and the three link columns: the whole row is as it was.
      await failing('material_rule_plan_applied', () => apply(planId))
      expect(await registrationOf(tenantId, 'SYN-AUDIT')).toEqual(row)
      const applied = await apply(planId)
      expect(applied.statusCode, JSON.stringify(applied.body)).toBe(200)

      const audit = (await q(`SELECT action, mode, project_id, subject_id, detail FROM integration_stock_prep_audit
        WHERE tenant_id = $1 AND mode LIKE 'material_rule_plan_%' ORDER BY mode DESC`, [tenantId])).rows
      const claim = { tenantClaimVerified: false }
      expect(audit).toEqual([
        { action: 'project_fields_update', mode: 'material_rule_plan_created', project_id: null, subject_id: planId, detail: { version: 1, ...claim } },
        { action: 'project_fields_update', mode: 'material_rule_plan_applied', project_id: 'SYN-AUDIT', subject_id: row.sheet_id,
          detail: { targetId: row.id, version: 1, planId, planVersion: 1, replaced: false, ...claim } },
      ])
    })

    test('an ordinary save keeps the link under the same name and clears it in the same statement under another', async () => {
      const tenantId = newTenant()
      const { item } = await createPlan(plans, tenantId, planOf('Linked'))
      const row = await register(tenantId, 'SYN-SAVE')
      await applyPlan(targets, row, item.id, 1)
      const observed = observedStores()
      const save = (expectedVersion: number, active: Plan) => observed.targets.updateMaterialChangeRules({
        tenantId, projectNo: 'SYN-SAVE', expectedTargetId: row.id, expectedVersion, editorVersion: 2, rules: { active, saved: [active] },
        recheckAccess: granted, onUpdated: nothing })
      const writes = () => observed.statements.splice(0).filter(statement => /^(INSERT|UPDATE|DELETE)/.test(statement))

      await save(1, planOf('LINKED', { name_changed: 'log' }))
      expect(writes()).toHaveLength(1)
      const kept = await registrationOf(tenantId, 'SYN-SAVE')
      expect([kept.material_change_rules_version, ...linkOf(kept)]).toEqual([2, item.id, 1, planDigest(planOf('Linked'))])
      const usage = await targets.listMaterialChangeRulesUsage({ tenantId })
      expect(usage[0].origin).toEqual({ planId: item.id, planVersion: 1, sheetChanged: true, planState: 'same' })

      await save(2, planOf('Its own'))
      const [cleared, ...more] = writes()
      expect(more).toEqual([])
      expect(cleared.startsWith(`UPDATE "${TARGETS}"`) && cleared.includes('"material_rule_plan_id"')).toBe(true)
      const after = await registrationOf(tenantId, 'SYN-SAVE')
      expect([after.material_change_rules_version, ...linkOf(after)]).toEqual([3, null, null, null])
      expect((await plansOf(tenantId)).map(plan => [plan.id, plan.version, plan.status])).toEqual([[item.id, 1, 'active']])
    })

    test('the migration refuses to drop any plan, a retired one included, and otherwise goes down and up again', async () => {
      const finished = new Error('roll the synthetic schema change back')
      const shape = async (tx: Kysely<unknown>) => (await sql<{ part: string }>`
        SELECT 'constraint ' || c.conname || ' ' || pg_get_constraintdef(c.oid) AS part FROM pg_constraint c
          WHERE c.conrelid = to_regclass(${'public.' + PLANS}) OR c.conname LIKE 'stock_prep_material_rule_plan_%'
        UNION ALL SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = ${PLANS}
        UNION ALL SELECT concat_ws(' ', 'column', table_name, column_name, data_type, is_nullable, column_default) FROM information_schema.columns
          WHERE table_schema = 'public' AND (table_name = ${PLANS} OR (table_name = ${TARGETS} AND column_name LIKE 'material_rule_plan_%'))
        ORDER BY part`.execute(tx)).rows.map(row => row.part)
      const registrations = async (tx: Kysely<unknown>) => (await sql<{ n: number }>`SELECT count(*)::int AS n FROM integration_stock_prep_project_target`.execute(tx)).rows[0].n
      const outside = await shape(kysely as unknown as Kysely<unknown>)
      // Everything below is rolled back, including the removal of plans that other cases may have left.
      await expect(kysely.transaction().execute(async trx => {
        const tx = trx as unknown as Kysely<unknown>
        await sql`SET LOCAL lock_timeout = '10s'`.execute(tx)
        await sql`LOCK TABLE public.integration_stock_prep_project_target, public.integration_stock_prep_rule_plan IN ACCESS EXCLUSIVE MODE`.execute(tx)
        await sql`UPDATE integration_stock_prep_project_target SET material_rule_plan_id = NULL, material_rule_plan_version = NULL,
          material_rule_plan_digest = NULL WHERE material_rule_plan_id IS NOT NULL`.execute(tx)
        await sql`DELETE FROM integration_stock_prep_rule_plan`.execute(tx)
        const before = await shape(tx)
        expect(before).toEqual(outside)
        expect(before.filter(part => part.startsWith('column ' + TARGETS))).toHaveLength(3)
        const count = await registrations(tx)

        await sql`INSERT INTO integration_stock_prep_rule_plan (id, tenant_id, name_key, plan, status)
          VALUES (${newPlanId()}, 'synthetic', 'retired', '{}'::jsonb, 'retired')`.execute(tx)
        await sql`SAVEPOINT plan_present`.execute(tx)
        await expect(down(tx)).rejects.toMatchObject({ code: '55000', message: 'STOCK_PREP_RULE_PLANS_PRESENT' })
        await sql`ROLLBACK TO SAVEPOINT plan_present`.execute(tx)
        expect(await shape(tx)).toEqual(before)

        await sql`DELETE FROM integration_stock_prep_rule_plan`.execute(tx)
        await down(tx)
        expect(await shape(tx)).toEqual([])
        await up(tx)
        expect(await shape(tx)).toEqual(before)
        expect(await registrations(tx)).toBe(count)
        throw finished
      })).rejects.toBe(finished)
      expect(await shape(kysely as unknown as Kysely<unknown>)).toEqual(outside)
    })
  })
}

/** Registered inside the project deletion cases, over their fixture. Their cleanup removes the registrations. */
export function registerMaterialRulePlanDeletionCases(
  getFixture: () => ProjectDeleteTestStack,
  newScope: (projectNo: string) => { tenantId: string; projectNo: string; actor: string },
) {
  test('deleting a project keeps the shared plans, an apply outdates a pending deletion, and a recreated project follows no plan', async ({ onTestFinished }) => {
    const fixture = getFixture()
    const scope = newScope('rule-plans')
    onTestFinished(() => clearPlans([scope.tenantId]))
    const plans = createStockPreparationMaterialRulePlanStore({ db: fixture.db })
    const { item } = await createPlan(plans, scope.tenantId, planOf('Kept'))
    await fixture.dedicated(scope)
    const pending = await fixture.service.preview(scope)
    await applyPlan(fixture.registry, await registrationOf(scope.tenantId, scope.projectNo), item.id, 1)
    await expect(fixture.service.confirm({ ...scope, ...pending })).rejects.toMatchObject({ status: 409, code: 'STOCK_PREPARATION_PROJECT_DELETE_STALE' })
    const originOf = async () => (await fixture.registry.listMaterialChangeRulesUsage({ tenantId: scope.tenantId })).map((row: any) => row.origin)
    expect(await originOf()).toEqual([{ planId: item.id, planVersion: 1, sheetChanged: false, planState: 'same' }])

    const library = await plansOf(scope.tenantId)
    await fixture.service.confirm({ ...scope, ...await fixture.service.preview(scope) })
    expect(await originOf()).toEqual([])
    expect(await plansOf(scope.tenantId)).toEqual(library)

    await fixture.dedicated(scope, false)
    expect(await originOf()).toEqual([null])
    expect((await registrationOf(scope.tenantId, scope.projectNo)).material_change_rules_version).toBe(0)
    expect(await plansOf(scope.tenantId)).toEqual(library)
  }, 60000)
}
