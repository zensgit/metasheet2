import { createRequire } from 'node:module'
import { basename, resolve } from 'node:path'
import type { QueryFn } from './record-write-service'
import type { CheckBinding } from './stock-preparation-execution-checks'
import { findObjectSheet, getObjectFieldId, getObjectSheetId, resolveObjectFieldIds } from './provisioning'
import { queryRecords } from './records'
import { readStockPreparationSelectedReductionReceipts } from './stock-preparation-selected-reduction-receipts'
import { readStockPreparationSelectedAppendReceipts } from './stock-preparation-selected-append-receipts'
import { readStockPreparationSelectedHoldReceipts } from './stock-preparation-selected-hold-receipts'
import { resolvePluginRuntimeConfig } from '../plugin-runtime-config'

type Scope = Pick<CheckBinding, 'tenantId' | 'projectNo' | 'sheetId' | 'registrationId'> & { actorId: string }
type Ref = Pick<CheckBinding, 'recordId' | 'recordVersion'>
type OriginalProof = CheckBinding & { snapshotLineId: string; comparisonQuantity: number; incomingQuantity: number }
type ArchiveReader = { readSelectedOriginalProofWithin(input: object): Promise<OriginalProof | null> }

// Use just the bundled integration implementation, from either src/ or dist/src/.
// No path, action, material field or archive identifier comes from the HTTP body.
function bundledReader(): ArchiveReader {
  const root = resolve(__dirname, '../..')
  const workspace = resolve(root, basename(root) === 'dist' ? '../../..' : '../..')
  return createRequire(__filename)(resolve(workspace, 'plugins/plugin-integration-core/lib/stock-preparation-selected-original-proof.cjs'))
}

export async function originalExecutionProof(q: QueryFn, scope: Scope, ref: Ref, lock: boolean, lockedLeaseId?: string) {
  const { tenantId, sheetId } = scope
  const projectId = tenantId + ':integration-core'
  let reader: ArchiveReader, actions: unknown
  try {
    const config = resolvePluginRuntimeConfig('plugin-integration-core', {
      INTEGRATION_CORE_TABLE_ACTIONS_JSON: process.env.INTEGRATION_CORE_TABLE_ACTIONS_JSON,
      INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: process.env.INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON,
    })
    actions = config.stockPreparationTableActions || config.tableActions
    if (!actions || typeof actions !== 'object') return null
    if (!Array.isArray(actions)) actions = Object.values(actions)
    reader = bundledReader()
  } catch { return null }

  const objects = ['bom_snapshot_batch', 'bom_snapshot_line', 'run', 'project'].map(role => 'plm_stock_preparation_' + role)
  const sheets = objects.map(id => getObjectSheetId(projectId, id))
  const ownership = await q(
    `SELECT r.sheet_id, r.object_id FROM plugin_multitable_object_registry r
       JOIN meta_sheets s ON s.id=r.sheet_id AND s.deleted_at IS NULL
      WHERE r.project_id=$1 AND r.plugin_name='plugin-integration-core' AND r.sheet_id=ANY($2::text[])
        AND (to_jsonb(s)->>'system_kind') IS DISTINCT FROM 'stock_prep_overview'`, [projectId, sheets],
  )
  const owners = ownership.rows as { sheet_id: string; object_id: string }[]
  if (owners.length !== sheets.length || !objects.every((id, i) =>
    owners.some(row => row.sheet_id === sheets[i] && row.object_id === id))) return null
  const allow = new Set([sheetId, ...sheets])
  return reader.readSelectedOriginalProofWithin({
    scope, ref, lock, lockedLeaseId, actions,
    query(sql: string, params: unknown[]) {
      if (!sql.startsWith('SELECT * FROM "integration_stock_prep_') || sql.includes(';')) throw new Error('Invalid archive read')
      return q(sql, params)
    },
    provisioning: {
      getFieldId(project: string, objectId: string, fieldId: string) {
        if (project !== projectId || getObjectSheetId(projectId, objectId) !== sheetId
          || !['pullBatch', 'firstPullBatch'].includes(fieldId)) return undefined
        return getObjectFieldId(projectId, objectId, fieldId)
      },
      findObjectSheet(input: { projectId: string; objectId: string }) {
        if (input.projectId !== projectId || !allow.has(getObjectSheetId(projectId, input.objectId))) return null
        return findObjectSheet(q, projectId, input.objectId)
      },
      resolveFieldIds(input: { projectId: string; objectId: string; fieldIds: string[] }) {
        if (input.projectId !== projectId || !allow.has(getObjectSheetId(projectId, input.objectId))) return {}
        return resolveObjectFieldIds(projectId, input.objectId, input.fieldIds)
      },
    },
    recordsApi: {
      queryRecords({ sheetId: id, filters, search, orderBy, limit, offset }: Omit<Parameters<typeof queryRecords>[0], 'query'>) {
        if (!allow.has(id)) throw new Error('Invalid archive sheet')
        return queryRecords({ query: q, sheetId: id, filters, search, orderBy, limit, offset })
      },
    },
    async readScopes() {
      const reductions = await readStockPreparationSelectedReductionReceipts(q, scope)
      const ledger = await readStockPreparationSelectedAppendReceipts(q, scope, reductions)
      return ledger.ok ? { receipts: ledger.receipts, reductions, links: await readStockPreparationSelectedHoldReceipts(q, scope) } : null
    },
  })
}
