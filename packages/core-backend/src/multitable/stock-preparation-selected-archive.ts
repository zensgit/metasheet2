import { createHash } from 'node:crypto'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { sheetsInsideFence } from '../org/object-org'
import { getObjectSheetId } from './provisioning'
import { createRecord, patchRecord, queryRecords, type MultitableRecordsQueryFn } from './records'
import { refusePluginWriteFenceOnUnfencedSurface } from './plugin-write-fence'
import { acquireStockPreparationPersistUnitOfWorkLocks, validateStockPreparationPersistUnitOfWorkInput } from './stock-preparation-persist-unit-of-work'
import type { MultitableRecordsAPI, MultitableRecordsWriteUnitOfWorkAPI } from '../types/plugin'

export type SelectedArchiveScope = {
  actorId: string
  tenantId: string
  projectNo: string
  sheetId: string
  registrationId: string
  actionId: string
  generationToken: string
}
export type SelectedArchiveRecords = MultitableRecordsWriteUnitOfWorkAPI & Required<Pick<MultitableRecordsAPI, 'runStockPreparationPersistUnitOfWork'>>
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const text = (value: unknown) => typeof value === 'string' && !!value && value === value.trim() && !value.includes('\0')
function conflict(): never {
  const code = 'STOCK_PREP_SELECTED_ARCHIVE_CONFLICT'
  throw Object.assign(new Error(code), { code, status: 409 })
}

// Runs after the adapter has locked refresh state and active registration. A selected write
// may take the lease before registration. NOWAIT avoids waiting back on that earlier lock.
// Require fresh statement snapshots for the final authority check, even on a non-default DB.
export async function runSelectedArchiveWithin<T>(
  query: MultitableRecordsQueryFn, scope: SelectedArchiveScope, operation: (records: SelectedArchiveRecords) => Promise<T>,
) {
  const { tenantId, projectNo, registrationId, sheetId, generationToken, actionId } = scope
  if (![tenantId, projectNo, registrationId, sheetId, generationToken, actionId].every(text)) conflict()
  const project = tenantId + ':integration-core'
  const target = 'plm_stock_preparation_sandbox_p_' + hash(tenantId + ':' + projectNo).slice(0, 24)
  if (sheetId !== getObjectSheetId(project, target)) conflict()
  const scopeKey = 'spw2:' + hash(JSON.stringify(['stock-prep/sheet-write/v2', sheetId]))
  const idle = await query(
    `SELECT 1 FROM integration_stock_prep_project_write_lock
      WHERE scope_key = $1 AND generation_token = $2 AND lease_id IS NULL
        AND current_setting('transaction_isolation') = 'read committed' FOR SHARE NOWAIT`, [scopeKey, generationToken],
  )
  if (idle.rows.length !== 1) conflict()
  const projectId = 'stockprep_' + hash([tenantId, actionId, projectNo].join('\n')).slice(0, 32)
  const objects = ['bom_snapshot_batch', 'bom_snapshot_line', 'run', 'project'].map(role => 'plm_stock_preparation_' + role)
  const sheets = objects.map(object => getObjectSheetId(project, object))
  const [batchSheet, , , projectSheet] = sheets
  let validated = false, active = true, writing = false, failed = false, pending = 0
  let batchId: string | undefined
  async function guard<R>(fn: () => Promise<R>): Promise<R> {
    if (!active || failed) conflict()
    pending++
    try {
      return await fn()
    } catch (error) {
      failed = true
      throw error
    } finally {
      pending--
    }
  }
  async function validateSheets() {
    if (validated) return
    if (isMultiOrgStrict() && (await sheetsInsideFence(query, sheets, { actingOrgId: tenantId })).size !== sheets.length) conflict()
    const registration = await query(
      `SELECT 1 FROM integration_stock_prep_project_target t
        WHERE tenant_id = $1 AND project_no = $2 AND sheet_id = $3 AND id = $4 AND object_id = $5 AND status = 'active' FOR SHARE`,
      [tenantId, projectNo, sheetId, registrationId, target],
    )
    if (registration.rows.length !== 1) conflict()
    const ownership = await query(
      `SELECT r.sheet_id, r.object_id FROM plugin_multitable_object_registry r
        JOIN meta_sheets s ON s.id = r.sheet_id AND s.deleted_at IS NULL
        WHERE r.plugin_name = 'plugin-integration-core' AND r.project_id = $1 AND r.sheet_id = ANY($2::text[])
          AND (to_jsonb(s)->>'system_kind') IS DISTINCT FROM 'stock_prep_overview'
        ORDER BY r.sheet_id FOR SHARE OF r`, [project, sheets],
    )
    if (ownership.rows.length !== 4 || !sheets.every((id, i) => ownership.rows.some(row => {
      const registered = row as { sheet_id: string; object_id: string }
      return registered.sheet_id === id && registered.object_id === objects[i]
    }))) conflict()
    validated = true
  }
  const records: MultitableRecordsWriteUnitOfWorkAPI = {
    queryRecords: ({ sheetId, filters, search, orderBy, limit, offset }) => guard(async () => {
      if (!sheets.includes(sheetId)) conflict()
      await validateSheets()
      return queryRecords({ query, sheetId, filters, search, orderBy, limit, offset })
    }),
    createRecord: raw => guard(async () => {
      refusePluginWriteFenceOnUnfencedSurface(raw, 'selectedArchive.createRecord')
      const { sheetId, data } = raw
      if (!writing || !sheets.includes(sheetId)) conflict()
      return createRecord({ query, sheetId, data })
    }),
    patchRecord: raw => guard(async () => {
      refusePluginWriteFenceOnUnfencedSurface(raw, 'selectedArchive.patchRecord')
      const { sheetId, recordId, expectedVersion, changes, writeCondition } = raw
      if (!writing || sheetId !== projectSheet || writeCondition !== undefined) conflict()
      return patchRecord({ query, sheetId, recordId, expectedVersion, changes })
    }),
  }
  const api: SelectedArchiveRecords = {
    queryRecords: records.queryRecords,
    createRecord: () => guard(async () => conflict()),
    patchRecord: () => guard(async () => conflict()),
    runStockPreparationPersistUnitOfWork: (raw, persist) => guard(async () => {
      const input = validateStockPreparationPersistUnitOfWorkInput(raw)
      if (batchId || input.tenantId !== tenantId || input.project.projectId !== projectId
        || input.project.sheetId !== projectSheet || input.batch.sheetId !== batchSheet
        || input.sheetIds.some(id => !sheets.includes(id))) conflict()
      batchId = input.batch.snapshotBatchId
      await validateSheets()
      await acquireStockPreparationPersistUnitOfWorkLocks(query, input)
      writing = true
      try { return await persist(Object.freeze(records)) } finally { writing = false }
    }),
  }
  try {
    const result = await operation(Object.freeze(api))
    if (failed || pending || (batchId && !result)) conflict()
    if (batchId) {
      const proof = await query(
        `SELECT 1 FROM public.integration_stock_prep_selected_source
          WHERE tenant_id = $1 AND project_no = $2 AND sheet_id = $3 AND registration_id = $4 AND source_batch_id = $5 FOR SHARE`,
        [tenantId, projectNo, sheetId, registrationId, batchId],
      )
      if (proof.rows.length !== 1) conflict()
    }
    return result
  } finally {
    active = false
  }
}
