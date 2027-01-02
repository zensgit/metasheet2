'use strict'

const { createHash } = require('node:crypto')
const {
  assertB2aReadAuthorization, B2aReadAuthorizationError, B2A_PURPOSE_STOCK_PREPARATION_INVENTORY_REFRESH,
} = require('./b2a-trial-registry.cjs')
const { inventoryMode } = require('./stock-preparation-inventory-basis.cjs')
const { createStockPreparationInventoryStore } = require('./stock-preparation-inventory-store.cjs')
const { inventorySnapshotRemainingMs } = require('./stock-preparation-inventory-snapshot.cjs')
const { StockPreparationOperatorScopeError } = require('./stock-preparation-operator-scope.cjs')
const { AUDIT_TABLE } = require('./stock-preparation-audit-store.cjs')
const { StockPreparationProjectWriteLockError, PROJECT_WRITE_ERROR_CODES } = require('./stock-preparation-project-write-lock.cjs')

const KIND = 'erp:k3-wise-sqlserver'
const FAILED = 'inventory_refresh_failed'
const REASONS = new Set([
  'source_config_invalid', 'source_read_failed', 'source_incomplete', 'source_contract_invalid',
  'source_too_large', 'scope_mismatch', 'invalid_time', 'source_changed', 'access_denied', FAILED,
  'B2A_REGISTRATION_REQUIRED', 'B2A_SCOPE_MISMATCH', 'B2A_AUTHORIZATION_INVALID', 'B2A_REGISTRY_INVALID',
])
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const iso = date => date == null ? null : new Date(date).toISOString()

function binding(system, tenant) {
  const config = system?.config
  const { ledger, table } = config?.objects?.inventory || {}
  const mode = inventoryMode(config?.objects?.inventory)
  if (!mode) return null
  if (system?.tenantId !== tenant || system.kind !== KIND || system.role !== 'source' || system.status !== 'active'
    || ![system.id, ledger, table].every(v => typeof v === 'string' && v.trim() && v.trim() === v)) return null
  const { id, workspaceId, createdAt } = system
  // A binding can be repointed in place. Neither a connection test nor password rotation changes the source.
  // Keep existing view ids intact. A change in grain requires a new verified capture.
  const fields = [tenant, ledger, id, workspaceId, createdAt, config.server, config.port, config.database, table]
  if (mode !== 'legacy') fields.push(mode)
  const sourceKey = digest(fields)
  return { tenant, ledger, id, workspaceId, sourceKey }
}

async function resolveSource(db, tenant, options) {
  const sources = await db.selectInventorySources(tenant, options)
  if (!sources.length) return { reason: 'not_configured' }
  if (sources.length > 1) return { reason: 'multiple_sources' }
  return binding(sources[0], tenant) || { reason: 'source_config_invalid' }
}

function summary(source, snapshot) {
  return {
    configured: !source.reason, reason: source.reason || null, hasSnapshot: Boolean(snapshot),
    dataAsOf: iso(snapshot?.dataAsOf), finishedAt: iso(snapshot?.finishedAt),
    expired: snapshot ? !snapshot.fresh : false, count: snapshot?.count ?? 0,
  }
}

