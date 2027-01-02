'use strict'

const { randomUUID } = require('node:crypto')
const { createK3WiseSqlServerChannel } = require('./adapters/k3-wise-sqlserver-channel.cjs')
const { DEFAULT_READ_LIMIT, MAX_READ_LIMIT } = require('./contracts.cjs')
const { formatDecimal, toDecimal } = require('./stock-preparation-quantity.cjs')
const { shortageReviewReason } = require('./stock-preparation-shortage.cjs')

const { BATCH_LIMIT, BATCH_COLUMNS, inventoryMode, createDetailIndex } = require('./stock-preparation-inventory-basis.cjs')

const SOURCE = 'erp:k3-wise-sqlserver'
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000 // 数据库服务器的时钟可以比本机快这么多。
const MAX_ROWS = 100_000 // 每遍保留原默认 100 页 × 1000 行的容量，限制待比对的明细数。
// config.objects.inventory 指定只读清单内的 table 和 ledger。SQL Server 视图约定如下。
// TenantKey、LedgerKey、RecordKey、MaterialCode、Warehouse、InventoryUnit、ReservedStatus、InTransitStatus 用 varchar 或 nvarchar，禁用 nchar。
// FItemID 用 int 或 varchar/nvarchar。MaterialCode 必填且与 FItemID 一一对应，仅去首尾空白。RecordKey 在租户、账套内唯一，须区分批次、库位、辅助属性。
// RowNo、TotalRows 均 CAST AS int，范围内按 RecordKey 排序连续编号 1..TotalRows。空视图无法证明总数。
// OnHand、Reserved、InTransit 用 varchar 或 nvarchar 普通十进制文本，禁用 decimal 和科学计数。不得把整仓数量复制到每批。
// 状态取 ok、not_configured、permission_denied、read_failed。非 ok 时对应数量填 CAST(NULL AS varchar(50))，裸 NULL 会被当成 int。
// DataAsOf 用 varchar/nvarchar UTC ISO 文本（秒或毫秒，Z 结尾），实时视图取 SYSUTCDATETIME()，定时落表取落表时的 UTC 时间。
// 不能用 GETDATE() 等本地时间加 Z，否则旧数据会显得更新。
const TEXT = ['varchar', 'nvarchar']
const DETAIL = {
  RecordKey: TEXT, FItemID: ['int', ...TEXT], MaterialCode: TEXT, Warehouse: TEXT, InventoryUnit: TEXT, OnHand: TEXT,
  Reserved: TEXT, ReservedStatus: TEXT, InTransit: TEXT, InTransitStatus: TEXT,
}
const TYPES = { TenantKey: TEXT, LedgerKey: TEXT, DataAsOf: TEXT, RowNo: ['int'], TotalRows: ['int'], ...DETAIL }
// The legacy view keeps its original projection. Never infer a batch from RecordKey.
const BATCH_TYPES = { ...TYPES, ...Object.fromEntries(BATCH_COLUMNS.map(name => [name, TEXT])) }
const text = value => typeof value === 'string' ? value.trim() : ''

function timestamp(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null
  if (typeof value !== 'string') return null
  const iso = value.replace(/(T\d\d:\d\d:\d\d)Z$/, '$1.000Z')
  const date = new Date(iso)
  return iso.length === 24 && Number.isFinite(date.getTime()) && date.toISOString() === iso ? iso : null
}

function inventorySnapshotRemainingMs(snapshot, { now = new Date(), ttlMs = 24 * 60 * 60 * 1000 } = {}) {
  const start = Date.parse(timestamp(snapshot?.startedAt))
  const end = Date.parse(timestamp(snapshot?.finishedAt))
  const data = Date.parse(timestamp(snapshot?.dataAsOf))
  const current = Date.parse(timestamp(now))
  if (snapshot?.complete !== true || !Number.isSafeInteger(ttlMs) || ttlMs <= 0
    || !(start <= end && data <= end && end <= current)) return 0
  return Math.max(0, ttlMs - (current - Math.min(start, data)))
}

function isInventorySnapshotFresh(snapshot, options) {
  return inventorySnapshotRemainingMs(snapshot, options) > 0
}

function inventorySnapshotAt(snapshot, options) {
  const fresh = isInventorySnapshotFresh(snapshot, options)
  const { tenant, ledger, inventorySnapshot, dataAsOf, startedAt, finishedAt } = snapshot
  return {
    ...snapshot, dataAsOf: timestamp(dataAsOf), startedAt: timestamp(startedAt), finishedAt: timestamp(finishedAt), fresh,
    inventory: snapshot.inventory.map(row => ({ tenant, ledger, inventorySnapshot, ...row, fresh })),
  }
}

function sourceIssue(name, status) {
  if (status === 'ok') return undefined
  if (status === 'not_configured' || status === 'permission_denied') return name + '_' + status
  return name + '_read_failed'
}

