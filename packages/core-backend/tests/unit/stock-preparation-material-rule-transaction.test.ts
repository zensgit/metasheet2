import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
import { createIntegrationTenantDirectoryContext } from '../../src/services/integration-tenant-directory-context'
import type { DatabaseAPI, DatabaseTransaction } from '../../src/types/plugin'

const loadPlugin = createRequire(__filename)
const plugin = '../../../../plugins/plugin-integration-core/'
const { createDb } = loadPlugin(plugin + 'lib/db.cjs')
const { createStockPreparationProjectTargetStore } = loadPlugin(plugin + 'lib/stock-preparation-project-target-store.cjs')
const { STOCK_PREP_ADMIN } = loadPlugin(plugin + 'lib/stock-preparation-workbench-access.cjs')
const { mountProjectSheetRoutes, call } = loadPlugin(plugin + '__tests__/support/stock-preparation-project-sheet-harness.cjs')

const path = '/api/integration/stock-preparation/projects/:projectNo/target/material-change-rules'
const tenantId = 'synthetic-tenant'
const projectNo = 'SYN-HOST'
const user = { id: 'synthetic-admin', tenantId, permissions: [STOCK_PREP_ADMIN] }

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
      const memberQuery = 'SELECT 1 FROM user_orgs'
      let borrowed = false
      const host: DatabaseAPI = {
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
              if (sql.startsWith(memberQuery)) {
                trace.push('recheck')
                if (scenario === 'directory failure') throw new Error('Synthetic read failure')
                return scenario === 'revoked' ? [] : [{}]
              }
              if (sql === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') trace.push('isolation')
              else if (sql.startsWith('SELECT pg_advisory_xact_lock(')) trace.push('tenant lock')
              else if (sql.endsWith('FOR UPDATE')) {
                trace.push('row lock')
                return [row]
              } else if (sql.startsWith('UPDATE "integration_stock_prep_project_target"')) {
                trace.push('update')
                expect(JSON.parse(String(params?.[0]))).toEqual(rules)
                return [{ ...row, material_change_rules: rules, material_change_rules_version: 1 }]
              } else throw new Error('Unexpected statement')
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
})
