'use strict'

const { isDeepStrictEqual } = require('node:util')
const { readStockPreparationInventory, inventorySnapshotAt } = require('./stock-preparation-inventory-snapshot.cjs')

const TABLE = 'integration_stock_prep_inventory_snapshot'

// db is the plugin's scoped db.cjs helper. Only a completed channel read can reach the insert.
// The snapshot and its groups are one append-only row. No preceding snapshot is ever updated.
function createStockPreparationInventoryStore({ db, now = () => new Date(), ttlMs }) {
  async function capture(input) {
    const snapshot = await readStockPreparationInventory({ ...input, now, ttlMs })
    if (!snapshot.complete) return snapshot
    const row = {
      tenant_id: snapshot.tenant, ledger: snapshot.ledger, id: snapshot.inventorySnapshot,
      source: snapshot.source, data_as_of: new Date(snapshot.dataAsOf),
      started_at: new Date(snapshot.startedAt), finished_at: new Date(snapshot.finishedAt), complete: true,
      inventory: snapshot.inventory.map(({ tenant, ledger, inventorySnapshot, fresh, ...group }) => group),
    }
    try {
      await db.transaction(async trx => {
        const result = await trx.insertOne(TABLE, row)
        const saved = Array.isArray(result) ? result : result?.rows
        if (!isDeepStrictEqual(saved, [row])) throw new Error('inventory_insert_unconfirmed')
      })
    } catch {
      throw new Error('inventory_snapshot_write_failed')
    }
    return inventorySnapshotAt(snapshot, { now: now() ?? null, ttlMs })
  }

  async function load({ tenant, ledger, inventorySnapshot }) {
    if (![tenant, ledger, inventorySnapshot].every(v => typeof v === 'string' && v.trim())) return null
    try {
      const row = await db.selectOne(TABLE, { tenant_id: tenant, ledger, id: inventorySnapshot })
      if (!row || row.tenant_id !== tenant || row.ledger !== ledger || row.id !== inventorySnapshot
        || row.complete !== true || !Array.isArray(row.inventory) || !row.inventory.length) return null
      return inventorySnapshotAt({
        tenant, ledger, inventorySnapshot, complete: true, source: row.source, dataAsOf: row.data_as_of,
        startedAt: row.started_at, finishedAt: row.finished_at, inventory: row.inventory,
      }, { now: now() ?? null, ttlMs })
    } catch {
      throw new Error('inventory_snapshot_read_failed')
    }
  }

  return { capture, load }
}

module.exports = { createStockPreparationInventoryStore }
