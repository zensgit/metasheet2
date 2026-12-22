import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { acquireCanonicalSheetFence, fenceWriterEntry, isWriterFenceEnabled, SheetWriterBlockedError } from '../multitable/canonical-sheet-fence'
import { assertPluginWriteFence, assertStockPreparationReplacementFence, resolvePluginWriteFence } from '../multitable/plugin-write-fence'
import type { MultitableRecordsQueryFn } from '../multitable/query-service'
import { projectExecutionReader } from '../multitable/stock-preparation-execution-scope'
import { queryRecords } from '../multitable/records'
import { getObjectSheetId } from '../multitable/provisioning'
import {
  appendStockPreparationSelectedWithin, type StockPreparationSelectedAppendInput,
} from '../multitable/stock-preparation-selected-append'
import {
  linkStockPreparationSelectedHoldReceipt, readStockPreparationSelectedHoldReceipts,
  type StockPreparationSelectedHoldBinding as Binding, type StockPreparationSelectedHoldReceipt as Link,
} from '../multitable/stock-preparation-selected-hold-receipts'
import {
  reduceStockPreparationSelectedWithin, verifySelectedReductionCommit, type StockPreparationSelectedReductionInput,
} from '../multitable/stock-preparation-selected-reduction'
import {
  findStockPreparationSelectedReduction, readStockPreparationSelectedReductionHistory,
  readStockPreparationSelectedReductionReceipts, reductionConflict, type ReductionHistoryScope,
  type StockPreparationSelectedReductionReceipt,
} from '../multitable/stock-preparation-selected-reduction-receipts'
import { readStockPreparationSelectedAppendReceipts } from '../multitable/stock-preparation-selected-append-receipts'
import {
  listStockPreparationProjectBatches, readStockPreparationSelectedBatchHistory, type SelectedBatchHistoryScope,
} from '../multitable/stock-preparation-selected-batch-history'
import {
  runSelectedArchiveWithin, type SelectedArchiveScope, type SelectedArchiveRecords,
} from '../multitable/stock-preparation-selected-archive'
import { hasLiveRbacAdmin, readStrictPrincipal } from '../rbac/strict-principal'
import { listUserPermissions } from '../rbac/service'
import type { DatabaseAPI, DatabaseTransaction, MultitableRecordsAPI } from '../types/plugin'

type Input = StockPreparationSelectedAppendInput
type ReadScope = Pick<Input, 'actorId' | 'tenantId' | 'projectNo' | 'registrationId' | 'sheetId'>
type ProjectReader = Pick<MultitableRecordsAPI, 'queryRecords'> & {
  readExecutionEvidence?: ReturnType<typeof projectExecutionReader>
}
type Authorize = Parameters<typeof appendStockPreparationSelectedWithin>[2]
type StructuredDatabase = { transaction<T>(callback: (tx: object) => Promise<T>): Promise<T> }
type Receipt = Awaited<ReturnType<typeof appendStockPreparationSelectedWithin>>
type Linked = { binding: Binding; input: Input; receipt: Receipt; link: Link }
type Scope = {
  lease?: Input['writeFence']
  linked?: Linked
  reduced?: StockPreparationSelectedReductionReceipt
  handle: object | null
  query: DatabaseTransaction['query'] | null
  pending: number
  failed: boolean
}

function conflict(): never {
  const code = 'STOCK_PREP_SELECTED_HOLD_RECEIPT_CONFLICT'
  throw Object.assign(new Error(code), { code, status: 409 })
}

async function readLink(query: MultitableRecordsQueryFn, expected: Link) {
  const matches = (await readStockPreparationSelectedHoldReceipts(query, expected))
    .filter(row => row.operationId === expected.operationId || row.holdId === expected.holdId)
  if (matches.length !== 1 || !isDeepStrictEqual(matches[0], expected)) conflict()
  return Object.freeze(matches[0])
}

function refuse(reason: 'NOT_ALLOWED' | 'TRANSACTION_REQUIRED'): never {
  const code = `STOCK_PREP_SELECTED_APPEND_${reason}`
  throw Object.assign(new Error(code), { code, status: reason === 'NOT_ALLOWED' ? 403 : 409 })
}

