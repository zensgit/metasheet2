// Real plugin handlers and PostgreSQL. Only PLM, K3 and the demo principals are synthetic.
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import type { PluginContext } from '../../src/types/plugin'
import { poolManager } from '../../src/integration/db/connection-pool'

const plugin = createRequire(import.meta.url)
const lib = '../../../../plugins/plugin-integration-core/lib/'
const { deriveStockPreparationBaseId } = plugin(lib + 'stock-preparation-own-base.cjs')
const { createExternalSystemRegistry } = plugin(lib + 'external-systems.cjs')
const { createConfirmationDecisionReconcileLease } = plugin(lib + 'stock-preparation-confirmation-decisions.cjs')
const { createDb } = plugin(lib + 'db.cjs')
const { registerIntegrationRoutes } = plugin(lib + 'http-routes.cjs')
const { createStockPreparationAuditStore } = plugin(lib + 'stock-preparation-audit-store.cjs')
const { __internals: directory } = plugin(lib + 'stock-preparation-operator-project-directory.cjs')
const { createStockPreparationInventoryRefresh } = plugin(lib + 'stock-preparation-inventory-refresh.cjs')
const { createStockPreparationDefaultWarehouseStore } = plugin(lib + 'stock-preparation-default-warehouse.cjs')
const { createStockPreparationProjectWriteLock } = plugin(lib + 'stock-preparation-project-write-lock.cjs')
const { createStockPreparationProjectTargetStore } = plugin(lib + 'stock-preparation-project-target-store.cjs')
const { createStockPreparationPackInstallStore } = plugin(lib + 'stock-preparation-pack-install-store.cjs')
const { createStockPreparationContinuationStore } = plugin(lib + 'stock-preparation-continuation-store.cjs')
const { createStockPreparationRefreshGovernance } = plugin(lib + 'stock-preparation-refresh-governance.cjs')
const { expandPlmProjectBom, PLM_STOCK_PREPARATION_BOM_READ_PLAN: plan } = plugin(lib + 'stock-preparation-bom-expansion.cjs')
const { PLM_STOCK_PREPARATION_ACTION_ID: actionId } = plugin(lib + 'stock-preparation-table-actions.cjs')
const support = lib + '../__tests__/support/'
const { part, project } = plugin(support + 'stock-preparation-continuation-fixtures.cjs')
const { createSourceAdapter } = plugin(support + 'stock-preparation-demand-evidence-golden-harness.cjs')
const { baseServices, call } = plugin(support + 'stock-preparation-project-sheet-harness.cjs')

export const projects = ['SYN-PROJ-0001', 'SYN-PROJ-0002']
const warehouse = 'SYN-W01'
const ledger = 'SYN-LEDGER'
const table = 'SyntheticInventory'
const q = (sql: string, args: unknown[]) => poolManager.get().query(sql, args)

function plm() {
  const steel = part('steel', 'SYN-STEEL', '合成钢料', { Unit: 'kg' })
  const a = project({
    projectNo: projects[0], orders: [{ part: 'assy', qty: 2 }],
    parts: [part('assy', 'SYN-ASSY', '合成组件', { Unit: '件' }), steel,
      part('washer', 'SYN-WASHER', '合成垫圈', { Unit: '件' })],
    boms: { assy: [{ part: 'steel', usage: '3.125' }, { part: 'washer', usage: 2 }] },
  })
  const b = project({
    projectNo: projects[1], orders: [{ part: 'steel', qty: 4 }, { part: 'wire', qty: 1 }, { part: 'new', qty: 5 }],
    parts: [part('wire', 'SYN-WIRE', '合成线缆', { Unit: '米' }), part('new', 'SYN-NEW', '合成新件', { Unit: '件' })],
  })
  // One component uses the BOM usage unit. The other child inherits its part unit.
  Object.assign(a.DN_PDM_BomDetailsInfo[0], { UsageUnit: 'kg', LineId: '001', Position: 'left' })
  Object.assign(a.DN_PDM_BomDetailsInfo[1], { LineId: '002', Position: 'right' })
  return createSourceAdapter(Object.fromEntries(Object.keys(a).map(key => [key, [...a[key], ...b[key]]])))
}