function createStockPreparationInventoryRefresh({ db, lock, audit, externalSystems, queryExecutor, now = () => new Date() }) {
  const snapshots = createStockPreparationInventoryStore({ db, now })

  async function latest({ tenantId, headOnly = false }) {
    return db.transaction(async trx => {
      await trx.setTransactionIsolationLevel('repeatable read')
      const source = await resolveSource(trx, tenantId)
      if (source.reason) return { reason: source.reason }
      const head = await snapshots.current(source, trx)
      if (!head) return { reason: 'inventory_missing' }
      if (!head.fresh) return { reason: 'inventory_expired' }
      if (headOnly) return head
      const reader = createStockPreparationInventoryStore({ db: trx, now })
      const snapshot = await reader.load({ ...source, inventorySnapshot: head.inventorySnapshot })
      if (!snapshot || snapshot.inventory.length !== head.count || snapshot.inventory.some(row =>
        row.tenant !== tenantId || row.ledger !== source.ledger || row.inventorySnapshot !== head.inventorySnapshot)) {
        return { reason: 'inventory_missing' }
      }
      return snapshot.fresh ? snapshot : { reason: 'inventory_expired' }
    })
  }

  async function status({ tenantId }) {
    try {
      // One local database snapshot, including when the source changes during this request.
      return await db.transaction(async trx => {
        await trx.setTransactionIsolationLevel('repeatable read')
        const source = await resolveSource(trx, tenantId)
        if (source.reason) return { ...summary(source), lastFailureReason: null, lastFailureAt: null }
        const snapshot = await snapshots.current(source, trx)
        const result = await trx.select(AUDIT_TABLE, {
          where: { tenant_id: tenantId, action: 'generation_run', mode: FAILED, subject_id: source.sourceKey },
          orderBy: ['created_at', 'DESC'], limit: 1,
        })
        const [failure] = Array.isArray(result) ? result : result.rows
        const reason = failure?.detail?.reason
        const lastFailureReason = REASONS.has(reason) ? reason : null
        return { ...summary(source, snapshot), lastFailureReason, lastFailureAt: lastFailureReason && iso(failure.created_at) }
      })
    } catch {
      throw new Error('inventory_status_unavailable')
    }
  }

  async function capture(source, entry, { registry, store, operationClaim, runId, recheck }) {
    const { tenant: tenantId, ledger, sourceKey, id, workspaceId } = source
    const scopeKey = 'spi:' + digest([tenantId, ledger])
    return lock.withProjectWriteLease(scopeKey, { tenantId, runId, purpose: 'inventory_refresh' }, async guard => {
      // Same gate as every other source read: a dormant registry lets it through, an armed one spends a registration.
      await assertB2aReadAuthorization({
        registry, store, operationClaim, runId, now: Date.now(),
        tenantScope: tenantId, sourceSystemType: KIND, sourceBindingRef: id,
        dataScopeRef: ledger, sourceObjects: ['inventory'], purpose: B2A_PURPOSE_STOCK_PREPARATION_INVENTORY_REFRESH,
      })
      let system
      try {
        system = await externalSystems.getExternalSystemForAdapter({ tenantId, workspaceId, id, principal: entry.actor, runAs: 'user' })
      } catch {
        return { status: 503, reason: 'source_read_failed' }
      }
      if (binding(system, tenantId)?.sourceKey !== sourceKey) return { status: 409, reason: 'source_changed' }
      const snapshot = await snapshots.capture({
        tenant: tenantId, ledger, system,
        queryExecutor: {
          async select(request) {
            await guard.reassert()
            return queryExecutor.select(request)
          },
        },
      }, {
        sourceKey, epoch: guard.fencingEpoch, recheck,
        async within(trx) {
          await lock.assertHolderWithin(trx, scopeKey, guard.hostWriteFence())
          if ((await resolveSource(trx, tenantId, { forShare: true })).sourceKey !== sourceKey) return false
          await audit.appendWithin(trx, { ...entry, mode: 'inventory_refresh_succeeded' })
          return true
        },
      })
      if (snapshot.complete) return { data: summary(source, snapshot) }
      return { status: snapshot.reason === 'source_changed' ? 409 : 422, reason: snapshot.reason }
    })
  }

  async function refresh({ tenantId, actorId }, options) {
    const entry = { tenantId, actor: actorId, action: 'generation_run' }
    let refusal
    try {
      const source = await resolveSource(db, tenantId)
      entry.subjectId = source.sourceKey
      refusal = source.reason ? { status: 409, reason: source.reason } : await capture(source, entry, options)
      if (refusal.data) return refusal
    } catch (error) {
      if (error instanceof StockPreparationProjectWriteLockError && error.code === PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED) {
        refusal = { status: 409, reason: 'updating' }
      } else if (error instanceof B2aReadAuthorizationError && REASONS.has(error.code)) {
        refusal = { status: error.status, reason: error.code }
      } else if (error instanceof StockPreparationOperatorScopeError && error.status === 403) {
        refusal = { status: 403, reason: 'access_denied' }
      } else {
        refusal = { status: 503, reason: FAILED }
      }
    }
    try {
      await audit.append({
        ...entry, mode: refusal.reason === 'updating' ? 'inventory_refresh_busy' : FAILED, detail: { reason: refusal.reason },
      })
    } catch {
      return { status: 503, reason: 'audit_unavailable' }
    }
    return refusal.reason === 'not_configured' ? { data: summary(refusal) } : refusal
  }

  return { status, refresh, latest, remainingMs: head => inventorySnapshotRemainingMs(head, { now: now() ?? null }) }
}

module.exports = { createStockPreparationInventoryRefresh }