function bucket() {
  return { places: 0, totals: [0n, 0n, 0n], detailCount: 0 }
}

function accumulate(target, amounts) {
  const places = Math.max(target.places, ...amounts.map(a => a.places))
  const scale = (units, from) => units * 10n ** BigInt(places - from)
  target.totals = amounts.map((a, i) => scale(target.totals[i], target.places) + scale(a.units, a.places))
  target.places = places
  target.detailCount++
}

function addLot(groups, row, detailed) {
  const identity = {
    erpMaterialInternalId: String(row.FItemID).trim(), erpMaterialCode: row.MaterialCode.trim(),
    warehouse: row.Warehouse.trim(), issueUnit: text(row.InventoryUnit),
  }
  const key = JSON.stringify(identity)
  if (!groups.has(key)) groups.set(key, { identity, ...bucket(), batches: detailed ? new Map() : null })
  const group = groups.get(key)
  const transit = sourceIssue('in_transit', row.InTransitStatus)
  group.inTransitReason = shortageReviewReason(group.inTransitReason, transit)
  // Once transit is unknown, no partial transit sum can be published.
  const values = [row.OnHand, row.Reserved, transit ? '0' : row.InTransit]
  const amounts = values.every(Boolean) ? values.map(toDecimal) : []
  // A positive lot must not hide a negative lot or negative net.
  const [gross, held] = amounts
  group.reason = shortageReviewReason(group.reason, !identity.issueUnit && 'missing_unit',
    sourceIssue('reserved', row.ReservedStatus), !amounts.length && 'invalid_quantity',
    (amounts.some(a => a.units < 0n) || (gross && gross.units * 10n ** BigInt(held.places)
      < held.units * 10n ** BigInt(gross.places))) && 'negative_stock')
  if (group.reason) return
  accumulate(group, amounts)
  if (!detailed || row.BatchNo === null) return
  // Always count every batch. For large groups withhold the list instead of showing a partial sum.
  if (!group.batches.has(row.BatchNo)) group.batches.set(row.BatchNo, group.batches.size < BATCH_LIMIT ? bucket() : null)
  if (group.batches.size <= BATCH_LIMIT) accumulate(group.batches.get(row.BatchNo), amounts)
}

function balances({ detailCount, places, totals: [onHand, reserved] }) {
  return {
    detailCount, onHand: formatDecimal(onHand, places), reserved: formatDecimal(reserved, places),
    netAvailable: formatDecimal(onHand - reserved, places),
  }
}

function summarize(group) {
  const { identity, places, totals, batches, reason, inTransitReason } = group
  if (reason) return { ...identity, status: 'review', reason }
  const { reserved, ...amounts } = balances(group)
  return {
    ...identity, ...amounts, reservedAlreadyDeducted: reserved,
    ...(batches && {
      batchCount: batches.size,
      batches: batches.size > BATCH_LIMIT ? null : [...batches.keys()].sort().map(batchNo =>
        ({ batchNo, ...balances(batches.get(batchNo)) })),
    }),
    ...(inTransitReason ? { inTransit: null, inTransitReason } : { inTransit: formatDecimal(totals[2], places) }),
  }
}

function validRow(row, columns) {
  return row && columns.every(c => Object.hasOwn(row, c))
    && Number.isSafeInteger(row.RowNo) && Number.isSafeInteger(row.TotalRows)
    && [row.TenantKey, row.LedgerKey, row.ReservedStatus, row.InTransitStatus].every(v => text(v) && text(v) === v)
    && text(row.RecordKey) && text(row.MaterialCode) && text(row.Warehouse) && typeof row.DataAsOf === 'string'
    && (Number.isSafeInteger(row.FItemID) || text(row.FItemID))
    && (row.InventoryUnit === null || typeof row.InventoryUnit === 'string')
    && [row.OnHand, row.Reserved, row.InTransit].every(v => v === null || v === ''
      || (typeof v === 'string' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v)))
}

