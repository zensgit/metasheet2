import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import express from 'express'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Client, Pool } from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { usePinnedServer } from '../utils/pinned-server'
import { resolvePluginRuntimeConfig } from '../../src/plugin-runtime-config'
import {
  applyReductionRehearsal, prepareReductionRehearsal, readReductionRehearsal,
} from '../utils/stock-preparation-reduction-rehearsal'
import { down as dropReceiptTable } from '../../src/db/migrations/zzzz20261219061800_stock_prep_selected_append_receipt'
import { down as removeSelectedHoldResolution } from '../../src/db/migrations/zzzz20261219074100_stock_prep_selected_hold_resolution'
import { down as removeProtectedSpecInvalidation } from '../../src/db/migrations/zzzz20261219193000_stock_prep_protected_spec_invalidation'
import { down as dropReductionReceipts } from '../../src/db/migrations/zzzz20261221100000_stock_prep_selected_reduction_receipt'
import { down as dropReceiptRules, up as addReceiptRules } from '../../src/db/migrations/zzzz20261223080000_stock_prep_source_material_rules'
import type { MultitableProvisioningObjectDescriptor } from '../../src/multitable/contracts'
import { canonicalSheetFenceKey } from '../../src/multitable/canonical-sheet-fence'
import { activateCheckpoint } from '../../src/multitable/history-trust-checkpoint'
import { createRecoveryArchiveFileStoreProvider, provisionRecoveryArchiveFileRoot } from '../../src/multitable/recovery-archive-file-store'
import { prepareArchiveWriterBlockCleanupTransaction } from '../../src/multitable/recovery-archive-writer-block'
import { createLocalCustodyBackup, createLocalCustodySession } from '../../src/multitable/recovery-local-custody'
import { claimPluginObjectScope, isSheetOwnedByProject } from '../../src/multitable/plugin-scope'
import { assertPluginWriteFence, resolvePluginWriteFence } from '../../src/multitable/plugin-write-fence'
import { ensureObject, ensureObjectDefaultView, ensureView, findObjectSheet, getObjectField, getObjectFieldId, getObjectSheetId, getObjectViewId, patchObjectFieldProperty,
  resolveExistingObjectFieldIds, resolveObjectFieldIds,
} from '../../src/multitable/provisioning'
import type { MultitableRecordsQueryFn } from '../../src/multitable/query-service'
import { createRecord, patchRecord, queryRecords } from '../../src/multitable/records'
import { acquireStockPreparationPersistUnitOfWorkLocks } from '../../src/multitable/stock-preparation-persist-unit-of-work'
import {
  appendStockPreparationSelectedWithin,
  type StockPreparationSelectedAppendInput,
} from '../../src/multitable/stock-preparation-selected-append'
import { readStockPreparationSelectedAppendReceipts } from '../../src/multitable/stock-preparation-selected-append-receipts'
import { readStockPreparationSelectedBatchHistory } from '../../src/multitable/stock-preparation-selected-batch-history'
import { runSelectedArchiveWithin } from '../../src/multitable/stock-preparation-selected-archive'
import { readStockPreparationSelectedHoldReceipts,
  type StockPreparationSelectedHoldBinding,
} from '../../src/multitable/stock-preparation-selected-hold-receipts'
import { createIntegrationSelectedAppendContext, createIntegrationSelectedDispatchContext } from '../../src/services/integration-selected-append-context'
import type { DatabaseAPI, DatabaseTransaction, StockPreparationPersistUnitOfWorkInput } from '../../src/types/plugin'

const requirePlugin = createRequire(import.meta.url)
const lib = '../../../../plugins/plugin-integration-core/lib'
const { buildSelectedAppendData } = requirePlugin(lib + '/stock-preparation-selected-append-data.cjs')
const { indexSelectedAppendReceipts, planSelectedDispatch } = requirePlugin(lib + '/stock-preparation-selected-dispatch-plan.cjs')
const { resolveSelectedDemandCandidates } = requirePlugin(lib + '/stock-preparation-selected-demand-candidates.cjs')
const { __internals: { makeIdempotencyKey } } = requirePlugin(lib + '/stock-preparation-bom-expansion.cjs')
const { __internals: { readExistingStockPreparationRows } } = requirePlugin(lib + '/stock-preparation-table-actions.cjs')
const { planBomSnapshotSyncRun } = requirePlugin(lib + '/stock-preparation-sync-run-plan.cjs')
const { persistStockPreparationSyncRun, __internals: { MVP_PERSIST_TARGET_TEMPLATES } } = requirePlugin(lib + '/stock-preparation-sync-run-persist.cjs')
const { ensureStockPreparationMvpTargets } = requirePlugin(lib + '/stock-preparation-mvp-provisioning.cjs')
const { listSnapshotBatches, listSnapshotDiffRows, readSelectedDispatchSnapshotSource } = requirePlugin(lib + '/stock-preparation-snapshot-reads.cjs')
const { buildStockPreparationTargetDescriptor, ensureStockPreparationTodoView } = requirePlugin(lib + '/stock-preparation-target-provisioning.cjs')
const { syncStockPreparationContractOptionsForObject } = requirePlugin(lib + '/stock-preparation-option-sync.cjs')
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE: template } = requirePlugin(lib + '/stock-preparation-templates.cjs')
const { deriveStockPreparationProjectSheetObjectId } = requirePlugin(lib + '/stock-preparation-own-base.cjs')
const { sheetWriteScopeKey } = requirePlugin(lib + '/stock-preparation-project-write-lock.cjs')
const { createDb: createScopedDb } = requirePlugin(lib + '/db.cjs')
const continuation = requirePlugin(lib + '/stock-preparation-continuation-store.cjs')
const refreshDecisions = requirePlugin(lib + '/stock-preparation-refresh-decisions.cjs')
const pairing = requirePlugin(lib + '/stock-preparation-continuation-pairing.cjs')
const { projectSelectedHolds } = requirePlugin(lib + '/stock-preparation-selected-hold-projection.cjs')
const { createStockPreparationRefreshGovernance } = requirePlugin(lib + '/stock-preparation-refresh-governance.cjs')
const { formalSurfaceVerdict, readProjectRefreshState } = requirePlugin(lib + '/stock-preparation-refresh-state.cjs')
const { createStockPreparationProjectTargetStore } = requirePlugin(lib + '/stock-preparation-project-target-store.cjs')
const { createStockPreparationProjectWriteLock } = requirePlugin(lib + '/stock-preparation-project-write-lock.cjs')
const { createStockPreparationAuditStore, AUDIT_TABLE } = requirePlugin(lib + '/stock-preparation-audit-store.cjs')
const { registerIntegrationRoutes } = requirePlugin(lib + '/http-routes.cjs')
const { PLM_STOCK_PREPARATION_ACTION_ID } = requirePlugin(lib + '/stock-preparation-table-actions.cjs')
const { PROJECT_SHEETS_ENABLED_ENV } = requirePlugin(lib + '/stock-preparation-project-targets.cjs')
const { STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL } = requirePlugin(lib + '/stock-preparation-workbench-access.cjs')
const { baseServices, call: callRegisteredRoute } = requirePlugin(
  '../../../../plugins/plugin-integration-core/__tests__/support/stock-preparation-project-sheet-harness.cjs',
)
const receiptTable = 'public.integration_stock_prep_selected_append_receipt'
const pluginName = 'plugin-integration-core'
const actorId = 'synthetic-puller'

function isolatedDatabase(): string {
  const url = new URL(process.env.DATABASE_URL ?? '')
  if (process.env.METASHEET_REAL_DB_TEST_STEP !== '1' || !process.env.ISOLATED_PORT
    || url.hostname !== '127.0.0.1' || url.port !== process.env.ISOLATED_PORT
    || url.pathname !== '/phase2_isolated' || url.username !== 'phase2') {
    throw new Error('This suite requires the dedicated local isolated test database')
  }
  return url.href
}

const suite = process.env.ISOLATED_PORT ? describe : describe.skip
suite('selected stock preparation append (isolated PostgreSQL)', () => {
  const server = usePinnedServer()
  // The archive administrator uses a separately mounted router while both desks keep the fill router.
  const recoveryServer = usePinnedServer()
  let client: Client
  let closeHttpPool: (() => Promise<void>) | undefined
  beforeAll(async () => {
    client = new Client({ connectionString: isolatedDatabase(), ssl: false, connectionTimeoutMillis: 5000 })
    await client.connect()
  })
  afterAll(async () => {
    await closeHttpPool?.()
    if (client) await client.end()
  })

  const on = (connection: Client): MultitableRecordsQueryFn => async (sql, params) => {
    const result = await connection.query(sql, params)
    return { rows: result.rows, rowCount: result.rowCount ?? undefined }
  }
  const query: MultitableRecordsQueryFn = (statement, params) => on(client)(statement, params)

  it('preserves legacy receipt bytes through the rules migration and refuses to rewrite or discard captured plans', async () => {
    const db = new Kysely<unknown>({
      dialect: new PostgresDialect({ pool: new Pool({ connectionString: isolatedDatabase(), ssl: false, max: 1 }) }),
    })
    // All DDL and fixture rows are rolled back on this checkout. This suite runs on an isolated database.
    const finished = new Error('rollback synthetic fixture')
    try {
      await expect(db.transaction().execute(async tx => {
        const retained = await sql`SELECT 1 FROM public.integration_stock_prep_selected_source
          WHERE material_rules_at_receipt IS NOT NULL LIMIT 1`.execute(tx)
        if (!retained.rows.length) await dropReceiptRules(tx)
        const registration = randomUUID()
        await sql`
          INSERT INTO public.integration_stock_prep_selected_source
            (registration_id, tenant_id, project_no, sheet_id, state_id, occurrence_digest, source_content_digest,
             source_binding, source_batch_id, source_version, payload, payload_digest)
          VALUES (${registration}, 'tenant', 'project', 'sheet', 'state', repeat('a', 64),
             repeat('b', 32), repeat('c', 64), 'batch1', 1, 'retained payload', repeat('d', 64))
        `.execute(tx)
        if (!retained.rows.length) await addReceiptRules(tx)
        const read = () => sql`SELECT payload, payload_digest, material_rules_at_receipt FROM public.integration_stock_prep_selected_source
          WHERE registration_id = ${registration} ORDER BY source_version`.execute(tx)
        const legacy = { payload: 'retained payload', payload_digest: 'd'.repeat(64), material_rules_at_receipt: null }
        expect((await read()).rows).toEqual([legacy])
        const rule = { version: 1, active: { preset: 'custom', name: 'Synthetic receipt', overrides: {} } }
        await sql`INSERT INTO public.integration_stock_prep_selected_source
          SELECT copy.* FROM public.integration_stock_prep_selected_source s
          CROSS JOIN LATERAL jsonb_populate_record(NULL::public.integration_stock_prep_selected_source,
            to_jsonb(s) || jsonb_build_object('source_batch_id','batch2','source_version',2,'occurrence_digest',repeat('e',64),
              'material_rules_at_receipt',${JSON.stringify(rule)}::jsonb)) copy WHERE s.registration_id = ${registration}`.execute(tx)
        await sql`SAVEPOINT preserve_rules`.execute(tx)
        await expect(dropReceiptRules(tx)).rejects.toMatchObject({ code: '55000', message: 'STOCK_PREP_SOURCE_MATERIAL_RULES_PRESENT' })
        await sql`ROLLBACK TO SAVEPOINT preserve_rules`.execute(tx)
        for (const version of [1, 2]) {
          await expect(sql`UPDATE public.integration_stock_prep_selected_source SET material_rules_at_receipt = '{}'::jsonb
            WHERE registration_id = ${registration} AND source_version = ${version}`.execute(tx)).rejects.toMatchObject({
            code: '55000', message: 'STOCK_PREP_SOURCE_MATERIAL_RULES_IMMUTABLE',
          })
          await sql`ROLLBACK TO SAVEPOINT preserve_rules`.execute(tx)
        }
        expect((await read()).rows).toEqual([legacy, { ...legacy, material_rules_at_receipt: rule }])
        throw finished
      })).rejects.toBe(finished)
    } finally { await db.destroy() }
  })
  const allowFixture = async (_query: MultitableRecordsQueryFn, input: Readonly<StockPreparationSelectedAppendInput>) =>
    input.actorId === actorId

  async function transaction<T>(operation: () => Promise<T>, connection = client): Promise<T> {
    await connection.query('BEGIN ISOLATION LEVEL READ COMMITTED')
    try {
      const result = await operation()
      await connection.query('COMMIT')
      return result
    } catch (error) {
      await connection.query('ROLLBACK')
      throw error
    }
  }

  async function provisionProject(sharedTenantId?: string) {
    const seed = randomUUID().replaceAll('-', '').slice(0, 24)
    const tenantId = sharedTenantId ?? 'synthetic-tenant-' + seed
    const projectNo = 'SYN-' + seed.slice(0, 8)
    const projectId = tenantId + ':integration-core'
    const businessProjectId = 'business-' + seed
    const objectId = deriveStockPreparationProjectSheetObjectId(tenantId, projectNo)
    const registrationId = 'registration-' + seed
    const baseDescriptor: MultitableProvisioningObjectDescriptor = buildStockPreparationTargetDescriptor({ template: { ...template, objectId } })
    // Reproduce the project provisioning ownership stamp on the existing template.
    const fields = (baseDescriptor.fields ?? []).map(field => {
      const ownership = (field.property?.stockPreparation as { ownership?: string } | undefined)?.ownership
      return ownership === 'plm_system'
        ? { ...field, property: { ...field.property, humanWriteLock: 'plm_system' } }
        : field
    })
    const descriptor = { ...baseDescriptor, fields }
    const { sheet } = await ensureObject({ query, projectId, descriptor })
    const sheetId = sheet.id
    await claimPluginObjectScope(query, { pluginName, projectId, objectId, sheetId })
    await syncStockPreparationContractOptionsForObject({
      projectId, objectId,
      provisioning: {
        getObjectField: (input: Omit<Parameters<typeof getObjectField>[0], 'query'>) => getObjectField({ ...input, query }),
        patchObjectFieldProperty: (input: Omit<Parameters<typeof patchObjectFieldProperty>[0], 'query'>) => patchObjectFieldProperty({ ...input, query }),
      },
    })
    await query(
      'INSERT INTO integration_stock_prep_project_target(id,tenant_id,project_no,sheet_id,object_id) VALUES ($1,$2,$3,$4,$5)',
      [registrationId, tenantId, projectNo, sheetId, objectId],
    )
    const fieldIdMap = resolveObjectFieldIds(projectId, objectId, fields.map(field => field.id))
    return { seed, tenantId, projectNo, projectId, businessProjectId, objectId, registrationId, sheetId, fieldIdMap }
  }

  async function world(mode: 'supplement' | 'independent', priorQuantity = 2, model = 'M1', targetQuantity = 5) {
    const { seed, tenantId, projectNo, projectId, businessProjectId, objectId, registrationId, sheetId, fieldIdMap } = await provisionProject()
    const stockPath = ['root', 'part']
    const idempotencyKey = makeIdempotencyKey(projectNo, 'part', 'root', stockPath)
    const scope = { tenantId, projectNo, sheetId }
    const root = {
      projectNo, active: true, componentSourceId: 'root', parentSourceId: null,
      path: JSON.stringify(['root']), depth: 0, componentName: 'Synthetic assembly', componentCode: 'ROOT',
      sourceVersion: 'v1', totalQuantity: 1, rawQuantity: 1,
      idempotencyKey: makeIdempotencyKey(projectNo, 'root', null, ['root']),
    }
    const row = {
      projectNo, active: true, path: JSON.stringify(stockPath), depth: 1, idempotencyKey,
      componentSourceId: 'part', parentSourceId: 'root', componentCode: 'PART', componentName: 'Synthetic part',
      material: 'Synthetic', sourceVersion: 'v1',
    }
    const incoming = { ...row, spec: model, rawQuantity: 1, totalQuantity: targetQuantity, designUnit: '件' }
    const expansionResult = { valid: true, status: 'expanded', rows: [root, incoming], summary: { rowsExpanded: 2 }, errors: [], rowErrors: [] }
    const planInput = {
      permission: 'admin', projectId: businessProjectId, sourceProjectNo: projectNo, sourceSystem: 'data-source:sql-readonly',
      snapshotBatchId: 'batch-' + seed, snapshotVersion: 2, syncRunId: 'sync-' + seed, expansionResult,
    }
    const { snapshotBatch, snapshotLines } = planBomSnapshotSyncRun(planInput)
    const line = snapshotLines.find((item: { childDrawingNo: string }) => item.childDrawingNo === 'PART')
    expect(line).toBeDefined()
    const recordId = 'rec_' + randomUUID()
    const demandId = 'prior-demand-' + seed
    const existingData = {
      ...Object.fromEntries(Object.entries(row).map(([key, value]) => [fieldIdMap[key], value])),
      [fieldIdMap.totalQuantity]: priorQuantity,
      [fieldIdMap.componentSpec]: 'M1',
      [fieldIdMap.notes]: 'Synthetic operator note',
      [fieldIdMap.warehouseDone]: true,
      ...(model === 'M2' ? { [fieldIdMap.procurementDone]: true, [fieldIdMap.stockPreparationStatus]: 'completed' } : {}),
    }
    await query(
      'INSERT INTO meta_records(id,sheet_id,data,version) VALUES ($1,$2,$3::jsonb,1)',
      [recordId, sheetId, JSON.stringify(existingData)],
    )
    const readCurrent = () => readExistingStockPreparationRows({
      async queryRecords() {
        return (await query('SELECT id,version,data FROM meta_records WHERE sheet_id=$1', [sheetId])).rows
      },
    }, { sheetId, fieldIdMap }, projectNo)
    const current = await readCurrent()
    expect(current).toHaveLength(1)
    const operationId = randomUUID()
    const source = {
      ...scope, demandId, matchCount: 1, activeRecordCount: 1, snapshotVersion: snapshotBatch.snapshotVersion,
      snapshotBatchId: snapshotBatch.snapshotBatchId, snapshotLineId: line.snapshotLineId, line, declaredUnit: incoming.designUnit,
    }
    const built = buildSelectedAppendData({
      scope, registrationId, actorId, operationId, plannedAt: '2026-12-19T06:18:00.000Z',
      target: { sheetId, objectId, fieldIdMap },
      source,
      rows: [{
        ...scope, recordId, idempotencyKey, designUnit: incoming.designUnit, demandId, row: current[0],
        completion: { state: 'completed', recordId, recordVersion: 1 },
      }],
      decision: {
        mode, references: mode === 'independent' ? [] : [{ recordId, recordVersion: 1 }],
        ...(mode === 'supplement' && model !== 'M1' ? { treatment: 'increment' } : {}),
      },
    })
    expect(built.ok, String(built.code ?? '')).toBe(true)
    const scopeKey = sheetWriteScopeKey(sheetId)
    const leaseId = randomUUID()
    const generationToken = randomUUID()
    await query(
      `INSERT INTO integration_stock_prep_project_write_lock
        (scope_key,tenant_id,generation_token,fencing_epoch,lease_id,lease_purpose,lease_run_id,lease_acquired_at,lease_expires_at)
        VALUES ($1,$2,$3,1,$4,'small_apply',$5,now(),now()+interval '10 minutes')`,
      [scopeKey, tenantId, generationToken, leaseId, operationId],
    )
    const writeFence = resolvePluginWriteFence(pluginName, {
      lock: 'integration_stock_prep_project_write_lock', scopeKey, leaseId, fencingEpoch: 1, generationToken,
    })
    if (!writeFence) throw new Error('Missing synthetic write fence')
    const input: StockPreparationSelectedAppendInput = { ...built.append, writeFence }
    const sheetRows = () => client.query<{ id: string; data: Record<string, unknown>; version: number; tx: string }>(
      'SELECT id,data,version,xmin::text AS tx FROM meta_records WHERE sheet_id=$1 ORDER BY id', [sheetId],
    )
    const receipts = () => client.query<{ operation_id: string; mode: string; quantity: string; source_quantity: string; tx: string }>(
      `SELECT operation_id,mode,quantity,source_quantity,xmin::text AS tx FROM ${receiptTable} WHERE registration_id=$1`, [registrationId],
    )
    const nextSource = (quantity: number) => {
      const next = planBomSnapshotSyncRun({
        permission: 'admin', projectId: businessProjectId, snapshotBatchId: 'next-batch-' + seed, snapshotVersion: 3,
        syncRunId: 'next-sync-' + seed,
        expansionResult: { ...expansionResult, rows: [root, { ...incoming, totalQuantity: quantity }] },
      })
      const nextLine = next.snapshotLines.find((item: { childDrawingNo: string }) => item.childDrawingNo === 'PART')
      return { ...source, snapshotVersion: next.snapshotBatch.snapshotVersion, snapshotBatchId: next.snapshotBatch.snapshotBatchId,
        snapshotLineId: nextLine.snapshotLineId, line: nextLine }
    }
    async function nextFence(runId: string) {
      const nextLeaseId = randomUUID()
      const moved = await query(
        `UPDATE integration_stock_prep_project_write_lock
         SET lease_id=$2, lease_run_id=$3, lease_purpose='small_apply', fencing_epoch=fencing_epoch+1,
             lease_acquired_at=now(), lease_expires_at=now()+interval '10 minutes'
         WHERE scope_key=$1 RETURNING fencing_epoch`,
        [scopeKey, nextLeaseId, runId],
      )
      const next = resolvePluginWriteFence(pluginName, {
        lock: 'integration_stock_prep_project_write_lock', scopeKey, leaseId: nextLeaseId,
        fencingEpoch: Number((moved.rows[0] as { fencing_epoch: unknown }).fencing_epoch), generationToken,
      })
      if (!next) throw new Error('Missing next synthetic write fence')
      return next
    }
    async function releaseFence(leaseId: string) {
      await query(`UPDATE integration_stock_prep_project_write_lock
        SET lease_id=NULL, lease_run_id=NULL, lease_purpose=NULL, lease_acquired_at=NULL, lease_expires_at=NULL
        WHERE scope_key=$1 AND lease_id=$2`, [scopeKey, leaseId])
    }
    return { input, sheetRows, receipts, fieldIdMap, recordId, idempotencyKey, existingData, registrationId,
      source, readCurrent, nextSource, nextFence, releaseFence, target: { sheetId, objectId, fieldIdMap },
      archive: { planInput, projectId, priorQuantity },
    }
  }

  async function archivePorts(targetProjectId: string) {
    const provisioning = {
      async ensureObject(input: Omit<Parameters<typeof ensureObject>[0], 'query'>) {
        const result = await ensureObject({ ...input, query })
        await claimPluginObjectScope(query, {
          pluginName, projectId: input.projectId, objectId: input.descriptor.id, sheetId: result.sheet.id,
        })
        return result
      },
      findObjectSheet: ({ projectId, objectId }: { projectId: string, objectId: string }) => findObjectSheet(query, projectId, objectId),
      isSheetOwnedByProject: (sheetId: string, projectId: string) => isSheetOwnedByProject(query, sheetId, projectId),
      resolveFieldIds: ({ projectId, objectId, fieldIds }: { projectId: string, objectId: string, fieldIds: string[] }) =>
        resolveObjectFieldIds(projectId, objectId, fieldIds),
      resolveExistingObjectFieldIds: (input: Omit<Parameters<typeof resolveExistingObjectFieldIds>[0], 'query'>) =>
        resolveExistingObjectFieldIds({ ...input, query }),
      getObjectField: (input: Omit<Parameters<typeof getObjectField>[0], 'query'>) => getObjectField({ ...input, query }),
      patchObjectFieldProperty: (input: Omit<Parameters<typeof patchObjectFieldProperty>[0], 'query'>) => patchObjectFieldProperty({ ...input, query }),
    }
    await ensureStockPreparationMvpTargets({ context: { api: { multitable: { provisioning } } },
      projectId: targetProjectId, permission: 'admin',
      objectIds: MVP_PERSIST_TARGET_TEMPLATES.map((table: { objectId: string }) => table.objectId),
    })
    const records = {
      queryRecords: (input: Omit<Parameters<typeof queryRecords>[0], 'query'>) => queryRecords({ ...input, query }),
      createRecord: (input: Omit<Parameters<typeof createRecord>[0], 'query'>) => createRecord({ ...input, query }),
      patchRecord: (input: Omit<Parameters<typeof patchRecord>[0], 'query'>) => patchRecord({ ...input, query }),
    }
    const recordsApi = {
      ...records,
      runStockPreparationPersistUnitOfWork: <T,>(input: StockPreparationPersistUnitOfWorkInput,
        run: (transactionRecords: typeof records) => Promise<T>) => transaction(async () => {
        await acquireStockPreparationPersistUnitOfWorkLocks(query, input)
        return run(records)
      }),
    }
    return { recordsApi, provisioning }
  }

  async function archiveFixture(w: Awaited<ReturnType<typeof world>>, seedBatches = true) {
    const { planInput, projectId: targetProjectId, priorQuantity } = w.archive
    const { recordsApi, provisioning } = await archivePorts(targetProjectId)
    const common = { ...planInput, recordsApi, provisioning, targetProjectId, lockTenantId: w.input.tenantId }
    const baseSnapshotBatchId = `base-${planInput.snapshotBatchId}`
    const base = { ...common, snapshotBatchId: baseSnapshotBatchId, snapshotVersion: 1,
      syncRunId: `base-${planInput.syncRunId}`, expansionResult: { ...planInput.expansionResult,
        rows: planInput.expansionResult.rows.map(row => row.componentCode === 'PART' ? { ...row, totalQuantity: priorQuantity, spec: 'M1' } : row),
      },
    }
    if (seedBatches) {
      await persistStockPreparationSyncRun(base)
      await persistStockPreparationSyncRun(common)
    }
    return { recordsApi, provisioning, targetProjectId, businessProjectId: planInput.projectId,
      snapshotBatchId: planInput.snapshotBatchId, baseSnapshotBatchId, base, permission: 'admin' }
  }

  async function followup(w: Awaited<ReturnType<typeof world>>) {
    const { tenantId, projectNo, sheetId, registrationId } = w.input
    const scope = { tenantId, projectNo, sheetId, registrationId }
    const evidence = await readStockPreparationSelectedAppendReceipts(query, scope)
    if (!evidence.ok || evidence.receipts.length !== 1) throw new Error('Expected the previous dispatch receipt')
    const [receipt] = evidence.receipts
    const proofs = indexSelectedAppendReceipts({ scope, registrationId, receipts: [receipt], sources: [w.source] })
    const current = await w.readCurrent() as Array<{ idempotencyKey: string }>
    const splitBinding = {
      ...scope, demandId: receipt.demandId, recordId: receipt.recordId, idempotencyKey: receipt.recordKey,
      designUnit: receipt.designUnit,
      row: current.find(row => row.idempotencyKey === receipt.recordKey),
    }
    const split = { ...splitBinding, appendReceipt: proofs.get(receipt.recordId) }
    const original = {
      ...scope, demandId: w.source.demandId, recordId: w.recordId, designUnit: receipt.designUnit,
      idempotencyKey: w.idempotencyKey, row: current.find(row => row.idempotencyKey === w.idempotencyKey),
    }
    const originalRef = { recordId: original.recordId, recordVersion: 1 }
    const next = w.nextSource(6)
    const sameDemand = receipt.mode === 'supplement'
    const groups = sameDemand ? [[original, splitBinding]] : [[original], [splitBinding]]
    const comparison = {
      scope, source: next, receipts: [receipt], sources: [w.source],
      demands: groups.map(rows => ({ demandId: rows[0].demandId, activeRecordCount: rows.length, rows })),
    }
    const preview = resolveSelectedDemandCandidates(comparison)
    expect(preview).toMatchObject({ ok: true, selectionRequired: !sameDemand })
    expect(preview.candidates.map((candidate: { basis: number; delta: number }) => [candidate.basis, candidate.delta]))
      .toEqual(sameDemand ? [[5, 1]] : [[2, 4], [5, 1]])
    if (!sameDemand) expect(preview.selected).toBeNull()
    const wanted = preview.candidates.find((candidate: { demandId: string }) => candidate.demandId === receipt.demandId)
    const chosen = resolveSelectedDemandCandidates({ ...comparison, selection: wanted.selection })
    expect(chosen.selected).toMatchObject({ demandId: receipt.demandId, basis: 5, delta: 1 })
    const rows = sameDemand ? [original, split] : [split]
    const source = { ...next, demandId: receipt.demandId, activeRecordCount: rows.length }
    const decision = { mode: 'supplement', references: chosen.selected.references }
    return { planInput: { scope, source, rows, decision }, original, originalRef, next }
  }

  function selectionStores(runtimeHost: boolean) {
    const raw = async (sql: string, params?: unknown[]) => (await client.query<Record<string, unknown>>(sql, params)).rows
    const rawDatabase: DatabaseAPI = {
      query: raw,
      transaction: <T,>(run: (trx: DatabaseTransaction) => Promise<T>) => transaction(() => run({
        query: raw, async commit() { throw new Error('The fixture owns commit') },
        async rollback() { throw new Error('The fixture owns rollback') },
      })),
      model() { throw new Error('The fixture only uses the host transaction') },
    }
    const context = runtimeHost ? createIntegrationSelectedDispatchContext(pluginName, rawDatabase)
      : createIntegrationSelectedAppendContext(pluginName, rawDatabase, allowFixture)
    const host = 'port' in context ? context.port : context
    const db = host.bindStructuredDatabase(createScopedDb({ database: context.database }))
    const store = continuation.createStockPreparationContinuationStore({ db })
    const projectTargetStore = createStockPreparationProjectTargetStore({ db })
    const projectWriteLock = createStockPreparationProjectWriteLock({ db })
    const governance = createStockPreparationRefreshGovernance({ continuationStore: store, projectTargetStore, projectWriteLock })
    const audit = createStockPreparationAuditStore({ db })
    return { raw, db, host, store, projectTargetStore, projectWriteLock, governance, audit }
  }

  async function selectionFixture({ includeDeferred = true, priorSettlement = false, modelIncrement = false, runtimeHost = false } = {}) {
    const w = modelIncrement ? await world('supplement', 4, 'M2', 6) : await world('supplement')
    const { tenantId, projectNo, sheetId, registrationId, operationId } = w.input
    const scope = { tenantId, projectNo, sheetId }
    const scopeKey = sheetWriteScopeKey(sheetId)
    await query(
      `UPDATE integration_stock_prep_project_write_lock
       SET lease_id=NULL, lease_run_id=NULL, lease_purpose=NULL, lease_acquired_at=NULL, lease_expires_at=NULL WHERE scope_key=$1`,
      [scopeKey],
    )
    const otherId = `rec_${randomUUID()}`
    const otherKey = makeIdempotencyKey(projectNo, 'other', 'root', ['root', 'other'])
    const data = { ...w.existingData,
      [w.fieldIdMap.idempotencyKey]: otherKey,
      [w.fieldIdMap.componentSourceId]: 'other',
      [w.fieldIdMap.componentCode]: 'OTHER',
      [w.fieldIdMap.path]: JSON.stringify(['root', 'other']),
    }
    if (includeDeferred) {
      await query('INSERT INTO meta_records(id,sheet_id,data,version) VALUES ($1,$2,$3::jsonb,1)', [otherId, sheetId, JSON.stringify(data)])
    }
    const { raw, db, host, store, projectTargetStore, projectWriteLock, governance, audit } = selectionStores(runtimeHost)
    const desired = new Map([[w.idempotencyKey, modelIncrement ? 6 : 5], [otherKey, 4]])
    const currentHolds = async () => (await w.readCurrent()).flatMap((row: { idempotencyKey: string, totalQuantity: number }) => {
      const ref = pairing.recordRefOf(row)
      const key = row.idempotencyKey
      const after = desired.get(key)
      if (after === undefined) return []
      const hold = { kind: 'content_change', confirmable: false, notConfirmableReason: 'needs_step5',
        subject: { recordId: ref.id, keyDigest: createHash('sha256').update(key).digest('hex') },
        detail: { recordId: ref.id, recordVersion: ref.version, key, reason: 'plm_system_refresh',
          fields: { totalQuantity: { before: row.totalQuantity, after },
            ...(modelIncrement && key === w.idempotencyKey ? { componentSpec: { before: 'M1', after: 'M2' } } : {}),
          }, inContinuation: null, humanColumnsPresent: {} },
      }
      return [{ ...hold, fingerprint: pairing.holdFingerprint(hold) }]
    })
    const sourceContentDigest = 'synthetic-selected-source'
    const generationToken = w.input.writeFence.generationToken
    if (priorSettlement) {
      const priorDigest = 'synthetic-prior-clean-source'
      await store.reconcileHolds({ ...scope, decisionVersionObserved: 0, holds: [],
        computation: { lane: 'small_preview', suspended: false, generationToken, sourceContentDigest: priorDigest },
        settlement: { generationToken, sourceContentDigest: priorDigest,
          sheetMachineDigest: createHash('sha256').update(JSON.stringify(w.existingData)).digest('hex') },
      })
      expect(formalSurfaceVerdict(readProjectRefreshState(await governance.consult(scope)))).toEqual({ allowed: true, reason: null })
    }
    await store.reconcileHolds({ ...scope, decisionVersionObserved: 0,
      holds: await currentHolds(),
      computation: { lane: 'small_preview', suspended: true, generationToken, sourceContentDigest },
    })
    const ctx = { scope, store, audit, projectWriteLock, registrationId, readSheetRows: w.readCurrent,
      consult: await governance.consult(scope), actorId, tenantClaimVerified: true,
      action: { actionId: 'synthetic_pull', projectTarget: { status: 'active' }, source: { externalSystemId: 'synthetic-plm', readPlan: {} } },
      receipts: refreshDecisions.createReadReceiptStore({ storage: new Map() }),
      async lockDecisionRegistrationWithin(trx: unknown) {
        expect(await projectTargetStore.getActiveRegistrationIdWithin(scope, trx)).toBe(registrationId)
      },
    }
    const allow = async () => true
    const { proposal, refresh } = await refreshDecisions.readChangePlanCurrent(ctx, {}, allow)
    const { readReceipt } = await refreshDecisions.listHolds(ctx, {}, allow)
    const selected = ctx.consult.holds.find((hold: { detail: { recordId: string } }) => hold.detail.recordId === w.recordId)
    const deferred = ctx.consult.holds.find((hold: { detail: { recordId: string } }) => hold.detail.recordId === otherId)
    expect(proposal.holdIds).toHaveLength(includeDeferred ? 2 : 1)
    const body = { holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint, planFingerprint: proposal.planFingerprint,
      sourceContentDigest: proposal.sourceContentDigest, decisionVersion: refresh.decisionVersion,
      deferredHoldIds: deferred ? [deferred.id] : [], readReceipt: readReceipt.id }
    const input = { ...w.input, writeFence: await w.nextFence(operationId) }
    const holdTable = continuation.REFRESH_STORE_TABLES.hold
    const stateTable = continuation.REFRESH_STORE_TABLES.state
    const snapshot = async () => ({
      records: (await w.sheetRows()).rows,
      receipts: (await w.receipts()).rows,
      links: await readStockPreparationSelectedHoldReceipts(query, { ...scope, registrationId }),
      holds: await raw(`SELECT id, status, fingerprint, resolution, xmin::text AS tx FROM ${holdTable} WHERE sheet_id=$1 ORDER BY id`, [sheetId]),
      state: await raw(`SELECT decision_version, hold_set_fingerprint, last_computation_suspended, settled_at,
        settled_execution_id, settled_generation_token, settled_sheet_machine_digest, settled_source_content_digest
        FROM ${stateTable} WHERE sheet_id=$1`, [sheetId]),
      audits: await raw(`SELECT mode, subject_id, detail, xmin::text AS tx FROM ${AUDIT_TABLE} WHERE tenant_id=$1 ORDER BY created_at, id`, [tenantId]),
    })
    const observe = async () => {
      const holds = await currentHolds()
      return { complete: true, generationToken, sourceContentDigest, plan: {
        suspended: true, holds, continuation: { suspended: true, changePlan: null, holds: { count: holds.length } },
      } }
    }
    return { w, ctx, body, selected, deferred, input, snapshot, observe, host, db, governance, projectTargetStore,
      async latestContext() { return { ...ctx, consult: await governance.consult(scope) } },
      releaseFixtureLease: () => w.releaseFence(input.writeFence.leaseId),
      async reconcileNext(holds: unknown[], decisionVersionObserved: number, nextDigest: string) {
        return store.reconcileHolds({ ...scope, decisionVersionObserved, holds,
          computation: { lane: 'small_preview', suspended: true, generationToken, sourceContentDigest: nextDigest },
        })
      },
    }
  }

  async function heldArchiveFixture(includeDeferred = false) {
    const s = await selectionFixture({ includeDeferred })
    await s.releaseFixtureLease()
    const { w } = s
    const archive = await archiveFixture(w)
    const { createSelectedRuntimeSource } = requirePlugin(lib + '/stock-preparation-selected-runtime-source.cjs')
    const tableActions = requirePlugin(lib + '/stock-preparation-table-actions.cjs')
    const { PLM_STOCK_PREPARATION_BOM_READ_PLAN } = requirePlugin(lib + '/stock-preparation-bom-expansion.cjs')
    let rejectReceipt = false
    const db = {
      transaction(callback: (trx: object) => Promise<unknown>) {
        return s.db.transaction((trx: { insertOne(table: string, row: object): Promise<unknown> }) => callback({
          ...trx,
          insertOne(table: string, row: object) {
            if (rejectReceipt && table === 'integration_stock_prep_selected_source') throw new Error('Synthetic private receipt rejected')
            return trx.insertOne(table, row)
          },
        }))
      },
    }
    const adapter = createSelectedRuntimeSource({
      db, provisioning: archive.provisioning, recordsApi: archive.recordsApi, permission: 'admin',
      runArchiveWithin: (_trx: object, sourceScope: Parameters<typeof runSelectedArchiveWithin>[1],
        operation: Parameters<typeof runSelectedArchiveWithin>[2]) => runSelectedArchiveWithin(query, sourceScope, operation),
      async readScopes(_trx: object, proofScope: Parameters<typeof readStockPreparationSelectedAppendReceipts>[1]) {
        const result = await readStockPreparationSelectedAppendReceipts(query, proofScope)
        return result.ok ? { receipts: result.receipts, links: await readStockPreparationSelectedHoldReceipts(query, proofScope) } : null
      },
    })
    const scope = { ...s.ctx.scope, registrationId: s.ctx.registrationId }
    const action = {
      actionId: PLM_STOCK_PREPARATION_ACTION_ID,
      source: { kind: 'data-source:sql-readonly', externalSystemId: 'synthetic-plm', readPlan: PLM_STOCK_PREPARATION_BOM_READ_PLAN },
      projectTarget: { projectNo: scope.projectNo, status: 'active' },
      target: w.target,
    }
    const parameters = { projectNo: scope.projectNo }
    const raw = w.archive.planInput.expansionResult
    const rows = raw.rows.map(row => row.depth === 0
      ? { ...row, designUnit: '件', spec: 'ROOT-MODEL', material: 'Synthetic' } : row)
    if (includeDeferred) {
      rows.push({
        ...rows[1], componentSourceId: 'other', componentCode: 'OTHER',
        idempotencyKey: s.deferred.detail.key, path: '["root","other"]', totalQuantity: 4,
      })
    }
    const expansion = { ...raw, rows, summary: { ...raw.summary, rowsExpanded: rows.length } }
    const sourceContentDigest = tableActions.stockPreparationSourceContentDigest(
      tableActions.__internals.buildSourceContentRevision({ action, parameters, expansion }),
    )
    const observed = await s.observe()
    await s.ctx.store.reconcileHolds({
      ...s.ctx.scope, decisionVersionObserved: s.body.decisionVersion, holds: observed.plan.holds,
      computation: { lane: 'small_preview', suspended: true, generationToken: observed.generationToken, sourceContentDigest },
    })
    const input = { action, scope, actorId, parameters, expansion, sourceContentDigest,
      generationToken: observed.generationToken, holdSetFingerprint: s.body.holdSetFingerprint, holds: observed.plan.holds }
    const planned = planBomSnapshotSyncRun({ ...w.archive.planInput, expansionResult: expansion })
    expect(planned.syncRun.status, JSON.stringify(planned.flags)).toBe('succeeded')
    const proof = await s.db.transaction(async (trx: {
      selectOneForUpdate(table: string, where: object): Promise<Record<string, unknown>>
      select(table: string, input: object): Promise<Array<{ kind: string; fingerprint: string }>>
    }) => {
      const where = { tenant_id: scope.tenantId, project_no: scope.projectNo, sheet_id: scope.sheetId }
      const state = await trx.selectOneForUpdate(continuation.REFRESH_STORE_TABLES.state, where)
      const registry = await trx.selectOneForUpdate('integration_stock_prep_project_target', where)
      const holds = await trx.select(continuation.REFRESH_STORE_TABLES.hold, { where: { ...where, status: 'open' }, orderBy: ['id', 'ASC'], limit: 1000 })
      return { state, registry, holds }
    })
    expect(proof.state).toMatchObject({ last_computation_lane: 'small_preview', last_computation_suspended: true,
      last_computation_source_content_digest: sourceContentDigest, last_computation_generation_token: input.generationToken,
      hold_set_fingerprint: input.holdSetFingerprint })
    expect(proof.registry).toMatchObject({ id: scope.registrationId, status: 'active' })
    expect(proof.holds.map(hold => hold.fingerprint).sort())
      .toEqual(input.holds.map((hold: { fingerprint: string }) => hold.fingerprint).sort())
    expect(proof.holds.every(hold => hold.kind === 'content_change')).toBe(true)
    const expectedProjectId = 'stockprep_' + createHash('sha256')
      .update([scope.tenantId, action.actionId, scope.projectNo].join('\n')).digest('hex').slice(0, 32)
    return { s, w, archive, adapter, tableActions, input, scope, action, parameters, expansion, expectedProjectId,
      rejectPrivateReceipt(value: boolean) { rejectReceipt = value },
    }
  }

  const pullPermissions = [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL]
  const fillPermissions = ['multitable:read', 'multitable:write', STOCK_PREP_READ, STOCK_PREP_OPERATE]
  async function seedOperator(tenantId: string, operator: string, tier: 'admin' | 'pull' | 'fill' = 'admin') {
    await query("INSERT INTO roles(id,name) VALUES ('admin','Synthetic admin') ON CONFLICT DO NOTHING")
    await query(`INSERT INTO users(id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
      VALUES ($1,$1,$2,'Synthetic stock preparer','synthetic-only','user',false,true,'activated')`, [operator, operator + '@example.test'])
    await query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES ($1,$2,true)', [operator, tenantId])
    if (tier !== 'admin') {
      const role = 'stock-prep_' + tier + '_' + randomUUID()
      await query('INSERT INTO roles(id,name) VALUES ($1,$1)', [role])
      await query('INSERT INTO user_roles(user_id,role_id) VALUES ($1,$2)', [operator, role])
      for (const code of tier === 'pull' ? pullPermissions : fillPermissions) {
        await query('INSERT INTO role_permissions(role_id,permission_code) VALUES ($1,$2)', [role, code])
      }
    } else {
      await query("INSERT INTO user_roles(user_id,role_id) VALUES ($1,'admin')", [operator])
    }
  }

  it.each([
    { archive: 'true', writer: 'true' },
    { archive: 'false', writer: 'true' },
    { archive: 'true', writer: ' TRUE ' },
  ])('holds the canonical fence while a leased dispatch observes the project sheet (archive=$archive writer=$writer)', async ({ archive, writer }) => {
    const { input } = await world('supplement')
    const { db, host } = selectionStores(true)
    const scope = { ...input, actorId: randomUUID() }
    await seedOperator(scope.tenantId, scope.actorId)
    const other = new Client({ connectionString: isolatedDatabase(), ssl: false, connectionTimeoutMillis: 5000 })
    await other.connect()
    const available = async () => (await other.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired', [canonicalSheetFenceKey(scope.sheetId)],
    )).rows[0].acquired
    try {
      vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', archive)
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', writer)
      await db.transaction(async (tx: object) => {
        await host.lockWriteLeaseWithin(tx, input)
        await host.readProjectWithin(tx, scope, async () => {
          expect(await available()).toBe(false)
        })
        expect(await available()).toBe(false)
      })
      expect(await available()).toBe(true)
      await db.transaction((tx: object) => host.readProjectWithin(tx, scope, async () => {
        expect(await available()).toBe(true)
      }))
    } finally {
      vi.unstubAllEnvs()
      await other.end()
    }
  })

  it.each(['false', 'true'])('keeps the dispatch row shared but leaves the cleanup fence available with the writer off (archive=%s)', async (archive) => {
    const { input } = await world('supplement')
    const { db, host } = selectionStores(true)
    const scope = { ...input, actorId: randomUUID() }
    await seedOperator(scope.tenantId, scope.actorId)
    const cleanup = new Client({ connectionString: isolatedDatabase(), ssl: false, connectionTimeoutMillis: 5000 })
    await cleanup.connect()
    const probe = async (held: boolean) => {
      await cleanup.query('BEGIN')
      try {
        // A waiting canonical fence must fail the test, even if the row would also be busy.
        await cleanup.query("SET LOCAL statement_timeout = '2s'")
        await cleanup.query('SET LOCAL lock_timeout = 0')
        await prepareArchiveWriterBlockCleanupTransaction(on(cleanup), scope.sheetId)
        if (held) {
          // SHARE admits another SHARE, unlike UPDATE, but conflicts with NO KEY UPDATE, unlike KEY SHARE.
          await cleanup.query('SAVEPOINT lock_mode')
          const shared = await cleanup.query('SELECT id FROM public.meta_sheets WHERE id=$1 FOR SHARE NOWAIT', [scope.sheetId])
          expect(shared.rows).toEqual([{ id: scope.sheetId }])
          await expect(cleanup.query('SELECT id FROM public.meta_sheets WHERE id=$1 FOR NO KEY UPDATE NOWAIT', [scope.sheetId]))
            .rejects.toMatchObject({ code: '55P03' })
          await cleanup.query('ROLLBACK TO SAVEPOINT lock_mode')
        }
        const lock = cleanup.query('SELECT id FROM public.meta_sheets WHERE id=$1 FOR UPDATE NOWAIT', [scope.sheetId])
        if (held) await expect(lock).rejects.toMatchObject({ code: '55P03' })
        else expect((await lock).rows).toEqual([{ id: scope.sheetId }])
      } finally {
        await cleanup.query('ROLLBACK')
      }
    }
    try {
      vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', archive)
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'false')
      await db.transaction(async (tx: object) => {
        await host.lockWriteLeaseWithin(tx, input)
        const observed = await host.readProjectWithin(tx, scope, async () => {
          await probe(true)
          return scope.sheetId
        })
        expect(observed).toBe(scope.sheetId)
      })
      await probe(false)
    } finally {
      vi.unstubAllEnvs()
      await cleanup.end()
    }
  })

  async function firstRegisteredWrite(layout: 1 | 2 | 3 | 'parent-child',
    { sharedTenantId, initialUsage = 2, enableSelectedReductions = false }: {
      sharedTenantId?: string; initialUsage?: number; enableSelectedReductions?: boolean
    } = {}) {
    const { tenantId, projectNo, sheetId, registrationId, projectId, objectId, fieldIdMap } = await provisionProject(sharedTenantId)
    const { db, host, store, audit, projectTargetStore, governance, projectWriteLock } = selectionStores(true)
    // Fault injection after the transactional audit and before the final principal check.
    type AuditEvent = { tenantId: string; actor: string; subjectId?: string; detail?: { operation?: string } }
    const rehearsal: { afterVerification?: (event: AuditEvent) => Promise<void>; afterReduction?: () => Promise<void> } = {}
    const testAudit = {
      ...audit,
      async appendWithin(trx: unknown, event: AuditEvent) {
        const inserted = await audit.appendWithin(trx, event)
        if (event.detail?.operation === 'selected_reduction_preflight') await rehearsal.afterVerification?.(event)
        if (event.detail?.operation === 'selected_reduction_applied') await rehearsal.afterReduction?.()
        return inserted
      },
    }
    const { recordsApi, provisioning: archiveProvisioning } = await archivePorts(projectId)
    const provisioning = { ...archiveProvisioning, getObjectSheetId, getObjectViewId }
    const readProjectWithin = vi.fn(host.readProjectWithin)
    const operator = 'synthetic-first-' + randomUUID()
    await seedOperator(tenantId, operator)
    await query(`UPDATE integration_stock_prep_project_target
      SET pilot_enabled_at=now(), pilot_enabled_by=$2, pilot_readiness_version=1 WHERE id=$1`, [registrationId, operator])
    const { consumableMap } = requirePlugin(lib + '/../__tests__/support/consumable-storage.cjs')
    const { createSelectedRuntimeSource } = requirePlugin(lib + '/stock-preparation-selected-runtime-source.cjs')
    const { createSelectedOriginalArchive } = requirePlugin(lib + '/stock-preparation-selected-original-archive.cjs')
    const { createSelectedRuntimeDispatch } = requirePlugin(lib + '/stock-preparation-selected-runtime-dispatch.cjs')
    const { PLM_STOCK_PREPARATION_BOM_READ_PLAN: base } = requirePlugin(lib + '/stock-preparation-bom-expansion.cjs')
    const fixture = requirePlugin(lib + '/../__tests__/support/stock-preparation-continuation-fixtures.cjs')
    const { createSourceAdapter } = requirePlugin(lib + '/../__tests__/support/stock-preparation-demand-evidence-golden-harness.cjs')
    const readPlan = { ...base, part: { ...base.part, specField: 'Spec', designUnitField: 'Unit' } }
    const components = ['part', 'other', 'extra'].slice(0, layout === 'parent-child' ? 3 : layout)
    const initialCount = components.length + 1
    const children = (...ids: string[]) => ids.map(part => ({ part, usage: initialUsage }))
    const data = fixture.project({ projectNo, orders: [{ part: 'root', qty: 1 }],
      boms: layout === 'parent-child'
        ? { root: children('part', 'extra'), part: children('other') }
        : { root: children(...components) },
      parts: [fixture.part('root', 'ROOT', 'Assembly', { Material: 'Synthetic', Spec: 'ROOT-MODEL', Unit: '件' }),
        ...components.map(part => fixture.part(part, part.toUpperCase(), 'Synthetic-' + part,
          // The nested assembly must match the fixture's case-sensitive BOM head version.
          { Material: 'Synthetic', SysVer: layout === 'parent-child' ? 'V1' : 'v1', Spec: 'M1', Unit: '件' }))] })
    const routes = new Map<string, unknown>()
    let fencedCreates = 0
    const records = { ...recordsApi, supportsWriteFence: true, supportsFilterValueLists: true,
      queryRecords: vi.fn(recordsApi.queryRecords),
      async createRecord(input: Parameters<typeof recordsApi.createRecord>[0] & { writeFence: unknown }) {
        const fence = resolvePluginWriteFence(pluginName, input.writeFence)
        if (!fence || input.sheetId !== sheetId) throw new Error('Expected the active project write lease')
        return transaction(async () => {
          await assertPluginWriteFence(query, fence)
          const row = await recordsApi.createRecord(input)
          fencedCreates++
          return row
        })
      },
      async patchRecord(input: Parameters<typeof recordsApi.patchRecord>[0] & { writeFence: unknown }) {
        const fence = resolvePluginWriteFence(pluginName, input.writeFence)
        if (!fence || input.sheetId !== sheetId) throw new Error('Expected the active project write lease')
        return transaction(async () => {
          await assertPluginWriteFence(query, fence)
          return recordsApi.patchRecord(input)
        })
      },
    }
    const runArchiveWithin = vi.fn(host.runArchiveWithin)
    const options = { db, recordsApi: records, provisioning, permission: 'admin',
      runArchiveWithin, readScopes: host.readScopes }
    const currentArchive = createSelectedRuntimeSource(options)
    const originalArchive = createSelectedOriginalArchive(options)
    // Count actual reader pages per runtime checkout, separately from the public
    // sheet scan for the manual review and the whole-plan confirmation guard.
    const scans: string[][] = []
    const runtimeRead = vi.fn((...[tx, scope, observe]: Parameters<typeof host.readProjectWithin>) =>
      host.readProjectWithin(tx, scope, reader => {
        const sheets: string[] = []
        scans.push(sheets)
        return observe({ ...reader, queryRecords(input) {
          sheets.push(input.sheetId)
          return reader.queryRecords(input)
        } })
      }))
    const runtime = createSelectedRuntimeDispatch({ db, host: { ...host, readProjectWithin: runtimeRead }, currentArchive, originalArchive })
    const selectedDispatch = { ...runtime, capture: currentArchive.capture, sandboxOnly: true,
      originalArchive: { transaction: db.transaction, runArchiveWithin: host.runArchiveWithin, readProjectWithin } }
    const deploymentObjectId = 'plm_stock_preparation_sandbox_synthetic_env'
    const stockPreparationTableActions = [{ actionId: PLM_STOCK_PREPARATION_ACTION_ID,
      source: { externalSystemId: 'synthetic-plm', kind: 'data-source:sql-readonly', readPlan },
      target: { sheetId: 'sheet_env_synthetic', objectId: deploymentObjectId, keyField: 'idempotencyKey', fieldIdMap: {} } }]
    const storage = consumableMap()
    const sourceAdapter = createSourceAdapter(data)
    // Exercise the same config resolver as plugin activation. Pass its result intact so
    // permission changes are visible to the final access check inside the transaction.
    vi.stubEnv(PROJECT_SHEETS_ENABLED_ENV, 'true')
    vi.stubEnv('MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED', 'true')
    vi.stubEnv('STOCK_PREP_SANDBOX_MODE', 'true')
    vi.stubEnv('STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS', deploymentObjectId)
    vi.stubEnv('STOCK_PREP_SANDBOX_CAPTURE_SELECTED_DISPATCH_PREVIEWS_ENABLED', 'true')
    vi.stubEnv('STOCK_PREP_SANDBOX_SELECTED_REDUCTIONS_ENABLED', enableSelectedReductions ? 'true' : 'false')
    vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON', JSON.stringify(stockPreparationTableActions))
    registerIntegrationRoutes({
      context: { storage, services: { stockPreparationSelectedDispatchHost: { ...host, readProjectWithin } }, api: {
        http: { addRoute(method: string, path: string, handler: unknown) { routes.set(`${method} ${path}`, handler) } },
        multitable: { records, provisioning },
      }, config: resolvePluginRuntimeConfig(pluginName) },
      services: {
        ...baseServices(sourceAdapter), stockPreparationAuditStore: testAudit,
        stockPreparationProjectTargetStore: projectTargetStore, stockPreparationRefreshGovernance: governance,
        stockPreparationContinuationStore: store, stockPreparationProjectWriteLock: projectWriteLock,
        stockPreparationPackInstallStore: requirePlugin(lib + '/stock-preparation-pack-install-store.cjs').createStockPreparationPackInstallStore({ db }),
        stockPreparationPullBatchStore: requirePlugin(lib + '/stock-preparation-pull-batch-store.cjs').createStockPreparationPullBatchStore({ db }),
        stockPreparationComponentRulingStore: requirePlugin(lib + '/stock-preparation-component-ruling-store.cjs').createStockPreparationComponentRulingStore({ db }),
        stockPreparationGovernedSheetProbe: requirePlugin(lib + '/stock-preparation-governed-sheet-probe.cjs')
          .createStockPreparationGovernedSheetProbe({ continuationStore: store, projectTargetStore }),
        stockPreparationSelectedDispatchHistory: {
          transaction: db.transaction, readWithin: host.readBatchHistory, listWithin: host.listProjectBatches,
          readReductionsWithin: host.readReductionHistory, findReductionWithin: host.findReductionWithin,
        },
        stockPreparationSelectedDispatch: selectedDispatch,
        tenantPrincipalDirectory: {
          async verifyTenantMembership(input: { tenantId: string; userId: string }) {
            const active = await query('SELECT 1 FROM user_orgs WHERE user_id=$1 AND org_id=$2 AND is_active', [input.userId, input.tenantId])
            return { member: active.rows.length === 1 }
          },
        },
      },
    })
    const user = { id: operator, tenantId, roles: ['admin'], permissions: ['integration:admin', STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] }
    const post = (step: string, body: object) => callRegisteredRoute(routes, 'POST', '/api/integration/table-actions/:actionId/' + step,
      { user,
        body: { parameters: { projectNo }, ...body }, query: step === 'mvp-persist' ? {} : { tenantId },
        authenticatedTenantId: tenantId, params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID } })
    const stockRows = () => client.query<{ id: string; version: number; data: Record<string, unknown> }>(
      'SELECT id,version,data FROM meta_records WHERE sheet_id=$1 ORDER BY id', [sheetId])
    expect((await stockRows()).rows).toHaveLength(0)
    const planned = await post('dry-run', {})
    expect(planned.statusCode, JSON.stringify(planned.body.error)).toBe(200)
    expect(planned.body.data.status).toBe('ready')
    const applied = await post('apply', { confirm: { dryRunToken: planned.body.data.dryRunToken } })
    expect(applied.statusCode, JSON.stringify(applied.body.error)).toBe(200)
    expect(applied.body.data.status, JSON.stringify(applied.body.data.counts)).toBe('succeeded')
    expect(fencedCreates).toBe(initialCount)
    const landed = (await stockRows()).rows
    expect(landed).toHaveLength(initialCount)
    expect(landed).toContainEqual(expect.objectContaining({ data: expect.objectContaining({
      [fieldIdMap.componentCode]: 'PART', [fieldIdMap.rawQuantity]: initialUsage,
      [fieldIdMap.totalQuantity]: initialUsage, [fieldIdMap.componentSpec]: 'M1',
    }) }))
    const { sourceScopeDigest, sourceContentDigest } = applied.body.data
    const receipt = async () => (await client.query<{
      source_batch_id: string; source_version: string; source_content_digest: string; occurrence_digest: string; tx: string
    }>(`SELECT source_batch_id,source_version,source_content_digest,occurrence_digest,xmin::text AS tx
      FROM integration_stock_prep_selected_source WHERE registration_id=$1 ORDER BY source_version`, [registrationId])).rows
    const state = async () => (await query(`SELECT settled_at,settled_execution_id,settled_source_content_digest,version
      FROM integration_stock_prep_refresh_state WHERE sheet_id=$1`, [sheetId])).rows
    const beforeArchive = await state()
    expect(beforeArchive).toMatchObject([{ settled_at: null, settled_execution_id: null, settled_source_content_digest: null }])
    expect(await receipt()).toEqual([])
    const persist = () => post('mvp-persist', { sourceScopeDigest, sourceContentDigest })
    const review = (method: 'GET' | 'POST', suffix: string, body?: object) => callRegisteredRoute(routes, method,
      '/api/integration/stock-preparation/projects/:projectNo/refresh/' + suffix,
      { user, body, authenticatedTenantId: tenantId, params: { projectNo } })
    const readAdvice = async (query?: { recordLimit: string, recordCursor: string }) => {
      const before = scans.length
      const result = await callRegisteredRoute(routes, 'GET',
        '/api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/current',
        { user, authenticatedTenantId: tenantId, params: { projectNo }, query })
      expect(result.statusCode, JSON.stringify(result.body.error)).toBe(200)
      expect(scans.slice(before)).toEqual([[sheetId]])
      return result.body.data
    }
    const businessProjectId = 'stockprep_' + createHash('sha256')
      .update([tenantId, PLM_STOCK_PREPARATION_ACTION_ID, projectNo].join('\n')).digest('hex').slice(0, 32)
    const readBatch = (snapshotBatchId: string, suffix: 'dispatch-history' | 'received-lines') => callRegisteredRoute(routes, 'GET',
      '/api/integration/stock-preparation/snapshot-batches/:snapshotBatchId/' + suffix, {
        user, authenticatedTenantId: tenantId, params: { snapshotBatchId }, query: { projectId: businessProjectId },
      })
    const readLedger = (): ReturnType<typeof host.readScopes> => db.transaction((trx: object) => host.readScopes(trx,
      { tenantId, projectNo, sheetId, registrationId, actorId: operator }))
    return { tenantId, projectNo, sheetId, registrationId, projectId, objectId, fieldIdMap, db, host, governance, data,
      routes, user, operator, stockRows, post, landed, receipt, persist, state, beforeArchive, sourceContentDigest, review, readBatch, readLedger,
      readProjectWithin, publicQueryRecords: records.queryRecords, runtimeRead, readAdvice, selectedDispatch, runArchiveWithin,
      storage, sourceAdapter, stockPreparationTableActions, rehearsal }
  }

  async function firstRegisteredPull(...args: Parameters<typeof firstRegisteredWrite>) {
    const { persist, state, beforeArchive, sourceContentDigest, ...project } = await firstRegisteredWrite(...args)
    const { receipt, stockRows, landed } = project
    const saved = await persist()
    expect(saved.statusCode, JSON.stringify(saved.body.error)).toBe(201)
    const captured = await receipt()
    expect(captured).toMatchObject([{ source_content_digest: sourceContentDigest, source_batch_id: expect.any(String) }])
    expect(Number(captured[0].source_version)).toBe(1)
    const replay = await persist()
    expect(replay.statusCode, JSON.stringify(replay.body.error)).toBe(200)
    expect(replay.body.data.status).toBe('skipped_existing')
    expect(await receipt()).toEqual(captured)
    expect(await state()).toEqual(beforeArchive)
    expect((await stockRows()).rows).toEqual(landed)
    return { ...project, captured }
  }

  it.each(['committed', 'skipped', 'rolled back'])('reports registered intake only after the original receipt commits (%s)', async mode => {
    try {
      const project = await firstRegisteredWrite(1)
      const { persist, receipt, readProjectWithin, selectedDispatch, host, sourceContentDigest } = project
      const failure = 'Synthetic private original archive failure'
      const expectArchive = (result: Awaited<ReturnType<typeof persist>>, persisted: boolean, registered: boolean) => {
        expect(result.statusCode, JSON.stringify(result.body.error)).toBe(persisted ? 201 : 200)
        expect(result.body.data).toStrictEqual({
          status: persisted ? 'created' : 'skipped_existing', persisted,
          created: expect.objectContaining(persisted ? { batch: 1, run: 1, lines: 2 } : { batch: 0, run: 0, lines: 0 }),
          source: expect.any(Object), batchIdentity: expect.any(Object), evidence: expect.any(Object),
          ...(registered ? { registeredIntakeAvailable: true } : {}),
        })
      }
      let attempted: Awaited<ReturnType<typeof receipt>> = []
      if (mode === 'skipped') readProjectWithin.mockResolvedValueOnce(null)
      if (mode === 'rolled back') {
        // Abort on the same checkout after the real insert and before the private transaction commits.
        vi.spyOn(selectedDispatch.originalArchive, 'runArchiveWithin').mockImplementationOnce((trx, scope, operation) =>
          host.runArchiveWithin(trx, scope, async api => {
            await operation(api)
            attempted = await receipt()
            throw new Error(failure)
          }))
      }
      const saved = await persist()
      expectArchive(saved, true, mode === 'committed')
      if (mode === 'rolled back') expect(attempted).toMatchObject([{ source_content_digest: sourceContentDigest }])
      expect(await receipt()).toHaveLength(mode === 'committed' ? 1 : 0)
      const physical = await physicalVersions(project.projectId)
      // Only a replay that actually repairs the missing receipt proves availability again.
      const replay = await persist()
      expectArchive(replay, false, mode !== 'committed')
      const captured = await receipt()
      expect(captured).toMatchObject([{ source_content_digest: sourceContentDigest, source_batch_id: expect.any(String) }])
      expect(await physicalVersions(project.projectId)).toEqual(physical)
      expect(await project.state()).toEqual(project.beforeArchive)
      for (const result of [saved, replay]) {
        const response = JSON.stringify(result.body)
        for (const value of [failure, project.tenantId, project.sheetId, project.projectNo, project.registrationId,
          project.operator, captured[0].source_batch_id, captured[0].occurrence_digest]) {
          expect(response).not.toContain(value)
        }
      }
    } finally { vi.unstubAllEnvs() }
  })

  async function batchReader({ routes, tenantId, projectNo }: Awaited<ReturnType<typeof firstRegisteredPull>>) {
    const reader = { id: 'synthetic-reader-' + randomUUID(), tenantId, roles: ['user'], permissions: pullPermissions }
    await seedOperator(tenantId, reader.id, 'pull')
    const listBatches = () => callRegisteredRoute(routes, 'GET',
      '/api/integration/stock-preparation/projects/:projectNo/snapshot-batches',
      { user: reader, authenticatedTenantId: tenantId, params: { projectNo }, query: { page: '0' } })
    // Role grants alone must not pass the live namespace admission check.
    expect((await listBatches()).statusCode).toBe(403)
    await query(`INSERT INTO user_namespace_admissions (user_id, namespace, enabled, source)
      VALUES ($1, 'stock-prep', true, 'test_fixture')`, [reader.id])
    const detail = (snapshotBatchId: string, suffix: 'dispatch-history' | 'received-lines' | 'changes') =>
      callRegisteredRoute(routes, 'GET', '/api/integration/stock-preparation/snapshot-batches/:snapshotBatchId/' + suffix,
        { user: reader, authenticatedTenantId: tenantId, params: { snapshotBatchId }, query: suffix === 'changes' ? { page: '0' } : {} })
    return { reader, listBatches, detail }
  }

  async function swapRegistration({ tenantId, projectNo, sheetId }: Awaited<ReturnType<typeof firstRegisteredPull>>,
    from: string, to: string) {
    const changed = await query(`UPDATE integration_stock_prep_project_target SET id=$1
      WHERE id=$2 AND tenant_id=$3 AND project_no=$4 AND sheet_id=$5 AND status='active' RETURNING id`,
    [to, from, tenantId, projectNo, sheetId])
    expect(changed.rows).toEqual([{ id: to }])
  }

  // Include the actual BOM archive and live sheet, excluding the audit rows these reads must append.
  async function physicalVersions(projectId: string) {
    return (await client.query<{ sheet_id: string; id: string; version: number; tx: string }>(`SELECT r.sheet_id, r.id, r.version, r.xmin::text AS tx
      FROM meta_records r JOIN plugin_multitable_object_registry o ON o.sheet_id=r.sheet_id
      WHERE o.plugin_name=$1 AND o.project_id=$2 ORDER BY r.sheet_id,r.id`, [pluginName, projectId])).rows
  }

  async function checkHistoricReturn(project: Awaited<ReturnType<typeof firstRegisteredPull>>, batchId: string, history: unknown) {
    const { projectNo, sheetId, projectId, registrationId } = project
    const { listBatches, detail } = await batchReader(project)
    const before = await physicalVersions(projectId)
    expect(before.length).toBeGreaterThan((await project.stockRows()).rows.length)
    const listed = await listBatches()
    expect(listed.statusCode).toBe(200)
    expect(listed.body.data).toEqual({ batches: (await project.receipt()).reverse().map(source =>
      ({ snapshotBatchId: source.source_batch_id, snapshotVersion: Number(source.source_version) })), page: { index: 0, next: null } })
    const exact = listed.body.data.batches.find((item: { snapshotBatchId: string }) => item.snapshotBatchId === batchId)
    expect(exact).toEqual({ snapshotBatchId: batchId, snapshotVersion: 2 })
    const reopen = () => detail(exact.snapshotBatchId, 'dispatch-history')
    const dispatched = await reopen()
    expect(dispatched.statusCode).toBe(200)
    expect(dispatched.body.data).toEqual(history)
    expect(dispatched.body.data.registeredTarget).toEqual({ projectNo, sheetId, registrationId })

    // Simulate a replacement registration on the exact same project and sheet.
    const replacement = 'registration-' + randomUUID()
    await swapRegistration(project, registrationId, replacement)
    try {
      expect(await listBatches()).toMatchObject({ statusCode: 200, body: { data: { batches: [], page: { index: 0, next: null } } } })
      const stale = await reopen()
      expect(stale.statusCode).toBe(200)
      expect(stale.body.data).toEqual({ ...exact, dispatchedCount: 0, rows: [] })
      const lines = await detail(batchId, 'received-lines')
      expect(lines.statusCode).toBe(404)
      expect(lines.body.data).toBeUndefined()
    } finally { await swapRegistration(project, replacement, registrationId) }
    expect((await listBatches()).body.data).toEqual(listed.body.data)
    expect((await reopen()).body.data).toEqual(history)
    expect(await physicalVersions(projectId)).toEqual(before)
  }

  function businessCellsFor(fields: Record<string, string>, recordId: string) {
    const runFields = new Set([fields.lastPlmRefreshRunId, fields.lastPlmRefreshAt,
      fields.lastPlmRefreshDecision, fields.lastPlmConflictSummary])
    return (rows: { id: string; data: Record<string, unknown> }[]) => {
      const row = rows.find(item => item.id === recordId)
      if (!row) throw new Error('The original part disappeared')
      return Object.fromEntries(Object.entries(row.data).filter(([id]) => !runFields.has(id)))
    }
  }

  // Anchor the expected times to the original archive member, its plan and the exact successful run.
  async function readAppliedPlan(registrationId: string, batchId: string, planId: string) {
    const tables = continuation.REFRESH_STORE_TABLES
    const { rows } = await client.query<{
      confirmed_at: Date; written_at: Date; reviewed_at: Date | null; execution_id: string
    }>(`SELECT p.status, p.confirmed_by, p.confirmed_at, p.written_at, p.reviewed_by, p.reviewed_at,
        p.review_conclusion, p.execution_id, e.status AS execution
      FROM integration_stock_prep_selected_source s
      JOIN LATERAL (SELECT jsonb_agg(m.hold_id) AS ids FROM integration_stock_prep_selected_source_member m
        WHERE m.registration_id=s.registration_id AND m.state_id=s.state_id
          AND m.source_content_digest=s.source_content_digest AND m.occurrence_digest=s.occurrence_digest) a ON true
      JOIN ${tables.changePlan} p ON p.sheet_id=s.sheet_id AND p.source_content_digest=s.source_content_digest
        AND p.hold_ids @> a.ids AND p.hold_ids <@ a.ids
      JOIN ${tables.execution} e ON e.id=p.execution_id AND e.refresh_binding->>'changePlanId'=p.id
        AND e.finished_at=p.written_at
      WHERE s.registration_id=$1 AND s.source_batch_id=$2 AND p.id=$3`, [registrationId, batchId, planId])
    expect(rows).toHaveLength(1)
    return rows[0]
  }

  async function checkReceivedHistoryAccess(
    project: Awaited<ReturnType<typeof firstRegisteredPull>>, snapshotBatchId: string, expected: object,
  ) {
    const { routes, tenantId, registrationId } = project
    const { reader, detail } = await batchReader(project)
    const received = () => detail(snapshotBatchId, 'received-lines')
    const allowed = await received()
    expect(allowed.statusCode).toBe(200)
    expect(allowed.body.data).toEqual(expected)
    const wrongProject = await callRegisteredRoute(routes, 'GET',
      '/api/integration/stock-preparation/snapshot-batches/:snapshotBatchId/received-lines', {
        user: reader, authenticatedTenantId: tenantId, params: { snapshotBatchId }, query: { projectId: 'other-synthetic-project' },
      })
    expect(wrongProject.statusCode).toBe(404)
    expect(wrongProject.body.data).toBeUndefined()

    // Same project number and physical sheet, but a replacement registration cannot read this batch.
    const replacement = 'registration-' + randomUUID()
    await swapRegistration(project, registrationId, replacement)
    try {
      const stale = await received()
      expect(stale.statusCode).toBe(404)
      expect(stale.body.data).toBeUndefined()
    } finally { await swapRegistration(project, replacement, registrationId) }
    expect((await received()).body.data).toEqual(expected)

    // The request still carries the same PULL permissions. Recheck live namespace admission on every read.
    const admission = (enabled: boolean) => query(`UPDATE user_namespace_admissions SET enabled=$2
      WHERE user_id=$1 AND namespace='stock-prep' AND source='test_fixture' RETURNING enabled`, [reader.id, enabled])
    try {
      expect((await admission(false)).rows).toEqual([{ enabled: false }])
      const denied = await received()
      expect(denied.statusCode).toBe(403)
      expect(denied.body.data).toBeUndefined()
    } finally { await admission(true) }
    expect((await received()).body.data).toEqual(expected)
  }

  async function latestQuantityReview(project: Awaited<ReturnType<typeof firstRegisteredPull>>, query: Record<string, string> = {},
    user = project.user, projectNo = project.projectNo) {
    const sourceRead = vi.spyOn(project.sourceAdapter, 'read')
    const persist = vi.spyOn(project.storage, 'set')
    const publicReads = project.publicQueryRecords.mock.calls.length
    try {
      const result = await callRegisteredRoute(project.routes, 'GET',
        '/api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/current', {
          user, authenticatedTenantId: project.tenantId, params: { projectNo },
          query: { tenantId: project.tenantId, quantityReview: 'latest', ...query },
        })
      // Reopening must not query the source or mint a read receipt, even for a written change plan.
      expect(sourceRead).not.toHaveBeenCalled()
      // The physical BOM archives are read separately. The main sheet uses the authorized host checkout.
      expect(project.publicQueryRecords.mock.calls.slice(publicReads).some(([input]) => input.sheetId === project.sheetId)).toBe(false)
      expect(persist.mock.calls.some(([key]) => String(key).startsWith(refreshDecisions.READ_RECEIPT_KEY_PREFIX))).toBe(false)
      return result
    } finally {
      sourceRead.mockRestore()
      persist.mockRestore()
    }
  }

  async function expectEmptyQuantityReview(project: Awaited<ReturnType<typeof firstRegisteredPull>>) {
    const result = await latestQuantityReview(project)
    expect(result.statusCode, JSON.stringify(result.body.error)).toBe(200)
    expect(result.body.data).toStrictEqual({ rows: [] })
  }

  async function revokeDuringAdvice(project: Awaited<ReturnType<typeof firstRegisteredPull>>, expectedRecords = 2) {
    const { host, operator, runtimeRead, review } = project
    const other = new Client({ connectionString: isolatedDatabase(), ssl: false, connectionTimeoutMillis: 5000, lock_timeout: 2000 })
    await other.connect()
    let revoked = false
    let refusal: unknown
    try {
      runtimeRead.mockClear()
      runtimeRead.mockImplementationOnce((tx, scope, observe) => host.readProjectWithin(tx, scope, async reader => {
        const result = await observe(reader)
        // The HTTP actor still has its original grants. Commit the live RBAC change
        // from another connection before the host rechecks the completed read.
        const removed = await other.query("DELETE FROM user_roles WHERE user_id=$1 AND role_id='admin'", [operator])
        revoked = removed.rowCount === 1
        return result
      }).catch(error => {
        refusal = error
        throw error
      }))
      const manual = await review('GET', 'change-plans/current')
      expect(revoked).toBe(true)
      expect(runtimeRead).toHaveBeenCalledTimes(1)
      expect(refusal).toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_NOT_ALLOWED', status: 403 })
      expect(manual.statusCode).toBe(200)
      expect(manual.body.data.proposal.records).toHaveLength(expectedRecords)
      expect(manual.body.data).not.toHaveProperty('selectedDispatch')
      expect(manual.body.data).not.toHaveProperty('restoredQuantityReviews')
      expect(manual.body.data).not.toHaveProperty('restoredQuantityReviewContext')
    } finally {
      try {
        if (revoked) await other.query("INSERT INTO user_roles(user_id,role_id) VALUES ($1,'admin')", [operator])
      } finally { await other.end() }
    }
  }

  // Exercise both the early archive admission and the final writer-only check through the registered HTTP routes.
  async function expectRecoveryRefusal(sheetId: string, archive: boolean, post: () => Promise<{ statusCode: number; body: unknown }>) {
    const priorArchive = process.env.MULTITABLE_RECOVERY_ARCHIVE_ENABLED
    const priorFence = process.env.MULTITABLE_ENABLE_WRITER_FENCE
    const blocked = await query(`UPDATE meta_sheets SET recovery_writer_state='applying'
      WHERE id=$1 AND recovery_writer_state IS NULL RETURNING id`, [sheetId])
    expect(blocked.rows).toHaveLength(1)
    try {
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
      vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', String(archive))
      const response = await post()
      expect(response.statusCode).toBe(409)
      expect(response.body).toEqual({ ok: false, error: {
        code: 'RECOVERY_IN_PROGRESS', message: expect.any(String), details: { partial: false },
      } })
      expect(JSON.stringify(response.body)).not.toContain(sheetId)
    } finally {
      vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', priorArchive)
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', priorFence)
      await query("UPDATE meta_sheets SET recovery_writer_state=NULL WHERE id=$1 AND recovery_writer_state='applying'", [sheetId])
    }
  }

  it('binds advisory name and version levels to each registered order without changing quantity or identity gates', async () => {
    const { assessProposalRecord, proposalPageGuard, proposalFieldLevels } =
      await import('../../../../apps/web/src/services/integration/stockPreparation/proposalDisposition')
    const { evaluateDisposition } =
      await import('../../../../apps/web/src/services/integration/stockPreparation/materialDisposition')
    try {
      const standard = await firstRegisteredPull(2)
      const custom = await firstRegisteredPull(2, { sharedTenantId: standard.tenantId })
      const { tenantId, routes, user } = standard
      expect(custom.registrationId).not.toBe(standard.registrationId)
      expect(custom.sheetId).not.toBe(standard.sheetId)
      const puller = { id: 'synthetic-rules-' + randomUUID(), tenantId, roles: ['user'], permissions: pullPermissions }
      await seedOperator(tenantId, puller.id, 'pull')
      await query(`INSERT INTO user_namespace_admissions (user_id, namespace, enabled, source)
        VALUES ($1, 'stock-prep', true, 'test_fixture')`, [puller.id])
      const settings = (projectNo: string, body?: object, actor = user) => callRegisteredRoute(routes, body ? 'POST' : 'GET',
        '/api/integration/stock-preparation/projects/:projectNo/target/material-change-rules',
        { user: actor, authenticatedTenantId: tenantId, params: { projectNo }, body })
      const active = { preset: 'custom', name: 'Synthetic revision policy', overrides: { name_changed: 'log', version_changed: 'must' } }
      const save = { expectedTargetId: custom.registrationId, expectedVersion: 0, rules: { active, saved: [active] } }
      expect((await settings(custom.projectNo, save, puller)).statusCode).toBe(403)
      expect((await settings(standard.projectNo, save)).statusCode).toBe(409)
      for (const type of ['quantity_changed', 'component_code_changed']) {
        const weaker = { ...active, overrides: { [type]: 'log' } }
        expect((await settings(custom.projectNo, { ...save, rules: { active: weaker, saved: [] } })).statusCode).toBe(400)
      }
      // Save a named copy first. Applying it is a separate versioned edit by the administrator.
      const defaults = (await settings(custom.projectNo)).body.data.rules.active
      const draft = await settings(custom.projectNo, { ...save, rules: { active: defaults, saved: [active] } })
      expect(draft.body.data).toMatchObject({ written: true, rules: { active: defaults, saved: [active] }, version: 1 })
      const written = await settings(custom.projectNo, { ...save, expectedVersion: draft.body.data.version })
      expect(written.statusCode, JSON.stringify(written.body.error)).toBe(200)
      expect(written.body.data).toMatchObject({ written: true, rules: save.rules, version: 2 })
      for (const order of [standard, custom]) {
        const { projectNo, sheetId, registrationId, data, stockRows, landed } = order
        const configured = order === custom
        const rules = await settings(projectNo, undefined, puller)
        const binding = { projectNo, sheetId, targetId: registrationId, version: configured ? 2 : 0, status: 'active' }
        expect(rules.body.data).toMatchObject({ ...binding, may: { set: false }, rules: configured ? save.rules
          : { active: { preset: 'std', name: '标准设备', overrides: {} }, saved: [] } })
        expect((await stockRows()).rows).toEqual(landed)
        Object.assign(data.DN_PDM_PartLibraryInfo[1], { IdentityName: 'Revised-synthetic-part', SysVer: 'v2' })
        data.DN_PDM_BomDetailsInfo[1].Bom_ExAttr1 = '5'
        const preview = await order.post('dry-run', {})
        expect(preview.statusCode, JSON.stringify(preview.body.error)).toBe(200)
        const get = (suffix: string, query: object = {}) => callRegisteredRoute(routes, 'GET',
          '/api/integration/stock-preparation/projects/:projectNo/refresh/' + suffix,
          { user: puller, authenticatedTenantId: tenantId, params: { projectNo }, query })
        const holdsRead = (await get('holds')).body.data.readReceipt.id
        const page = await get('change-plans/current', { receipt: holdsRead })
        expect(page.statusCode, JSON.stringify(page.body.error)).toBe(200)
        const { materialRulesBinding, materialRulesAtReceipt, proposal, selectedDispatch } = page.body.data
        expect(materialRulesBinding).toEqual(binding)
        expect(materialRulesAtReceipt).toEqual({ version: binding.version, active: rules.body.data.rules.active })
        expect(proposal.records).toHaveLength(2)
        for (const recordCursor of [0, 1]) {
          const slice = (await get('change-plans/current', { receipt: holdsRead, recordCursor, recordLimit: 1 })).body.data
          expect(slice.proposal.recordPage.index).toBe(recordCursor)
          expect(slice.materialRulesAtReceipt).toEqual(materialRulesAtReceipt)
        }
        const policy = materialRulesAtReceipt.active
        const guard = proposalPageGuard(proposal, false)
        expect(guard).toBeNull()
        const changed = proposal.records.find((r: { fields: object }) => 'componentName' in r.fields)
        expect(changed).toMatchObject({ dispositionCheck: 'verified', fields: {
          componentName: { before: 'Synthetic-part', after: 'Revised-synthetic-part' }, sourceVersion: { before: 'v1', after: 'v2' },
        } })
        const levels = proposalFieldLevels(changed, guard, policy)
        expect(levels.get('componentName')).toBe(configured ? 'log' : 'warn')
        expect(levels.get('sourceVersion')).toBe(configured ? 'must' : 'warn')
        expect(evaluateDisposition(assessProposalRecord(changed, guard).row, policy).level).toBe(configured ? 'must' : 'warn')
        const quantity = proposal.records.find((r: { fields: object }) => 'totalQuantity' in r.fields)
        expect(quantity).toMatchObject({ fields: { totalQuantity: { before: 2, after: 5 } } })
        expect(evaluateDisposition(assessProposalRecord(quantity, guard).row, policy)).toEqual({ level: 'must', protected: true })
        expect(selectedDispatch).toMatchObject({ holds: [{ sourceQuantity: 5, candidates: [{ basis: 2, delta: 3 }] }] })
        expect((await stockRows()).rows).toEqual(landed)
        const receipts = await query('SELECT quantity FROM ' + receiptTable + ' WHERE sheet_id=$1', [sheetId])
        expect(receipts.rows).toEqual([])

        // A recommendation grants no write. A real, explicit selection can append only the
        // second leaf's quantity and leaves the changed identity pending on both orders.
        const read = await get('holds')
        expect(read.statusCode).toBe(200)
        const [{ holdId, candidates }] = selectedDispatch.holds
        const deferred = proposal.holdIds.filter((id: string) => id !== holdId)
        expect(deferred).toHaveLength(1)
        const dispatch = (selectedId: string, deferredHoldIds: string[], disposition: object) => callRegisteredRoute(routes, 'POST',
          '/api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/dispatch-selected',
          { user: puller, authenticatedTenantId: tenantId, params: { projectNo }, body: {
            confirmProjectNo: projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
            planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest,
            decisionVersion: page.body.data.refresh.decisionVersion, readReceipt: read.body.data.readReceipt.id,
            deferredHoldIds, disposition: { holdId: selectedId, ...disposition },
          } })
        expect((await dispatch(deferred[0], [holdId], { mode: 'independent' })).statusCode).toBe(409)
        expect((await stockRows()).rows).toEqual(landed)
        const supplement = () => dispatch(holdId, deferred, { mode: 'supplement', comparisonSelection: candidates[0].selection })
        const evidenceBeforeDispatch = async () => ({
          rows: (await stockRows()).rows,
          receipts: (await query(`SELECT xmin::text FROM ${receiptTable} WHERE registration_id=$1`, [registrationId])).rows,
          holds: (await query(`SELECT id, status, xmin::text FROM ${continuation.REFRESH_STORE_TABLES.hold}
            WHERE id=ANY($1) ORDER BY id`, [proposal.holdIds])).rows,
          audits: (await query(`SELECT count(*) FROM ${AUDIT_TABLE} WHERE tenant_id=$1 AND mode='selected_change_plan_applied'`, [tenantId])).rows,
        })
        const priorDispatch = await evidenceBeforeDispatch()
        expect(priorDispatch.holds).toHaveLength(2)
        await expectRecoveryRefusal(sheetId, configured, supplement)
        expect(await evidenceBeforeDispatch()).toEqual(priorDispatch)
        const sent = await supplement()
        expect(sent.statusCode, JSON.stringify(sent.body.error)).toBe(200)
        expect(sent.body.data).toMatchObject({ deferredHoldIds: deferred, receipt: { quantity: 3, mode: 'supplement' } })
        const rows = (await stockRows()).rows
        expect(rows.filter(row => row.id !== sent.body.data.receipt.recordId)).toEqual(landed)
        expect(rows.find(row => row.id === sent.body.data.receipt.recordId)?.data).toMatchObject({
          [order.fieldIdMap.componentCode]: 'OTHER', [order.fieldIdMap.totalQuantity]: 3,
        })
        if (configured) continue

        // Edit the current rules without changing this receipt's recommendation or the sibling dispatch.
        const batchId = candidates[0].selection.snapshotBatchId
        const { received, audits } = standaloneReview(order)
        const evidence = async () => ({
          sources: await order.receipt(),
          receipts: (await query(`SELECT *, xmin::text AS tx FROM ${receiptTable} WHERE registration_id=$1`, [registrationId])).rows,
          received: await received(batchId),
          deferrals: (await audits()).filter(row => row.subject_id === deferred[0]),
          history: (await order.readBatch(batchId, 'dispatch-history')).body.data,
          stock: (await stockRows()).rows,
        })
        const before = await evidence()
        expect(before.receipts).toMatchObject([{ record_id: sent.body.data.receipt.recordId, quantity: '3' }])
        const keptLine = before.received.rows.find((row: { componentCode: string }) => row.componentCode === 'PART')
        expect(keptLine).toMatchObject({ snapshotLineId: expect.any(String), componentName: 'Revised-synthetic-part', receivedQuantity: 2 })
        expect(before.received.snapshotVersion).toBe(2)
        expect(before.deferrals).toMatchObject([{ detail: { operation: 'selected_change_plan_deferred', registrationId, snapshotVersion: 2 } }])
        expect(before.received.selectedDeferrals).toEqual([{
          snapshotLineId: keptLine.snapshotLineId, deferredAt: before.deferrals[0].created_at.toISOString(),
        }])
        expect(before.history).toMatchObject({ snapshotVersion: 2, dispatchedCount: 1, rows: [{
          recordId: sent.body.data.receipt.recordId, componentCode: 'OTHER', receivedQuantity: 5, comparisonQuantity: 2, dispatchedQuantity: 3,
        }] })
        const kept = (await get('holds')).body.data.page.holds
        expect(kept).toMatchObject([{ id: deferred[0], status: 'open', previouslyKept: true }])
        const revised = { ...policy, overrides: { version_changed: 'must' } }
        const edit = await settings(projectNo, { expectedTargetId: registrationId, expectedVersion: binding.version,
          rules: { active: revised, saved: [] } })
        expect(edit, JSON.stringify(edit.body.error)).toMatchObject({ statusCode: 200, body: { data: { written: true, version: 1 } } })
        const updated = (await settings(projectNo, undefined, puller)).body.data
        expect(updated).toMatchObject({ ...binding, version: 1, rules: { active: revised }, may: { set: false } })
        const reopened = (await get('change-plans/current', { receipt: holdsRead })).body.data
        expect(reopened.materialRulesBinding).toEqual({ ...binding, version: 1 })
        expect(reopened.proposal).toMatchObject({ holdIds: deferred, records: [{ fields: changed.fields, dispositionCheck: 'verified' }] })
        const currentGuard = proposalPageGuard(reopened.proposal, false)
        expect(currentGuard).toBeNull()
        expect(reopened.materialRulesAtReceipt).toEqual(materialRulesAtReceipt)
        const currentLevels = proposalFieldLevels(reopened.proposal.records[0], currentGuard, reopened.materialRulesAtReceipt.active)
        expect(currentLevels.get('componentName')).toBe('warn')
        expect(currentLevels.get('sourceVersion')).toBe('warn')
        expect((await get('holds')).body.data.page.holds).toEqual(kept)
        expect(await evidence()).toEqual(before)

        // A different source revision must never borrow the historical deferral.
        const changeHeldRevision = (from: string, to: string) => query(`UPDATE ${continuation.REFRESH_STORE_TABLES.hold}
          SET detail=jsonb_set(detail,'{fields,sourceVersion,after}',to_jsonb($4::text))
          WHERE id=$1 AND tenant_id=$2 AND detail #>> '{fields,sourceVersion,after}'=$3 RETURNING id`,
        [deferred[0], tenantId, from, to])
        try {
          expect((await changeHeldRevision('v2', 'v3')).rows).toEqual([{ id: deferred[0] }])
          const unverified = await received(batchId)
          expect(unverified).not.toHaveProperty('selectedDeferrals')
          expect(unverified.rows).toEqual(before.received.rows)
        } finally { await changeHeldRevision('v3', 'v2') }
        expect(await evidence()).toEqual(before)
      }
    } finally { vi.unstubAllEnvs() }
  })

  async function mountFillApi(project: Awaited<ReturnType<typeof firstRegisteredPull>>, processActor: string, planner: string) {
    const { tenantId, sheetId, registrationId, operator } = project
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    closeHttpPool = () => poolManager.close()
    const { univerMetaRouter } = await import('../../src/routes/univer-meta')
    // The HTTP reader must see the exact registration created by the isolated PLM fixture.
    const registration = await poolManager.get().query(
      'SELECT id FROM integration_stock_prep_project_target WHERE sheet_id=$1 AND tenant_id=$2', [sheetId, tenantId])
    expect(registration.rows).toEqual([{ id: registrationId }])
    const app = express()
    app.use(express.json())
    app.use((req, res, next) => {
      const id = req.header('x-test-actor')
      if (!id || ![operator, processActor, planner].includes(id)) return res.sendStatus(403)
      req.user = { id, perms: fillPermissions } as typeof req.user
      req.authenticatedTenantId = tenantId
      next()
    })
    app.use('/api/multitable', univerMetaRouter())
    server.setApp(app)
    return request(server.url())
  }

  async function fillDispatchedSupplement(
    project: Awaited<ReturnType<typeof firstRegisteredPull>>, recordId: string,
    expected: { model: string, quantity: number, batchId: string, followingBatchId?: string, markDepartmentsPending?: boolean,
      deferredRecordId?: string, handoffNotice?: 'sent' | 'not_configured', verifyLifecycle?: boolean,
      priorParts?: { id: string, version: number, progress?: { batchId: string, pending: boolean } }[],
      existingRoles?: { processActor: string, planner: string } },
  ) {
    const { tenantId, sheetId, registrationId, projectId, objectId, operator, fieldIdMap: fields } = project
    const { DingTalkTaskDeliveryChannel } = await import('../../src/services/task-notification-dingtalk')
    const defaultViewId = getObjectViewId(projectId, objectId, 'default')
    if (expected.handoffNotice) {
      expect(await ensureObjectDefaultView({ query, projectId, objectId, name: '全部记录' }))
        .toMatchObject({ created: true, viewId: defaultViewId })
    }
    const viewId = getObjectViewId(projectId, objectId, 'prep-todo')
    const { processActor, planner } = expected.existingRoles ?? {
      processActor: 'synthetic-process-' + randomUUID(), planner: 'synthetic-planner-' + randomUUID(),
    }
    if (!expected.existingRoles) {
      const todo = await ensureStockPreparationTodoView({
        projectId, objectId, sheetId, locale: 'zh',
        provisioning: {
          getFieldId: getObjectFieldId,
          ensureView: (input: Omit<Parameters<typeof ensureView>[0], 'query'>) => ensureView({ ...input, query }),
        },
      })
      expect(todo).toMatchObject({ created: true, viewId })
      for (const [id, otherField] of [[processActor, fields.notes], [planner, fields.leadTimeDays]]) {
        await seedOperator(tenantId, id, 'fill')
        await query(`INSERT INTO field_permissions(sheet_id,field_id,subject_type,subject_id,visible,read_only)
          VALUES($1,$2,'user',$3,true,true)`, [sheetId, otherField, id])
      }
    }
    const api = await mountFillApi(project, processActor, planner)
    const path = '/api/multitable/records/' + recordId
    const readTodo = async (actor: string) => {
      const { body } = await api.get('/api/multitable/view').set('x-test-actor', actor).query({ sheetId, viewId }).expect(200)
      expect(body.data.view).toMatchObject({ id: viewId, name: '待填写' })
      expect(body.data.meta?.ignoredFilterFieldIds ?? []).toEqual([])
      if (expected.deferredRecordId) {
        // The sibling is still visible on the sheet. Its exclusion from the batch must come from the receipt.
        expect(body.data.rows).toContainEqual(expect.objectContaining({ id: expected.deferredRecordId }))
      }
      const parts = body.data.rows.filter((row: { data: Record<string, unknown> }) => row.data[fields.componentCode] === 'PART')
      if (!expected.priorParts) return parts
      // Earlier batches can still appear here, including rows for the same model and demand.
      expect(parts).toHaveLength(expected.priorParts.length + 1)
      for (const { id, version } of expected.priorParts) expect(parts).toContainEqual(expect.objectContaining({ id, version }))
      return parts.filter((row: { id: string }) => row.id === recordId)
    }
    const readProgress = async (actor: string, recordIds: string[]) => {
      const response = await api.post('/api/multitable/sheets/' + sheetId + '/stock-prep-fill-progress').set('x-test-actor', actor)
        .send({ recordIds }).expect(200)
      expect(response.headers['cache-control']).toBe('private, no-store')
      return response.body.data
    }
    const expectedProgress = (actor: string, rows: { id: string, version: number }[], processIds: string[], planningIds: string[]) =>
      ({ available: true, sheetId, rows, roles: [
        { stepKey: 'process', mine: actor === processActor, fieldIds: [fields.leadTimeDays], pendingIds: processIds },
        { stepKey: 'planning', mine: actor === planner, fieldIds: [fields.notes], pendingIds: planningIds },
      ] })
    const history = async (snapshotBatchId: string) => {
      const result = await project.readBatch(snapshotBatchId, 'dispatch-history')
      expect(result).toMatchObject({ statusCode: 200, body: { data: {
        snapshotBatchId, registeredTarget: { projectNo: project.projectNo, sheetId, registrationId },
      } } })
      return result.body.data
    }
    const edit = (actor: string, expectedVersion: number, field: string, value: number | string) =>
      api.patch(path).set('x-test-actor', actor).send({ sheetId, expectedVersion, data: { [field]: value } })
    const assertActivity = async (handoffs = 0) => {
      const { rows } = await query(`WITH batches AS (SELECT id FROM stock_prep_row_handoffs WHERE sheet_id=$1)
        SELECT (SELECT count(*)::int FROM batches) AS handoffs,
        (SELECT count(*)::int FROM stock_prep_row_handoff_flows WHERE batch_id IN (SELECT id FROM batches)) AS flows,
        (SELECT count(*)::int FROM stock_prep_row_handoff_notices n
          JOIN stock_prep_row_handoff_events e USING (operation_id) WHERE e.batch_id IN (SELECT id FROM batches)) AS notices,
        (SELECT count(*)::int FROM multitable_record_approval_submissions WHERE sheet_id=$1) AS approvals,
        (SELECT count(*)::int FROM approval_instances) AS instances`, [sheetId])
      expect(rows).toEqual([{ handoffs, flows: 0, notices: handoffs, approvals: 0, instances: 0 }])
    }
    const priorHandoffPath = process.env.INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH
    const root = mkdtempSync(join(tmpdir(), 'selected-fill-'))
    const transport = vi.spyOn(DingTalkTaskDeliveryChannel.prototype, 'prepare').mockImplementation(async () => {
      throw new Error('Light filling must not send a notification')
    })
    try {
      const config = join(root, 'steps.json')
      writeFileSync(config, JSON.stringify({ tenantId, steps: [
        { key: 'prep_entry', handlerUserIds: [operator] },
        { key: 'process', handlerUserIds: [processActor], editableFieldKeys: ['leadTimeDays'] },
        { key: 'planning', handlerUserIds: [planner], editableFieldKeys: ['notes'] },
      ] }))
      vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH', config)
      await assertActivity()
      const issued = await history(expected.batchId)
      expect(issued).toMatchObject({ dispatchedCount: 1,
        rows: [{ recordId, componentCode: 'PART', dispatchedQuantity: expected.quantity }] })
      const issuedIds = issued.rows.map((row: { recordId: string }) => row.recordId)
      expect(issuedIds).toEqual([recordId])
      const progress = async (actor: string, version: number, processPending: boolean, planningPending: boolean) => {
        expect(await readProgress(actor, issuedIds)).toEqual(expectedProgress(actor, [{ id: recordId, version }],
          processPending ? [recordId] : [], planningPending ? [recordId] : []))
      }
      const pending = { id: recordId, version: 1, data: {
        [fields.componentCode]: 'PART', [fields.componentSpec]: expected.model, [fields.totalQuantity]: expected.quantity,
      } }
      expect(await readTodo(processActor)).toMatchObject([pending])
      const checkEntry = async (actor: string, status: 'active' | 'archived') => {
        if (expected.existingRoles) {
          const user = { id: actor, tenantId, roles: ['user'], permissions: fillPermissions }
          const home = await callRegisteredRoute(project.routes, 'GET',
            '/api/integration/stock-preparation/operator/projects', {
              user, authenticatedTenantId: tenantId, params: {}, query: { includePullTargets: '1' },
            })
          expect(home.statusCode, JSON.stringify(home.body.error)).toBe(200)
          const matches = home.body.data.projects.filter((row: { projectNo: string }) => row.projectNo === project.projectNo)
          expect(matches).toMatchObject([{ archived: status === 'archived', sources: expect.arrayContaining(['pull_target']) }])
          const board = await callRegisteredRoute(project.routes, 'GET',
            '/api/integration/stock-preparation/projects/:projectNo/board', {
              user, authenticatedTenantId: tenantId, params: { projectNo: matches[0].projectNo }, query: {},
            })
          expect(board, JSON.stringify(board.body.error)).toMatchObject({ statusCode: 200, body: { data: {
            tenantId, projectNo: project.projectNo, fillTarget: { sheetId }, archivedSnapshotPresent: true,
          } } })
          const target = await callRegisteredRoute(project.routes, 'GET',
            '/api/integration/stock-preparation/projects/:projectNo/target', {
              user, authenticatedTenantId: tenantId, params: { projectNo: project.projectNo }, query: {},
            })
          expect(target).toMatchObject({ statusCode: 200, body: { data: {
            projectNo: project.projectNo, status, sheetId, viewId: expect.any(String), todoViewId: viewId,
            may: { create: false, archive: false, restore: false },
          } } })
          expect(target.body.data.viewId).not.toBe(viewId)
          const context = await api.get('/api/multitable/context').set('x-test-actor', actor)
            .query({ sheetId: target.body.data.sheetId, viewId: target.body.data.todoViewId }).expect(200)
          const ctx = context.body.data
          expect(ctx.sheet).toMatchObject({ id: sheetId })
          expect(ctx.viewPermissions[viewId]).toMatchObject({ canAccess: true })
          expect(ctx.views.find((item: { id: string }) => item.id === viewId)).toMatchObject({
            id: viewId, sheetId, type: 'grid', name: '待填写',
            config: { stockPreparation: { todoView: { logicalId: 'prep-todo' } } },
          })
        }
        const { body } = await api.get(path).set('x-test-actor', actor).query({ sheetId, viewId }).expect(200)
        expect(body.data).toMatchObject({
          sheet: { id: sheetId }, view: { id: viewId }, record: pending,
          fieldPermissions: {
            [fields.leadTimeDays]: { readOnly: actor !== processActor }, [fields.notes]: { readOnly: actor !== planner },
          },
        })
        if (status === 'archived') expect(await readProgress(actor, issuedIds)).toEqual({ available: false })
        else await progress(actor, 1, true, true)
      }
      for (const actor of [processActor, planner]) await checkEntry(actor, 'active')
      await progress(operator, 1, true, true)
      if (expected.verifyLifecycle) {
        // Archiving retains the sheet and its generic view, but suspends registered receipt navigation.
        const transition = (action: 'archive' | 'restore') => callRegisteredRoute(project.routes, 'POST',
          '/api/integration/stock-preparation/projects/:projectNo/target/' + action, {
            user: project.user, authenticatedTenantId: tenantId, params: { projectNo: project.projectNo },
            body: { confirmProjectNo: project.projectNo }, query: {},
          })
        const beforeArchive = await physicalVersions(projectId)
        const archived = await transition('archive')
        expect(archived, JSON.stringify(archived.body.error)).toMatchObject({ statusCode: 200, body: { data: {
          projectNo: project.projectNo, status: 'archived', sheetId, may: { restore: true, archive: false },
        } } })
        try {
          for (const actor of [processActor, planner]) await checkEntry(actor, 'archived')
          for (const suffix of ['dispatch-history', 'received-lines'] as const) {
            const stale = await project.readBatch(expected.batchId, suffix)
            expect(stale).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREPARATION_PROJECT_ABSENT' } } })
            expect(stale.body.data).toBeUndefined()
          }
        } finally {
          expect(await transition('restore')).toMatchObject({ statusCode: 200, body: { data: {
            projectNo: project.projectNo, status: 'active', sheetId, may: { restore: false, archive: true },
          } } })
        }
        expect(await history(expected.batchId)).toEqual(issued)
        for (const actor of [processActor, planner]) await checkEntry(actor, 'active')
        expect(await physicalVersions(projectId)).toEqual(beforeArchive)
        // Removing one role's row access must hide the exact receipt even while its coworker can still read it.
        const versions = await physicalVersions(projectId)
        await query('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheetId])
        try {
          await query("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')",
            [sheetId, recordId, processActor])
          expect(await readProgress(processActor, issuedIds)).toEqual({ available: false })
          await progress(planner, 1, true, true)
          await progress(operator, 1, true, true)
        } finally {
          await query('DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2 AND subject_id=$3', [sheetId, recordId, processActor])
          await query('UPDATE meta_sheets SET row_level_read_permissions_enabled=false WHERE id=$1', [sheetId])
        }
        expect(await physicalVersions(projectId)).toEqual(versions)
        await progress(processActor, 1, true, true)
      }
      const checkPriorProgress = async () => {
        // Check earlier batches separately. Their rows must never enter the current selection.
        for (const { id, version, progress: prior } of expected.priorParts ?? []) {
          if (!prior) continue
          const past = await history(prior.batchId)
          const ids = past.rows.map((row: { recordId: string }) => row.recordId)
          expect(ids).toEqual([id])
          const outstanding = prior.pending ? ids : []
          expect(await readProgress(operator, ids)).toEqual(expectedProgress(operator, [{ id, version }], outstanding, outstanding))
        }
      }
      await checkPriorProgress()
      await edit(processActor, 1, fields.notes, 'Unassigned').expect(403)
      await edit(planner, 1, fields.leadTimeDays, 7).expect(403)
      await edit(processActor, 1, fields.totalQuantity, 6).expect(403)
      await edit(planner, 1, fields.notes, 'Synthetic plan').expect(200)
      await progress(operator, 2, true, false)
      await progress(planner, 2, true, false)
      await edit(processActor, 1, fields.leadTimeDays, 7).expect(409)
      await edit(processActor, 2, fields.leadTimeDays, 0).expect(200)
      await progress(operator, 3, false, false)
      await progress(processActor, 3, false, false)
      await checkPriorProgress()
      const revisions = await query(`SELECT version, action, source, actor_id, changed_field_ids
        FROM meta_record_revisions WHERE sheet_id=$1 AND record_id=$2 ORDER BY version`, [sheetId, recordId])
      expect(revisions.rows).toMatchObject([
        { version: 1, action: 'create', source: 'plugin' },
        { version: 2, action: 'update', source: 'rest', actor_id: planner, changed_field_ids: [fields.notes] },
        { version: 3, action: 'update', source: 'rest', actor_id: processActor, changed_field_ids: [fields.leadTimeDays] },
      ])
      // Role completion does not toggle the separate procurement and warehouse checkboxes.
      expect(await readTodo(operator)).toMatchObject([{ id: recordId, version: 3,
        data: { ...pending.data, [fields.notes]: 'Synthetic plan', [fields.leadTimeDays]: 0 } }])
      if (expected.markDepartmentsPending) {
        // Deliberately store both booleans. Missing values also pass the todo filter.
        const flags = { [fields.procurementDone]: false, [fields.warehouseDone]: false }
        await api.patch(path).set('x-test-actor', operator).send({ sheetId, expectedVersion: 3, data: flags }).expect(200)
        await edit(processActor, 4, fields.totalQuantity, 1).expect(403)
        expect(await readTodo(operator)).toMatchObject([{ id: recordId, version: 4,
          data: { ...pending.data, [fields.notes]: 'Synthetic plan', [fields.leadTimeDays]: 0, ...flags } }])
        for (const actor of [operator, processActor, planner]) await progress(actor, 4, false, false)
      }
      expect(await history(expected.batchId)).toEqual(issued)
      if (expected.followingBatchId) {
        // Request the exact receipt IDs from a later batch, even with newer EXTRA rows on this sheet.
        const following = await history(expected.followingBatchId)
        expect(following).toMatchObject({ dispatchedCount: 2, rows: expect.arrayContaining([
          expect.objectContaining({ componentCode: 'OTHER', dispatchedQuantity: 2, recordId: expect.any(String) }),
          expect.objectContaining({ componentCode: 'EXTRA', dispatchedQuantity: 4, recordId: expect.any(String) }),
        ]) })
        const rows: { recordId: string, componentCode: string }[] = following.rows
        const otherId = rows.find(row => row.componentCode === 'OTHER')?.recordId
        const extraId = rows.find(row => row.componentCode === 'EXTRA')?.recordId
        if (!otherId || !extraId) throw new Error('Missing split receipt')
        const ids = rows.map(row => row.recordId)
        expect(await readProgress(operator, ids)).toEqual(expectedProgress(operator, ids.map(id => ({ id, version: 1 })), ids, ids))
        await api.patch('/api/multitable/records/' + otherId).set('x-test-actor', planner)
          .send({ sheetId, expectedVersion: 1, data: { [fields.notes]: 'Synthetic later plan' } }).expect(200)
        const current = ids.map(id => ({ id, version: id === otherId ? 2 : 1 }))
        expect(await readProgress(processActor, ids)).toEqual(expectedProgress(processActor, current, ids, [extraId]))
        await query('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheetId])
        try {
          await query("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')",
            [sheetId, extraId, processActor])
          expect(await readProgress(processActor, ids)).toEqual(expectedProgress(processActor, [{ id: otherId, version: 2 }], [otherId], []))
          expect(await readProgress(processActor, [extraId])).toEqual({ available: false })
          expect(await readProgress(operator, ids)).toEqual(expectedProgress(operator, current, ids, [extraId]))
        } finally {
          await query('DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2 AND subject_id=$3', [sheetId, extraId, processActor])
          await query('UPDATE meta_sheets SET row_level_read_permissions_enabled=false WHERE id=$1', [sheetId])
        }
        expect(await readProgress(processActor, ids)).toEqual(expectedProgress(processActor, current, ids, [extraId]))
        await progress(operator, 3, false, false)
        expect(await history(expected.batchId)).toEqual(issued)
        expect(await history(expected.followingBatchId)).toEqual(following)
      }
      await assertActivity()
      expect(transport).not.toHaveBeenCalled()
      if (expected.handoffNotice) {
        // Explicit opt-in after lightweight editing. Only the committed dispatch history supplies the selection.
        vi.stubEnv('PUBLIC_APP_URL', 'https://handoff.example.invalid')
        const calls: { recipient: string, text: string }[] = []
        const operationId = randomUUID()
        transport.mockImplementation(async target => {
          expect(target).toMatchObject({ deliveryId: operationId, orgId: tenantId, recipientUserId: processActor })
          // This independent checkout only sees committed handoff items.
          const committed = await query(`SELECT i.record_id FROM stock_prep_row_handoff_items i
            JOIN stock_prep_row_handoff_events e USING (batch_id) WHERE e.operation_id=$1 AND i.sheet_id=$2`,
          [operationId, sheetId])
          expect(committed.rows).toEqual([{ record_id: recordId }])
          if (expected.handoffNotice === 'not_configured') {
            return { ok: false, result: { ok: false, retryable: false, skip: true, error: 'dingtalk_recipient_not_bound' } }
          }
          return { ok: true, send: async message => {
            calls.push({ recipient: target.recipientUserId, text: message.content })
            return { ok: true }
          } }
        })
        const handoffs = '/api/multitable/sheets/' + sheetId + '/stock-prep-handoffs'
        const create = () => api.post(handoffs).set('x-test-actor', operator).send({ operationId, recordIds: issuedIds })
        const started = await create()
        expect(started.status, JSON.stringify(started.body.error)).toBe(200)
        const batch = started.body.data
        const notification = { status: expected.handoffNotice, stepKey: 'process' }
        expect(batch).toMatchObject({ sheetId, stepKey: 'process', notification, rows: [{ recordId, recordVersion: 3 }] })
        const notices = async () => (await query(`SELECT recipient,status,changed_at,xmin::text AS tx
          FROM stock_prep_row_handoff_notices WHERE operation_id=$1`, [operationId])).rows
        const committed = await notices()
        expect(committed).toMatchObject([{ recipient: processActor, status: expected.handoffNotice }])
        expect(transport).toHaveBeenCalledTimes(1)
        expect((await create().expect(200)).body.data).toMatchObject({ id: batch.id, notification, rows: [{ recordId }] })
        expect(await notices()).toEqual(committed)
        const opened = await api.get(handoffs + '/' + batch.id).set('x-test-actor', processActor).expect(200)
        expect(opened.body.data).toMatchObject({ id: batch.id, sheetId, stepKey: 'process', notification,
          rows: [{ recordId, recordVersion: 3, canHandle: true }] })
        expect(transport).toHaveBeenCalledTimes(1)
        expect(calls).toEqual(expected.handoffNotice === 'not_configured' ? [] : [{ recipient: processActor,
          text: `[打开本次物料](https://handoff.example.invalid/multitable/${sheetId}/${defaultViewId}?stockPrepHandoff=${batch.id})` }])
        await assertActivity(1)
        expect(await readProgress(operator, issuedIds)).toEqual({ available: false })
        expect(await history(expected.batchId)).toEqual(issued)
      }
    } finally {
      transport.mockRestore()
      if (priorHandoffPath === undefined) delete process.env.INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH
      else vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH', priorHandoffPath)
      rmSync(root, { recursive: true, force: true })
    }
    return { processActor, planner }
  }

  it.each([2, 3])('keeps the parent and dispatches only the unrelated increments with batch 3 child usage %i', async childUsage => {
    try {
      const project = await firstRegisteredPull('parent-child')
      const { projectNo, tenantId, sheetId, fieldIdMap: fields, data, landed, stockRows, post, receipt,
        review, readBatch, readLedger, readAdvice, governance } = project
      const original = (code: string) => {
        const row = landed.find(item => item.data[fields.componentCode] === code)
        if (!row) throw new Error('Missing initial ' + code)
        return row
      }
      const parent = original('PART')
      const child = original('OTHER')
      const extra = original('EXTRA')
      expect(child.data).toMatchObject({ [fields.parentSourceId]: 'part', [fields.rawQuantity]: 2, [fields.totalQuantity]: 4 })
      const usage = (code: 'part' | 'other' | 'extra', quantity: number) => {
        const edge = data.DN_PDM_BomDetailsInfo.find((line: { part_id: string }) => line.part_id === code)
        if (!edge) throw new Error('Missing fixture edge for ' + code)
        edge.Bom_ExAttr1 = String(quantity)
      }
      const snapshot = async () => {
        const { holds, state, decisionVersionObserved } = await governance.consult({ tenantId, projectNo, sheetId })
        const kept = (await query<{ subject_id: string; tx: string }>(`SELECT *, xmin::text AS tx FROM ${AUDIT_TABLE}
          WHERE tenant_id=$1 AND mode='continuation_hold_kept' ORDER BY created_at, id`, [tenantId])).rows
        const lifetimes = (await query(`SELECT id, fingerprint, status, resolution, xmin::text AS tx
          FROM ${continuation.REFRESH_STORE_TABLES.hold} WHERE sheet_id=$1 ORDER BY id`, [sheetId])).rows
        return { holds, state, decisionVersionObserved, kept, lifetimes,
          rows: (await stockRows()).rows, ledger: await readLedger(), sources: await receipt() }
      }
      const send = (body: object) => review('POST', 'change-plans/dispatch-selected', body)
      const readHolds = async (params: Record<string, string> = {}) => {
        const result = await callRegisteredRoute(project.routes, 'GET',
          '/api/integration/stock-preparation/projects/:projectNo/refresh/holds',
          { user: project.user, authenticatedTenantId: tenantId, params: { projectNo }, query: params })
        expect(result.statusCode).toBe(200)
        return result.body.data
      }
      const history = async (id: string) => {
        const result = await readBatch(id, 'dispatch-history')
        expect(result.statusCode).toBe(200)
        return result.body.data
      }
      type HeldChange = { id: string; fingerprint: string; openedAt: string; contentChanges: { recordId: string }[] }
      const heldRow = (holds: HeldChange[], row: typeof parent) => {
        const held = holds.find(hold => hold.contentChanges[0]?.recordId === row.id)
        if (!held) throw new Error('Missing hold for ' + row.data[fields.componentCode])
        return held
      }
      const linked = (holds: HeldChange[], perParent: number, parentKept: boolean, childKept: boolean) => [
        { row: parent, before: 2, after: 3, previouslyKept: parentKept },
        { row: child, before: 4, after: 3 * perParent, previouslyKept: childKept },
      ].map(({ row, before, after, previouslyKept }) => {
        const held = heldRow(holds, row)
        if (row === child && perParent === 3) {
          expect(held.contentChanges).toMatchObject([{ fields: { rawQuantity: { before: 2, after: 3 } } }])
        }
        expect(held).toMatchObject({ status: 'open', kind: 'content_change', openedAt: expect.any(String), previouslyKept,
          contentChanges: [{ recordVersion: row.version, fields: { totalQuantity: { before, after } } }] })
        return { id: held.id, fingerprint: held.fingerprint, openedAt: held.openedAt }
      })
      const prepare = async (version: 2 | 3, received: number, basis: number) => {
        const perParent = version === 3 ? childUsage : 2
        usage('other', perParent)
        usage('extra', received)
        const preview = await post('dry-run', {})
        expect(preview.statusCode, JSON.stringify(preview.body.error)).toBe(200)
        const sources = await receipt()
        expect(sources).toHaveLength(version)
        const batch = sources[version - 1].source_batch_id
        const incoming = await readBatch(batch, 'received-lines')
        expect(incoming.statusCode).toBe(200)
        expect(incoming.body.data.rows).toEqual(expect.arrayContaining([
          expect.objectContaining({ componentCode: 'PART', receivedQuantity: 3 }),
          expect.objectContaining({ componentCode: 'OTHER', receivedQuantity: 3 * perParent }),
          expect.objectContaining({ componentCode: 'EXTRA', receivedQuantity: received }),
        ]))
        const { proposal, refresh, selectedDispatch } = await readAdvice()
        const { page, readReceipt } = await readHolds()
        const pair = linked(page.holds, perParent, version === 3, version === 3 && perParent === 2)
        expect(heldRow(page.holds, parent)).not.toHaveProperty('reviewAfterDeferral')
        if (version === 3 && perParent === 3) {
          expect(heldRow(page.holds, child)).toHaveProperty('reviewAfterDeferral', true)
        } else {
          expect(heldRow(page.holds, child)).not.toHaveProperty('reviewAfterDeferral')
        }
        const ids = pair.map(item => item.id).sort()
        const chosen = heldRow(page.holds, extra)
        expect(proposal.holdIds).toEqual([...ids, chosen.id].sort())
        expect(selectedDispatch.linkedHoldIds.slice().sort()).toEqual(ids)
        expect(selectedDispatch.holds).toMatchObject([{ holdId: chosen.id, sourceQuantity: received,
          candidates: [{ basis, delta: received - basis, effect: 'supplement', selection: { snapshotBatchId: batch, snapshotVersion: version } }] }])
        const echo = { confirmProjectNo: projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
          planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest,
          decisionVersion: refresh.decisionVersion, readReceipt: readReceipt.id }
        const before = await snapshot()
        for (const holdId of ids) {
          // Use the full live read receipt and plan for each attempt. The only invalid choice is splitting the pair.
          const refused = await send({ ...echo, deferredHoldIds: proposal.holdIds.filter((id: string) => id !== holdId),
            disposition: { holdId, mode: 'independent' } })
          expect(refused, JSON.stringify(refused.body.error)).toMatchObject({ statusCode: 409,
            body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED', details: { reason: 'dependent_holds' } } } })
          expect(await snapshot()).toEqual(before)
        }
        const disposition = { holdId: chosen.id, mode: 'supplement', comparisonSelection: selectedDispatch.holds[0].candidates[0].selection }
        return { batch, pair, before, perParent, page, body: { ...echo, deferredHoldIds: ids, disposition } }
      }
      const dispatch = async (plan: Awaited<ReturnType<typeof prepare>>, quantity: number) => {
        const sent = await send(plan.body)
        expect(sent, JSON.stringify(sent.body.error)).toMatchObject({ statusCode: 200, body: { data: {
          selectedHoldIds: [plan.body.disposition.holdId], deferredHoldIds: plan.body.deferredHoldIds,
          receipt: { mode: 'supplement', quantity, recordVersion: 1, replayed: false },
        } } })
        const { recordId } = sent.body.data.receipt
        const { rows } = await stockRows()
        expect(rows.filter(row => row.id !== recordId)).toEqual(plan.before.rows)
        expect(rows.find(row => row.id === recordId)).toMatchObject({ version: 1,
          data: { [fields.componentCode]: 'EXTRA', [fields.totalQuantity]: quantity } })
        const { page } = await readHolds()
        expect(page.holds).toHaveLength(2)
        expect(linked(page.holds, plan.perParent, true, true)).toEqual(plan.pair)
        for (const hold of page.holds) expect(hold).not.toHaveProperty('reviewAfterDeferral')
        const current = await review('GET', 'change-plans/current')
        expect(current.statusCode).toBe(200)
        expect(current.body.data.selectedDispatch.holds).toEqual([])
        expect(current.body.data.selectedDispatch.linkedHoldIds.slice().sort()).toEqual(plan.body.deferredHoldIds)
        expect((await review('GET', 'deferred-summary')).body.data).toEqual({ openCount: 2, deferredCount: 2 })
        return recordId
      }
      usage('part', 3)
      const second = await prepare(2, 5, 2)
      expect(second.before.rows).toEqual(landed)
      const firstId = await dispatch(second, 3)
      const firstHistory = await history(second.batch)
      expect(firstHistory).toMatchObject({ snapshotVersion: 2, dispatchedCount: 1, rows: [
        { recordId: firstId, componentCode: 'EXTRA', receivedQuantity: 5, comparisonQuantity: 2, dispatchedQuantity: 3 },
      ] })
      const prior = await snapshot()
      const third = await prepare(3, 7, 5)
      const [sameParent, oldChild] = second.pair
      const [, currentChild] = third.pair
      expect(third.pair[0]).toEqual(sameParent)
      expect(prior.kept.map(row => row.subject_id).sort()).toEqual(second.body.deferredHoldIds)
      expect(third.before.kept).toEqual(prior.kept)
      if (childUsage === 3) {
        expect(currentChild.id).not.toBe(oldChild.id)
        expect(currentChild.fingerprint).not.toBe(oldChild.fingerprint)
        expect(third.before.lifetimes).toContainEqual(expect.objectContaining({
          id: oldChild.id, fingerprint: oldChild.fingerprint, status: 'superseded', resolution: 'superseded_by_computation',
        }))
        expect((await review('GET', 'deferred-summary')).body.data).toEqual({ openCount: 3, deferredCount: 1 })

        // The first page cannot authorize the whole plan. Carry its receipt to the end
        // and use this exact accumulated proof for the successful dispatch below.
        const open: HeldChange[] = third.page.holds
        expect(open).toHaveLength(3)
        expect(open.filter(item => 'reviewAfterDeferral' in item).map(item => item.id)).toEqual([currentChild.id])
        let proof: { id: string; expiresAt: string } | undefined
        for (const [index, hold] of open.entries()) {
          const { page, readReceipt } = await readHolds({ limit: '1',
            ...(proof ? { cursor: open[index - 1].id, receipt: proof.id } : {}) })
          expect(page).toEqual({ ...third.page, holds: [hold], limit: 1, next: index + 1 < open.length ? hold.id : null })
          proof ??= { id: readReceipt.id, expiresAt: readReceipt.expiresAt }
          expect(readReceipt).toEqual({ ...proof, holds: Object.fromEntries(open.slice(0, index + 1).map(item =>
            [item.id, { pageCount: 1, pagesServed: [0], complete: true }])) })
          if (!index) {
            expect(await send({ ...third.body, readReceipt: proof.id })).toMatchObject({ statusCode: 409,
              body: { error: { code: 'STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE' } } })
            expect(await snapshot()).toEqual(third.before)
          }
        }
        if (!proof) throw new Error('Missing paged receipt')
        third.body.readReceipt = proof.id

        const { registrationId } = project
        const audit = createStockPreparationAuditStore({ db: project.db })
        const scope = { tenantId, projectNo, sheetId, registrationId, holdIds: [currentChild.id] }
        const other = await provisionProject(tenantId)
        expect(await audit.listReviewAfterDeferralIds({ ...scope, projectNo: other.projectNo,
          sheetId: other.sheetId, registrationId: other.registrationId })).toEqual([])
        // Keep the append-only audit intact. Move only the old fixture's opening
        // just past the keep, then roll back before reading through the route again.
        await client.query('BEGIN')
        try {
          const moved = await query(`UPDATE ${continuation.REFRESH_STORE_TABLES.hold} h
            SET opened_at=a.created_at + interval '1 microsecond' FROM ${AUDIT_TABLE} a
            WHERE h.tenant_id=$1 AND h.project_no=$2 AND h.sheet_id=$3 AND h.id=$4 AND h.status='superseded'
              AND a.tenant_id=h.tenant_id AND a.subject_id=h.id AND a.mode='continuation_hold_kept'
              AND a.created_at + interval '1 microsecond' < h.resolved_at RETURNING h.id`,
          [tenantId, projectNo, sheetId, oldChild.id])
          expect(moved.rows).toEqual([{ id: oldChild.id }])
          expect(await audit.listReviewAfterDeferralIds(scope)).toEqual([])
        } finally { await client.query('ROLLBACK') }
        expect(await audit.listReviewAfterDeferralIds(scope)).toEqual([currentChild.id])

        // Keep the sheet, project and registration timestamps identical. Only the
        // current registration can link these two batches to the prior deferral.
        const replacement = 'registration-' + randomUUID()
        let replacementReceipt = proof.id
        await swapRegistration(project, registrationId, replacement)
        try {
          const changed = await readHolds({ receipt: proof.id })
          expect(changed.readReceipt.id).not.toBe(proof.id)
          expect(changed.readReceipt.holds).toEqual(Object.fromEntries(open.map(item =>
            [item.id, { pageCount: 1, pagesServed: [0], complete: true }])))
          const expected = structuredClone(third.page)
          delete expected.holds.find((item: HeldChange) => item.id === currentChild.id).reviewAfterDeferral
          expect(changed.page).toEqual(expected)
          for (const [index, hold] of open.entries()) {
            const { page, readReceipt } = await readHolds({ limit: '1', receipt: replacementReceipt,
              ...(index ? { cursor: open[index - 1].id } : {}) })
            expect(page.holds).toEqual([expected.holds[index]])
            expect(page.next).toBe(index + 1 < open.length ? hold.id : null)
            if (!index) expect(readReceipt.id).not.toBe(proof.id)
            else expect(readReceipt.id).toBe(replacementReceipt)
            replacementReceipt = readReceipt.id
            expect(readReceipt.holds).toEqual(Object.fromEntries(open.slice(0, index + 1).map(item =>
              [item.id, { pageCount: 1, pagesServed: [0], complete: true }])))
          }
        } finally { await swapRegistration(project, replacement, registrationId) }
        expect((await readHolds()).page).toEqual(third.page)
        expect(await snapshot()).toEqual(third.before)
        // Same actor, complete pages, same selection. Only the receipt's registration differs.
        const refused = await send({ ...third.body, readReceipt: replacementReceipt })
        expect(refused).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_REFRESH_DECISION_STALE' } } })
        expect(refused.body.data).toBeUndefined()
        expect(await snapshot()).toEqual(third.before)
        expect(await history(second.batch)).toEqual(firstHistory)
        expect(await history(third.batch)).toMatchObject({ snapshotVersion: 3, dispatchedCount: 0, rows: [] })
      } else {
        expect(currentChild).toEqual(oldChild)
      }
      // Reuse only batch 2's receipt with the fully current batch 3 plan and comparison.
      const unread = await send({ ...third.body, readReceipt: second.body.readReceipt })
      expect(unread).toMatchObject({ statusCode: 409, body: { error: {
        code: 'STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE',
      } } })
      expect(await snapshot()).toEqual(third.before)
      expect(third.body.disposition.comparisonSelection.references).toEqual(expect.arrayContaining([
        { recordId: extra.id, recordVersion: extra.version }, { recordId: firstId, recordVersion: 1 },
      ]))
      expect(third.before.rows).toEqual(prior.rows)
      expect(third.before.ledger).toEqual(prior.ledger)
      expect(third.before.sources.slice(0, 2)).toEqual(prior.sources)
      // Keep the current hold id and receipt, replacing only the comparison from the previous batch.
      const stale = await send({ ...third.body, disposition: { ...third.body.disposition,
        comparisonSelection: second.body.disposition.comparisonSelection } })
      expect(stale).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
      expect(await snapshot()).toEqual(third.before)
      const nextId = await dispatch(third, 2)
      const committed = await snapshot()
      const { kept } = committed
      if (childUsage === 3) {
        expect(await send(third.body)).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
        expect(await snapshot()).toEqual(committed)
      }
      expect(kept).toHaveLength(4)
      expect(kept).toEqual(expect.arrayContaining(prior.kept))
      const fresh = kept.filter(row => row.tx !== prior.kept[0].tx)
      expect(fresh.map(row => row.subject_id).sort()).toEqual(third.body.deferredHoldIds)
      for (const audit of fresh) expect(audit).toMatchObject({ detail: { operation: 'selected_change_plan_deferred' } })
      expect(await history(second.batch)).toEqual(firstHistory)
      expect(await history(third.batch)).toMatchObject({ snapshotVersion: 3, dispatchedCount: 1, rows: [
        { recordId: nextId, componentCode: 'EXTRA', receivedQuantity: 7, comparisonQuantity: 5, dispatchedQuantity: 2 },
      ] })
      const ledger = await readLedger()
      expect(ledger.receipts).toHaveLength(2)
      expect(ledger.receipts).toContainEqual(prior.ledger.receipts[0])
      expect(ledger.receipts).toContainEqual(expect.objectContaining({
        sourceBatchId: third.batch, recordId: nextId, recordVersion: 1, quantity: 2,
      }))
      expect(ledger.links).toHaveLength(2)
      expect(ledger.links).toContainEqual(prior.ledger.links[0])
      expect(ledger.links).toContainEqual(expect.objectContaining({
        holdId: third.body.disposition.holdId, priorRecordId: extra.id, priorRecordVersion: extra.version, recordId: nextId,
      }))
    } finally { vi.unstubAllEnvs() }
  })

  function standaloneReview({ routes, user, tenantId, projectNo, readBatch }: Awaited<ReturnType<typeof firstRegisteredPull>>) {
    const keep = (holdId: string, holdFingerprint?: string) => callRegisteredRoute(routes, 'POST',
      '/api/integration/stock-preparation/projects/:projectNo/refresh/holds/:holdId/keep', {
        user, authenticatedTenantId: tenantId, params: { projectNo, holdId },
        body: { confirmProjectNo: projectNo, ...(holdFingerprint ? { holdFingerprint } : {}) },
      })
    const received = async (batchId: string) => {
      const result = await readBatch(batchId, 'received-lines')
      expect(result.statusCode, JSON.stringify(result.body.error)).toBe(200)
      return result.body.data
    }
    const audits = async () => (await client.query<{ subject_id: string; created_at: Date; detail: unknown }>(
      `SELECT subject_id, created_at, detail FROM ${AUDIT_TABLE}
       WHERE tenant_id=$1 AND action='exception_resolve' AND mode='continuation_hold_kept'`, [tenantId])).rows
    return { keep, received, audits }
  }

  it.each(['quantity', 'name and version'])('retains a standalone keep only on the received batch and rechecks the next %s before any dispatch', async change => {
    try {
      const project = await firstRegisteredPull(1, { initialUsage: 4 })
      const { tenantId, data, landed, fieldIdMap, stockRows, post, receipt, review, readBatch, readLedger } = project
      const { keep, received, audits } = standaloneReview(project)
      const original = landed.find(row => row.data[fieldIdMap.componentCode] === 'PART')
      if (!original) throw new Error('Missing original part')
      const preview = async (version: 2 | 3) => {
        const revision = change === 'name and version'
        const quantity = revision ? 4 : version === 2 ? 6 : 8
        const componentName = revision ? 'Revised-synthetic-part' : 'Synthetic-part'
        if (revision) Object.assign(data.DN_PDM_PartLibraryInfo[1], { IdentityName: componentName, SysVer: 'v' + version })
        else data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = String(quantity)
        expect(await post('dry-run', {})).toMatchObject({ statusCode: 200, body: { data: {
          status: 'suspended', canApply: false, refreshHold: { held: true, holdCount: 1 },
        } } })
        const sources = await receipt()
        expect(sources).toHaveLength(version)
        const batchId = sources[version - 1].source_batch_id
        const incoming = await received(batchId)
        expect(incoming).not.toHaveProperty('standaloneDeferrals')
        const part = incoming.rows.find((row: { componentCode: string }) => row.componentCode === 'PART')
        expect(part).toMatchObject({ snapshotLineId: expect.any(String), componentName, receivedQuantity: quantity,
          sourceVersion: revision ? 'v' + version : 'v1' })
        const opened = await review('GET', 'holds')
        expect(opened.statusCode).toBe(200)
        const { page, readReceipt } = opened.body.data
        expect(page.holds).toMatchObject([{ status: 'open', kind: 'content_change', previouslyKept: false,
          contentChanges: [{ recordId: original.id, recordVersion: original.version,
            fields: revision ? {
              componentName: { before: 'Synthetic-part', after: componentName }, sourceVersion: { before: 'v1', after: 'v' + version },
            } : { totalQuantity: { before: 4, after: quantity } } }] }])
        const [hold] = page.holds
        if (revision) expect(Object.keys(hold.contentChanges[0].fields).sort()).toEqual(['componentName', 'sourceVersion'])
        expect(readReceipt.holds[hold.id]).toEqual({ pageCount: 1, pagesServed: [0], complete: true })
        return { batchId, incoming, hold, snapshotLineId: part.snapshotLineId, sources }
      }
      const first = project.captured[0].source_batch_id
      const initial = await received(first)
      expect(initial.rows).toContainEqual(expect.objectContaining({ componentCode: 'PART', sourceVersion: 'v1' }))
      const second = await preview(2)
      const { hold } = second
      expect(hold).not.toHaveProperty('reviewAfterDeferral')
      expect(await keep(hold.id, hold.fingerprint)).toMatchObject({ statusCode: 200, body: { data: { kept: true, holdId: hold.id } } })
      const kept = await audits()
      expect(kept).toMatchObject([{ subject_id: hold.id, detail: { operation: 'continuation_hold_kept', kind: 'content_change',
        registrationId: project.registrationId, snapshotVersion: 2 } }])
      const historic = { ...second.incoming, standaloneDeferrals: [
        { snapshotLineId: second.snapshotLineId, deferredAt: kept[0].created_at.toISOString() },
      ] }
      expect((await review('GET', 'holds')).body.data.page.holds).toMatchObject([{ id: hold.id, previouslyKept: true }])
      expect((await stockRows()).rows).toEqual(landed)
      expect(await readLedger()).toEqual({ receipts: [], links: [] })
      expect(await received(second.batchId)).toEqual(historic)

      const third = await preview(3)
      expect(third.hold.id).not.toBe(hold.id)
      expect(third.hold.reviewAfterDeferral).toBe(true)
      expect((await review('GET', 'deferred-summary')).body.data).toEqual({ openCount: 1, deferredCount: 0 })
      expect(await keep(hold.id, hold.fingerprint)).toMatchObject({ statusCode: 409, body: { error: { details: { reason: 'hold_not_open' } } } })
      expect(await audits()).toEqual(kept)
      expect(await received(first)).toEqual(initial)
      expect(await received(second.batchId)).toEqual(historic)
      expect(await received(third.batchId)).toEqual(third.incoming)
      // Legacy requests without a fingerprint still defer the open hold, but prove no batch-specific decision.
      expect(await keep(third.hold.id)).toMatchObject({ statusCode: 200, body: { data: { kept: true, holdId: third.hold.id } } })
      expect((await review('GET', 'deferred-summary')).body.data).toEqual({ openCount: 1, deferredCount: 1 })
      expect(await received(third.batchId)).toEqual(third.incoming)
      // A mismatched historical record must hide only the marker, never the raw received lines.
      const bind = (id: string) => query(`UPDATE ${continuation.REFRESH_STORE_TABLES.hold}
        SET detail=jsonb_set(detail,'{recordId}',to_jsonb($2::text)) WHERE id=$1 AND tenant_id=$3`, [hold.id, id, tenantId])
      await bind(randomUUID())
      try { expect(await received(second.batchId)).toEqual(second.incoming) } finally { await bind(original.id) }
      expect(await received(second.batchId)).toEqual(historic)
      for (const source of third.sources) {
        const history = await readBatch(source.source_batch_id, 'dispatch-history')
        expect(history).toMatchObject({ statusCode: 200, body: { data: { dispatchedCount: 0, rows: [] } } })
        expect(history.body.data).not.toHaveProperty('standaloneDeferrals')
      }
      expect((await stockRows()).rows).toEqual(landed)
      expect(await readLedger()).toEqual({ receipts: [], links: [] })
      expect(await receipt()).toEqual(third.sources)
    } finally { vi.unstubAllEnvs() }
  })

  it.each(['quantity', 'name and version'])('keeps two independent decisions on their original intake when the sibling %s carries over', async sibling => {
    try {
      const project = await firstRegisteredPull(2, { initialUsage: 4 })
      const { data, post, review, receipt, stockRows, landed, fieldIdMap, registrationId } = project
      const { keep, received, audits } = standaloneReview(project)
      const quantity = sibling === 'quantity'
      if (quantity) data.DN_PDM_BomDetailsInfo[1].Bom_ExAttr1 = '5'
      else Object.assign(data.DN_PDM_PartLibraryInfo[2], { IdentityName: 'Revised-other', SysVer: 'v2' })
      const preview = async (version: 2 | 3) => {
        Object.assign(data.DN_PDM_PartLibraryInfo[1], { IdentityName: 'Revised-part', SysVer: 'v' + version })
        expect(await post('dry-run', {})).toMatchObject({ statusCode: 200, body: { data: {
          status: 'suspended', receivedArchive: 'available', canApply: false, dryRunToken: null, refreshHold: { holdCount: 2 },
        } } })
        const sources = await receipt()
        expect(sources).toHaveLength(version)
        const batchId = sources[version - 1].source_batch_id
        const raw = await received(batchId)
        expect(raw).not.toHaveProperty('standaloneDeferrals')
        const line = (code: string) => raw.rows.find((row: { componentCode: string }) => row.componentCode === code)
        expect(line('PART')).toMatchObject({ componentName: 'Revised-part', sourceVersion: 'v' + version, receivedQuantity: 4 })
        expect(line('OTHER')).toMatchObject({ componentName: quantity ? 'Synthetic-other' : 'Revised-other',
          sourceVersion: quantity ? 'v1' : 'v2', receivedQuantity: quantity ? 5 : 4 })
        const holds = (await review('GET', 'holds')).body.data.page.holds
        expect(holds).toHaveLength(2)
        const byCode = (code: string) => {
          const original = landed.find(row => row.data[fieldIdMap.componentCode] === code)
          if (!original) throw new Error('Missing source record')
          return holds.find((hold: { contentChanges: { recordId: string }[] }) => hold.contentChanges[0].recordId === original.id)
        }
        return { batchId, raw, part: byCode('PART'), other: byCode('OTHER'), line, sources }
      }
      const second = await preview(2)
      const defer = async (code: string, hold: { id: string, fingerprint: string }) => {
        expect(hold).toMatchObject({ status: 'open', previouslyKept: false })
        expect((await keep(hold.id, hold.fingerprint)).statusCode).toBe(200)
        const kept = (await audits()).filter(event => event.subject_id === hold.id)
        expect(kept).toMatchObject([{ detail: { operation: 'continuation_hold_kept', registrationId, snapshotVersion: 2 } }])
        return { snapshotLineId: second.line(code).snapshotLineId, deferredAt: kept[0].created_at.toISOString() }
      }
      const part = await defer('PART', second.part)
      expect(await received(second.batchId)).toEqual({ ...second.raw, standaloneDeferrals: [part] })
      const other = await defer('OTHER', second.other)
      const history = { ...second.raw, standaloneDeferrals: [other, part] }
      expect(await received(second.batchId)).toEqual(history)
      expect((await review('GET', 'deferred-summary')).body.data).toEqual({ openCount: 2, deferredCount: 2 })

      const third = await preview(3)
      expect(third.part).toMatchObject({ status: 'open', previouslyKept: false, reviewAfterDeferral: true })
      expect(third.part.id).not.toBe(second.part.id)
      expect(third.other).toMatchObject({ id: second.other.id, fingerprint: second.other.fingerprint, previouslyKept: true })
      expect(third.other).not.toHaveProperty('reviewAfterDeferral')
      expect((await review('GET', 'deferred-summary')).body.data).toEqual({ openCount: 2, deferredCount: 1 })
      expect(await received(second.batchId)).toEqual(history)
      expect((await keep(second.part.id, second.part.fingerprint)).statusCode).toBe(409)
      // The unchanged hold spans two archive memberships. Its new keep proves only the queue decision.
      expect((await keep(third.other.id, third.other.fingerprint)).statusCode).toBe(200)
      const events = await audits()
      expect(events).toHaveLength(3)
      const repeated = events.filter(event => event.subject_id === third.other.id && event.created_at.toISOString() !== other.deferredAt)
      expect(repeated).toHaveLength(1)
      expect(repeated[0].detail).not.toHaveProperty('registrationId')
      expect(repeated[0].detail).not.toHaveProperty('snapshotVersion')
      expect(await received(second.batchId)).toEqual(history)
      expect(await received(third.batchId)).toEqual(third.raw)
      for (const source of third.sources) expect(await project.readBatch(source.source_batch_id, 'dispatch-history'))
        .toMatchObject({ statusCode: 200, body: { data: { dispatchedCount: 0, rows: [] } } })
      expect(await project.readLedger()).toEqual({ receipts: [], links: [] })
      expect((await stockRows()).rows).toEqual(landed)
      expect(await receipt()).toEqual(third.sources)
    } finally { vi.unstubAllEnvs() }
  })

  it.each(['consecutive identical previews', 'missing capture', 'different source', 'A → B → A gap'])(
    'binds a standalone keep only to uninterrupted verified previews: %s', async scenario => {
      try {
        const project = await firstRegisteredPull(2, { initialUsage: 4 })
        const { data, post, review, receipt, selectedDispatch, projectId, registrationId, sheetId } = project
        const { keep, received, audits } = standaloneReview(project)
        const capture = vi.spyOn(selectedDispatch, 'capture')
        const preview = async (sibling: 4 | 5, skipCapture = false) => {
          data.DN_PDM_BomDetailsInfo[1].Bom_ExAttr1 = String(sibling)
          // Let the route reconcile all holds and commit the new state. Only the optional archive fails.
          capture.mockClear()
          if (skipCapture) capture.mockResolvedValueOnce(null)
          expect(await post('dry-run', {})).toMatchObject({ statusCode: 200, body: { data: {
            status: 'suspended', canApply: false, dryRunToken: null, receivedArchive: skipCapture ? 'unavailable' : 'available',
            refreshHold: { held: true, holdCount: sibling === 4 ? 1 : 2 },
          } } })
          expect(capture).toHaveBeenCalledTimes(1)
          const archived = await capture.mock.results[0].value
          if (skipCapture) expect(archived).toBeNull()
          else expect(archived).toMatchObject({ snapshotBatch: {
            snapshotBatchId: (await receipt())[1].source_batch_id, snapshotVersion: 2,
          } })
          const opened = await review('GET', 'holds')
          expect(opened.statusCode).toBe(200)
          return opened.body.data.page.holds
        }
        const witness = async () => {
          const { rows } = await client.query<{
            anchor: number; verified: number; current: number; same_source: boolean; payload_digest: string
          }>(`SELECT (s.payload::jsonb #>> '{anchor,stateVersion}')::int AS anchor,
              s.verified_preview_state_version::int AS verified, r.version::int AS current,
              s.source_content_digest=r.last_computation_source_content_digest AS same_source, s.payload_digest
            FROM integration_stock_prep_selected_source s JOIN integration_stock_prep_refresh_state r ON r.id=s.state_id
            WHERE s.registration_id=$1 AND s.source_version=2`, [registrationId])
          expect(rows).toHaveLength(1)
          return rows[0]
        }
        data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = '6'
        const [hold] = await preview(4)
        const sources = await receipt()
        expect(sources).toHaveLength(2)
        const batchId = sources[1].source_batch_id
        const physical = await physicalVersions(projectId)
        const incoming = await received(batchId)
        const part = incoming.rows.find((row: { componentCode: string }) => row.componentCode === 'PART')
        expect(part).toMatchObject({ receivedQuantity: 6, snapshotLineId: expect.any(String) })
        const initial = await witness()
        expect(initial).toMatchObject({ anchor: initial.current, verified: initial.current, same_source: true })
        const continuous = scenario === 'consecutive identical previews'
        const changed = scenario === 'different source' || scenario === 'A → B → A gap'
        const repeat = async (offset: number, sibling: 4 | 5, skipCapture = false) => {
          const holds = await preview(sibling, skipCapture)
          expect(holds).toContainEqual(expect.objectContaining({ id: hold.id, fingerprint: hold.fingerprint, previouslyKept: false }))
          const current = initial.current + offset
          expect(await witness()).toEqual({ ...initial, current, same_source: sibling === 4,
            verified: continuous ? current : initial.verified })
        }
        await repeat(1, changed ? 5 : 4, !continuous)
        if (continuous || scenario === 'A → B → A gap') {
          await repeat(2, 4)
          if (!continuous) await repeat(3, 4) // Another identical preview cannot repair a gap.
        }
        expect(await keep(hold.id, hold.fingerprint)).toMatchObject({ statusCode: 200, body: { data: { kept: true, holdId: hold.id } } })
        expect((await review('GET', 'deferred-summary')).body.data).toEqual({
          openCount: scenario === 'different source' ? 2 : 1, deferredCount: 1,
        })
        const kept = await audits()
        expect(kept).toMatchObject([{ subject_id: hold.id, detail: { operation: 'continuation_hold_kept' } }])
        if (continuous) {
          expect(kept[0].detail).toMatchObject({ registrationId, snapshotVersion: 2 })
          expect(await received(batchId)).toEqual({ ...incoming, standaloneDeferrals: [
            { snapshotLineId: part.snapshotLineId, deferredAt: kept[0].created_at.toISOString() },
          ] })
        } else {
          expect(kept[0].detail).not.toHaveProperty('registrationId')
          expect(kept[0].detail).not.toHaveProperty('snapshotVersion')
          expect(await received(batchId)).toEqual(incoming)
        }
        expect(await received(sources[0].source_batch_id)).not.toHaveProperty('standaloneDeferrals')
        expect(await project.readBatch(batchId, 'dispatch-history')).toMatchObject({
          statusCode: 200, body: { data: { dispatchedCount: 0, rows: [] } },
        })
        expect(await project.readLedger()).toEqual({ receipts: [], links: [] })
        expect((await project.stockRows()).rows).toEqual(project.landed)
        expect(await physicalVersions(projectId)).toEqual(physical)
        expect((await receipt()).map(row => row.source_batch_id)).toEqual(sources.map(row => row.source_batch_id))
        expect((await query(`SELECT h.id, n.operation_id FROM stock_prep_row_handoffs h
          LEFT JOIN stock_prep_row_handoff_events e ON e.batch_id=h.id
          LEFT JOIN stock_prep_row_handoff_notices n ON n.operation_id=e.operation_id WHERE h.sheet_id=$1`, [sheetId])).rows).toEqual([])
      } finally { vi.unstubAllEnvs() }
    },
  )

  it('keeps an unchanged hold in the queue without guessing between two archived memberships', async () => {
    try {
      const project = await firstRegisteredPull(2, { initialUsage: 4 })
      const { data, post, review, receipt, stockRows, landed, readLedger, registrationId } = project
      const { keep, received, audits } = standaloneReview(project)
      data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = '6'
      expect((await post('dry-run', {})).statusCode).toBe(200)
      const [hold] = (await review('GET', 'holds')).body.data.page.holds
      data.DN_PDM_BomDetailsInfo[1].Bom_ExAttr1 = '5'
      expect((await post('dry-run', {})).statusCode).toBe(200)
      const refreshed = (await review('GET', 'holds')).body.data.page.holds
      expect(refreshed).toHaveLength(2)
      expect(refreshed).toContainEqual(expect.objectContaining({ id: hold.id, fingerprint: hold.fingerprint, previouslyKept: false }))
      const sources = await receipt()
      expect(sources).toHaveLength(3)
      const batches = sources.slice(1).map(source => source.source_batch_id)
      const memberships = await query(`SELECT s.source_batch_id FROM integration_stock_prep_selected_source_member m
        JOIN integration_stock_prep_selected_source s USING (registration_id, state_id, source_content_digest, occurrence_digest)
        WHERE m.registration_id=$1 AND m.hold_id=$2 ORDER BY s.source_version`, [registrationId, hold.id])
      expect(memberships.rows).toEqual(batches.map(source_batch_id => ({ source_batch_id })))
      expect(await keep(hold.id, hold.fingerprint)).toMatchObject({ statusCode: 200, body: { data: { kept: true, holdId: hold.id } } })
      expect((await review('GET', 'deferred-summary')).body.data).toEqual({ openCount: 2, deferredCount: 1 })
      const kept = await audits()
      expect(kept).toMatchObject([{ subject_id: hold.id, detail: { operation: 'continuation_hold_kept' } }])
      expect(kept[0].detail).not.toHaveProperty('registrationId')
      expect(kept[0].detail).not.toHaveProperty('snapshotVersion')
      for (const batchId of batches) expect(await received(batchId)).not.toHaveProperty('standaloneDeferrals')
      expect((await stockRows()).rows).toEqual(landed)
      expect(await readLedger()).toEqual({ receipts: [], links: [] })
    } finally { vi.unstubAllEnvs() }
  })

  it.each(['sent', 'not_configured'] as const)(
    'counts only the new-model supplement row in batch fill progress while an independent sibling stays deferred (handoff %s)', async handoffNotice => {
    try {
      const project = await firstRegisteredPull(2, { initialUsage: 4 })
      const { projectNo, sheetId, fieldIdMap: fields, data, landed, stockRows, post, receipt, review, readBatch, readLedger } = project
      const original = landed.find(row => row.data[fields.componentCode] === 'PART')
      const sibling = landed.find(row => row.data[fields.componentCode] === 'OTHER')
      if (!original || !sibling) throw new Error('Missing initial siblings')
      await transaction(() => patchRecord({ query, sheetId, recordId: original.id, expectedVersion: original.version,
        changes: { [fields.procurementDone]: true, [fields.warehouseDone]: true, [fields.notes]: 'Synthetic M1 complete' } }))
      const prior = (await stockRows()).rows
      data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = '6'
      data.DN_PDM_PartLibraryInfo[1].Spec = 'M2'
      data.DN_PDM_BomDetailsInfo[1].Bom_ExAttr1 = '5'
      expect((await post('dry-run', {})).statusCode).toBe(200)
      const sources = await receipt()
      expect(sources).toHaveLength(2)
      const batchId = sources[1].source_batch_id
      const incoming = await readBatch(batchId, 'received-lines')
      expect(incoming.statusCode).toBe(200)
      const line = (code: string) => incoming.body.data.rows.find((row: { componentCode: string }) => row.componentCode === code)
      expect(line('PART')).toMatchObject({ receivedQuantity: 6, specification: 'M2' })
      expect(line('OTHER')).toMatchObject({ receivedQuantity: 5, specification: 'M1' })
      expect(incoming.body.data).not.toHaveProperty('selectedDeferrals')

      const { proposal, refresh, selectedDispatch } = await project.readAdvice()
      const offer = (quantity: number) => selectedDispatch.holds.find((hold: { sourceQuantity: number }) => hold.sourceQuantity === quantity)
      const selected = offer(6)
      const deferred = offer(5)
      expect(selected.candidates).toMatchObject([{ basis: 4, delta: 2, modelTreatmentRequired: true,
        selection: { snapshotBatchId: batchId, snapshotLineId: line('PART').snapshotLineId,
          references: [{ recordId: original.id, recordVersion: original.version + 1 }] } }])
      expect(deferred.candidates).toMatchObject([{ basis: 4, delta: 1,
        selection: { snapshotBatchId: batchId, snapshotLineId: line('OTHER').snapshotLineId,
          references: [{ recordId: sibling.id, recordVersion: sibling.version }] } }])
      const read = await review('GET', 'holds')
      expect(read.statusCode).toBe(200)
      const sent = await review('POST', 'change-plans/dispatch-selected', {
        confirmProjectNo: projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
        planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest,
        decisionVersion: refresh.decisionVersion, readReceipt: read.body.data.readReceipt.id, deferredHoldIds: [deferred.holdId],
        disposition: { holdId: selected.holdId, mode: 'supplement', treatment: 'increment',
          comparisonSelection: selected.candidates[0].selection },
      })
      expect(sent).toMatchObject({ statusCode: 200, body: { data: { deferredHoldIds: [deferred.holdId],
        receipt: { quantity: 2, replayed: false } } } })
      const { recordId } = sent.body.data.receipt
      expect(prior.map(row => row.id)).not.toContain(recordId)
      expect((await readBatch(batchId, 'dispatch-history')).body.data).toMatchObject({ dispatchedCount: 1, rows: [{
        recordId, snapshotLineId: line('PART').snapshotLineId, receivedQuantity: 6, comparisonQuantity: 4, dispatchedQuantity: 2,
        modelChange: { priorModel: 'M1', receivedModel: 'M2' },
      }] })
      await fillDispatchedSupplement(project, recordId, {
        model: 'M2', quantity: 2, batchId, deferredRecordId: sibling.id, handoffNotice,
      })
      const kept = await client.query<{ created_at: Date, detail: unknown }>(`SELECT a.created_at, a.detail FROM ${AUDIT_TABLE} a
        JOIN ${receiptTable} r ON r.registration_id=$3 AND r.record_id=$4 AND r.xmin=a.xmin
        WHERE a.tenant_id=$1 AND a.subject_id=$2 AND a.mode='continuation_hold_kept'`,
      [project.tenantId, deferred.holdId, project.registrationId, recordId])
      expect(kept.rows.map(row => row.detail)).toEqual([{ operation: 'selected_change_plan_deferred',
        tenantClaimVerified: expect.any(Boolean), registrationId: project.registrationId, snapshotVersion: 2 }])
      const selectedDeferrals = [{ snapshotLineId: line('OTHER').snapshotLineId, deferredAt: kept.rows[0].created_at.toISOString() }]
      const received = async () => {
        const response = await readBatch(batchId, 'received-lines')
        expect(response.statusCode, JSON.stringify(response.body.error)).toBe(200)
        return response.body.data
      }
      expect(await received()).toEqual({ ...incoming.body.data, selectedDeferrals })
      expect((await readBatch(batchId, 'dispatch-history')).body.data).not.toHaveProperty('selectedDeferrals')
      // A copied hold must not borrow this decision. Leave the immutable audit intact.
      const moveReference = (id: string) => query(`UPDATE ${continuation.REFRESH_STORE_TABLES.hold}
        SET detail=jsonb_set(detail,'{recordId}',to_jsonb($2::text)) WHERE id=$1 AND tenant_id=$3`,
      [deferred.holdId, id, project.tenantId])
      await moveReference(original.id)
      try { expect(await received()).toEqual(incoming.body.data) } finally { await moveReference(sibling.id) }
      expect(await received()).toEqual({ ...incoming.body.data, selectedDeferrals })
      const afterHandoff = (await stockRows()).rows
      expect(afterHandoff.filter(row => row.id !== recordId)).toEqual(prior)
      expect(afterHandoff.find(row => row.id === recordId)).toMatchObject({ version: 3, data: {
        [fields.componentSpec]: 'M2', [fields.totalQuantity]: 2, [fields.notes]: 'Synthetic plan', [fields.leadTimeDays]: 0,
      } })
      expect((await readLedger()).receipts).toMatchObject([{ recordId, recordVersion: 1, currentVersion: 3, quantity: 2 }])
      expect(await review('GET', 'deferred-summary')).toMatchObject({ statusCode: 200, body: { data: { openCount: 1, deferredCount: 1 } } })
      expect((await review('GET', 'holds')).body.data.page.holds).toMatchObject([
        { id: deferred.holdId, status: 'open', previouslyKept: true },
      ])
      expect(await receipt()).toEqual(sources)
    } finally { vi.unstubAllEnvs() }
  })

  it('keeps a mixed-model reduction across a repeat and reviews the restored original demand after sibling dispatch', async () => {
    try {
      const project = await firstRegisteredPull(2, { initialUsage: 4 })
      const { projectNo, sheetId, fieldIdMap: fields, data, landed, stockRows, post, receipt, review, readBatch, readLedger } = project
      const part = landed.find(row => row.data[fields.componentCode] === 'PART')
      const other = landed.find(row => row.data[fields.componentCode] === 'OTHER')
      if (!part || !other) throw new Error('Missing initial siblings')
      await transaction(() => patchRecord({ query, sheetId, recordId: part.id, expectedVersion: part.version,
        changes: { [fields.procurementDone]: true, [fields.warehouseDone]: true } }))
      const original = (await stockRows()).rows
      data.DN_PDM_PartLibraryInfo[1].Spec = 'M2'
      const prepare = async (version: 2 | 3) => {
        data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = version === 2 ? '6' : '5'
        data.DN_PDM_BomDetailsInfo[1].Bom_ExAttr1 = version === 2 ? '4' : '6'
        const preview = await post('dry-run', {})
        expect(preview.statusCode, JSON.stringify(preview.body.error)).toBe(200)
        const sources = await receipt()
        expect(sources).toHaveLength(version)
        const batchId = sources[version - 1].source_batch_id
        const { proposal, refresh, selectedDispatch } = await project.readAdvice()
        const read = await review('GET', 'holds')
        expect(read.statusCode).toBe(200)
        const offer = (quantity: number) => selectedDispatch.holds.find((h: { sourceQuantity: number }) => h.sourceQuantity === quantity)
        const selected = offer(6)
        const deferred = offer(5)
        const deferredHoldIds = version === 2 ? [] : [deferred.holdId]
        expect(proposal.holdIds).toEqual([selected.holdId, ...deferredHoldIds].sort())
        expect(selected.candidates).toMatchObject([{ basis: 4, delta: 2, modelTreatmentRequired: version === 2,
          selection: { snapshotBatchId: batchId, snapshotVersion: version, references: [version === 2
            ? { recordId: part.id, recordVersion: part.version + 1 } : { recordId: other.id, recordVersion: other.version }] } }])
        const send = () => review('POST', 'change-plans/dispatch-selected', {
          confirmProjectNo: projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
          planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest,
          decisionVersion: refresh.decisionVersion, readReceipt: read.body.data.readReceipt.id, deferredHoldIds,
          disposition: { holdId: selected.holdId, mode: 'supplement', comparisonSelection: selected.candidates[0].selection,
            ...(version === 2 ? { treatment: 'increment' } : {}) },
        })
        return { batchId, sources, selected, deferred, send }
      }
      const increase = await prepare(2)
      const first = await increase.send()
      expect(first).toMatchObject({ statusCode: 200, body: { data: { receipt: { quantity: 2, replayed: false } } } })
      const splitId = first.body.data.receipt.recordId
      const split = (await stockRows()).rows
      expect(split.filter(row => row.id !== splitId)).toEqual(original)
      expect(split.find(row => row.id === splitId)).toMatchObject({ version: 1,
        data: { [fields.componentCode]: 'PART', [fields.componentSpec]: 'M2', [fields.totalQuantity]: 2 } })
      const history = async (batchId: string) => {
        const result = await readBatch(batchId, 'dispatch-history')
        expect(result.statusCode).toBe(200)
        return result.body.data
      }
      const prior = await history(increase.batchId)
      expect(prior).toMatchObject({ dispatchedCount: 1, rows: [{ recordId: splitId, componentCode: 'PART', dispatchedQuantity: 2 }] })

      const { batchId, sources, selected, deferred, send } = await prepare(3)
      expect(deferred.candidates).toMatchObject([{ basis: 6, delta: -1, effect: 'review_reduction',
        reduction: { protectedQuantity: 4, unknownQuantity: 2, maxReduction: 0 },
        selection: { snapshotBatchId: batchId, references: expect.arrayContaining([
          { recordId: part.id, recordVersion: part.version + 1 }, { recordId: splitId, recordVersion: 1 },
        ]) } }])
      const sent = await send()
      expect(sent, JSON.stringify(sent.body.error)).toMatchObject({ statusCode: 200, body: { data: {
        selectedHoldIds: [selected.holdId], deferredHoldIds: [deferred.holdId],
        receipt: { mode: 'supplement', quantity: 2, replayed: false },
      } } })
      const { recordId } = sent.body.data.receipt
      expect(await send()).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
      const after = (await stockRows()).rows
      expect(after.filter(row => row.id !== recordId)).toEqual(split)
      expect(after.find(row => row.id === recordId)).toMatchObject({ version: 1,
        data: { [fields.componentCode]: 'OTHER', [fields.componentSpec]: 'M1', [fields.totalQuantity]: 2 } })
      const ledger = await readLedger()
      expect(ledger.receipts).toHaveLength(2)
      const rawReceipts = async () => (await query(`SELECT *, xmin::text AS tx FROM ${receiptTable}
        WHERE registration_id=$1 ORDER BY source_version`, [project.registrationId])).rows
      const committed = await rawReceipts()
      expect(committed).toMatchObject([{ record_id: splitId }, { record_id: recordId }])
      const { received, audits } = standaloneReview(project)
      const kept = await audits()
      expect(kept).toMatchObject([{ subject_id: deferred.holdId, detail: { operation: 'selected_change_plan_deferred',
        registrationId: project.registrationId, snapshotVersion: 3 } }])
      const held = (await review('GET', 'holds')).body.data.page.holds
      expect(held).toMatchObject([{ id: deferred.holdId, status: 'open', previouslyKept: true }])
      expect(held[0]).not.toHaveProperty('reviewAfterDeferral')
      expect((await project.readAdvice()).selectedDispatch.holds).toEqual([deferred])
      const siblingHistory = await history(batchId)
      expect(siblingHistory).toMatchObject({ dispatchedCount: 1, rows: [{
        recordId, componentCode: 'OTHER', snapshotLineId: selected.candidates[0].selection.snapshotLineId,
        receivedQuantity: 6, comparisonQuantity: 4, dispatchedQuantity: 2,
      }] })
      const third = await received(batchId)
      expect(third).toMatchObject({
        selectedDeferrals: [{ snapshotLineId: deferred.candidates[0].selection.snapshotLineId, deferredAt: kept[0].created_at.toISOString() }],
      })
      const unchanged = async () => {
        expect((await stockRows()).rows).toEqual(after)
        expect(await readLedger()).toEqual(ledger)
        expect(await rawReceipts()).toEqual(committed)
        expect(await audits()).toEqual(kept)
        expect(await received(batchId)).toEqual(third)
        expect(await history(batchId)).toEqual(siblingHistory)
        expect(await history(increase.batchId)).toEqual(prior)
      }
      expect((await post('dry-run', {})).statusCode).toBe(200)
      expect(await receipt()).toEqual(sources)
      const repeated = (await review('GET', 'holds')).body.data.page.holds
      expect(repeated).toEqual([{ ...held[0], lastSeenAt: expect.any(String) }])
      expect((await review('GET', 'deferred-summary')).body.data).toEqual({ openCount: 1, deferredCount: 1 })
      expect((await project.readAdvice()).selectedDispatch.holds).toEqual([deferred])
      await unchanged()

      data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = '4'
      expect((await post('dry-run', {})).statusCode).toBe(200)
      const next = await receipt()
      expect(next).toHaveLength(4)
      expect(next.slice(0, 3)).toEqual(sources)
      const fourthId = next[3].source_batch_id
      const fourth = await received(fourthId)
      expect(fourth).not.toHaveProperty('selectedDeferrals')
      const incoming = fourth.rows.find((line: { componentCode: string }) => line.componentCode === 'PART')
      expect(incoming).toMatchObject({ receivedQuantity: 4, specification: 'M2' })
      const current = await review('GET', 'holds')
      expect(current.statusCode).toBe(200)
      const { page, readReceipt } = current.body.data
      const byRecord = (id: string) => page.holds.find((h: { contentChanges: { recordId: string }[] }) =>
        h.contentChanges[0].recordId === id)
      const renewed = byRecord(part.id)
      const covered = byRecord(other.id)
      expect(page.holds).toHaveLength(2)
      expect(renewed).toMatchObject({ status: 'open', previouslyKept: false, reviewAfterDeferral: true })
      expect(renewed.id).not.toBe(deferred.holdId)
      expect(renewed.fingerprint).not.toBe(held[0].fingerprint)
      // Four equals the physical M1 row, but two M2 units have already been issued.
      expect(renewed.contentChanges[0].fields).toEqual({ componentSpec: { before: 'M1', after: 'M2' } })
      expect(covered).toMatchObject({ status: 'open', previouslyKept: false })
      expect(covered).not.toHaveProperty('reviewAfterDeferral')
      expect((await review('GET', 'deferred-summary')).body.data).toEqual({ openCount: 2, deferredCount: 0 })
      const { proposal, refresh, selectedDispatch } = await project.readAdvice()
      const offer = (id: string) => selectedDispatch.holds.find((h: { holdId: string }) => h.holdId === id)
      const reduction = offer(renewed.id)
      const sibling = offer(covered.id)
      expect(selectedDispatch).not.toHaveProperty('restoredQuantityReviews')
      expect(sibling).toMatchObject({ sourceQuantity: 6, allowedModes: ['supplement'],
        candidates: [{ basis: 6, delta: 0, effect: 'no_change' }] })
      expect(reduction).toMatchObject({ sourceQuantity: 4, allowedModes: [], candidates: [{
        basis: 6, basisLabel: '原需求（第 1 批）', delta: -2, effect: 'review_reduction',
        reduction: { incomingModel: 'M2', requestedReduction: 2, protectedQuantity: 4, unknownQuantity: 2, maxReduction: 0 },
        selection: { snapshotBatchId: fourthId, snapshotVersion: 4, snapshotLineId: incoming.snapshotLineId,
          references: deferred.candidates[0].selection.references },
      }] })
      const echo = { confirmProjectNo: projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
        planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest, readReceipt: readReceipt.id }
      for (const [choice, otherChoice] of [[reduction, sibling], [sibling, reduction]]) {
        for (const mode of ['supplement', 'independent']) {
          const refused = await review('POST', 'change-plans/dispatch-selected', {
            ...echo, decisionVersion: refresh.decisionVersion, deferredHoldIds: [otherChoice.holdId],
            disposition: { holdId: choice.holdId, mode,
              ...(mode === 'supplement' ? { comparisonSelection: choice.candidates[0].selection } : {}) },
          })
          expect(refused).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
        }
      }
      expect(await review('POST', 'change-plans/confirm', { ...echo, candidates: [] })).toMatchObject({
        statusCode: 409, body: { error: { code: 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED' } },
      })
      expect((await review('GET', 'holds')).body.data.page.holds).toEqual(page.holds)
      expect(await history(fourthId)).toMatchObject({ snapshotVersion: 4, dispatchedCount: 0, rows: [] })
      expect(await received(fourthId)).toEqual(fourth)
      expect(await receipt()).toEqual(next)
      await unchanged()

      // The fifth BOM matches the original M1 row exactly, but the M2 supplement is still active.
      data.DN_PDM_PartLibraryInfo[1].Spec = 'M1'
      expect(await post('dry-run', {})).toMatchObject({ statusCode: 200, body: { data: {
        status: 'suspended', canApply: false, refreshHold: { held: true, holdCount: 1 },
      } } })
      const latest = await receipt()
      expect(latest).toHaveLength(5)
      expect(latest.slice(0, 4)).toEqual(next)
      const fifthId = latest[4].source_batch_id
      const fifth = await received(fifthId)
      const restored = fifth.rows.find((line: { componentCode: string }) => line.componentCode === 'PART')
      expect(restored).toMatchObject({ snapshotLineId: expect.any(String), specification: 'M1', receivedQuantity: 4, designUnit: '件' })
      const physical = await physicalVersions(project.projectId)
      const active = (await review('GET', 'holds')).body.data
      expect(active.page.holds).toMatchObject([{ status: 'open', contentChanges: [{ recordId: other.id }] }])
      const advice = await project.readAdvice()
      const holdId = active.page.holds[0].id
      expect(advice.proposal.holdIds).toEqual([holdId])
      expect(advice.selectedDispatch.holds).toMatchObject([{ holdId, sourceQuantity: 6, allowedModes: ['supplement'],
        candidates: [{ basis: 6, delta: 0, effect: 'no_change', selection: { snapshotBatchId: fifthId, snapshotVersion: 5,
          references: sibling.candidates[0].selection.references } }] }])
      // Exercise the write guards below even if the read-only projection regresses.
      expect.soft(advice.selectedDispatch.restoredQuantityReviews).toStrictEqual([{
        snapshotLineId: restored.snapshotLineId, componentCode: 'PART', model: 'M1',
        receivedQuantity: 4, comparisonQuantity: 6, designUnit: '件',
      }])
      const comparisonSelection = advice.selectedDispatch.holds[0].candidates[0].selection
      for (const mode of ['supplement', 'independent']) {
        expect(await review('POST', 'change-plans/dispatch-selected', {
          confirmProjectNo: projectNo, holdIds: advice.proposal.holdIds, holdSetFingerprint: advice.proposal.holdSetFingerprint,
          planFingerprint: advice.proposal.planFingerprint, sourceContentDigest: advice.proposal.sourceContentDigest,
          decisionVersion: advice.refresh.decisionVersion, readReceipt: active.readReceipt.id, deferredHoldIds: [],
          disposition: { holdId, mode, ...(mode === 'supplement' ? { comparisonSelection } : {}) },
        })).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
      }
      await revokeDuringAdvice(project, 1)
      expect((await project.readAdvice()).selectedDispatch).toEqual(advice.selectedDispatch)
      expect((await review('GET', 'holds')).body.data.page.holds).toEqual(active.page.holds)
      expect(await history(fifthId)).toMatchObject({ snapshotVersion: 5, dispatchedCount: 0, rows: [] })
      expect(await received(fifthId)).toEqual(fifth)
      expect(await received(fourthId)).toEqual(fourth)
      expect(await receipt()).toEqual(latest)
      expect(await physicalVersions(project.projectId)).toEqual(physical)
      await unchanged()

      // Even a note changes the supplement's proven version, without changing the sibling's offer.
      await transaction(() => patchRecord({ query, sheetId, recordId: splitId, expectedVersion: 1,
        changes: { [fields.notes]: 'Synthetic edit after dispatch' } }))
      const edited = await project.readAdvice()
      expect(edited.selectedDispatch.holds).toEqual(advice.selectedDispatch.holds)
      expect(edited.selectedDispatch).not.toHaveProperty('restoredQuantityReviews')
    } finally { vi.unstubAllEnvs() }
  })

  it.each(['first preview', 'retry after rollback', 'authorization lost before commit', 'stale supplement', 'next ordinary supplement'])(
    'verifies the original BOM return before archiving it without a hold (%s)', async timing => {
    try {
      const project = await firstRegisteredPull(1, { initialUsage: 4 })
      const { projectNo, sheetId, fieldIdMap: f, data, landed, stockRows, post, receipt, review, readBatch, readLedger } = project
      const original = landed.find(row => row.data[f.componentCode] === 'PART')
      if (!original) throw new Error('The original part was not written')
      await transaction(() => patchRecord({ query, sheetId, recordId: original.id, expectedVersion: original.version,
        changes: { [f.procurementDone]: true, [f.warehouseDone]: true } }))
      const preview = async (model: string, quantity: number) => {
        data.DN_PDM_PartLibraryInfo[1].Spec = model
        data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = String(quantity)
        return post('dry-run', {})
      }
      expect((await preview('M2', 6)).statusCode).toBe(200)
      const { proposal, selectedDispatch, refresh } = await project.readAdvice()
      const [offer] = selectedDispatch.holds
      const held = await review('GET', 'holds')
      const sent = await review('POST', 'change-plans/dispatch-selected', {
        confirmProjectNo: projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
        planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest,
        decisionVersion: refresh.decisionVersion, readReceipt: held.body.data.readReceipt.id, deferredHoldIds: [],
        disposition: { holdId: offer.holdId, mode: 'supplement', comparisonSelection: offer.candidates[0].selection, treatment: 'increment' },
      })
      expect(sent).toMatchObject({ statusCode: 200, body: { data: { receipt: { quantity: 2, replayed: false } } } })
      const splitId = sent.body.data.receipt.recordId
      const originalRows = (await stockRows()).rows
      expect(originalRows.find(row => row.id === original.id)).toMatchObject({ version: 2,
        data: { [f.componentSpec]: 'M1', [f.totalQuantity]: 4 } })
      expect(originalRows.find(row => row.id === splitId)).toMatchObject({ version: 1,
        data: { [f.componentSpec]: 'M2', [f.totalQuantity]: 2 } })
      for (const qty of [5, 4]) {
        expect(await preview('M2', qty)).toMatchObject({ statusCode: 200, body: { data: { status: 'suspended' } } })
      }
      const before = await receipt()
      expect(before).toHaveLength(4)
      const { received } = standaloneReview(project)
      const firstBatch = await received(before[0].source_batch_id)
      const firstLine = firstBatch.rows.find((line: { componentCode: string }) => line.componentCode === 'PART')
      expect(firstLine).toMatchObject({ snapshotLineId: expect.any(String), specification: 'M1', receivedQuantity: 4, designUnit: '件' })
      const expected = [{ snapshotLineId: firstLine.snapshotLineId, componentCode: 'PART', model: 'M1',
        receivedQuantity: 4, comparisonQuantity: 6, designUnit: '件' }]
      const otherProject = await firstRegisteredPull(1, { sharedTenantId: project.tenantId })
      const physical = await physicalVersions(project.projectId)
      const ledger = await readLedger()
      const priorHistory = async () => (await readBatch(before[1].source_batch_id, 'dispatch-history')).body.data
      const history = await priorHistory()
      expect(history).toMatchObject({ dispatchedCount: 1, rows: [{ componentCode: 'PART', dispatchedQuantity: 2 }] })
      const consult = () => project.governance.consult({ tenantId: project.tenantId, projectNo, sheetId })
      expect((await consult()).holds).toHaveLength(1)
      const current = async () => {
        const result = await review('GET', 'change-plans/current')
        expect(result.statusCode).toBe(200)
        return result.body.data
      }
      const noReview = async () => {
        const page = await current()
        expect(page).not.toHaveProperty('restoredQuantityReviews')
        expect(page).not.toHaveProperty('restoredQuantityReviewContext')
        await expectEmptyQuantityReview(project)
      }
      await noReview()
      if (timing === 'stale supplement') {
        await transaction(() => patchRecord({ query, sheetId, recordId: splitId, expectedVersion: 1,
          changes: { [f.notes]: 'Synthetic edit before the return' } }))
        const edited = await physicalVersions(project.projectId)
        const unverified = await preview('M1', 4)
        expect(unverified).toMatchObject({ statusCode: 200, body: { data: {
          status: 'suspended', canApply: false, dryRunToken: null, refreshHold: { held: true, holdCount: 0 },
        } } })
        expect(unverified.body.data.receivedArchive).not.toBe('available')
        await noReview()
        expect(await receipt()).toEqual(before)
        expect(await physicalVersions(project.projectId)).toEqual(edited)
        return
      }
      const latestReadCount = async () => (await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ${AUDIT_TABLE} WHERE tenant_id=$1 AND detail->>'operation'='latest_quantity_review_read'`,
        [project.tenantId])).rows[0].count
      const fifthProof = async () => {
        const { rows } = await client.query<{ batch: string; payload: string; payload_digest: string; witness: number; members: number }>(
          `SELECT s.source_batch_id AS batch, s.payload, s.payload_digest, s.verified_preview_state_version::int AS witness,
            (SELECT count(*)::int FROM integration_stock_prep_selected_source_member m
              WHERE (m.registration_id, m.state_id, m.source_content_digest, m.occurrence_digest)
                = (s.registration_id, s.state_id, s.source_content_digest, s.occurrence_digest)) AS members
            FROM integration_stock_prep_selected_source s WHERE s.registration_id=$1 AND s.source_version=5`, [project.registrationId])
        expect(rows).toHaveLength(1)
        return rows[0]
      }
      let attempted: Awaited<ReturnType<typeof receipt>> = []
      if (timing === 'retry after rollback' || timing === 'authorization lost before commit') {
        // Abort on the same checkout after writing both the physical BOM and its private receipt.
        let revoked = false
        project.runArchiveWithin.mockImplementationOnce((trx, scope, operation) =>
          project.host.runArchiveWithin(trx, scope, async api => {
            const bundle = await operation(api)
            attempted = await receipt()
            if (timing === 'retry after rollback') throw new Error('Synthetic fifth intake rollback')
            // The host rechecks the role before commit. Rolling back must also restore this fixture grant.
            revoked = (await query("DELETE FROM user_roles WHERE user_id=$1 AND role_id='admin'", [project.operator])).rowCount === 1
            return bundle
          }))
        expect(await preview('M1', 4)).toMatchObject({ statusCode: 200, body: { data: {
          status: 'suspended', canApply: false, dryRunToken: null, receivedArchive: 'unavailable',
          refreshHold: { held: true, holdCount: 0 },
        } } })
        expect(attempted).toHaveLength(5)
        expect(revoked).toBe(timing === 'authorization lost before commit')
        expect(attempted.slice(0, 4)).toEqual(before)
        expect(await receipt()).toEqual(before)
        expect(await physicalVersions(project.projectId)).toEqual(physical)
        expect(await readLedger()).toEqual(ledger)
      }
      let committed: Awaited<ReturnType<typeof fifthProof>> | undefined
      let archived = physical
      let previousContext: string | undefined
      for (const attempt of ['fifth', 'repeat']) {
        const response = await preview('M1', 4)
        expect(response).toMatchObject({ statusCode: 200, body: { data: { status: 'suspended', canApply: false,
          dryRunToken: null, refreshHold: { held: true, holdCount: 0 } } } })
        expect(response.body.data.receivedArchive).toBe('available')
        expect(response.body.data).not.toHaveProperty('alreadyCoveredByDispatch')
        expect(response.body.data).not.toHaveProperty('restoredQuantityReviews')
        const context = response.body.data.restoredQuantityReviewContext
        expect(context).toMatch(/^[a-f0-9]{64}$/)
        expect(context).not.toBe(previousContext)
        previousContext = context
        const state = await consult()
        expect(state.state).toMatchObject({ lastComputationSuspended: true, holdSetFingerprint: null,
          lastComputationSourceContentDigest: before[0].source_content_digest })
        // Reopen directly, before the operator has read a hold or a change plan for this computation.
        const reads = await latestReadCount()
        const reopened = await latestQuantityReview(project)
        expect(reopened.statusCode, JSON.stringify(reopened.body.error)).toBe(200)
        expect(reopened.body.data).toStrictEqual({
          registeredTarget: { projectNo, sheetId, registrationId: project.registrationId }, rows: expected,
        })
        expect((await latestQuantityReview(project)).body.data).toStrictEqual(reopened.body.data)
        expect(await latestReadCount()).toBe(reads + 2)
        expect((await consult()).state).toEqual(state.state)
        expect((await review('GET', 'holds')).body.data.page.holds).toEqual([])
        expect((await review('GET', 'deferred-summary')).body.data).toEqual({ openCount: 0, deferredCount: 0 })
        const page = await current()
        expect(page.refresh).toMatchObject({ status: 'executed_pending_settlement', governed: 'pilot', pilot: true })
        expect(page.proposal).toMatchObject({ blocked: 'no_content_hold', holdIds: [], recordCount: 0, records: [] })
        expect(page).not.toHaveProperty('selectedDispatch')
        expect(page.restoredQuantityReviewContext).toBe(context)
        expect(page.restoredQuantityReviews, attempt).toStrictEqual(expected)
        const sources = await receipt()
        expect(sources).toHaveLength(5)
        expect(sources.slice(0, 4)).toEqual(before)
        const fifth = sources[4]
        expect(fifth.source_content_digest).toBe(before[0].source_content_digest)
        expect(fifth.source_batch_id).not.toBe(before[0].source_batch_id)
        expect(fifth.occurrence_digest).not.toBe(before[0].occurrence_digest)
        const proof = await fifthProof()
        expect(proof).toMatchObject({ batch: fifth.source_batch_id, members: 0, witness: state.state.version })
        if (!committed) {
          if (attempted.length) {
            expect(fifth.source_batch_id).toBe(attempted[4].source_batch_id)
            expect(fifth.occurrence_digest).toBe(attempted[4].occurrence_digest)
            expect(fifth.tx).not.toBe(attempted[4].tx)
          }
          archived = await physicalVersions(project.projectId)
          expect(archived.length).toBeGreaterThan(physical.length)
          // Only the project's current-batch pointer advances. Every old batch, line and run stays intact.
          const projectSheet = getObjectSheetId(project.projectId, 'plm_stock_preparation_project')
          const pointer = physical.find(row => row.sheet_id === projectSheet && row.version === 4)
          expect(pointer).toBeDefined()
          expect(archived).toEqual(expect.arrayContaining(physical.filter(row => row !== pointer)))
          expect(archived).toContainEqual(expect.objectContaining({ sheet_id: projectSheet, id: pointer?.id, version: 5 }))
        } else {
          // Only the verified-preview witness may advance on an immediate same-content retry.
          expect(proof).toEqual({ ...committed, witness: committed.witness + 1 })
        }
        committed = proof
        const intake = await received(fifth.source_batch_id)
        expect(intake).toMatchObject({ snapshotVersion: 5, snapshotBatchId: fifth.source_batch_id })
        const incoming = intake.rows.find((line: { componentCode: string }) => line.componentCode === 'PART')
        expect(incoming).toMatchObject({ snapshotLineId: expect.any(String), specification: 'M1', receivedQuantity: 4, designUnit: '件' })
        expect(incoming.snapshotLineId).not.toBe(firstLine.snapshotLineId)
        if (attempt === 'repeat') await checkReceivedHistoryAccess(project, fifth.source_batch_id, intake)
        expect(await readBatch(fifth.source_batch_id, 'dispatch-history')).toMatchObject({ statusCode: 200,
          body: { data: { snapshotVersion: 5, dispatchedCount: 0, rows: [] } } })
        expect(await received(before[0].source_batch_id)).toEqual(firstBatch)
        expect(await physicalVersions(project.projectId)).toEqual(archived)
        expect((await stockRows()).rows).toEqual(originalRows)
        expect(await readLedger()).toEqual(ledger)
        expect(await priorHistory()).toEqual(history)
      }
      if (timing === 'next ordinary supplement') {
        const five = await receipt()
        const { detail } = await batchReader(project)
        const changes = await detail(five[4].source_batch_id, 'changes')
        expect(changes.statusCode).toBe(200)
        expect(changes.body.data).toMatchObject({ snapshotVersion: 5, baseSnapshotVersion: 4,
          counts: { added: 0, removed: 0, increased: 0, decreased: 0, specChanged: 1 }, reviewCount: 0,
          rows: [{ componentCode: 'PART', beforeQuantity: 4, afterQuantity: 4,
            beforeSpecification: 'M2', afterSpecification: 'M1', changes: ['specChanged'] }] })

        const nextPreview = await preview('M2', 7)
        expect(nextPreview.body.data).not.toHaveProperty('alreadyCoveredByDispatch')
        expect(nextPreview).toMatchObject({ statusCode: 200, body: { data: {
          status: 'suspended', receivedArchive: 'available', canApply: false, dryRunToken: null, refreshHold: { holdCount: 1 },
        } } })
        const six = await receipt()
        expect(six).toHaveLength(6)
        expect(six.slice(0, 5)).toEqual(five)
        const sixthId = six[5].source_batch_id
        const raw = await received(sixthId)
        const line = raw.rows.find((r: { componentCode: string }) => r.componentCode === 'PART')
        expect(line).toMatchObject({ specification: 'M2', receivedQuantity: 7, designUnit: '件', snapshotLineId: expect.any(String) })
        const opened = (await review('GET', 'holds')).body.data
        expect(opened.page.holds).toMatchObject([{ status: 'open' }])
        const holdId = opened.page.holds[0].id
        const page = await current()
        expect(page.proposal).toMatchObject({ blocked: null, holdIds: [holdId] })
        expect(page).not.toHaveProperty('restoredQuantityReviews')
        expect(page.selectedDispatch.holds).toMatchObject([{ holdId, sourceQuantity: 7,
          allowedModes: expect.arrayContaining(['supplement']), candidates: [{ basis: 6, delta: 1, effect: 'supplement',
            modelTreatmentRequired: true, selection: { snapshotBatchId: sixthId, snapshotVersion: 6, snapshotLineId: line.snapshotLineId } }] }])
        const comparisonSelection = page.selectedDispatch.holds[0].candidates[0].selection
        expect(comparisonSelection.references).toHaveLength(2)
        expect(comparisonSelection.references).toEqual(expect.arrayContaining([
          { recordId: original.id, recordVersion: 2 }, { recordId: splitId, recordVersion: 1 },
        ]))
        expect((await stockRows()).rows).toEqual(originalRows)
        const send = () => review('POST', 'change-plans/dispatch-selected', {
          confirmProjectNo: projectNo, holdIds: page.proposal.holdIds, holdSetFingerprint: page.proposal.holdSetFingerprint,
          planFingerprint: page.proposal.planFingerprint, sourceContentDigest: page.proposal.sourceContentDigest,
          decisionVersion: page.refresh.decisionVersion, readReceipt: opened.readReceipt.id, deferredHoldIds: [],
          disposition: { holdId, mode: 'supplement', comparisonSelection, treatment: 'increment' },
        })
        const result = await send()
        expect(result, JSON.stringify(result.body.error)).toMatchObject({ statusCode: 200, body: { data: {
          receipt: { mode: 'supplement', quantity: 1, replayed: false },
        } } })
        const added = result.body.data.receipt.recordId
        const after = (await stockRows()).rows
        expect(after.filter(row => row.id !== added)).toEqual(originalRows)
        expect(after.find(row => row.id === added)).toMatchObject({ version: 1,
          data: { [f.componentCode]: 'PART', [f.componentSpec]: 'M2', [f.totalQuantity]: 1 } })
        expect(after.filter(row => row.data[f.componentCode] === 'PART')
          .reduce((total, row) => total + Number(row.data[f.totalQuantity]), 0)).toBe(7)
        expect((await send()).statusCode).toBe(409)
        expect((await stockRows()).rows).toEqual(after)
        expect((await readLedger()).receipts).toHaveLength(2)
        expect((await readBatch(sixthId, 'dispatch-history')).body.data).toMatchObject({ snapshotVersion: 6,
          dispatchedCount: 1, rows: [{ recordId: added, snapshotLineId: line.snapshotLineId,
            receivedQuantity: 7, comparisonQuantity: 6, dispatchedQuantity: 1 }] })
        expect((await readBatch(five[4].source_batch_id, 'dispatch-history')).body.data)
          .toMatchObject({ snapshotVersion: 5, dispatchedCount: 0, rows: [] })
        expect(await fifthProof()).toEqual(committed)
        expect(await priorHistory()).toEqual(history)
        const repeatSixth = async (rows: typeof after) => {
          const versions = await physicalVersions(project.projectId)
          const dispatches = await readLedger()
          const again = await preview('M2', 7)
          expect(again).toMatchObject({ statusCode: 200, body: { data: { status: 'suspended', canApply: false,
            dryRunToken: null, refreshHold: { held: true, holdCount: 0 } } } })
          expect(again.body.data.alreadyCoveredByDispatch).toBe(true)
          expect(again.body.data.restoredQuantityReviewContext).toMatch(/^[a-f0-9]{64}$/)
          expect(again.body.data).not.toHaveProperty('receivedArchive')
          expect((await review('GET', 'holds')).body.data.page.holds).toEqual([])
          const latest = await current()
          expect(latest.proposal).toMatchObject({ blocked: 'no_content_hold', holdIds: [], recordCount: 0, records: [] })
          expect(latest).not.toHaveProperty('selectedDispatch')
          expect(latest).not.toHaveProperty('restoredQuantityReviews')
          await expectEmptyQuantityReview(project)
          expect((await send()).statusCode).toBe(409)
          expect(await receipt()).toEqual(six)
          expect(await received(sixthId)).toEqual(raw)
          expect(await physicalVersions(project.projectId)).toEqual(versions)
          expect((await stockRows()).rows).toEqual(rows)
          expect(await readLedger()).toEqual(dispatches)
        }
        await repeatSixth(after)
        await repeatSixth(after)
        const untouched = async () => (await physicalVersions(project.projectId)).filter(row => row.sheet_id !== sheetId || row.id !== added)
        const beforeFill = await untouched()
        const roles = await fillDispatchedSupplement(project, added, {
          model: 'M2', quantity: 1, batchId: sixthId, priorParts: [{ id: splitId, version: 1 }],
        })
        expect(await untouched()).toEqual(beforeFill)
        const filled = (await stockRows()).rows
        expect(filled.filter(row => row.id !== added)).toEqual(originalRows)
        expect(filled.find(row => row.id === added)).toMatchObject({ version: 3, data: {
          [f.notes]: 'Synthetic plan', [f.leadTimeDays]: 0, [f.componentSpec]: 'M2', [f.totalQuantity]: 1,
        } })
        await repeatSixth(filled)
        expect(await fifthProof()).toEqual(committed)
        expect(await priorHistory()).toEqual(history)
        expect((await readBatch(five[4].source_batch_id, 'dispatch-history')).body.data)
          .toMatchObject({ snapshotVersion: 5, dispatchedCount: 0, rows: [] })

        // The previous intake was M2 × 7. A new model still requires review even when demand totals match.
        const sixthHistory = (await readBatch(sixthId, 'dispatch-history')).body.data
        const priorLedger = await readLedger()
        const seventh = await preview('M3', 7)
        expect(seventh).toMatchObject({ statusCode: 200, body: { data: {
          status: 'suspended', receivedArchive: 'available', canApply: false, dryRunToken: null, refreshHold: { holdCount: 1 },
        } } })
        expect(seventh.body.data).not.toHaveProperty('alreadyCoveredByDispatch')
        const seven = await receipt()
        expect(seven).toHaveLength(7)
        expect(seven.slice(0, 6)).toEqual(six)
        const seventhId = seven[6].source_batch_id
        const seventhRaw = await received(seventhId)
        const incoming = seventhRaw.rows.find((r: { componentCode: string }) => r.componentCode === 'PART')
        expect(incoming).toMatchObject({ specification: 'M3', receivedQuantity: 7, designUnit: '件', snapshotLineId: expect.any(String) })
        expect((await detail(seventhId, 'changes')).body.data).toMatchObject({ snapshotVersion: 7, baseSnapshotVersion: 6,
          rows: [{ componentCode: 'PART', beforeQuantity: 7, afterQuantity: 7,
            beforeSpecification: 'M2', afterSpecification: 'M3', changes: ['specChanged'] }] })
        const versions = await physicalVersions(project.projectId)
        const pending = (await review('GET', 'holds')).body.data
        expect(pending.page.holds).toMatchObject([{ status: 'open', contentChanges: [{ recordId: original.id, recordVersion: 2,
          fields: { componentSpec: { before: 'M1', after: 'M3' }, totalQuantity: { before: 4, after: 7 } } }] }])
        const pendingId = pending.page.holds[0].id
        const advice = await current()
        expect(advice.proposal).toMatchObject({ blocked: null, holdIds: [pendingId] })
        expect(advice.selectedDispatch.holds).toMatchObject([{ holdId: pendingId, sourceQuantity: 7,
          allowedModes: ['supplement', 'independent'],
          candidates: [{ basis: 7, delta: 0, effect: 'no_change', modelTreatmentRequired: false, selection: {
            snapshotBatchId: seventhId, snapshotLineId: incoming.snapshotLineId, snapshotVersion: 7,
          } }] }])
        const [candidate] = advice.selectedDispatch.holds[0].candidates
        expect(candidate).not.toHaveProperty('modelChange')
        const selection = candidate.selection
        expect(selection.references).toHaveLength(3)
        expect(selection.references).toEqual(expect.arrayContaining([
          { recordId: original.id, recordVersion: 2 }, { recordId: splitId, recordVersion: 1 }, { recordId: added, recordVersion: 3 },
        ]))
        const echo = { confirmProjectNo: projectNo, holdIds: advice.proposal.holdIds, holdSetFingerprint: advice.proposal.holdSetFingerprint,
          planFingerprint: advice.proposal.planFingerprint, sourceContentDigest: advice.proposal.sourceContentDigest,
          readReceipt: pending.readReceipt.id }
        expect(await review('POST', 'change-plans/confirm', { ...echo, candidates: [] })).toMatchObject({
          statusCode: 409, body: { error: { code: 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED' } },
        })
        expect(await review('POST', 'change-plans/dispatch-selected', {
          ...echo, decisionVersion: advice.refresh.decisionVersion, deferredHoldIds: [],
          disposition: { holdId: pendingId, mode: 'supplement', comparisonSelection: selection },
        })).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
        expect((await review('GET', 'holds')).body.data.page.holds).toEqual(pending.page.holds)
        expect((await readBatch(seventhId, 'dispatch-history')).body.data).toMatchObject({ snapshotVersion: 7, dispatchedCount: 0, rows: [] })
        expect(await received(seventhId)).toEqual(seventhRaw)
        expect(await received(sixthId)).toEqual(raw)
        expect((await readBatch(sixthId, 'dispatch-history')).body.data).toEqual(sixthHistory)
        expect(await priorHistory()).toEqual(history)
        expect(await receipt()).toEqual(seven)
        expect(await readLedger()).toEqual(priorLedger)
        expect((await stockRows()).rows).toEqual(filled)
        expect(await physicalVersions(project.projectId)).toEqual(versions)

        // Defer the exact received line. A later same-quantity model change needs its own decision.
        const { keep, audits } = standaloneReview(project)
        const deferLine = async (hold: { id: string, fingerprint: string }, version: number, snapshotLineId: string) => {
          expect(await keep(hold.id, hold.fingerprint)).toMatchObject({ statusCode: 200, body: { data: { kept: true, holdId: hold.id } } })
          const kept = (await audits()).filter(row => row.subject_id === hold.id)
          expect(kept).toMatchObject([{ detail: { operation: 'continuation_hold_kept', kind: 'content_change',
            registrationId: project.registrationId, snapshotVersion: version } }])
          expect((await review('GET', 'deferred-summary')).body.data).toEqual({ openCount: 1, deferredCount: 1 })
          expect((await review('GET', 'holds')).body.data.page.holds).toMatchObject([{ id: hold.id, previouslyKept: true }])
          return [{ snapshotLineId, deferredAt: kept[0].created_at.toISOString() }]
        }
        const seventhKept = { ...seventhRaw, standaloneDeferrals: await deferLine(pending.page.holds[0], 7, incoming.snapshotLineId) }
        expect(await received(seventhId)).toEqual(seventhKept)
        expect(await physicalVersions(project.projectId)).toEqual(versions)
        const unchanged = await preview('M3', 7)
        expect(unchanged).toMatchObject({ statusCode: 200, body: { data: {
          status: 'suspended', receivedArchive: 'available', canApply: false, dryRunToken: null, refreshHold: { holdCount: 1 },
        } } })
        expect(unchanged.body.data).not.toHaveProperty('alreadyCoveredByDispatch')
        const repeated = await receipt()
        // The verification witness can advance on a retry, while the received batch and physical lines remain the same.
        expect(repeated).toEqual([...six, { ...seven[6], tx: expect.any(String) }])
        expect((await review('GET', 'holds')).body.data.page.holds).toMatchObject([{
          id: pendingId, fingerprint: pending.page.holds[0].fingerprint, previouslyKept: true, status: 'open',
        }])
        expect((await review('GET', 'deferred-summary')).body.data).toEqual({ openCount: 1, deferredCount: 1 })
        expect(await audits()).toHaveLength(1)
        expect(await received(seventhId)).toEqual(seventhKept)
        expect(await physicalVersions(project.projectId)).toEqual(versions)
        const eighth = await preview('M4', 7)
        expect(eighth).toMatchObject({ statusCode: 200, body: { data: {
          status: 'suspended', receivedArchive: 'available', canApply: false, dryRunToken: null, refreshHold: { holdCount: 1 },
        } } })
        expect(eighth.body.data).not.toHaveProperty('alreadyCoveredByDispatch')
        const eight = await receipt()
        expect(eight).toHaveLength(8)
        expect(eight.slice(0, 7)).toEqual(repeated)
        const eighthId = eight[7].source_batch_id
        const eighthRaw = await received(eighthId)
        expect(eighthRaw).not.toHaveProperty('standaloneDeferrals')
        const nextLine = eighthRaw.rows.find((r: { componentCode: string }) => r.componentCode === 'PART')
        expect(nextLine).toMatchObject({ specification: 'M4', receivedQuantity: 7, designUnit: '件', snapshotLineId: expect.any(String) })
        expect((await detail(eighthId, 'changes')).body.data).toMatchObject({ snapshotVersion: 8, baseSnapshotVersion: 7,
          rows: [{ componentCode: 'PART', beforeQuantity: 7, afterQuantity: 7,
            beforeSpecification: 'M3', afterSpecification: 'M4', changes: ['specChanged'] }] })
        const renewed = (await review('GET', 'holds')).body.data.page.holds
        expect(renewed).toMatchObject([{ status: 'open', previouslyKept: false, reviewAfterDeferral: true,
          contentChanges: [{ recordId: original.id, recordVersion: 2, fields: { componentSpec: { before: 'M1', after: 'M4' } } }] }])
        expect(renewed[0].id).not.toBe(pendingId)
        expect((await review('GET', 'deferred-summary')).body.data).toEqual({ openCount: 1, deferredCount: 0 })
        expect((await current()).selectedDispatch.holds).toMatchObject([{ holdId: renewed[0].id, sourceQuantity: 7,
          candidates: [{ basis: 7, delta: 0, effect: 'no_change', selection: { snapshotBatchId: eighthId,
            snapshotLineId: nextLine.snapshotLineId, snapshotVersion: 8, references: selection.references } }] }])
        const eighthVersions = await physicalVersions(project.projectId)
        expect(await keep(pendingId, pending.page.holds[0].fingerprint)).toMatchObject({
          statusCode: 409, body: { error: { details: { reason: 'hold_not_open' } } },
        })
        const eighthKept = { ...eighthRaw, standaloneDeferrals: await deferLine(renewed[0], 8, nextLine.snapshotLineId) }
        expect(await audits()).toHaveLength(2)
        expect(await received(seventhId)).toEqual(seventhKept)
        expect(await received(eighthId)).toEqual(eighthKept)
        for (const id of [seventhId, eighthId]) {
          expect((await readBatch(id, 'dispatch-history')).body.data).toMatchObject({ snapshotBatchId: id, dispatchedCount: 0, rows: [] })
        }
        expect((await readBatch(sixthId, 'dispatch-history')).body.data).toEqual(sixthHistory)
        expect(await priorHistory()).toEqual(history)
        expect(await receipt()).toEqual(eight)
        expect(await readLedger()).toEqual(priorLedger)
        expect((await stockRows()).rows).toEqual(filled)
        expect(await physicalVersions(project.projectId)).toEqual(eighthVersions)

        // Reopen the deferred item. Only a fresh, explicit independent choice adds a separate requirement.
        const reopened = (await review('GET', 'holds')).body.data
        const independentId = renewed[0].id
        expect(reopened.page.holds).toMatchObject([{ id: independentId, status: 'open', previouslyKept: true }])
        const fresh = await current()
        expect(fresh.selectedDispatch.holds).toMatchObject([{ holdId: independentId, allowedModes: expect.arrayContaining(['independent']),
          candidates: [{ basis: 7, delta: 0, effect: 'no_change', selection: { snapshotBatchId: eighthId, snapshotLineId: nextLine.snapshotLineId } }] }])
        const issueIndependent = () => review('POST', 'change-plans/dispatch-selected', {
          confirmProjectNo: projectNo, holdIds: fresh.proposal.holdIds, holdSetFingerprint: fresh.proposal.holdSetFingerprint,
          planFingerprint: fresh.proposal.planFingerprint, sourceContentDigest: fresh.proposal.sourceContentDigest,
          decisionVersion: fresh.refresh.decisionVersion, readReceipt: reopened.readReceipt.id, deferredHoldIds: [],
          disposition: { holdId: independentId, mode: 'independent' },
        })
        const issued = await issueIndependent()
        expect(issued, JSON.stringify(issued.body.error)).toMatchObject({ statusCode: 200, body: { data: {
          state: 'selection_applied', selectedHoldIds: [independentId], deferredHoldIds: [],
          receipt: { mode: 'independent', quantity: 7, replayed: false },
        } } })
        const newId = issued.body.data.receipt.recordId
        const separate = (await stockRows()).rows
        expect(separate).toHaveLength(filled.length + 1)
        expect(separate.filter(row => row.id !== newId)).toEqual(filled)
        const newRow = separate.find(row => row.id === newId)
        expect(newRow).toMatchObject({ version: 1, data: { [f.componentCode]: 'PART', [f.componentSpec]: 'M4', [f.totalQuantity]: 7 } })
        for (const field of [f.notes, f.leadTimeDays, f.procurementDone, f.warehouseDone]) expect(newRow?.data).not.toHaveProperty(field)
        expect(separate.filter(row => row.data[f.componentCode] === 'PART')
          .reduce((total, row) => total + Number(row.data[f.totalQuantity]), 0)).toBe(14)
        expect((await issueIndependent()).statusCode).toBe(409)
        expect((await stockRows()).rows).toEqual(separate)
        expect((await readLedger()).receipts).toHaveLength(3)
        expect((await readBatch(eighthId, 'dispatch-history')).body.data).toMatchObject({ snapshotVersion: 8,
          registeredTarget: { projectNo, sheetId, registrationId: project.registrationId }, dispatchedCount: 1,
          rows: [{ recordId: newId, mode: 'independent', snapshotLineId: nextLine.snapshotLineId, componentCode: 'PART',
            receivedQuantity: 7, comparisonQuantity: null, dispatchedQuantity: 7 }] })
        expect((await readBatch(seventhId, 'dispatch-history')).body.data).toMatchObject({ snapshotVersion: 7, dispatchedCount: 0, rows: [] })
        expect(await received(seventhId)).toEqual(seventhKept)
        expect(await received(eighthId)).toEqual(eighthKept)
        expect((await readBatch(sixthId, 'dispatch-history')).body.data).toEqual(sixthHistory)
        expect(await priorHistory()).toEqual(history)
        expect(await receipt()).toEqual(eight)

        const independentLedger = await readLedger()
        const independentHistory = (await readBatch(eighthId, 'dispatch-history')).body.data
        const beforeRetry = await physicalVersions(project.projectId)
        const retry = await preview('M4', 7)
        expect(retry).toMatchObject({ statusCode: 200, body: { data: {
          status: 'suspended', alreadyCoveredByDispatch: true, canApply: false, dryRunToken: null,
          restoredQuantityReviewContext: expect.stringMatching(/^[a-f0-9]{64}$/), refreshHold: { held: true, holdCount: 0 },
        } } })
        expect(retry.body.data).not.toHaveProperty('receivedArchive')
        expect((await review('GET', 'holds')).body.data.page.holds).toEqual([])
        expect((await current()).proposal).toMatchObject({ blocked: 'no_content_hold', holdIds: [], records: [] })
        expect(await receipt()).toEqual(eight)
        expect(await physicalVersions(project.projectId)).toEqual(beforeRetry)

        // The same content as batch six is a new occurrence after M3 and M4. Compare the two demands separately.
        const ninth = await preview('M2', 7)
        expect(ninth).toMatchObject({ statusCode: 200, body: { data: {
          status: 'suspended', receivedArchive: 'available', canApply: false, dryRunToken: null, refreshHold: { holdCount: 1 },
        } } })
        expect(ninth.body.data).not.toHaveProperty('alreadyCoveredByDispatch')
        const nine = await receipt()
        expect(nine).toHaveLength(9)
        expect(nine.slice(0, 8)).toEqual(eight)
        expect(nine[8].source_content_digest).toBe(six[5].source_content_digest)
        expect(nine[8].occurrence_digest).not.toBe(six[5].occurrence_digest)
        const ninthId = nine[8].source_batch_id
        expect(ninthId).not.toBe(sixthId)
        const ninthRaw = await received(ninthId)
        const returned = ninthRaw.rows.find((row: { componentCode: string }) => row.componentCode === 'PART')
        expect(returned).toMatchObject({ specification: 'M2', receivedQuantity: 7, designUnit: '件', snapshotLineId: expect.any(String) })
        expect(returned.snapshotLineId).not.toBe(line.snapshotLineId)
        expect((await detail(ninthId, 'changes')).body.data).toMatchObject({ snapshotVersion: 9, baseSnapshotVersion: 8,
          rows: [{ componentCode: 'PART', beforeQuantity: 7, afterQuantity: 7,
            beforeSpecification: 'M4', afterSpecification: 'M2', changes: ['specChanged'] }] })
        const openNinth = (await review('GET', 'holds')).body.data
        expect(openNinth.page.holds).toMatchObject([{ status: 'open', previouslyKept: false }])
        const ninthHold = openNinth.page.holds[0].id
        const options = await current()
        expect(options.proposal).toMatchObject({ blocked: null, holdIds: [ninthHold] })
        expect(options.selectedDispatch.holds).toMatchObject([{ holdId: ninthHold, sourceQuantity: 7 }])
        const comparisons = options.selectedDispatch.holds[0].candidates
        expect(comparisons).toHaveLength(2)
        expect(comparisons.map((item: { selection: { references: unknown[] } }) => item.selection.references))
          .toEqual(expect.arrayContaining([selection.references, [{ recordId: newId, recordVersion: 1 }]]))
        const ninthVersions = await physicalVersions(project.projectId)
        const ninthEcho = { confirmProjectNo: projectNo, holdIds: options.proposal.holdIds,
          holdSetFingerprint: options.proposal.holdSetFingerprint, planFingerprint: options.proposal.planFingerprint,
          sourceContentDigest: options.proposal.sourceContentDigest, readReceipt: openNinth.readReceipt.id }
        expect(await review('POST', 'change-plans/confirm', { ...ninthEcho, candidates: [] })).toMatchObject({
          statusCode: 409, body: { error: { code: 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED' } },
        })
        for (const item of comparisons) {
          expect(item).toMatchObject({ basis: 7, delta: 0, effect: 'no_change', selection: {
            snapshotBatchId: ninthId, snapshotVersion: 9, snapshotLineId: returned.snapshotLineId,
          } })
          expect(await review('POST', 'change-plans/dispatch-selected', {
            ...ninthEcho, decisionVersion: options.refresh.decisionVersion, deferredHoldIds: [],
            disposition: { holdId: ninthHold, mode: 'supplement', comparisonSelection: item.selection },
          })).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
        }
        expect((await review('GET', 'holds')).body.data.page.holds).toEqual(openNinth.page.holds)
        expect((await readBatch(ninthId, 'dispatch-history')).body.data).toMatchObject({ snapshotVersion: 9, dispatchedCount: 0, rows: [] })
        expect((await readBatch(eighthId, 'dispatch-history')).body.data).toEqual(independentHistory)
        expect((await readBatch(sixthId, 'dispatch-history')).body.data).toEqual(sixthHistory)
        expect(await received(eighthId)).toEqual(eighthKept)
        expect(await received(seventhId)).toEqual(seventhKept)
        expect(await received(sixthId)).toEqual(raw)
        expect(await receipt()).toEqual(nine)
        expect(await readLedger()).toEqual(independentLedger)
        expect((await stockRows()).rows).toEqual(separate)
        expect(await physicalVersions(project.projectId)).toEqual(ninthVersions)

        // A return to the original drawing is not a request to reduce or merge the independent demand.
        const restored = await preview('M1', 4)
        expect(restored).toMatchObject({ statusCode: 200, body: { data: { status: 'suspended', canApply: false,
          dryRunToken: null, refreshHold: { held: true, holdCount: 0 } } } })
        expect(restored.body.data).not.toHaveProperty('alreadyCoveredByDispatch')
        expect(restored.body.data).not.toHaveProperty('receivedArchive')
        expect(restored.body.data).not.toHaveProperty('restoredQuantityReviews')
        expect(restored.body.data.restoredQuantityReviewContext).toMatch(/^[a-f0-9]{64}$/)
        const rows = [{ ...expected[0], comparisonQuantity: 7, independentDemand: { snapshotVersion: 8, model: 'M4', quantity: 7 } }]
        expect((await latestQuantityReview(project)).body.data).toStrictEqual({
          registeredTarget: { projectNo, sheetId, registrationId: project.registrationId }, rows,
        })
        const restoredPlan = await current()
        expect(restoredPlan.restoredQuantityReviews).toStrictEqual(rows)
        expect(restoredPlan.restoredQuantityReviewContext).toBe(restored.body.data.restoredQuantityReviewContext)
        expect(restoredPlan.proposal).toMatchObject({ blocked: 'no_content_hold', holdIds: [], records: [] })
        expect(restoredPlan).not.toHaveProperty('selectedDispatch')
        expect((await review('GET', 'holds')).body.data.page.holds).toEqual([])
        expect(await received(ninthId)).toEqual(ninthRaw)
        expect(await receipt()).toEqual(nine)
        expect(await readLedger()).toEqual(independentLedger)
        expect((await stockRows()).rows).toEqual(separate)
        expect(await physicalVersions(project.projectId)).toEqual(ninthVersions)
        data.DN_PDM_PartLibraryInfo[0].Unit = '套'
        expect((await preview('M1', 4)).statusCode).toBe(200)
        await noReview()
        expect(await receipt()).toEqual(nine)
        expect(await physicalVersions(project.projectId)).toEqual(ninthVersions)

        // The two groups both contain seven units. Only batch eight owns the independent M4 requirement.
        data.DN_PDM_PartLibraryInfo[0].Unit = '件'
        const increase = await preview('M4', 8)
        expect(increase).toMatchObject({ statusCode: 200, body: { data: { status: 'suspended', receivedArchive: 'available',
          canApply: false, dryRunToken: null, refreshHold: { holdCount: 1 } } } })
        expect(increase.body.data).not.toHaveProperty('alreadyCoveredByDispatch')
        await noReview()
        const ten = await receipt()
        expect(ten).toHaveLength(10)
        expect(ten.slice(0, 9)).toEqual(nine)
        const tenthId = ten[9].source_batch_id
        const tenthRaw = await received(tenthId)
        const increased = tenthRaw.rows.find((row: { componentCode: string }) => row.componentCode === 'PART')
        expect(increased).toMatchObject({ specification: 'M4', receivedQuantity: 8, snapshotLineId: expect.any(String) })
        const freshHolds = (await review('GET', 'holds')).body.data
        const plan = await current()
        const tenthHold = freshHolds.page.holds[0].id
        expect(plan.selectedDispatch.holds).toMatchObject([{ holdId: tenthHold, sourceQuantity: 8 }])
        const choices = plan.selectedDispatch.holds[0].candidates
        expect(choices).toHaveLength(2)
        const chosen = choices.find((option: { selection: { references: { recordId: string }[] } }) =>
          option.selection.references.some(ref => ref.recordId === newId))
        expect(chosen).toMatchObject({ basisLabel: '第 8 批独立需求', basis: 7, delta: 1, effect: 'supplement',
          modelTreatmentRequired: false, selection: { snapshotBatchId: tenthId, snapshotLineId: increased.snapshotLineId, snapshotVersion: 10,
            references: [{ recordId: newId, recordVersion: 1 }], comparisonFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) } })
        expect(choices.find((option: unknown) => option !== chosen)).toMatchObject({
          basis: 7, delta: 1, effect: 'supplement', modelTreatmentRequired: true, selection: { references: selection.references },
        })
        const supplementIndependent = () => review('POST', 'change-plans/dispatch-selected', {
          confirmProjectNo: projectNo, holdIds: plan.proposal.holdIds, holdSetFingerprint: plan.proposal.holdSetFingerprint,
          planFingerprint: plan.proposal.planFingerprint, sourceContentDigest: plan.proposal.sourceContentDigest,
          decisionVersion: plan.refresh.decisionVersion, readReceipt: freshHolds.readReceipt.id, deferredHoldIds: [],
          disposition: { holdId: tenthHold, mode: 'supplement', comparisonSelection: chosen.selection },
        })
        const increment = await supplementIndependent()
        expect(increment, JSON.stringify(increment.body.error)).toMatchObject({ statusCode: 200, body: { data: {
          state: 'selection_applied', receipt: { mode: 'supplement', quantity: 1, replayed: false },
        } } })
        const incrementId = increment.body.data.receipt.recordId
        const finalRows = (await stockRows()).rows
        expect(finalRows).toHaveLength(separate.length + 1)
        expect(finalRows.filter(row => row.id !== incrementId)).toEqual(separate)
        expect(finalRows.find(row => row.id === incrementId)).toMatchObject({ version: 1,
          data: { [f.componentCode]: 'PART', [f.componentSpec]: 'M4', [f.totalQuantity]: 1 } })
        expect((await supplementIndependent()).statusCode).toBe(409)
        expect((await stockRows()).rows).toEqual(finalRows)
        expect((await readBatch(tenthId, 'dispatch-history')).body.data).toMatchObject({ snapshotVersion: 10, dispatchedCount: 1,
          rows: [{ recordId: incrementId, mode: 'supplement', snapshotLineId: increased.snapshotLineId,
            receivedQuantity: 8, comparisonQuantity: 7, comparisonBasisBatchVersion: 8, dispatchedQuantity: 1 }] })
        expect((await readBatch(eighthId, 'dispatch-history')).body.data).toEqual(independentHistory)
        expect(await received(tenthId)).toEqual(tenthRaw)
        expect(await received(eighthId)).toEqual(eighthKept)
        expect(await receipt()).toEqual(ten)

        // Both filling roles have live workbench admission, but neither has permission to pull the BOM.
        const proofBefore = await physicalVersions(project.projectId)
        const issuedHistory = await detail(tenthId, 'dispatch-history')
        expect(issuedHistory.body.data).toMatchObject({ snapshotVersion: 10, dispatchedCount: 1, rows: [{ recordId: incrementId }] })
        expect((await detail(tenthId, 'received-lines')).body.data).toEqual(tenthRaw)
        const checkFillOnly = async (id: string, snapshotBatchId: string) => {
          const user = { id, tenantId: project.tenantId, permissions: fillPermissions, roles: ['user'] }
          for (const suffix of ['received-lines', 'dispatch-history', 'changes']) {
            const denied = await callRegisteredRoute(project.routes, 'GET',
              '/api/integration/stock-preparation/snapshot-batches/:snapshotBatchId/' + suffix, {
                user, authenticatedTenantId: project.tenantId, params: { snapshotBatchId },
                query: suffix === 'changes' ? { page: '0' } : {},
              })
            expect(denied.statusCode, suffix).toBe(403)
            expect(denied.body.data).toBeUndefined()
          }
        }
        for (const id of [roles.processActor, roles.planner]) {
          await query(`INSERT INTO user_namespace_admissions (user_id, namespace, enabled, source)
            VALUES ($1, 'stock-prep', true, 'test_fixture')`, [id])
          await checkFillOnly(id, tenthId)
        }
        const replacement = 'registration-' + randomUUID()
        await swapRegistration(project, project.registrationId, replacement)
        try {
          const stale = await detail(tenthId, 'dispatch-history')
          expect(stale.statusCode).toBe(200)
          expect(stale.body.data).toEqual({ snapshotBatchId: tenthId, snapshotVersion: 10, dispatchedCount: 0, rows: [] })
          expect((await detail(tenthId, 'received-lines')).statusCode).toBe(404)
        } finally { await swapRegistration(project, replacement, project.registrationId) }
        expect((await detail(tenthId, 'dispatch-history')).body.data).toEqual(issuedHistory.body.data)
        expect(await physicalVersions(project.projectId)).toEqual(proofBefore)

        // Use the existing view and the same role assignments, but only the tenth dispatch receipt.
        const existingView = async () => (await query('SELECT xmin::text AS tx FROM meta_views WHERE sheet_id=$1 AND id=$2',
          [sheetId, getObjectViewId(project.projectId, project.objectId, 'prep-todo')])).rows
        const viewBefore = await existingView()
        expect(viewBefore).toHaveLength(1)
        await fillDispatchedSupplement(project, incrementId, { model: 'M4', quantity: 1, batchId: tenthId, existingRoles: roles, verifyLifecycle: true,
          priorParts: [{ id: splitId, version: 1 }, { id: added, version: 3 }, { id: newId, version: 1 }] })
        expect(await existingView()).toEqual(viewBefore)
        const filledIncrement = (await stockRows()).rows
        expect(filledIncrement.filter(row => row.id !== incrementId)).toEqual(separate)
        expect(filledIncrement.find(row => row.id === incrementId)).toMatchObject({ version: 3, data: {
          [f.componentSpec]: 'M4', [f.totalQuantity]: 1, [f.notes]: 'Synthetic plan', [f.leadTimeDays]: 0,
        } })
        expect((await readBatch(eighthId, 'dispatch-history')).body.data).toEqual(independentHistory)
        expect((await readBatch(sixthId, 'dispatch-history')).body.data).toEqual(sixthHistory)
        expect(await received(tenthId)).toEqual(tenthRaw)
        expect(await receipt()).toEqual(ten)

        // A smaller M4 requirement can be compared with either demand, but neither has verified unexecuted units.
        const beforeReduction = await readLedger()
        const tenthHistory = (await readBatch(tenthId, 'dispatch-history')).body.data
        const decrease = await preview('M4', 6)
        expect(decrease).toMatchObject({ statusCode: 200, body: { data: { status: 'suspended', receivedArchive: 'available',
          canApply: false, dryRunToken: null, refreshHold: { holdCount: 1 } } } })
        expect(decrease.body.data).not.toHaveProperty('alreadyCoveredByDispatch')
        const eleven = await receipt()
        expect(eleven).toHaveLength(11)
        expect(eleven.slice(0, 10)).toEqual(ten)
        const eleventhId = eleven[10].source_batch_id
        const smaller = (await received(eleventhId)).rows.find((row: { componentCode: string }) => row.componentCode === 'PART')
        expect(smaller).toMatchObject({ specification: 'M4', receivedQuantity: 6, designUnit: '件' })
        const heldDecrease = (await review('GET', 'holds')).body.data
        expect(heldDecrease.page.holds).toMatchObject([{ status: 'open', previouslyKept: false }])
        const decreaseId = heldDecrease.page.holds[0].id
        const decreasePlan = await current()
        expect(decreasePlan.selectedDispatch.holds).toMatchObject([{ holdId: decreaseId, sourceQuantity: 6,
          allowedModes: ['supplement', 'independent'] }])
        const reductions = decreasePlan.selectedDispatch.holds[0].candidates
        expect(reductions).toHaveLength(2)
        const originalReview = reductions.find((item: { basis: number }) => item.basis === 7)
        const independentReview = reductions.find((item: { basis: number }) => item.basis === 8)
        expect(originalReview).toMatchObject({ basisLabel: '原需求（第 1 批）', delta: -1, effect: 'review_reduction',
          selection: { references: selection.references }, reduction: { incomingModel: 'M4', requestedReduction: 1,
            protectedQuantity: 4, unknownQuantity: 3, maxReduction: 0, models: [
              { model: 'M1', quantity: 4, protectedQuantity: 4, unknownQuantity: 0, maxReduction: 0 },
              { model: 'M2', quantity: 3, protectedQuantity: 0, unknownQuantity: 3, maxReduction: 0 },
            ] } })
        expect(independentReview).toMatchObject({ basisLabel: '第 8 批独立需求', delta: -2, effect: 'review_reduction',
          reduction: { incomingModel: 'M4', requestedReduction: 2, protectedQuantity: 0, unknownQuantity: 8, maxReduction: 0,
            models: [{ model: 'M4', quantity: 8, protectedQuantity: 0, unknownQuantity: 8, maxReduction: 0 }] } })
        expect(independentReview.selection.references).toHaveLength(2)
        expect(independentReview.selection.references).toEqual(expect.arrayContaining([
          { recordId: newId, recordVersion: 1 }, { recordId: incrementId, recordVersion: 3 },
        ]))
        const snapshot = await physicalVersions(project.projectId)
        const decreaseEcho = { confirmProjectNo: projectNo, holdIds: decreasePlan.proposal.holdIds,
          holdSetFingerprint: decreasePlan.proposal.holdSetFingerprint, planFingerprint: decreasePlan.proposal.planFingerprint,
          sourceContentDigest: decreasePlan.proposal.sourceContentDigest, readReceipt: heldDecrease.readReceipt.id }
        expect(await review('POST', 'change-plans/confirm', { ...decreaseEcho, candidates: [] })).toMatchObject({
          statusCode: 409, body: { error: { code: 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED' } },
        })
        for (const item of reductions) {
          expect(item.modelTreatmentRequired).toBe(false)
          expect(item).not.toHaveProperty('modelChange')
          expect(item.selection).toMatchObject({ snapshotBatchId: eleventhId, snapshotVersion: 11, snapshotLineId: smaller.snapshotLineId })
          const submit = (mode: string) => review('POST', 'change-plans/dispatch-selected', {
            ...decreaseEcho, decisionVersion: decreasePlan.refresh.decisionVersion, deferredHoldIds: [],
            disposition: { holdId: decreaseId, mode, comparisonSelection: item.selection },
          })
          expect((await submit('reduce')).statusCode).toBe(400)
          expect((await submit('supplement')).statusCode).toBe(409)
        }
        expect((await review('GET', 'holds')).body.data.page.holds).toEqual(heldDecrease.page.holds)
        expect((await readBatch(eleventhId, 'dispatch-history')).body.data).toMatchObject({ snapshotVersion: 11, dispatchedCount: 0, rows: [] })
        expect((await readBatch(tenthId, 'dispatch-history')).body.data).toEqual(tenthHistory)
        expect((await readBatch(eighthId, 'dispatch-history')).body.data).toEqual(independentHistory)
        expect(await receipt()).toEqual(eleven)
        expect(await readLedger()).toEqual(beforeReduction)
        expect((await stockRows()).rows).toEqual(filledIncrement)
        expect(await physicalVersions(project.projectId)).toEqual(snapshot)

        const deferredEleven = { ...await received(eleventhId),
          standaloneDeferrals: await deferLine(heldDecrease.page.holds[0], 11, smaller.snapshotLineId) }
        expect(await received(eleventhId)).toEqual(deferredEleven)
        expect(await preview('M4', 9)).toMatchObject({ statusCode: 200, body: { data: {
          status: 'suspended', receivedArchive: 'available', canApply: false, dryRunToken: null, refreshHold: { holdCount: 1 },
        } } })
        const twelve = await receipt()
        expect(twelve).toHaveLength(12)
        expect(twelve.slice(0, 11)).toEqual(eleven)
        const twelfthId = twelve[11].source_batch_id
        const larger = (await received(twelfthId)).rows.find((row: { componentCode: string }) => row.componentCode === 'PART')
        expect(larger).toMatchObject({ specification: 'M4', receivedQuantity: 9, designUnit: '件' })
        const reopenedIncrease = (await review('GET', 'holds')).body.data
        expect(reopenedIncrease.page.holds).toMatchObject([{ status: 'open', previouslyKept: false, reviewAfterDeferral: true }])
        const renewedId = reopenedIncrease.page.holds[0].id
        expect(renewedId).not.toBe(decreaseId)
        const nextPlan = await current()
        const [renewedOffer] = nextPlan.selectedDispatch.holds
        expect(renewedOffer).toMatchObject({ holdId: renewedId, sourceQuantity: 9 })
        expect(renewedOffer.candidates).toHaveLength(2)
        const compare = (basis: number) => renewedOffer.candidates.find((item: { basis: number }) => item.basis === basis)
        expect(compare(7)).toMatchObject({ basisLabel: '原需求（第 1 批）', delta: 2, effect: 'supplement',
          modelTreatmentRequired: true, selection: { references: originalReview.selection.references } })
        const alternate = compare(8)
        expect(alternate).toMatchObject({ basisLabel: '第 8 批独立需求', delta: 1, effect: 'supplement', modelTreatmentRequired: false,
          selection: { snapshotBatchId: twelfthId, snapshotVersion: 12, snapshotLineId: larger.snapshotLineId,
            references: independentReview.selection.references, comparisonFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) } })
        const sendNext = () => review('POST', 'change-plans/dispatch-selected', {
          confirmProjectNo: projectNo, holdIds: nextPlan.proposal.holdIds, holdSetFingerprint: nextPlan.proposal.holdSetFingerprint,
          planFingerprint: nextPlan.proposal.planFingerprint, sourceContentDigest: nextPlan.proposal.sourceContentDigest,
          decisionVersion: nextPlan.refresh.decisionVersion, readReceipt: reopenedIncrease.readReceipt.id, deferredHoldIds: [],
          disposition: { holdId: renewedId, mode: 'supplement', comparisonSelection: alternate.selection },
        })
        const latestIncrement = await sendNext()
        expect(latestIncrement, JSON.stringify(latestIncrement.body.error)).toMatchObject({ statusCode: 200,
          body: { data: { receipt: { mode: 'supplement', quantity: 1, replayed: false } } } })
        const nextId = latestIncrement.body.data.receipt.recordId
        const updatedRows = (await stockRows()).rows
        expect(updatedRows.filter(row => row.id !== nextId)).toEqual(filledIncrement)
        expect(updatedRows.find(row => row.id === nextId)).toMatchObject({ version: 1, data: {
          [f.componentCode]: 'PART', [f.componentSpec]: 'M4', [f.totalQuantity]: 1,
        } })
        expect((await sendNext()).statusCode).toBe(409)
        expect((await stockRows()).rows).toEqual(updatedRows)
        expect((await readBatch(twelfthId, 'dispatch-history')).body.data).toMatchObject({ snapshotVersion: 12, dispatchedCount: 1,
          rows: [{ recordId: nextId, mode: 'supplement', snapshotLineId: larger.snapshotLineId,
            receivedQuantity: 9, comparisonQuantity: 8, comparisonBasisBatchVersion: 8, dispatchedQuantity: 1 }] })
        expect((await readBatch(eleventhId, 'dispatch-history')).body.data).toMatchObject({ snapshotVersion: 11, dispatchedCount: 0, rows: [] })
        expect(await received(eleventhId)).toEqual(deferredEleven)
        expect((await readBatch(tenthId, 'dispatch-history')).body.data).toEqual(tenthHistory)
        expect((await readBatch(eighthId, 'dispatch-history')).body.data).toEqual(independentHistory)
        expect(await receipt()).toEqual(twelve)

        for (const id of [roles.processActor, roles.planner]) await checkFillOnly(id, twelfthId)
        await fillDispatchedSupplement(project, nextId, { model: 'M4', quantity: 1, batchId: twelfthId, existingRoles: roles,
          priorParts: [
            { id: splitId, version: 1 }, { id: added, version: 3 },
            { id: newId, version: 1, progress: { batchId: eighthId, pending: true } },
            { id: incrementId, version: 3, progress: { batchId: tenthId, pending: false } },
          ] })
        const filledNext = (await stockRows()).rows
        expect(filledNext.filter(row => row.id !== nextId)).toEqual(filledIncrement)
        expect(filledNext.find(row => row.id === nextId)).toMatchObject({ version: 3, data: {
          [f.componentSpec]: 'M4', [f.totalQuantity]: 1, [f.notes]: 'Synthetic plan', [f.leadTimeDays]: 0,
        } })
        expect((await readBatch(tenthId, 'dispatch-history')).body.data).toEqual(tenthHistory)
        expect((await readBatch(eighthId, 'dispatch-history')).body.data).toEqual(independentHistory)
        expect(await received(eleventhId)).toEqual(deferredEleven)
        expect(await receipt()).toEqual(twelve)
        expect((await query(`SELECT h.id, n.operation_id FROM stock_prep_row_handoffs h
          LEFT JOIN stock_prep_row_handoff_events e ON e.batch_id=h.id
          LEFT JOIN stock_prep_row_handoff_notices n ON n.operation_id=e.operation_id WHERE h.sheet_id=$1`, [sheetId])).rows).toEqual([])
        return
      }
      for (const key of ['recordCursor', 'recordLimit', 'receipt']) {
        const invalid = await latestQuantityReview(project, { [key]: key === 'receipt' ? 'a'.repeat(32) : '1' })
        expect(invalid.statusCode).toBe(400)
      }
      const unrelated = await latestQuantityReview(project, {}, project.user, otherProject.projectNo)
      expect(unrelated.statusCode).toBe(200)
      expect(unrelated.body.data).toStrictEqual({ rows: [] })
      const actor = { ...project.user }
      project.runtimeRead.mockImplementationOnce(async (tx, scope, observe) => {
        const rows = await project.host.readProjectWithin(tx, scope, observe)
        actor.roles = ['user']
        actor.permissions = fillPermissions
        return rows
      })
      const revoked = await latestQuantityReview(project, {}, actor)
      expect(revoked.statusCode).toBe(403)
      expect(revoked.body.data).toBeUndefined()
      await revokeDuringAdvice(project, 0)
      const replacement = 'registration-' + randomUUID()
      await swapRegistration(project, project.registrationId, replacement)
      try { await noReview() }
      finally { await swapRegistration(project, replacement, project.registrationId) }
      expect(await current()).toMatchObject({ restoredQuantityReviewContext: previousContext, restoredQuantityReviews: expected })

      // Changing the assembly unit alters the source without touching PART or opening an ordinary hold.
      const uninterrupted = await receipt()
      data.DN_PDM_PartLibraryInfo[0].Unit = '套'
      expect(await preview('M1', 4)).toMatchObject({ statusCode: 200, body: { data: {
        status: 'suspended', canApply: false, dryRunToken: null, refreshHold: { holdCount: 0 },
      } } })
      expect((await consult()).state.lastComputationSourceContentDigest).not.toBe(before[0].source_content_digest)
      await noReview()
      expect(await receipt()).toEqual(uninterrupted)
      data.DN_PDM_PartLibraryInfo[0].Unit = '件'
      const returnAfterGap = await preview('M1', 4)
      expect(returnAfterGap.statusCode).toBe(200)
      expect(returnAfterGap.body.data.receivedArchive).not.toBe('available')
      expect((await current()).restoredQuantityReviews).toStrictEqual(expected)
      expect(await receipt()).toEqual(uninterrupted)
      expect(await fifthProof()).toEqual(committed)
      expect(await physicalVersions(project.projectId)).toEqual(archived)
      await transaction(() => patchRecord({ query, sheetId, recordId: splitId, expectedVersion: 1,
        changes: { [f.notes]: 'Synthetic version change' } }))
      await noReview()
    } finally { vi.unstubAllEnvs() }
  })

  it('rehearses a multi-row reduction atomically, with receipt failure, stale rows and conflicting retries', async () => {
    const rows = [
      { recordId: 'synthetic-a', recordVersion: 2, model: 'A', quantity: 4 },
      { recordId: 'synthetic-b', recordVersion: 7, model: 'B', quantity: 3 },
      { recordId: 'synthetic-c', recordVersion: 5, model: 'C', quantity: 1 },
    ]
    await prepareReductionRehearsal(client, rows)
    const before = { rows, receiptCount: 0 }
    const cmd = {
      operationId: randomUUID(), registrationId: randomUUID(), actorId, holdId: randomUUID(),
      demandId: randomUUID(), fingerprint: 'a'.repeat(64), requestedReduction: 3,
      rows: rows.map((row, index) => ({ ...row, maxReduction: [2, 1, 0][index], reduceBy: [2, 1, 0][index] })),
    }
    const apply = (command = cmd) => transaction(() => applyReductionRehearsal(client, command))
    await expect(applyReductionRehearsal(client, cmd)).rejects.toMatchObject({ code: '25P01' })
    await expect(transaction(() => applyReductionRehearsal(client, cmd, async index => {
      if (index === 0) {
        expect((await readReductionRehearsal(client)).rows[0].quantity).toBe(2)
        throw new Error('Synthetic interruption after first row')
      }
    }))).rejects.toThrow('Synthetic interruption after first row')
    expect(await readReductionRehearsal(client)).toEqual(before)
    for (const index of [1, 2]) {
      const stale = structuredClone(cmd)
      stale.rows[index].recordVersion++
      await expect(apply(stale)).rejects.toThrow(/stale/i)
      expect(await readReductionRehearsal(client)).toEqual(before)
    }
    // Enforce a failing receipt INSERT after every quantity check succeeded.
    await client.query('ALTER TABLE pg_temp.reduction_rehearsal_receipts ADD CONSTRAINT fail_receipt CHECK (false)')
    try {
      await expect(apply()).rejects.toMatchObject({ code: '23514', constraint: 'fail_receipt' })
      expect(await readReductionRehearsal(client)).toEqual(before)
    } finally {
      await client.query('ALTER TABLE pg_temp.reduction_rehearsal_receipts DROP CONSTRAINT fail_receipt')
    }
    for (const [index, amount] of [[0, 3], [1, -1], [1, 1.5], [2, 1]]) {
      const invalid = structuredClone(cmd)
      invalid.rows[index].reduceBy = amount
      await expect(apply(invalid)).rejects.toThrow()
    }
    await expect(apply({ ...cmd, requestedReduction: 4 })).rejects.toThrow()
    await expect(apply({ ...cmd, rows: [cmd.rows[0], cmd.rows[0]] })).rejects.toThrow()
    expect(await readReductionRehearsal(client)).toEqual(before)
    const receipt = await apply()
    expect(receipt).toEqual({
      operationId: cmd.operationId, requestedReduction: 3, replayed: false,
      rows: [
        { recordId: 'synthetic-a', before: 4, after: 2, recordVersion: 3 },
        { recordId: 'synthetic-b', before: 3, after: 2, recordVersion: 8 },
        { recordId: 'synthetic-c', before: 1, after: 1, recordVersion: 5 },
      ],
    })
    // A lost HTTP response can be retried without charging either row twice.
    expect(await apply()).toEqual({ ...receipt, replayed: true })
    for (const changed of [{ operationId: randomUUID() }, { actorId: randomUUID() }, { fingerprint: 'b'.repeat(64) }]) {
      await expect(apply({ ...cmd, ...changed })).rejects.toThrow(/conflict/i)
    }
    await client.query(`UPDATE pg_temp.reduction_rehearsal_receipts SET result=jsonb_set(result,'{rows,0,after}','0'::jsonb)`)
    await expect(apply()).rejects.toThrow(/invalid stored rehearsal receipt/i)
    expect(await readReductionRehearsal(client)).toEqual({ receiptCount: 1, rows: [
      { ...rows[0], quantity: 2, recordVersion: 3 }, { ...rows[1], quantity: 2, recordVersion: 8 }, rows[2],
    ] })
  })

  async function mountReductionChecks(project: Awaited<ReturnType<typeof firstRegisteredPull>>, configRoot: string) {
    const { tenantId } = project
    const procurement = 'synthetic-procurement-' + randomUUID()
    const warehouse = 'synthetic-warehouse-' + randomUUID()
    for (const actor of [procurement, warehouse]) {
      await seedOperator(tenantId, actor, 'fill')
      await query("INSERT INTO user_namespace_admissions(user_id,namespace,enabled,source) VALUES ($1,'stock-prep',true,'test_fixture')", [actor])
    }
    const config = join(configRoot, 'steps.json')
    writeFileSync(config, JSON.stringify({ tenantId, steps: [
      { key: 'prep_entry', handlerUserIds: [project.operator] },
      { key: 'process', handlerUserIds: [procurement], editableFieldKeys: ['leadTimeDays', 'procurementDone'] },
      { key: 'planning', handlerUserIds: [warehouse], editableFieldKeys: ['notes', 'warehouseDone'] },
    ] }))
    vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH', config)
    const api = await mountFillApi(project, procurement, warehouse)
    return { api, procurement, warehouse }
  }

  it.each(['unsplit original', 'mixed models', 'two reduced rows', 'matched zero on original'])(
    'applies a registered reduction atomically and compares later pulls against net demand (%s)', async kind => {
      const configRoot = mkdtempSync(join(tmpdir(), 'registered-reduction-'))
      try {
        const mixed = kind === 'mixed models'
        const both = kind === 'two reduced rows'
        const matchedZero = kind === 'matched zero on original'
        const split = mixed || both || matchedZero
        const project = await firstRegisteredPull(mixed ? 2 : 1, { initialUsage: 4, enableSelectedReductions: true })
        const { tenantId, projectNo, sheetId, registrationId, fieldIdMap: fields, landed, data, post, review, stockRows, receipt } = project
        const original = landed.find(row => row.data[fields.componentCode] === 'PART')
        if (!original) throw new Error('Missing original part')
        const fill = (recordId: string, expectedVersion: number, done: boolean) =>
          transaction(() => patchRecord({ query, sheetId, recordId, expectedVersion, changes: {
            [fields.notes]: done ? 'Completed M1' : 'Retain this manual note', [fields.leadTimeDays]: 0,
            [fields.procurementDone]: done, [fields.warehouseDone]: done,
          } }))
        await fill(original.id, original.version, mixed)
        const pull = async (quantity: number) => {
          data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = String(quantity)
          const result = await post('dry-run', {})
          expect(result.statusCode, JSON.stringify(result.body.error)).toBe(200)
          return result.body.data
        }
        const choice = async () => {
          const { proposal, refresh, selectedDispatch } = await project.readAdvice()
          expect(selectedDispatch?.holds).toHaveLength(1)
          const [{ holdId, candidates }] = selectedDispatch.holds
          expect(candidates).toHaveLength(1)
          const read = await review('GET', 'holds')
          expect(read.statusCode).toBe(200)
          const echo = {
            confirmProjectNo: projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
            planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest,
            decisionVersion: refresh.decisionVersion, readReceipt: read.body.data.readReceipt.id, deferredHoldIds: [],
          }
          return { echo, holdId, candidate: candidates[0] }
        }
        const supplement = ({ echo, holdId, candidate }: Awaited<ReturnType<typeof choice>>) =>
          review('POST', 'change-plans/dispatch-selected', { ...echo, disposition: {
            holdId, mode: 'supplement', comparisonSelection: candidate.selection,
            ...(candidate.modelTreatmentRequired ? { treatment: 'increment' } : {}),
          } })
        let recordId = original.id
        if (split) {
          if (mixed) data.DN_PDM_PartLibraryInfo[1].Spec = 'M2'
          await pull(6)
          const added = await supplement(await choice())
          expect(added).toMatchObject({ statusCode: 200, body: { data: { receipt: { quantity: 2 } } } })
          recordId = added.body.data.receipt.recordId
          await fill(recordId, 1, false)
        }
        const prior = (await stockRows()).rows
        const target = prior.find(row => row.id === recordId)
        if (!target) throw new Error('Missing reduction target')
        const ref = { recordId, recordVersion: target.version }
        const basis = split ? 6 : 4
        const byRecord = new Map([[original.id, mixed || matchedZero ? 0 : 2]])
        if (split) byRecord.set(recordId, 1)
        const requestedReduction = [...byRecord.values()].reduce((sum, n) => sum + n, 0)
        const net = basis - requestedReduction
        expect(await pull(net)).toMatchObject({ status: 'suspended', refreshHold: { holdCount: 1 } })
        const archives = await receipt()
        expect(archives).toHaveLength(split ? 3 : 2)
        const snapshotBatchId = archives[archives.length - 1].source_batch_id
        const { api, procurement, warehouse } = await mountReductionChecks(project, configRoot)
        const check = (role: 'procurement' | 'warehouse', expectedRevision: number, withdraw = false, row = ref) =>
          api.post('/api/multitable/sheets/' + sheetId + '/stock-prep-execution-checks')
            .set('x-test-actor', role === 'procurement' ? procurement : warehouse)
            .send({ ...row, registrationId, snapshotBatchId, snapshotVersion: archives.length, role, expectedRevision,
              ...(withdraw ? { action: 'withdraw' } : { action: 'confirm', quantity: matchedZero && row.recordId === original.id ? 0 : 2 }) }).expect(200)
        const originalRef = { recordId: original.id, recordVersion: original.version + 1 }
        if (both || matchedZero) {
          await check('procurement', 0, false, originalRef)
          await check('warehouse', 1, false, originalRef)
        }
        await check('procurement', 0)
        await check('warehouse', 1)
        type Allocation = { recordId: string; recordVersion: number; reduceBy: number }
        const requestReduction = async () => {
          const { echo, holdId, candidate } = await choice()
          expect(candidate).toMatchObject({ basis, delta: -requestedReduction, effect: 'review_reduction',
            reduction: { requestedReduction, protectedQuantity: mixed || matchedZero ? 4 : 0, maxReduction: requestedReduction } })
          const { fingerprint, rows } = candidate.reduction.preflight
          if (matchedZero) expect(rows).toContainEqual(expect.objectContaining({ ...originalRef, maxReduction: 0 }))
          const allocations: Allocation[] = rows.map(({ recordId: id, recordVersion }: Omit<Allocation, 'reduceBy'>) =>
            ({ recordId: id, recordVersion, reduceBy: byRecord.get(id) }))
          expect(allocations).toHaveLength(byRecord.size)
          const body = { ...echo, disposition: { holdId, mode: 'reduce', treatment: 'keep',
            comparisonSelection: candidate.selection, fingerprint, allocations } }
          expect(await review('POST', 'change-plans/preflight-reduction', body)).toMatchObject({
            statusCode: 200, body: { data: { status: 'verified', canApply: false, applyEnabled: true, requestedReduction, allocations } },
          })
          return { ...body, confirmReduction: true, operationId: randomUUID() }
        }
        const apply = (body: object) => review('POST', 'change-plans/apply-reduction', body)
        const stale = await requestReduction()
        const rechecked = matchedZero ? originalRef : ref
        await check('procurement', 2, true, rechecked)
        expect(await apply(stale)).toMatchObject({ statusCode: 409 })
        await check('procurement', 3, false, rechecked)
        expect(await apply(stale)).toMatchObject({ statusCode: 409 })
        const command = await requestReduction()
        const { operationId, disposition: { holdId, comparisonSelection: { demandId, snapshotLineId }, allocations } } = command
        const route = '/api/integration/stock-preparation/projects/:projectNo/refresh/'
        const history = (filter: object = {}, user = project.user) => callRegisteredRoute(project.routes, 'GET', route + 'reductions',
          { user, authenticatedTenantId: tenantId, params: { projectNo }, query: { page: '0', ...filter } })
        const recover = (body: object = structuredClone(command), user = project.user) => callRegisteredRoute(project.routes,
          'POST', route + 'change-plans/recover-reduction', { user, body, authenticatedTenantId: tenantId, params: { projectNo } })
        // A new browser session has no original body or read receipt. Even if the
        // caller knows an operation number, the owner comes from the live principal.
        const mine = (body: object = { page: 0 }, user = project.user, query: object = {}) => callRegisteredRoute(project.routes,
          'POST', route + 'change-plans/recover-my-reductions',
          { user: structuredClone(user), body, authenticatedTenantId: tenantId, params: { projectNo }, query })
        const exact = { page: 0, operationId }
        const expectRefused = (response: Awaited<ReturnType<typeof recover>>, status: number) => {
          expect(response.statusCode, JSON.stringify(response.body.error)).toBe(status)
          expect(response.body.data).toBeUndefined()
          if (status === 409) expect(response.body.error.code).toBe('STOCK_PREP_REDUCTION_RECEIPT_UNVERIFIED')
          for (const value of [operationId, recordId, holdId, snapshotBatchId, command.readReceipt, command.disposition.fingerprint]) {
            expect(JSON.stringify(response.body)).not.toContain(value)
          }
        }
        const emptyHistory = { registeredTarget: { projectNo, sheetId, registrationId }, page: { index: 0, next: null }, rows: [] }
        const reductions = 'public.integration_stock_prep_selected_reduction_receipt'
        const proof = async () => ({
          rows: (await stockRows()).rows,
          versions: (await client.query<{ id: string; tx: string }>(
            'SELECT id,xmin::text AS tx FROM meta_records WHERE sheet_id=$1 ORDER BY id', [sheetId])).rows,
          revisions: (await query(`SELECT r.record_id,r.version,r.patch,r.changed_field_ids,r.xmin::text AS tx
            FROM meta_record_revisions r JOIN jsonb_to_recordset($2::jsonb) AS a("recordId" text,"recordVersion" int)
              ON r.record_id=a."recordId" AND r.version>a."recordVersion"
            WHERE r.sheet_id=$1 ORDER BY r.record_id,r.version`, [sheetId, JSON.stringify(allocations)])).rows,
          holds: (await query(`SELECT status,resolution,xmin::text AS tx FROM ${continuation.REFRESH_STORE_TABLES.hold} WHERE id=$1`, [holdId])).rows,
          state: (await query(`SELECT decision_version::int AS version,settled_at,xmin::text AS tx
            FROM ${continuation.REFRESH_STORE_TABLES.state} WHERE sheet_id=$1`, [sheetId])).rows,
          audits: (await query(`SELECT detail,xmin::text AS tx FROM ${AUDIT_TABLE}
            WHERE tenant_id=$1 AND mode='selected_reduction_applied'`, [tenantId])).rows,
          receipts: (await client.query<{ committed_at: Date }>(
            `SELECT operation_id,hold_id,demand_id,source_batch_id,basis::int,requested_reduction::int,committed_at,
             xmin::text AS tx FROM ${reductions} WHERE registration_id=$1`, [registrationId])).rows,
          appends: (await query(`SELECT *,xmin::text AS tx FROM ${receiptTable} WHERE registration_id=$1`, [registrationId])).rows,
        })
        const before = await proof()
        expect(before).toMatchObject({ rows: prior, holds: [{ status: 'open' }], receipts: [], audits: [] })
        await expectRecoveryRefusal(sheetId, split, () => apply(command))
        expect(await proof()).toEqual(before)
        for (const change of [{ confirmReduction: false }, { confirmReduction: 'true' }, { operationId: 'invalid' }]) {
          expect(await apply({ ...command, ...change })).toMatchObject({ statusCode: 400 })
        }
        const misallocated = allocations.map(row => ({ ...row, reduceBy: row.recordId === recordId ? 0 : requestedReduction }))
        expect(await apply({ ...command, disposition: { ...command.disposition, allocations: misallocated } })).toMatchObject({ statusCode: 409 })
        expect(await proof()).toEqual(before)

        // Observe the real transaction after the audit INSERT, then abort before COMMIT.
        const updated = prior.map(row => {
          const reduceBy = byRecord.get(row.id)
          return reduceBy ? { ...row, version: row.version + 1,
            data: { ...row.data, [fields.totalQuantity]: Number(row.data[fields.totalQuantity]) - reduceBy } } : row
        })
        const changed = (row: { id: string }) => !!byRecord.get(row.id)
        const decisionVersion = command.decisionVersion + 1
        const expectCommitted = (snapshot: Awaited<ReturnType<typeof proof>>) => {
          const tx = snapshot.versions.find(row => row.id === recordId)?.tx
          expect(tx).toEqual(expect.any(String))
          const untouched = (row: { id: string }) => !changed(row)
          expect(snapshot.versions.filter(untouched)).toEqual(before.versions.filter(untouched))
          expect(snapshot.versions.filter(changed)).toEqual(updated.filter(changed).map(row => ({ id: row.id, tx })))
          expect(snapshot.revisions).toEqual(updated.filter(changed).map(row => ({
            record_id: row.id, version: row.version, changed_field_ids: [fields.totalQuantity],
            patch: { [fields.totalQuantity]: row.data[fields.totalQuantity] }, tx,
          })))
          expect(snapshot).toMatchObject({
            holds: [{ status: 'resolved', resolution: 'selected_reduction_applied', tx }],
            state: [{ version: decisionVersion, settled_at: null, tx }],
            audits: [{ detail: { operation: 'selected_reduction_applied', selectedHoldCount: 1, deferredHoldCount: 0 }, tx }],
            receipts: [{ operation_id: operationId, hold_id: holdId, demand_id: demandId, source_batch_id: snapshotBatchId,
              basis, requested_reduction: requestedReduction, tx }],
          })
          expect(snapshot.rows).toEqual(updated)
          expect(snapshot.appends).toEqual(before.appends)
        }
        let uncommitted: Awaited<ReturnType<typeof proof>> | undefined
        project.rehearsal.afterReduction = async () => {
          uncommitted = await proof()
          throw new Error('Synthetic interruption after the reduction audit')
        }
        const failed = await apply(command)
        project.rehearsal.afterReduction = undefined
        expect(failed.statusCode, JSON.stringify(failed.body.error)).toBe(503)
        if (!uncommitted) throw new Error('Reduction did not reach the transactional audit')
        expectCommitted(uncommitted)
        expect(await proof()).toEqual(before)
        // The command is still executable after rollback. Recovery must only look up a committed receipt.
        expectRefused(await recover(), 409)
        expectRefused(await mine(exact), 409)
        expect((await mine()).body.data).toEqual({ ...emptyHistory, view: 'my_reductions' })
        expect((await history()).body.data).toEqual(emptyHistory)
        expect(await proof()).toEqual(before)
        // Revoke after the audit INSERT, when the effects are already visible in this
        // transaction. Only the exact literal 'true' can keep the operation enabled.
        let revokedBeforeCommit = false
        project.rehearsal.afterReduction = async () => {
          expectCommitted(await proof())
          vi.stubEnv('STOCK_PREP_SANDBOX_SELECTED_REDUCTIONS_ENABLED', 'TRUE')
          revokedBeforeCommit = true
        }
        try {
          expectRefused(await apply(command), 403)
          expect(revokedBeforeCommit).toBe(true)
          expect(await proof()).toEqual(before)
        } finally {
          project.rehearsal.afterReduction = undefined
          vi.stubEnv('STOCK_PREP_SANDBOX_SELECTED_REDUCTIONS_ENABLED', 'true')
        }
        // A receipt INSERT failure must never leave a changed quantity or a resolved hold.
        await client.query(`ALTER TABLE ${reductions} ADD CONSTRAINT fail_reduction_receipt CHECK (false) NOT VALID`)
        try {
          expect((await apply(command)).statusCode).toBeGreaterThanOrEqual(400)
          expect(await proof()).toEqual(before)
        } finally { await client.query(`ALTER TABLE ${reductions} DROP CONSTRAINT fail_reduction_receipt`) }

        const result = await apply(command)
        expect(result.statusCode, JSON.stringify(result.body.error)).toBe(200)
        const expected = { state: 'selection_applied', decisionVersion, selectedHoldIds: [holdId], deferredHoldIds: [],
          receipt: { mode: 'reduce', operationId, holdId, demandId, requestedReduction, replayed: false,
            allocations: allocations.map(item => ({ ...item, afterVersion: item.recordVersion + Number(item.reduceBy > 0),
              afterQuantity: updated.find(row => row.id === item.recordId)?.data[fields.totalQuantity] })) } }
        expect(result.body.data).toEqual(expected)
        const committed = await proof()
        expectCommitted(committed)
        await expect(query(`UPDATE ${reductions} SET requested_reduction=0 WHERE registration_id=$1`, [registrationId]))
          .rejects.toMatchObject({ code: '55000' })
        if (!split) {
          const db = new Kysely<unknown>({
            dialect: new PostgresDialect({ pool: new Pool({ connectionString: isolatedDatabase(), ssl: false, max: 1 }) }),
          })
          try {
            await expect(dropReductionReceipts(db)).rejects.toMatchObject({
              code: '55000', message: 'STOCK_PREP_SELECTED_REDUCTION_RECEIPTS_PRESENT',
            })
          } finally { await db.destroy() }
        }
        // Simulate losing the response and the review cache, then disable writes.
        // The original request alone must be enough to recover its exact committed result.
        project.storage.clear()
        vi.stubEnv('STOCK_PREP_SANDBOX_SELECTED_REDUCTIONS_ENABLED', 'false')
        expectRefused(await apply(command), 403)
        const replay = { ...expected, receipt: { ...expected.receipt, replayed: true } }
        const expectedHistory = { ...emptyHistory, rows: [{
          operationId, committedAt: committed.receipts[0].committed_at.toISOString(),
          snapshotBatchId, snapshotVersion: archives.length, snapshotLineId, designUnit: '件',
          beforeQuantity: basis, requestedReduction, afterQuantity: net,
          allocations: expected.receipt.allocations.map(item => {
            const row = prior.find(row => row.id === item.recordId)
            if (!row) throw new Error('Missing pre-reduction row')
            return { ...item, beforeQuantity: row.data[fields.totalQuantity], model: row.data[fields.componentSpec] }
          }),
        }] }
        const filter = { snapshotBatchId, snapshotVersion: String(archives.length) }
        const expectRead = (response: Awaited<ReturnType<typeof history>>, data: object) => {
          expect(response.statusCode, JSON.stringify(response.body.error)).toBe(200)
          expect(response.headers['Cache-Control']).toBe('private, no-store')
          expect(response.body.data).toEqual(data)
        }
        const readAudits = async () => (await client.query<{ mode: string; detail: Record<string, unknown> }>(
          `SELECT mode,detail FROM ${AUDIT_TABLE} WHERE tenant_id=$1
             AND mode IN ('selected_reduction_history','selected_reduction_recovery') ORDER BY created_at,id`, [tenantId])).rows
        const businessState = async () => ({
          decision: await proof(), archives: await receipt(), records: await physicalVersions(project.projectId),
          holds: (await query(`SELECT id,xmin::text AS tx FROM ${continuation.REFRESH_STORE_TABLES.hold}
            WHERE sheet_id=$1 ORDER BY id`, [sheetId])).rows,
          checks: (await query(`SELECT record_id,revision,xmin::text AS tx FROM stock_prep_execution_checks
            WHERE registration_id=$1 ORDER BY record_id,revision`, [registrationId])).rows,
          leases: (await query(`SELECT xmin::text AS tx FROM integration_stock_prep_project_write_lock
            WHERE scope_key=$1`, [sheetWriteScopeKey(sheetId)])).rows,
        })
        const stable = await businessState()
        const personal = { ...expectedHistory, view: 'my_reductions' }
        const mineAudit = async () => (await client.query(
          `SELECT detail FROM ${AUDIT_TABLE} WHERE tenant_id=$1 AND mode='selected_reduction_my_receipts' ORDER BY created_at,id`,
          [tenantId])).rows.map(row => row.detail)
        expectRead(await mine(), personal)
        expectRead(await mine(exact), personal)
        expectRefused(await mine({ page: 0, operationId: randomUUID() }), 409)
        for (const input of [{ ...exact, actorId }, { ...exact, registrationId }, { ...exact, mine: true },
          { ...exact, page: 1 }, { ...exact, snapshotBatchId }, { ...exact, confirmReduction: true }, command]) {
          expectRefused(await mine(input), 400)
        }
        expectRefused(await mine(exact, project.user, { operationId }), 400)
        const auditTrail = await mineAudit()
        expect(auditTrail).toEqual([0, 0, 1, 1, 0].map(recordCount => ({
          operation: 'selected_reduction_my_receipts', recordCount, tenantClaimVerified: true,
        })))
        const auditsBeforeRead = await readAudits()
        expectRead(await recover(), replay)
        expectRead(await history(), expectedHistory)
        expectRead(await history(filter), expectedHistory)
        expectRead(await history({ snapshotBatchId: archives[0].source_batch_id, snapshotVersion: '1' }), emptyHistory)
        expectRead(await history({ page: '1' }), { ...emptyHistory, page: { index: 1, next: null } })
        expectRefused(await history({ snapshotBatchId }), 400)
        expectRefused(await history({ snapshotVersion: filter.snapshotVersion }), 400)
        expectRefused(await history({ snapshotBatchId, snapshotVersion: '1' }), 409)
        const reads = await readAudits()
        const auditRead = (mode: string, recordCount: number) => ({
          mode, detail: { operation: mode, recordCount, tenantClaimVerified: true },
        })
        expect(auditsBeforeRead).toEqual([auditRead('selected_reduction_recovery', 0), auditRead('selected_reduction_history', 0)])
        expect(reads.slice(auditsBeforeRead.length)).toEqual([
          auditRead('selected_reduction_recovery', 1),
          ...[1, 1, 0, 0].map(count => auditRead('selected_reduction_history', count)),
        ])
        // A real PostgreSQL audit insert failure must suppress both data-bearing responses.
        await client.query(`ALTER TABLE ${AUDIT_TABLE} ADD CONSTRAINT fail_reduction_read_audit
          CHECK (mode NOT IN ('selected_reduction_history','selected_reduction_recovery','selected_reduction_my_receipts')) NOT VALID`)
        try {
          expectRefused(await history(), 503)
          expectRefused(await recover(), 503)
          expectRefused(await mine(), 503)
          expectRefused(await mine(exact), 503)
          expect(await mineAudit()).toEqual(auditTrail)
          expect(await readAudits()).toEqual(reads)
        } finally { await client.query(`ALTER TABLE ${AUDIT_TABLE} DROP CONSTRAINT fail_reduction_read_audit`) }
        expect(await businessState()).toEqual(stable)
        vi.stubEnv('STOCK_PREP_SANDBOX_SELECTED_REDUCTIONS_ENABLED', 'true')
        const retry = await apply(structuredClone(command))
        expect(retry.statusCode, JSON.stringify(retry.body.error)).toBe(200)
        expect(retry.body.data).toEqual(replay)
        const otherActor = 'synthetic-other-puller-' + randomUUID()
        await seedOperator(tenantId, otherActor)
        const other = await callRegisteredRoute(project.routes, 'POST',
          '/api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/apply-reduction', {
            user: { ...project.user, id: otherActor }, body: command, authenticatedTenantId: tenantId, params: { projectNo },
          })
        expect(other).toMatchObject({ statusCode: 409 })
        expect(other.body).not.toHaveProperty('data.receipt')
        // Project history is shared at the pull tier. Only the original actor can recover the request.
        const otherPuller = { ...project.user, id: otherActor }
        expectRead(await history({}, otherPuller), expectedHistory)
        expectRefused(await recover(command, otherPuller), 409)
        expectRead(await mine({ page: 0 }, otherPuller), { ...emptyHistory, view: 'my_reductions' })
        expectRefused(await mine(exact, otherPuller), 409)
        const fillOnly = { id: procurement, tenantId, roles: ['user'], permissions: fillPermissions }
        const foreignTenant = { ...project.user, tenantId: 'another-tenant-' + randomUUID() }
        for (const user of [fillOnly, foreignTenant]) {
          expectRefused(await history({}, user), 403)
          expectRefused(await recover(command, user), 403)
          expectRefused(await mine(exact, user), 403)
        }
        const replacement = 'registration-' + randomUUID()
        await swapRegistration(project, registrationId, replacement)
        try {
          expectRead(await history(), { ...emptyHistory, registeredTarget: { projectNo, sheetId, registrationId: replacement } })
          expectRefused(await history(filter), 409)
          expectRefused(await mine(exact), 409)
          expectRefused(await recover(), 409)
        } finally { await swapRegistration(project, replacement, registrationId) }
        for (const change of [{ operationId: randomUUID() }, { readReceipt: '0'.repeat(32) },
          { disposition: { ...command.disposition, allocations: misallocated } }]) {
          expectRefused(await recover({ ...command, ...change }), 409)
          expect(await apply({ ...command, ...change })).toMatchObject({ statusCode: 409 })
        }
        expect(await proof()).toEqual(committed)
        expect(await receipt()).toEqual(archives)
        for (let i = 0; i < 2; i++) {
          await pull(net)
          expect((await review('GET', 'holds')).body.data.page.holds).toEqual([])
          expect((await stockRows()).rows).toEqual(updated)
          expect(await receipt()).toEqual(archives)
          expect((await proof()).receipts).toEqual(committed.receipts)
        }
        // A sibling changing alone reopens the original's physical 4→5
        // difference. The demand already has five units after the reduction.
        if (mixed) {
          data.DN_PDM_BomDetailsInfo[1].Bom_ExAttr1 = '7'
          await pull(net)
          const { proposal, refresh, selectedDispatch } = await project.readAdvice()
          const covered = selectedDispatch.holds.find((item: { sourceQuantity: number }) => item.sourceQuantity === net)
          expect(covered).toMatchObject({ allowedModes: ['supplement'], candidates: [{ effect: 'no_change', basis: net, delta: 0 }] })
          const read = await review('GET', 'holds')
          const refused = await review('POST', 'change-plans/dispatch-selected', {
            confirmProjectNo: projectNo, holdIds: proposal.holdIds, planFingerprint: proposal.planFingerprint,
            holdSetFingerprint: proposal.holdSetFingerprint, sourceContentDigest: proposal.sourceContentDigest,
            readReceipt: read.body.data.readReceipt.id, decisionVersion: refresh.decisionVersion,
            deferredHoldIds: proposal.holdIds.filter((id: string) => id !== covered.holdId),
            disposition: { holdId: covered.holdId, mode: 'independent' },
          })
          expect(refused).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
          expect((await stockRows()).rows).toEqual(updated)
          data.DN_PDM_BomDetailsInfo[1].Bom_ExAttr1 = '4'
        }
        const beforeIncrement = await receipt()
        // The next BOM restores one unit, even when the previous gross dispatch was higher.
        await pull(net + 1)
        const next = await choice()
        expect(next.candidate).toMatchObject({ basis: net, delta: 1, effect: 'supplement',
          selection: { demandId, references: expect.arrayContaining([{ recordId, recordVersion: target.version + 1 }]) } })
        const sent = await supplement(next)
        expect(sent.statusCode, JSON.stringify(sent.body.error)).toBe(200)
        expect(sent.body.data.receipt).toMatchObject({ quantity: 1, replayed: false })
        const current = (await stockRows()).rows
        expect(current.filter(row => row.id !== sent.body.data.receipt.recordId)).toEqual(updated)
        expect(current.filter(row => row.data[fields.componentCode] === 'PART')
          .reduce((sum, row) => sum + Number(row.data[fields.totalQuantity]), 0)).toBe(net + 1)
        const supplemented = await receipt()
        expect(supplemented).toHaveLength(beforeIncrement.length + 1)
        await pull(net + 1)
        expect((await review('GET', 'holds')).body.data.page.holds).toEqual([])
        expect(await receipt()).toEqual(supplemented)
        expect((await stockRows()).rows).toEqual(current)
        // Returning to the physical original's quantity can leave only a usage
        // diff. The supplementary unit still belongs to this demand.
        if (!split) {
          await pull(net)
          const changed = (await review('GET', 'holds')).body.data.page.holds
          expect(changed).toMatchObject([{ contentChanges: [{ recordId: original.id }] }])
          const again = await project.readAdvice()
          expect(again.selectedDispatch?.holds).toMatchObject([{
            allowedModes: [], sourceQuantity: net, candidates: [{ effect: 'review_reduction', basis: net + 1,
              delta: -1, reduction: { requestedReduction: 1, maxReduction: 0 } }],
          }])
          expect(again.selectedDispatch.holds[0].candidates[0].reduction).not.toHaveProperty('preflight')
          expect((await stockRows()).rows).toEqual(current)
          expect((await proof()).receipts).toEqual(committed.receipts)
        }
        // A new decrease must use the net total including that last unit. Earlier approvals have expired.
        const lowered = split ? net : 1
        await pull(lowered)
        const down = await choice()
        expect(down.candidate).toMatchObject({ basis: net + 1, delta: lowered - net - 1, effect: 'review_reduction',
          selection: { demandId }, reduction: { requestedReduction: net + 1 - lowered, maxReduction: 0 } })
        expect(down.candidate.reduction).not.toHaveProperty('preflight')
        expect((await stockRows()).rows).toEqual(current)
        expect((await proof()).receipts).toEqual(committed.receipts)

        // A later increase and a fresh open decrease cannot replace the original
        // receipt, change its quantities, or let recovery resolve the new hold.
        const pending = await businessState()
        expectRead(await history(), expectedHistory)
        expectRead(await history(filter), expectedHistory)
        const latest = pending.archives[pending.archives.length - 1]
        expectRead(await history({ snapshotBatchId: latest.source_batch_id, snapshotVersion: String(latest.source_version) }), emptyHistory)
        expectRead(await recover(), replay)
        expectRead(await mine(exact), personal)
        expectRead(await mine(), personal)
        expect(await businessState()).toEqual(pending)

        // Newer batches cannot stand in for inconsistent evidence in the original one.
        const lines = 'plm_stock_preparation_bom_snapshot_line'
        const lineField = (key: string) => getObjectFieldId(project.projectId, lines, key)
        const setArchivedQuantity = (quantity: number) => client.query(
          `UPDATE meta_records SET data=jsonb_set(data, ARRAY[$4::text], to_jsonb($5::int), false)
            WHERE sheet_id=$1 AND data->>$2::text=$6 AND data->>$3::text=$7`,
          [getObjectSheetId(project.projectId, lines), lineField('snapshotBatchId'), lineField('snapshotLineId'),
            lineField('totalQuantity'), quantity, snapshotBatchId, snapshotLineId])
        // Each fixture UPDATE changes the archive row's xmin. Take a fresh
        // baseline on each side so even a same-value write by a read fails.
        expect((await setArchivedQuantity(net + 1)).rowCount).toBe(1)
        try {
          const damaged = await businessState()
          expectRefused(await mine(), 409)
          expectRefused(await mine(exact), 409)
          expectRefused(await recover(), 409)
          expectRefused(await history(filter), 409)
          expectRefused(await history(), 409)
          expect(await businessState()).toEqual(damaged)
        } finally { expect((await setArchivedQuantity(net)).rowCount).toBe(1) }
        const restored = await businessState()
        expectRead(await mine(exact), personal)
        expectRead(await recover(), replay)
        expectRead(await history(filter), expectedHistory)
        expect(await businessState()).toEqual(restored)
      } finally {
        vi.unstubAllEnvs()
        rmSync(configRoot, { recursive: true, force: true })
      }
    },
  )

  // The real archive router with local custody, a local file store and its own connections. Linux only accepts
  // ext4, xfs or btrfs for the store, so the files live beside the other test artifacts and not in TMPDIR.
  // Migrations install these triggers disabled. An operator enables them before any recovery may write.
  async function setRecoveryAuthorityTriggers(state: 'ENABLE' | 'DISABLE') {
    for (const [table, trigger] of [
      ['field_permissions', 'trg_field_permissions_recovery_authority_lock'],
      ['platform_member_group_members', 'trg_member_group_members_recovery_authority_lock'],
      ['record_permissions', 'trg_record_permissions_recovery_authority_lock'],
      ['role_permissions', 'trg_role_permissions_recovery_authority_lock'],
      ['spreadsheet_permissions', 'trg_spreadsheet_permissions_recovery_authority_lock'],
      ['user_permissions', 'trg_user_permissions_recovery_authority_lock'],
      ['user_roles', 'trg_user_roles_recovery_authority_lock'],
      ['users', 'trg_users_recovery_authority_lock_lifecycle'],
      ['users', 'trg_users_recovery_authority_lock_update'],
    ]) await query(`ALTER TABLE ${table} ${state} TRIGGER ${trigger}`)
  }

  async function mountRecoveryArchive(root: string, outsider: string) {
    const administrator = randomUUID()
    const pool = new Pool({ connectionString: isolatedDatabase(), ssl: false, max: 4, connectionTimeoutMillis: 500 })
    let depth = 0
    const transactionDepth = { currentTransactionDepth: () => depth }
    const session = createLocalCustodySession(transactionDepth)
    const close = async () => {
      session.lock()
      await pool.end()
    }
    try {
      const run = (connection: { query: Pool['query'] }) => async (sql: string, params?: unknown[]) => {
        const result = await connection.query(sql, params)
        return { rows: result.rows as unknown[], rowCount: result.rowCount }
      }
      const runTransaction = async <T,>(work: (tx: ReturnType<typeof run>) => Promise<T>): Promise<T> => {
        const connection = await pool.connect()
        try {
          await connection.query('BEGIN ISOLATION LEVEL READ COMMITTED')
          depth++
          try {
            const result = await work(run(connection as unknown as { query: Pool['query'] }))
            await connection.query('COMMIT')
            return result
          } catch (error) {
            await connection.query('ROLLBACK')
            throw error
          } finally { depth-- }
        } finally { connection.release() }
      }
      const nativePool = { options: pool.options, connect: (async () => {
        const connection = await pool.connect()
        let active = false
        const leave = () => {
          if (active) depth--
          active = false
        }
        return {
          async query(sql: string, params?: unknown[]) {
            const result = await connection.query(sql, params)
            if (/^BEGIN\b/i.test(sql) && !active) {
              active = true
              depth++
            }
            if (/^(COMMIT|ROLLBACK)\b/i.test(sql)) leave()
            return result
          },
          release(discard?: boolean) {
            leave()
            connection.release(discard)
          },
        }
      }) as unknown as Pool['connect'] }

      const custodyId = randomUUID()
      const recoverySecret = randomBytes(32)
      session.unlock({ custodyId, recoverySecret,
        backup: createLocalCustodyBackup({ custodyId, recoverySecret, transactionDepth }) })
      const keyCustody = session.admitForArchive(custodyId)
      await query('INSERT INTO meta_recovery_archive_keys(key_id) VALUES($1)', [keyCustody.keyId])
      const maxBytes = 8 * 1024 * 1024
      const store = { basePath: root, storeId: randomUUID(), maxObjectBytes: maxBytes, transactionDepth }
      await provisionRecoveryArchiveFileRoot(store)
      const objectStore = await createRecoveryArchiveFileStoreProvider(store)

      await seedOperator('synthetic-recovery-' + administrator, administrator)
      const { poolManager } = await import('../../src/integration/db/connection-pool')
      closeHttpPool = () => poolManager.close()
      const { univerMetaRouter } = await import('../../src/routes/univer-meta')
      const app = express()
      app.use(express.json())
      app.use((req, res, next) => {
        const id = req.header('x-test-actor')
        if (id !== administrator && id !== outsider) return res.sendStatus(403)
        req.user = (id === administrator ? { id, roles: ['admin'],
          perms: ['multitable:read', 'multitable:write', 'multitable:share', 'multitable:manage-schema'] }
          : { id, perms: fillPermissions }) as typeof req.user
        const tenant = req.header('x-test-tenant')
        if (tenant) req.authenticatedTenantId = tenant
        next()
      })
      app.use('/api/multitable', univerMetaRouter({
        recoveryArchiveRuntime: { keyCustody, objectStore, transactionDepth },
        recoveryArchiveDatabaseRuntime: { transaction: runTransaction, transactionDepthProbe: transactionDepth, nativePool,
          query: run(pool as unknown as { query: Pool['query'] }) },
        recoveryArchiveManualPolicy: { keyId: keyCustody.keyId, keyRowVersion: '1', leaseSeconds: 120, expiresAfterSeconds: 3600 },
        recoveryArchiveManualCaptureLimits: { maxBytes, timeoutMs: 10_000 },
        recoveryArchiveAuditedReplayHorizonMs: 300_000,
      }))
      recoveryServer.setApp(app)
      const call = (sheetId: string, method: 'get' | 'post', path: string, body?: object, actor = administrator,
        tenant?: string) => {
        const sent = request(recoveryServer.url())[method](`/api/multitable/sheets/${sheetId}/recovery-archive/${path}`)
          .set('x-test-actor', actor)
        if (tenant) sent.set('x-test-tenant', tenant)
        return body ? sent.send(body) : sent
      }
      return { administrator, call, close }
    } catch (error) {
      await close()
      throw error
    }
  }

  it('takes one project through dispatch, reduction, a mistaken edit, archive recovery and the next pulls', async () => {
    const configRoot = mkdtempSync(join(tmpdir(), 'project-lifecycle-'))
    const artifacts = resolve('../../artifacts')
    mkdirSync(artifacts, { recursive: true })
    const archiveRoot = mkdtempSync(join(artifacts, 'stock-prep-lifecycle-'))
    const { DingTalkTaskDeliveryChannel } = await import('../../src/services/task-notification-dingtalk')
    const transport = vi.spyOn(DingTalkTaskDeliveryChannel.prototype, 'prepare').mockResolvedValue(
      { ok: false, result: { ok: false, retryable: false, skip: true, error: 'dingtalk_recipient_not_bound' } })
    let closeArchive: (() => Promise<void>) | undefined
    try {
      // 1. Take over the project: first pull and dispatch, then a second batch that adds two units.
      const project = await firstRegisteredPull(1, { initialUsage: 4, enableSelectedReductions: true })
      const { tenantId, projectNo, projectId, objectId, sheetId, registrationId, fieldIdMap: fields, landed, data, post,
        review, stockRows, receipt, operator } = project
      const original = landed.find(row => row.data[fields.componentCode] === 'PART')
      if (!original) throw new Error('Missing original part')
      const note = 'Retain this manual note'
      const fill = (recordId: string, expectedVersion: number) => transaction(() => patchRecord({ query, sheetId, recordId,
        expectedVersion, changes: { [fields.notes]: note, [fields.leadTimeDays]: 0,
          [fields.procurementDone]: false, [fields.warehouseDone]: false } }))
      const pull = async (quantity: number) => {
        data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = String(quantity)
        const result = await post('dry-run', {})
        expect(result.statusCode, JSON.stringify(result.body.error)).toBe(200)
        return result.body.data
      }
      const openHolds = async () => (await review('GET', 'holds')).body.data.page.holds
      const choice = async () => {
        const { proposal, refresh, selectedDispatch } = await project.readAdvice()
        expect(selectedDispatch?.holds).toHaveLength(1)
        const [{ holdId, candidates }] = selectedDispatch.holds
        expect(candidates).toHaveLength(1)
        const read = await review('GET', 'holds')
        expect(read.statusCode).toBe(200)
        return { holdId, candidate: candidates[0], echo: {
          confirmProjectNo: projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
          planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest,
          decisionVersion: refresh.decisionVersion, readReceipt: read.body.data.readReceipt.id, deferredHoldIds: [],
        } }
      }
      const supplement = async (quantity: number): Promise<string> => {
        const { echo, holdId, candidate } = await choice()
        const sent = await review('POST', 'change-plans/dispatch-selected', { ...echo,
          disposition: { holdId, mode: 'supplement', comparisonSelection: candidate.selection } })
        expect(sent.statusCode, JSON.stringify(sent.body.error)).toBe(200)
        expect(sent.body.data.receipt).toMatchObject({ quantity, replayed: false })
        return sent.body.data.receipt.recordId
      }
      const live = async (recordId: string) => {
        const row = (await stockRows()).rows.find(item => item.id === recordId)
        if (!row) throw new Error('Missing stock preparation row')
        return row
      }
      const quantities = async () => Object.fromEntries((await stockRows()).rows
        .filter(row => row.data[fields.componentCode] === 'PART').map(row => [row.id, row.data[fields.totalQuantity]]))
      const reductions = async () => (await query(`SELECT *,xmin::text AS tx
        FROM public.integration_stock_prep_selected_reduction_receipt WHERE registration_id=$1 ORDER BY source_version`,
      [registrationId])).rows
      // Everything a refused or replayed recovery must leave untouched.
      const ledger = async () => ({
        rows: (await stockRows()).rows, reductions: await reductions(), archives: await receipt(),
        appends: (await query(`SELECT *,xmin::text AS tx FROM ${receiptTable} WHERE registration_id=$1 ORDER BY operation_id`, [registrationId])).rows,
        revisions: (await query('SELECT count(*)::int AS n FROM meta_record_revisions WHERE sheet_id=$1', [sheetId])).rows,
        burns: (await query('SELECT count(*)::int AS n FROM meta_recovery_token_burns WHERE sheet_id=$1', [sheetId])).rows,
      })

      await fill(original.id, original.version)
      await pull(6)
      const added = await supplement(2)
      await fill(added, 1)
      expect(await quantities()).toEqual({ [original.id]: 4, [added]: 2 })

      // 2. The base that holds this sheet has no workspace yet: archive recovery says so and changes nothing.
      const { api, procurement, warehouse } = await mountReductionChecks(project, configRoot)
      vi.stubEnv('RESTORE_PREVIEW_SECRET', randomBytes(32).toString('hex'))
      for (const flag of ['MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'MULTITABLE_ENABLE_WRITER_FENCE', 'MULTITABLE_HISTORY_CONTIGUITY_STRICT']) {
        vi.stubEnv(flag, 'true')
      }
      const archive = await mountRecoveryArchive(archiveRoot, procurement)
      closeArchive = archive.close
      const recovery = (method: 'get' | 'post', path: string, body?: object, actor?: string) =>
        archive.call(sheetId, method, path, body, actor)
      const unbound = await ledger()
      for (const response of [await recovery('post', 'captures', { requestId: randomUUID() }), await recovery('get', 'catalog')]) {
        expect(response.status).toBe(503)
        expect(response.body.error.code).toBe('RECOVERY_ARCHIVE_SCOPE_UNAVAILABLE')
      }
      expect(await ledger()).toEqual(unbound)

      // A platform administrator enables this one registered sheet. Its base keeps no workspace.
      const homeBase = async () => (await query(`SELECT b.id, b.workspace_id FROM meta_sheets s
        JOIN meta_bases b ON b.id=s.base_id WHERE s.id=$1`, [sheetId])).rows[0] as { id: string; workspace_id: string | null }
      const home = await homeBase()
      expect(home.workspace_id).toBeNull()
      const scopes = async () => (await query(`SELECT sheet_id, base_id, project_id, object_id, workspace_id, enabled_by
        FROM stock_prep_archive_sheet_scopes WHERE sheet_id=$1`, [sheetId])).rows
      const confirm = { confirmSheetId: sheetId }
      for (const response of [await recovery('get', 'scope'), await recovery('post', 'scope', confirm)]) {
        expect(response.status).toBe(503)
        expect(response.body.error.code).toBe('RECOVERY_ARCHIVE_SHEET_SCOPE_DISABLED')
      }
      vi.stubEnv('STOCK_PREP_ARCHIVE_SHEET_SCOPE_SETUP_ENABLED', 'true')
      expect((await recovery('get', 'scope').expect(200)).body.data).toEqual({ state: 'available' })
      const strangerTenant = 'synthetic-other-' + randomUUID()
      expect((await recovery('post', 'scope', { confirmSheetId: 'another-sheet' })).status).toBe(400)
      expect((await recovery('post', 'scope', { ...confirm, workspaceId: strangerTenant })).status).toBe(400)
      expect((await recovery('post', 'scope', confirm, procurement)).status).toBe(403)
      expect((await archive.call(sheetId, 'post', 'scope', confirm, archive.administrator, strangerTenant)).status).toBe(403)
      // A sheet in the same base that no project registered cannot be enabled.
      const plainSheet = 'sheet_synthetic_' + randomUUID().replaceAll('-', '')
      await query("INSERT INTO meta_sheets(id,base_id,name) VALUES ($1,$2,'Synthetic plain sheet')", [plainSheet, home.id])
      const unregistered = await archive.call(plainSheet, 'post', 'scope', { confirmSheetId: plainSheet })
      expect(unregistered.status).toBe(409)
      expect(unregistered.body.error.code).toBe('RECOVERY_ARCHIVE_SHEET_SCOPE_UNSUPPORTED')
      expect(await scopes()).toEqual([])

      expect((await recovery('post', 'scope', confirm)).status).toBe(201)
      expect((await recovery('post', 'scope', confirm).expect(200)).body.data).toEqual({ state: 'enabled', created: false })
      expect(await scopes()).toEqual([{ sheet_id: sheetId, base_id: home.id, project_id: projectId, object_id: objectId,
        workspace_id: tenantId, enabled_by: archive.administrator }])
      expect((await query(`SELECT actor_id FROM operation_audit_logs
        WHERE action='stock_prep.archive_scope.enable' AND resource_type='meta_sheet' AND resource_id=$1`, [sheetId])).rows)
        .toEqual([{ actor_id: archive.administrator }])
      expect(await homeBase()).toEqual(home)
      expect(await ledger()).toEqual(unbound)

      // Moving the sheet makes the confirmation inert. It cannot be confirmed again for the new place.
      const otherBase = 'base_synthetic_' + randomUUID().replaceAll('-', '')
      await query("INSERT INTO meta_bases(id,name,icon,color) VALUES ($1,'Synthetic other base','table','#1677ff')", [otherBase])
      await query('UPDATE meta_sheets SET base_id=$2 WHERE id=$1', [sheetId, otherBase])
      const stale = await recovery('get', 'catalog')
      expect(stale.status).toBe(503)
      expect(stale.body.error.code).toBe('RECOVERY_ARCHIVE_SCOPE_UNAVAILABLE')
      expect((await recovery('get', 'scope').expect(200)).body.data).toEqual({ state: 'invalid' })
      const reconfirmed = await recovery('post', 'scope', confirm)
      expect(reconfirmed.status).toBe(409)
      expect(reconfirmed.body.error.code).toBe('RECOVERY_ARCHIVE_SHEET_SCOPE_CHANGED')
      await query('UPDATE meta_sheets SET base_id=$2 WHERE id=$1', [sheetId, home.id])
      // Setup can be switched off again without withdrawing the sheet.
      vi.stubEnv('STOCK_PREP_ARCHIVE_SHEET_SCOPE_SETUP_ENABLED', 'false')
      expect((await recovery('get', 'catalog').expect(200)).body.data.entries).toEqual([])
      await transaction(() => activateCheckpoint(query, { sheetId }))

      const capture = async (): Promise<string> => {
        const requestId = randomUUID()
        const captured = await recovery('post', 'captures', { requestId })
        expect(captured.status, JSON.stringify(captured.body.error)).toBe(200)
        expect(captured.body.data).toMatchObject({ requestId, state: 'recoverable' })
        // A lost response is answered by the same request, without a second archive.
        expect((await recovery('get', 'captures/' + requestId).expect(200)).body.data).toEqual(captured.body.data)
        return captured.body.data.generationId
      }
      const refusedCapture = await recovery('post', 'captures', { requestId: randomUUID() }, procurement)
      expect(refusedCapture.status).toBe(403)
      const beforeReduction = await capture()

      // 3. The order drops to three. Both desks verify what is left, then the puller confirms the reduction.
      expect(await pull(3)).toMatchObject({ status: 'suspended', refreshHold: { holdCount: 1 } })
      const verify = async (recordId: string, quantity: number) => {
        const batches = await receipt()
        const { version: recordVersion } = await live(recordId)
        for (const [role, actor, expectedRevision] of [['procurement', procurement, 0], ['warehouse', warehouse, 1]] as const) {
          const checked = await api.post('/api/multitable/sheets/' + sheetId + '/stock-prep-execution-checks').set('x-test-actor', actor)
            .send({ recordId, recordVersion, registrationId, snapshotBatchId: batches[batches.length - 1].source_batch_id,
              snapshotVersion: batches.length, role, expectedRevision, action: 'confirm', quantity })
          expect(checked.status, JSON.stringify(checked.body.error)).toBe(200)
        }
      }
      type Allocation = { recordId: string; recordVersion: number; reduceBy: number }
      const reduce = async (basis: number, byRecord: Record<string, number>) => {
        const { echo, holdId, candidate } = await choice()
        const requestedReduction = Object.values(byRecord).reduce((sum, n) => sum + n, 0)
        expect(candidate).toMatchObject({ basis, delta: -requestedReduction, effect: 'review_reduction',
          reduction: { requestedReduction, maxReduction: requestedReduction } })
        const { fingerprint, rows } = candidate.reduction.preflight
        const allocations: Allocation[] = rows.map(({ recordId, recordVersion }: Omit<Allocation, 'reduceBy'>) =>
          ({ recordId, recordVersion, reduceBy: byRecord[recordId] ?? 0 }))
        const body = { ...echo, disposition: { holdId, mode: 'reduce', treatment: 'keep',
          comparisonSelection: candidate.selection, fingerprint, allocations } }
        expect(await review('POST', 'change-plans/preflight-reduction', body)).toMatchObject({
          statusCode: 200, body: { data: { status: 'verified', canApply: false, applyEnabled: true, requestedReduction } } })
        const command = { ...body, confirmReduction: true, operationId: randomUUID() }
        const applied = await review('POST', 'change-plans/apply-reduction', command)
        expect(applied.statusCode, JSON.stringify(applied.body.error)).toBe(200)
        expect(applied.body.data.receipt).toMatchObject({ operationId: command.operationId, requestedReduction, replayed: false })
        return command
      }
      await verify(original.id, 2)
      await verify(added, 2)
      const command = await reduce(6, { [original.id]: 2, [added]: 1 })
      const reduced = { [original.id]: 2, [added]: 1 }
      expect(await quantities()).toEqual(reduced)

      // 4. The confirmation never reached the browser. A new session finds the receipt, and pulling again deducts nothing.
      const route = '/api/integration/stock-preparation/projects/:projectNo/refresh/'
      const readReceipts = async () => {
        const mine = await callRegisteredRoute(project.routes, 'POST', route + 'change-plans/recover-my-reductions', {
          user: structuredClone(project.user), body: { page: 0, operationId: command.operationId },
          authenticatedTenantId: tenantId, params: { projectNo }, query: {} })
        const recovered = await review('POST', 'change-plans/recover-reduction', structuredClone(command))
        for (const response of [mine, recovered]) expect(response.statusCode, JSON.stringify(response.body.error)).toBe(200)
        expect(mine.body.data.rows).toMatchObject([{ operationId: command.operationId, beforeQuantity: 6, requestedReduction: 3, afterQuantity: 3 }])
        expect(recovered.body.data.receipt).toMatchObject({ operationId: command.operationId, requestedReduction: 3, replayed: true })
        return { mine: mine.body.data, recovered: recovered.body.data }
      }
      project.storage.clear()
      const receipts = await readReceipts()
      await pull(3)
      expect(await openHolds()).toEqual([])
      expect(await quantities()).toEqual(reduced)
      const afterReduction = await capture()
      expect(afterReduction).not.toBe(beforeReduction)
      const catalog = await recovery('get', 'catalog').expect(200)
      expect(catalog.body.data.entries.map((entry: { generationId: string }) => entry.generationId).sort())
        .toEqual([beforeReduction, afterReduction].sort())

      // 5. The warehouse overwrites the notes on both rows.
      const overwrite = async (recordId: string) => {
        const { version: expectedVersion } = await live(recordId)
        const saved = await api.patch('/api/multitable/records/' + recordId).set('x-test-actor', warehouse)
          .send({ sheetId, expectedVersion, data: { [fields.notes]: 'Overwritten by mistake' } })
        expect(saved.status, JSON.stringify(saved.body.error)).toBe(200)
      }
      await overwrite(original.id)
      await overwrite(added)
      type Scope = { kind: 'whole_sheet' } | { kind: 'selected_fields'; recordIds: string[]; fieldIds: string[] }
      const whole: Scope = { kind: 'whole_sheet' }
      const notesOf = (recordId: string): Scope => ({ kind: 'selected_fields', recordIds: [recordId], fieldIds: [fields.notes] })
      const preview = async (generationId: string, scope: Scope, mode: 'revert' | 'reset' = 'revert') => {
        const response = await recovery('post', 'preview', { generationId, mode, scope })
        expect(response.status, JSON.stringify(response.body.error)).toBe(200)
        return response.body.data
      }
      const ready = async (generationId: string, scope: Scope, recordId: string): Promise<string> => {
        const plan = await preview(generationId, scope)
        expect(plan).toMatchObject({ executable: true, blockedReason: null, executionKind: 'sync',
          previewIdentity: expect.any(String), summary: { reverts: expect.arrayContaining([{ recordId, fieldIds: [fields.notes] }]) } })
        return plan.previewIdentity
      }
      const execute = (previewIdentity: string, scope: Scope, actor?: string) =>
        recovery('post', 'execute', { previewIdentity, scope }, actor)
      const expectRestored = async (previewIdentity: string, scope: Scope) => {
        const response = await execute(previewIdentity, scope)
        expect(response.status, JSON.stringify(response.body.error)).toBe(200)
        expect(response.body.data).toMatchObject({ mode: 'revert', revertedCount: 1, resurrectedCount: 0, deletedCount: 0 })
      }

      // The point before the reduction would raise the deducted quantities again. It is refused with a named reason.
      const mistaken = await ledger()
      for (const mode of ['revert', 'reset'] as const) {
        const plan = await preview(beforeReduction, whole, mode)
        expect(plan).toMatchObject({ executable: false, blockedReason: 'system_managed_fields', previewIdentity: null })
        const touched = plan.summary.reverts.find((item: { recordId: string }) => item.recordId === original.id)
        expect([...touched.fieldIds].sort()).toEqual([fields.notes, fields.totalQuantity].sort())
      }
      expect(await ledger()).toEqual(mistaken)

      // 6. Only the notes come back from that same point. A plan previewed before the write is stale afterwards.
      const staleIdentity = await ready(afterReduction, whole, added)
      const identity = await ready(beforeReduction, notesOf(original.id), original.id)
      expect((await execute(identity, notesOf(original.id), procurement)).status).toBe(403)
      expect(await ledger()).toEqual(mistaken)
      // Without the operator's authority triggers no recovery writes, and the preview stays usable.
      const untrusted = await execute(identity, notesOf(original.id))
      expect(untrusted.status).toBe(409)
      expect(untrusted.body.error.code).toBe('RECOVERY_TRUST_REQUIRED')
      expect(await ledger()).toEqual(mistaken)
      await setRecoveryAuthorityTriggers('ENABLE')
      await expectRestored(identity, notesOf(original.id))
      const restored = await live(original.id)
      expect(restored.data[fields.notes]).toBe(note)
      expect((await live(added)).data[fields.notes]).toBe('Overwritten by mistake')
      const partlyRestored = await ledger()
      for (const [token, scope] of [[identity, notesOf(original.id)], [staleIdentity, whole]] as const) {
        const refused = await execute(token, scope)
        expect(refused.status).toBe(409)
        expect(refused.body.error.code).toBe('PREVIEW_IDENTITY_INVALID')
      }
      expect(await ledger()).toEqual(partlyRestored)
      // The later point holds the reduced quantities, so the whole sheet can return to it.
      await expectRestored(await ready(afterReduction, whole, added), whole)
      expect((await live(added)).data[fields.notes]).toBe(note)
      expect((await live(original.id)).version).toBe(restored.version)
      expect(await quantities()).toEqual(reduced)
      expect(await reductions()).toEqual(mistaken.reductions)
      expect(await readReceipts()).toEqual(receipts)

      // 7. Daily work continues. The same BOM asks for nothing, one more unit is dispatched once.
      await pull(3)
      expect(await openHolds()).toEqual([])
      await pull(4)
      const later = await supplement(1)
      const dispatched = { ...reduced, [later]: 1 }
      const batches = await receipt()
      await pull(4)
      expect(await openHolds()).toEqual([])
      expect(await receipt()).toEqual(batches)
      expect(await quantities()).toEqual(dispatched)
      // The checks signed before the recovery cannot approve a new deduction. Fresh ones can.
      await pull(3)
      const expectUnverified = async () => {
        const { candidate } = await choice()
        expect(candidate).toMatchObject({ basis: 4, delta: -1, effect: 'review_reduction',
          reduction: { requestedReduction: 1, maxReduction: 0 } })
        expect(candidate.reduction).not.toHaveProperty('preflight')
      }
      await expectUnverified()
      // One verified row is not enough while its siblings in the same demand are unresolved.
      await verify(original.id, 2)
      await expectUnverified()
      await verify(added, 1)
      await verify(later, 1)
      await reduce(4, { [original.id]: 1 })
      const settled = { ...dispatched, [original.id]: 1 }
      expect(await quantities()).toEqual(settled)
      await pull(3)
      expect(await openHolds()).toEqual([])
      expect(await quantities()).toEqual(settled)
      expect(await reductions()).toHaveLength(2)
      expect((await reductions())[0]).toEqual(mistaken.reductions[0])
      await readReceipts()

      // 8. A row handed to the next desk after the preview is not rewritten behind that desk's back.
      await overwrite(added)
      await transaction(() => ensureObjectDefaultView({ query, projectId, objectId, name: '全部记录' }))
      vi.stubEnv('PUBLIC_APP_URL', 'https://handoff.example.invalid')
      const beforeHandoff = await ready(afterReduction, notesOf(added), added)
      const handoffs = '/api/multitable/sheets/' + sheetId + '/stock-prep-handoffs'
      const handedOff = await api.post(handoffs).set('x-test-actor', operator).send({ operationId: randomUUID(), recordIds: [added] })
      expect(handedOff.status, JSON.stringify(handedOff.body.error)).toBe(200)
      const held = await ledger()
      const protectedRow = await execute(beforeHandoff, notesOf(added))
      expect(protectedRow.status).toBe(409)
      expect(protectedRow.body.error.code).toBe('STOCK_PREP_ROW_PROTECTED')
      expect(await preview(afterReduction, notesOf(added)))
        .toMatchObject({ executable: false, blockedReason: 'handoff_protected', previewIdentity: null })
      expect(await ledger()).toEqual(held)
      // The way out: the sender withdraws the handoff, then previews and restores again.
      const withdrawn = await api.post(`${handoffs}/${handedOff.body.data.id}/rows/${added}`).set('x-test-actor', operator)
        .send({ operationId: randomUUID(), expectedVersion: handedOff.body.data.rows[0].version, action: 'withdraw' })
      expect(withdrawn.status, JSON.stringify(withdrawn.body.error)).toBe(200)
      await expectRestored(await ready(afterReduction, notesOf(added), added), notesOf(added))
      expect((await live(added)).data[fields.notes]).toBe(note)
      expect(await quantities()).toEqual(settled)
      await readReceipts()
    } finally {
      transport.mockRestore()
      vi.unstubAllEnvs()
      await setRecoveryAuthorityTriggers('DISABLE')
      await closeArchive?.()
      rmSync(archiveRoot, { recursive: true, force: true })
      rmSync(configRoot, { recursive: true, force: true })
    }
  }, 120_000)

  it('binds both execution checks for an unsplit original to its archived write and current reduction', async () => {
    const configRoot = mkdtempSync(join(tmpdir(), 'original-checks-'))
    try {
      const project = await firstRegisteredPull(1, { initialUsage: 4 })
      const { tenantId, projectNo, sheetId, registrationId, fieldIdMap, landed, post, receipt, stockRows, readLedger } = project
      const original = landed.find(row => row.data[fieldIdMap.componentCode] === 'PART')
      if (!original) throw new Error('Missing original part')
      const ref = { recordId: original.id, recordVersion: original.version }
      const { api, procurement, warehouse } = await mountReductionChecks(project, configRoot)
      const checks = '/api/multitable/sheets/' + sheetId + '/stock-prep-execution-checks'
      const readCheck = async (actor: string) => {
        const result = await api.post(checks + '/read').set('x-test-actor', actor).send(ref).expect(200)
        expect(result.headers['cache-control']).toBe('private, no-store')
        return result.body.data
      }
      expect(await readCheck(procurement)).toEqual({ available: false })
      project.data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = '2'
      expect(await post('dry-run', {})).toMatchObject({ statusCode: 200, body: { data: {
        status: 'suspended', canApply: false, refreshHold: { held: true, holdCount: 1 },
      } } })
      const archives = await receipt()
      expect(archives).toHaveLength(2)
      const binding = { ...ref, registrationId, snapshotBatchId: archives[1].source_batch_id, snapshotVersion: 2 }
      const consult = () => project.governance.consult({ tenantId, projectNo, sheetId })
      const before = await consult()
      expect(before.holds).toMatchObject([{ kind: 'content_change', status: 'open', detail: {
        ...ref, fields: { totalQuantity: { before: 4, after: 2 } },
      } }])
      expect(await readLedger()).toEqual({ receipts: [], links: [] })
      const { selection } = (await project.readAdvice()).selectedDispatch.holds[0].candidates[0]
      expect(selection).toMatchObject({ snapshotBatchId: binding.snapshotBatchId, snapshotVersion: 2,
        demandId: expect.stringMatching(/^original:v1:/), references: [ref] })
      const expectLimit = async (maxReduction: 0 | 2) => {
        const { selectedDispatch } = await project.readAdvice()
        expect(selectedDispatch.holds).toMatchObject([{ holdId: before.holds[0].id, sourceQuantity: 2, candidates: [{
          basis: 4, basisLabel: '原需求（第 1 批）', delta: -2, effect: 'review_reduction', selection,
          reduction: { requestedReduction: 2, protectedQuantity: 0, unknownQuantity: 4 - maxReduction, maxReduction,
            designUnit: '件', models: [{ model: 'M1', quantity: 4, unknownQuantity: 4 - maxReduction, maxReduction }] },
        }] }])
        for (const actor of [procurement, warehouse]) expect(JSON.stringify(selectedDispatch)).not.toContain(actor)
      }
      const check = (actor: string, expectedRevision: number, role: 'procurement' | 'warehouse', quantity?: number) =>
        api.post(checks).set('x-test-actor', actor).send({ ...binding, expectedRevision, role,
          ...(quantity === undefined ? { action: 'withdraw' } : { action: 'confirm', quantity }) })
      const progress = async () => (await api.post('/api/multitable/sheets/' + sheetId + '/stock-prep-fill-progress')
        .set('x-test-actor', procurement).send({ recordIds: [original.id] }).expect(200)).body.data
      await expectLimit(0)
      expect((await progress()).executionCheckAvailable).toBe(true)
      const initial = await readCheck(procurement)
      expect(initial).toEqual({ available: true, ...binding, sheetId, componentSpec: 'M1', totalQuantity: 4,
        designUnit: '件', revision: 0, status: 'pending', roles: [
          { role: 'procurement', quantity: null, canConfirm: true, canWithdraw: false },
          { role: 'warehouse', quantity: null, canConfirm: false, canWithdraw: false },
        ] })
      // The initial intake proves the original write. Only the second intake is under review.
      await api.post(checks).set('x-test-actor', procurement).send({ ...binding, snapshotBatchId: archives[0].source_batch_id,
        snapshotVersion: 1, role: 'procurement', expectedRevision: 0, action: 'confirm', quantity: 2 }).expect(409)
      await check(procurement, 0, 'warehouse', 2).expect(403)
      expect(await readCheck(procurement)).toEqual(initial)
      await check(procurement, 0, 'procurement', 2).expect(200)
      expect(await readCheck(warehouse)).toMatchObject({ revision: 1, status: 'pending' })
      await expectLimit(0)
      await check(warehouse, 1, 'warehouse', 1).expect(200)
      expect(await readCheck(procurement)).toMatchObject({ revision: 2, status: 'conflict' })
      await expectLimit(0)
      await check(warehouse, 2, 'warehouse').expect(200)
      await check(warehouse, 3, 'warehouse', 2).expect(200)
      expect(await readCheck(procurement)).toMatchObject({ revision: 4, status: 'matched' })
      await expectLimit(2)
      const verified = await project.readAdvice()
      const { proposal, refresh } = verified
      const [offer] = verified.selectedDispatch.holds
      const { preflight } = offer.candidates[0].reduction
      expect(preflight).toEqual({ fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
        rows: [{ ...ref, model: 'M1', quantity: 4, maxReduction: 2 }] })
      const held = await project.review('GET', 'holds')
      const request = {
        confirmProjectNo: projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
        planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest,
        decisionVersion: refresh.decisionVersion, readReceipt: held.body.data.readReceipt.id, deferredHoldIds: [],
        disposition: { holdId: offer.holdId, mode: 'reduce', treatment: 'keep', comparisonSelection: selection,
          fingerprint: preflight.fingerprint, allocations: [{ ...ref, reduceBy: 2 }] },
      }
      expect(await project.review('POST', 'change-plans/apply-reduction', {
        ...request, confirmReduction: true, operationId: randomUUID(),
      })).toMatchObject({ statusCode: 403 })
      const inspect = (body: object = request) => project.review('POST', 'change-plans/preflight-reduction', body)
      const shadow = { ...ref, quantity: 4, model: 'M1' }
      await prepareReductionRehearsal(client, [shadow])
      const operationId = randomUUID()
      let injected = true
      let verifiedCalls = 0
      project.rehearsal.afterVerification = async event => {
        expect(event).toMatchObject({ tenantId, actor: project.operator, subjectId: offer.holdId })
        verifiedCalls++
        const result = await applyReductionRehearsal(client, {
          operationId, registrationId, actorId: event.actor, holdId: offer.holdId, demandId: selection.demandId,
          fingerprint: preflight.fingerprint, requestedReduction: 2, rows: [{ ...preflight.rows[0], reduceBy: 2 }],
        })
        expect(result.rows).toEqual([{ recordId: original.id, recordVersion: original.version + 1, before: 4, after: 2 }])
        if (injected) throw new Error('Synthetic exception after the shadow receipt')
      }
      expect(await inspect()).toMatchObject({ statusCode: 503 })
      expect(verifiedCalls).toBe(1)
      expect(await readReductionRehearsal(client)).toEqual({ rows: [shadow], receiptCount: 0 })
      injected = false
      const checked = await inspect()
      expect(checked.statusCode, JSON.stringify(checked.body.error)).toBe(200)
      expect(verifiedCalls).toBe(2)
      expect(await readReductionRehearsal(client)).toEqual({
        rows: [{ ...shadow, quantity: 2, recordVersion: original.version + 1 }], receiptCount: 1,
      })
      expect(checked.body.data).toEqual({ status: 'verified', canApply: false, holdId: offer.holdId,
        demandId: selection.demandId, fingerprint: preflight.fingerprint, requestedReduction: 2,
        allocations: request.disposition.allocations })
      expect(await project.review('POST', 'change-plans/dispatch-selected', request)).toMatchObject({ statusCode: 400 })
      vi.stubEnv('MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED', 'false')
      try {
        expect(await inspect()).toMatchObject({ statusCode: 403 })
        const { disposition: _choice, deferredHoldIds: _deferred, decisionVersion: _version, ...echo } = request
        expect(await project.review('POST', 'change-plans/confirm', { ...echo, candidates: [] })).toMatchObject({
          statusCode: 409, body: { error: { details: { reason: 'reduction_requires_review' } } },
        })
      } finally { vi.stubEnv('MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED', 'true') }
      vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON', '')
      vi.stubEnv('INTEGRATION_CORE_TABLE_ACTIONS_JSON', JSON.stringify({ pull: project.stockPreparationTableActions[0] }))
      expect(await readCheck(warehouse)).toMatchObject({ revision: 4, status: 'matched' })
      for (const reduceBy of [0, 1, 3, 4]) {
        expect(await inspect({ ...request, disposition: { ...request.disposition, allocations: [{ ...ref, reduceBy }] } }))
          .toMatchObject({ statusCode: 409 })
      }
      for (const extra of [{ quantity: 2 }, { canApply: true }, { treatment: 'increment' }, { allocations: [] },
        { allocations: [{ ...ref, reduceBy: 1.5 }] }, { allocations: [{ ...ref, reduceBy: 2, patch: { totalQuantity: 2 } }] }]) {
        expect(await inspect({ ...request, disposition: { ...request.disposition, ...extra } })).toMatchObject({ statusCode: 400 })
      }
      expect(await inspect({ ...request, readReceipt: '0'.repeat(32) })).toMatchObject({ statusCode: 409 })
      expect(await inspect({ ...request, decisionVersion: refresh.decisionVersion + 1 })).toMatchObject({ statusCode: 409 })
      expect(await inspect({ ...request, disposition: { ...request.disposition, fingerprint: '0'.repeat(64) } }))
        .toMatchObject({ statusCode: 409 })
      expect(await inspect({ ...request, disposition: { ...request.disposition, comparisonSelection: {
        ...selection, demandId: 'original:v1:' + '0'.repeat(64),
      } } })).toMatchObject({ statusCode: 409 })
      expect((await consult()).holds).toEqual(before.holds)
      expect((await consult()).state.decisionVersion).toBe(before.state.decisionVersion)
      expect(await readLedger()).toEqual({ receipts: [], links: [] })
      await check(procurement, 4, 'procurement').expect(200)
      expect(await inspect()).toMatchObject({ statusCode: 409 })
      expect(await readCheck(warehouse)).toMatchObject({ revision: 5, status: 'pending' })
      await expectLimit(0)
      await check(procurement, 5, 'procurement', 2).expect(200)
      // A re-confirmation of the identical amount cannot revive an earlier review.
      expect(await inspect()).toMatchObject({ statusCode: 409 })
      await expectLimit(2)
      expect(await receipt()).toEqual(archives)

      // Every malformed, withdrawn or superseded request was rejected before entering the rehearsal.
      expect(verifiedCalls).toBe(2)
      project.rehearsal.afterVerification = undefined
      const audited = await query(`SELECT subject_id,detail FROM ${AUDIT_TABLE}
        WHERE tenant_id=$1 AND detail->>'operation'='selected_reduction_preflight'`, [tenantId])
      expect(audited.rows).toEqual([{ subject_id: offer.holdId, detail: {
        operation: 'selected_reduction_preflight', selectedHoldCount: 1, deferredHoldCount: 0,
        tenantClaimVerified: expect.any(Boolean),
      } }])
      // A valid, matched ledger cannot replace either damaged archive.
      for (const archive of archives) {
        const params = [registrationId, archive.source_batch_id]
        const row = await client.query<{ payload_digest: string }>(
          'SELECT payload_digest FROM integration_stock_prep_selected_source WHERE registration_id=$1 AND source_batch_id=$2', params)
        const setDigest = (digest: string) => client.query(
          'UPDATE integration_stock_prep_selected_source SET payload_digest=$3 WHERE registration_id=$1 AND source_batch_id=$2',
          [...params, digest])
        expect((await setDigest('0'.repeat(64))).rowCount).toBe(1)
        try {
          expect(await readCheck(procurement)).toEqual({ available: false })
          expect(await progress()).not.toHaveProperty('executionCheckAvailable')
          await check(warehouse, 6, 'warehouse').expect(409)
        } finally { await setDigest(row.rows[0].payload_digest) }
        expect(await readCheck(warehouse)).toMatchObject({ revision: 6, status: 'matched' })
      }
      await expectLimit(2)
      const audit = await query(`SELECT demand_id, record_id, snapshot_batch_id, count(*)::int AS events
        FROM stock_prep_execution_checks WHERE registration_id=$1 GROUP BY demand_id, record_id, snapshot_batch_id`, [registrationId])
      expect(audit.rows).toEqual([{ demand_id: selection.demandId, record_id: original.id,
        snapshot_batch_id: binding.snapshotBatchId, events: 6 }])
      expect((await stockRows()).rows).toEqual(landed)
      expect(await readLedger()).toEqual({ receipts: [], links: [] })
      expect((await consult()).holds).toEqual(before.holds)
    } finally {
      vi.unstubAllEnvs()
      rmSync(configRoot, { recursive: true, force: true })
    }
  })

  it('rechecks a mixed-model reduction when procurement protects a split row after both roles filled it', async () => {
    const configRoot = mkdtempSync(join(tmpdir(), 'selected-checks-'))
    try {
      const project = await firstRegisteredPull(1, { initialUsage: 4 })
      const { projectNo, sheetId, fieldIdMap: fields, data, landed, stockRows, post, receipt, review, readBatch, readLedger } = project
      const original = landed.find(row => row.data[fields.componentCode] === 'PART')
      if (!original) throw new Error('Missing original part')
      const completed = { [fields.procurementDone]: true, [fields.warehouseDone]: true, [fields.notes]: 'Synthetic M1 complete' }
      await transaction(() => patchRecord({ query, sheetId, recordId: original.id, expectedVersion: original.version, changes: completed }))
      const prior = (await stockRows()).rows
      expect(prior.find(row => row.id === original.id)).toMatchObject({ version: original.version + 1,
        data: { ...completed, [fields.componentSpec]: 'M1', [fields.totalQuantity]: 4 } })

      const receive = async (version: 2 | 3, quantity: 6 | 5) => {
        data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = String(quantity)
        data.DN_PDM_PartLibraryInfo[1].Spec = 'M2'
        const preview = await post('dry-run', {})
        expect(preview.statusCode, JSON.stringify(preview.body.error)).toBe(200)
        const sources = await receipt()
        expect(sources).toHaveLength(version)
        const snapshotBatchId = sources[version - 1].source_batch_id
        const incoming = await readBatch(snapshotBatchId, 'received-lines')
        expect(incoming.statusCode).toBe(200)
        const line = incoming.body.data.rows.find((row: { componentCode: string }) => row.componentCode === 'PART')
        expect(line).toMatchObject({ specification: 'M2', receivedQuantity: quantity, designUnit: '件' })
        const { proposal, selectedDispatch, refresh } = await project.readAdvice()
        expect(selectedDispatch).toMatchObject({ holds: [{ sourceQuantity: quantity, candidates: [
          { selection: { snapshotBatchId, snapshotVersion: version, snapshotLineId: line.snapshotLineId } },
        ] }] })
        const [offer] = selectedDispatch.holds
        const { holdId, candidates: [candidate] } = offer
        const held = await review('GET', 'holds')
        expect(held.statusCode).toBe(200)
        expect(proposal.holdIds).toEqual([holdId])
        const echo = { confirmProjectNo: projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
          planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest, readReceipt: held.body.data.readReceipt.id }
        const dispatch = (mode: string, details: Record<string, unknown> = {}) => review('POST', 'change-plans/dispatch-selected', {
          ...echo, decisionVersion: refresh.decisionVersion, deferredHoldIds: [],
          disposition: { holdId, mode, comparisonSelection: candidate.selection, ...details },
        })
        return { snapshotBatchId, echo, dispatch, candidate, offer }
      }
      const increase = await receive(2, 6)
      const modelChange = { priorModel: 'M1', receivedModel: 'M2' }
      expect(increase.candidate).toMatchObject({ basis: 4, delta: 2, modelTreatmentRequired: true, modelChange })
      // A whole-plan write would overwrite the four completed units. Refusing it must
      // leave the same read receipt and hold usable for just the two new-model units.
      const consult = () => project.governance.consult({ tenantId: project.tenantId, projectNo, sheetId })
      const pending = await consult()
      expect(pending.holds).toMatchObject([{ id: increase.offer.holdId, status: 'open' }])
      const whole = await review('POST', 'change-plans/confirm', { ...increase.echo, candidates: [] })
      expect(whole).toMatchObject({ statusCode: 409, body: { error: {
        code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED', details: { reason: 'protected_spec_change', partial: false },
      } } })
      const preserved = await consult()
      expect(preserved.holds).toEqual(pending.holds)
      expect(preserved.state).toEqual(pending.state)
      expect(preserved.changePlans).toEqual([])
      expect((await stockRows()).rows).toEqual(prior)
      expect(await readLedger()).toEqual({ receipts: [], links: [] })
      expect((await project.readAdvice()).selectedDispatch.holds).toEqual([increase.offer])
      const sent = await increase.dispatch('supplement', { treatment: 'increment' })
      expect(sent).toMatchObject({ statusCode: 200, body: { data: { receipt: { quantity: 2, replayed: false } } } })
      const { recordId } = sent.body.data.receipt
      const history = async () => (await readBatch(increase.snapshotBatchId, 'dispatch-history')).body.data
      const issued = await history()
      expect(issued).toMatchObject({ snapshotVersion: 2, dispatchedCount: 1, rows: [{
        recordId, componentCode: 'PART', receivedQuantity: 6, comparisonQuantity: 4, dispatchedQuantity: 2, modelChange,
      }] })
      const { processActor: procurement, planner: warehouse } = await fillDispatchedSupplement(project, recordId, {
        model: 'M2', quantity: 2, batchId: increase.snapshotBatchId, markDepartmentsPending: true,
      })
      const filled = (await stockRows()).rows
      expect(filled.filter(row => row.id !== recordId)).toEqual(prior)
      expect(filled.find(row => row.id === recordId)).toMatchObject({ version: 4, data: {
        [fields.componentSpec]: 'M2', [fields.totalQuantity]: 2, [fields.notes]: 'Synthetic plan', [fields.leadTimeDays]: 0,
        [fields.procurementDone]: false, [fields.warehouseDone]: false,
      } })
      const ledger = await readLedger()
      expect(ledger.receipts).toMatchObject([{ recordId, recordVersion: 1, currentVersion: 4, quantity: 2 }])

      // Human field completion is not evidence that the two M2 units are unexecuted.
      const reduction = await receive(3, 5)
      expect(reduction.offer.allowedModes).toEqual(['supplement', 'independent'])
      expect(reduction.candidate).toMatchObject({ basis: 6, basisLabel: '原需求（第 1 批）',
        delta: -1, effect: 'review_reduction', modelTreatmentRequired: false,
        reduction: { incomingModel: 'M2', requestedReduction: 1, protectedQuantity: 4, unknownQuantity: 2, maxReduction: 0, designUnit: '件',
          models: [
            { model: 'M1', quantity: 4, protectedQuantity: 4, unknownQuantity: 0, maxReduction: 0 },
            { model: 'M2', quantity: 2, protectedQuantity: 0, unknownQuantity: 2, maxReduction: 0 },
          ] },
      })
      expect(reduction.candidate.selection.references).toEqual(expect.arrayContaining([
        { recordId: original.id, recordVersion: original.version + 1 }, { recordId, recordVersion: 4 },
      ]))
      const archives = await receipt()
      const before = await consult()
      expect(before.holds).toMatchObject([{ id: reduction.echo.holdIds[0], status: 'open', kind: 'content_change' }])
      // Even correctly scoped, current-version quantities from a client cannot attest execution.
      const { selection } = reduction.candidate
      const completion = {
        tenantId: project.tenantId, projectNo, sheetId, registrationId: project.registrationId, demandId: selection.demandId,
        recordId, recordVersion: 4, state: 'open', componentSpec: 'M2', designUnit: '件', totalQuantity: 2, unexecutedQuantity: 2,
      }
      const invalid = { statusCode: 400, body: { error: { code: 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID' } } }
      for (const mode of ['reduce', 'modify']) expect(await reduction.dispatch(mode)).toMatchObject(invalid)
      expect(await reduction.dispatch('supplement', { reduction: reduction.candidate.reduction })).toMatchObject(invalid)
      expect(await reduction.dispatch('supplement', { completion })).toMatchObject(invalid)
      for (const extra of [{ completion }, { reduceBy: 1 }]) {
        const references = selection.references.map((ref: { recordId: string, recordVersion: number }) =>
          ref.recordId === recordId ? { ...ref, ...extra } : ref)
        expect(await reduction.dispatch('supplement', { comparisonSelection: { ...selection, references } })).toMatchObject(invalid)
      }
      expect(await reduction.dispatch('supplement')).toMatchObject({ statusCode: 409,
        body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
      // The split-row check must use the transaction's authorized reader, with
      // no second records query through the public pool on this registered sheet.
      project.readProjectWithin.mockClear()
      project.publicQueryRecords.mockClear()
      expect(await review('POST', 'change-plans/confirm', { ...reduction.echo, candidates: [] })).toMatchObject({
        statusCode: 409, body: { error: { code: 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED' } },
      })
      expect(project.readProjectWithin).toHaveBeenCalledTimes(1)
      expect(project.readProjectWithin.mock.calls[0][1]).toMatchObject({
        tenantId: project.tenantId, projectNo, sheetId, registrationId: project.registrationId, actorId: project.operator,
      })
      expect(project.publicQueryRecords).not.toHaveBeenCalled()
      expect((await project.readAdvice()).selectedDispatch.holds).toEqual([reduction.offer])
      const after = await consult()
      expect(after.holds).toEqual(before.holds)
      expect(after.decisionVersionObserved).toBe(before.decisionVersionObserved)
      expect(after.state).toEqual(before.state)
      expect((await stockRows()).rows).toEqual(filled)
      expect(await readLedger()).toEqual(ledger)
      expect(await receipt()).toEqual(archives)
      expect(await history()).toEqual(issued)
      expect((await readBatch(reduction.snapshotBatchId, 'dispatch-history')).body.data).toMatchObject({
        snapshotVersion: 3, dispatchedCount: 0, rows: [],
      })

      // The same two fillers may now attest quantities only through their explicitly assigned fields.
      // Bind to the current reduction, not to the earlier intake that issued this supplement.
      const config = join(configRoot, 'steps.json')
      const configureChecks = (warehouseActor: string) => writeFileSync(config, JSON.stringify({ tenantId: project.tenantId, steps: [
        { key: 'prep_entry', handlerUserIds: [project.operator] },
        { key: 'process', handlerUserIds: [procurement], editableFieldKeys: ['leadTimeDays', 'procurementDone'] },
        { key: 'planning', handlerUserIds: [warehouseActor], editableFieldKeys: ['notes', 'warehouseDone'] },
      ] }))
      configureChecks(warehouse)
      vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH', config)
      const checks = '/api/multitable/sheets/' + sheetId + '/stock-prep-execution-checks'
      const ref = { recordId, recordVersion: 4 }
      const binding = { ...ref, registrationId: project.registrationId, snapshotBatchId: reduction.snapshotBatchId, snapshotVersion: 3 }
      const api = request(server.url())
      const readCheck = async (actor: string) => {
        const result = await api.post(checks + '/read').set('x-test-actor', actor).send(ref).expect(200)
        expect(result.headers['cache-control']).toBe('private, no-store')
        return result.body.data
      }
      const check = (actor: string, expectedRevision: number, role: 'procurement' | 'warehouse', quantity?: number) =>
        api.post(checks).set('x-test-actor', actor).send({ ...binding, expectedRevision, role,
          ...(quantity === undefined ? { action: 'withdraw' } : { action: 'confirm', quantity }) })
      const expectLimit = async (maxReduction: 0 | 1) => {
        const [offer] = (await project.readAdvice()).selectedDispatch.holds
        expect(offer.allowedModes).toEqual(reduction.offer.allowedModes)
        expect(offer.candidates).toMatchObject([{ effect: 'review_reduction', selection,
          reduction: { requestedReduction: 1, protectedQuantity: 4, unknownQuantity: maxReduction ? 0 : 2, maxReduction,
            models: [{ model: 'M1', protectedQuantity: 4, maxReduction: 0 }, { model: 'M2', quantity: 2, maxReduction }] } }])
        for (const id of [procurement, warehouse]) expect(JSON.stringify(offer)).not.toContain(id)
      }
      const progressCheck = () => api.post('/api/multitable/sheets/' + sheetId + '/stock-prep-fill-progress')
        .set('x-test-actor', procurement).send({ recordIds: [recordId] }).expect(200)
      // A request claim alone cannot authorize a check before namespace admission.
      expect(await readCheck(procurement)).toEqual({ available: false })
      await check(procurement, 0, 'procurement', 2).expect(403)
      for (const actor of [procurement, warehouse]) {
        await query("INSERT INTO user_namespace_admissions(user_id,namespace,enabled,source) VALUES ($1,'stock-prep',true,'test_fixture')", [actor])
      }
      expect((await progressCheck()).body.data.executionCheckAvailable).toBe(true)
      const initial = await readCheck(procurement)
      expect(initial).toEqual({ available: true, ...binding, sheetId, revision: 0, componentSpec: 'M2', totalQuantity: 2,
        designUnit: '件', status: 'pending', roles: [
          { role: 'procurement', quantity: null, canConfirm: true, canWithdraw: false },
          { role: 'warehouse', quantity: null, canConfirm: false, canWithdraw: false },
        ] })
      await check(procurement, 0, 'warehouse', 2).expect(403)
      await api.post(checks).set('x-test-actor', warehouse).send({ ...binding, snapshotBatchId: increase.snapshotBatchId,
        snapshotVersion: 2, expectedRevision: 0, role: 'warehouse', action: 'confirm', quantity: 2 }).expect(409)
      expect(await readCheck(procurement)).toEqual(initial)
      expect((await check(procurement, 0, 'procurement', 2).expect(200)).body.data).toMatchObject({
        revision: 1, status: 'pending', roles: [{ role: 'procurement', quantity: 2, canWithdraw: true }, { quantity: null }],
      })
      await check(warehouse, 0, 'warehouse', 2).expect(409)
      expect(await readCheck(warehouse)).toMatchObject({ revision: 1, status: 'pending', roles: [
        { role: 'procurement', quantity: 2, canWithdraw: false }, { role: 'warehouse', quantity: null, canConfirm: true },
      ] })
      await expectLimit(0)
      expect((await check(warehouse, 1, 'warehouse', 1).expect(200)).body.data).toMatchObject({ revision: 2, status: 'conflict' })
      await expectLimit(0)
      await check(warehouse, 2, 'warehouse').expect(200)
      expect((await check(warehouse, 3, 'warehouse', 2).expect(200)).body.data).toMatchObject({ revision: 4, status: 'matched' })
      await expectLimit(1)
      expect(await reduction.dispatch('reduce')).toMatchObject(invalid)
      const comparison = await project.readAdvice()
      const plan = comparison.selectedDispatch.holds[0].candidates[0].reduction.preflight
      const reviewChoice = (reduceRecord: string) => review('POST', 'change-plans/preflight-reduction', {
        ...reduction.echo, decisionVersion: comparison.refresh.decisionVersion, deferredHoldIds: [],
        disposition: { holdId: reduction.offer.holdId, mode: 'reduce', treatment: 'keep', comparisonSelection: selection,
          fingerprint: plan.fingerprint, allocations: selection.references.map((item: { recordId: string; recordVersion: number }) =>
            ({ ...item, reduceBy: item.recordId === reduceRecord ? 1 : 0 })) },
      })
      expect(await reviewChoice(original.id)).toMatchObject({ statusCode: 409 })
      const inspected = await reviewChoice(recordId)
      expect(inspected.statusCode, JSON.stringify(inspected.body.error)).toBe(200)
      expect(inspected.body.data).toMatchObject({ canApply: false, requestedReduction: 1, status: 'verified' })
      const scopeKey = 'spw2:' + createHash('sha256').update(JSON.stringify(['stock-prep/sheet-write/v2', sheetId])).digest('hex')
      const token = before.state.lastComputationGenerationToken
      const moveGeneration = (value: string) => client.query(
        'UPDATE integration_stock_prep_project_write_lock SET generation_token=$2 WHERE scope_key=$1', [scopeKey, value])
      expect((await moveGeneration(randomUUID())).rowCount).toBe(1)
      try {
        expect(await reviewChoice(recordId)).toMatchObject({ statusCode: 409 })
      } finally { await moveGeneration(token) }
      // The puller can still see this row. Both confirmations must also pass live row authorization.
      await query('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheetId])
      try {
        await query("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')",
          [sheetId, recordId, warehouse])
        expect(await readCheck(warehouse)).toEqual({ available: false })
        expect(await readCheck(procurement)).toMatchObject({ revision: 4, status: 'unverified' })
        expect(await reviewChoice(recordId)).toMatchObject({ statusCode: 409 })
        await expectLimit(0)
      } finally {
        await query("DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2 AND subject_type='user' AND subject_id=$3",
          [sheetId, recordId, warehouse])
        await query('UPDATE meta_sheets SET row_level_read_permissions_enabled=false WHERE id=$1', [sheetId])
      }
      await query("INSERT INTO field_permissions(sheet_id,field_id,subject_type,subject_id,visible,read_only) VALUES($1,$2,'user',$3,true,true)",
        [sheetId, fields.leadTimeDays, procurement])
      try {
        expect(await readCheck(procurement)).toEqual({ available: false })
        expect(await readCheck(warehouse)).toMatchObject({ revision: 4, status: 'unverified' })
        await expectLimit(0)
      } finally {
        await query("DELETE FROM field_permissions WHERE sheet_id=$1 AND field_id=$2 AND subject_type='user' AND subject_id=$3",
          [sheetId, fields.leadTimeDays, procurement])
      }
      await query("UPDATE users SET activation_status='pending_activation' WHERE id=$1", [warehouse])
      try {
        expect(await readCheck(procurement)).toMatchObject({ revision: 4, status: 'unverified' })
        await expectLimit(0)
      } finally {
        await query("UPDATE users SET activation_status='activated' WHERE id=$1", [warehouse])
      }
      expect(await readCheck(warehouse)).toMatchObject({ revision: 4, status: 'matched' })
      await expectLimit(1)
      // A second HTTP checkout first waits on the sheet liveness lock. Observe
      // PostgreSQL's blocker graph, then let the verified review commit before
      // awaiting withdrawal. Waiting for its HTTP response here would deadlock the test.
      let competing: Promise<{ status: number; body: { data: unknown } }> | undefined
      let blocked = false
      project.rehearsal.afterVerification = async () => {
        competing = check(procurement, 4, 'procurement').timeout({ response: 10000 }).then(response => response)
        const deadline = Date.now() + 5000
        while (!blocked && Date.now() < deadline) {
          const waiting = await client.query<{ waiting: boolean }>(`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
              AND pid<>pg_backend_pid() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`)
          blocked = waiting.rows[0].waiting
          if (!blocked) await new Promise(resolve => setTimeout(resolve, 20))
        }
      }
      const concurrentReview = await reviewChoice(recordId)
      project.rehearsal.afterVerification = undefined
      const withdrawn = await competing
      expect(blocked).toBe(true)
      expect(concurrentReview).toMatchObject({ statusCode: 200, body: { data: { status: 'verified', canApply: false } } })
      expect(withdrawn?.status).toBe(200)
      expect(withdrawn?.body.data).toMatchObject({
        revision: 5, status: 'pending', roles: [{ role: 'procurement', quantity: null }, { role: 'warehouse', quantity: 2 }],
      })
      expect(await reviewChoice(recordId)).toMatchObject({ statusCode: 409 })
      await expectLimit(0)
      expect((await check(procurement, 5, 'procurement', 2).expect(200)).body.data).toMatchObject({ revision: 6, status: 'matched' })
      await expectLimit(1)
      const audit = await query('SELECT role, action, revision::int AS rev FROM stock_prep_execution_checks WHERE registration_id=$1 ORDER BY revision',
        [project.registrationId])
      expect((audit.rows as { role: string; action: string; rev: number }[]).map(r => [r.role, r.action, r.rev])).toEqual([
        ['procurement', 'confirm', 1], ['warehouse', 'confirm', 2], ['warehouse', 'withdraw', 3],
        ['warehouse', 'confirm', 4], ['procurement', 'withdraw', 5], ['procurement', 'confirm', 6],
      ])
      await expect(query('UPDATE stock_prep_execution_checks SET quantity=0 WHERE registration_id=$1', [project.registrationId]))
        .rejects.toMatchObject({ code: '55000' })
      // Losing independent assignment invalidates the allowance even without a sheet edit.
      configureChecks(procurement)
      await expectLimit(0)
      configureChecks(warehouse)
      await expectLimit(1)
      expect((await stockRows()).rows).toEqual(filled)
      expect(await readLedger()).toEqual(ledger)
      expect(await receipt()).toEqual(archives)
      expect(await history()).toEqual(issued)
      expect((await consult()).holds).toEqual(before.holds)

      // An arrival date can flag possible execution but does not establish the
      // unexecuted quantity or department completion. Only its kind is public.
      await request(server.url()).patch('/api/multitable/records/' + recordId).set('x-test-actor', project.operator)
        .send({ sheetId, expectedVersion: 4, data: { [fields.actualArrivalDate]: '2026-10-02' } }).expect(200)
      expect(await readCheck(procurement)).toEqual({ available: false })
      expect((await progressCheck()).body.data).not.toHaveProperty('executionCheckAvailable')
      await check(warehouse, 6, 'warehouse').expect(409)
      const arrival = (await project.readAdvice()).selectedDispatch.holds[0].candidates[0]
      expect(arrival.selection.references).toContainEqual({ recordId, recordVersion: 5 })
      expect(arrival.reduction).toMatchObject({ protectedQuantity: 4, unknownQuantity: 2, maxReduction: 0, models: [
        { model: 'M1', protectedQuantity: 4 },
        { model: 'M2', unknownQuantity: 2, maxReduction: 0, executionSignals: ['arrival_recorded'] },
      ] })
      expect(JSON.stringify(arrival)).not.toContain('2026-10-02')
      expect(JSON.stringify(arrival.selection)).not.toContain('executionSignals')

      // One department can protect the split row after the reduction was read.
      // Keep the same physical intake and re-read the live comparison before another trial.
      await request(server.url()).patch('/api/multitable/records/' + recordId).set('x-test-actor', project.operator)
        .send({ sheetId, expectedVersion: 5, data: { [fields.procurementDone]: true } }).expect(200)
      const protectedRows = (await stockRows()).rows
      expect(protectedRows.filter(row => row.id !== recordId)).toEqual(prior)
      expect(protectedRows.find(row => row.id === recordId)).toMatchObject({ version: 6, data: {
        [fields.actualArrivalDate]: '2026-10-02', [fields.procurementDone]: true, [fields.warehouseDone]: false, [fields.componentSpec]: 'M2',
        [fields.totalQuantity]: 2, [fields.notes]: 'Synthetic plan', [fields.leadTimeDays]: 0,
      } })
      expect(await reduction.dispatch('supplement')).toMatchObject({ statusCode: 409,
        body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
      const refreshed = await project.readAdvice()
      expect(refreshed.selectedDispatch.holds).toMatchObject([{ holdId: reduction.offer.holdId, candidates: [{
        basis: 6, basisLabel: '原需求（第 1 批）', delta: -1, effect: 'review_reduction',
        selection: { snapshotBatchId: reduction.snapshotBatchId, snapshotLineId: selection.snapshotLineId },
        reduction: { requestedReduction: 1, protectedQuantity: 6, unknownQuantity: 0, maxReduction: 0, models: [
          { model: 'M1', quantity: 4, protectedQuantity: 4, unknownQuantity: 0, maxReduction: 0 },
          { model: 'M2', quantity: 2, protectedQuantity: 2, unknownQuantity: 0, maxReduction: 0 },
        ] },
      }] }])
      expect(refreshed.selectedDispatch.holds[0].candidates[0].reduction.models[1]).not.toHaveProperty('executionSignals')
      const updated = refreshed.selectedDispatch.holds[0].candidates[0].selection
      expect(updated.references).toHaveLength(2)
      expect(updated.references).toEqual(expect.arrayContaining([
        { recordId: original.id, recordVersion: original.version + 1 }, { recordId, recordVersion: 6 },
      ]))
      // A separate puller can trace the protected six through the registered batch list.
      // The initial four came from the original intake, not a selected dispatch.
      const { listBatches, detail } = await batchReader(project)
      const physical = await physicalVersions(project.projectId)
      const listed = await listBatches()
      expect(listed.statusCode).toBe(200)
      expect(listed.body.data.batches).toEqual([...archives].reverse().map(source =>
        ({ snapshotBatchId: source.source_batch_id, snapshotVersion: Number(source.source_version) })))
      for (const [version, specification, receivedQuantity] of [[1, 'M1', 4], [2, 'M2', 6], [3, 'M2', 5]] as const) {
        const batch = listed.body.data.batches[3 - version]
        const lines = await detail(batch.snapshotBatchId, 'received-lines')
        expect(lines).toMatchObject({ statusCode: 200, body: { data: { ...batch, snapshotVersion: version } } })
        const parts = lines.body.data.rows.filter((line: { componentCode: string }) => line.componentCode === 'PART')
        expect(parts).toMatchObject([{ specification, receivedQuantity, designUnit: '件', snapshotLineId: expect.any(String) }])
        const dispatches = await detail(batch.snapshotBatchId, 'dispatch-history')
        expect(dispatches.statusCode).toBe(200)
        if (version === 2) {
          expect(dispatches.body.data).toEqual(issued)
          expect(issued.rows[0]).toMatchObject({ snapshotLineId: parts[0].snapshotLineId, recordId, dispatchedQuantity: 2 })
        } else {
          expect(dispatches.body.data).toEqual({ ...batch, dispatchedCount: 0, rows: [] })
          if (version === 3) expect(parts[0].snapshotLineId).toBe(updated.snapshotLineId)
        }
      }
      expect(await physicalVersions(project.projectId)).toEqual(physical)
      expect((await consult()).holds).toEqual(before.holds)
      expect((await stockRows()).rows).toEqual(protectedRows)
      expect(await readLedger()).toEqual({ ...ledger, receipts: [{ ...ledger.receipts[0], currentVersion: 6 }] })
      expect(await receipt()).toEqual(archives)
      expect(await history()).toEqual(issued)
      expect((await readBatch(reduction.snapshotBatchId, 'dispatch-history')).body.data).toMatchObject({ dispatchedCount: 0, rows: [] })
    } finally {
      vi.unstubAllEnvs()
      rmSync(configRoot, { recursive: true, force: true })
    }
  })

  it.each([
    'blank', 'note', 'both false', 'procurement', 'warehouse', 'completed', 'completed after read',
    'completed after replan', 'apply after completion', 'source changed after replan',
  ] as const)('protects completed rows and updates only open rows for a model-only plan (%s)', async scenario => {
    try {
      const project = await firstRegisteredPull(2)
      const { projectNo, projectId, objectId, tenantId, sheetId, operator, data, fieldIdMap: fields, landed, governance, routes, user,
        selectedDispatch: dispatchService, registrationId,
        stockRows, receipt, readBatch, readLedger, review, post } = project
      const part = landed.find(row => row.data[fields.componentCode] === 'PART')
      if (!part) throw new Error('Missing original part')
      expect(part.data[fields.procurementDone]).not.toBe(true)
      expect(part.data[fields.warehouseDone]).not.toBe(true)
      const lateCompletion = scenario === 'completed after replan' || scenario === 'apply after completion'
      const withNote = scenario === 'note' || scenario === 'completed' || lateCompletion
      const completed = scenario === 'procurement' || scenario === 'warehouse' || scenario === 'completed'
        || scenario === 'completed after read'
      if (scenario === 'completed') {
        // The lifecycle select is project-configured. Populate its synthetic option before the ordinary human patch.
        await transaction(() => patchObjectFieldProperty({ query, projectId, objectId, fieldId: 'stockPreparationStatus',
          propertyPatch: { options: [{ value: 'completed', label: 'Completed' }] } }))
      }
      const manual = {
        ...(withNote ? { [fields.notes]: 'Synthetic note to preserve' } : {}),
        ...(scenario === 'both false' ? { [fields.procurementDone]: false, [fields.warehouseDone]: false } : {}),
        ...(scenario === 'procurement' || scenario === 'completed' ? { [fields.procurementDone]: true } : {}),
        ...(scenario === 'warehouse' || scenario === 'completed' ? { [fields.warehouseDone]: true } : {}),
        ...(scenario === 'completed' ? { [fields.stockPreparationStatus]: 'completed' } : {}),
      }
      const filled = Object.keys(manual).length > 0
      if (filled) {
        await transaction(() => patchRecord({ query, sheetId, recordId: part.id, expectedVersion: part.version, changes: manual }))
      }
      const before = (await stockRows()).rows
      const version = part.version + Number(filled)
      expect(before.find(row => row.id === part.id)).toMatchObject({ version, data: {
        ...manual, [fields.componentSpec]: 'M1', [fields.totalQuantity]: 2, [fields.rawQuantity]: 2,
      } })
      data.DN_PDM_PartLibraryInfo[1].Spec = 'M2'
      const preview = await post('dry-run', {})
      expect(preview).toMatchObject({ statusCode: 200, body: { data: { status: 'suspended', dryRunToken: null } } })
      const sources = await receipt()
      expect(sources).toHaveLength(2)
      const readIncoming = async (index: 0 | 1 | 2, batches = sources) => {
        const result = await readBatch(batches[index].source_batch_id, 'received-lines')
        expect(result.statusCode, JSON.stringify(result.body.error)).toBe(200)
        const line = result.body.data.rows.find((item: { componentCode: string }) => item.componentCode === 'PART')
        expect(line).toMatchObject({ specification: ['M1', 'M2', 'M3'][index], receivedQuantity: 2 })
        return result.body.data
      }
      const originalBatch = await readIncoming(0)
      const incomingBatch = await readIncoming(1)
      expect(originalBatch).not.toHaveProperty('appliedSpecChanges')
      expect(incomingBatch).not.toHaveProperty('appliedSpecChanges')
      expect(incomingBatch).not.toHaveProperty('protectedSpecReviews')
      const partLine = incomingBatch.rows.find((line: { componentCode: string }) => line.componentCode === 'PART')
      expect(partLine).toMatchObject({ specification: 'M2', receivedQuantity: 2, snapshotLineId: expect.any(String) })
      const noDispatch = async () => {
        const history = await readBatch(incomingBatch.snapshotBatchId, 'dispatch-history')
        expect(history.statusCode).toBe(200)
        expect(history.body.data).toEqual({ snapshotBatchId: incomingBatch.snapshotBatchId, snapshotVersion: 2,
          dispatchedCount: 0, rows: [] })
      }
      const checkArchives = async (expectedBatch = incomingBatch) => {
        expect(await receipt()).toEqual(sources)
        expect(await readIncoming(0)).toEqual(originalBatch)
        expect(await readIncoming(1)).toEqual(expectedBatch)
        expect(await readLedger()).toEqual({ receipts: [], links: [] })
      }
      const page = await review('GET', 'change-plans/current')
      expect(page.statusCode, JSON.stringify(page.body.error)).toBe(200)
      const { proposal, selectedDispatch } = page.body.data
      expect(proposal).toMatchObject({ blocked: null, recordCount: 1, candidates: [], records: [{
        recordId: part.id, present: true, dispositionCheck: filled ? 'manual' : 'verified',
        humanColumnsPresent: { notes: withNote },
        fields: { componentSpec: { before: 'M1', after: 'M2' } },
      }] })
      expect(Object.keys(proposal.records[0].fields)).toEqual(['componentSpec'])
      expect(proposal.holdIds).toHaveLength(1)
      expect(selectedDispatch).toBeUndefined()
      const read = await review('GET', 'holds')
      expect(read.statusCode).toBe(200)
      expect(read.body.data.readReceipt.holds).toEqual({
        [proposal.holdIds[0]]: { pageCount: 1, pagesServed: [0], complete: true },
      })
      const consult = () => governance.consult({ projectNo, tenantId, sheetId })
      const decisions = async () => (await query(`SELECT mode, subject_id, xmin::text AS tx FROM ${AUDIT_TABLE}
        WHERE tenant_id=$1 AND mode IN ('change_plan_confirmed', 'change_review_completed', 'continuation_ended',
          'selected_change_plan_applied', 'continuation_hold_kept') ORDER BY id`, [tenantId])).rows
      const refused = { statusCode: 409, body: { error: {
        code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED', details: { reason: 'protected_spec_change', partial: false },
      } } }
      const initial = await consult()
      expect(initial.holds).toMatchObject([{ id: proposal.holdIds[0], status: 'open' }])
      if (scenario === 'completed after read') {
        // The original proposal and read receipt still describe an untouched row.
        await transaction(() => patchRecord({ query, sheetId, recordId: part.id, expectedVersion: version,
          changes: { [fields.procurementDone]: true } }))
      }
      const beforeConfirm = scenario === 'completed after read' ? (await stockRows()).rows : before
      const confirmPlan = (plan: typeof proposal, readReceipt: string) =>
        review('POST', 'change-plans/confirm', {
          confirmProjectNo: projectNo, holdIds: plan.holdIds, holdSetFingerprint: plan.holdSetFingerprint,
          planFingerprint: plan.planFingerprint, sourceContentDigest: plan.sourceContentDigest, readReceipt, candidates: [],
        })
      const confirmed = await confirmPlan(proposal, read.body.data.readReceipt.id)
      if (completed) {
        expect(confirmed).toMatchObject(refused)
        const after = await consult()
        expect(after.holds).toEqual(initial.holds)
        expect(after.state).toEqual(initial.state)
        expect(after.changePlans).toEqual([])
        expect((await stockRows()).rows).toEqual(beforeConfirm)
        expect(await decisions()).toEqual([])
        await checkArchives()
        return
      }
      expect(confirmed.statusCode, JSON.stringify(confirmed.body.error)).toBe(201)
      expect(confirmed.body.data).toMatchObject({ state: 'confirmed_pending_execution', nextStep: 'preview_again',
        recordCount: 1, holdCount: 1, continuationIds: [] })
      const { changePlanId } = confirmed.body.data
      expect((await stockRows()).rows).toEqual(before)
      expect(await readIncoming(1)).toEqual(incomingBatch)
      const replan = await post('dry-run', {})
      expect(replan.statusCode, JSON.stringify(replan.body.error)).toBe(200)
      expect(replan.body.data).toMatchObject({ status: 'ready', dryRunToken: expect.any(String) })
      expect((await stockRows()).rows).toEqual(before)
      if (lateCompletion || scenario === 'source changed after replan') {
        const { changePlan, execution, hold: holdTable } = continuation.REFRESH_STORE_TABLES
        const invalidation = async () => (await client.query<{
          plan_tx: string; audit_tx: string | null; confirmed_at: Date; invalidated_at: Date
        }>(`SELECT p.id, p.status, p.invalidated_reason, p.execution_id, p.written_at, p.confirmed_by, p.confirmed_at, p.invalidated_at,
            p.plan_fingerprint, p.source_content_digest, p.hold_ids, p.xmin::text AS plan_tx,
            a.detail, a.xmin::text AS audit_tx
          FROM ${changePlan} p LEFT JOIN ${AUDIT_TABLE} a
            ON a.tenant_id=p.tenant_id AND a.subject_id=p.id AND a.mode='change_plan_invalidated'
          WHERE p.sheet_id=$1`, [sheetId])).rows
        const binding = { id: changePlanId, execution_id: null, written_at: null, confirmed_by: operator,
          plan_fingerprint: proposal.planFingerprint, source_content_digest: proposal.sourceContentDigest, hold_ids: proposal.holdIds }
        expect(await invalidation()).toMatchObject([{ ...binding, status: 'confirmed', invalidated_reason: null, audit_tx: null }])
        expect(await readIncoming(1)).toEqual(incomingBatch)
        if (scenario === 'source changed after replan') {
          // A different incoming BOM keeps its original invalidation reason.
          data.DN_PDM_PartLibraryInfo[1].Spec = 'M3'
          const changed = await post('dry-run', {})
          expect(changed).toMatchObject({ statusCode: 200, body: { data: { status: 'suspended', dryRunToken: null } } })
          expect(changed.body.data.refreshHold.reopenedReason).not.toBe('protected_spec_change')
          expect(await invalidation()).toMatchObject([{ ...binding, status: 'invalidated', invalidated_reason: 'source_changed',
            detail: { operation: 'change_plan_invalidated', reason: 'source_changed' } }])
          expect((await stockRows()).rows).toEqual(before)
          const changedSources = await receipt()
          expect(changedSources).toHaveLength(3)
          expect(changedSources.slice(0, 2)).toEqual(sources)
          await readIncoming(2, changedSources)
          expect(await readIncoming(0)).toEqual(originalBatch)
          expect(await readIncoming(1)).toEqual(incomingBatch)
          expect(await readLedger()).toEqual({ receipts: [], links: [] })
          return
        }
        // A department can complete the original between minting the token and its use.
        await transaction(() => patchRecord({ query, sheetId, recordId: part.id, expectedVersion: version,
          changes: { [fields.warehouseDone]: true } }))
        const protectedRows = (await stockRows()).rows
        expect(protectedRows.find(row => row.id === part.id)).toMatchObject({ version: version + 1,
          data: { ...manual, [fields.warehouseDone]: true, [fields.componentSpec]: 'M1', [fields.totalQuantity]: 2 } })
        const confirmedAudits = await decisions()
        expect(confirmedAudits).toMatchObject([{ mode: 'change_plan_confirmed', subject_id: changePlanId }])
        expect(await receipt(), 'Source receipts before reopening').toEqual(sources)
        const reason = 'protected_spec_change'
        if (scenario === 'apply after completion') {
          const blocked = await post('apply', { confirm: { dryRunToken: replan.body.data.dryRunToken } })
          expect(blocked).toMatchObject({ statusCode: 409, body: { error: {
            code: 'STOCK_PREP_CHANGE_PLAN_STALE', details: { reason, partial: false },
          } } })
          expect((await stockRows()).rows).toEqual(protectedRows)
          expect(await receipt()).toEqual(sources)
        }
        // The route can still serve a manual review when archive capture fails.
        // Require an actual verified return of batch 2, not just an unchanged row count.
        const capture = vi.spyOn(dispatchService, 'capture')
        const sameBatch = { snapshotBatch: { snapshotBatchId: sources[1].source_batch_id, snapshotVersion: 2 } }
        const refreshed = await post('dry-run', {})
        expect(refreshed).toMatchObject({ statusCode: 200, body: { data: { status: 'suspended', dryRunToken: null,
          canApply: false, refreshHold: { held: true, holdCount: 1 },
        } } })
        expect(capture).toHaveBeenCalledTimes(1)
        expect(await capture.mock.results[0].value).toMatchObject(sameBatch)
        if (scenario === 'completed after replan') expect(refreshed.body.data.refreshHold.reopenedReason).toBe(reason)
        const archived = await invalidation()
        expect(archived).toMatchObject([{ ...binding, status: 'invalidated', invalidated_reason: reason,
          detail: { operation: 'change_plan_invalidated', reason, recordCount: 1 } }])
        expect(archived[0].audit_tx).toBe(archived[0].plan_tx)
        const executions = async () => (await query(`SELECT id FROM ${execution}
          WHERE sheet_id=$1 AND refresh_binding->>'changePlanId'=$2`, [sheetId, changePlanId])).rows
        expect(await executions()).toEqual([])
        const opened = await review('GET', 'holds')
        expect(opened.statusCode).toBe(200)
        expect(opened.body.data.page.holds).toMatchObject([{ status: 'open', kind: 'content_change', previouslyKept: false,
          contentChanges: [{ recordId: part.id, recordVersion: version + 1, fields: { componentSpec: { before: 'M1', after: 'M2' } } }],
        }])
        const [hold] = opened.body.data.page.holds
        expect(hold.id).not.toBe(proposal.holdIds[0])
        const lifetimes = async () => (await query(`SELECT id, status, resolution, fingerprint, opened_at
          FROM ${holdTable} WHERE sheet_id=$1 ORDER BY id`, [sheetId])).rows
        const both = await lifetimes()
        expect(both).toHaveLength(2)
        expect(both).toContainEqual(expect.objectContaining({
          id: proposal.holdIds[0], status: 'resolved', resolution: 'change_plan_confirmed',
        }))
        expect(both).toContainEqual(expect.objectContaining({ id: hold.id, status: 'open', resolution: null }))
        if (scenario === 'completed after replan') {
          // Reconciliation writes the new hold, invalidation and its audit together.
          // Later previews can legitimately refresh the hold's last_seen_at.
          expect((await query(`SELECT xmin::text AS tx FROM ${holdTable} WHERE id=$1`, [hold.id])).rows)
            .toEqual([{ tx: archived[0].plan_tx }])
        }
        const current = await review('GET', 'change-plans/current')
        expect(current).toMatchObject({ statusCode: 200, body: { data: {
          current: { confirmed: null, written: null }, refresh: { status: 'pending_confirmation' },
          proposal: { holdIds: [hold.id], sourceContentDigest: proposal.sourceContentDigest, records: [{ recordId: part.id }] },
        } } })
        expect(await decisions()).toEqual(confirmedAudits)
        const event = { snapshotLineId: partLine.snapshotLineId, confirmedAt: archived[0].confirmed_at.toISOString(),
          invalidatedAt: archived[0].invalidated_at.toISOString(), deferredAt: null }
        await checkArchives({ ...incomingBatch, protectedSpecReviews: [event] })
        await noDispatch()
        const keep = await callRegisteredRoute(routes, 'POST',
          '/api/integration/stock-preparation/projects/:projectNo/refresh/holds/:holdId/keep', {
            user, authenticatedTenantId: tenantId, params: { projectNo, holdId: hold.id },
            body: { confirmProjectNo: projectNo, holdFingerprint: hold.fingerprint },
          })
        expect(keep).toMatchObject({ statusCode: 200, body: { data: { kept: true, holdId: hold.id } } })
        const deferred = await client.query<{ created_at: Date }>(`SELECT created_at FROM ${AUDIT_TABLE}
          WHERE tenant_id=$1 AND subject_id=$2 AND mode='continuation_hold_kept'`, [tenantId, hold.id])
        expect(deferred.rows).toHaveLength(1)
        const historicBatch = { ...incomingBatch,
          protectedSpecReviews: [{ ...event, deferredAt: deferred.rows[0].created_at.toISOString() }] }
        const retained = await readIncoming(1)
        expect(retained).toEqual(historicBatch)
        const response = JSON.stringify(retained)
        for (const privateValue of [operator, registrationId, sheetId, part.id, changePlanId, hold.id, proposal.holdIds[0],
          sources[1].occurrence_digest, sources[1].source_content_digest, 'Synthetic note to preserve']) {
          expect(response).not.toContain(privateValue)
        }
        const again = await post('dry-run', {})
        expect(again).toMatchObject({ statusCode: 200, body: { data: { status: 'suspended', dryRunToken: null, canApply: false } } })
        expect(capture).toHaveBeenCalledTimes(2)
        expect(await capture.mock.results[1].value).toMatchObject(sameBatch)
        capture.mockRestore()
        if (scenario === 'completed after replan') {
          // The token minted for the now invalidated plan also remains unusable after keeping its replacement.
          const old = await post('apply', { confirm: { dryRunToken: replan.body.data.dryRunToken } })
          expect(old).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
        }
        const kept = await review('GET', 'holds')
        expect(kept.statusCode).toBe(200)
        expect(kept.body.data.page.holds).toMatchObject([{
          id: hold.id, fingerprint: hold.fingerprint, openedAt: hold.openedAt, status: 'open', previouslyKept: true,
        }])
        expect((await stockRows()).rows).toEqual(protectedRows)
        const audits = await decisions()
        expect(audits).toHaveLength(2)
        expect(audits).toEqual(expect.arrayContaining([...confirmedAudits,
          expect.objectContaining({ mode: 'continuation_hold_kept', subject_id: hold.id })]))
        expect(await invalidation()).toEqual(archived)
        expect(await executions()).toEqual([])
        expect(await lifetimes()).toEqual(both)
        await checkArchives(historicBatch)
        if (scenario === 'completed after replan') {
          const db = new Kysely<unknown>({
            dialect: new PostgresDialect({ pool: new Pool({ connectionString: isolatedDatabase(), ssl: false, max: 1 }) }),
          })
          try {
            await expect(removeProtectedSpecInvalidation(db)).rejects.toMatchObject({
              code: '55000', message: 'STOCK_PREP_PROTECTED_SPEC_INVALIDATIONS_PRESENT',
            })
          } finally { await db.destroy() }
          expect(await invalidation()).toEqual(archived)

          // A reopened hold can explain a later review without ever becoming an authorized
          // source member. Only the original M2 and genuinely new M3 holds own archive links.
          const members = async () => (await query(`SELECT m.hold_id, s.source_batch_id
            FROM integration_stock_prep_selected_source_member m
            JOIN integration_stock_prep_selected_source s USING (registration_id, state_id, source_content_digest, occurrence_digest)
            WHERE m.registration_id=$1 ORDER BY s.source_version`, [registrationId])).rows
          const oldMember = { hold_id: proposal.holdIds[0], source_batch_id: sources[1].source_batch_id }
          expect(await members()).toEqual([oldMember])
          expect(kept.body.data.readReceipt.holds).toEqual({
            [hold.id]: { pageCount: 1, pagesServed: [0], complete: true },
          })
          data.DN_PDM_PartLibraryInfo[1].Spec = 'M3'
          const third = await post('dry-run', {})
          expect(third).toMatchObject({ statusCode: 200, body: { data: { status: 'suspended', dryRunToken: null, canApply: false } } })
          const three = await receipt()
          expect(three).toHaveLength(3)
          expect(three.slice(0, 2)).toEqual(sources)
          const incoming = await readIncoming(2, three)
          expect(incoming).toMatchObject({ snapshotBatchId: three[2].source_batch_id, snapshotVersion: 3 })
          expect(incoming).not.toHaveProperty('protectedSpecReviews')
          const changed = await review('GET', 'holds')
          expect(changed.statusCode).toBe(200)
          expect(changed.body.data.page.holds).toMatchObject([{
            status: 'open', previouslyKept: false, kind: 'content_change',
            contentChanges: [{ recordId: part.id, recordVersion: version + 1, fields: { componentSpec: { before: 'M1', after: 'M3' } } }],
          }])
          const [next] = changed.body.data.page.holds
          expect(next.id).not.toBe(hold.id)
          expect(next.fingerprint).not.toBe(hold.fingerprint)
          // The hint is the only extra field. Keep predecessor details and private archive joins off this page.
          const { reviewAfterDeferral, ...ordinary } = next
          expect(Object.keys(ordinary).sort()).toEqual(Object.keys(hold).sort())
          expect(Object.keys(next.contentChanges[0]).sort()).toEqual(Object.keys(hold.contentChanges[0]).sort())
          const response = JSON.stringify(changed.body.data)
          for (const privateValue of [hold.id, changePlanId, sources[1].occurrence_digest, 'Synthetic note to preserve']) {
            expect(response).not.toContain(privateValue)
          }
          expect(await members()).toEqual([oldMember, { hold_id: next.id, source_batch_id: three[2].source_batch_id }])
          const history = await lifetimes()
          expect(history).toHaveLength(3)
          expect(history).toContainEqual(expect.objectContaining({ id: hold.id, status: 'superseded',
            resolution: 'superseded_by_computation', fingerprint: hold.fingerprint }))
          expect(history).toContainEqual(expect.objectContaining({ id: next.id, status: 'open', resolution: null }))
          const latest = await review('GET', 'change-plans/current')
          expect(latest.statusCode).toBe(200)
          const { proposal: fresh } = latest.body.data
          expect(fresh.holdIds).toEqual([next.id])
          expect(latest.body.data.selectedDispatch).toBeUndefined()
          const stale = await review('POST', 'change-plans/confirm', {
            confirmProjectNo: projectNo, holdIds: fresh.holdIds, holdSetFingerprint: fresh.holdSetFingerprint,
            planFingerprint: fresh.planFingerprint, sourceContentDigest: fresh.sourceContentDigest,
            readReceipt: kept.body.data.readReceipt.id, candidates: [],
          })
          expect(stale).toMatchObject({ statusCode: 409, body: { error: {
            code: 'STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE',
          } } })
          expect((await stockRows()).rows).toEqual(protectedRows)
          expect(await lifetimes()).toEqual(history)
          expect(await decisions()).toEqual(audits)
          expect(await invalidation()).toEqual(archived)
          expect(await receipt()).toEqual(three)
          expect(await readIncoming(0)).toEqual(originalBatch)
          expect(await readIncoming(1)).toEqual(historicBatch)
          expect(await readIncoming(2, three)).toEqual(incoming)
          expect(await readLedger()).toEqual({ receipts: [], links: [] })
          await noDispatch()
          await checkReceivedHistoryAccess(project, incomingBatch.snapshotBatchId, historicBatch)
          expect(await decisions()).toEqual(audits)
          expect(await lifetimes()).toEqual(history)
          expect(await invalidation()).toEqual(archived)
          expect(await receipt()).toEqual(three)
          expect((await stockRows()).rows).toEqual(protectedRows)
          expect(reviewAfterDeferral, 'The new M3 hold must show reviewAfterDeferral after the reopened M2 hold was kept').toBe(true)
        }
        return
      }
      const applied = await post('apply', { confirm: { dryRunToken: replan.body.data.dryRunToken } })
      expect(applied.statusCode, JSON.stringify(applied.body.error)).toBe(200)
      expect(applied.body.data.status, JSON.stringify(applied.body.data.counts)).toBe('succeeded')
      const after = (await stockRows()).rows
      expect(after.filter(row => row.id !== part.id)).toEqual(before.filter(row => row.id !== part.id))
      const businessCells = businessCellsFor(fields, part.id)
      expect(businessCells(after)).toEqual({ ...businessCells(before), [fields.componentSpec]: 'M2' })
      expect(after.find(row => row.id === part.id)).toMatchObject({ version: version + 1, data: {
        ...manual, [fields.componentSpec]: 'M2', [fields.rawQuantity]: 2, [fields.totalQuantity]: 2,
        [fields.idempotencyKey]: part.data[fields.idempotencyKey],
      } })
      const written = await review('GET', 'change-plans/current')
      expect(written).toMatchObject({ statusCode: 200, body: { data: { refresh: { status: 'change_pending_review' },
        current: { confirmed: null, written: { id: changePlanId, contentMatchesWrite: true,
          records: [{ recordId: part.id, fields: { componentSpec: { before: 'M1', after: 'M2', current: 'M2' } } }] } },
      } } })
      const tables = continuation.REFRESH_STORE_TABLES
      const appliedPlan = (batchId = incomingBatch.snapshotBatchId, planId = changePlanId) =>
        readAppliedPlan(registrationId, batchId, planId)
      const pending = await appliedPlan()
      expect(pending).toMatchObject({ status: 'written', confirmed_by: operator, reviewed_at: null, execution: 'succeeded' })
      const update = { snapshotLineId: partLine.snapshotLineId, beforeSpecification: 'M1', afterSpecification: 'M2',
        confirmedAt: pending.confirmed_at.toISOString(), writtenAt: pending.written_at.toISOString(), reviewedAt: null }
      await checkArchives({ ...incomingBatch, appliedSpecChanges: [update] })
      await noDispatch()
      const done = await review('POST', 'change-reviews/complete', {
        confirmProjectNo: projectNo, changePlanId, contentDigest: written.body.data.current.written.writtenContentDigest,
        conclusion: 'handled', readReceipt: written.body.data.readReceipt.id,
      })
      expect(done.statusCode, JSON.stringify(done.body.error)).toBe(200)
      expect(done.body.data).toMatchObject({ changePlanId, status: 'reviewed', recordCount: 1 })
      const reviewed = await appliedPlan()
      expect(reviewed).toEqual({ ...pending, status: 'reviewed', reviewed_by: operator, review_conclusion: 'handled',
        reviewed_at: expect.any(Date) })
      const historicBatch = { ...incomingBatch, appliedSpecChanges: [{ ...update, reviewedAt: reviewed.reviewed_at?.toISOString() }] }
      expect((await query(`SELECT id, status, resolution FROM ${tables.hold} WHERE sheet_id=$1`, [sheetId])).rows)
        .toEqual([{ id: proposal.holdIds[0], status: 'resolved', resolution: 'change_plan_confirmed' }])
      expect((await query(`SELECT mode, actor FROM ${AUDIT_TABLE} WHERE tenant_id=$1 AND subject_id=$2
        AND mode IN ('change_plan_confirmed', 'change_review_completed') ORDER BY mode`, [tenantId, changePlanId])).rows).toEqual([
        { mode: 'change_plan_confirmed', actor: operator }, { mode: 'change_review_completed', actor: operator },
      ])
      expect((await stockRows()).rows).toEqual(after)
      await checkArchives(historicBatch)
      await noDispatch()
      if (scenario === 'note') {
        // A valid plan pointer in only one direction must not certify an in-place write.
        const rebind = (from: string, to: string) => query(`UPDATE ${tables.execution}
          SET refresh_binding=jsonb_set(refresh_binding, '{changePlanId}', to_jsonb($3::text))
          WHERE id=$1 AND refresh_binding->>'changePlanId'=$2 RETURNING id`, [pending.execution_id, from, to])
        const other = 'other-' + randomUUID()
        try {
          expect((await rebind(changePlanId, other)).rows).toHaveLength(1)
          expect(await readIncoming(1)).toEqual(incomingBatch)
        } finally { await rebind(other, changePlanId) }
        expect(await readIncoming(1)).toEqual(historicBatch)

        data.DN_PDM_PartLibraryInfo[1].Spec = 'M3'
        const third = await post('dry-run', {})
        expect(third).toMatchObject({ statusCode: 200, body: { data: { status: 'suspended', dryRunToken: null } } })
        const three = await receipt()
        expect(three).toHaveLength(3)
        expect(three.slice(0, 2)).toEqual(sources)
        const fresh = await readIncoming(2, three)
        expect(fresh).toMatchObject({ snapshotBatchId: three[2].source_batch_id, snapshotVersion: 3 })
        expect(fresh).not.toHaveProperty('appliedSpecChanges')
        expect(fresh).not.toHaveProperty('protectedSpecReviews')
        expect((await stockRows()).rows).toEqual(after)
        expect(await readIncoming(1)).toEqual(historicBatch)

        // Write M3 to the very same row. A read of M2 must still describe its own reviewed M1 -> M2 change.
        const latest = await review('GET', 'change-plans/current')
        const holds = await review('GET', 'holds')
        const next = await confirmPlan(latest.body.data.proposal, holds.body.data.readReceipt.id)
        expect(next.statusCode, JSON.stringify(next.body.error)).toBe(201)
        const preview3 = await post('dry-run', {})
        expect(preview3.body.data).toMatchObject({ status: 'ready', dryRunToken: expect.any(String) })
        const applied3 = await post('apply', { confirm: { dryRunToken: preview3.body.data.dryRunToken } })
        expect(applied3).toMatchObject({ statusCode: 200, body: { data: { status: 'succeeded' } } })
        const updated = (await stockRows()).rows
        expect(businessCells(updated)).toEqual({ ...businessCells(after), [fields.componentSpec]: 'M3' })
        expect(updated.filter(row => row.id !== part.id)).toEqual(after.filter(row => row.id !== part.id))
        const last = await appliedPlan(fresh.snapshotBatchId, next.body.data.changePlanId)
        const freshLine = fresh.rows.find((line: { componentCode: string }) => line.componentCode === 'PART')
        expect(await readIncoming(2, three)).toEqual({ ...fresh, appliedSpecChanges: [{
          snapshotLineId: freshLine.snapshotLineId, beforeSpecification: 'M2', afterSpecification: 'M3',
          confirmedAt: last.confirmed_at.toISOString(), writtenAt: last.written_at.toISOString(), reviewedAt: null,
        }] })
        await checkReceivedHistoryAccess(project, incomingBatch.snapshotBatchId, historicBatch)
        expect(await readIncoming(0)).toEqual(originalBatch)
        expect(await readIncoming(1)).toEqual(historicBatch)
        expect(await appliedPlan()).toEqual(reviewed)
        expect(await receipt()).toEqual(three)
        expect((await stockRows()).rows).toEqual(updated)
        expect(await readLedger()).toEqual({ receipts: [], links: [] })
        await noDispatch()
      }
    } finally { vi.unstubAllEnvs() }
  })

  it('allows a name-only change on a completed row when the specification is unchanged', async () => {
    try {
      const project = await firstRegisteredPull(1)
      const { projectNo, sheetId, registrationId, operator, data, fieldIdMap: fields, landed, stockRows,
        readLedger, review, post, receipt, readBatch } = project
      const { received } = standaloneReview(project)
      const part = landed.find(row => row.data[fields.componentCode] === 'PART')
      if (!part) throw new Error('Missing original part')
      const manual = { [fields.procurementDone]: true, [fields.warehouseDone]: true }
      await transaction(() => patchRecord({ query, sheetId, recordId: part.id, expectedVersion: part.version, changes: manual }))
      const before = (await stockRows()).rows
      const beforeName = 'Synthetic-part'
      const afterName = 'Revised-synthetic-part'
      data.DN_PDM_PartLibraryInfo[1].IdentityName = afterName
      expect((await post('dry-run', {})).body.data.status).toBe('suspended')
      const sources = await receipt()
      expect(sources).toHaveLength(2)
      const batchId = sources[1].source_batch_id
      const original = await received(sources[0].source_batch_id)
      const incoming = await received(batchId)
      expect(original).not.toHaveProperty('appliedNameChanges')
      expect(incoming).not.toHaveProperty('appliedNameChanges')
      const line = (batch: typeof incoming) => batch.rows.find((item: { componentCode: string }) => item.componentCode === 'PART')
      expect(line(original)).toMatchObject({ componentName: beforeName, specification: 'M1', receivedQuantity: 2 })
      expect(line(incoming)).toMatchObject({ componentName: afterName, specification: 'M1', receivedQuantity: 2,
        snapshotLineId: expect.any(String) })
      const checkHistory = async (expected: object) => {
        expect(await received(sources[0].source_batch_id)).toEqual(original)
        expect(await received(batchId)).toEqual(expected)
        const history = await readBatch(batchId, 'dispatch-history')
        expect(history.statusCode).toBe(200)
        expect(history.body.data).toEqual({ snapshotBatchId: batchId, snapshotVersion: 2, dispatchedCount: 0, rows: [] })
        expect(await receipt()).toEqual(sources)
        expect(await readLedger()).toEqual({ receipts: [], links: [] })
      }
      const page = await review('GET', 'change-plans/current')
      expect(page.statusCode).toBe(200)
      const { proposal } = page.body.data
      expect(proposal.holdIds).toHaveLength(1)
      expect(Object.keys(proposal.records[0].fields)).toEqual(['componentName'])
      const read = await review('GET', 'holds')
      expect(read.statusCode).toBe(200)
      const confirmed = await review('POST', 'change-plans/confirm', {
        confirmProjectNo: projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
        planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest,
        readReceipt: read.body.data.readReceipt.id, candidates: [],
      })
      expect(confirmed.statusCode, JSON.stringify(confirmed.body.error)).toBe(201)
      await expectEmptyQuantityReview(project)
      const replan = await post('dry-run', {})
      expect(replan.body.data).toMatchObject({ status: 'ready', dryRunToken: expect.any(String) })
      await checkHistory(incoming)
      expect((await stockRows()).rows).toEqual(before)
      const applied = await post('apply', { confirm: { dryRunToken: replan.body.data.dryRunToken } })
      expect(applied).toMatchObject({ statusCode: 200, body: { data: { status: 'succeeded' } } })
      const rows = (await stockRows()).rows
      expect(rows.filter(row => row.id !== part.id)).toEqual(landed.filter(row => row.id !== part.id))
      expect(rows.find(row => row.id === part.id)).toMatchObject({ version: part.version + 2, data: {
        ...manual, [fields.componentName]: afterName, [fields.componentSpec]: 'M1', [fields.totalQuantity]: 2, [fields.rawQuantity]: 2,
      } })
      const businessCells = businessCellsFor(fields, part.id)
      expect(businessCells(rows)).toEqual({ ...businessCells(before), [fields.componentName]: afterName })
      const { changePlanId } = confirmed.body.data
      const pending = await readAppliedPlan(registrationId, batchId, changePlanId)
      expect(pending).toMatchObject({ status: 'written', confirmed_by: operator, reviewed_at: null, execution: 'succeeded' })
      await expectEmptyQuantityReview(project)
      const update = { snapshotLineId: line(incoming).snapshotLineId, beforeName, afterName,
        confirmedAt: pending.confirmed_at.toISOString(), writtenAt: pending.written_at.toISOString(), reviewedAt: null }
      await checkHistory({ ...incoming, appliedNameChanges: [update] })
      const written = await review('GET', 'change-plans/current')
      expect(written).toMatchObject({ statusCode: 200, body: { data: { refresh: { status: 'change_pending_review' },
        current: { written: { id: changePlanId, contentMatchesWrite: true } },
      } } })
      const done = await review('POST', 'change-reviews/complete', {
        confirmProjectNo: projectNo, changePlanId, contentDigest: written.body.data.current.written.writtenContentDigest,
        conclusion: 'handled', readReceipt: written.body.data.readReceipt.id,
      })
      expect(done).toMatchObject({ statusCode: 200, body: { data: { changePlanId, status: 'reviewed', recordCount: 1 } } })
      const reviewed = await readAppliedPlan(registrationId, batchId, changePlanId)
      expect(reviewed).toEqual({ ...pending, status: 'reviewed', reviewed_by: operator, review_conclusion: 'handled',
        reviewed_at: expect.any(Date) })
      const historic = { ...incoming, appliedNameChanges: [{ ...update, reviewedAt: reviewed.reviewed_at?.toISOString() }] }
      await checkHistory(historic)
      await checkReceivedHistoryAccess(project, batchId, historic)
      expect((await stockRows()).rows).toEqual(rows)
    } finally { vi.unstubAllEnvs() }
  })

  it.each(['after confirmation', 'after replan'])('archives a paired name and model write, then protects both fields on completion %s', async timing => {
    try {
      const project = await firstRegisteredPull(1)
      const { projectNo, sheetId, registrationId, operator, data, fieldIdMap: fields, landed, stockRows,
        readLedger, review, post, receipt, readBatch } = project
      const { received } = standaloneReview(project)
      const part = landed.find(row => row.data[fields.componentCode] === 'PART')
      if (!part) throw new Error('Missing original part')
      const original = await received(project.captured[0].source_batch_id)
      expect(original).not.toHaveProperty('appliedNameChanges')
      expect(original).not.toHaveProperty('appliedSpecChanges')
      const beforeName = 'Synthetic-part'
      const afterName = 'Synthetic-revised-part'
      const confirm = async (name: string, specification: string, version: 2 | 3) => {
        data.DN_PDM_PartLibraryInfo[1].IdentityName = name
        data.DN_PDM_PartLibraryInfo[1].Spec = specification
        expect(await post('dry-run', {})).toMatchObject({ statusCode: 200, body: { data: {
          status: 'suspended', dryRunToken: null, refreshHold: { held: true, holdCount: 1 },
        } } })
        const sources = await receipt()
        expect(sources).toHaveLength(version)
        const batchId = sources[version - 1].source_batch_id
        const incoming = await received(batchId)
        const line = incoming.rows.find((row: { componentCode: string }) => row.componentCode === 'PART')
        expect(line).toMatchObject({ snapshotLineId: expect.any(String), componentName: name, specification, receivedQuantity: 2 })
        expect(incoming).not.toHaveProperty('appliedSpecChanges')
        expect(incoming).not.toHaveProperty('appliedNameChanges')
        const page = await review('GET', 'change-plans/current')
        expect(page.statusCode).toBe(200)
        const { proposal } = page.body.data
        expect(proposal.holdIds).toHaveLength(1)
        expect(proposal.records).toMatchObject([{ recordId: part.id, fields: {
          componentName: { after: name }, componentSpec: { after: specification },
        } }])
        expect(Object.keys(proposal.records[0].fields).sort()).toEqual(['componentName', 'componentSpec'])
        const read = await review('GET', 'holds')
        expect(read.statusCode).toBe(200)
        const confirmed = await review('POST', 'change-plans/confirm', {
          confirmProjectNo: projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
          planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest,
          readReceipt: read.body.data.readReceipt.id, candidates: [],
        })
        expect(confirmed).toMatchObject({ statusCode: 201, body: { data: {
          state: 'confirmed_pending_execution', recordCount: 1, holdCount: 1, continuationIds: [],
        } } })
        expect(await received(batchId)).toEqual(incoming)
        return { batchId, incoming, snapshotLineId: line.snapshotLineId, changePlanId: confirmed.body.data.changePlanId,
          holdId: proposal.holdIds[0], sources }
      }
      const ready = async () => {
        const result = await post('dry-run', {})
        expect(result).toMatchObject({ statusCode: 200, body: { data: { status: 'ready', dryRunToken: expect.any(String) } } })
        return result.body.data.dryRunToken
      }
      const second = await confirm(afterName, 'M2', 2)
      const { batchId, changePlanId, snapshotLineId } = second
      const dryRunToken = await ready()
      expect((await stockRows()).rows).toEqual(landed)
      const applied = await post('apply', { confirm: { dryRunToken } })
      expect(applied).toMatchObject({ statusCode: 200, body: { data: { status: 'succeeded' } } })
      const rows = (await stockRows()).rows
      const cells = businessCellsFor(fields, part.id)
      expect(cells(rows)).toEqual({ ...cells(landed), [fields.componentName]: afterName, [fields.componentSpec]: 'M2' })
      expect(rows.filter(row => row.id !== part.id)).toEqual(landed.filter(row => row.id !== part.id))
      expect(rows.find(row => row.id === part.id)).toMatchObject({ version: part.version + 1,
        data: { [fields.rawQuantity]: 2, [fields.totalQuantity]: 2 } })
      const pending = await readAppliedPlan(registrationId, batchId, changePlanId)
      expect(pending).toMatchObject({ status: 'written', confirmed_by: operator, reviewed_at: null, execution: 'succeeded' })
      const journal = await query(`SELECT h.detail->>'reason' AS reason, j.fieldsets, j.entry_count,
        j.entries->0->>'r' AS record_id, j.entries->0->>'d' AS operation
        FROM integration_stock_prep_refresh_execution_intent j
        JOIN integration_stock_prep_change_plan p ON p.execution_id=j.execution_id
        JOIN integration_stock_prep_refresh_hold h ON h.id=p.hold_ids->>0 WHERE p.id=$1`, [changePlanId])
      expect(journal.rows).toEqual([{ reason: 'component_identity_conflict', fieldsets: [['componentName', 'componentSpec']],
        entry_count: 1, record_id: part.id, operation: 'u' }])
      const history = (reviewedAt: string | null) => {
        const event = { snapshotLineId, confirmedAt: pending.confirmed_at.toISOString(), writtenAt: pending.written_at.toISOString(), reviewedAt }
        return { ...second.incoming, appliedNameChanges: [{ ...event, beforeName, afterName }],
          appliedSpecChanges: [{ ...event, beforeSpecification: 'M1', afterSpecification: 'M2' }] }
      }
      expect(await received(batchId)).toEqual(history(null))
      const written = await review('GET', 'change-plans/current')
      expect(written).toMatchObject({ statusCode: 200, body: { data: { current: { written: { id: changePlanId, contentMatchesWrite: true } } } } })
      const done = await review('POST', 'change-reviews/complete', {
        confirmProjectNo: projectNo, changePlanId, contentDigest: written.body.data.current.written.writtenContentDigest,
        conclusion: 'handled', readReceipt: written.body.data.readReceipt.id,
      })
      expect(done).toMatchObject({ statusCode: 200, body: { data: { changePlanId, status: 'reviewed', recordCount: 1 } } })
      const reviewed = await readAppliedPlan(registrationId, batchId, changePlanId)
      expect(reviewed).toEqual({ ...pending, status: 'reviewed', reviewed_by: operator, review_conclusion: 'handled',
        reviewed_at: expect.any(Date) })
      if (!reviewed.reviewed_at) throw new Error('Missing paired review timestamp')
      const historic = history(reviewed.reviewed_at.toISOString())
      expect(await received(batchId)).toEqual(historic)
      expect(await receipt()).toEqual(second.sources)
      expect((await stockRows()).rows).toEqual(rows)

      // A completion observed after confirmation protects the whole pair before another write can start.
      const third = await confirm('Synthetic-third-part', 'M3', 3)
      const afterReplan = timing === 'after replan'
      const token = afterReplan ? await ready() : null
      const completion = afterReplan ? fields.warehouseDone : fields.procurementDone
      await transaction(() => patchRecord({ query, sheetId, recordId: part.id, expectedVersion: part.version + 1,
        changes: { [completion]: true } }))
      const completed = (await stockRows()).rows
      expect(cells(completed)).toEqual({ ...cells(rows), [completion]: true })
      if (afterReplan) {
        expect(await post('apply', { confirm: { dryRunToken: token } })).toMatchObject({
          statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE',
            details: { reason: 'protected_spec_change', partial: false } } },
        })
        expect((await stockRows()).rows).toEqual(completed)
      }
      const capture = vi.spyOn(project.selectedDispatch, 'capture')
      const preview = await post('dry-run', {})
      expect(preview.statusCode).toBe(200)
      expect(preview.body.data.status).toBe('suspended')
      expect(preview.body.data).toMatchObject({ dryRunToken: null, canApply: false, refreshHold: { held: true, holdCount: 1 } })
      if (!afterReplan) expect(preview.body.data.refreshHold.reopenedReason).toBe('protected_spec_change')
      expect(capture).toHaveBeenCalledTimes(1)
      expect(await capture.mock.results[0].value).toMatchObject({ snapshotBatch: { snapshotBatchId: third.batchId, snapshotVersion: 3 } })
      capture.mockRestore()
      const { changePlan, execution, hold } = continuation.REFRESH_STORE_TABLES
      const invalidation = await client.query<{ confirmed_at: Date; invalidated_at: Date; plan_tx: string; audit_tx: string }>(
        `SELECT p.status, p.confirmed_at, p.invalidated_at, p.invalidated_reason, p.execution_id, p.written_at, p.reviewed_at,
            p.xmin::text AS plan_tx, a.xmin::text AS audit_tx, a.detail
          FROM ${changePlan} p JOIN ${AUDIT_TABLE} a ON a.subject_id=p.id AND a.tenant_id=p.tenant_id
            AND a.mode='change_plan_invalidated'
          WHERE p.id=$1 AND p.sheet_id=$2`, [third.changePlanId, sheetId])
      expect(invalidation.rows).toMatchObject([{ status: 'invalidated', invalidated_reason: 'protected_spec_change',
        execution_id: null, written_at: null, reviewed_at: null, invalidated_at: expect.any(Date),
        detail: { operation: 'change_plan_invalidated', reason: 'protected_spec_change', recordCount: 1 } }])
      const [invalid] = invalidation.rows
      expect(invalid.plan_tx).toBe(invalid.audit_tx)
      expect((await query(`SELECT id FROM ${execution} WHERE sheet_id=$1 AND refresh_binding->>'changePlanId'=$2`,
        [sheetId, third.changePlanId])).rows).toEqual([])
      const opened = await review('GET', 'holds')
      expect(opened.statusCode).toBe(200)
      expect(opened.body.data.page.holds).toMatchObject([{ status: 'open', kind: 'content_change', previouslyKept: false,
        contentChanges: [{ recordId: part.id, recordVersion: part.version + 2, fields: {
          componentName: { before: afterName, after: 'Synthetic-third-part' }, componentSpec: { before: 'M2', after: 'M3' },
        } }] }])
      const [reopened] = opened.body.data.page.holds
      expect(reopened.id).not.toBe(third.holdId)
      expect(Object.keys(reopened.contentChanges[0].fields).sort()).toEqual(['componentName', 'componentSpec'])
      const current = await review('GET', 'change-plans/current')
      expect(current).toMatchObject({ statusCode: 200, body: { data: {
        current: { confirmed: null, written: null }, refresh: { status: 'pending_confirmation' },
        proposal: { holdIds: [reopened.id], sourceContentDigest: third.sources[2].source_content_digest, records: [{ recordId: part.id }] },
      } } })
      expect((await query(`SELECT h.id, h.opened_at, o.id AS original_id FROM ${hold} h
        JOIN ${hold} o ON o.sheet_id=h.sheet_id AND o.fingerprint=h.fingerprint AND o.resolution='change_plan_confirmed'
        WHERE h.sheet_id=$1 AND h.status='open'`, [sheetId])).rows).toEqual([
        { id: reopened.id, opened_at: invalid.invalidated_at, original_id: third.holdId },
      ])
      const event = { snapshotLineId: third.snapshotLineId, confirmedAt: invalid.confirmed_at.toISOString(),
        invalidatedAt: invalid.invalidated_at.toISOString() }
      const protectedHistory = (deferredAt: string | null) =>
        ({ ...third.incoming, protectedSpecReviews: [{ ...event, deferredAt }] })
      expect(await received(third.batchId)).toEqual(protectedHistory(null))
      expect(await receipt()).toEqual(third.sources)
      const memberships = async () => (await query(`SELECT m.hold_id, s.source_batch_id
        FROM integration_stock_prep_selected_source_member m JOIN integration_stock_prep_selected_source s
          USING (registration_id, state_id, source_content_digest, occurrence_digest)
        WHERE m.registration_id=$1 ORDER BY s.source_version`, [registrationId])).rows
      const members = [second, third].map(item => ({ hold_id: item.holdId, source_batch_id: item.batchId }))
      expect(await memberships()).toEqual(members)
      if (afterReplan) {
        const { keep, audits } = standaloneReview(project)
        expect(await keep(reopened.id, reopened.fingerprint)).toMatchObject({
          statusCode: 200, body: { data: { kept: true, holdId: reopened.id } },
        })
        const kept = await audits()
        expect(kept).toMatchObject([{ subject_id: reopened.id }])
        const deferred = protectedHistory(kept[0].created_at.toISOString())
        expect(await received(third.batchId)).toEqual(deferred)
        data.DN_PDM_PartLibraryInfo[1].IdentityName = 'Synthetic-fourth-part'
        data.DN_PDM_PartLibraryInfo[1].Spec = 'M4'
        expect(await post('dry-run', {})).toMatchObject({ statusCode: 200, body: { data: {
          status: 'suspended', dryRunToken: null, canApply: false, refreshHold: { held: true, holdCount: 1 },
        } } })
        const changed = await review('GET', 'holds')
        expect(changed.statusCode).toBe(200)
        expect(changed.body.data.page.holds).toMatchObject([{
          status: 'open', kind: 'content_change', previouslyKept: false, reviewAfterDeferral: true,
          contentChanges: [{ recordId: part.id, recordVersion: part.version + 2, fields: {
            componentName: { before: afterName, after: 'Synthetic-fourth-part' }, componentSpec: { before: 'M2', after: 'M4' },
          } }],
        }])
        const [next] = changed.body.data.page.holds
        expect(next.id).not.toBe(reopened.id)
        const four = await receipt()
        expect(four).toHaveLength(4)
        expect(four.slice(0, 3)).toEqual(third.sources)
        expect(await memberships()).toEqual([...members, { hold_id: next.id, source_batch_id: four[3].source_batch_id }])
        const nextBatch = await received(four[3].source_batch_id)
        expect(nextBatch).not.toHaveProperty('protectedSpecReviews')
        expect(nextBatch).not.toHaveProperty('appliedSpecChanges')
        expect(nextBatch).not.toHaveProperty('appliedNameChanges')
        expect(await received(third.batchId)).toEqual(deferred)
      }
      expect((await query('SELECT id FROM stock_prep_row_handoffs WHERE sheet_id=$1', [sheetId])).rows).toEqual([])
      expect((await stockRows()).rows).toEqual(completed)
      expect(await readAppliedPlan(registrationId, batchId, changePlanId)).toEqual(reviewed)
      expect(await received(project.captured[0].source_batch_id)).toEqual(original)
      expect(await received(batchId)).toEqual(historic)
      expect(await readLedger()).toEqual({ receipts: [], links: [] })
      for (const source of await receipt()) {
        const response = await readBatch(source.source_batch_id, 'dispatch-history')
        expect(response.statusCode).toBe(200)
        expect(response.body.data).toEqual({ snapshotBatchId: source.source_batch_id, snapshotVersion: Number(source.source_version),
          dispatchedCount: 0, rows: [] })
      }
    } finally { vi.unstubAllEnvs() }
  })

  async function confirmTwoSpecChanges(project: Awaited<ReturnType<typeof firstRegisteredPull>>) {
    const { projectNo, data, review, post, receipt } = project
    const { received } = standaloneReview(project)
    data.DN_PDM_PartLibraryInfo[1].Spec = 'M2'
    data.DN_PDM_PartLibraryInfo[2].Spec = 'M3'
    expect(await post('dry-run', {})).toMatchObject({ statusCode: 200, body: { data: {
      status: 'suspended', dryRunToken: null, refreshHold: { held: true, holdCount: 2 },
    } } })
    const sources = await receipt()
    expect(sources).toHaveLength(2)
    const [first, second] = sources
    const original = await received(first.source_batch_id)
    const incoming = await received(second.source_batch_id)
    expect(incoming.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ componentCode: 'PART', specification: 'M2', receivedQuantity: 2 }),
      expect.objectContaining({ componentCode: 'OTHER', specification: 'M3', receivedQuantity: 2 }),
    ]))
    expect(incoming).not.toHaveProperty('appliedSpecChanges')
    const current = await review('GET', 'change-plans/current')
    const { proposal } = current.body.data
    expect(proposal.holdIds).toHaveLength(2)
    const holds = await review('GET', 'holds')
    const confirmed = await review('POST', 'change-plans/confirm', {
      confirmProjectNo: projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
      planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest,
      readReceipt: holds.body.data.readReceipt.id, candidates: [],
    })
    expect(confirmed).toMatchObject({ statusCode: 201, body: { data: {
      state: 'confirmed_pending_execution', recordCount: 2, holdCount: 2, continuationIds: [],
    } } })
    expect(await received(second.source_batch_id)).toEqual(incoming)
    return { sources, original, incoming, changePlanId: confirmed.body.data.changePlanId, holdIds: proposal.holdIds as string[] }
  }

  async function completeOneConfirmedSpec(afterPreview: boolean) {
    const project = await firstRegisteredPull(2)
    const { sheetId, fieldIdMap: fields, landed, stockRows, post, readLedger } = project
    const confirmed = await confirmTwoSpecChanges(project)
    const { execution } = continuation.REFRESH_STORE_TABLES
    const executions = async () => (await query(`SELECT id FROM ${execution} WHERE sheet_id=$1 ORDER BY id`, [sheetId])).rows
    const before = await executions()
    const preview = afterPreview ? await post('dry-run', {}) : null
    if (preview) expect(preview).toMatchObject({ statusCode: 200, body: { data: { status: 'ready', dryRunToken: expect.any(String) } } })
    const part = landed.find(row => row.data[fields.componentCode] === 'OTHER')!
    const completion = preview ? fields.warehouseDone : fields.procurementDone
    await transaction(() => patchRecord({ query, sheetId, recordId: part.id, expectedVersion: part.version,
      changes: { [completion]: true } }))
    const completed = (await stockRows()).rows
    expect(completed).toEqual(landed.map(row => row === part
      ? { ...row, version: row.version + 1, data: { ...row.data, [completion]: true } } : row))
    const checkNoWrites = async () => {
      expect((await stockRows()).rows).toEqual(completed)
      expect(await executions()).toEqual(before)
      expect(await readLedger()).toEqual({ receipts: [], links: [] })
    }
    return { project, ...confirmed, completed, checkNoWrites, token: preview?.body.data.dryRunToken }
  }

  it.each(['before preview', 'before apply'])('reopens both confirmed specification changes when one row completes %s', async timing => {
    try {
      const { project, sources, original, incoming, changePlanId, holdIds, completed, token, checkNoWrites } =
        await completeOneConfirmedSpec(timing === 'before apply')
      const { sheetId, registrationId, fieldIdMap: fields, post, receipt, review, readBatch, selectedDispatch } = project
      const { received, keep, audits } = standaloneReview(project)
      const [first, second] = sources
      const { changePlan, hold } = continuation.REFRESH_STORE_TABLES
      const reason = 'protected_spec_change'
      if (token) {
        // Apply recomputes the pair and invalidates the confirmation before either write.
        expect(await post('apply', { confirm: { dryRunToken: token } })).toMatchObject({
          statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE', details: { reason, partial: false } } },
        })
        await checkNoWrites()
      }
      const capture = vi.spyOn(selectedDispatch, 'capture')
      const preview = await post('dry-run', {})
      expect(preview).toMatchObject({ statusCode: 200, body: { data: {
        status: 'suspended', dryRunToken: null, canApply: false,
        refreshHold: { held: true, holdCount: 2 },
      } } })
      if (!token) expect(preview.body.data.refreshHold.reopenedReason).toBe(reason)
      const sameBatch = { snapshotBatch: { snapshotBatchId: second.source_batch_id, snapshotVersion: 2 } }
      expect(capture).toHaveBeenCalledTimes(1)
      expect(await capture.mock.results[0].value).toMatchObject(sameBatch)
      const invalidation = await client.query<{ confirmed_at: Date; invalidated_at: Date; tx: string }>(
        `SELECT p.id, p.status, p.hold_ids, p.confirmed_at, p.invalidated_at, p.invalidated_reason, p.execution_id,
            p.written_at, p.reviewed_at, p.xmin::text AS tx, a.detail
          FROM ${changePlan} p JOIN ${AUDIT_TABLE} a ON a.tenant_id=p.tenant_id AND a.subject_id=p.id
            AND a.mode='change_plan_invalidated' AND a.xmin=p.xmin WHERE p.sheet_id=$1`, [sheetId])
      expect(invalidation.rows).toMatchObject([{ id: changePlanId, hold_ids: holdIds, status: 'invalidated',
        invalidated_reason: reason, invalidated_at: expect.any(Date), execution_id: null, written_at: null, reviewed_at: null,
        detail: { operation: 'change_plan_invalidated', reason, recordCount: 2 } }])
      const [invalid] = invalidation.rows
      const opened = await review('GET', 'holds')
      expect(opened.statusCode).toBe(200)
      const replacements: { id: string; fingerprint: string; contentChanges: { recordId: string }[] }[] = opened.body.data.page.holds
      expect(replacements).toHaveLength(2)
      const replacementIds = replacements.map(h => h.id).sort()
      const targets = new Map([['PART', 'M2'], ['OTHER', 'M3']])
      for (const [code, after] of targets) {
        const row = completed.find(item => item.data[fields.componentCode] === code)!
        expect(replacements).toContainEqual(expect.objectContaining({ status: 'open', kind: 'content_change', previouslyKept: false,
          contentChanges: [expect.objectContaining({ recordId: row.id, recordVersion: row.version,
            fields: { componentSpec: { before: 'M1', after } } })],
        }))
      }
      expect(await review('GET', 'change-plans/current')).toMatchObject({ statusCode: 200, body: { data: {
        current: { confirmed: null, written: null }, refresh: { status: 'pending_confirmation' },
        proposal: { holdIds: replacementIds, sourceContentDigest: second.source_content_digest },
      } } })
      // Each replacement opens with the invalidation. Only the resolved original owns the intake pointer.
      const linked = await client.query<{ id: string; original_id: string; tx: string; opened_at: Date }>(
        `SELECT h.id, h.xmin::text AS tx, h.opened_at, o.id AS original_id FROM ${hold} h
          JOIN ${hold} o ON o.sheet_id=h.sheet_id AND o.fingerprint=h.fingerprint
            AND o.status='resolved' AND o.resolution='change_plan_confirmed'
          WHERE h.sheet_id=$1 AND h.status='open'`, [sheetId])
      expect(linked.rows.map(row => row.original_id).sort()).toEqual(holdIds)
      expect(linked.rows.map(row => row.id).sort()).toEqual(replacementIds)
      for (const row of linked.rows) {
        expect(row.opened_at).toEqual(invalid.invalidated_at)
        // A later preview refreshes last_seen_at, changing xmin after apply.
        if (!token) expect(row.tx).toBe(invalid.tx)
      }
      const history = async (keptAt: string | null) => {
        const reviews = incoming.rows.filter((row: { componentCode: string }) => targets.has(row.componentCode))
          .map((row: { componentCode: string; snapshotLineId: string }) => ({
            snapshotLineId: row.snapshotLineId, confirmedAt: invalid.confirmed_at.toISOString(),
            invalidatedAt: invalid.invalidated_at.toISOString(), planRecordCount: 2,
            deferredAt: row.componentCode === 'OTHER' ? keptAt : null,
          }))
        expect(reviews).toHaveLength(2)
        const page = await received(second.source_batch_id)
        expect(page).toEqual({ ...incoming, protectedSpecReviews: expect.arrayContaining(reviews) })
        expect(page.protectedSpecReviews).toHaveLength(2)
      }
      const memberships = async () => (await query(`SELECT m.hold_id, s.source_batch_id
        FROM integration_stock_prep_selected_source_member m
        JOIN integration_stock_prep_selected_source s USING (registration_id, state_id, source_content_digest, occurrence_digest)
        WHERE m.registration_id=$1 ORDER BY s.source_version, m.hold_id`, [registrationId])).rows
      const originals = holdIds.map(hold_id => ({ hold_id, source_batch_id: second.source_batch_id }))
      await history(null)
      expect(await memberships()).toEqual(originals)
      expect(await receipt()).toEqual(sources)
      if (token) {
        const other = completed.find(row => row.data[fields.componentCode] === 'OTHER')!
        const kept = replacements.find(h => h.contentChanges[0].recordId === other.id)!
        const sibling = replacements.find(h => h.id !== kept.id)!
        expect(await keep(kept.id, kept.fingerprint)).toMatchObject({
          statusCode: 200, body: { data: { kept: true, holdId: kept.id } },
        })
        const events = await audits()
        expect(events).toMatchObject([{ subject_id: kept.id }])
        const deferredAt = events[0].created_at.toISOString()
        const suspended = { statusCode: 200, body: { data: {
          status: 'suspended', dryRunToken: null, canApply: false, refreshHold: { held: true, holdCount: 2 },
        } } }
        expect(await post('dry-run', {})).toMatchObject(suspended)
        expect(capture).toHaveBeenCalledTimes(2)
        expect(await capture.mock.results[1].value).toMatchObject(sameBatch)
        await history(deferredAt)
        expect(await memberships()).toEqual(originals)
        expect(await receipt()).toEqual(sources)

        // Only the deferred row changes in batch 3. Its sibling stays open under its original replacement ID.
        project.data.DN_PDM_PartLibraryInfo[2].Spec = 'M4'
        expect(await post('dry-run', {})).toMatchObject(suspended)
        const three = await receipt()
        expect(three).toHaveLength(3)
        expect(three.slice(0, 2)).toEqual(sources)
        const batch = { snapshotBatchId: three[2].source_batch_id, snapshotVersion: 3 }
        expect(capture).toHaveBeenCalledTimes(3)
        expect(await capture.mock.results[2].value).toMatchObject({ snapshotBatch: batch })
        const latest = await received(batch.snapshotBatchId)
        expect(latest).toMatchObject(batch)
        expect(latest.rows).toEqual(expect.arrayContaining([
          expect.objectContaining({ componentCode: 'PART', specification: 'M2', receivedQuantity: 2 }),
          expect.objectContaining({ componentCode: 'OTHER', specification: 'M4', receivedQuantity: 2 }),
        ]))
        for (const key of ['protectedSpecReviews', 'appliedSpecChanges', 'standaloneDeferrals']) {
          expect(latest).not.toHaveProperty(key)
        }
        const changed = await review('GET', 'holds')
        expect(changed.statusCode).toBe(200)
        const current: typeof replacements = changed.body.data.page.holds
        expect(current).toHaveLength(2)
        const unchanged = current.find(h => h.id === sibling.id)!
        expect(unchanged).toMatchObject({ status: 'open', previouslyKept: false,
          fingerprint: sibling.fingerprint, contentChanges: sibling.contentChanges })
        expect(unchanged).not.toHaveProperty('reviewAfterDeferral')
        const next = current.find(h => h.contentChanges[0].recordId === other.id)!
        expect([...holdIds, ...replacementIds]).not.toContain(next.id)
        expect(next.fingerprint).not.toBe(kept.fingerprint)
        expect(next).toMatchObject({ status: 'open', previouslyKept: false,
          contentChanges: [{ recordId: other.id, recordVersion: other.version, fields: { componentSpec: { before: 'M1', after: 'M4' } } }],
        })
        const currentIds = [sibling.id, next.id].sort()
        expect(await memberships()).toEqual([...originals, ...currentIds.map(hold_id => ({ hold_id, source_batch_id: batch.snapshotBatchId }))])
        expect(await review('GET', 'change-plans/current')).toMatchObject({ statusCode: 200, body: { data: {
          current: { confirmed: null, written: null }, refresh: { status: 'pending_confirmation' },
          proposal: { holdIds: currentIds, sourceContentDigest: three[2].source_content_digest },
        } } })
        expect(await readBatch(batch.snapshotBatchId, 'dispatch-history')).toMatchObject({
          statusCode: 200, body: { data: { ...batch, dispatchedCount: 0, rows: [] } },
        })
        expect(await audits()).toEqual(events)
        await history(deferredAt)
        expect(next).toHaveProperty('reviewAfterDeferral', true)

        // A surviving pointer for the deferred row alone cannot prove the original two-row intake.
        const audit = createStockPreparationAuditStore({ db: project.db })
        const { action } = capture.mock.calls[2][0] as { action: object }
        const scope = { tenantId: project.tenantId, projectNo: project.projectNo, sheetId, registrationId, holdIds: currentIds, action }
        const originalSibling = linked.rows.find(row => row.id === sibling.id)!.original_id
        await client.query('BEGIN')
        try {
          const removed = await client.query(`DELETE FROM integration_stock_prep_selected_source_member
            WHERE registration_id=$1 AND hold_id=$2 AND occurrence_digest=$3`, [registrationId, originalSibling, second.occurrence_digest])
          expect(removed.rowCount).toBe(1)
          expect(await audit.listReviewAfterDeferralIds(scope)).toEqual([])
        } finally { await client.query('ROLLBACK') }
        expect(await audit.listReviewAfterDeferralIds(scope)).toEqual([next.id])
        expect(await receipt()).toEqual(three)
      }
      capture.mockRestore()
      expect(await received(first.source_batch_id)).toEqual(original)
      expect(await readBatch(second.source_batch_id, 'dispatch-history')).toMatchObject({
        statusCode: 200, body: { data: { snapshotVersion: 2, dispatchedCount: 0, rows: [] } },
      })
      await checkNoWrites()
    } finally { vi.unstubAllEnvs() }
  })

  it.each(['missing sibling member', 'invalid payload digest'])('keeps the two-row confirmation with a damaged archive (%s)', async damage => {
    try {
      const { project, sources, changePlanId, holdIds, checkNoWrites } = await completeOneConfirmedSpec(false)
      const { sheetId, registrationId, post, receipt, fieldIdMap: fields, landed, selectedDispatch } = project
      const { changePlan, hold } = continuation.REFRESH_STORE_TABLES
      const sibling = landed.find(row => row.data[fields.componentCode] === 'PART')!
      const damaged = damage === 'missing sibling member'
        ? await client.query(`DELETE FROM integration_stock_prep_selected_source_member m USING ${hold} h
            WHERE m.registration_id=$1 AND m.hold_id=h.id AND h.sheet_id=$2 AND h.detail->>'recordId'=$3`,
          [registrationId, sheetId, sibling.id])
        : await client.query(`UPDATE integration_stock_prep_selected_source SET payload_digest=repeat('0',64)
            WHERE registration_id=$1 AND source_batch_id=$2`, [registrationId, sources[1].source_batch_id])
      expect(damaged.rowCount).toBe(1)
      const before = await receipt()
      const capture = vi.spyOn(selectedDispatch, 'capture')
      const blocked = await post('dry-run', {})
      expect(blocked).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED',
        details: { reason: 'protected_spec_change', partial: false } } } })
      expect(blocked.body.data?.dryRunToken).toBeUndefined()
      expect(capture).not.toHaveBeenCalled()
      capture.mockRestore()
      expect((await query(`SELECT id, status, execution_id, written_at, invalidated_reason FROM ${changePlan} WHERE sheet_id=$1`,
        [sheetId])).rows).toEqual([{ id: changePlanId, status: 'confirmed', execution_id: null, written_at: null, invalidated_reason: null }])
      expect((await query(`SELECT id, status, resolution FROM ${hold} WHERE sheet_id=$1 ORDER BY id`, [sheetId])).rows)
        .toEqual(holdIds.map(id => ({ id, status: 'resolved', resolution: 'change_plan_confirmed' })))
      expect((await query(`SELECT id FROM ${AUDIT_TABLE} WHERE subject_id=$1 AND mode='change_plan_invalidated'`, [changePlanId])).rows)
        .toEqual([])
      expect(await receipt()).toEqual(before)
      await checkNoWrites()
    } finally { vi.unstubAllEnvs() }
  })

  it.each(['first preview', 'retry after archive rollback'])('archives the restored specification and writes only the carried sibling on %s', async timing => {
    try {
      const { project, completed, checkNoWrites, sources, original, incoming, changePlanId: priorId, holdIds } =
        await completeOneConfirmedSpec(false)
      const { projectNo, registrationId, sheetId, operator, fieldIdMap: fields, data, post, review, receipt,
        readBatch, stockRows, readLedger, selectedDispatch } = project
      const { keep, audits, received } = standaloneReview(project)
      const { changePlan, execution } = continuation.REFRESH_STORE_TABLES
      const part = completed.find(row => row.data[fields.componentCode] === 'PART')!
      const other = completed.find(row => row.data[fields.componentCode] === 'OTHER')!
      const [first, second] = sources
      expect(await post('dry-run', {})).toMatchObject({ statusCode: 200, body: { data: {
        status: 'suspended', canApply: false, dryRunToken: null,
        refreshHold: { held: true, holdCount: 2, reopenedReason: 'protected_spec_change' },
      } } })
      const opened = await review('GET', 'holds')
      expect(opened.statusCode).toBe(200)
      const replacements: { id: string; fingerprint: string; contentChanges: { recordId: string }[] }[] = opened.body.data.page.holds
      expect(replacements).toHaveLength(2)
      const kept = replacements.find(h => h.contentChanges[0].recordId === other.id)!
      const sibling = replacements.find(h => h.contentChanges[0].recordId === part.id)!
      expect(await keep(kept.id, kept.fingerprint)).toMatchObject({ statusCode: 200, body: { data: { kept: true, holdId: kept.id } } })
      const events = await audits()
      expect(events).toMatchObject([{ subject_id: kept.id }])
      const protectedBatch = await received(second.source_batch_id)
      const expectedReviews = incoming.rows.filter((row: { componentCode: string }) => ['PART', 'OTHER'].includes(row.componentCode))
        .map((row: { componentCode: string; snapshotLineId: string }) => ({
          snapshotLineId: row.snapshotLineId, planRecordCount: 2, confirmedAt: expect.any(String), invalidatedAt: expect.any(String),
          deferredAt: row.componentCode === 'OTHER' ? events[0].created_at.toISOString() : null,
        }))
      expect(protectedBatch).toEqual({ ...incoming, protectedSpecReviews: expect.arrayContaining(expectedReviews) })
      expect(protectedBatch.protectedSpecReviews).toHaveLength(2)
      expect(await receipt()).toEqual(sources)

      // The new BOM still contains both parts, but its sole open change predates the batch.
      const capture = vi.spyOn(selectedDispatch, 'capture')
      data.DN_PDM_PartLibraryInfo[2].Spec = 'M1'
      let attempted: typeof sources = []
      const failure = 'Synthetic restoration archive failure before commit'
      const expectSuspended = async (receivedArchive: 'available' | 'unavailable') => {
        const result = await post('dry-run', {})
        expect(result).toMatchObject({ statusCode: 200, body: { data: {
          status: 'suspended', canApply: false, dryRunToken: null, receivedArchive, refreshHold: { held: true, holdCount: 1 },
        } } })
        const receipts = receivedArchive === 'available' ? await receipt() : attempted
        const response = JSON.stringify(result.body)
        for (const privateValue of [failure, registrationId, ...receipts.flatMap(row => [row.source_batch_id, row.occurrence_digest])]) {
          expect(response).not.toContain(privateValue)
        }
      }
      if (timing === 'retry after archive rollback') {
        const physical = await physicalVersions(project.projectId)
        // Run the real writer and read its new receipt on the same checkout, then abort before commit.
        project.runArchiveWithin.mockImplementationOnce((trx, scope, operation) =>
          project.host.runArchiveWithin(trx, scope, async api => {
            await operation(api)
            attempted = await receipt()
            throw new Error(failure)
          }))
        await expectSuspended('unavailable')
        expect(attempted.map(row => Number(row.source_version))).toEqual([1, 2, 3])
        expect(attempted.slice(0, 2)).toEqual(sources)
        expect(await physicalVersions(project.projectId)).toEqual(physical)
        expect(await receipt()).toEqual(sources)
        expect(await received(second.source_batch_id)).toEqual(protectedBatch)
        await checkNoWrites()
        capture.mockClear()
      }
      await expectSuspended('available')
      if (timing === 'retry after archive rollback') {
        const committed = await receipt()
        expect(committed.map(row => row.source_batch_id)).toEqual(attempted.map(row => row.source_batch_id))
        expect(committed[2].tx).not.toBe(attempted[2].tx)
        expect(capture).toHaveBeenCalledTimes(1)
        expect(await capture.mock.results[0].value).toMatchObject({
          snapshotBatch: { snapshotBatchId: committed[2].source_batch_id, snapshotVersion: 3 },
        })
        // Replaying the successful retry must reuse the committed draft without advancing its witness.
        const physical = await physicalVersions(project.projectId)
        capture.mockClear()
        await expectSuspended('available')
        expect(await receipt()).toEqual(committed)
        expect(await physicalVersions(project.projectId)).toEqual(physical)
      }
      const fresh = await review('GET', 'holds')
      expect(fresh.statusCode).toBe(200)
      const spec = { componentSpec: { before: 'M1', after: 'M2' } }
      expect(fresh.body.data.page.holds).toMatchObject([{ id: sibling.id, fingerprint: sibling.fingerprint, previouslyKept: false,
        status: 'open', contentChanges: [{ recordId: part.id, recordVersion: part.version, fields: spec }] }])
      expect(fresh.body.data.page.holds[0]).not.toHaveProperty('reviewAfterDeferral')
      await checkNoWrites()
      const three = await receipt()
      expect(three.map(source => Number(source.source_version))).toEqual([1, 2, 3])
      expect(three.slice(0, 2)).toEqual(sources)
      const third = three[2]
      const batch = { snapshotBatchId: third.source_batch_id, snapshotVersion: 3 }
      expect(capture).toHaveBeenCalledTimes(1)
      expect(capture.mock.calls[0][0]).toMatchObject({ openedCount: 0, stateId: expect.any(String),
        stateVersion: expect.any(Number), decisionVersion: expect.any(Number) })
      expect(await capture.mock.results[0].value).toMatchObject({ snapshotBatch: batch })
      capture.mockRestore()
      expect((await query(`SELECT verified_preview_state_version::int AS witness, payload::jsonb->'anchor' AS anchor
        FROM integration_stock_prep_selected_source WHERE registration_id=$1 AND source_batch_id=$2`,
      [registrationId, third.source_batch_id])).rows).toMatchObject([{ witness: 0,
        anchor: { reviewOnly: true, members: [{ id: sibling.id, recordId: part.id }] } }])
      const latest = await received(third.source_batch_id)
      expect(latest).toMatchObject(batch)
      expect(latest.rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ componentCode: 'PART', specification: 'M2', receivedQuantity: 2 }),
        expect.objectContaining({ componentCode: 'OTHER', specification: 'M1', receivedQuantity: 2 }),
      ]))
      for (const key of ['protectedSpecReviews', 'standaloneDeferrals', 'appliedSpecChanges']) expect(latest).not.toHaveProperty(key)
      const members = async () => (await query(`SELECT m.hold_id, s.source_batch_id FROM integration_stock_prep_selected_source_member m
        JOIN integration_stock_prep_selected_source s USING (registration_id, state_id, source_content_digest, occurrence_digest)
        WHERE m.registration_id=$1 ORDER BY s.source_version, m.hold_id`, [registrationId])).rows
      const links = [...holdIds.map(hold_id => ({ hold_id, source_batch_id: second.source_batch_id })),
        { hold_id: sibling.id, source_batch_id: third.source_batch_id }]
      expect(await members()).toEqual(links)

      const current = await review('GET', 'change-plans/current')
      expect(current).toMatchObject({ statusCode: 200, body: { data: {
        current: { confirmed: null, written: null }, refresh: { status: 'pending_confirmation' },
        proposal: { holdIds: [sibling.id], sourceContentDigest: third.source_content_digest, records: [{ recordId: part.id, fields: spec }] },
      } } })
      const { proposal } = current.body.data
      const confirmed = await review('POST', 'change-plans/confirm', {
        confirmProjectNo: projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
        planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest,
        readReceipt: fresh.body.data.readReceipt.id, candidates: [],
      })
      expect(confirmed).toMatchObject({ statusCode: 201, body: { data: {
        state: 'confirmed_pending_execution', recordCount: 1, holdCount: 1, continuationIds: [],
      } } })
      const { changePlanId } = confirmed.body.data
      expect(changePlanId).not.toBe(priorId)
      const preview = await post('dry-run', {})
      expect(preview).toMatchObject({ statusCode: 200, body: { data: { status: 'ready', dryRunToken: expect.any(String) } } })
      expect(preview.body.data).not.toHaveProperty('receivedArchive')
      await checkNoWrites()
      const executionIds = async () => (await client.query<{ id: string }>(`SELECT id FROM ${execution} WHERE sheet_id=$1`,
        [sheetId])).rows.map(row => row.id).sort()
      const before = await executionIds()
      expect(await post('apply', { confirm: { dryRunToken: preview.body.data.dryRunToken } })).toMatchObject({
        statusCode: 200, body: { data: { status: 'succeeded' } },
      })
      const rows = (await stockRows()).rows
      expect(rows.filter(row => row.id !== part.id)).toEqual(completed.filter(row => row.id !== part.id))
      expect(rows.find(row => row.id === part.id)).toMatchObject({ version: part.version + 1 })
      const cells = businessCellsFor(fields, part.id)
      expect(cells(rows)).toEqual({ ...cells(completed), [fields.componentSpec]: 'M2' })
      const pending = await readAppliedPlan(registrationId, third.source_batch_id, changePlanId)
      expect(pending).toMatchObject({ status: 'written', confirmed_by: operator, reviewed_at: null, execution: 'succeeded' })
      const line = latest.rows.find((row: { componentCode: string }) => row.componentCode === 'PART')
      const history = (reviewedAt: string | null) => ({ ...latest, appliedSpecChanges: [{
        snapshotLineId: line.snapshotLineId, beforeSpecification: 'M1', afterSpecification: 'M2',
        confirmedAt: pending.confirmed_at.toISOString(), writtenAt: pending.written_at.toISOString(), reviewedAt,
      }] })
      expect(await received(third.source_batch_id)).toEqual(history(null))
      const written = await review('GET', 'change-plans/current')
      expect(written).toMatchObject({ statusCode: 200, body: { data: { current: {
        written: { id: changePlanId, contentMatchesWrite: true, records: [{ recordId: part.id, fields: spec }] },
      } } } })
      const done = await review('POST', 'change-reviews/complete', {
        confirmProjectNo: projectNo, changePlanId, contentDigest: written.body.data.current.written.writtenContentDigest,
        conclusion: 'handled', readReceipt: written.body.data.readReceipt.id,
      })
      expect(done).toMatchObject({ statusCode: 200, body: { data: { changePlanId, status: 'reviewed', recordCount: 1 } } })
      const reviewed = await readAppliedPlan(registrationId, third.source_batch_id, changePlanId)
      if (!reviewed.reviewed_at) throw new Error('Missing sibling review timestamp')
      expect(await received(third.source_batch_id)).toEqual(history(reviewed.reviewed_at.toISOString()))
      expect(await received(second.source_batch_id)).toEqual(protectedBatch)
      expect(await received(first.source_batch_id)).toEqual(original)
      expect(await receipt()).toEqual(three)
      expect(await members()).toEqual(links)
      expect(await audits()).toEqual(events)
      expect(await executionIds()).toEqual([...before, pending.execution_id].sort())
      expect((await query(`SELECT status, invalidated_reason, execution_id, written_at FROM ${changePlan} WHERE id=$1`, [priorId])).rows)
        .toEqual([{ status: 'invalidated', invalidated_reason: 'protected_spec_change', execution_id: null, written_at: null }])
      expect((await stockRows()).rows).toEqual(rows)
      expect(await readLedger()).toEqual({ receipts: [], links: [] })
      for (const source of three) {
        expect(await readBatch(source.source_batch_id, 'dispatch-history')).toMatchObject({
          statusCode: 200, body: { data: { snapshotVersion: Number(source.source_version), dispatchedCount: 0, rows: [] } },
        })
      }
    } finally { vi.unstubAllEnvs() }
  })

  it('shows two original-row specification writes and their shared review in the source batch', async () => {
    try {
      const project = await firstRegisteredPull(2)
      const { projectNo, registrationId, fieldIdMap: fields, landed, stockRows, readLedger, review, post, readBatch } = project
      const { received } = standaloneReview(project)
      const { sources: [first, second], original, incoming, changePlanId } = await confirmTwoSpecChanges(project)
      const preview = await post('dry-run', {})
      expect(preview).toMatchObject({ statusCode: 200, body: { data: { status: 'ready', dryRunToken: expect.any(String) } } })
      expect(await post('apply', { confirm: { dryRunToken: preview.body.data.dryRunToken } })).toMatchObject({
        statusCode: 200, body: { data: { status: 'succeeded' } },
      })
      const updated = (await stockRows()).rows
      expect(updated.map(row => row.id)).toEqual(landed.map(row => row.id))
      const targets = new Map([['PART', 'M2'], ['OTHER', 'M3']])
      for (const old of landed) {
        const code = old.data[fields.componentCode]
        const specification = typeof code === 'string' ? targets.get(code) : undefined
        const business = businessCellsFor(fields, old.id)
        expect(business(updated)).toEqual(specification ? { ...business(landed), [fields.componentSpec]: specification } : business(landed))
      }
      const written = await review('GET', 'change-plans/current')
      expect(written).toMatchObject({ statusCode: 200, body: { data: { current: {
        written: { id: changePlanId, contentMatchesWrite: true },
      } } } })
      const pending = await readAppliedPlan(registrationId, second.source_batch_id, changePlanId)
      const historicalUpdates = (reviewedAt: string | null) => incoming.rows
        .filter((row: { componentCode: string }) => targets.has(row.componentCode))
        .map((row: { snapshotLineId: string; specification: string }) => ({
          snapshotLineId: row.snapshotLineId, beforeSpecification: 'M1', afterSpecification: row.specification,
          confirmedAt: pending.confirmed_at.toISOString(), writtenAt: pending.written_at.toISOString(), reviewedAt,
        }))
      const unreviewed = await received(second.source_batch_id)
      expect(unreviewed).toMatchObject({ appliedSpecChanges: expect.arrayContaining(historicalUpdates(null)) })
      expect(unreviewed.appliedSpecChanges).toHaveLength(2)
      expect(unreviewed).not.toHaveProperty('appliedNameChanges')
      const done = await review('POST', 'change-reviews/complete', {
        confirmProjectNo: projectNo, changePlanId, contentDigest: written.body.data.current.written.writtenContentDigest,
        conclusion: 'handled', readReceipt: written.body.data.readReceipt.id,
      })
      expect(done).toMatchObject({ statusCode: 200, body: { data: { changePlanId, status: 'reviewed', recordCount: 2 } } })
      const reviewed = await readAppliedPlan(registrationId, second.source_batch_id, changePlanId)
      if (!reviewed.reviewed_at) throw new Error('Missing review timestamp')
      const revisited = await received(second.source_batch_id)
      expect(revisited).toMatchObject({ appliedSpecChanges: expect.arrayContaining(historicalUpdates(reviewed.reviewed_at.toISOString())) })
      expect(revisited.appliedSpecChanges).toHaveLength(2)
      await checkReceivedHistoryAccess(project, second.source_batch_id, revisited)
      expect(await received(first.source_batch_id)).toEqual(original)
      expect(await readLedger()).toEqual({ receipts: [], links: [] })
      expect(await readBatch(second.source_batch_id, 'dispatch-history')).toMatchObject({
        statusCode: 200, body: { data: { snapshotVersion: 2, dispatchedCount: 0, rows: [] } },
      })
    } finally { vi.unstubAllEnvs() }
  })

  it('refuses to confirm just one model change when the same plan contains a second open change', async () => {
    try {
      const { projectNo, sheetId, tenantId, data, landed, stockRows, receipt, readLedger, review, post, governance } =
        await firstRegisteredPull(2)
      data.DN_PDM_PartLibraryInfo[1].Spec = 'M2'
      data.DN_PDM_PartLibraryInfo[2].Spec = 'M3'
      expect((await post('dry-run', {})).body.data.status).toBe('suspended')
      const sources = await receipt()
      const page = await review('GET', 'change-plans/current')
      expect(page.statusCode).toBe(200)
      const { proposal } = page.body.data
      expect(proposal.holdIds).toHaveLength(2)
      expect(proposal.records.map((row: { fields: object }) => Object.keys(row.fields))).toEqual([['componentSpec'], ['componentSpec']])
      const read = await review('GET', 'holds')
      expect(read.statusCode).toBe(200)
      const { readReceipt } = read.body.data
      expect(readReceipt.holds).toEqual(Object.fromEntries(proposal.holdIds.map((id: string) =>
        [id, { pageCount: 1, pagesServed: [0], complete: true }])))
      const consult = () => governance.consult({ tenantId, projectNo, sheetId })
      const before = await consult()
      const partial = await review('POST', 'change-plans/confirm', {
        confirmProjectNo: projectNo, holdIds: [proposal.holdIds[0]], holdSetFingerprint: proposal.holdSetFingerprint,
        planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest,
        readReceipt: readReceipt.id, candidates: [],
      })
      expect(partial).toMatchObject({ statusCode: 409, body: { error: {
        code: 'STOCK_PREP_CHANGE_PLAN_STALE', details: { reason: 'hold_set_incomplete' },
      } } })
      const after = await consult()
      expect(after.holds).toEqual(before.holds)
      expect(after.state).toEqual(before.state)
      expect(after.changePlans).toEqual([])
      expect((await stockRows()).rows).toEqual(landed)
      expect(await receipt()).toEqual(sources)
      expect(await readLedger()).toEqual({ receipts: [], links: [] })
      expect((await query(`SELECT id FROM ${AUDIT_TABLE} WHERE tenant_id=$1 AND mode='change_plan_confirmed'`, [tenantId])).rows)
        .toEqual([])
    } finally { vi.unstubAllEnvs() }
  })

  it('serializes competing sibling dispatches and requires a second puller to reload after the first commits', async () => {
    try {
      const project = await firstRegisteredPull(2)
      const { tenantId, projectNo, sheetId, fieldIdMap: fields, data, landed, stockRows, post, receipt,
        review, readBatch, readLedger, readAdvice, selectedDispatch } = project
      const { reader, detail } = await batchReader(project)
      const peer = (method: 'GET' | 'POST', suffix: string, body?: object) => callRegisteredRoute(project.routes, method,
        '/api/integration/stock-preparation/projects/:projectNo/refresh/' + suffix,
        { user: reader, authenticatedTenantId: tenantId, params: { projectNo }, body })
      data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = '5'
      data.DN_PDM_BomDetailsInfo[1].Bom_ExAttr1 = '4'
      expect((await post('dry-run', {})).statusCode).toBe(200)
      const sources = await receipt()
      expect(sources).toHaveLength(2)
      const batch = sources[1].source_batch_id
      const readChoices = async (as = review) => {
        const pageRead = as === review ? await readAdvice() : (await as('GET', 'change-plans/current')).body.data
        const { proposal, refresh, selectedDispatch: offers } = pageRead
        const read = await as('GET', 'holds')
        expect(read.statusCode).toBe(200)
        const { page, readReceipt } = read.body.data
        const holdIds: string[] = proposal.holdIds
        expect(page.next).toBeNull()
        expect(readReceipt.holds).toEqual(Object.fromEntries(holdIds.map(id =>
          [id, { pageCount: 1, pagesServed: [0], complete: true }])))
        return (received: 5 | 4) => {
          const { holdId, candidates } = offers.holds.find((h: { sourceQuantity: number }) => h.sourceQuantity === received)
          expect(candidates).toMatchObject([{ basis: 2, delta: received - 2, effect: 'supplement',
            selection: { snapshotBatchId: batch, snapshotVersion: 2, snapshotLineId: expect.any(String) } }])
          return { confirmProjectNo: projectNo, holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
            planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest,
            decisionVersion: refresh.decisionVersion, readReceipt: readReceipt.id,
            deferredHoldIds: holdIds.filter(id => id !== holdId),
            disposition: { holdId, mode: 'supplement', comparisonSelection: candidates[0].selection } }
        }
      }
      const snapshot = async () => ({
        rows: (await stockRows()).rows, ledger: await readLedger(), sources: await receipt(),
        holds: (await query(`SELECT id, status, resolution, xmin::text AS tx FROM ${continuation.REFRESH_STORE_TABLES.hold}
          WHERE sheet_id=$1 ORDER BY id`, [sheetId])).rows,
        state: (await query(`SELECT decision_version, hold_set_fingerprint, xmin::text AS tx
          FROM ${continuation.REFRESH_STORE_TABLES.state} WHERE sheet_id=$1`, [sheetId])).rows,
        audits: (await client.query<{ mode: string; subject_id: string | null; tx: string }>(
          `SELECT mode, subject_id, xmin::text AS tx FROM ${AUDIT_TABLE}
          WHERE tenant_id=$1 AND mode IN ('selected_change_plan_applied', 'continuation_hold_kept') ORDER BY id`, [tenantId])).rows,
      })
      const choose = await readChoices()
      const a = choose(5)
      const b = choose(4)
      const competing = (await readChoices(peer))(5)
      expect(competing.readReceipt).not.toBe(a.readReceipt)
      expect(competing.disposition).toEqual(a.disposition)
      expect(a.deferredHoldIds).toEqual([b.disposition.holdId])
      expect(b.deferredHoldIds).toEqual([a.disposition.holdId])
      const before = await snapshot()
      expect(before.rows).toEqual(landed)
      expect(before.ledger).toEqual({ receipts: [], links: [] })

      // Overlap the registered requests, never transactions on the fixture's single client.
      // Pause only A, after the real lease grant and before the decision transaction.
      let entered!: () => void
      let release!: () => void
      const leased = new Promise<void>(resolve => { entered = resolve })
      const resume = new Promise<void>(resolve => { release = resolve })
      const attempts: string[] = []
      const { execute } = selectedDispatch
      type DispatchContext = { projectWriteLock: ReturnType<typeof createStockPreparationProjectWriteLock> }
      selectedDispatch.execute = (ctx: DispatchContext, ...args: unknown[]) => {
        const lock = ctx.projectWriteLock
        const withProjectWriteLease = (scope: string, options: { runId: string }, effect: (guard: unknown) => Promise<unknown>) => {
          attempts.push(options.runId)
          if (attempts.length > 1) return lock.withProjectWriteLease(scope, options, effect)
          return lock.withProjectWriteLease(scope, options, async (guard: unknown) => {
            entered()
            await resume
            return effect(guard)
          })
        }
        return execute({ ...ctx, projectWriteLock: { ...lock, withProjectWriteLease } }, ...args)
      }
      const send = (body: object) => review('POST', 'change-plans/dispatch-selected', body)
      const pending = send(a)
      let first: Awaited<typeof pending>
      try {
        await Promise.race([leased, pending.then(() => { throw new Error('First dispatch finished before its lease') })])
        expect(await send(b)).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_PROJECT_WRITE_LOCKED' } } })
        expect(attempts).toHaveLength(2)
        expect(attempts[1]).not.toBe(attempts[0])
        expect((await query(`SELECT lease_run_id FROM integration_stock_prep_project_write_lock
          WHERE scope_key=$1 AND lease_id IS NOT NULL`, [sheetWriteScopeKey(sheetId)])).rows).toEqual([{ lease_run_id: attempts[0] }])
        expect(await snapshot()).toEqual(before)
      } finally {
        selectedDispatch.execute = execute
        release()
        first = await pending
      }
      expect(first).toMatchObject({ statusCode: 200, body: { data: { selectedHoldIds: [a.disposition.holdId],
        deferredHoldIds: [b.disposition.holdId], receipt: { operationId: attempts[0], quantity: 3, replayed: false } } } })
      const partial = await snapshot()
      const firstId = first.body.data.receipt.recordId
      expect(partial.rows.filter(row => row.id !== firstId)).toEqual(landed)
      expect(partial.ledger.receipts).toMatchObject([{ recordId: firstId, quantity: 3 }])
      expect(partial.ledger.links).toMatchObject([{ recordId: firstId, holdId: a.disposition.holdId }])
      expect(partial.holds).toContainEqual(expect.objectContaining({ id: b.disposition.holdId, status: 'open' }))
      expect(partial.audits).toHaveLength(2)
      expect(partial.audits).toContainEqual(expect.objectContaining({ mode: 'continuation_hold_kept', subject_id: b.disposition.holdId }))
      expect(partial.sources).toEqual(sources)
      expect(await send(b)).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
      expect(await snapshot()).toEqual(partial)

      // The second puller read the same PART before the commit, with a separate complete receipt.
      const sendPeer = (body: object) => peer('POST', 'change-plans/dispatch-selected', body)
      expect(await sendPeer(competing)).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
      expect(await snapshot()).toEqual(partial)
      expect(await detail(batch, 'dispatch-history')).toMatchObject({ statusCode: 200, body: { data: {
        dispatchedCount: 1, rows: [{ recordId: firstId, componentCode: 'PART', dispatchedQuantity: 3 }],
      } } })
      const fresh = (await readChoices(peer))(4)
      expect(fresh.holdIds).toEqual([b.disposition.holdId])
      expect(fresh.readReceipt).not.toBe(b.readReceipt)
      expect(fresh.readReceipt).not.toBe(competing.readReceipt)
      const second = await sendPeer(fresh)
      expect(second).toMatchObject({ statusCode: 200, body: { data: { selectedHoldIds: [b.disposition.holdId],
        deferredHoldIds: [], receipt: { quantity: 2, replayed: false } } } })
      const final = await snapshot()
      expect(final.rows.filter(row => row.id !== second.body.data.receipt.recordId)).toEqual(partial.rows)
      expect(final.sources).toEqual(sources)
      expect(final.ledger.receipts).toHaveLength(2)
      expect(final.ledger.links).toHaveLength(2)
      expect(final.ledger.receipts).toContainEqual(partial.ledger.receipts[0])
      expect(final.ledger.links).toContainEqual(partial.ledger.links[0])
      expect(final.audits).toHaveLength(3)
      expect(final.audits.filter(row => row.mode === 'selected_change_plan_applied')).toHaveLength(2)
      expect(final.holds).toHaveLength(2)
      expect(await sendPeer(fresh)).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
      expect(await snapshot()).toEqual(final)
      const history = await readBatch(batch, 'dispatch-history')
      expect(history).toMatchObject({ statusCode: 200, body: { data: { snapshotVersion: 2, dispatchedCount: 2 } } })
      for (const [choice, result, componentCode, quantity] of [[a, first, 'PART', 3], [fresh, second, 'OTHER', 2]] as const) {
        const { recordId, operationId } = result.body.data.receipt
        const { holdId, comparisonSelection: { snapshotLineId } } = choice.disposition
        const identity = { recordId, operationId, sourceBatchId: batch, sourceVersion: 2, sourceLineId: snapshotLineId }
        const prior = landed.find(row => row.data[fields.componentCode] === componentCode)
        expect(final.holds).toContainEqual(expect.objectContaining({ id: holdId, status: 'resolved', resolution: 'selected_append_applied' }))
        expect(final.rows.find(row => row.id === recordId)).toMatchObject({ version: 1,
          data: { [fields.componentCode]: componentCode, [fields.totalQuantity]: quantity } })
        expect(final.ledger.receipts).toContainEqual(expect.objectContaining({ ...identity, mode: 'supplement', quantity }))
        expect(final.ledger.links).toContainEqual(expect.objectContaining({ ...identity, holdId, priorRecordId: prior?.id }))
        expect(history.body.data.rows).toContainEqual(expect.objectContaining({ recordId, snapshotLineId, componentCode,
          receivedQuantity: quantity + 2, comparisonQuantity: 2, dispatchedQuantity: quantity }))
      }
    } finally { vi.unstubAllEnvs() }
  })

  it.each([
    'supplement with two-role fill', 'independent', 'deferred sibling',
    'deferred sibling across batches', 'third leaf with covered part', 'independent with note edit', 'independent with deferred sibling',
  ] as const)(
    'archives and replays the first unsettled pull, then dispatches through standard routes (%s)', async secondMode => {
    try {
      const thirdLeaf = secondMode === 'third leaf with covered part'
      const independentSibling = secondMode === 'independent with deferred sibling'
      const crossBatch = thirdLeaf || independentSibling || secondMode === 'deferred sibling across batches'
      const siblings = secondMode === 'deferred sibling' || crossBatch
      const project = await firstRegisteredPull(thirdLeaf ? 3 : siblings ? 2 : 1)
      const { tenantId, projectNo, sheetId, registrationId, fieldIdMap, governance, data,
        routes, user, operator, stockRows, post, landed, receipt, captured, review, readBatch, readLedger } = project
      // The operator completes the original part before the next order arrives. Keep both
      // its physical version and human cells. Only the independent leaf usage changes.
      const part = landed.find(row => row.data[fieldIdMap.componentCode] === 'PART')
      if (!part) throw new Error('The first pull did not create the expected part')
      const completed = { [fieldIdMap.procurementDone]: true, [fieldIdMap.warehouseDone]: true,
        [fieldIdMap.notes]: 'Synthetic first delivery complete' }
      await transaction(() => patchRecord({ query, sheetId, recordId: part.id, expectedVersion: part.version, changes: completed }))
      const prior = (await stockRows()).rows
      expect(prior.find(row => row.id === part.id)).toMatchObject({ version: part.version + 1, data: completed })
      if (siblings) {
        const other = prior.find(row => row.data[fieldIdMap.componentCode] === 'OTHER')
        if (!other) throw new Error('Missing sibling leaf')
        data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = '5'
        data.DN_PDM_BomDetailsInfo[1].Bom_ExAttr1 = '4'
        const preview = async (version: 2 | 3 | 4 | 5 | 6 | 7 = 2) => {
          const result = await post('dry-run', {})
          expect(result.statusCode, JSON.stringify(result.body.error)).toBe(200)
          const archives = await receipt()
          expect(archives).toHaveLength(version)
          const batch = archives.find(row => Number(row.source_version) === version)
          if (!batch || typeof batch.source_batch_id !== 'string') throw new Error(`Missing batch ${version}`)
          return batch.source_batch_id
        }
        const batchId = await preview()
        const prepare = async (received: 4 | 5 | 6 | 7 | 8, basis = 2) => {
          const { proposal, refresh, selectedDispatch } = await project.readAdvice()
          expect(selectedDispatch).toMatchObject({ holds: expect.arrayContaining([expect.objectContaining({ sourceQuantity: received })]) })
          const { holdId, candidates, allowedModes } = selectedDispatch.holds.find((h: { sourceQuantity: number }) => h.sourceQuantity === received)
          expect(candidates).toMatchObject([{ basis, delta: received - basis, effect: received === basis ? 'no_change' : 'supplement' }])
          // Check the execution route too, even if a covered offer regresses.
          if (received === basis) expect.soft(allowedModes).toEqual(['supplement'])
          else expect(allowedModes).toContain('independent')
          const read = await review('GET', 'holds')
          expect(read.statusCode).toBe(200)
          return { confirmProjectNo: projectNo, holdIds: proposal.holdIds,
            holdSetFingerprint: proposal.holdSetFingerprint, planFingerprint: proposal.planFingerprint,
            sourceContentDigest: proposal.sourceContentDigest, decisionVersion: refresh.decisionVersion,
            readReceipt: read.body.data.readReceipt.id, deferredHoldIds: proposal.holdIds.filter((id: string) => id !== holdId),
            disposition: { holdId, mode: 'supplement', comparisonSelection: candidates[0].selection } }
        }
        const send = (body: object) => review('POST', 'change-plans/dispatch-selected', body)
        const first = await prepare(5)
        expect(first.deferredHoldIds).toHaveLength(1)
        if (secondMode === 'deferred sibling') {
          // An unwritten proposal has no diff receipt. Keep the full hold-read receipt
          // from prepare() for the actual selection after both advisory pages.
          const before = await governance.consult({ tenantId, projectNo, sheetId })
          const ledger = await readLedger()
          const archives = await receipt()
          const offers = (await project.readAdvice()).selectedDispatch.holds
          expect(offers).toHaveLength(2)
          const unseen = new Map([
            [part.id, { holdId: first.disposition.holdId, sourceQuantity: 5 }],
            [other.id, { holdId: first.deferredHoldIds[0], sourceQuantity: 4 }],
          ])
          for (const index of [0, 1]) {
            const { proposal, selectedDispatch, readReceipt } = await project.readAdvice({ recordLimit: '1', recordCursor: String(index) })
            expect(readReceipt).toBeNull()
            expect(proposal).toMatchObject({
              holdIds: first.holdIds, holdSetFingerprint: first.holdSetFingerprint, planFingerprint: first.planFingerprint,
              recordCount: 2, recordPage: { index, count: 2, size: 1, next: index ? null : 1 },
              records: [{ recordId: expect.any(String), present: true }],
            })
            const id = proposal.records[0].recordId
            expect(unseen.has(id)).toBe(true)
            expect(selectedDispatch.holds).toMatchObject([unseen.get(id)])
            expect(offers).toContainEqual(selectedDispatch.holds[0])
            unseen.delete(id)
          }
          expect(unseen.size).toBe(0)
          await revokeDuringAdvice(project)
          expect((await project.readAdvice()).selectedDispatch.holds).toEqual(offers)
          const after = await governance.consult({ tenantId, projectNo, sheetId })
          expect(after.holds).toEqual(before.holds)
          expect(after.decisionVersionObserved).toBe(before.decisionVersionObserved)
          expect(after.state).toEqual(before.state)
          expect((await stockRows()).rows).toEqual(prior)
          expect(await readLedger()).toEqual(ledger)
          expect(await receipt()).toEqual(archives)
        }
        const mode = independentSibling ? 'independent' : 'supplement'
        const quantity = independentSibling ? 5 : 3
        const partial = await send(independentSibling ? { ...first, disposition: { holdId: first.disposition.holdId, mode } } : first)
        expect(partial.statusCode).toBe(200)
        if (!independentSibling) expect(partial.body.data).toMatchObject({ deferredHoldIds: first.deferredHoldIds, receipt: { mode, quantity } })
        const stale = await prepare(4)
        expect(stale.holdIds).toEqual(first.deferredHoldIds)
        if (crossBatch) {
          // Batch 2 issues PART and leaves OTHER at its original two.
          // In batch 3, either PART grows again or only EXTRA changes while PART is covered.
          const otherHold = stale.disposition.holdId
          // Recover the partial write from the original batch even when the caller lost the POST body.
          const history = await readBatch(batchId, 'dispatch-history')
          expect(history).toMatchObject({ statusCode: 200, body: { data: {
            snapshotBatchId: batchId, snapshotVersion: 2, dispatchedCount: 1, registeredTarget: { projectNo, sheetId, registrationId },
            rows: [{ recordId: expect.any(String), snapshotLineId: first.disposition.comparisonSelection.snapshotLineId,
              mode, componentCode: 'PART', receivedQuantity: 5, dispatchedQuantity: quantity }],
          } } })
          const firstId = history.body.data.rows[0].recordId
          if (!independentSibling) expect(firstId).toBe(partial.body.data.receipt.recordId)
          const filtered = (holdPageIdentity?: string) => callRegisteredRoute(routes, 'GET',
            '/api/integration/stock-preparation/projects/:projectNo/refresh/holds',
            { user, authenticatedTenantId: tenantId, params: { projectNo },
              query: { deferredOnly: 'true', ...(holdPageIdentity ? { holdPageIdentity } : {}) } })
          const deferred = async (openCount: number, alsoKept: string[] = [], identity?: string) => {
            const deferredCount = 1 + alsoKept.length
            const summary = await review('GET', 'deferred-summary')
            expect(summary).toMatchObject({ statusCode: 200, body: { data: { openCount, deferredCount } } })
            const page = await filtered(identity)
            expect(page).toMatchObject({ statusCode: 200, body: { data: { page: { deferredOnly: true, deferredCount } } } })
            const { holds } = page.body.data.page
            expect(holds.map((hold: { id: string }) => hold.id).sort()).toEqual([otherHold, ...alsoKept].sort())
            const held = holds.find((hold: { id: string }) => hold.id === otherHold)
            expect(held).toMatchObject({ previouslyKept: true, status: 'open', kind: 'content_change' })
            const { id, fingerprint, openedAt } = held
            expect(openedAt).toEqual(expect.any(String))
            return { id, fingerprint, openedAt }
          }
          const lifetime = await deferred(1)
          if (independentSibling) {
            const queue = await review('GET', 'holds')
            expect(queue.statusCode).toBe(200)
            expect(queue.body.data.page.holds).toMatchObject([{ ...lifetime, previouslyKept: true, status: 'open',
              contentChanges: [{ recordId: other.id, fields: { totalQuantity: { before: 2, after: 4 } } }] }])
          }
          const originalReceipt = async () => (await query(`SELECT *, xmin::text AS tx FROM ${receiptTable}
            WHERE registration_id=$1 AND source_batch_id=$2`, [registrationId, batchId])).rows
          const committed = await originalReceipt()
          expect(committed).toMatchObject([{ record_id: firstId }])
          const readOtherLine = async (snapshotBatchId: string) => {
            const lines = await readBatch(snapshotBatchId, 'received-lines')
            expect(lines.statusCode).toBe(200)
            const matches = lines.body.data.rows.filter((line: { componentCode: string }) => line.componentCode === 'OTHER')
            expect(matches).toMatchObject([{ receivedQuantity: 4, snapshotLineId: expect.any(String) }])
            return matches[0].snapshotLineId
          }
          const oldChoice = stale.disposition.comparisonSelection
          expect(oldChoice).toMatchObject({ snapshotBatchId: batchId, snapshotVersion: 2,
            snapshotLineId: await readOtherLine(batchId), references: [{ recordId: other.id, recordVersion: other.version }] })
          const earlier = await receipt()
          if (!thirdLeaf) {
            // Only the issued row belongs to this batch's fill progress, even with OTHER visible in the sheet.
            await fillDispatchedSupplement(project, firstId, { model: 'M1', quantity, batchId, deferredRecordId: other.id })
            expect(await deferred(1)).toEqual(lifetime)
            expect(await originalReceipt()).toEqual(committed)
          }
          const afterPartial = (await stockRows()).rows
          expect(afterPartial.filter(row => row.id !== firstId)).toEqual(prior)
          const originalLedger = await readLedger()
          expect(originalLedger.receipts).toMatchObject([{
            recordId: firstId, recordVersion: 1, currentVersion: thirdLeaf ? 1 : 3, quantity,
          }])
          const previousPage = independentSibling ? (await review('GET', 'holds')).body.data.holdPageIdentity : null
          const changed = thirdLeaf ? { index: 2, code: 'EXTRA', basis: 2, delta: 4 } : { index: 0, code: 'PART', basis: 5, delta: 1 }
          data.DN_PDM_BomDetailsInfo[changed.index].Bom_ExAttr1 = '6'
          const thirdId = await preview(3)
          expect(thirdId).not.toBe(batchId)
          // The same open hold is present, but batch 3 has no dispatch decision of its own yet.
          expect((await readBatch(thirdId, 'received-lines')).body.data).not.toHaveProperty('selectedDeferrals')
          expect(await deferred(thirdLeaf ? 3 : 2)).toEqual(lifetime)
          expect((await send(stale)).statusCode).toBe(409)
          const remaining: string[] = []
          if (thirdLeaf) {
            // A new source can reopen the old physical 2->5 difference. The 2+3 demand
            // is already covered, so a supplement must neither add stock nor close it.
            const covered = await prepare(5, 5)
            expect(covered.disposition.holdId).not.toBe(first.disposition.holdId)
            expect((await send(covered)).statusCode).toBe(409)
            remaining.push(covered.disposition.holdId)
          }
          expect((await stockRows()).rows).toEqual(afterPartial)
          expect(await readLedger()).toEqual(originalLedger)
          if (independentSibling) {
            expect(await filtered(previousPage)).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_REFRESH_HOLD_SET_MOVED' } } })
            const queue = async () => {
              const { page, holdPageIdentity } = (await review('GET', 'holds')).body.data
              expect(holdPageIdentity).not.toBe(previousPage)
              expect(page.holds).toHaveLength(2)
              expect(page.holds).toContainEqual(expect.objectContaining({ ...lifetime, previouslyKept: true }))
              const pending = page.holds.find((hold: { id: string }) => hold.id !== otherHold)
              expect(pending).toMatchObject({ status: 'open', previouslyKept: false, contentChanges: [{
                recordId: part.id, recordVersion: part.version + 1, fields: { totalQuantity: { before: 2, after: 6 } },
              }] })
              expect(pending.id).not.toBe(first.disposition.holdId)
              expect(pending).not.toHaveProperty('reviewAfterDeferral')
              expect(await deferred(2, [], holdPageIdentity)).toEqual(lifetime)
              return { id: pending.id, fingerprint: pending.fingerprint, holdPageIdentity }
            }
            const currentPage = await queue()
            expect(await preview(3)).toBe(thirdId)
            expect(await queue()).toEqual(currentPage)
            const raw = (await readBatch(batchId, 'received-lines')).body.data
            expect(raw.selectedDeferrals).toEqual([{ snapshotLineId: oldChoice.snapshotLineId, deferredAt: expect.any(String) }])
            expect((await readBatch(thirdId, 'received-lines')).body.data).not.toHaveProperty('selectedDeferrals')
            expect((await readBatch(thirdId, 'dispatch-history')).body.data).toMatchObject({ dispatchedCount: 0, rows: [] })
            expect((await readBatch(batchId, 'dispatch-history')).body.data).toEqual(history.body.data)
            expect((await receipt()).slice(0, 2)).toEqual(earlier)
            expect(await originalReceipt()).toEqual(committed)
            expect(await readLedger()).toEqual(originalLedger)
            expect((await stockRows()).rows).toEqual(afterPartial)
            return
          }
          const next = await prepare(6, changed.basis)
          expect(next.sourceContentDigest).not.toBe(stale.sourceContentDigest)
          expect([...next.deferredHoldIds].sort()).toEqual([otherHold, ...remaining].sort())
          const dispatched = await send(next)
          expect(dispatched).toMatchObject({ statusCode: 200, body: { data: {
            deferredHoldIds: [...next.deferredHoldIds].sort(), receipt: { quantity: changed.delta, replayed: false },
          } } })
          const afterRepeat = (await stockRows()).rows
          expect(afterRepeat.filter(row => row.id !== dispatched.body.data.receipt.recordId)).toEqual(afterPartial)
          expect(await deferred(1 + remaining.length, remaining)).toEqual(lifetime)
          const current = await prepare(4)
          expect([...current.holdIds].sort()).toEqual([otherHold, ...remaining].sort())
          expect(current.sourceContentDigest).toBe(next.sourceContentDigest)
          expect(current.deferredHoldIds).toEqual(remaining)
          const thirdLineId = await readOtherLine(thirdId)
          const currentChoice = current.disposition.comparisonSelection
          expect(currentChoice).toMatchObject({ snapshotBatchId: thirdId, snapshotVersion: 3,
            snapshotLineId: thirdLineId, demandId: oldChoice.demandId, references: oldChoice.references })
          expect(currentChoice.candidateSetFingerprint).not.toBe(oldChoice.candidateSetFingerprint)
          // Even with a current read receipt and the exact same OTHER hold,
          // a comparison selected from batch 2 cannot authorize a batch 3 write.
          const beforeRefusal = await readLedger()
          expect((await send({ ...current, disposition: stale.disposition })).statusCode).toBe(409)
          expect((await stockRows()).rows).toEqual(afterRepeat)
          expect(await readLedger()).toEqual(beforeRefusal)
          expect(await deferred(1 + remaining.length, remaining)).toEqual(lifetime)
          const finish = await send(current)
          expect(finish).toMatchObject({ statusCode: 200, body: { data: {
            selectedHoldIds: [otherHold], deferredHoldIds: remaining, receipt: { quantity: 2, replayed: false },
          } } })
          const finalRows = (await stockRows()).rows
          expect(finalRows.filter(row => row.id !== finish.body.data.receipt.recordId)).toEqual(afterRepeat)
          expect(finalRows.find(row => row.id === finish.body.data.receipt.recordId)).toMatchObject({ version: 1,
            data: { [fieldIdMap.componentCode]: 'OTHER', [fieldIdMap.totalQuantity]: 2 } })
          expect((await review('GET', 'deferred-summary')).body.data).toEqual({
            openCount: remaining.length, deferredCount: remaining.length,
          })
          const unresolved = await review('GET', 'holds')
          expect(unresolved.statusCode).toBe(200)
          expect(unresolved.body.data.page.holds.map((hold: { id: string }) => hold.id)).toEqual(remaining)
          const sources = await receipt()
          expect(sources).toHaveLength(3)
          expect(sources.slice(0, 2)).toEqual(earlier)
          expect(await originalReceipt()).toEqual(committed)
          const finalLedger = await readLedger()
          expect(finalLedger.links).toHaveLength(3)
          expect(finalLedger.links).toContainEqual(originalLedger.links[0])
          expect(finalLedger.receipts).toHaveLength(3)
          expect(finalLedger.receipts).toContainEqual(originalLedger.receipts[0])
          expect(finalLedger.links).toContainEqual(expect.objectContaining({
            holdId: otherHold, priorRecordId: other.id, priorRecordVersion: other.version,
            sourceVersion: 3, sourceBatchId: thirdId, sourceLineId: thirdLineId, recordId: finish.body.data.receipt.recordId,
          }))
          expect((await readBatch(batchId, 'dispatch-history')).body.data).toEqual(history.body.data)
          const thirdHistory = (await readBatch(thirdId, 'dispatch-history')).body.data
          // OTHER was deferred in both batches and then dispatched in batch 3. Each
          // history retains only the timestamp of its own explicit decision.
          const keeps = await client.query<{ created_at: Date, version: number }>(`SELECT created_at,
            (detail->>'snapshotVersion')::int AS version FROM ${AUDIT_TABLE}
            WHERE tenant_id=$1 AND subject_id=$2 AND mode='continuation_hold_kept' ORDER BY created_at`, [tenantId, otherHold])
          expect(keeps.rows.map(row => row.version)).toEqual([2, 3])
          expect(keeps.rows[0].created_at.getTime()).toBeLessThan(keeps.rows[1].created_at.getTime())
          for (const [index, selection] of [oldChoice, currentChoice].entries()) {
            const lines = await readBatch(selection.snapshotBatchId, 'received-lines')
            expect(lines.statusCode).toBe(200)
            const events = lines.body.data.selectedDeferrals.filter((row: { snapshotLineId: string }) =>
              row.snapshotLineId === selection.snapshotLineId)
            expect(events).toEqual([{ snapshotLineId: selection.snapshotLineId, deferredAt: keeps.rows[index].created_at.toISOString() }])
          }
          expect(thirdHistory).toMatchObject({
            snapshotVersion: 3, dispatchedCount: 2, rows: expect.arrayContaining([
              expect.objectContaining({ componentCode: changed.code, receivedQuantity: 6,
                comparisonQuantity: changed.basis, dispatchedQuantity: changed.delta }),
              expect.objectContaining({ componentCode: 'OTHER', snapshotLineId: thirdLineId,
                recordId: finish.body.data.receipt.recordId, receivedQuantity: 4, comparisonQuantity: 2, dispatchedQuantity: 2 }),
            ]),
          })
          if (thirdLeaf) {
            // A fresh confirmation after both siblings were dispatched must still
            // reject a request to add the same five pieces as an independent demand.
            const covered = await prepare(5, 5)
            expect(covered.holdIds).toEqual(remaining)
            expect(covered.deferredHoldIds).toEqual([])
            const refused = await send({ ...covered, disposition: { holdId: remaining[0], mode: 'independent' } })
            expect(refused).toMatchObject({ statusCode: 409, body: { ok: false, error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
            expect(refused.body.data).toBeUndefined()
            expect((await stockRows()).rows).toEqual(finalRows)
            expect(await readLedger()).toEqual(finalLedger)
            expect(await originalReceipt()).toEqual(committed)
            expect((await readBatch(thirdId, 'dispatch-history')).body.data).toEqual(thirdHistory)
            expect((await review('GET', 'deferred-summary')).body.data).toEqual({ openCount: 1, deferredCount: 1 })
            // Only EXTRA increases. PART was supplemented in batch 2 and OTHER in
            // batch 3. Both must be traced through their intervening archived lines.
            let reopenedOther: string | undefined
            for (const [version, received] of [[4, 7], [5, 8]] as const) {
              const beforeRows = (await stockRows()).rows
              const beforeLedger = await readLedger()
              data.DN_PDM_BomDetailsInfo[2].Bom_ExAttr1 = String(received)
              const snapshotBatchId = await preview(version)
              const samePart = await prepare(5, 5)
              expect(samePart.disposition.holdId).toBe(remaining[0])
              expect(samePart.disposition.comparisonSelection).toMatchObject({
                snapshotBatchId, snapshotVersion: version, references: covered.disposition.comparisonSelection.references,
              })
              const sameOther = await prepare(4, 4)
              reopenedOther ??= sameOther.disposition.holdId
              expect(reopenedOther).not.toBe(otherHold)
              expect(sameOther.disposition.holdId).toBe(reopenedOther)
              expect(sameOther.disposition.comparisonSelection).toMatchObject({
                snapshotBatchId, snapshotVersion: version, snapshotLineId: await readOtherLine(snapshotBatchId),
              })
              for (const candidate of [samePart, sameOther]) {
                const denied = await send({ ...candidate, disposition: { holdId: candidate.disposition.holdId, mode: 'independent' } })
                expect(denied).toMatchObject({ statusCode: 409, body: { ok: false, error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
                expect((await stockRows()).rows).toEqual(beforeRows)
                expect(await readLedger()).toEqual(beforeLedger)
              }
              const changedLeaf = await prepare(received, received - 1)
              expect([...changedLeaf.deferredHoldIds].sort()).toEqual([remaining[0], reopenedOther].sort())
              if (version === 4) {
                // This is a complete, current whole-plan confirmation. It must not
                // consume the split rows' holds or strand the actionable EXTRA change.
                const { confirmProjectNo, holdIds, holdSetFingerprint, planFingerprint, sourceContentDigest, readReceipt } = changedLeaf
                const before = await governance.consult({ tenantId, projectNo, sheetId })
                const summary = (await review('GET', 'deferred-summary')).body.data
                expect(summary).toEqual({ openCount: 3, deferredCount: 1 })
                const whole = await review('POST', 'change-plans/confirm', {
                  confirmProjectNo, holdIds, holdSetFingerprint, planFingerprint, sourceContentDigest, readReceipt, candidates: [],
                })
                const after = await governance.consult({ tenantId, projectNo, sheetId })
                expect(whole).toMatchObject({ statusCode: 409, body: {
                  ok: false, error: { code: 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED' },
                } })
                expect((await review('GET', 'deferred-summary')).body.data).toEqual(summary)
                expect(after.holds).toEqual(before.holds)
                expect(after.decisionVersionObserved).toBe(before.decisionVersionObserved)
                expect(after.state).toEqual(before.state)
                expect((await stockRows()).rows).toEqual(beforeRows)
                expect(await readLedger()).toEqual(beforeLedger)
              }
              const added = await send(changedLeaf)
              expect(added).toMatchObject({ statusCode: 200, body: { data: { receipt: { quantity: 1, replayed: false } } } })
              const latest = (await stockRows()).rows
              expect(latest.filter(row => row.id !== added.body.data.receipt.recordId)).toEqual(beforeRows)
              expect(latest.find(row => row.id === added.body.data.receipt.recordId)).toMatchObject({ version: 1,
                data: { [fieldIdMap.componentCode]: 'EXTRA', [fieldIdMap.totalQuantity]: 1 } })
              expect((await readBatch(snapshotBatchId, 'dispatch-history')).body.data).toMatchObject({
                snapshotVersion: version, dispatchedCount: 1,
                rows: [{ componentCode: 'EXTRA', receivedQuantity: received, comparisonQuantity: received - 1, dispatchedQuantity: 1 }],
              })
            }
            expect(await originalReceipt()).toEqual(committed)
            expect((await readBatch(thirdId, 'dispatch-history')).body.data).toEqual(thirdHistory)

            // Equal endpoints alone are insufficient. PART changes to six and then
            // returns to five in a distinct snapshot. Inspect the offer without dispatch.
            const beforeBreak = (await stockRows()).rows
            const ledgerBeforeBreak = await readLedger()
            const lifetimes = new Set(remaining)
            for (const [version, quantity] of [[6, 6], [7, 5]] as const) {
              data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = String(quantity)
              if (version === 7) data.DN_PDM_BomDetailsInfo[2].Bom_ExAttr1 = '9'
              const snapshotBatchId = await preview(version)
              const lines = await readBatch(snapshotBatchId, 'received-lines')
              expect(lines.statusCode).toBe(200)
              const line = lines.body.data.rows.find((entry: { componentCode: string }) => entry.componentCode === 'PART')
              expect(line).toMatchObject({ receivedQuantity: quantity, snapshotLineId: expect.any(String) })
              const page = await review('GET', 'change-plans/current')
              expect(page.statusCode).toBe(200)
              const offer = page.body.data.selectedDispatch.holds.find((entry: { sourceQuantity: number }) => entry.sourceQuantity === quantity)
              expect(offer).toMatchObject({ allowedModes: expect.arrayContaining(['independent']), candidates: [{
                basis: 5, delta: quantity - 5, effect: version === 6 ? 'supplement' : 'no_change',
                selection: { snapshotBatchId, snapshotVersion: version, snapshotLineId: line.snapshotLineId },
              }] })
              expect(lifetimes.has(offer.holdId)).toBe(false)
              lifetimes.add(offer.holdId)
              expect((await readBatch(snapshotBatchId, 'dispatch-history')).body.data).toMatchObject({ dispatchedCount: 0, rows: [] })
            }
            expect((await stockRows()).rows).toEqual(beforeBreak)
            expect(await readLedger()).toEqual(ledgerBeforeBreak)
            const physicalReceipts = async () => (await query(`SELECT *, xmin::text AS tx FROM ${receiptTable}
              WHERE registration_id=$1 ORDER BY record_id`, [registrationId])).rows
            const archived = await receipt()
            const dispatchedRows = await physicalReceipts()
            await fillDispatchedSupplement(project, firstId, { model: 'M1', quantity: 3, batchId, followingBatchId: thirdId })
            await checkHistoricReturn(project, batchId, history.body.data)
            const versions = new Map([[firstId, 3], [finish.body.data.receipt.recordId, 2]])
            const untouched = (row: { id: string }) => !versions.has(row.id)
            expect((await stockRows()).rows.filter(untouched)).toEqual(beforeBreak.filter(untouched))
            expect(await readLedger()).toEqual({ ...ledgerBeforeBreak, receipts: ledgerBeforeBreak.receipts.map(item =>
              ({ ...item, currentVersion: versions.get(item.recordId) ?? item.currentVersion })) })
            expect(await physicalReceipts()).toEqual(dispatchedRows)
            expect(await receipt()).toEqual(archived)
          }
          return
        }
        const manual = { [fieldIdMap.notes]: 'Synthetic sibling reviewed' }
        await transaction(() => patchRecord({ query, sheetId, recordId: other.id, expectedVersion: other.version, changes: manual }))
        const edited = (await stockRows()).rows
        expect(edited.find(row => row.id === other.id)).toMatchObject({ version: other.version + 1, data: manual })
        expect(edited).toContainEqual(prior.find(row => row.id === part.id))
        expect((await send(stale)).statusCode).toBe(409)
        expect((await stockRows()).rows).toEqual(edited)
        expect((await readLedger()).receipts).toHaveLength(1)
        expect(await preview()).toBe(batchId)
        const fresh = await prepare(4)
        expect(fresh.deferredHoldIds).toEqual([])
        const finished = await send(fresh)
        expect(finished).toMatchObject({ statusCode: 200, body: { data: { deferredHoldIds: [], receipt: { quantity: 2 } } } })
        const final = (await stockRows()).rows
        expect(final.filter(row => row.id !== finished.body.data.receipt.recordId)).toEqual(edited)
        const ledger = await readLedger()
        expect(ledger.links).toHaveLength(2)
        expect(ledger.links).toContainEqual(expect.objectContaining({ priorRecordId: other.id, priorRecordVersion: other.version + 1 }))
        expect(ledger.links).toContainEqual(expect.objectContaining({ priorRecordId: part.id, priorRecordVersion: part.version + 1 }))
        expect(ledger.receipts).toHaveLength(2)
        expect(new Set(ledger.receipts.map(entry => entry.sourceLineId)).size).toBe(2)
        for (const entry of ledger.receipts) expect(entry).toMatchObject({ sourceBatchId: batchId, sourceVersion: 2 })
        expect(final).toHaveLength(prior.length + 2)
        expect(final.find(row => row.id === finished.body.data.receipt.recordId)).toMatchObject({ version: 1,
          data: { [fieldIdMap.componentCode]: 'OTHER', [fieldIdMap.totalQuantity]: 2 } })
        const history = await readBatch(batchId, 'dispatch-history')
        expect(history.body.data).toMatchObject({ snapshotVersion: 2, dispatchedCount: 2, rows: expect.arrayContaining([
          expect.objectContaining({ componentCode: 'PART', receivedQuantity: 5, dispatchedQuantity: 3 }),
          expect.objectContaining({ componentCode: 'OTHER', receivedQuantity: 4, dispatchedQuantity: 2 }),
        ]) })
        return
      }
      // The hold always refers to the completed original. Only the chosen comparison group
      // changes. The selection and its fingerprint must come back from the registered route.
      const receive = async (version: 2 | 3, mode: 'supplement' | 'independent', previous: typeof prior) => {
        const received = version === 2 ? 5 : 6
        const basis = version === 2 ? 2 : 5
        const quantity = mode === 'independent' ? received : received - basis
        data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = String(received)
        const next = await post('dry-run', {})
        expect(next.statusCode, JSON.stringify(next.body.error)).toBe(200)
        expect((await stockRows()).rows).toEqual(previous)
        const archives = await receipt()
        expect(archives).toHaveLength(version)
        expect(archives).toContainEqual(captured[0])
        expect(new Set(archives.map(row => row.source_batch_id)).size).toBe(version)
        expect(new Set(archives.map(row => row.source_content_digest)).size).toBe(version)
        const batch = archives.find(row => Number(row.source_version) === version)
        if (!batch || typeof batch.source_batch_id !== 'string') throw new Error(`Missing physical BOM pointer for batch ${version}`)
        // The third order compares against the second, independent demand. A note edit
        // changes the original held record version without changing either physical BOM.
        let beforeDispatch = previous
        let anchorVersion = part.version + 1
        const readSelection = async () => {
          const page = await review('GET', 'change-plans/current')
          expect(page.statusCode, JSON.stringify(page.body.error)).toBe(200)
          const { proposal, refresh, selectedDispatch } = page.body.data
          expect(proposal.sourceContentDigest).toBe(batch.source_content_digest)
          const { holds } = await governance.consult({ tenantId, projectNo, sheetId })
          expect(holds).toMatchObject([{ kind: 'content_change', detail: { recordId: part.id,
            recordVersion: anchorVersion, fields: { rawQuantity: { before: 2, after: received }, totalQuantity: { before: 2, after: received } },
          } }])
          expect(proposal.holdIds).toEqual([holds[0].id])
          expect(selectedDispatch).toMatchObject({ holds: [{ holdId: holds[0].id, sourceQuantity: received }] })
          const [{ holdId, candidates }] = selectedDispatch.holds
          expect(candidates.map((option: { basis: number; delta: number }) => [option.basis, option.delta])
            .sort(([a]: number[], [b]: number[]) => a - b)).toEqual(version === 2 ? [[2, 3]] : [[2, 4], [5, 1]])
          const chosen = candidates.find((option: { basis: number }) => option.basis === basis)
          if (version === 3) {
            expect(chosen).toMatchObject({ basisLabel: '第 2 批独立需求', selection: { comparisonFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) } })
          }
          const read = await review('GET', 'holds')
          expect(read.statusCode, JSON.stringify(read.body.error)).toBe(200)
          const request = { confirmProjectNo: projectNo, holdIds: proposal.holdIds,
            holdSetFingerprint: proposal.holdSetFingerprint, planFingerprint: proposal.planFingerprint,
            sourceContentDigest: proposal.sourceContentDigest, decisionVersion: refresh.decisionVersion,
            readReceipt: read.body.data.readReceipt.id, deferredHoldIds: [],
            disposition: { holdId, mode, ...(mode === 'supplement' ? { comparisonSelection: chosen.selection } : {}) } }
          return { request, holdId }
        }
        if (version === 3 && secondMode === 'independent with note edit') {
          const stale = await readSelection()
          const note = { [fieldIdMap.notes]: 'Synthetic original checked again' }
          await transaction(() => patchRecord({ query, sheetId, recordId: part.id, expectedVersion: anchorVersion, changes: note }))
          anchorVersion++
          beforeDispatch = (await stockRows()).rows
          expect(beforeDispatch.find(row => row.id === part.id)).toMatchObject({ version: anchorVersion, data: { ...completed, ...note } })
          expect(beforeDispatch.filter(row => row.id !== part.id)).toEqual(previous.filter(row => row.id !== part.id))
          const ledgerBeforeRetry = await readLedger()
          const refused = await review('POST', 'change-plans/dispatch-selected', stale.request)
          expect(refused).toMatchObject({ statusCode: 409, body: { error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } })
          expect((await stockRows()).rows).toEqual(beforeDispatch)
          expect(await readLedger()).toEqual(ledgerBeforeRetry)
          expect(await receipt()).toEqual(archives)
          expect((await readBatch(batch.source_batch_id, 'dispatch-history')).body.data).toMatchObject({ dispatchedCount: 0, rows: [] })
          const repeated = await post('dry-run', {})
          expect(repeated.statusCode, JSON.stringify(repeated.body.error)).toBe(200)
          const reobserved = await receipt()
          expect(reobserved).toHaveLength(version)
          expect(reobserved.find(row => Number(row.source_version) === version)).toMatchObject({
            source_batch_id: batch.source_batch_id, source_content_digest: batch.source_content_digest,
          })
          expect((await stockRows()).rows).toEqual(beforeDispatch)
        }
        const beforeSelection = await readBatch(batch.source_batch_id, 'dispatch-history')
        expect(beforeSelection.body.data).toEqual({ snapshotBatchId: batch.source_batch_id, snapshotVersion: version,
          dispatchedCount: 0, rows: [] })
        const pending = await readBatch(batch.source_batch_id, 'received-lines')
        expect(pending.statusCode, JSON.stringify(pending.body.error)).toBe(200)
        expect(pending.body.data).toMatchObject({ snapshotBatchId: batch.source_batch_id, snapshotVersion: version, receivedCount: 2 })
        const receivedPart = pending.body.data.rows.find((row: { componentCode: string }) => row.componentCode === 'PART')
        expect(receivedPart).toMatchObject({ snapshotLineId: expect.any(String), specification: 'M1', designUnit: '件', receivedQuantity: received })
        const { request, holdId } = await readSelection()
        const sent = await review('POST', 'change-plans/dispatch-selected', request)
        expect(sent.statusCode).toBe(200)
        // Discard the response body in this branch. Only the batch history can identify the issued row.
        const recoverFromHistory = version === 3 && secondMode === 'independent'
        if (recoverFromHistory) {
          expect(await review('GET', 'holds')).toMatchObject({ statusCode: 200, body: { data: { page: { holds: [] } } } })
        }
        const history = await readBatch(batch.source_batch_id, 'dispatch-history')
        expect(history).toMatchObject({ statusCode: 200, body: { data: {
          snapshotBatchId: batch.source_batch_id, snapshotVersion: version, dispatchedCount: 1,
          registeredTarget: { projectNo, sheetId, registrationId },
          rows: [{ recordId: expect.any(String), mode, componentCode: 'PART', designUnit: '件', snapshotLineId: receivedPart.snapshotLineId,
            receivedQuantity: received, comparisonQuantity: mode === 'supplement' ? basis : null, dispatchedQuantity: quantity,
            ...(version === 3 ? { comparisonBasisBatchVersion: 2 } : {}) }],
        } } })
        const { recordId } = history.body.data.rows[0]
        if (!recoverFromHistory) expect(sent.body.data).toMatchObject({ state: 'selection_applied', deferredHoldIds: [],
          selectedHoldIds: [holdId], receipt: { recordId, mode, quantity, replayed: false } })
        const after = (await stockRows()).rows
        expect(after).toHaveLength(previous.length + 1)
        expect(after.filter(row => row.id !== recordId)).toEqual(beforeDispatch)
        const added = after.find(row => row.id === recordId)
        expect(added).toMatchObject({ version: 1, data: {
          [fieldIdMap.componentCode]: 'PART', [fieldIdMap.totalQuantity]: quantity, [fieldIdMap.componentSpec]: 'M1',
        } })
        for (const field of Object.keys(completed)) expect(added?.data).not.toHaveProperty(field)
        const ledger = await readLedger()
        expect(ledger.receipts).toHaveLength(version - 1)
        expect(ledger.links).toHaveLength(version - 1)
        const link = ledger.links.find(entry => entry.recordId === recordId)
        expect(link).toMatchObject({ holdId, sourceLineId: receivedPart.snapshotLineId, sourceContentDigest: batch.source_content_digest,
          sourceBatchId: batch.source_batch_id, sourceVersion: version, priorRecordId: part.id, priorRecordVersion: anchorVersion })
        const record = ledger.receipts.find(entry => entry.recordId === recordId)
        expect(record).toMatchObject({ recordId, mode, quantity, sourceVersion: version, sourceQuantity: received,
          sourceBatchId: batch.source_batch_id, sourceLineId: link?.sourceLineId })
        return { after, record, request, snapshotBatchId: batch.source_batch_id, history: history.body.data }
      }
      const supplement = secondMode === 'supplement with two-role fill'
      const second = await receive(2, supplement ? 'supplement' : 'independent', prior)
      if (supplement) {
        const { recordId } = second.history.rows[0]
        expect(recordId).toBe(second.record?.recordId)
        const readArchives = async () => {
          const batches = []
          for (const id of [captured[0].source_batch_id, second.snapshotBatchId]) {
            const lines = await readBatch(id, 'received-lines')
            expect(lines.statusCode).toBe(200)
            batches.push(lines.body.data)
          }
          const dispatched = await query(`SELECT *, xmin::text AS tx FROM ${receiptTable} WHERE registration_id=$1`, [registrationId])
          expect(dispatched.rows).toHaveLength(1)
          return { batches, sources: await receipt(), dispatched: dispatched.rows }
        }
        const before = await readArchives()
        expect(second.record).toMatchObject({ recordVersion: 1, currentVersion: 1 })
        await fillDispatchedSupplement(project, recordId, { model: 'M1', quantity: 3, batchId: second.snapshotBatchId })
        const filled = (await stockRows()).rows
        expect(filled.filter(row => row.id !== recordId)).toEqual(prior)
        expect(filled.find(row => row.id === recordId)).toMatchObject({ version: 3, data: {
          [fieldIdMap.totalQuantity]: 3, [fieldIdMap.notes]: 'Synthetic plan', [fieldIdMap.leadTimeDays]: 0,
        } })
        expect(await readArchives()).toEqual(before)
        expect((await readLedger()).receipts).toEqual([{ ...second.record, currentVersion: 3 }])
        expect((await readBatch(second.snapshotBatchId, 'dispatch-history')).body.data).toEqual(second.history)
      } else {
        const third = await receive(3, 'supplement', second.after)
        expect(third.record?.demandId).toBe(second.record?.demandId)
        expect(third.after.filter(row => row.data[fieldIdMap.componentCode] === 'PART')
          .map(row => row.data[fieldIdMap.totalQuantity]).sort()).toEqual([1, 2, 5])
        expect((await readBatch(second.snapshotBatchId, 'dispatch-history')).body.data).toEqual(second.history)
        expect((await review('POST', 'change-plans/dispatch-selected', third.request)).statusCode).not.toBe(200)
        expect((await stockRows()).rows).toEqual(third.after)
        expect((await readLedger()).receipts).toHaveLength(2)
        // The project reader has only live stock-prep grants and learns the batch id from the list.
        const { reader, listBatches, detail } = await batchReader(project)
        const listed = await listBatches()
        expect(listed.statusCode, JSON.stringify(listed.body.error)).toBe(200)
        expect(listed.body.data).toEqual({ batches: [
          { snapshotBatchId: third.snapshotBatchId, snapshotVersion: 3 },
          { snapshotBatchId: second.snapshotBatchId, snapshotVersion: 2 },
          { snapshotBatchId: captured[0].source_batch_id, snapshotVersion: 1 },
        ], page: { index: 0, next: null } })
        const [{ snapshotBatchId }] = listed.body.data.batches
        const incoming = await detail(snapshotBatchId, 'received-lines')
        expect(incoming.statusCode, JSON.stringify(incoming.body.error)).toBe(200)
        expect(incoming.body.data).toMatchObject({ snapshotBatchId, snapshotVersion: 3, rows: expect.arrayContaining([
          expect.objectContaining({ componentCode: 'PART', receivedQuantity: 6 }),
        ]) })
        expect(incoming.body.data).not.toHaveProperty('registeredTarget')
        const dispatched = await detail(snapshotBatchId, 'dispatch-history')
        expect(dispatched.statusCode, JSON.stringify(dispatched.body.error)).toBe(200)
        expect(dispatched.body.data).toEqual(third.history)
        expect(dispatched.body.data.registeredTarget).toEqual({ projectNo, sheetId, registrationId })
        expect(dispatched.body.data.rows[0].recordId).toBe(third.record?.recordId)
        const changes = await detail(snapshotBatchId, 'changes')
        expect(changes.statusCode, JSON.stringify(changes.body.error)).toBe(200)
        expect(changes.body.data).not.toHaveProperty('registeredTarget')
        expect(changes.body.data).toMatchObject({ snapshotBatchId, snapshotVersion: 3, baseSnapshotVersion: 2,
          counts: { added: 0, removed: 0, increased: 1, decreased: 0, specChanged: 0 }, reviewCount: 0,
          rows: [{ componentCode: 'PART', beforeQuantity: 5, afterQuantity: 6, changes: ['increased'] }] })
        if (secondMode === 'independent') {
          // A delayed retry of the recovered dispatch must leave the next intake open.
          data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = '7'
          expect((await post('dry-run', {})).statusCode).toBe(200)
          const archives = await receipt()
          expect(archives).toHaveLength(4)
          const fourth = archives[3]
          const current = await project.readAdvice()
          expect(current.proposal.sourceContentDigest).toBe(fourth.source_content_digest)
          expect(current.selectedDispatch.holds).toMatchObject([{ sourceQuantity: 7 }])
          expect(third.request.holdIds).not.toContain(current.selectedDispatch.holds[0].holdId)
          const ledger = await readLedger()
          const issued = async () => (await query(`SELECT *, xmin::text AS tx FROM ${receiptTable}
            WHERE registration_id=$1 ORDER BY record_id`, [registrationId])).rows
          const beforeRetry = await issued()
          expect(beforeRetry).toHaveLength(2)
          expect((await review('POST', 'change-plans/dispatch-selected', third.request)).statusCode).toBe(409)
          const afterRetry = await project.readAdvice()
          expect(afterRetry.proposal).toEqual(current.proposal)
          expect(afterRetry.selectedDispatch.holds).toEqual(current.selectedDispatch.holds)
          expect((await stockRows()).rows).toEqual(third.after)
          expect(await readLedger()).toEqual(ledger)
          expect(await issued()).toEqual(beforeRetry)
          expect(await receipt()).toEqual(archives)
          expect((await detail(snapshotBatchId, 'dispatch-history')).body.data).toEqual(third.history)
          expect((await detail(fourth.source_batch_id, 'dispatch-history')).body.data).toEqual({
            snapshotBatchId: fourth.source_batch_id, snapshotVersion: 4, dispatchedCount: 0, rows: [],
          })
        }
        await query('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [reader.id, tenantId])
        for (const result of [await listBatches(), await detail(snapshotBatchId, 'received-lines'),
          await detail(snapshotBatchId, 'dispatch-history'), await detail(snapshotBatchId, 'changes')]) {
          expect(result.statusCode).toBe(403)
          expect(result.body.data).toBeUndefined()
        }
        await query('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [operator, tenantId])
        const denied = await readBatch(second.snapshotBatchId, 'received-lines')
        expect(denied.statusCode, JSON.stringify(denied.body.error)).toBe(403)
        expect(denied.body.data).toBeUndefined()
      }
    } finally { vi.unstubAllEnvs() }
  })

  it('dispatches 2 to 5 through the runtime using the original execution journal and two physical archives', async () => {
    const s = await selectionFixture({ includeDeferred: false, runtimeHost: true })
    await s.releaseFixtureLease()
    const { w } = s
    const archive = await archiveFixture(w, false)
    const scope = { ...s.ctx.scope, registrationId: s.ctx.registrationId }
    const parameters = { projectNo: scope.projectNo }
    const tableActions = requirePlugin(lib + '/stock-preparation-table-actions.cjs')
    const { createSelectedRuntimeSource } = requirePlugin(lib + '/stock-preparation-selected-runtime-source.cjs')
    const { expandPlmProjectBom, PLM_STOCK_PREPARATION_BOM_READ_PLAN: base } = requirePlugin(lib + '/stock-preparation-bom-expansion.cjs')
    const fixture = requirePlugin(lib + '/../__tests__/support/stock-preparation-continuation-fixtures.cjs')
    const { createSourceAdapter } = requirePlugin(lib + '/../__tests__/support/stock-preparation-demand-evidence-golden-harness.cjs')
    const readPlan = { ...base, part: { ...base.part, specField: 'Spec', designUnitField: 'Unit' } }
    const action = { ...tableActions.normalizeStockPreparationActionConfig({ actionId: PLM_STOCK_PREPARATION_ACTION_ID,
      target: { ...w.target, keyField: 'idempotencyKey' }, source: { externalSystemId: 'synthetic-plm', readPlan } }),
      target: w.target, projectTarget: { status: 'active', projectNo: scope.projectNo } }
    const expand = async (qty: number) => {
      const data = fixture.project({ ...parameters, orders: [{ part: 'root', qty }], boms: { root: [{ part: 'part', usage: 1 }] },
        parts: [fixture.part('root', 'ROOT', 'Assembly', { Material: 'Synthetic', Spec: 'ROOT-MODEL', Unit: '件' }),
          fixture.part('part', 'PART', 'Synthetic-part', { Material: 'Synthetic', SysVer: 'v1', Spec: 'M1', Unit: '件' })] })
      const expanded = await expandPlmProjectBom({ ...parameters, sourceAdapter: createSourceAdapter(data), readPlan, demandEvidence: true })
      expect(expanded.demandEvidence.completeness.status).toBe('complete')
      expect(expanded.rows).toMatchObject([{ totalQuantity: qty }, { totalQuantity: qty, rawQuantity: 1, designUnit: '件' }])
      return expanded
    }
    const initial = await expand(2)
    const expansion = await expand(5)
    const input = { scope, parameters, action, actorId, expansion, generationToken: s.input.writeFence.generationToken,
      sourceContentDigest: tableActions.stockPreparationSourceContentDigest(
        tableActions.__internals.buildSourceContentRevision({ action, parameters, expansion })) }
    const adapter = createSelectedRuntimeSource({ db: s.db, ...archive,
      runArchiveWithin: s.host.runArchiveWithin, readScopes: s.host.readScopes })
    await seedOperator(scope.tenantId, actorId)
    const { createSelectedRuntimeDispatch } = requirePlugin(lib + '/stock-preparation-selected-runtime-dispatch.cjs')
    const { createSelectedOriginalArchive } = requirePlugin(lib + '/stock-preparation-selected-original-archive.cjs')
    const { buildExecutionIntent } = requirePlugin(lib + '/stock-preparation-execution-intent.cjs')
    const { sandboxOriginalReceiptRules, bomReviewReceipts } = requirePlugin(lib + '/stock-preparation-bom-review-receipts.cjs')
    const originalArchive = createSelectedOriginalArchive(archive)
    await query(`UPDATE integration_stock_prep_project_target
      SET pilot_enabled_at=now(), pilot_enabled_by=$2, pilot_readiness_version=1
      WHERE id=$1 AND tenant_id=$3 AND sheet_id=$4 AND status='active'`, [scope.registrationId, actorId, scope.tenantId, scope.sheetId])
    const revision = tableActions.__internals.buildSourceContentRevision({ action, parameters, expansion: initial })
    const digest = tableActions.stockPreparationSourceContentDigest(revision)
    const leaseRunId = randomUUID()
    const { store, projectWriteLock } = s.ctx
    const consult = await s.latestContext()
    await store.reconcileHolds({ ...scope, decisionVersionObserved: consult.consult.decisionVersionObserved, holds: [],
      computation: { lane: 'small_preview', suspended: false, generationToken: input.generationToken, sourceContentDigest: digest } })
    // Seed the first stock update with fixture SQL under a real lease and journal. This exercises
    // the settled receipt path, without running the standard small-apply HTTP entry point.
    const patch = { lastPlmRefreshRunId: leaseRunId, lastPlmRefreshAt: '2026-12-19T08:00:00.000Z', rawQuantity: 1, totalQuantity: 2, componentName: 'Synthetic-part' }
    const plan = { decisions: [{ decision: 'update', idempotencyKey: w.idempotencyKey, patch }] }
    const [prior] = await w.readCurrent()
    const expectedRecords = new Map([[w.idempotencyKey, { id: w.recordId, version: 1, row: prior }]])
    const hash = (text: string) => createHash('sha256').update(text).digest('hex')
    const planDigest = hash(JSON.stringify(plan))
    const intent = buildExecutionIntent({ plan, planDigest, expectedRecords, template })
    const dryRun = { expansion: initial, existingRows: [prior], plan, refresh: { complete: true } }
    const rules = sandboxOriginalReceiptRules({ rules: [], dryRun, externalSystemId: action.source.externalSystemId, sourceContentDigest: digest })
    expect(rules).toHaveLength(1)
    await projectWriteLock.withProjectWriteLease(sheetWriteScopeKey(scope.sheetId),
      { purpose: 'small_apply', runId: leaseRunId, tenantId: scope.tenantId },
      async (guard: { hostWriteFence(): { leaseId: string }; generationToken: string; generation: number; fencingEpoch: number }) => {
        const execution = await store.beginExecution({ ...scope, lane: 'small_apply', intent, planDigest,
          guard: { leaseRunId, leaseId: guard.hostWriteFence().leaseId, generation: guard.generation,
            generationToken: guard.generationToken, fencingEpoch: guard.fencingEpoch },
          tokenRevision: revision, plannedCounts: { update: 1 }, refreshBinding: { continuations: [] },
          startedBy: actorId, prepareBomReviewReceipts: true })
        const physicalPatch = Object.fromEntries(Object.entries(patch).map(([key, value]) => [w.fieldIdMap[key], value]))
        const written = await query('UPDATE meta_records SET data=data || $2::jsonb, version=version+1 WHERE id=$1 AND version=1 RETURNING id',
          [w.recordId, JSON.stringify(physicalPatch)])
        expect(written.rows).toEqual([{ id: w.recordId }])
        const results = [{ decision: 'update', index: 0, status: 'updated', recordId: w.recordId, idempotencyKey: w.idempotencyKey }]
        const receipts = bomReviewReceipts({ rules, dryRun, applyResult: { status: 'succeeded', results }, recordRef: pairing.recordRefOf })
        expect(receipts).toBeDefined()
        await store.finishExecution({ ...scope, executionId: execution.id, status: 'succeeded', written: 1, attemptedWrites: 1,
          bomReviewReceipts: receipts, settlement: { generationToken: guard.generationToken, sourceContentDigest: digest,
            sheetMachineDigest: hash(JSON.stringify(await w.readCurrent())) } })
      })
    const stable = [scope.tenantId, action.actionId, scope.projectNo].join('\n')
    const archiveRevision = hash(JSON.stringify(initial))
    const suffix = hash(stable + '\n' + archiveRevision).slice(0, 32)
    const persistInput = { ...archive, lockTenantId: scope.tenantId, sourceProjectNo: scope.projectNo,
      projectId: 'stockprep_' + hash(stable).slice(0, 32), snapshotBatchId: 'snapshot_' + suffix, syncRunId: 'sync_' + suffix,
      allocateSnapshotVersion: true, expansionResult: initial.rows, readPlan: action.source.readPlan, sourceSystem: action.source.kind }
    const result = await persistStockPreparationSyncRun(persistInput)
    const original = await s.db.transaction(async (trx: object) => {
      const execution = await store.readSelectedOriginalExecutionWithin(trx, { ...scope, leaseRunId })
      expect(execution).toMatchObject({ status: 'succeeded', lane: 'small_apply' })
      return originalArchive.captureWithin(trx, { scope, action, parameters, archiveRevision, expansion: initial,
        writtenSourceContentDigest: digest, persistInput, result, execution, existingRows: await w.readCurrent() })
    })
    expect(original).toEqual({ ok: true })
    const ctx = await s.latestContext()
    const observed = tableActions.observeSelectedDispatchFromArchive({ ...input, action: { ...action, template },
      existingRows: await w.readCurrent(), consult: ctx.consult })
    expect(observed?.plan?.holds).toMatchObject([{ kind: 'content_change', detail: {
      recordId: w.recordId, fields: { totalQuantity: { before: 2, after: 5 } },
    } }])
    const holds = observed.plan.holds
    const binding = await s.reconcileNext(holds, ctx.consult.decisionVersionObserved, input.sourceContentDigest)
    vi.stubEnv(PROJECT_SHEETS_ENABLED_ENV, 'true')
    vi.stubEnv('MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED', 'true')
    try {
      const held = await adapter.capture({ ...input, holds, holdSetFingerprint: binding.holdSetFingerprint })
      expect(held?.snapshotBatch).toMatchObject({ snapshotVersion: 2, projectId: persistInput.projectId })
      const runtime = createSelectedRuntimeDispatch({ db: s.db, host: s.host, currentArchive: adapter, originalArchive })
      expect(runtime).toBeTruthy()
      const { snapshotBatchId } = held.snapshotBatch
      const batches = await listSnapshotBatches({ ...archive, businessProjectId: persistInput.projectId })
      expect(batches.batchCount).toBe(2)
      expect(batches.batches).toEqual(expect.arrayContaining([
        expect.objectContaining({ snapshotVersion: 1, snapshotBatchId: persistInput.snapshotBatchId }),
        expect.objectContaining({ snapshotVersion: 2, snapshotBatchId }),
      ]))
      const route = dispatchRoutes({ ...s, archive: { ...archive, snapshotBatchId } }, runtime, readPlan)
      const current = await route('GET', 'change-plans/current')
      expect(current.statusCode, JSON.stringify(current.body?.error)).toBe(200)
      const { proposal, refresh, selectedDispatch } = current.body.data
      expect(selectedDispatch).toMatchObject({ holds: [{ sourceQuantity: 5, candidates: [{ basis: 2, delta: 3 }] }] })
      const read = await route('GET', 'holds')
      const before = await s.snapshot()
      const sent = await route('POST', 'change-plans/dispatch-selected', { confirmProjectNo: scope.projectNo,
        holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint, planFingerprint: proposal.planFingerprint,
        sourceContentDigest: proposal.sourceContentDigest, decisionVersion: refresh.decisionVersion,
        readReceipt: read.body.data.readReceipt.id, deferredHoldIds: [], disposition: { mode: 'supplement',
          holdId: selectedDispatch.holds[0].holdId, comparisonSelection: selectedDispatch.holds[0].candidates[0].selection } })
      expect(sent).toMatchObject({ statusCode: 200, body: { data: { receipt: { quantity: 3, mode: 'supplement' } } } })
      const after = await s.snapshot()
      expect(after.records.find(row => row.id === w.recordId)).toEqual(before.records[0])
      const { recordId } = sent.body.data.receipt
      expect(after.records.find(row => row.id === recordId)?.data[w.fieldIdMap.totalQuantity]).toBe(3)
      expect(after.receipts).toHaveLength(1)
      expect(after.links).toMatchObject([{ holdId: selectedDispatch.holds[0].holdId, recordId }])
      const history = await route('GET', 'dispatch-history', undefined, { projectId: persistInput.projectId })
      expect(history).toMatchObject({ statusCode: 200, body: { data: {
        snapshotBatchId, snapshotVersion: 2, dispatchedCount: 1,
        rows: [{ recordId, mode: 'supplement', componentCode: 'PART', designUnit: '件',
          snapshotLineId: held.sourcesByKey.get(w.idempotencyKey).snapshotLineId,
          receivedQuantity: 5, comparisonQuantity: 2, dispatchedQuantity: 3 }],
      } } })
      await query('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [actorId, scope.tenantId])
      await expect(s.db.transaction((tx: object) => s.host.readScopes(tx, { ...scope, actorId })))
        .rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_NOT_ALLOWED' })
    } finally { vi.unstubAllEnvs() }
  })

  it('captures a held source into the standard BOM archive once per open review', async () => {
    const { s, w, archive, adapter, tableActions, input, scope, action, parameters, expansion,
      expectedProjectId, rejectPrivateReceipt } = await heldArchiveFixture()
    rejectPrivateReceipt(true)
    await expect(adapter.capture(input)).rejects.toThrow('Synthetic private receipt rejected')
    const visibleAfterAttempt = await listSnapshotBatches({ ...archive, businessProjectId: expectedProjectId })
    expect(visibleAfterAttempt.batchCount).toBe(0)
    await expect(s.db.transaction((trx: object) => adapter.readWithin(trx, { ...scope, ...input }, action))).resolves.toBeNull()
    rejectPrivateReceipt(false)
    const receipt = await adapter.capture(input)
    expect(receipt?.sourcesByKey.get(w.idempotencyKey)?.line.totalQuantity).toBe(5)
    const { snapshotBatchId, projectId } = receipt.snapshotBatch
    const visible = await listSnapshotBatches({ ...archive, businessProjectId: projectId })
    expect(visible.batches).toMatchObject([{ snapshotBatchId, snapshotStatus: 'draft', incomplete: false }])
    expect((await adapter.capture(input)).snapshotBatch.snapshotBatchId).toBe(snapshotBatchId)
    await expect(adapter.capture({ ...input, generationToken: 'stale' })).resolves.toBeNull()

    async function receive(quantity: number) {
      const nextExpansion = { ...expansion,
        rows: expansion.rows.map(row => row.idempotencyKey === w.idempotencyKey ? { ...row, totalQuantity: quantity } : row) }
      const nextHold = { ...input.holds[0], detail: { ...input.holds[0].detail,
        fields: { totalQuantity: { before: 2, after: quantity } } } }
      nextHold.fingerprint = pairing.holdFingerprint(nextHold)
      const digest = tableActions.stockPreparationSourceContentDigest(
        tableActions.__internals.buildSourceContentRevision({ action, parameters, expansion: nextExpansion }),
      )
      const latest = await s.latestContext()
      const reconciled = await s.ctx.store.reconcileHolds({
        ...s.ctx.scope, decisionVersionObserved: latest.consult.decisionVersionObserved, holds: [nextHold],
        computation: { lane: 'small_preview', suspended: true, generationToken: input.generationToken, sourceContentDigest: digest },
      })
      return adapter.capture({ ...input, sourceContentDigest: digest, holdSetFingerprint: reconciled.holdSetFingerprint,
        expansion: nextExpansion, holds: [nextHold] })
    }
    const changed = await receive(6)
    const restored = await receive(5)
    expect(changed?.snapshotBatch.snapshotVersion).toBe(2)
    expect(restored?.snapshotBatch.snapshotVersion).toBe(3)
    expect(new Set([snapshotBatchId, changed?.snapshotBatch.snapshotBatchId, restored?.snapshotBatch.snapshotBatchId]).size).toBe(3)
    expect(restored?.sourceContentDigest).toBe(receipt.sourceContentDigest)
    await expect(s.db.transaction((trx: object) => adapter.readWithin(trx, {
      ...scope, ...input, snapshotBatchId, snapshotVersion: 1,
    }, action))).resolves.toBeNull()
    const originalLine = receipt.sourcesByKey.get(w.idempotencyKey)
    await expect(s.db.transaction((trx: object) => adapter.readHistoryWithin(trx, scope, {
      sourceBatchId: snapshotBatchId, sourceVersion: 1, sourceLineId: originalLine.snapshotLineId,
    }, action))).resolves.toMatchObject({ snapshotBatch: { snapshotBatchId, snapshotVersion: 1 } })
  })

  it('keeps the same archived batch after a partial dispatch and finishes its deferred sibling', async () => {
    const { s, w, archive, adapter, input, scope, action } = await heldArchiveFixture(true)
    const { createSelectedDispatchService, withSelectedDispatchWriteFence } = requirePlugin(lib + '/stock-preparation-selected-dispatch-service.cjs')
    const accepted = await adapter.capture(input)
    expect(accepted).not.toBeNull()
    const { snapshotBatchId, snapshotVersion, projectId } = accepted.snapshotBatch
    const sourceLineByFingerprint = new Map(input.holds.map((hold: { fingerprint: string; detail: { key: string } }) => [
      hold.fingerprint, accepted.sourcesByKey.get(hold.detail.key).snapshotLineId,
    ]))
    async function readProof(hold: { detail: { recordId: string; key: string } }, archived: typeof accepted) {
      const { recordId, key } = hold.detail
      const source = archived?.sourcesByKey.get(key)
      const liveRows = await w.readCurrent()
      const row = liveRows.find((record: { idempotencyKey: string }) => record.idempotencyKey === key)
      if (!source || !row) return null
      const demandId = 'synthetic-demand-' + recordId
      return {
        scope, source, receipts: [], sources: [], target: w.target,
        demands: [{ demandId, activeRecordCount: 1, rows: [
          { ...scope, demandId, recordId, idempotencyKey: key, designUnit: source.line.designUnit, row },
        ] }],
      }
    }
    const runtime = createSelectedDispatchService({
      host: s.host,
      withWriteFence: withSelectedDispatchWriteFence(s.ctx.projectWriteLock, (fence: unknown) => resolvePluginWriteFence(pluginName, fence)),
      async observeWithin() {
        const observed = await s.observe()
        const projected = projectSelectedHolds({
          scope, snapshotBatchId, snapshotVersion, sourceContentDigest: input.sourceContentDigest,
          holds: observed.plan.holds, sourceLineByFingerprint,
          appendReceipts: await readStockPreparationSelectedAppendReceipts(query, scope),
          holdReceipts: await readStockPreparationSelectedHoldReceipts(query, scope),
        })
        return { ...observed, sourceContentDigest: input.sourceContentDigest, plan: {
          ...observed.plan, holds: projected.pending,
          continuation: { ...observed.plan.continuation, holds: { count: projected.pending.length } },
        } }
      },
      async resolveWithin(trx: object,
        binding: StockPreparationSelectedHoldBinding,
        ctx: { consult: { holds: Array<{ id: string; detail: { recordId: string; key: string } }> } }) {
        const saved = await adapter.readWithin(trx, binding, action)
        const hold = ctx.consult.holds.find(h => h.id === binding.selectedHoldIds[0])
        return hold ? readProof(hold, saved) : null
      },
    })
    const allow = async () => true
    async function dispatch(hold: typeof s.selected, deferredHoldIds: string[]) {
      const latest = await s.latestContext()
      const ctx = { ...latest, action }
      const page = await refreshDecisions.readChangePlanCurrent(ctx, {}, allow)
      const { proposal, refresh } = page
      const { readReceipt } = await refreshDecisions.listHolds(ctx, {}, allow)
      const selection = resolveSelectedDemandCandidates(await readProof(hold, accepted)).selected.selection
      return runtime.execute(ctx, {
        confirmProjectNo: scope.projectNo, readReceipt: readReceipt.id,
        holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint, planFingerprint: proposal.planFingerprint,
        sourceContentDigest: proposal.sourceContentDigest, decisionVersion: refresh.decisionVersion, deferredHoldIds,
        disposition: { holdId: hold.id, mode: 'supplement', comparisonSelection: selection },
      }, allow)
    }
    await expect(dispatch(s.selected, [s.deferred.id])).resolves.toMatchObject({
      state: 'selection_applied', selectedHoldIds: [s.selected.id], deferredHoldIds: [s.deferred.id], receipt: { quantity: 3 },
    })
    const pending = await s.latestContext()
    await expect(refreshDecisions.readDeferredSummary(pending)).resolves.toEqual({ openCount: 1, deferredCount: 1 })
    const { createSelectedRuntimeDispatch } = requirePlugin(lib + '/stock-preparation-selected-runtime-dispatch.cjs')
    const reviewRuntime = createSelectedRuntimeDispatch({
      db: s.db, currentArchive: adapter, originalArchive: { readWithin: () => null },
      host: {
        ...s.host,
        resolveWriteFence: (fence: unknown) => resolvePluginWriteFence(pluginName, fence),
        readProjectWithin(_trx: object, _scope: typeof scope, reader: (api: object) => Promise<unknown>) {
          return reader({ async queryRecords() { return (await w.sheetRows()).rows } })
        },
        async readScopes(_trx: object, proofScope: typeof scope) {
          const append = await readStockPreparationSelectedAppendReceipts(query, proofScope)
          return append.ok ? { receipts: append.receipts, links: await readStockPreparationSelectedHoldReceipts(query, proofScope) } : null
        },
      },
    })
    const existingRows = await w.readCurrent()
    expect(existingRows).toHaveLength(3)
    const reviewInput = { action, actorId, scope, existingRows, consult: pending.consult, sourceContentDigest: input.sourceContentDigest }
    const comparison = await reviewRuntime.projectReview(reviewInput)
    expect(comparison).toMatchObject({ ok: true, canApply: false })
    const baseRows = existingRows.filter((row: { idempotencyKey: string }) => !row.idempotencyKey.startsWith('split:'))
    expect(comparison.comparisonRows).toHaveLength(2)
    expect(comparison.comparisonRows[0]).toBe(baseRows[0])
    expect(comparison.comparisonRows[1]).toBe(baseRows[1])
    const projected = await comparison.projectHolds({ holds: input.holds })
    expect(projected.pending.map((hold: { fingerprint: string }) => hold.fingerprint)).toEqual([s.deferred.fingerprint])
    const changed = await reviewRuntime.projectReview({ ...reviewInput, sourceContentDigest: 'f'.repeat(64) })
    expect(changed).toMatchObject({ ok: true, canApply: false, comparisonRows: baseRows })
    expect(changed.projectHolds).toBeUndefined()
    await expect(reviewRuntime.projectReview({ ...reviewInput, existingRows: baseRows })).resolves.toBeNull()
    const next = await refreshDecisions.readChangePlanCurrent({ ...pending, action }, {}, allow)
    const binding = { ...scope, generationToken: input.generationToken, actorId, sourceContentDigest: input.sourceContentDigest,
      holdSetFingerprint: next.proposal.holdSetFingerprint, snapshotBatchId, snapshotVersion }
    await expect(s.db.transaction((trx: object) => adapter.readWithin(trx, binding, action))).resolves
      .toMatchObject({ snapshotBatch: { snapshotBatchId, snapshotVersion } })
    await expect(adapter.capture({ ...input, holdSetFingerprint: next.proposal.holdSetFingerprint,
      holds: input.holds.filter((hold: { fingerprint: string }) => hold.fingerprint === s.deferred.fingerprint) })).resolves
      .toMatchObject({ snapshotBatch: { snapshotBatchId, snapshotVersion } })
    await expect(dispatch(s.deferred, [])).resolves.toMatchObject({
      state: 'selection_applied', selectedHoldIds: [s.deferred.id], deferredHoldIds: [], receipt: { quantity: 2 },
    })
    const completed = await s.latestContext()
    await expect(refreshDecisions.readDeferredSummary(completed)).resolves.toEqual({ openCount: 0, deferredCount: 0 })
    const completedRows = await w.readCurrent()
    const repeated = await reviewRuntime.projectReview({ ...reviewInput, consult: completed.consult, existingRows: completedRows })
    expect(repeated).toMatchObject({ ok: true, canApply: false })
    const replay = await repeated.projectHolds({ holds: input.holds })
    expect(replay).toEqual({ pending: [], processed: input.holds })
    await expect(s.db.transaction((trx: object) => adapter.readWithin(trx, {
      ...binding,
      stateId: completed.consult.state.id,
      stateVersion: completed.consult.state.version,
      holdSetFingerprint: completed.consult.state.holdSetFingerprint,
    }, action))).resolves.toBeNull()
    const visible = await listSnapshotBatches({ ...archive, businessProjectId: projectId })
    expect(visible.batches).toMatchObject([{ snapshotBatchId, snapshotVersion }])
    const history = await readStockPreparationSelectedBatchHistory(query, { ...scope, snapshotBatchId, snapshotVersion })
    expect(history.map(row => row.quantity).sort((a, b) => a - b)).toEqual([2, 3])
  })

  it('compares batch 3 against the receipted independent batch 2, keeping the original held row separate', async () => {
    const { s, w, archive, adapter, tableActions, input, scope, action, parameters, expansion, expectedProjectId } = await heldArchiveFixture()
    const { assembleSelectedRuntimeDemands, resolveSelectedRuntimeComparison } = requirePlugin(lib + '/stock-preparation-selected-runtime-demands.cjs')
    const { readSelectedHistorySources } = requirePlugin(lib + '/stock-preparation-selected-runtime-proof.cjs')
    const { createSelectedDispatchService, withSelectedDispatchWriteFence } = requirePlugin(lib + '/stock-preparation-selected-dispatch-service.cjs')
    const base = { ...archive.base, projectId: expectedProjectId, snapshotBatchId: 'original-' + randomUUID(),
      syncRunId: 'original-run-' + randomUUID(), expansionResult: { ...expansion,
        rows: expansion.rows.map(row => row.idempotencyKey === w.idempotencyKey ? { ...row, totalQuantity: 2 } : row),
      } }
    await persistStockPreparationSyncRun(base)
    const baseLine = planBomSnapshotSyncRun(base).snapshotLines.find((line: { childDrawingNo: string }) => line.childDrawingNo === 'PART')
    const readOriginal = () => readSelectedDispatchSnapshotSource({ ...archive, scope, businessProjectId: expectedProjectId,
      snapshotBatchId: base.snapshotBatchId, snapshotVersion: 1, snapshotLineId: baseLine.snapshotLineId,
      idempotencyKey: w.idempotencyKey, expansionResult: base.expansionResult })
    const second = await adapter.capture(input)
    expect(second?.snapshotBatch.snapshotVersion).toBe(2)
    let active = input
    let suppressOrigin = false
    let attempted = 0
    const host = { ...s.host, async appendAndLink(...args: Parameters<typeof s.host.appendAndLink>) {
      attempted++
      if (suppressOrigin) {
        // Synthetic fault after the locked comparison, inside the transaction that must abort.
        const removed = await query('DELETE FROM integration_stock_prep_selected_hold_receipt WHERE registration_id=$1 RETURNING hold_id',
          [scope.registrationId])
        expect(removed.rows).toHaveLength(1)
      }
      return s.host.appendAndLink(...args)
    } }
    async function proofWithin(trx: object, binding: object, hold: typeof s.selected) {
      const captured = await adapter.readWithin(trx, binding, action)
      const source = captured?.sourcesByKey.get(w.idempotencyKey)
      const prior = await readOriginal()
      if (!source || !prior.ok) throw new Error('Archive proof unavailable')
      const appendReceipts = await readStockPreparationSelectedAppendReceipts(query, scope)
      if (!appendReceipts.ok) throw new Error('Append ledger unavailable')
      const holdReceipts = await readStockPreparationSelectedHoldReceipts(query, scope)
      const sources = await readSelectedHistorySources({ trx, scope, action, captured, ledger: appendReceipts, currentArchive: adapter })
      const evidence = { scope, source, originalSource: prior.source, hold, existingRows: await w.readCurrent(),
        appendReceipts, holdReceipts, sources, sourceContentDigest: captured.sourceContentDigest }
      const joined = assembleSelectedRuntimeDemands(evidence)
      if (!joined.ok) throw new Error('Demand ledger refused ' + joined.code)
      return { ...joined, target: w.target, alternateComparison(selection?: object) {
        if (!appendReceipts.receipts.length) return null
        const result = resolveSelectedRuntimeComparison(evidence, selection)
        if (selection) return result
        if (!result.ok) throw new Error('Comparison refused ' + result.code)
        return { candidates: result.candidates.filter((c: { demandId: string }) => c.demandId === appendReceipts.receipts[0].demandId) }
      } }
    }
    const readProof = async () => {
      const latest = await s.latestContext()
      return s.db.transaction((trx: object) => proofWithin(trx, { ...scope, ...active }, latest.consult.holds[0]))
    }
    const dispatch = createSelectedDispatchService({
      host, readProof,
      withWriteFence: withSelectedDispatchWriteFence(s.ctx.projectWriteLock, (fence: unknown) => resolvePluginWriteFence(pluginName, fence)),
      async observeWithin() {
        const observed = await s.observe()
        return { ...observed, sourceContentDigest: active.sourceContentDigest, plan: { ...observed.plan, holds: active.holds } }
      },
      async resolveWithin(trx: object, binding: StockPreparationSelectedHoldBinding, ctx: typeof s.ctx) {
        const held = ctx.consult.holds.find((h: { id: string }) => h.id === binding.selectedHoldIds[0])
        return held ? proofWithin(trx, binding, held) : null
      },
    })
    const route = dispatchRoutes({ ...s, archive }, dispatch)
    async function request(mode: 'independent' | 'supplement') {
      const page = await route('GET', 'change-plans/current')
      expect(page.statusCode, JSON.stringify(page.body?.error)).toBe(200)
      const { proposal, refresh, selectedDispatch } = page.body.data
      const { holdId, candidates } = selectedDispatch.holds[0]
      const holds = await route('GET', 'holds')
      const alternate = candidates.find((c: { basis: number }) => c.basis === 5)
      if (mode === 'supplement') {
        expect(candidates.map((c: { basis: number }) => c.basis).sort()).toEqual([2, 5])
        expect(alternate).toMatchObject({ basis: 5, delta: 1, selection: { comparisonFingerprint: expect.any(String) } })
      }
      return { confirmProjectNo: scope.projectNo, holdIds: proposal.holdIds, holdSetFingerprint: proposal.holdSetFingerprint,
        planFingerprint: proposal.planFingerprint, sourceContentDigest: proposal.sourceContentDigest, decisionVersion: refresh.decisionVersion,
        readReceipt: holds.body.data.readReceipt.id, deferredHoldIds: [], disposition: { holdId, mode,
          ...(mode === 'supplement' ? { comparisonSelection: alternate.selection } : {}) } }
    }
    vi.stubEnv(PROJECT_SHEETS_ENABLED_ENV, 'true')
    try {
      const original = (await w.sheetRows()).rows[0]
      const send = (body: object) => route('POST', 'change-plans/dispatch-selected', body)
      const first = await send(await request('independent'))
      expect(first.statusCode, JSON.stringify(first.body?.error)).toBe(200)
      expect(first.body.data.receipt).toMatchObject({ mode: 'independent', quantity: 5 })
      const latest = await s.latestContext()
      const nextExpansion = { ...expansion, rows: expansion.rows.map(row => row.idempotencyKey === w.idempotencyKey ? { ...row, totalQuantity: 6 } : row) }
      const nextHold = { ...input.holds[0], detail: { ...input.holds[0].detail, fields: { totalQuantity: { before: 2, after: 6 } } } }
      nextHold.fingerprint = pairing.holdFingerprint(nextHold)
      const digest = tableActions.stockPreparationSourceContentDigest(
        tableActions.__internals.buildSourceContentRevision({ action, parameters, expansion: nextExpansion }),
      )
      const reconciled = await s.reconcileNext([nextHold], latest.consult.decisionVersionObserved, digest)
      active = { ...input, expansion: nextExpansion, holds: [nextHold], sourceContentDigest: digest, holdSetFingerprint: reconciled.holdSetFingerprint }
      const third = await adapter.capture(active)
      expect(third?.snapshotBatch.snapshotVersion).toBe(3)
      const stale = await request('supplement')
      stale.disposition.comparisonSelection.comparisonFingerprint = '0'.repeat(64)
      const untouched = await s.snapshot()
      expect((await send(stale)).statusCode).toBe(409)
      expect(attempted).toBe(1)
      expect(await s.snapshot()).toEqual(untouched)
      const failed = await request('supplement')
      const before = await s.snapshot()
      suppressOrigin = true
      expect((await send(failed)).statusCode).not.toBe(200)
      expect(attempted).toBe(2)
      expect(await s.snapshot()).toEqual(before)
      suppressOrigin = false
      const retry = await request('supplement')
      const sent = await send(retry)
      expect(sent.statusCode, JSON.stringify(sent.body?.error)).toBe(200)
      expect(sent.body.data.receipt).toMatchObject({ mode: 'supplement', quantity: 1, replayed: false })
      const after = await s.snapshot()
      expect(after.records).toHaveLength(3)
      expect(after.records.filter(row => row.id !== sent.body.data.receipt.recordId)).toEqual(before.records)
      expect(after.records.find(row => row.id === original.id)).toEqual(original)
      expect(after.records.map(row => row.data[w.fieldIdMap.totalQuantity]).sort()).toEqual([1, 2, 5])
      expect(after.links).toHaveLength(2)
      for (const [index, captured] of [second, third].entries()) {
        const { snapshotBatchId, snapshotVersion } = captured.snapshotBatch
        const sourceLineId = captured.sourcesByKey.get(w.idempotencyKey).snapshotLineId
        expect(after.links[index]).toMatchObject({ sourceBatchId: snapshotBatchId, sourceVersion: snapshotVersion,
          sourceLineId, priorRecordId: original.id, priorRecordVersion: original.version })
        const history = await readStockPreparationSelectedBatchHistory(query, { ...scope, snapshotBatchId, snapshotVersion })
        expect(history).toMatchObject([{ quantity: index ? 1 : 5, ...(index ? { comparisonBasisBatchVersion: 2 } : {}) }])
      }
      expect((await send(retry)).statusCode).not.toBe(200)
      expect(attempted).toBe(3)
      expect((await w.sheetRows()).rows).toEqual(after.records)
      expect((await w.receipts()).rows).toHaveLength(2)
    } finally { vi.unstubAllEnvs() }
  })

  async function archivedSelectionFixture(modelIncrement = false) {
    const s = await selectionFixture({ includeDeferred: !modelIncrement, modelIncrement })
    const { assembleSelectedRuntimeDemands } = requirePlugin(lib + '/stock-preparation-selected-runtime-demands.cjs')
    const { w } = s
    const scope = { ...s.ctx.scope, registrationId: s.ctx.registrationId }
    const archive = await archiveFixture(w)
    const readSource = () => readSelectedDispatchSnapshotSource({
      ...archive,
      scope,
      snapshotVersion: w.input.sourceVersion,
      snapshotLineId: w.input.sourceLineId,
      idempotencyKey: w.idempotencyKey,
      expansionResult: w.archive.planInput.expansionResult,
    })
    const readProof = async () => {
      const result = await readSource()
      if (!result.ok) throw new Error(`Archived source proof refused: ${result.code}`)
      const baseLine = planBomSnapshotSyncRun(archive.base).snapshotLines.find(
        (line: { childDrawingNo: string }) => line.childDrawingNo === 'PART',
      )
      const original = await readSelectedDispatchSnapshotSource({
        ...archive, scope, snapshotBatchId: archive.baseSnapshotBatchId, snapshotVersion: 1,
        snapshotLineId: baseLine?.snapshotLineId, idempotencyKey: w.idempotencyKey, expansionResult: archive.base.expansionResult,
      })
      if (!original.ok) throw new Error(`Original archived source proof refused: ${original.code}`)
      const evidence = assembleSelectedRuntimeDemands({
        scope, source: result.source, originalSource: original.source, hold: s.selected, existingRows: await w.readCurrent(),
        appendReceipts: await readStockPreparationSelectedAppendReceipts(query, scope),
        holdReceipts: await readStockPreparationSelectedHoldReceipts(query, scope), sources: [],
      })
      if (!evidence.ok) throw new Error(`Demand ledger refused: ${evidence.code}`)
      return evidence
    }
    return { ...s, archive, readProof }
  }

  function dispatchRoutes(s: Omit<Awaited<ReturnType<typeof archivedSelectionFixture>>, 'readProof'>, dispatch: unknown, readPlan?: object) {
    const routes = new Map<string, unknown>()
    const { tenantId, projectNo } = s.ctx.scope
    registerIntegrationRoutes({
      context: {
        api: {
          http: { addRoute(method: string, path: string, handler: unknown) { routes.set(`${method} ${path}`, handler) } },
          multitable: { provisioning: s.archive.provisioning, records: s.archive.recordsApi },
        },
        config: {
          stockPreparationTableActions: [{
            actionId: PLM_STOCK_PREPARATION_ACTION_ID,
            source: { externalSystemId: 'synthetic-plm', kind: 'data-source:sql-readonly', readPlan },
            target: { ...s.w.target, keyField: 'idempotencyKey' },
          }],
        },
        storage: new Map(),
      },
      services: {
        ...baseServices({ async read() { throw new Error('This scenario uses persisted synthetic BOM records') } }),
        stockPreparationAuditStore: s.ctx.audit,
        stockPreparationProjectTargetStore: s.projectTargetStore,
        stockPreparationRefreshGovernance: s.governance,
        stockPreparationContinuationStore: s.ctx.store,
        stockPreparationProjectWriteLock: s.ctx.projectWriteLock,
        stockPreparationSelectedDispatch: dispatch,
        stockPreparationSelectedDispatchHistory: {
          transaction: s.db.transaction,
          readWithin: 'resolveWriteFence' in s.host ? s.host.readBatchHistory
            : (_trx: object, input: Parameters<typeof readStockPreparationSelectedBatchHistory>[1]) =>
              readStockPreparationSelectedBatchHistory(query, input),
        },
        tenantPrincipalDirectory: {
          async verifyTenantMembership(input: { tenantId: string; userId: string }) {
            return { member: input.tenantId === tenantId && input.userId === actorId }
          },
        },
      },
    })
    return (method: 'GET' | 'POST', suffix: string, body?: object, queryInput?: object) => callRegisteredRoute(
      routes, method, '/api/integration/stock-preparation/' + (suffix === 'dispatch-history'
        ? 'snapshot-batches/:snapshotBatchId/dispatch-history'
        : 'projects/:projectNo/refresh/' + suffix),
      { body, user: { id: actorId, tenantId, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] },
        authenticatedTenantId: tenantId, params: { projectNo, snapshotBatchId: s.archive.snapshotBatchId }, query: queryInput },
    )
  }

  it('loads the registered change plan and reads the original BOM proof from PostgreSQL', async () => {
    const s = await archivedSelectionFixture()
    vi.stubEnv(PROJECT_SHEETS_ENABLED_ENV, 'true')
    try {
      const route = dispatchRoutes(s, undefined)
      const plans = await route('GET', 'change-plans/current')
      const holds = await route('GET', 'holds')
      expect(plans).toMatchObject({ statusCode: 200, body: { data: { proposal: { holdIds: s.body.holdIds } } } })
      expect(holds).toMatchObject({ statusCode: 200, body: { data: { readReceipt: { id: expect.any(String) } } } })
      const proof = await s.readProof()
      expect(resolveSelectedDemandCandidates(proof)).toMatchObject({
        ok: true, selected: { basis: 2, delta: 3 },
      })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  async function archivedDispatch(s: Awaited<ReturnType<typeof archivedSelectionFixture>>) {
    const { createSelectedDispatchService, withSelectedDispatchWriteFence } = requirePlugin(lib + '/stock-preparation-selected-dispatch-service.cjs')
    await s.releaseFixtureLease()
    return createSelectedDispatchService({
      host: s.host,
      observeWithin: s.observe,
      readProof: (_ctx: unknown, hold: { id: string }) => hold.id === s.selected.id ? s.readProof() : null,
      async resolveWithin() { return { ...await s.readProof(), target: s.w.target } },
      withWriteFence: withSelectedDispatchWriteFence(s.ctx.projectWriteLock, (fence: unknown) => resolvePluginWriteFence(pluginName, fence)),
    })
  }

  it('requires an explicit model increment on the registered route and freezes the archived comparison after manual fill', async () => {
    const s = await archivedSelectionFixture(true)
    const { fieldIdMap: fields } = s.w
    const modelChange = { priorModel: 'M1', receivedModel: 'M2' }
    const dispatch = await archivedDispatch(s)
    vi.stubEnv(PROJECT_SHEETS_ENABLED_ENV, 'true')
    try {
      const route = dispatchRoutes(s, dispatch)
      const plans = await route('GET', 'change-plans/current')
      expect(plans.statusCode, JSON.stringify(plans.body?.error ?? {})).toBe(200)
      const { proposal, refresh, selectedDispatch } = plans.body.data
      expect(selectedDispatch).toMatchObject({ holds: [{ holdId: s.selected.id, sourceQuantity: 6,
        candidates: [{ basis: 4, delta: 2, modelTreatmentRequired: true, modelChange }] }] })
      const readHolds = async () => {
        const holds = await route('GET', 'holds')
        expect(holds.statusCode).toBe(200)
        return holds.body.data.readReceipt.id
      }
      const send = (increment: boolean, readReceipt: string) => {
        return route('POST', 'change-plans/dispatch-selected', {
          confirmProjectNo: s.ctx.scope.projectNo, holdIds: proposal.holdIds,
          holdSetFingerprint: proposal.holdSetFingerprint, planFingerprint: proposal.planFingerprint,
          sourceContentDigest: proposal.sourceContentDigest, decisionVersion: refresh.decisionVersion,
          readReceipt, deferredHoldIds: [],
          disposition: { holdId: s.selected.id, mode: 'supplement', comparisonSelection: selectedDispatch.holds[0].candidates[0].selection,
            ...(increment ? { treatment: 'increment' } : {}) },
        })
      }
      const firstReceipt = await readHolds()
      const before = await s.snapshot()
      expect(before.records).toMatchObject([{ id: s.w.recordId, version: 1, data: {
        [fields.componentSpec]: 'M1', [fields.totalQuantity]: 4, [fields.notes]: 'Synthetic operator note',
        [fields.stockPreparationStatus]: 'completed', [fields.procurementDone]: true, [fields.warehouseDone]: true,
      } }])
      const refused = await send(false, firstReceipt)
      expect(refused.statusCode, JSON.stringify(refused.body?.error ?? {})).toBe(409)
      expect(await s.snapshot()).toEqual(before)
      const sent = await send(true, await readHolds())
      expect(sent).toMatchObject({ statusCode: 200, body: { data: { state: 'selection_applied',
        receipt: { mode: 'supplement', quantity: 2, replayed: false } } } })
      const { recordId } = sent.body.data.receipt
      const after = await s.snapshot()
      expect(after.records).toHaveLength(2)
      expect(after.records.find(row => row.id === s.w.recordId)).toEqual(before.records[0])
      const added = after.records.find(row => row.id === recordId)
      expect(added).toMatchObject({ version: 1, tx: after.receipts[0].tx, data: {
        [fields.componentSpec]: 'M2', [fields.totalQuantity]: 2,
      } })
      for (const field of ['procurementDone', 'warehouseDone', 'stockPreparationStatus', 'notes']) {
        expect(added?.data).not.toHaveProperty(fields[field])
      }
      expect(after.links).toMatchObject([{ holdId: s.selected.id, recordId }])
      const history = await route('GET', 'dispatch-history', undefined, { projectId: s.archive.businessProjectId })
      expect(history).toMatchObject({ statusCode: 200, body: { data: {
        snapshotBatchId: s.archive.snapshotBatchId, snapshotVersion: 2, dispatchedCount: 1,
        rows: [{ snapshotLineId: s.input.sourceLineId, componentCode: 'PART', designUnit: '件', receivedQuantity: 6,
          comparisonQuantity: 4, dispatchedQuantity: 2, recordId, mode: 'supplement', modelChange }],
      } } })
      await query('UPDATE meta_records SET data=data || $2::jsonb, version=version+1 WHERE id=$1',
        [recordId, JSON.stringify({ [fields.notes]: 'Synthetic later fill', [fields.warehouseDone]: true })])
      const filled = await route('GET', 'dispatch-history', undefined, { projectId: s.archive.businessProjectId })
      expect(filled.body.data).toEqual(history.body.data)
    } finally { vi.unstubAllEnvs() }
  })

  it.each([['supplement', 3], ['independent', 5]] as const)(
    'dispatches the %s through the registered route using the verified BOM archive and the native transaction',
    async (mode, quantity) => {
      const s = await archivedSelectionFixture()
      const dispatch = await archivedDispatch(s)
      vi.stubEnv(PROJECT_SHEETS_ENABLED_ENV, 'true')
      try {
        const route = dispatchRoutes(s, dispatch)
        const plans = await route('GET', 'change-plans/current')
        expect(plans.statusCode, JSON.stringify(plans.body?.error ?? {})).toBe(200)
        expect(plans.body.data.selectedDispatch).toMatchObject({
          holds: [{ holdId: s.selected.id, sourceQuantity: 5, allowedModes: ['supplement', 'independent'], candidates: [{ basis: 2, delta: 3 }] }],
        })
        const { proposal, refresh } = plans.body.data
        const holds = await route('GET', 'holds')
        expect(holds.statusCode, JSON.stringify(holds.body?.error ?? {})).toBe(200)
        const candidate = resolveSelectedDemandCandidates(await s.readProof()).selected
        expect(candidate).toMatchObject({ basis: 2, delta: 3 })
        const before = await s.snapshot()
        const sent = await route('POST', 'change-plans/dispatch-selected', {
          confirmProjectNo: s.ctx.scope.projectNo,
          holdIds: proposal.holdIds,
          holdSetFingerprint: proposal.holdSetFingerprint,
          planFingerprint: proposal.planFingerprint,
          sourceContentDigest: proposal.sourceContentDigest,
          decisionVersion: refresh.decisionVersion,
          readReceipt: holds.body.data.readReceipt.id,
          deferredHoldIds: [s.deferred.id],
          disposition: { holdId: s.selected.id, mode,
            ...(mode === 'supplement' ? { comparisonSelection: candidate.selection } : {}) },
        })
        expect(sent).toMatchObject({ statusCode: 200, body: { data: {
          state: 'selection_applied', selectedHoldIds: [s.selected.id], deferredHoldIds: [s.deferred.id],
          receipt: { mode, quantity, replayed: false },
        } } })
        const after = await s.snapshot()
        const { recordId } = sent.body.data.receipt
        expect(after.records.find(row => row.id === s.w.recordId)).toEqual(before.records.find(row => row.id === s.w.recordId))
        const added = after.records.find(row => row.id === recordId)
        expect(added?.data[s.w.fieldIdMap.totalQuantity]).toBe(quantity)
        expect(added?.data[s.w.fieldIdMap.warehouseDone]).toBeUndefined()
        expect(added?.tx).toBe(after.receipts[0].tx)
        expect(after.links).toMatchObject([{ holdId: s.selected.id, recordId }])
        expect(after.holds.find(hold => hold.id === s.deferred.id)).toEqual(before.holds.find(hold => hold.id === s.deferred.id))
        await expect(s.ctx.projectWriteLock.readGeneration(sheetWriteScopeKey(s.ctx.scope.sheetId))).resolves.toMatchObject({
          generationToken: s.input.writeFence.generationToken,
          leaseId: null,
        })
        const history = await route('GET', 'dispatch-history', undefined, { projectId: s.archive.businessProjectId })
        expect(history).toMatchObject({ statusCode: 200, body: { data: {
          snapshotBatchId: s.archive.snapshotBatchId,
          snapshotVersion: 2,
          dispatchedCount: 1,
          rows: [{ snapshotLineId: s.input.sourceLineId, componentCode: 'PART', designUnit: '件', receivedQuantity: 5,
            comparisonQuantity: mode === 'supplement' ? 2 : null, dispatchedQuantity: quantity, recordId, mode }],
        } } })
        // These seeded BOM archives predate the registered intake ledger. Their
        // committed rows remain readable, but cannot identify a live navigation target.
        expect(history.body.data).not.toHaveProperty('registeredTarget')
        await query(`UPDATE meta_records SET data=data || $2::jsonb, version=version+1 WHERE id=$1`,
          [recordId, JSON.stringify({ [s.w.fieldIdMap.notes]: 'Synthetic later fill' })])
        const filled = await route('GET', 'dispatch-history', undefined, { projectId: s.archive.businessProjectId })
        expect(filled.body.data).toEqual(history.body.data)
        const other = await route('GET', 'dispatch-history', undefined, { projectId: 'other-synthetic-project' })
        expect(other.statusCode).toBe(404)
      } finally {
        vi.unstubAllEnvs()
      }
    },
  )

  it('dispatches the final hold without creating a deferral or reusing an old export settlement', async () => {
    const s = await selectionFixture({ includeDeferred: false, priorSettlement: true })
    const before = await s.snapshot()
    expect(before.state[0].settled_at).not.toBeNull()
    expect(s.body.deferredHoldIds).toEqual([])
    await expect(refreshDecisions.inspectSelectedChangePlan(s.ctx, s.body, async () => true))
      .rejects.toMatchObject({ status: 400 })
    expect(await s.snapshot()).toEqual(before)

    let effectCount = 0
    const lifecycle = { snapshotBatchId: s.input.sourceBatchId, snapshotVersion: s.input.sourceVersion,
      lockWriteLeaseWithin: (trx: object) => s.host.lockWriteLeaseWithin(trx, s.input), observeWithin: s.observe,
      async effectWithin(trx: object, binding: StockPreparationSelectedHoldBinding) {
        expect(binding.deferredHoldIds).toEqual([])
        expect(binding.selectedHoldIds).toEqual([s.selected.id])
        const receipt = await s.host.appendAndLink(trx, s.input, binding)
        effectCount++
        return receipt
      },
      verifyEffectWithin(trx: object, binding: StockPreparationSelectedHoldBinding,
        receipt: Awaited<ReturnType<typeof appendStockPreparationSelectedWithin>>) {
        return s.host.verifyLinkWithin(trx, binding, receipt)
      },
    }
    await expect(refreshDecisions.executeSelectedChangePlan(s.ctx, s.body, async () => effectCount === 0, lifecycle))
      .rejects.toMatchObject({ status: 403 })
    expect(effectCount).toBe(1)
    expect(await s.snapshot()).toEqual(before)

    await expect(refreshDecisions.executeSelectedChangePlan(s.ctx, s.body, async () => true, lifecycle))
      .resolves.toMatchObject({ selectedHoldIds: [s.selected.id], deferredHoldIds: [], decisionVersion: s.body.decisionVersion + 1 })
    const after = await s.snapshot()
    expect(after.records).toHaveLength(before.records.length + 1)
    expect(after.receipts).toMatchObject([{ quantity: '3' }])
    expect(after.links).toMatchObject([{ holdId: s.selected.id, operationId: s.input.operationId }])
    expect(after.holds).toMatchObject([{ id: s.selected.id, status: 'resolved', resolution: 'selected_append_applied' }])
    expect(after.state).toMatchObject([{ decision_version: s.body.decisionVersion + 1, last_computation_suspended: true,
      settled_at: null, settled_execution_id: null, settled_generation_token: null,
      settled_sheet_machine_digest: null, settled_source_content_digest: null }])
    expect(after.audits).toHaveLength(before.audits.length + 1)
    expect(after.audits.at(-1)).toMatchObject({ mode: 'selected_change_plan_applied',
      detail: { selectedHoldCount: 1, deferredHoldCount: 0 }, tx: after.receipts[0].tx })

    await expect(refreshDecisions.executeSelectedChangePlan(s.ctx, s.body, async () => true, lifecycle))
      .rejects.toMatchObject({ status: 409 })
    expect(effectCount).toBe(2)
    expect(await s.snapshot()).toEqual(after)
    await s.releaseFixtureLease()
    const latest = await s.latestContext()
    expect(formalSurfaceVerdict(readProjectRefreshState(latest.consult))).toEqual({ allowed: false, reason: 'not_settled' })
    await expect(refreshDecisions.readDeferredSummary(latest)).resolves.toEqual({ openCount: 0, deferredCount: 0 })
  })

  it('resolves only the linked selection, preserving the open deferred item and rolling back on denial', async () => {
    const s = await selectionFixture()
    const before = await s.snapshot()
    let written = false
    const lifecycle = { snapshotBatchId: s.input.sourceBatchId, snapshotVersion: s.input.sourceVersion,
      lockWriteLeaseWithin: (trx: object) => s.host.lockWriteLeaseWithin(trx, s.input),
      observeWithin: s.observe,
      async effectWithin(trx: object, binding: StockPreparationSelectedHoldBinding) {
        expect(binding).toMatchObject({ registrationId: s.input.registrationId, snapshotBatchId: s.input.sourceBatchId,
          snapshotVersion: s.input.sourceVersion, selectedHoldIds: [s.selected.id], deferredHoldIds: [s.deferred.id] })
        expect(binding.holds.find(hold => hold.id === s.selected.id)).toMatchObject({
          recordId: s.input.checks[0].recordId, recordVersion: s.input.checks[0].recordVersion,
        })
        const receipt = await s.host.appendAndLink(trx, s.input, binding)
        expect(receipt).toMatchObject({ quantity: 3, replayed: false, link: { holdId: s.selected.id } })
        written = true
        return receipt
      },
      verifyEffectWithin(trx: object, binding: StockPreparationSelectedHoldBinding,
        receipt: Awaited<ReturnType<typeof appendStockPreparationSelectedWithin>>) {
        return s.host.verifyLinkWithin(trx, binding, receipt)
      },
    }
    await expect(refreshDecisions.executeSelectedChangePlan(s.ctx, { ...s.body, readReceipt: 'unrecognized-receipt' },
      async () => true, lifecycle)).rejects.toMatchObject({ code: refreshDecisions.REFRESH_DECISION_ERROR_CODES.READ_RECEIPT_INCOMPLETE })
    expect(written).toBe(false)
    expect(await s.snapshot()).toEqual(before)
    await expect(refreshDecisions.executeSelectedChangePlan(s.ctx, s.body, async () => true, {
      ...lifecycle, verifyEffectWithin: async () => null,
    })).rejects.toMatchObject({ status: 409 })
    expect(written).toBe(true)
    expect(await s.snapshot()).toEqual(before)
    written = false
    await expect(refreshDecisions.executeSelectedChangePlan(s.ctx, s.body, async () => true, {
      ...lifecycle, observeWithin: async () => ({ ...(await s.observe()), sourceContentDigest: 'different-source' }),
    })).rejects.toMatchObject({ status: 409 })
    expect(written).toBe(false)
    expect(await s.snapshot()).toEqual(before)
    await expect(refreshDecisions.executeSelectedChangePlan(s.ctx, s.body, async () => true, {
      ...lifecycle,
      effectWithin: (trx: object, binding: StockPreparationSelectedHoldBinding) => s.host.appendAndLink(trx, s.input, {
        ...binding, deferredHoldIds: [], holds: binding.holds.filter(hold => hold.id === s.selected.id),
      }),
    })).rejects.toMatchObject({ status: 409, code: 'STOCK_PREP_SELECTED_HOLD_RECEIPT_CONFLICT' })
    expect(await s.snapshot()).toEqual(before)
    await expect(refreshDecisions.executeSelectedChangePlan(s.ctx, s.body, async () => !written, lifecycle))
      .rejects.toMatchObject({ status: 403 })
    expect(written).toBe(true)
    expect(await s.snapshot()).toEqual(before)
    written = false
    await expect(refreshDecisions.executeSelectedChangePlan(s.ctx, s.body, async () => true, lifecycle))
      .resolves.toMatchObject({ decisionVersion: s.body.decisionVersion + 1,
        selectedHoldIds: [s.selected.id], deferredHoldIds: [s.deferred.id] })
    const after = await s.snapshot()
    expect(after.records).toHaveLength(before.records.length + 1)
    expect(after.receipts).toHaveLength(1)
    expect(after.links).toMatchObject([{ holdId: s.selected.id, operationId: s.input.operationId }])
    expect(after.holds.find((hold: { id: string }) => hold.id === s.deferred.id))
      .toEqual(before.holds.find((hold: { id: string }) => hold.id === s.deferred.id))
    expect(after.state).toMatchObject([{ decision_version: s.body.decisionVersion + 1,
      hold_set_fingerprint: continuation.holdSetFingerprintOf([s.deferred.fingerprint]),
    }])
    expect(after.audits).toHaveLength(before.audits.length + 2)
    const [receipt] = after.receipts
    expect(after.records.find(row => row.data[s.input.fieldIdMap.idempotencyKey] === s.input.recordKey)?.tx).toBe(receipt.tx)
    expect(after.holds.find((hold: { id: string }) => hold.id === s.selected.id)).toMatchObject({
      status: 'resolved', resolution: 'selected_append_applied', tx: receipt.tx,
    })
    expect(after.audits.find(row => (row as { mode: string }).mode === 'selected_change_plan_applied')).toMatchObject({
      tx: receipt.tx, detail: { operation: 'selected_change_plan_applied', selectedHoldCount: 1, deferredHoldCount: 1 },
    })
    expect(after.audits.find(row => (row as { mode: string }).mode === 'continuation_hold_kept')).toMatchObject({
      tx: receipt.tx, subject_id: s.deferred.id,
    })
    written = false
    await expect(refreshDecisions.executeSelectedChangePlan(s.ctx, s.body, async () => true, lifecycle))
      .rejects.toMatchObject({ status: 409 })
    expect(written).toBe(false)
    expect(await s.snapshot()).toEqual(after)
    const latest = await s.latestContext()
    await expect(refreshDecisions.readDeferredSummary(latest)).resolves.toEqual({ openCount: 1, deferredCount: 1 })
    expect((await refreshDecisions.readChangePlanCurrent(latest, {}, async () => true)).proposal.holdIds).toEqual([s.deferred.id])
    await expect(refreshDecisions.listHolds(latest, { deferredOnly: 'true' }, async () => true))
      .resolves.toMatchObject({ page: { deferredCount: 1, holds: [{ id: s.deferred.id, previouslyKept: true }] } })

    const { tenantId, projectNo, sheetId, registrationId, sourceBatchId, sourceVersion, sourceLineId } = s.input
    const scope = { tenantId, projectNo, sheetId, registrationId }
    const observed = await s.observe()
    const proof = {
      scope, snapshotBatchId: sourceBatchId, snapshotVersion: sourceVersion, sourceContentDigest: s.body.sourceContentDigest,
      holds: observed.plan.holds, holdReceipts: after.links,
      sourceLineByFingerprint: new Map([[s.selected.fingerprint, sourceLineId]]),
      appendReceipts: await readStockPreparationSelectedAppendReceipts(query, scope),
    }
    const repeated = projectSelectedHolds(proof)
    expect(repeated.processed).toMatchObject([{ fingerprint: s.selected.fingerprint }])
    expect(repeated.pending).toMatchObject([{ fingerprint: s.deferred.fingerprint }])
    expect(observed.plan.holds).toHaveLength(2)

    const changed = {
      ...repeated.processed[0],
      detail: { ...repeated.processed[0].detail, fields: { totalQuantity: { before: 5, after: 6 } } },
    }
    changed.fingerprint = pairing.holdFingerprint(changed)
    const nextDigest = 'synthetic-selected-next-source'
    const next = projectSelectedHolds({ ...proof, snapshotBatchId: 'next-' + sourceBatchId, snapshotVersion: sourceVersion + 1,
      sourceContentDigest: nextDigest, holds: [changed, ...repeated.pending],
      sourceLineByFingerprint: new Map([[changed.fingerprint, 'next-' + sourceLineId]]),
    })
    expect(next.processed).toEqual([])
    await s.reconcileNext(next.pending, latest.consult.decisionVersionObserved, nextDigest)
    const newer = await s.latestContext()
    expect(newer.consult.holds).toHaveLength(2)
    expect(newer.consult.holds.find((hold: { fingerprint: string }) => hold.fingerprint === changed.fingerprint)?.id).not.toBe(s.selected.id)
    await expect(refreshDecisions.listHolds(newer, { deferredOnly: 'true' }, async () => true))
      .resolves.toMatchObject({ page: { deferredCount: 1, holds: [{ id: s.deferred.id, previouslyKept: true }] } })
    const db = new Kysely<unknown>({
      dialect: new PostgresDialect({ pool: new Pool({ connectionString: isolatedDatabase(), ssl: false, max: 1 }) }),
    })
    try {
      await expect(removeSelectedHoldResolution(db)).rejects.toMatchObject({
        code: '55000', message: 'STOCK_PREP_SELECTED_HOLD_RESOLUTIONS_PRESENT',
      })
    } finally { await db.destroy() }
  })

  it.each([
    ['supplement', 2, 'M1', 5, 3], ['independent', 2, 'M1', 5, 5], ['supplement', 4, 'M2', 6, 2],
  ] as const)('writes one %s row and its receipt atomically for %i existing pieces', async (mode, prior, model, target, quantity) => {
    const w = await world(mode, prior, model, target)
    const receipt = await transaction(() => appendStockPreparationSelectedWithin(query, w.input, allowFixture))
    expect(receipt).toMatchObject({ quantity, recordVersion: 1, replayed: false })
    const { rows } = await w.sheetRows()
    const stored = (await w.receipts()).rows
    expect(rows).toHaveLength(2)
    expect(stored).toHaveLength(1)
    expect(rows.find(r => r.id === w.recordId)).toMatchObject({ data: w.existingData, version: 1 })
    const appended = rows.find(r => r.id === receipt.recordId)
    expect(appended?.data[w.fieldIdMap.totalQuantity]).toBe(quantity)
    expect(appended?.data[w.fieldIdMap.componentSpec]).toBe(model)
    expect(appended?.data).not.toHaveProperty(w.fieldIdMap.notes)
    expect(appended?.data).not.toHaveProperty(w.fieldIdMap.warehouseDone)
    expect(appended?.tx).toBe(stored[0].tx)
    expect(stored[0]).toMatchObject({ mode, quantity: String(quantity), source_quantity: String(target) })
    expect(await transaction(() => appendStockPreparationSelectedWithin(query, w.input, allowFixture)))
      .toEqual({ ...receipt, replayed: true })
    expect((await w.sheetRows()).rows).toEqual(rows)
  })

  it('reads the original two archived BOM batches and their quantity difference from the physical tables', async () => {
    const w = await world('supplement')
    const archive = await archiveFixture(w)
    const batches = await listSnapshotBatches(archive)
    expect(batches.batches).toEqual(expect.arrayContaining([
      expect.objectContaining({ snapshotBatchId: archive.baseSnapshotBatchId, snapshotVersion: 1 }),
      expect.objectContaining({ snapshotBatchId: w.input.sourceBatchId, snapshotVersion: 2 }),
    ]))
    const diff = await listSnapshotDiffRows({ ...archive, diffType: 'changed' })
    expect(diff).toMatchObject({ baseSnapshotBatchId: archive.baseSnapshotBatchId, rowCount: 1 })
    expect(diff.rows[0]).toMatchObject({ changeTypes: ['quantity_changed', 'source_fingerprint_changed'] })
    const { tenantId, projectNo, sheetId, registrationId, sourceVersion, sourceLineId } = w.input
    const binding = { ...archive, scope: { tenantId, projectNo, sheetId, registrationId }, snapshotVersion: sourceVersion,
      snapshotLineId: sourceLineId, idempotencyKey: w.idempotencyKey, expansionResult: w.archive.planInput.expansionResult }
    await expect(readSelectedDispatchSnapshotSource(binding)).resolves.toMatchObject({
      ok: true, source: { snapshotBatchId: w.input.sourceBatchId, snapshotLineId: sourceLineId,
        snapshotVersion: 2, line: { totalQuantity: 5, designUnit: '件' } },
    })
    await expect(readSelectedDispatchSnapshotSource({ ...binding, snapshotVersion: 3 }))
      .resolves.toEqual({ ok: false, code: 'SOURCE_BATCH_MISMATCH' })
    await expect(readSelectedDispatchSnapshotSource({ ...binding, idempotencyKey: 'wrong-occurrence' }))
      .resolves.toEqual({ ok: false, code: 'SOURCE_UNVERIFIED' })
    const expansionResult = { ...binding.expansionResult, rows: binding.expansionResult.rows.map(row =>
      row.idempotencyKey === binding.idempotencyKey ? { ...row, totalQuantity: 6 } : row) }
    await expect(readSelectedDispatchSnapshotSource({ ...binding, expansionResult }))
      .resolves.toEqual({ ok: false, code: 'SOURCE_UNVERIFIED' })
  })

  it.each(['supplement', 'independent'] as const)('rereads the %s receipt after a human note and rejects a changed dispatched quantity', async (mode) => {
    const w = await world(mode)
    const { tenantId, projectNo, sheetId, registrationId } = w.input
    const scope = { tenantId, projectNo, sheetId, registrationId }
    expect(await transaction(() => readStockPreparationSelectedAppendReceipts(query, scope))).toEqual({ ok: true, receipts: [] })
    const append = await transaction(() => appendStockPreparationSelectedWithin(query, w.input, allowFixture))
    await transaction(() => patchRecord({
      query, sheetId, recordId: append.recordId, expectedVersion: 1,
      changes: { [w.fieldIdMap.notes]: 'Synthetic follow-up note' },
    }))
    const rowsAfterNote = (await w.sheetRows()).rows
    const result = await transaction(() => readStockPreparationSelectedAppendReceipts(query, scope))
    expect(result).toMatchObject({ ok: true, receipts: [{
      ...scope,
      mode,
      operationId: w.input.operationId,
      priorDemandId: w.input.priorDemandId,
      demandId: w.input.demandId,
      sourceBatchId: w.input.sourceBatchId,
      sourceLineId: w.input.sourceLineId,
      sourceVersion: w.input.sourceVersion,
      sourceQuantity: 5,
      quantity: mode === 'supplement' ? 3 : 5,
      recordKey: append.recordKey,
      recordId: append.recordId,
      recordVersion: 1,
      currentVersion: 2,
    }] })
    if (!result.ok) throw new Error('Expected a verified append receipt')
    const { planInput, original, originalRef, next } = await transaction(() => followup(w))
    expect(planSelectedDispatch(planInput)).toMatchObject({ ok: true, basis: 5, delta: 1, total: 6 })
    if (mode === 'independent') expect(planSelectedDispatch({
      scope, source: next, rows: [original], decision: { mode: 'supplement', references: [originalRef] },
    })).toMatchObject({ ok: true, basis: 2, delta: 4, total: 6 })
    expect(await transaction(() => readStockPreparationSelectedAppendReceipts(query, {
      ...scope, registrationId: 'wrong-registration',
    }))).toEqual(expect.objectContaining({ ok: false }))
    expect((await w.sheetRows()).rows).toEqual(rowsAfterNote)
    await transaction(() => patchRecord({
      query, sheetId, recordId: append.recordId, expectedVersion: 2,
      changes: { [w.fieldIdMap.totalQuantity]: 99 },
    }))
    expect(await transaction(() => readStockPreparationSelectedAppendReceipts(query, scope)))
      .toEqual(expect.objectContaining({ ok: false }))
    expect((await w.receipts()).rows).toHaveLength(1)
  })

  it.each(['supplement', 'independent'] as const)('writes just one extra piece for a later batch on the selected %s demand', async (mode) => {
    const w = await world(mode)
    const first = await transaction(() => appendStockPreparationSelectedWithin(query, w.input, allowFixture))
    await transaction(() => patchRecord({
      query, sheetId: w.input.sheetId, recordId: first.recordId, expectedVersion: 1,
      changes: { [w.fieldIdMap.notes]: 'Synthetic follow-up note before the next batch' },
    }))
    const operationId = randomUUID()
    const writeFence = await w.nextFence(operationId)
    const prepare = async (): Promise<StockPreparationSelectedAppendInput> => {
      const { planInput } = await transaction(() => followup(w))
      const built = buildSelectedAppendData({
        ...planInput, registrationId: w.registrationId, actorId, operationId, plannedAt: '2026-12-19T07:01:00.000Z',
        target: w.target,
      })
      expect(built.ok, String(built.code ?? '')).toBe(true)
      return { ...built.append, writeFence }
    }
    const stale = await prepare()
    if (mode === 'supplement') {
      const omitted = {
        ...stale,
        checks: stale.checks.filter(check => check.recordId !== first.recordId),
        quantity: 4,
        data: { ...stale.data, [stale.fieldIdMap.totalQuantity]: 4 },
      }
      await expect(transaction(() => appendStockPreparationSelectedWithin(query, omitted, allowFixture)))
        .rejects.toMatchObject({ status: 409 })
      expect((await w.sheetRows()).rows).toHaveLength(2)
      expect((await w.receipts()).rows).toHaveLength(1)
    }
    await transaction(() => patchRecord({
      query, sheetId: w.input.sheetId, recordId: first.recordId, expectedVersion: 2,
      changes: { [w.fieldIdMap.notes]: 'Synthetic note changed after preparing the next batch' },
    }))
    const before = (await w.sheetRows()).rows
    await expect(transaction(() => appendStockPreparationSelectedWithin(query, stale, allowFixture)))
      .rejects.toMatchObject({ status: 409 })
    expect((await w.sheetRows()).rows).toEqual(before)
    expect((await w.receipts()).rows).toHaveLength(1)
    const input = await prepare()
    await expect(transaction(() => appendStockPreparationSelectedWithin(query, {
      ...input, sourceVersion: w.input.sourceVersion,
    }, allowFixture))).rejects.toMatchObject({ status: 409 })
    expect((await w.sheetRows()).rows).toEqual(before)
    const written = await transaction(() => appendStockPreparationSelectedWithin(query, input, allowFixture))
    expect(written).toMatchObject({ quantity: 1, demandId: first.demandId, recordVersion: 1, replayed: false })
    const rows = (await w.sheetRows()).rows
    expect(rows.filter(row => row.id !== written.recordId)).toEqual(before)
    expect(rows.find(row => row.id === written.recordId)?.data[w.fieldIdMap.totalQuantity]).toBe(1)
    expect((await w.receipts()).rows).toHaveLength(2)
    expect(await transaction(() => appendStockPreparationSelectedWithin(query, input, allowFixture)))
      .toEqual({ ...written, replayed: true })
    expect((await w.sheetRows()).rows).toEqual(rows)
    const differentQuantity = {
      ...input, quantity: 2, data: { ...input.data, [input.fieldIdMap.totalQuantity]: 2 },
    }
    await expect(transaction(() => appendStockPreparationSelectedWithin(query, differentQuantity, allowFixture)))
      .rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_CONFLICT' })
    expect((await w.sheetRows()).rows).toEqual(rows)
  })

  it('refuses both an unreceipted split marker and a receipt whose live row is missing', async () => {
    const w = await world('supplement')
    const { tenantId, projectNo, sheetId, registrationId } = w.input
    const scope = { tenantId, projectNo, sheetId, registrationId }
    const orphanId = `rec_${randomUUID()}`
    await query('INSERT INTO meta_records(id,sheet_id,data,version) VALUES ($1,$2,$3::jsonb,1)', [
      orphanId, sheetId, JSON.stringify({ [w.fieldIdMap.idempotencyKey]: w.input.recordKey }),
    ])
    expect(await transaction(() => readStockPreparationSelectedAppendReceipts(query, scope)))
      .toEqual(expect.objectContaining({ ok: false }))
    await query('DELETE FROM meta_records WHERE id=$1', [orphanId])
    const append = await transaction(() => appendStockPreparationSelectedWithin(query, w.input, allowFixture))
    await query('DELETE FROM meta_records WHERE id=$1', [append.recordId])
    expect(await transaction(() => readStockPreparationSelectedAppendReceipts(query, scope)))
      .toEqual(expect.objectContaining({ ok: false }))
    expect((await w.receipts()).rows).toHaveLength(1)
  })

  it('rolls back a completed insert when the receipt insert fails, then allows an identical retry', async () => {
    const w = await world('supplement')
    let blockedReceipt = false
    const fault: MultitableRecordsQueryFn = async (statement, params) => {
      if (/INSERT INTO (?:public\.)?integration_stock_prep_selected_append_receipt/i.test(statement)) {
        blockedReceipt = true
        await query('SELECT 1/0')
      }
      return query(statement, params)
    }
    await expect(transaction(() => appendStockPreparationSelectedWithin(fault, w.input, allowFixture))).rejects.toThrow()
    expect(blockedReceipt).toBe(true)
    expect((await w.sheetRows()).rows).toHaveLength(1)
    expect((await w.receipts()).rows).toHaveLength(0)
    expect(await transaction(() => appendStockPreparationSelectedWithin(query, w.input, allowFixture)))
      .toMatchObject({ quantity: 3, replayed: false })
  })

  it('refuses stale rows and lost authority inside the write transaction', async () => {
    const w = await world('supplement')
    await expect(transaction(() => appendStockPreparationSelectedWithin(query, w.input, async () => false)))
      .rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_AUTHORITY_REVOKED' })
    await query('UPDATE meta_records SET version=version+1 WHERE id=$1', [w.recordId])
    await expect(transaction(() => appendStockPreparationSelectedWithin(query, w.input, allowFixture)))
      .rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_RECORD_CHANGED' })
    expect((await w.sheetRows()).rows).toHaveLength(1)
    expect((await w.receipts()).rows).toHaveLength(0)
  })

  it('rolls back both effects when the authority is withdrawn after the receipt is inserted', async () => {
    const w = await world('supplement')
    let checks = 0
    const revoke = async (txQuery: MultitableRecordsQueryFn) => {
      if (++checks === 1) return true
      expect((await txQuery(`SELECT operation_id FROM ${receiptTable} WHERE registration_id=$1`, [w.registrationId])).rows).toHaveLength(1)
      return false
    }
    await expect(transaction(() => appendStockPreparationSelectedWithin(query, w.input, revoke)))
      .rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_AUTHORITY_REVOKED' })
    expect(checks).toBe(2)
    expect((await w.sheetRows()).rows).toHaveLength(1)
    expect((await w.receipts()).rows).toHaveLength(0)
  })

  it('serializes two concurrent copies of the same operation on PostgreSQL', async () => {
    const w = await world('independent')
    const other = new Client({ connectionString: isolatedDatabase(), ssl: false, connectionTimeoutMillis: 5000 })
    await other.connect()
    try {
      const actions = [
        transaction(() => appendStockPreparationSelectedWithin(query, w.input, allowFixture)),
        transaction(() => appendStockPreparationSelectedWithin(on(other), w.input, allowFixture), other),
      ]
      const outcomes = await Promise.allSettled(actions)
      expect(outcomes.every(outcome => outcome.status === 'fulfilled')).toBe(true)
      const values = outcomes.flatMap(outcome => outcome.status === 'fulfilled' ? [outcome.value] : [])
      expect(values.map(value => value.replayed).sort()).toEqual([false, true])
      expect(values[0].recordId).toBe(values[1].recordId)
      expect((await w.sheetRows()).rows).toHaveLength(2)
      expect((await w.receipts()).rows).toHaveLength(1)
    } finally {
      await other.end()
    }
  })

  it('refuses a different operation for the source occurrence that already produced a receipt', async () => {
    const w = await world('independent')
    const first = await transaction(() => appendStockPreparationSelectedWithin(query, w.input, allowFixture))
    const operationId = randomUUID()
    const repeat = {
      ...w.input, operationId,
      data: { ...w.input.data, [w.fieldIdMap.lastPlmRefreshRunId]: operationId },
    }
    await expect(transaction(() => appendStockPreparationSelectedWithin(query, repeat, allowFixture)))
      .rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_CONFLICT' })
    expect((await w.sheetRows()).rows.map(record => record.id).sort()).toEqual([w.recordId, first.recordId].sort())
    expect((await w.receipts()).rows[0].operation_id).toBe(first.operationId)
  })

  it('keeps committed append receipts when a migration rollback is attempted', async () => {
    const w = await world('independent')
    await transaction(() => appendStockPreparationSelectedWithin(query, w.input, allowFixture))
    const db = new Kysely<unknown>({
      dialect: new PostgresDialect({ pool: new Pool({ connectionString: isolatedDatabase(), ssl: false, max: 1 }) }),
    })
    try {
      await expect(dropReceiptTable(db)).rejects.toMatchObject({ code: '55000', message: 'STOCK_PREP_SELECTED_APPEND_RECEIPTS_PRESENT' })
    } finally {
      await db.destroy()
    }
    const receipt = (await w.receipts()).rows[0]
    const duplicate = query(
      `INSERT INTO ${receiptTable}
        SELECT copy.* FROM ${receiptTable} r
        CROSS JOIN LATERAL jsonb_populate_record(NULL::integration_stock_prep_selected_append_receipt,
          to_jsonb(r) || jsonb_build_object('operation_id',$2::text)) copy
        WHERE r.registration_id=$1`, [w.registrationId, randomUUID()],
    )
    await expect(duplicate).rejects.toMatchObject({ code: '23505' })
    expect((await w.receipts()).rows[0].operation_id).toBe(receipt.operation_id)
  })
})