function stock(tenantId: string, asOf: string) {
  const lot = (FItemID: number, MaterialCode: string, InventoryUnit: string, OnHand: string,
    Reserved = '0', InTransit = '0', Warehouse = warehouse, BatchNo: string | null = null, LocationCode = 'L1') =>
    ({ FItemID, MaterialCode, InventoryUnit, OnHand, Reserved: Reserved as string | null, InTransit: InTransit as string | null,
      Warehouse, BatchNo, BatchManaged: BatchNo === null ? 'no' : 'yes', LocationCode, AuxiliaryKey: null })
  const rows = [
    lot(1, 'SYN-ASSY', '件', '2'),
    lot(2, 'SYN-STEEL', 'kg', '4.5', '0.75', '12', warehouse, '001'),
    lot(2, 'SYN-STEEL', 'kg', '1', '0.25', '0', warehouse, '001', 'L2'),
    lot(2, 'SYN-STEEL', 'kg', '0.75', '0.25', '0', warehouse, '002'),
    lot(2, 'SYN-STEEL', 'kg', '100', '0', '0', 'SYN-W02', '001'),
    lot(3, 'SYN-WASHER', '件', '100', '0', '0', 'SYN-W02'),
    lot(4, 'SYN-WIRE', '卷', '10'),
  ]
  return rows.map((row, i) => ({
    ...row, TenantKey: tenantId, LedgerKey: ledger, RecordKey: 'syn-lot-' + i,
    ReservedScope: 'detail' as string | null, ReservationKey: row.Reserved === '0' ? null : 'syn-reservation-' + i,
    ReservedStatus: 'ok', InTransitStatus: 'ok', DataAsOf: asOf, RowNo: i + 1, TotalRows: rows.length,
  }))
}

