'use strict'

// The tenant's library of shared material rule plans (integration_stock_prep_rule_plan).
// Plans are retired and restored, never deleted: a sheet's record of what was copied into it points here.
// A save changes this table only. Copying a plan into a sheet is applyMaterialRulePlan in the target store,
// which locks the plan's row, so a sheet receives either the old content or the new.
//
// Errors carry fixed sentences: no plan name, no count and no submitted content.

const crypto = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const {
  StockPreparationProjectTargetStoreError,
  requireMaterialRulesAccess,
} = require('./stock-preparation-project-target-store.cjs')
const {
  RULE_PLAN_TABLE,
  RULE_PLAN_LIMIT,
  isRulePlanId,
  parseRulePlan,
  planNameKey,
  rowToRulePlan,
} = require('./stock-preparation-material-rule-plans.cjs')

// One save at a time per tenant, for the count and the name check. Never taken together with the target store's lock.
const RULE_PLAN_LOCK_PREFIX = 'stock-prep-rule-plan:'
// The partial unique index on active names. It decides if a writer ever gets past the lock.
const ACTIVE_NAME_CONSTRAINT = 'stock_prep_rule_plan_active_name'
const TRANSACTION_METHODS = ['setTransactionIsolationLevel', 'advisoryXactLock', 'selectOne', 'selectOneForUpdate', 'countRows', 'insertOne', 'updateRow']

const refusal = (status, code, message) => new StockPreparationProjectTargetStoreError(status, code, message)
const invalidRequest = () => refusal(400, 'STOCK_PREP_RULE_PLAN_REQUEST_INVALID', 'invalid shared plan request')
const unavailable = () => refusal(501, 'STOCK_PREP_RULE_PLAN_UNAVAILABLE', 'shared plans are unavailable on this server')
const nameTaken = () => refusal(409, 'STOCK_PREP_RULE_PLAN_NAME_TAKEN', 'another shared plan already uses this name')
const conflict = () => refusal(409, 'STOCK_PREP_RULE_PLAN_CONFLICT', 'the shared plan changed, reload before saving')

function rowsOf(result) {
  return Array.isArray(result) ? result : result?.rows ?? []
}

/** Active plans before retired ones, each group by name with its unreadable plans last. */
function byStatusAndName(left, right) {
  const rank = item => (item.status === 'active' ? 0 : 2) + (item.plan ? 0 : 1)
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  return rank(left) - rank(right) || order(left.plan?.name ?? '', right.plan?.name ?? '') || order(left.id, right.id)
}