async function readPages({ tenant, ledger, system, queryExecutor, pageSize = DEFAULT_READ_LIMIT }) {
  const view = system?.config?.objects?.inventory
  if (!text(tenant) || !text(ledger) || system?.tenantId !== tenant || view?.ledger !== ledger) return { reason: 'scope_mismatch' }
  if (system.kind !== SOURCE || typeof queryExecutor?.select !== 'function'
    || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_READ_LIMIT) return { reason: 'source_config_invalid' }
  const mode = inventoryMode(view)
  if (!mode) return { reason: 'source_config_invalid' }
  const detailed = mode === 'batch_location'
  const types = detailed ? BATCH_TYPES : TYPES
  const columns = Object.keys(types)
  const fields = [...Object.keys(DETAIL), ...(detailed ? BATCH_COLUMNS : [])]
  const acceptPosition = detailed ? createDetailIndex() : null
  const inventory = { ...view, columns, orderBy: 'RowNo' }
  const channel = createK3WiseSqlServerChannel({
    system: { ...system, config: { ...system.config, objects: { inventory } } }, queryExecutor,
  })
  const incomplete = { reason: 'source_incomplete' }
  const invalid = { reason: 'source_contract_invalid' }
  const pending = new Map()
  const groups = new Map()
  const materialById = new Map()
  const idByMaterial = new Map()
  let total
  let dataAsOf
  let latest
  for (const verify of [false, true]) {
    let count = 0
    let cursor = null
    const cursors = new Set()
    do {
      const { records, raw, done, nextCursor } = await channel.read({
        object: 'inventory', limit: pageSize, cursor, watermark: { RowNo: count },
        filters: { TenantKey: tenant, LedgerKey: ledger },
      })
      if (!records.length || records.length > pageSize || raw?.ok === false) return incomplete
      // mssql exposes the actual SQL type even when JS cannot distinguish nchar from varchar.
      if (records.columns && columns.some(c => !types[c].includes(records.columns[c]?.type?.declaration))) return invalid
      const offset = count
      for (const row of records) {
        if (!validRow(row, columns)) return invalid
        if (row.TenantKey !== tenant || row.LedgerKey !== ledger) return { reason: 'scope_mismatch' }
        const id = String(row.FItemID).trim()
        const code = row.MaterialCode.trim()
        if (!verify) {
          if ((materialById.has(id) && materialById.get(id) !== code)
            || (idByMaterial.has(code) && idByMaterial.get(code) !== id)) return invalid
          if (acceptPosition && !acceptPosition(row)) return invalid
          materialById.set(id, code)
          idByMaterial.set(code, id)
        }
        if (row.TotalRows > MAX_ROWS) return { reason: 'source_too_large' }
        total ??= row.TotalRows
        count++
        if (row.TotalRows !== total || row.RowNo !== count) return incomplete
        const time = timestamp(row.DataAsOf)
        if (!time) return invalid
        if (!dataAsOf || time < dataAsOf) dataAsOf = time
        if (!latest || time > latest) latest = time
        const key = row.RecordKey.trim()
        const detail = JSON.stringify(fields.map(c => row[c]))
        if (verify) {
          if (pending.get(key) !== detail) return incomplete
          pending.delete(key) // The same key cannot match twice on the second pass.
          addLot(groups, row, detailed)
        } else {
          if (pending.has(key)) return incomplete
          pending.set(key, detail)
        }
      }
      if (records.length !== Math.min(pageSize, total - offset)) return incomplete
      // Built-in reads always say done and advance by RowNo alone. Check only actual extra signals from custom executors.
      const meta = raw.metadata || {}
      const expected = {
        limit: pageSize, totalCount: total, dataRowCount: total, returnedRecordCount: records.length, hasMore: count < total,
      }
      if (meta.recordsMissing || Object.keys(expected).some(k => meta[k] !== undefined && meta[k] !== expected[k])
        || (raw.done !== undefined && typeof raw.done !== 'boolean') || (!done && nextCursor === null)) return incomplete
      cursor = nextCursor?.trim()
      if (nextCursor !== null) {
        if (done || count === total || typeof raw.nextCursor !== 'string' || !cursor || cursors.has(cursor)) return incomplete
        cursors.add(cursor)
      }
    } while (count < total)
  }
  return { dataAsOf, latest, inventory: Array.from(groups.values(), summarize) }
}

async function readStockPreparationInventory({ now = () => new Date(), ttlMs, ...input } = {}) {
  const startedAt = timestamp(now())
  let result
  try {
    result = startedAt ? await readPages(input) : { reason: 'invalid_time' }
  } catch {
    result = { reason: 'source_read_failed' }
  }
  const finishedAt = timestamp(now())
  const snapshot = { tenant: input.tenant, ledger: input.ledger, source: SOURCE, startedAt, finishedAt }
  // One row further ahead than the allowed skew invalidates both passes.
  const reason = result.reason || (!finishedAt || finishedAt < startedAt ? 'invalid_time'
    : Date.parse(result.latest) - Date.parse(finishedAt) > MAX_CLOCK_SKEW_MS ? 'source_contract_invalid' : null)
  if (reason) return { ...snapshot, complete: false, fresh: false, reason, inventorySnapshot: null, inventory: [] }
  return inventorySnapshotAt({
    ...snapshot, dataAsOf: result.dataAsOf < finishedAt ? result.dataAsOf : finishedAt, inventory: result.inventory, complete: true, inventorySnapshot: randomUUID(),
  }, { now: finishedAt, ttlMs })
}

module.exports = {
  readStockPreparationInventory, isInventorySnapshotFresh, inventorySnapshotAt, inventorySnapshotRemainingMs,
  inventoryTimestamp: timestamp,
}