export async function createShortageDemo(context: PluginContext) {
  if (!context.services || !('stockPreparationXlsxExport' in context.services)) {
    throw new Error('The stock preparation workbook service is required')
  }
  const tenantId = 'demo-' + randomUUID()
  const db = createDb({ database: context.api.database })
  const audit = createStockPreparationAuditStore({ db })
  const lock = createStockPreparationProjectWriteLock({ db })
  const registry = createStockPreparationProjectTargetStore({ db })
  const continuation = createStockPreparationContinuationStore({ db })
  const services = baseServices(plm(), lock)
  const routes = new Map<string, unknown>()
  const target = { sheetId: 'sheet_env_synthetic', objectId: 'plm_stock_preparation_sandbox_synthetic_env', fieldIdMap: {} }
  const readPlan = {
    ...plan, part: { ...plan.part, designUnitField: 'Unit' },
    bomDetail: { ...plan.bomDetail, designUnitField: 'UsageUnit', relationshipIdField: 'LineId', relationshipConfigField: 'Position' },
  }
  const expand = (projectNo: string) => expandPlmProjectBom({ projectNo, readPlan, sourceAdapter: plm() })
  const admin = { id: 'synthetic-admin', tenantId, permissions: ['integration:admin'] }
  const actor = { id: 'synthetic-puller', tenantId, permissions: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'] }
  const sheets = new Set<string>()
  const asOf = new Date().toISOString()
  const input = stock(tenantId, asOf)
  const captures: (typeof input)[] = []
  const state = { reads: 0, captures, now: Date.parse(asOf), input, drift: false, failOnRead: 0 }
  const system = {
    id: 'stock-' + tenantId, name: 'Synthetic stock',
    kind: 'erp:k3-wise-sqlserver',
    config: { readTables: [table], objects: { inventory: { ledger, table, detailMode: 'batch_location' } } },
  }
  const inventory = createStockPreparationInventoryRefresh({
    db, lock, audit, now: () => new Date(state.now),
    externalSystems: createExternalSystemRegistry({
      db,
      credentialStore: {
        encrypt: () => assert.fail('No external credentials in the demo'),
        fingerprint: () => assert.fail('No external credentials in the demo'),
        decrypt: () => assert.fail('No external credentials in the demo'),
      },
    }),
    queryExecutor: { async select(request: { filters: object; table: string; columns: string[] }) {
      assert.deepEqual(request.filters, { TenantKey: tenantId, LedgerKey: ledger })
      assert.equal(request.table, table)
      assert.deepEqual([...request.columns].sort(), Object.keys(input[0]).sort())
      state.reads++
      if (state.reads === state.failOnRead) throw new Error('Synthetic inventory query failed')
      const records = structuredClone(input)
      if (state.drift && state.reads % 2 === 0) records[0].OnHand = '7'
      captures.push(structuredClone(records))
      return { records }
    } },
  })
  registerIntegrationRoutes({
    context: {
      api: {
        ...context.api,
        http: { addRoute(method: string, path: string, handler: unknown) { routes.set(method.toUpperCase() + ' ' + path, handler) } },
      },
      storage: context.storage,
      services: {
        stockPreparationProjectWriterActivity: context.services?.stockPreparationProjectWriterActivity,
        multitableSheetReadAuthority: {
          async authorize({ sheetId, userId }: { sheetId: string; userId: string }) {
            if (!sheets.has(sheetId) || ![actor.id, admin.id].includes(userId)) return null
            const fields = await q('SELECT id FROM meta_fields WHERE sheet_id = $1', [sheetId])
            return { readableFieldIds: fields.rows.map(row => row.id), hiddenFieldIds: [] }
          },
        },
      },
      config: {
        stockPreparationTableActions: [{ actionId, target, source: { externalSystemId: 'synthetic-plm', kind: 'data-source:sql-readonly', readPlan } }],
        stockPrepApplySandbox: { enabled: true, allowedTargetObjectIds: [target.objectId] },
      },
    },
    services: {
      ...services,
      tenantPrincipalDirectory: {
        async verifyTenantMembership(input: { userId: string; tenantId: string }) {
          return { member: input.tenantId === tenantId && [actor.id, admin.id].includes(input.userId) }
        },
      },
      stockPreparationAuditStore: audit,
      stockPreparationConfirmationDecisionLease: createConfirmationDecisionReconcileLease({ db }),
      stockPreparationXlsxExport: context.services.stockPreparationXlsxExport,
      stockPreparationProjectTargetStore: registry,
      stockPreparationProjectWriteLock: lock,
      stockPreparationPackInstallStore: createStockPreparationPackInstallStore({ db }),
      stockPreparationContinuationStore: continuation,
      stockPreparationRefreshGovernance: createStockPreparationRefreshGovernance({
        continuationStore: continuation, projectTargetStore: registry, projectWriteLock: lock,
      }),
      stockPreparationDefaultWarehouseStore: createStockPreparationDefaultWarehouseStore({ db }),
      stockPreparationInventory: inventory,
    },
    logger: { info() {}, warn() {}, error() {} },
  })
  await db.insertOne('integration_external_systems', {
    id: system.id, tenant_id: tenantId, kind: system.kind, name: system.name,
    status: 'active', role: 'source', config: system.config,
  })
  async function invoke(method: string, path: string, body = {}, params = {}, user = admin, query = {}) {
    const result = await call(routes, method, '/api/integration/' + path, {
      authenticatedTenantId: tenantId, user, body, params, query,
    })
    if (path === 'stock-preparation/projects/:projectNo/target' && result.statusCode === 201) {
      sheets.add(result.body.data.sheetId)
    }
    return result
  }
  async function pull(projectNo: string) {
    const created = await invoke('POST', 'stock-preparation/projects/:projectNo/target', { purpose: 'pull' }, { projectNo }, actor)
    assert.equal(created.statusCode, 201, JSON.stringify(created.body.error))
    return apply(projectNo)
  }
  async function apply(projectNo: string) {
    const parameters = { projectNo }
    const before = await invoke('POST', 'table-actions/:actionId/dry-run', { parameters }, { actionId }, actor)
    assert.equal(before.statusCode, 200, JSON.stringify(before.body.error))
    assert.equal(before.body.data.status, 'ready')
    const confirm = { dryRunToken: before.body.data.dryRunToken }
    const applied = await invoke('POST', 'table-actions/:actionId/apply', { parameters, confirm }, { actionId }, actor)
    assert.equal(applied.statusCode, 200, JSON.stringify(applied.body.error))
    assert.equal(applied.body.data.status, 'succeeded')
  }
  async function fillNote(projectNo: string, componentCode: string, note: string) {
    const multitable = context.api.multitable
    assert.ok(multitable)
    const { rows } = await q(
      'SELECT sheet_id, object_id FROM integration_stock_prep_project_target WHERE tenant_id = $1 AND project_no = $2',
      [tenantId, projectNo],
    )
    assert.equal(rows.length, 1)
    const { sheet_id: sheetId, object_id: objectId } = rows[0]
    const fields = await multitable.provisioning.resolveFieldIds({
      projectId: tenantId + ':integration-core', objectId, fieldIds: ['componentCode', 'notes'],
    })
    const records = await multitable.records.queryRecords({
      sheetId, filters: { [fields.componentCode || 'componentCode']: componentCode },
    })
    assert.equal(records.length, 1)
    await multitable.records.patchRecord({
      sheetId, recordId: records[0].id, expectedVersion: records[0].version, changes: { [fields.notes || 'notes']: note },
    })
  }
  async function checkDeliveryHistory(projectNo: string) {
    const scope = { tenantId, projectNo }
    const delivered = await directory.lastExportAtFor(audit, scope)
    assert.ok(delivered)
    // One audited delivery, then more review downloads than fit in even the widest page.
    await q(`INSERT INTO integration_stock_prep_audit (id, tenant_id, project_id, action, mode)
      SELECT $1::text || '-review-' || n, $1, $2, 'prep_line_export',
        CASE WHEN n = 501 THEN 'export_refused' ELSE 'bom_reconciliation' END
      FROM generate_series(1, 501) n`, [tenantId, projectNo])
    const raw = await audit.list({ tenantId, projectId: projectNo, action: 'prep_line_export', limit: 500 })
    assert.equal(raw.entries.length, 500)
    assert.ok(raw.entries.every((entry: { mode: string }) => ['bom_reconciliation', 'export_refused'].includes(entry.mode)))
    assert.equal(await directory.lastExportAtFor(audit, scope), delivered)
    const window = await directory.lastExportAtByProjectNo(audit, { tenantId })
    assert.equal(window.byProjectNo.get(projectNo), delivered)
    assert.equal(window.bounded, false)
    // A subsequent confirmed deletion still excludes every delivery for the previous project.
    await q(`INSERT INTO integration_stock_prep_audit (id, tenant_id, project_id, action, mode)
      VALUES ($1::text || '-deleted', $1, $2, 'project_delete', 'confirmed')`, [tenantId, projectNo])
    assert.equal(await directory.lastExportAtFor(audit, scope), null)
    assert.equal((await directory.lastExportAtByProjectNo(audit, { tenantId })).byProjectNo.has(projectNo), false)
  }
  async function dispose() {
    // Include this random tenant’s overview. The append-only audit trail stays in the test database.
    const baseId = deriveStockPreparationBaseId(tenantId)
    const owned = await q('SELECT id FROM meta_sheets WHERE base_id = $1', [baseId])
    const ids = owned.rows.map(row => row.id)
    for (const table of ['integration_stock_prep_default_warehouse', 'integration_stock_prep_inventory_snapshot',
      'integration_stock_prep_project_write_lock', 'integration_stock_prep_project_target',
      'integration_external_systems']) {
      await q('DELETE FROM ' + table + ' WHERE tenant_id = $1', [tenantId])
    }
    for (const table of ['meta_record_revisions', 'meta_records', 'meta_views', 'meta_fields']) {
      await q('DELETE FROM ' + table + ' WHERE sheet_id = ANY($1::text[])', [ids])
    }
    await q('DELETE FROM meta_sheets WHERE base_id = $1', [baseId])
    await q('DELETE FROM meta_bases WHERE id = $1', [baseId])
  }
  return { tenantId, state, expand, pull, apply, fillNote, invoke, actor, warehouse, ledger, asOf, checkDeliveryHistory, dispose }
}
