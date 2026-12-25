import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
import { createIntegrationTenantDirectoryContext } from '../../src/services/integration-tenant-directory-context'
import type { DatabaseAPI, DatabaseTransaction } from '../../src/types/plugin'

const loadPlugin = createRequire(__filename)
const plugin = '../../../../plugins/plugin-integration-core/'
const { createDb } = loadPlugin(plugin + 'lib/db.cjs')
const { createStockPreparationProjectTargetStore } = loadPlugin(plugin + 'lib/stock-preparation-project-target-store.cjs')
const { planDigest } = loadPlugin(plugin + 'lib/stock-preparation-material-rule-plans.cjs')
const { STOCK_PREP_ADMIN } = loadPlugin(plugin + 'lib/stock-preparation-workbench-access.cjs')
const { mountProjectSheetRoutes, call } = loadPlugin(plugin + '__tests__/support/stock-preparation-project-sheet-harness.cjs')

const path = '/api/integration/stock-preparation/projects/:projectNo/target/material-change-rules'
const tenantId = 'synthetic-tenant'
const projectNo = 'SYN-HOST'
const user = { id: 'synthetic-admin', tenantId, permissions: [STOCK_PREP_ADMIN] }

const memberQuery = 'SELECT 1 FROM user_orgs'

// `answer` serves the statements after the two that every transaction starts with.
function singleConnectionHost(trace: string[], answer: (sql: string, params?: unknown[]) => Record<string, unknown>[]): DatabaseAPI {
  let borrowed = false
  return {
    model: vi.fn(),
    async query(sql) {
      trace.push(borrowed ? 'second checkout' : 'entry')
      if (borrowed || !sql.startsWith(memberQuery)) throw new Error('Unexpected pool call')
      return [{}]
    },
    async transaction<T>(work: (tx: DatabaseTransaction) => Promise<T>) {
      borrowed = true
      const tx: DatabaseTransaction = {
        commit: vi.fn(), rollback: vi.fn(),
        async query(sql, params) {
          if (sql === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') trace.push('isolation')
          else if (sql.startsWith('SELECT pg_advisory_xact_lock(')) trace.push('tenant lock')
          else return answer(sql, params)
          return []
        },
      }
      try {
        const result = await work(tx)
        trace.push('commit')
        return result
      } catch (error) {
        trace.push('rollback')
        throw error
      } finally {
        borrowed = false
      }
    },
  }
}

// Real route, order store, SQL builder and host membership boundary. Only the
// database responses and audit sink are simulated. A second checkout while
// holding the registry lock would exhaust this single-connection host.
describe('stock preparation order rules on a single database connection', () => {
  it.each(['save', 'unchanged', 'revoked', 'directory failure'])('%s', async scenario => {
    const fixture = mountProjectSheetRoutes({ tenantId, projectNo, switchOn: true })
    try {
      fixture.seedRegistryRow(projectNo)
      const registered = fixture.registryRows()[0]
      const row = { ...registered, material_change_rules_version: 0, material_change_rules: null, material_change_rules_history: [] }
      const rules = { active: { preset: 'std', name: scenario === 'unchanged' ? '标准设备' : 'Synthetic', overrides: {} }, saved: [] }
      const trace: string[] = []
      const host = singleConnectionHost(trace, (sql, params) => {
        if (sql.startsWith(memberQuery)) {
          trace.push('recheck')
          if (scenario === 'directory failure') throw new Error('Synthetic read failure')
          return scenario === 'revoked' ? [] : [{}]
        }
        if (sql.endsWith('FOR UPDATE')) {
          trace.push('row lock')
          return [row]
        }
        if (!sql.startsWith('UPDATE "integration_stock_prep_project_target"')) throw new Error('Unexpected statement')
        trace.push('update')
        expect(JSON.parse(String(params?.[0]))).toEqual(rules)
        return [{ ...row, material_change_rules: rules, material_change_rules_version: 1 }]
      })
      const context = createIntegrationTenantDirectoryContext(host)
      const store = createStockPreparationProjectTargetStore({ db: createDb(context) })
      fixture.projectTargetStore.updateMaterialChangeRules = store.updateMaterialChangeRules
      Object.assign(fixture.services.tenantPrincipalDirectory, context.tenantPrincipalDirectory)
      const reply = await call(fixture.routes, 'POST', path, {
        user, params: { projectNo }, body: { expectedTargetId: row.id, expectedVersion: 0, rules },
      })
      const allowed = scenario === 'save' || scenario === 'unchanged'
      expect(trace).toEqual(['entry', 'isolation', 'tenant lock', 'row lock', 'recheck',
        ...(scenario === 'save' ? ['update'] : []), allowed ? 'commit' : 'rollback'])
      expect(reply.statusCode).toBe(allowed ? 200 : 403)
      expect(fixture.auditAppends).toHaveLength(scenario === 'save' ? 1 : 0)
      if (allowed) expect(reply.body.data.written).toBe(scenario === 'save')
      else expect(reply.body.data).toBeUndefined()
    } finally {
      fixture.restore()
    }
  })

  // The store with the host's own membership check, without a route in front of it.
  it.each(['apply', 'apply after revocation', 'apply, revoked while waiting for the plan', 'apply, audit failure'])('%s: access is checked before and after the shared plan is locked, on the same connection', async scenario => {
    const planId = 'srp_00000000-0000-4000-8000-000000000001'
    const plan = { preset: 'custom', name: 'Synthetic shared', overrides: { spec_changed: 'warn' } }
    const rules = { active: plan, saved: [plan] }
    const origin = { material_rule_plan_id: planId, material_rule_plan_version: 3, material_rule_plan_digest: planDigest(plan) }
    const row = {
      id: 'synthetic-target', tenant_id: tenantId, project_no: projectNo, sheet_id: 'synthetic-sheet', status: 'active',
      material_change_rules_version: 0, material_change_rules: null, material_change_rules_history: [],
      material_rule_plan_id: null, material_rule_plan_version: null, material_rule_plan_digest: null,
    }
    const trace: string[] = []
    const context = createIntegrationTenantDirectoryContext(singleConnectionHost(trace, (sql, params) => {
      if (sql.startsWith(memberQuery)) {
        trace.push('recheck')
        const revoked = scenario === 'apply after revocation'
          || (scenario === 'apply, revoked while waiting for the plan' && trace.includes('plan lock'))
        return revoked ? [] : [{}]
      }
      if (sql === 'SELECT * FROM "integration_stock_prep_project_target" WHERE "tenant_id" = $1 AND "project_no" = $2 LIMIT 1 FOR UPDATE') {
        trace.push('row lock')
        expect(params).toEqual([tenantId, projectNo])
        return [row]
      }
      if (sql === 'SELECT * FROM "integration_stock_prep_rule_plan" WHERE "tenant_id" = $1 AND "id" = $2 LIMIT 1 FOR UPDATE') {
        trace.push('plan lock')
        expect(params).toEqual([tenantId, planId])
        return [{ id: planId, tenant_id: tenantId, version: 3, status: 'active', plan }]
      }
      if (!sql.startsWith('UPDATE "integration_stock_prep_project_target"')) throw new Error('Unexpected statement')
      trace.push('update')
      expect(JSON.parse(String(params?.[0]))).toEqual(rules)
      expect(params?.slice(4, 7)).toEqual(Object.values(origin))
      return [{ ...row, ...origin, material_change_rules: rules, material_change_rules_version: 1 }]
    }))
    const store = createStockPreparationProjectTargetStore({ db: createDb(context) })
    const applied = store.applyMaterialRulePlan({
      tenantId, projectNo, expectedTargetId: row.id, expectedVersion: 0, planId, expectedPlanVersion: 3, replaceExisting: false,
      recheckAccess: async () => (await context.tenantPrincipalDirectory.verifyTenantMembership({ userId: user.id, tenantId })).member,
      onUpdated: async () => {
        trace.push('audit')
        if (scenario === 'apply, audit failure') throw new Error('Synthetic audit failure')
      },
    })
    if (scenario === 'apply') await expect(applied).resolves.toMatchObject({ written: true, version: 1, rules, replaced: false })
    else if (scenario !== 'apply, audit failure') await expect(applied).rejects.toMatchObject({ status: 403, code: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' })
    else await expect(applied).rejects.toThrow('Synthetic audit failure')
    expect(trace).toEqual(['isolation', 'tenant lock', 'row lock', 'recheck',
      ...(scenario === 'apply after revocation' ? [] : ['plan lock', 'recheck']),
      ...(scenario === 'apply' || scenario === 'apply, audit failure' ? ['update', 'audit'] : []), scenario === 'apply' ? 'commit' : 'rollback'])
  })
})