/**
 * Host-private composition. Wrap the host database before creating the integration plugin's
 * structured DB, then bind that DB once at the host boundary. Only the structured DB goes to
 * the stores. The host owns the authority check and the resolved fence, and keeps these
 * operations off the public plugin API. No pool fallback or additional checkout is allowed.
 */
export function createIntegrationSelectedAppendContext(
  pluginName: string, host: DatabaseAPI, authorize: Authorize,
) {
  if (pluginName !== 'plugin-integration-core' || typeof authorize !== 'function') refuse('NOT_ALLOWED')
  const scopes = new AsyncLocalStorage<Scope>()
  const transaction = host.transaction.bind(host)
  const database: DatabaseAPI = {
    ...host,
    transaction<T>(callback: (tx: DatabaseTransaction) => Promise<T>) {
      return transaction(async tx => {
        const scope: Scope = { handle: tx, query: tx.query.bind(tx), pending: 0, failed: false }
        try {
          const result = await scopes.run(scope, callback, tx)
          // A detached or caught failed write must never let the transaction owner commit.
          if (scope.pending || scope.failed) refuse('TRANSACTION_REQUIRED')
          if (scope.reduced) {
            const run = scope.query
            if (!run) refuse('TRANSACTION_REQUIRED')
            await verifySelectedReductionCommit(async (sql, params) => ({ rows: await run(sql, params) }),
              scope.reduced, authorizeSelectedDispatch)
          }
          return result
        } finally {
          scope.query = null
          scope.handle = null
          scope.lease = undefined
          scope.linked = undefined
          scope.reduced = undefined
        }
      })
    },
  }

  // createDb wraps the raw checkout in a different, SQL-free transaction handle. Capture
  // exactly the object delivered by its callback, never a caller-supplied query method.
  function bindStructuredDatabase<D extends StructuredDatabase>(structured: D): D {
    const run = structured.transaction.bind(structured)
    return {
      ...structured,
      transaction<T>(callback: (tx: object) => Promise<T>) {
        return run(async tx => {
          const scope = scopes.getStore()
          if (!scope?.query || !tx || typeof tx !== 'object') refuse('TRANSACTION_REQUIRED')
          scope.handle = tx
          try {
            return await callback(tx)
          } finally {
            scope.handle = null
          }
        })
      },
    }
  }

  async function within<T>(tx: object, operation: (query: MultitableRecordsQueryFn, scope: Scope) => Promise<T>): Promise<T> {
    const scope = scopes.getStore()
    if (!scope || !tx || scope.handle !== tx || !scope.query || scope.failed || scope.pending) refuse('TRANSACTION_REQUIRED')
    const assertActive = () => {
      if (scopes.getStore() !== scope || scope.handle !== tx || !scope.query || scope.failed) refuse('TRANSACTION_REQUIRED')
      return scope.query
    }
    scope.pending++
    try {
      const result = await operation(async (sql, params) => {
        const rows = await assertActive()(sql, params)
        assertActive()
        return { rows }
      }, scope)
      assertActive()
      return result
    } catch (error) {
      scope.failed = true
      // Only a host fence refusal inside the leased transaction proves no partial dispatch.
      // Leave unrelated errors and uncertain commit outcomes to the normal error boundary.
      if (scope.lease && error instanceof SheetWriterBlockedError) {
        throw Object.assign(new Error('This table is temporarily unavailable for writes. Retry shortly.'), {
          status: 409, code: 'RECOVERY_IN_PROGRESS', details: { partial: false },
        })
      }
      throw error
    } finally {
      scope.pending--
    }
  }

  return {
    database,
    bindStructuredDatabase,
    readProjectWithin<T>(tx: object, raw: ReadScope, observe: (reader: ProjectReader) => Promise<T>) {
      return within(tx, async (query, checkout) => {
        const { actorId, tenantId, projectNo, registrationId, sheetId } = raw
        const scope = { actorId, tenantId, projectNo, registrationId, sheetId }
        const projectId = tenantId + ':integration-core'
        const objectId = 'plm_stock_preparation_sandbox_p_' + createHash('sha256')
          .update(tenantId + ':' + projectNo).digest('hex').slice(0, 24)
        if (sheetId !== getObjectSheetId(projectId, objectId) || !await authorizeSelectedDispatch(query, scope)) refuse('NOT_ALLOWED')
        // Sheet configuration and archive writers take the canonical fence before the sheet row.
        // Match that order before FOR SHARE, keeping the final append/reduction checks in both modes.
        if (checkout.lease && isWriterFenceEnabled()) {
          assertStockPreparationReplacementFence(sheetId, checkout.lease)
          // Match legacy writers for ordering only. Archive admission still requires both exact literals.
          if (process.env.MULTITABLE_RECOVERY_ARCHIVE_ENABLED === 'true'
            && process.env.MULTITABLE_ENABLE_WRITER_FENCE === 'true') {
            await fenceWriterEntry(query, sheetId)
          } else {
            await acquireCanonicalSheetFence(query, sheetId)
          }
        }
        const target = await query(
          `SELECT 1 FROM integration_stock_prep_project_target t
            JOIN plugin_multitable_object_registry r ON r.sheet_id = t.sheet_id AND r.object_id = t.object_id
            JOIN meta_sheets s ON s.id = t.sheet_id AND s.deleted_at IS NULL
            WHERE t.tenant_id = $1 AND t.project_no = $2 AND t.id = $3 AND t.sheet_id = $4 AND t.status = 'active'
              AND r.plugin_name = 'plugin-integration-core' AND r.project_id = $5 AND r.object_id = $6
            FOR SHARE OF t, r, s`, [tenantId, projectNo, registrationId, sheetId, projectId, objectId],
        )
        if (target.rows.length !== 1) refuse('NOT_ALLOWED')
        let active = true
        try {
          const reader: ProjectReader = {
            async queryRecords({ sheetId: requestedSheet, filters, search, orderBy, offset, limit }) {
              if (!active || requestedSheet !== sheetId) refuse('NOT_ALLOWED')
              return queryRecords({ query, sheetId, filters, search, orderBy, offset, limit })
            },
          }
          // Only the project reader may consult the internal checks during this
          // checkout. No second host transaction, raw SQL handle or signer identity.
          const evidence = projectExecutionReader(query, scope, checkout.lease?.leaseId)
          if (evidence) reader.readExecutionEvidence = async request => {
            if (!active) refuse('NOT_ALLOWED')
            const facts = await evidence(request)
            if (!active) refuse('NOT_ALLOWED')
            return facts
          }
          const result = await observe(Object.freeze(reader))
          if (!await authorizeSelectedDispatch(query, scope)) refuse('NOT_ALLOWED')
          return result
        } finally {
          active = false
        }
      })
    },
    runArchiveWithin<T>(tx: object, raw: SelectedArchiveScope, operation: (records: SelectedArchiveRecords) => Promise<T>) {
      return within(tx, async query => {
        const { actorId, tenantId, projectNo, registrationId, sheetId, actionId, generationToken } = raw
        const scope = { actorId, tenantId, projectNo, registrationId, sheetId, actionId, generationToken }
        const check = async () => {
          if (process.env.MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED !== 'true'
            || !await authorizeSelectedDispatch(query, scope, true)) refuse('NOT_ALLOWED')
        }
        await check()
        const result = await runSelectedArchiveWithin(query, scope, operation)
        await check()
        return result
      })
    },
    listProjectBatches(tx: object, raw: ReadScope & { page: number }) {
      return within(tx, async query => {
        const { actorId, tenantId, projectNo, registrationId, sheetId, page } = raw
        const scope = { actorId, tenantId, projectNo, registrationId, sheetId }
        if (!await authorizeSelectedDispatch(query, scope)) refuse('NOT_ALLOWED')
        const result = await listStockPreparationProjectBatches(query, { ...scope, page })
        if (!await authorizeSelectedDispatch(query, scope)) refuse('NOT_ALLOWED')
        return result
      })
    },
    readBatchHistory(tx: object, raw: ReadScope & SelectedBatchHistoryScope) {
      return within(tx, async query => {
        const { actorId, tenantId, projectNo, registrationId, sheetId, snapshotBatchId, snapshotVersion } = raw
        const scope = { actorId, tenantId, projectNo, registrationId, sheetId }
        if (!await authorizeSelectedDispatch(query, scope)) refuse('NOT_ALLOWED')
        const receipts = await readStockPreparationSelectedBatchHistory(query, {
          tenantId, projectNo, registrationId, sheetId, snapshotBatchId, snapshotVersion,
        })
        if (!await authorizeSelectedDispatch(query, scope)) refuse('NOT_ALLOWED')
        return receipts
      })
    },
    readScopes(tx: object, raw: ReadScope) {
      return within(tx, async query => {
        const { actorId, tenantId, projectNo, registrationId, sheetId } = raw
        const scope = { actorId, tenantId, projectNo, registrationId, sheetId }
        if (!await authorizeSelectedDispatch(query, scope)) refuse('NOT_ALLOWED')
        const reductions = await readStockPreparationSelectedReductionReceipts(query, scope)
        const result = await readStockPreparationSelectedAppendReceipts(query, scope, reductions)
        if (!result.ok) conflict()
        const links = await readStockPreparationSelectedHoldReceipts(query, scope)
        if (!await authorizeSelectedDispatch(query, scope)) refuse('NOT_ALLOWED')
        return { receipts: result.receipts, links, ...(reductions.length ? { reductions } : {}) }
      })
    },
    readReductionHistory(tx: object, raw: ReadScope & ReductionHistoryScope) {
      return within(tx, async query => {
        const { tenantId, projectNo, sheetId, registrationId, actorId, page, snapshotBatchId, snapshotVersion, mine, operationId } = raw
        const scope = { tenantId, projectNo, sheetId, registrationId, actorId }
        if (!await authorizeSelectedDispatch(query, scope)) refuse('NOT_ALLOWED')
        const result = await readStockPreparationSelectedReductionHistory(query, {
          ...scope, page, snapshotBatchId, snapshotVersion, mine, operationId,
        })
        if (!await authorizeSelectedDispatch(query, scope)) refuse('NOT_ALLOWED')
        return result
      })
    },
    findReductionWithin(tx: object, raw: ReadScope & { operationId: string; requestDigest: string }) {
      return within(tx, async query => {
        const { tenantId, projectNo, sheetId, registrationId, actorId, operationId, requestDigest } = raw
        const scope = { tenantId, projectNo, sheetId, registrationId, actorId }
        if (!await authorizeSelectedDispatch(query, scope)) refuse('NOT_ALLOWED')
        const result = await findStockPreparationSelectedReduction(query, { ...scope, operationId, requestDigest })
        if (!await authorizeSelectedDispatch(query, scope)) refuse('NOT_ALLOWED')
        return result
      })
    },
    reduceWithin(tx: object, input: StockPreparationSelectedReductionInput) {
      return within(tx, async (query, scope) => {
        const { writeFence, ...payload } = input
        if (!writeFence || scope.lease !== writeFence || scope.linked || scope.reduced) reductionConflict()
        const receipt = await reduceStockPreparationSelectedWithin(query, { ...payload, writeFence }, authorizeSelectedDispatch)
        scope.reduced = receipt
        return { ...structuredClone(receipt), replayed: false }
      })
    },
    lockWriteLeaseWithin(tx: object, { sheetId, writeFence }: Pick<Input, 'sheetId' | 'writeFence'>) {
      return within(tx, async (query, scope) => {
        assertStockPreparationReplacementFence(sheetId, writeFence)
        await assertPluginWriteFence(query, writeFence)
        scope.lease = writeFence
      })
    },
    appendAndLink(tx: object, input: Input, binding: Binding) {
      return within(tx, async (query, scope) => {
        const { writeFence, ...raw } = input
        const { append, selection: b } = structuredClone({ append: raw, selection: binding })
        if (scope.linked || scope.reduced || !writeFence || scope.lease !== writeFence || writeFence.generationToken !== b.generationToken) conflict()
        const held = b.holds.find(h => h.id === b.selectedHoldIds[0])
        if (!held || b.selectedHoldIds.length !== 1) conflict()
        const request = { ...append, writeFence }
        const receipt = Object.freeze(await appendStockPreparationSelectedWithin(query, request, authorize))
        const result = await linkStockPreparationSelectedHoldReceipt(query, { binding: b, append, receipt })
        if (receipt.replayed !== result.replayed) conflict()
        const link = await readLink(query, {
          registrationId: b.registrationId, tenantId: b.tenantId, projectNo: b.projectNo, sheetId: b.sheetId,
          holdId: held.id, holdFingerprint: held.fingerprint, priorRecordId: held.recordId, priorRecordVersion: held.recordVersion,
          sourceContentDigest: b.sourceContentDigest, stateId: b.stateId, stateVersion: b.stateVersion,
          decisionVersion: b.decisionVersion, generationToken: b.generationToken, planFingerprint: b.planFingerprint,
          holdSetFingerprint: b.holdSetFingerprint, operationId: receipt.operationId, sourceBatchId: append.sourceBatchId,
          sourceLineId: append.sourceLineId, sourceVersion: append.sourceVersion,
          recordId: receipt.recordId, recordVersion: receipt.recordVersion,
        })
        scope.linked = { binding: b, input: request, receipt, link }
        return Object.freeze({ ...receipt, link })
      })
    },
    verifyLinkWithin(tx: object, binding: Binding, receipt?: Receipt) {
      return within(tx, async (query, scope) => {
        const proof = scope.linked
        if (!proof || !isDeepStrictEqual(binding, proof.binding) || (receipt && !isDeepStrictEqual(receipt, proof.receipt)
          && !isDeepStrictEqual(receipt, { ...proof.receipt, link: proof.link }))) conflict()
        const link = await readLink(query, proof.link)
        if (await authorize(query, proof.input) !== true) refuse('NOT_ALLOWED')
        return link
      })
    },
    append(tx: object, input: Input) {
      return within(tx, query => appendStockPreparationSelectedWithin(query, input, authorize))
    },
  }
}

