'use strict'

const { requireMaterialRulesAccess } = require('./stock-preparation-project-target-store.cjs')

const DEFAULT_WAREHOUSE_TABLE = 'integration_stock_prep_default_warehouse'
const DEFAULT_WAREHOUSE_AUDIT = Object.freeze({
  action: 'project_fields_update',
  migration: '088',
  mode: 'default_warehouse_updated',
})
const INVALID_CODE = 'STOCK_PREP_DEFAULT_WAREHOUSE_INVALID'
const VERSION_CONFLICT_CODE = 'STOCK_PREP_DEFAULT_WAREHOUSE_VERSION_CONFLICT'
const STORE_FAILED_CODE = 'STOCK_PREP_DEFAULT_WAREHOUSE_STORE_FAILED'

class StockPreparationDefaultWarehouseError extends Error {
  constructor(status, code, message, details = {}) {
    super(message)
    this.name = 'StockPreparationDefaultWarehouseError'
    this.status = status
    this.code = code
    this.details = details
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null))
}

function invalid(field) {
  return new StockPreparationDefaultWarehouseError(400, INVALID_CODE, 'the default warehouse request is invalid; nothing was written', { field })
}

function normalizeWarehouseCode(value) {
  if (value === null) return null
  if (typeof value !== 'string') throw invalid('warehouseCode')
  const normalized = value.trim()
  if (!normalized) return null
  if (Array.from(normalized).length > 64 || /[\u0000-\u001f\u007f-\u009f]/u.test(normalized)) throw invalid('warehouseCode')
  return normalized
}

function parseDefaultWarehouseRequest(body) {
  if (!isPlainObject(body)) throw invalid('body')
  const allowed = new Set(['expectedVersion', 'warehouseCode', 'tenantId'])
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) throw invalid(key)
  }
  if (!Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 0) throw invalid('expectedVersion')
  if (!Object.prototype.hasOwnProperty.call(body, 'warehouseCode')) throw invalid('warehouseCode')
  return Object.freeze({ expectedVersion: body.expectedVersion, warehouseCode: normalizeWarehouseCode(body.warehouseCode) })
}

function normalizeTenantId(value) {
  if (typeof value !== 'string' || !value.trim()) throw invalid('tenantId')
  return value.trim()
}

function versionConflict() {
  return new StockPreparationDefaultWarehouseError(409, VERSION_CONFLICT_CODE, 'the default warehouse changed since it was read; reload and try again')
}

function typed(error) {
  return Boolean(error && Number.isInteger(error.status) && error.status >= 400 && error.status < 600
    && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(error.code))
}

function translate(error, operation) {
  if (typed(error)) return error
  const details = { operation }
  if (error && typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)) details.sqlState = error.code
  return new StockPreparationDefaultWarehouseError(503, STORE_FAILED_CODE, 'the default warehouse could not be read or written', details)
}

