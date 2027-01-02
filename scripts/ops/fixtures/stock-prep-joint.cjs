'use strict'

// Only the bundled, invented ledger is addressable. No credentials, connection settings or
// external inputs. Positions were taken from the two reviewed synthetic reconciliation sheets,
// independently of the PLM expansion below. Rebuilding them at run time would hide ID changes.
const {
  expandPlmProjectBom, PLM_STOCK_PREPARATION_BOM_READ_PLAN: plan,
} = require('../../../plugins/plugin-integration-core/lib/stock-preparation-bom-expansion.cjs')
const register = require('./stock-prep-position-register.json')
const { shortageQuantity } = require('../../../plugins/plugin-integration-core/lib/stock-preparation-shortage.cjs')

const tenant = 'demo-13f7045c-7297-40a7-8bc3-939cc511b1c0'
const ledger = 'SYN-LEDGER'
const warehouse = 'SYN-W01'
const cutoff = '2027-01-02T00:00:00.000Z'
const projects = ['SYN-PROJ-0001', 'SYN-PROJ-0002']
const scope = { tenant, ledger, warehouse, cutoff, projects }
const readPlan = {
  ...plan,
  part: { ...plan.part, designUnitField: 'Unit' },
  bomDetail: { ...plan.bomDetail, designUnitField: 'UsageUnit', relationshipIdField: 'LineId', relationshipConfigField: 'Position' },
}

function sourceRows() {
  const part = (OBJ_ID, IdentityNo, Unit) => ({ OBJ_ID, IdentityNo, Unit, IdentityName: IdentityNo, SysVer: 'V1' })
  const order = (order_id, part_id, quantity, sort_id) => ({ order_id, part_id, quantity, sort_id })
  return {
    DN_PDM_PathExAttrInfo: projects.map(FileCode => ({ FileCode, Parent_OBJ_ID: FileCode })),
    DN_PDM_PathInfo: projects.map(OBJ_ID => ({ OBJ_ID })),
    DN_PDM_OrderHeadInfo: projects.map(OBJ_ID => ({ OBJ_ID, path_id: OBJ_ID })),
    DN_PDM_OrderDetailInfo: [
      order(projects[0], 'assy', '2', '1'), order(projects[1], 'steel', '4', '1'),
      order(projects[1], 'wire', '1', '2'), order(projects[1], 'new', '5', '3'),
    ],
    DN_PDM_PartLibraryInfo: [
      part('assy', 'SYN-ASSY', '件'), part('steel', 'SYN-STEEL', 'kg'), part('washer', 'SYN-WASHER', '件'),
      part('wire', 'SYN-WIRE', '米'), part('new', 'SYN-NEW', '件'),
    ],
    DN_PDM_BomHeadInfo: [{ part_id: 'assy', bom_id: 'BOM-1', SysVer: 'V1', bom_able: true }],
    DN_PDM_BomDetailsInfo: [
      { bom_pid: 'BOM-1', part_id: 'steel', LineId: '001', Position: 'left', Bom_ExAttr1: '3.125', UsageUnit: 'kg' },
      { bom_pid: 'BOM-1', part_id: 'washer', LineId: '002', Position: 'right', Bom_ExAttr1: '2' },
    ],
  }
}

async function expand(source, projectNo) {
  const quantityFields = new Map([readPlan.orderDetail, readPlan.bomDetail].map(row => [row.object, row.quantityField]))
  const sourceAdapter = {
    async read({ object, filters = {}, cursor, limit }) {
      const matches = source[object].filter(row => Object.entries(filters).every(([k, v]) => row[k] === v))
      const offset = Number(cursor || 0)
      const records = matches.slice(offset, offset + limit)
      // The expansion stores numbers. Check the frozen decimal text before that
      // conversion can hide a change to a root or a single-level usage.
      const field = quantityFields.get(object)
      if (field) {
        for (const row of records) {
          const quantity = shortageQuantity(row[field])
          if (!quantity || shortageQuantity(Number(row[field]))?.text !== quantity.text) {
            throw new Error('Source quantity cannot be represented exactly in the reconciliation sheet')
          }
        }
      }
      const next = offset + records.length
      return { records, done: next === matches.length, nextCursor: next === matches.length ? null : String(next) }
    },
  }
  return expandPlmProjectBom({ sourceAdapter, projectNo, readPlan })
}