// The HTTP gate establishes the actor. Recheck the same pull tier from the live account,
// tenant and effective grants on the connection holding the project locks.
async function authorizeSelectedDispatch(query: MultitableRecordsQueryFn, scope: ReadScope, archive = false): Promise<boolean> {
  const { actorId, tenantId } = scope
  if (![actorId, tenantId].every(id => typeof id === 'string' && id && id === id.trim() && !id.includes('\0'))) return false
  const user = await readStrictPrincipal(query, actorId)
  if (!user || user.id !== actorId || user.role === 'disabled') return false
  const membership = await query(
    'SELECT 1 FROM user_orgs WHERE user_id = $1 AND org_id = $2 AND is_active = TRUE FOR SHARE',
    [actorId, tenantId],
  )
  if (membership.rows.length !== 1) return false
  if (await hasLiveRbacAdmin(query, actorId)) return true
  const permissions = await listUserPermissions(actorId, query)
  if (permissions.includes('integration:admin')) return true
  if (archive) return false
  return permissions.includes('stock-prep:admin')
    || ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'].every(code => permissions.includes(code))
}

export function createIntegrationSelectedDispatchContext(pluginName: string, host: DatabaseAPI) {
  const selected = createIntegrationSelectedAppendContext(pluginName, host, authorizeSelectedDispatch)
  const port = Object.freeze({
    bindStructuredDatabase: selected.bindStructuredDatabase,
    resolveWriteFence(raw: unknown) {
      return resolvePluginWriteFence(pluginName, raw) ?? refuse('NOT_ALLOWED')
    },
    lockWriteLeaseWithin: selected.lockWriteLeaseWithin,
    appendAndLink: selected.appendAndLink,
    reduceWithin: selected.reduceWithin,
    findReductionWithin: selected.findReductionWithin,
    readReductionHistory: selected.readReductionHistory,
    verifyLinkWithin: selected.verifyLinkWithin,
    runArchiveWithin: selected.runArchiveWithin,
    listProjectBatches: selected.listProjectBatches,
    readBatchHistory: selected.readBatchHistory,
    readProjectWithin: selected.readProjectWithin,
    readScopes: selected.readScopes,
  })
  return { database: selected.database, port }
}