function isoOrNull(value) {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function settingOfRow(row) {
  if (!row) return Object.freeze({ warehouseCode: null, version: 0, updatedAt: null })
  return Object.freeze({
    warehouseCode: row.warehouse_code === undefined ? null : row.warehouse_code,
    version: Number(row.version),
    updatedAt: isoOrNull(row.updated_at),
  })
}

function createStockPreparationDefaultWarehouseStore({ db, now } = {}) {
  if (!db || typeof db.selectOne !== 'function' || typeof db.transaction !== 'function') {
    throw new Error('createStockPreparationDefaultWarehouseStore: scoped db helper is required')
  }
  const clock = typeof now === 'function' ? now : () => new Date()

  async function read({ tenantId } = {}) {
    const tenant = normalizeTenantId(tenantId)
    try {
      return settingOfRow(await db.selectOne(DEFAULT_WAREHOUSE_TABLE, { tenant_id: tenant }))
    } catch (error) {
      throw translate(error, 'read')
    }
  }

  async function write({ tenantId, expectedVersion, warehouseCode, recheckAccess, auditWithin } = {}) {
    const tenant = normalizeTenantId(tenantId)
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw invalid('expectedVersion')
    const nextCode = normalizeWarehouseCode(warehouseCode)
    try {
      return await db.transaction(async trx => {
        if (!trx || typeof trx.selectOneForUpdate !== 'function' || typeof trx.insertOne !== 'function' || typeof trx.updateRow !== 'function') {
          throw new StockPreparationDefaultWarehouseError(500, STORE_FAILED_CODE, 'the default warehouse store needs a scoped transaction')
        }
        const current = await trx.selectOneForUpdate(DEFAULT_WAREHOUSE_TABLE, { tenant_id: tenant })
        // Waiting for the row can outlive the first membership check, so ask again before answering or writing.
        if (typeof recheckAccess !== 'function') {
          throw new StockPreparationDefaultWarehouseError(500, STORE_FAILED_CODE, 'the default warehouse store needs an access check')
        }
        await requireMaterialRulesAccess(recheckAccess)
        const before = settingOfRow(current)
        if (before.version !== expectedVersion) throw versionConflict()
        if (before.warehouseCode === nextCode) return Object.freeze({ setting: before, written: false })
        if (typeof auditWithin !== 'function') {
          throw new StockPreparationDefaultWarehouseError(500, 'AUDIT_STORE_UNAVAILABLE', 'the default warehouse cannot change without its in-transaction audit row')
        }
        const version = expectedVersion + 1
        const updatedAt = new Date(clock()).toISOString()
        let stored
        if (!current) {
          try {
            stored = await trx.insertOne(DEFAULT_WAREHOUSE_TABLE, {
              tenant_id: tenant, warehouse_code: nextCode, version, created_at: updatedAt, updated_at: updatedAt,
            })
          } catch (error) {
            if (error && error.code === '23505') throw versionConflict()
            throw error
          }
        } else {
          stored = await trx.updateRow(DEFAULT_WAREHOUSE_TABLE, {
            warehouse_code: nextCode, version, updated_at: updatedAt,
          }, { tenant_id: tenant, version: expectedVersion })
          if (!Array.isArray(stored) || stored.length !== 1) throw versionConflict()
        }
        await auditWithin(trx, Object.freeze({ mode: DEFAULT_WAREHOUSE_AUDIT.mode, detail: Object.freeze({ changed: true }) }))
        const rows = Array.isArray(stored) ? stored : stored?.rows
        return Object.freeze({ setting: settingOfRow(rows && rows[0] ? rows[0] : { warehouse_code: nextCode, version, updated_at: updatedAt }), written: true })
      })
    } catch (error) {
      throw translate(error, 'write')
    }
  }

  return Object.freeze({ read, write })
}

function defaultWarehouseAuditWithin({ audit, tenantId, actor } = {}) {
  const adapter = async (trx, entry) => {
    if (!entry || entry.mode !== DEFAULT_WAREHOUSE_AUDIT.mode) {
      throw new StockPreparationDefaultWarehouseError(500, 'AUDIT_STORE_UNAVAILABLE', 'the default warehouse audit mode does not match the write')
    }
    await audit.appendWithin(trx, {
      tenantId,
      projectId: null,
      action: DEFAULT_WAREHOUSE_AUDIT.action,
      subjectId: null,
      mode: entry.mode,
      actor,
      detail: entry.detail,
    })
    adapter.appended = true
  }
  adapter.appended = false
  return adapter
}

module.exports = {
  DEFAULT_WAREHOUSE_AUDIT,
  DEFAULT_WAREHOUSE_TABLE,
  INVALID_CODE,
  STORE_FAILED_CODE,
  StockPreparationDefaultWarehouseError,
  VERSION_CONFLICT_CODE,
  createStockPreparationDefaultWarehouseStore,
  defaultWarehouseAuditWithin,
  normalizeWarehouseCode,
  parseDefaultWarehouseRequest,
}