const stamp = { TenantKey: tenant, LedgerKey: ledger, DataAsOf: cutoff, Warehouse: warehouse }
function inventory(aligned) {
  const lot = (FItemID, MaterialCode, InventoryUnit, OnHand, extra = {}) => ({
    ...stamp, FItemID, MaterialCode, InventoryUnit, OnHand, Reserved: '0', InTransit: '0',
    ReservedScope: 'detail', ReservedStatus: 'ok', InTransitStatus: 'ok', ReservationKey: null,
    BatchManaged: 'no', BatchNo: null, LocationCode: 'L1', AuxiliaryKey: null, ...extra,
  })
  const steel = (BatchNo, LocationCode, quantity, Reserved, ReservationKey, InTransit = '0') =>
    lot(2, 'SYN-STEEL', 'kg', quantity, { BatchManaged: 'yes', BatchNo, LocationCode, Reserved, ReservationKey, InTransit })
  const rows = [
    lot(1, 'SYN-ASSY', '件', '2'),
    steel('001', 'L1', '4.5', '0.75', 'syn-reservation-1', '12'),
    steel('001', 'L2', '1', '0.25', 'syn-reservation-2'),
    steel('002', 'L1', '0.75', '0.25', 'syn-reservation-3'),
    { ...steel('001', 'L1', '100', '0', null), Warehouse: 'SYN-W02' },
    lot(3, 'SYN-WASHER', '件', '100', { Warehouse: 'SYN-W02' }),
    lot(4, 'SYN-WIRE', aligned ? '米' : '卷', '10'),
  ]
  if (aligned) rows.push(lot(5, 'SYN-NEW', '件', '0'))
  return rows.map((row, i) => ({ ...row, RecordKey: 'lot-' + i, RowNo: i + 1, TotalRows: rows.length }))
}

// Separate control book and allocated reservations. Never derive these numbers or
// position assignments from the stock view. The washer has an explicit zero here.
function reservations(aligned) {
  const control = (FItemID, MaterialCode, InventoryUnit, DetailCount, ReservedTotal) =>
    ({ ...stamp, FItemID, MaterialCode, InventoryUnit, DetailCount, ReservedTotal })
  const controls = [
    control(1, 'SYN-ASSY', '件', 1, '0'),
    control(2, 'SYN-STEEL', 'kg', 3, '1.250'),
    control(3, 'SYN-WASHER', '件', 0, '0'),
    control(4, 'SYN-WIRE', aligned ? '米' : '卷', 1, '0'),
  ]
  if (aligned) controls.push(control(5, 'SYN-NEW', '件', 1, '0'))
  const entry = (ReservationKey, BatchNo, LocationCode, Allocated) => ({
    ...stamp, FItemID: 2, MaterialCode: 'SYN-STEEL', InventoryUnit: 'kg',
    ReservationKey, BatchNo, LocationCode, AuxiliaryKey: null, Allocated,
  })
  return {
    controls,
    allocations: [entry('syn-reservation-1', '001', 'L1', '0.75'), entry('syn-reservation-2', '001', 'L2', '0.25'), entry('syn-reservation-3', '002', 'L1', '0.25')],
  }
}

const scenarios = [
  'baseline', 'aligned', 'mixed', 'remapped', 'quantity', 'control', 'allocation', 'misplaced', 'cutoff', 'drift', 'warehouse',
]

async function sample(name = 'baseline') {
  if (!scenarios.includes(name)) throw new Error('Unknown synthetic scenario')
  const source = sourceRows()
  if (name === 'remapped') source.DN_PDM_BomDetailsInfo[0].LineId = '009'
  if (name === 'quantity') source.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = '3.25'
  const plm = await Promise.all(projects.map(async projectNo =>
    ({ tenant, projectNo, dataAsOf: cutoff, expansion: await expand(source, projectNo) })))
  const aligned = name === 'aligned' || name === 'mixed'
  const input = {
    scope: structuredClone(scope), warehouseSetting: { ...stamp }, plm, register: structuredClone(register),
    inventoryReads: [inventory(aligned), inventory(aligned)], ...reservations(aligned),
  }
  if (name === 'mixed') {
    // Two units at different positions. No conversion rate or implicit warehouse total.
    for (const rows of input.inventoryReads) Object.assign(rows[3], { InventoryUnit: 'g', OnHand: '750', Reserved: '250' })
    Object.assign(input.allocations[2], { InventoryUnit: 'g', Allocated: '250' })
    Object.assign(input.controls[1], { DetailCount: 2, ReservedTotal: '1.00' })
    input.controls.push({ ...input.controls[1], InventoryUnit: 'g', DetailCount: 1, ReservedTotal: '250' })
  }
  if (name === 'misplaced') {
    // Both reservations are 0.25 kg. Only their position bindings reveal the swap.
    for (const rows of input.inventoryReads) rows[3].AuxiliaryKey = 'A1'
    Object.assign(input.allocations[1], { BatchNo: '002', LocationCode: 'L1', AuxiliaryKey: 'A1' })
    Object.assign(input.allocations[2], { BatchNo: '001', LocationCode: 'L2', AuxiliaryKey: null })
  }
  if (name === 'control') input.controls[1].ReservedTotal = '1.24'
  if (name === 'allocation') {
    input.allocations[0].Allocated = '0.25'
    input.allocations[1].Allocated = '0.75'
  }
  if (name === 'cutoff') input.inventoryReads[1][1].DataAsOf = '2027-01-02T00:00:00.001Z'
  if (name === 'drift') input.inventoryReads[1][0].OnHand = '3'
  if (name === 'warehouse') input.scope.warehouse = 'SYN-W99'
  return input
}

module.exports = { sample, scenarios, sourceRows, expand, reservations }
