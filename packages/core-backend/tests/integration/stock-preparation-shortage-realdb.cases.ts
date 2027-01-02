import { createRequire } from 'node:module'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { PluginContext } from '../../src/types/plugin'
import { createShortageDemo, projects } from '../fixtures/stock-preparation-shortage'

// Runs in the same PostgreSQL lane as the project write lock. No adapter can reach a live source.
export function defineStockPreparationShortageCases(createContext: () => PluginContext) {
  let demo: Awaited<ReturnType<typeof createShortageDemo>>
  const read = (query = {}) => demo.invoke('GET', 'stock-preparation/shortage', {}, {}, demo.actor, query)
  const refresh = () => demo.invoke('POST', 'stock-preparation/inventory/refresh')
  const configure = async () => {
    const res = await demo.invoke('PUT', 'stock-preparation/default-warehouse', {
      expectedVersion: 0, warehouseCode: demo.warehouse,
    })
    expect(res.statusCode).toBe(200)
  }

  beforeEach(async () => {
    vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
    demo = await createShortageDemo(createContext())
    for (const no of projects) await demo.pull(no)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await demo?.dispose()
  })

  async function exportRows(projectNo: string, reconciliation = false) {
    const xlsx = await import('xlsx')
    const file = await demo.invoke('GET', 'stock-preparation/prep-lines/export', {}, {}, demo.actor, {
      projectNo, ...(reconciliation && { layout: 'reconciliation' }),
    })
    expect(file.statusCode).toBe(200)
    const book = xlsx.read(file.sentBuffer, { type: 'buffer' })
    return xlsx.utils.sheet_to_json<Record<string, unknown>>(book.Sheets[book.SheetNames[0]])
  }

  test('synthetic-shortage: pull, export, choose a warehouse and count shared inventory once', async () => {
    for (const [index, projectNo] of projects.entries()) {
      const rows = await exportRows(projectNo)
      expect(rows).toHaveLength(3)
      expect(rows.every(row => row['生产编号'] === projectNo)).toBe(true)
      expect(String(rows.find(row => row['图号'] === 'SYN-STEEL')?.['总数量'])).toBe(['6.25', '4'][index])
    }
    const missing = await read()
    expect(missing.statusCode).toBe(409)
    expect(missing.body.error.details.reason).toBe('default_warehouse_missing')
    await configure()
    expect((await read()).body.error.details.reason).toBe('inventory_missing')
    const refused = await demo.invoke('POST', 'stock-preparation/inventory/refresh', {}, {}, demo.actor)
    expect(refused.statusCode).toBe(403)
    expect(demo.state.reads).toBe(0)
    const refreshed = await refresh()
    expect(refreshed.statusCode).toBe(200)
    expect(refreshed.body.data).toMatchObject({ configured: true, hasSnapshot: true, expired: false, count: 5 })

    const response = await read()
    expect(response.statusCode).toBe(200)
    const result = response.body.data
    const codeMatch = { matchedCodes: 4, distinctCodes: 5, missingCodeRows: 0 }
    expect(result).toMatchObject({
      projectCount: 2, complete: true, warehouseCode: demo.warehouse, warehouseInStock: true,
      total: 5, reviewCount: 2, codeMatch,
    })
    // 2 × 3.125 + 4 = 10.25. Three positions across two batches supply 6.25 − 1.25 = 5.
    // Neither the other warehouse's 100 nor the 12 in transit can offset this demand.
    expect(result.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        componentCode: 'SYN-STEEL', status: 'ready', designUnit: 'kg',
        demand: '10.25', netAvailable: '5', shortage: '5.25', inTransit: '12',
        stockBasis: {
          onHand: '6.25', reserved: '1.25', detailCount: 3, batchCount: 2,
          batches: [
            { batchNo: '001', detailCount: 2, onHand: '5.5', reserved: '1', netAvailable: '4.5' },
            { batchNo: '002', detailCount: 1, onHand: '0.75', reserved: '0.25', netAvailable: '0.5' },
          ],
        },
        projects: [{ projectNo: projects[0], quantity: '6.25' }, { projectNo: projects[1], quantity: '4' }],
      }),
      expect.objectContaining({ componentCode: 'SYN-WASHER', demand: '4', netAvailable: '0', shortage: '4' }),
      expect.objectContaining({ componentCode: 'SYN-ASSY', demand: '2', netAvailable: '2', shortage: '0' }),
      expect.objectContaining({ componentCode: 'SYN-NEW', status: 'review', reason: 'code_not_in_stock', shortage: null }),
      expect.objectContaining({ componentCode: 'SYN-WIRE', status: 'review', reason: 'unit_mismatch', shortage: null }),
    ]))
    expect(JSON.stringify(result)).not.toMatch(/syn-reservation-|syn-lot-|LocationCode|AuxiliaryKey/)
    const page = await read({ page: '3', pageSize: '2' })
    expect(page.body.data).toMatchObject({ codeMatch, total: 5, inventorySnapshot: result.inventorySnapshot })
    expect(page.body.data.items).toEqual(result.items.slice(4))
    expect(demo.state.reads).toBe(2)
  })

  test('synthetic-shortage: the reconciliation workbook keeps stable occurrence paths and independent units', async () => {
    const first = await exportRows(projects[0], true)
    expect(first).toHaveLength(3)
    const line = (code: string) => first.find(row => row['图号'] === code)
    const root = line('SYN-ASSY')
    expect(root).toMatchObject({ 'BOM 路径': '["assy"]', '安装位置路径': '[]', '单位': '件', '核对提示': '根件' })
    expect(root?.['BOM 行标识']).toMatch(/^bom-v1-[a-f0-9]{64}$/)
    expect(line('SYN-STEEL')).toMatchObject({
      '父行标识': root?.['BOM 行标识'], 'BOM 路径': '["assy","steel"]', '安装位置路径': '["left"]',
      '单层用量': '3.125', '单位': 'kg', '总数量': '6.25', '核对提示': '按安装位置核对',
    })
    expect(line('SYN-WASHER')).toMatchObject({
      '安装位置路径': '["right"]', '单位': '件', '总数量': '4', '核对提示': '按安装位置核对',
    })
    const second = await exportRows(projects[1], true)
    const other = second.find(row => row['图号'] === 'SYN-STEEL')
    expect(other?.['BOM 行标识']).not.toBe(line('SYN-STEEL')?.['BOM 行标识'])
    expect(other).toMatchObject({ '总数量': '4', '单位': 'kg', 'BOM 路径': '["steel"]' })
    await demo.fillNote(projects[0], 'SYN-STEEL', '合成备注')
    await demo.apply(projects[0])
    expect(await exportRows(projects[0], true)).toEqual(first)
    const printed = await exportRows(projects[0])
    expect(printed[0]).not.toHaveProperty('BOM 行标识')
    await demo.checkDeliveryHistory(projects[0])
    expect(demo.state.reads).toBe(0)
  })

  test('synthetic-shortage: reconcile exported positions and both captured stock reads without re-querying', async () => {
    const load = createRequire(import.meta.url)
    const { reservations } = load('../../../../scripts/ops/fixtures/stock-prep-joint.cjs')
    const { reconcileStockPreparationAtCutoff } = load(
      '../../../../plugins/plugin-integration-core/lib/stock-preparation-joint-reconciliation.cjs',
    )
    await configure()
    expect((await refresh()).statusCode).toBe(200)
    const current = (await read()).body.data
    // Fix the scope independently of any returned stock row.
    const { asOf: cutoff, ledger } = demo
    const tenant = demo.tenantId
    const warehouse = current.warehouseCode
    const plm = []
    const rows = []
    // Bind the workbook's actual position IDs to the independently known native detail IDs.
    // Both projects use the same steel, so matching by material code alone would be ambiguous.
    const ids = new Map([['["left"]', '001'], ['["right"]', '002']])
    for (const projectNo of projects) {
      plm.push({ projectNo, tenant, dataAsOf: cutoff, expansion: await demo.expand(projectNo) })
      for (const line of await exportRows(projectNo, true)) {
        expect(line['来源']).toBe('PLM')
        const path = String(line['安装位置路径'])
        rows.push({
          projectNo, positionId: line['BOM 行标识'], parentPositionId: line['父行标识'] || null,
          nativeLineId: path === '[]' ? null : ids.get(path),
          path: JSON.parse(String(line['BOM 路径'])), positions: JSON.parse(path),
          componentCode: line['图号'], designUnit: line['单位'],
          rawQuantity: line['单层用量'], totalQuantity: line['总数量'],
        })
      }
    }
    const { controls, allocations } = reservations(false)
    for (const entry of [...controls, ...allocations]) {
      entry.TenantKey = tenant
      entry.DataAsOf = cutoff
    }
    const input = {
      scope: { tenant, ledger, warehouse, projects, cutoff }, plm, register: { tenant, dataAsOf: cutoff, rows },
      warehouseSetting: { TenantKey: tenant, LedgerKey: ledger, Warehouse: demo.warehouse, DataAsOf: cutoff },
      inventoryReads: demo.state.captures, controls, allocations,
    }
    const report = await reconcileStockPreparationAtCutoff(input)
    expect(report).toMatchObject({ status: 'review', cutoff, codeMatch: current.codeMatch, reviewCount: 2 })
    expect(report.positions).toHaveLength(6)
    expect(report.items).toMatchObject(current.items)
    expect(report.controls).toContainEqual(expect.objectContaining({
      componentCode: 'SYN-STEEL', reservedTotal: '1.25', allocatedTotal: '1.25', inventoryReserved: '1.25', detailCount: 3,
    }))
    allocations[0].LocationCode = 'L2'
    expect(await reconcileStockPreparationAtCutoff(input)).toMatchObject({
      status: 'blocked', reason: 'allocation_mismatch', difference: {
        inventoryPosition: { batchNo: '001', locationCode: 'L1' },
        allocationPosition: { batchNo: '001', locationCode: 'L2' },
      },
    })
    expect(demo.state.reads).toBe(2)
    expect((await read()).body.data).toEqual(current)
  })

  test('synthetic-shortage: re-pull without duplicating demand or overwriting a human note', async () => {
    await demo.fillNote(projects[0], 'SYN-STEEL', '合成备注')
    await demo.apply(projects[0])
    const first = await exportRows(projects[0])
    expect(first).toHaveLength(3)
    expect(first.find(row => row['图号'] === 'SYN-STEEL')?.['备注']).toBe('合成备注')
    expect((await exportRows(projects[1])).some(row => row['备注'] === '合成备注')).toBe(false)
    await configure()
    expect((await refresh()).statusCode).toBe(200)
    expect((await read()).body.data.items).toContainEqual(expect.objectContaining({
      componentCode: 'SYN-STEEL', demand: '10.25', shortage: '5.25',
    }))
  })

  test('synthetic-shortage: an absent warehouse does not turn every demand into a shortage', async () => {
    await configure()
    expect((await refresh()).statusCode).toBe(200)
    const update = (warehouseCode: string, expectedVersion: number) =>
      demo.invoke('PUT', 'stock-preparation/default-warehouse', { warehouseCode, expectedVersion })
    expect((await update('SYN-W99', 1)).statusCode).toBe(200)
    const missing = (await read()).body.data
    expect(missing).toMatchObject({ warehouseInStock: false, reviewCount: 5 })
    expect(missing.items).toHaveLength(5)
    for (const entry of missing.items) {
      expect(entry).toMatchObject({ status: 'review', shortage: null })
      expect(entry).not.toHaveProperty('stockBasis')
      expect(entry).not.toHaveProperty('netAvailable')
    }
    expect(missing.items).toContainEqual(expect.objectContaining({
      componentCode: 'SYN-STEEL', demand: '10.25', reason: 'warehouse_not_in_stock',
    }))
    expect((await update('SYN-W02', 2)).statusCode).toBe(200)
    const other = (await read()).body.data
    expect(other.warehouseInStock).toBe(true)
    expect(other.items).toContainEqual(expect.objectContaining({
      componentCode: 'SYN-STEEL', demand: '10.25', netAvailable: '100', shortage: '0', inTransit: '0',
      stockBasis: expect.objectContaining({ detailCount: 1, batchCount: 1, reserved: '0' }),
    }))
    expect(demo.state.reads).toBe(2)
  })

  test('synthetic-shortage: duplicate allocations or positions never supersede the verified snapshot', async () => {
    await configure()
    expect((await refresh()).statusCode).toBe(200)
    const original = (await read()).body.data
    const [, first, second] = demo.state.input
    const originalRow = { ...second }
    for (const change of [
      { ReservationKey: first.ReservationKey }, { LocationCode: first.LocationCode }, { ReservedScope: 'warehouse' },
    ]) {
      Object.assign(second, originalRow, change)
      const rejected = await refresh()
      expect(rejected.statusCode).toBe(422)
      expect(rejected.body.error.details.reason).toBe('source_contract_invalid')
      expect(JSON.stringify(rejected.body)).not.toMatch(/syn-reservation-|syn-lot-/)
      const checked = (await read()).body.data
      expect(checked.inventorySnapshot).toBe(original.inventorySnapshot)
      expect(checked.items).toEqual(original.items)
    }
  })

  test('synthetic-shortage: distinguish unavailable reservations from unavailable transit', async () => {
    await configure()
    for (const lot of demo.state.input) {
      if (lot.MaterialCode === 'SYN-ASSY') {
        lot.Reserved = null
        lot.ReservedScope = null
        lot.ReservedStatus = 'permission_denied'
      } else if (lot.MaterialCode === 'SYN-STEEL' && lot.OnHand === '0.75') {
        lot.InTransit = null
        lot.InTransitStatus = 'not_configured'
      }
    }
    expect((await refresh()).statusCode).toBe(200)
    const result = (await read()).body.data
    expect(result.reviewCount).toBe(3)
    expect(result.items).toContainEqual(expect.objectContaining({
      componentCode: 'SYN-ASSY', status: 'review', shortage: null, reason: 'reserved_permission_denied',
    }))
    expect(result.items).toContainEqual(expect.objectContaining({
      componentCode: 'SYN-STEEL', status: 'ready', netAvailable: '5', shortage: '5.25',
      inTransit: null, inTransitReason: 'in_transit_not_configured',
    }))
  })

  test('synthetic-shortage: a second-pass query failure leaves only the verified local snapshot', async () => {
    await configure()
    expect((await refresh()).statusCode).toBe(200)
    const original = (await read()).body.data
    expect(demo.state.reads).toBe(2)
    const changed = demo.state.input.find(lot => lot.MaterialCode === 'SYN-STEEL' && lot.OnHand === '4.5')
    expect(changed).toBeDefined()
    changed!.OnHand = '9.75'
    demo.state.failOnRead = 4
    const failed = await refresh()
    expect(failed.statusCode).toBe(422)
    expect(failed.body.error).toMatchObject({
      code: 'STOCK_PREP_INVENTORY_REFRESH_FAILED', details: { reason: 'source_read_failed' },
    })
    expect(failed.body.data).toBeUndefined()
    expect(demo.state.reads).toBe(4)
    const rechecked = await read()
    expect(rechecked.statusCode).toBe(200)
    expect(rechecked.body.data.inventorySnapshot).toBe(original.inventorySnapshot)
    expect(rechecked.body.data.items).toEqual(original.items)
    expect(rechecked.body.data.codeMatch).toEqual(original.codeMatch)
    expect(demo.state.reads).toBe(4)
    expect((await refresh()).statusCode).toBe(200)
    const recovered = (await read()).body.data
    expect(recovered.inventorySnapshot).not.toBe(original.inventorySnapshot)
    expect(recovered.items).toContainEqual(expect.objectContaining({ componentCode: 'SYN-STEEL', shortage: '0' }))
    expect(demo.state.reads).toBe(6)
  })

  test('synthetic-shortage: reject drift, expire the old snapshot and recover with fresh stock', async () => {
    await configure()
    expect((await refresh()).statusCode).toBe(200)
    const original = (await read()).body.data
    demo.state.drift = true
    const drift = await refresh()
    expect(drift.statusCode).toBe(422)
    expect(drift.body.error.details.reason).toBe('source_incomplete')
    expect((await read()).body.data.inventorySnapshot).toBe(original.inventorySnapshot)
    demo.state.drift = false
    expect(original.inventoryRemainingMs).toBe(86_400_000)
    demo.state.now += 86_400_000 - 1
    expect((await read()).body.data).toMatchObject({
      inventoryRemainingMs: 1, resultVersion: original.resultVersion, inventorySnapshot: original.inventorySnapshot,
    })
    demo.state.now += 1
    const stale = await read()
    expect(stale.statusCode).toBe(409)
    expect(stale.body.error.details.reason).toBe('inventory_expired')
    expect(stale.body.data).toBeUndefined()

    for (const lot of demo.state.input) {
      lot.DataAsOf = new Date(demo.state.now).toISOString()
      if (lot.MaterialCode === 'SYN-STEEL' && lot.OnHand === '4.5') lot.OnHand = '9.75'
    }
    expect((await refresh()).statusCode).toBe(200)
    const recovered = (await read()).body.data
    expect(recovered.inventorySnapshot).not.toBe(original.inventorySnapshot)
    expect(recovered.inventoryRemainingMs).toBe(86_400_000)
    expect(recovered.items).toContainEqual(expect.objectContaining({
      componentCode: 'SYN-STEEL', netAvailable: '10.25', shortage: '0',
    }))
    expect(demo.state.reads).toBe(6)
  })
}
