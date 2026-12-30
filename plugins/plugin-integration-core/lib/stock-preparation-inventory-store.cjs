'use strict'

const { isDeepStrictEqual } = require('node:util')
const { readStockPreparationInventory, inventorySnapshotAt, isInventorySnapshotFresh } = require('./stock-preparation-inventory-snapshot.cjs')

const TABLE = 'integration_stock_prep_inventory_snapshot'

// 缺编码的旧 JSON 快照不可用，调用方应刷新。写入前每行都已校验，状态查询只看第一行。
function hasMaterialCodes(inventory) {
  return Array.isArray(inventory) && inventory.length > 0
    && inventory.every(row => typeof row?.erpMaterialCode === 'string' && row.erpMaterialCode.trim())
}

// db is the plugin's scoped db.cjs helper. Only a completed channel read can reach the insert.
// The snapshot and its groups are one append-only row. No preceding snapshot is ever updated.
function createStockPreparationInventoryStore({ db, now = () => new Date(), ttlMs }) {
  async function capture(input, publish) {
    const snapshot = await readStockPreparationInventory({ ...input, now, ttlMs })
    if (!snapshot.complete) return snapshot
    // A4's source column identifies only the adapter kind. The managed id binds a capture to
    // its source and sorts by the ledger lease's monotone int4 epoch, even across clock skew.
    const id = publish
      ? `i1:${String(publish.epoch).padStart(10, '0')}:${publish.sourceKey}:${snapshot.inventorySnapshot}`
      : snapshot.inventorySnapshot
    const row = {
      tenant_id: snapshot.tenant, ledger: snapshot.ledger, id,
      source: snapshot.source, data_as_of: new Date(snapshot.dataAsOf),
      started_at: new Date(snapshot.startedAt), finished_at: new Date(snapshot.finishedAt), complete: true,
      inventory: snapshot.inventory.map(({ tenant, ledger, inventorySnapshot, fresh, ...group }) => group),
    }
    if (publish) await publish.recheck()
    try {
      const saved = await db.transaction(async trx => {
        if (publish && !await publish.within(trx)) return false
        const result = await trx.insertOne(TABLE, row)
        const rows = Array.isArray(result) ? result : result?.rows
        if (!isDeepStrictEqual(rows, [row])) throw new Error('inventory_insert_unconfirmed')
        if (publish) await trx.pruneInventorySnapshots(snapshot.tenant, snapshot.ledger)
        return true
      })
      if (publish && saved === false) return { complete: false, reason: 'source_changed' }
    } catch {
      throw new Error('inventory_snapshot_write_failed')
    }
    if (publish) return metadata(row, row.inventory.length)
    return inventorySnapshotAt(snapshot, { now: now() ?? null, ttlMs })
  }

  async function current({ tenant, ledger, sourceKey }, reader = db) {
    // Check the newest publication, never search backwards for a matching old source.
    const row = await reader.inventorySnapshotHead(tenant, ledger)
    if (!row || row.tenant_id !== tenant || row.ledger !== ledger || row.complete !== true
      || !sourceKey || row.id.split(':')[2] !== sourceKey || !row.first_material_code) return null
    return metadata(row, row.row_count)
  }

  function metadata(row, count) {
    const snapshot = {
      inventorySnapshot: row.id, complete: true, count, dataAsOf: row.data_as_of,
      startedAt: row.started_at, finishedAt: row.finished_at,
    }
    return { ...snapshot, fresh: isInventorySnapshotFresh(snapshot, { now: now() ?? null, ttlMs }) }
  }

  async function load({ tenant, ledger, inventorySnapshot }) {
    if (![tenant, ledger, inventorySnapshot].every(v => typeof v === 'string' && v.trim())) return null
    try {
      const row = await db.selectOne(TABLE, { tenant_id: tenant, ledger, id: inventorySnapshot })
      if (!row || row.tenant_id !== tenant || row.ledger !== ledger || row.id !== inventorySnapshot
        || row.complete !== true || !hasMaterialCodes(row.inventory)) return null
      return inventorySnapshotAt({
        tenant, ledger, inventorySnapshot, complete: true, source: row.source, dataAsOf: row.data_as_of,
        startedAt: row.started_at, finishedAt: row.finished_at, inventory: row.inventory,
      }, { now: now() ?? null, ttlMs })
    } catch {
      throw new Error('inventory_snapshot_read_failed')
    }
  }

  return { capture, load, current }
}

module.exports = { createStockPreparationInventoryStore }