function createStockPreparationMaterialRulePlanStore({ db, idGenerator = crypto.randomUUID, now = () => new Date() } = {}) {
  if (typeof db?.select !== 'function' || typeof db.transaction !== 'function') {
    throw new Error('createStockPreparationMaterialRulePlanStore: scoped db helper (select + transaction) is required')
  }

  // Before the migration has run there is no library. Every other failure stays what it is.
  function typedError(error) {
    if (error?.code === '42P01') return unavailable()
    return error?.code === '23505' && error.constraint === ACTIVE_NAME_CONSTRAINT ? nameTaken() : error
  }

  /** Every plan of this tenant, retired ones included. A damaged plan is listed with `plan: null`. */
  async function list({ tenantId } = {}) {
    if (typeof tenantId !== 'string' || !tenantId.trim()) throw invalidRequest()
    try {
      const rows = rowsOf(await db.select(RULE_PLAN_TABLE, { where: { tenant_id: tenantId }, limit: RULE_PLAN_LIMIT }))
      return rows.map(rowToRulePlan).sort(byStatusAndName)
    } catch (error) {
      throw typedError(error)
    }
  }

  /**
   * One change to the library, whose meaning follows from the request:
   *   planId null, version 0, active, a plan    create
   *   planId, version, active, a plan           edit
   *   planId, version, retired, no plan         retire
   *   planId, version, active, no plan          restore
   * `onSaved` runs on the same transaction, and only when something was written.
   */
  async function save(input = {}) {
    const { tenantId, planId, expectedVersion, status, recheckAccess, onSaved } = input
    const plan = input.plan === null ? null : parseRulePlan(input.plan)
    const creating = planId === null
    if (typeof tenantId !== 'string' || !tenantId.trim() || !['active', 'retired'].includes(status)
      || (input.plan !== null && !plan) || (status === 'retired' && plan)
      || (creating ? expectedVersion !== 0 || status !== 'active' || !plan
        : !isRulePlanId(planId) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) throw invalidRequest()
    if (typeof recheckAccess !== 'function' || typeof onSaved !== 'function') throw unavailable()
    const actorId = typeof input.actorId === 'string' && input.actorId.trim() ? input.actorId.trim() : null
    const version = expectedVersion + 1

    try {
      return await db.transaction(async trx => {
        if (TRANSACTION_METHODS.some(method => typeof trx?.[method] !== 'function')) throw unavailable()
        // After waiting for the lock, every statement must see what the previous save committed.
        await trx.setTransactionIsolationLevel('read committed')
        await trx.advisoryXactLock(RULE_PLAN_LOCK_PREFIX + tenantId)
        const stored = creating ? null : await trx.selectOneForUpdate(RULE_PLAN_TABLE, { tenant_id: tenantId, id: planId })
        await requireMaterialRulesAccess(recheckAccess)

        const at = now()
        const requireFreeName = async nameKey => {
          if (await trx.selectOne(RULE_PLAN_TABLE, { tenant_id: tenantId, name_key: nameKey, status: 'active' })) throw nameTaken()
        }
        // RETURNING must confirm what was written before it is audited or shown.
        const finish = async (row, expected, mode) => {
          if (!row || !Object.entries(expected).every(([column, value]) => isDeepStrictEqual(row[column], value))) {
            throw refusal(500, 'STOCK_PREP_RULE_PLAN_CORRUPT', 'could not verify the saved shared plan')
          }
          await onSaved(trx, { planId: row.id, version, mode })
          return { item: rowToRulePlan(row), written: true }
        }

        if (creating) {
          if (await trx.countRows(RULE_PLAN_TABLE, { tenant_id: tenantId }) >= RULE_PLAN_LIMIT) {
            throw refusal(409, 'STOCK_PREP_RULE_PLAN_LIMIT', 'this tenant has reached the limit of shared plans')
          }
          const created = {
            id: 'srp_' + idGenerator(), tenant_id: tenantId, name_key: planNameKey(plan), plan, version, status, created_by: actorId, updated_by: actorId,
          }
          await requireFreeName(created.name_key)
          const [row] = rowsOf(await trx.insertOne(RULE_PLAN_TABLE, { ...created, created_at: at, updated_at: at }))
          return finish(row, created, 'material_rule_plan_created')
        }

        if (!stored) throw refusal(409, 'STOCK_PREP_RULE_PLAN_ABSENT', 'this shared plan does not exist')
        if (stored.version !== expectedVersion) throw conflict()
        let change
        let mode
        if (plan) {
          if (stored.status !== 'active') {
            throw refusal(409, 'STOCK_PREP_RULE_PLAN_RETIRED', 'restore the retired shared plan before changing it')
          }
          // An unreadable plan equals nothing, so saving over it repairs it.
          if (!isDeepStrictEqual(parseRulePlan(stored.plan), plan)) {
            change = { name_key: planNameKey(plan), plan }
            mode = 'material_rule_plan_updated'
          }
        } else if (stored.status !== status) {
          change = { status }
          mode = status === 'retired' ? 'material_rule_plan_retired' : 'material_rule_plan_restored'
        }
        if (!change) return { item: rowToRulePlan(stored), written: false }

        const expected = {
          id: planId, tenant_id: tenantId, name_key: stored.name_key, plan: stored.plan, status: stored.status, ...change, version, updated_by: actorId,
        }
        // Only active names are unique, so a restore needs the check as much as a new name does.
        if (expected.status === 'active' && (stored.status !== 'active' || expected.name_key !== stored.name_key)) {
          await requireFreeName(expected.name_key)
        }
        const [row] = rowsOf(await trx.updateRow(
          RULE_PLAN_TABLE,
          { ...change, version, updated_by: actorId, updated_at: at },
          { tenant_id: tenantId, id: planId, version: expectedVersion, status: stored.status },
        ))
        if (!row) throw conflict()
        return finish(row, expected, mode)
      })
    } catch (error) {
      throw typedError(error)
    }
  }

  return { list, save }
}

module.exports = {
  RULE_PLAN_LOCK_PREFIX,
  createStockPreparationMaterialRulePlanStore,
}
