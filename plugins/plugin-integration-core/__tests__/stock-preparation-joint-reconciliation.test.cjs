'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { resolve } = require('node:path')
const { sample, expand, sourceRows, scenarios } = require('../../../scripts/ops/fixtures/stock-prep-joint.cjs')
const { reconcileStockPreparationAtCutoff: reconcile } = require('../lib/stock-preparation-joint-reconciliation.cjs')

// Exercise negative cases through the same entry point as the report.
async function refuses(base, reason, change) {
  const data = structuredClone(base)
  change(data)
  const result = await reconcile(data)
  assert.deepEqual([result.status, result.reason], ['blocked', reason], String(change))
  for (const field of ['items', 'positions', 'controls', 'codeMatch']) assert.equal(Object.hasOwn(result, field), false)
}

function nestedSource() {
  const source = sourceRows()
  const details = source.DN_PDM_BomDetailsInfo
  // A second steel mount, with its own child in each occurrence. The same child ID is
  // legitimate under different parent occurrences.
  details.push({ ...details[0], LineId: '003', Position: 'rear' })
  source.DN_PDM_BomHeadInfo.push({ part_id: 'steel', bom_id: 'BOM-2', SysVer: 'V1', bom_able: true })
  details.push({ ...details[1], bom_pid: 'BOM-2', LineId: '001', Position: 'inner' })
  return source
}

async function mappingCases(base) {
  const capture = data => data.plm[0].expansion
  const child = data => capture(data).rows[1]
  // Both changes would round to the original number in the workbook.
  for (const mutate of [
    source => { source.DN_PDM_OrderDetailInfo[0].quantity = '2.0000000000000001' },
    source => { source.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = '3.1250000000000001' },
  ]) {
    const source = sourceRows()
    mutate(source)
    const expansion = await expand(source, base.plm[0].projectNo)
    await refuses(base, 'incomplete_plm', data => { data.plm[0].expansion = expansion })
  }
  const padded = sourceRows()
  padded.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = '3.1250000000000000'
  const equivalent = structuredClone(base)
  equivalent.plm[0].expansion = await expand(padded, base.plm[0].projectNo)
  assert.deepEqual(await reconcile(equivalent), await reconcile(base))
  for (const field of ['path', 'positions', 'componentCode', 'designUnit', 'rawQuantity', 'totalQuantity']) {
    await refuses(base, 'position_evidence_mismatch', data => { delete data.register.rows[1][field] })
  }
  await refuses(base, 'incomplete_plm', data => { capture(data).summary.rowsExpanded++ })
  await refuses(base, 'incomplete_plm', data => { capture(data).summary.duplicateSiblingsCollapsed = 1 })
  await refuses(base, 'incomplete_plm', data => { capture(data).summary.rowErrorsTruncated = true })
  await refuses(base, 'incomplete_plm', data => { child(data).source = 'manual_supplement' })
  await refuses(base, 'incomplete_plm', data => { child(data).active = false })
  await refuses(base, 'incomplete_plm', data => { capture(data).rowErrors.push({}) })
  await refuses(base, 'invalid_position', data => { child(data).sourceRelationship.config = 'LEFT' })
  await refuses(base, 'invalid_position', data => { child(data).path = '["steel"]' })
  await refuses(base, 'invalid_position', data => { delete child(data).parentOccurrenceKey })
  await refuses(base, 'invalid_position', data => { capture(data).rows[0].sourceRelationship = { id: 'fake' } })
  await refuses(base, 'invalid_quantity', data => { child(data).rawQuantity = -1 })
  await refuses(base, 'quantity_mismatch', data => { child(data).totalQuantity = 6.25001 })
  await refuses(base, 'parent_missing', data => {
    capture(data).rows.shift()
    capture(data).summary.rowsExpanded--
  })
  await refuses(base, 'mapping_incomplete', data => { data.register.rows.pop() })
  await refuses(base, 'invalid_register', data => { data.register.rows[1].nativeLineId = '002' })
  await refuses(base, 'invalid_register', data => { data.register.rows[1] = data.register.rows[0] })
  await refuses(base, 'invalid_register', data => { data.register.rows[0].nativeLineId = '0' })
  for (const id of [1, null, '', '001 ', '0\n01']) {
    await refuses(base, 'invalid_position', data => { child(data).sourceRelationship.id = id })
  }
  await refuses(base, 'mapping_changed', data => { child(data).sourceRelationship.id = '1' })
  await refuses(base, 'duplicate_relationship', data => { child(data).sourceRelationship.id = '002' })
  const swapped = structuredClone(base)
  child(swapped).sourceRelationship.id = '002'
  capture(swapped).rows[2].sourceRelationship.id = '001'
  assert.equal((await reconcile(swapped)).difference.previousPositionId, base.register.rows[2].positionId)

  const data = structuredClone(base)
  const { projectNo } = data.plm[0]
  data.plm[0].expansion = await expand(nestedSource(), projectNo)
  const [root, left, washer] = data.register.rows
  const rear = { ...left, positions: ['rear'], nativeLineId: '003',
    positionId: 'bom-v1-91939132984c4286fe445d3048dcab1406757e5ba3b36227f47c0a604df2367d' }
  const inner = (parent, id) => ({
    ...washer, parentPositionId: parent.positionId, positionId: 'bom-v1-' + id, nativeLineId: '001',
    positions: [...parent.positions, 'inner'], path: [...parent.path, 'washer'], totalQuantity: '12.5',
  })
  data.register.rows.push(rear,
    inner(left, '5c01797e388edf601c413a21ae92470d7b588a541577929043bc8a5635337c3b'),
    inner(rear, '8b64fcb57f61fb78b35cb32834449eedc60287d85dd90dd23b1cd76b44dfbe92'))
  const verified = await reconcile(data)
  assert.equal(verified.status, 'review')
  assert.deepEqual(verified.positions.filter(p => p.nativeLineId === '001').map(p => p.parentPositionId),
    [root.positionId, left.positionId, rear.positionId])
  assert.equal(verified.items.find(r => r.componentCode === 'SYN-WASHER').demand, '29')
  await refuses(data, 'position_evidence_mismatch', changed => {
    // Same parent quantity and same material. Even the extended total is unchanged.
    const children = capture(changed).rows.filter(row => row.depth === 2)
    children[0].rawQuantity = 3
    children[0].totalQuantity = 18.75
    children[1].rawQuantity = 1
    children[1].totalQuantity = 6.25
  })
}

async function separateControlUnits() {
  const data = await sample('mixed')
  const report = await reconcile(data)
  assert.equal(report.status, 'review')
  assert.equal(report.reviewCount, 1)
  const steel = report.items.find(r => r.componentCode === 'SYN-STEEL')
  assert.deepEqual([steel.reason, steel.demand, steel.netAvailable, steel.shortage], ['unit_mismatch', '10.25', undefined, null])
  assert.deepEqual(steel.inventoryUnits, ['g', 'kg'])
  assert.equal(report.items.find(r => r.componentCode === 'SYN-WASHER').shortage, '4')
  const books = report.controls.filter(c => c.componentCode === 'SYN-STEEL')
  assert.deepEqual(books.map(c => [c.issueUnit, c.detailCount, c.reservedTotal, c.allocatedTotal, c.inventoryReserved]), [
    ['g', 1, '250', '250', '250'], ['kg', 2, '1', '1', '1'],
  ])
  await refuses(data, 'missing_control', d => { d.controls.pop() })
  await refuses(data, 'invalid_control', d => { d.controls.push({ ...d.controls.at(-1) }) })
  await refuses(data, 'reservation_total_mismatch', d => {
    d.controls.at(-1).ReservedTotal = '249'
    d.controls[1].ReservedTotal = '2'
  })
  await refuses(data, 'allocation_mismatch', d => { d.allocations[2].InventoryUnit = 'kg' })
  await refuses(data, 'invalid_inventory', d => {
    // A physical position cannot be duplicated by merely changing its unit.
    for (const rows of d.inventoryReads) rows[3].BatchNo = '001'
  })
  data.controls.reverse()
  assert.deepEqual(await reconcile(data), report)
}

async function reservationCases(base) {
  await separateControlUnits()
  const swapped = await reconcile(await sample('misplaced'))
  assert.equal(swapped.reason, 'allocation_mismatch')
  const identity = { warehouse: 'SYN-W01', componentCode: 'SYN-STEEL', issueUnit: 'kg' }
  assert.deepEqual(swapped.difference, {
    componentCode: 'SYN-STEEL', issueUnit: 'kg', reserved: '0.25', allocated: '0.25',
    inventoryPosition: { ...identity, batchNo: '001', locationCode: 'L2', auxiliaryKey: null },
    allocationPosition: { ...identity, batchNo: '002', locationCode: 'L1', auxiliaryKey: 'A1' },
  })
  assert.doesNotMatch(JSON.stringify(swapped), /syn-reservation-|ReservationKey|RecordKey|FItemID/)
  for (const field of ['BatchNo', 'LocationCode', 'AuxiliaryKey', 'FItemID', 'MaterialCode', 'InventoryUnit', 'Allocated']) {
    await refuses(base, 'allocation_mismatch', data => { delete data.allocations[0][field] })
  }
  await refuses(base, 'allocation_mismatch', data => { data.allocations[1].BatchNo = '1' })
  await refuses(base, 'allocation_mismatch', data => { data.allocations[1].AuxiliaryKey = 'A' })
  await refuses(base, 'allocation_mismatch', data => { data.allocations.pop() })
  await refuses(base, 'invalid_allocation', data => { data.allocations[1] = data.allocations[0] })
  await refuses(base, 'orphan_allocation', data => {
    data.allocations.push({ ...data.allocations[0], ReservationKey: 'extra' })
  })
  await refuses(base, 'scope_mismatch', data => { data.allocations[0].Warehouse = 'SYN-W02' })
  await refuses(base, 'scope_mismatch', data => { data.controls[0].Warehouse = 'SYN-W02' })
  await refuses(base, 'missing_control', data => { data.controls.splice(2, 1) })
  await refuses(base, 'missing_control', data => { data.controls.splice(1, 1) })
  await refuses(base, 'invalid_control', data => { data.controls.push(data.controls[0]) })
  await refuses(base, 'invalid_control', data => { data.controls[1].InventoryUnit = 'KG' })
  await refuses(base, 'invalid_control', data => { data.controls[1].FItemID = '02' })
  await refuses(base, 'invalid_control', data => { data.controls[1].DetailCount++ })
  await refuses(base, 'reservation_total_mismatch', data => { data.controls[2].ReservedTotal = '1' })
  await refuses(base, 'reservation_total_mismatch', data => {
    data.controls[0].ReservedTotal = '1.25'
    data.controls[1].ReservedTotal = '0'
  })
  for (const value of [0, null, '', '1.25e0', ' 1.25', '-1.25', '01.250']) {
    await refuses(base, 'invalid_control', data => { data.controls[1].ReservedTotal = value })
  }
  await refuses(base, 'invalid_stock', data => {
    for (const rows of data.inventoryReads) {
      rows[1].OnHand = '0.5' // control total and overall stock still balance, one lot is over-reserved
      rows[2].OnHand = '5'
    }
  })
  await refuses(base, 'invalid_inventory', data => {
    for (const rows of data.inventoryReads) rows[2].LocationCode = 'L1'
  })
  await refuses(base, 'invalid_inventory', data => {
    for (const rows of data.inventoryReads) rows[2].ReservationKey = rows[1].ReservationKey
  })
  await refuses(base, 'invalid_inventory', data => {
    for (const rows of data.inventoryReads) rows[1].ReservedScope = 'warehouse'
  })
  await refuses(base, 'invalid_stock', data => {
    for (const rows of data.inventoryReads) Object.assign(rows[1], {
      ReservedStatus: 'read_failed', Reserved: null, ReservedScope: null, ReservationKey: null,
    })
  })

  const precise = structuredClone(base)
  for (const rows of precise.inventoryReads) rows[1].Reserved = '0.7500000000000000001'
  precise.allocations[0].Allocated = '0.75000000000000000010'
  assert.equal((await reconcile(precise)).reason, 'reservation_total_mismatch')
  precise.controls[1].ReservedTotal = '1.2500000000000000001'
  const steel = (await reconcile(precise)).items.find(r => r.componentCode === 'SYN-STEEL')
  assert.deepEqual([steel.netAvailable, steel.shortage], ['4.9999999999999999999', '5.2500000000000000001'])
}

async function cutoffCases(base, expected) {
  for (const bad of [null, undefined, new Date(base.scope.cutoff), '2027-01-02', '2027-02-29T00:00:00Z',
    '2027-01-02T08:00:00+08:00', '2027-01-02T00:00:00.0001Z', '2027-01-01T23:59:59.999Z']) {
    await refuses(base, 'cutoff_mismatch', data => { data.plm[1].dataAsOf = bad })
  }
  await refuses(base, 'invalid_scope', data => { data.scope.cutoff = 'invalid' })
  await refuses(base, 'invalid_scope', data => { data.scope.projects[0] = data.scope.projects[1] })
  await refuses(base, 'scope_mismatch', data => { data.plm[0] = data.plm[1] })
  await refuses(base, 'scope_mismatch', data => { data.register.tenant = 'other' })
  await refuses(base, 'cutoff_mismatch', data => { data.register.dataAsOf = null })
  await refuses(base, 'warehouse_unverified', data => { delete data.warehouseSetting })
  await refuses(base, 'warehouse_unverified', data => {
    for (const rows of data.inventoryReads) for (const row of rows) row.Warehouse = 'ZZ-' + row.Warehouse
    data.scope.warehouse = data.warehouseSetting.Warehouse = 'SYN-W99'
    for (const row of [...data.controls, ...data.allocations]) row.Warehouse = data.scope.warehouse
  })
  for (const table of [d => d.controls[1], d => d.allocations[2], d => d.warehouseSetting,
    d => d.inventoryReads[0][4], d => d.inventoryReads[1][4]]) {
    await refuses(base, 'cutoff_mismatch', data => { table(data).DataAsOf = '2027-01-02T00:00:00.001Z' })
    for (const field of ['TenantKey', 'LedgerKey']) {
      await refuses(base, 'scope_mismatch', data => { table(data)[field] += 'other' })
    }
  }
  await refuses(base, 'inventory_changed', data => { data.inventoryReads[1].push(data.inventoryReads[1][0]) })
  await refuses(base, 'inventory_changed', data => { data.inventoryReads[1][2].ReservationKey = 'other' })
  await refuses(base, 'inventory_changed', data => { data.inventoryReads.forEach(pass => pass.pop()) })
  const seconds = structuredClone(base)
  seconds.plm[0].dataAsOf = '2027-01-02T00:00:00Z'
  seconds.inventoryReads[1][0].DataAsOf = seconds.plm[0].dataAsOf
  assert.deepEqual(await reconcile(seconds), expected)
  const changing = structuredClone(base)
  const pending = reconcile(changing)
  changing.controls.length = 0
  changing.inventoryReads[1][1].Reserved = '4'
  changing.scope.warehouse = 'SYN-W02'
  assert.deepEqual(await pending, expected)
  const ordered = structuredClone(base)
  ordered.plm[0].expansion.rows.reverse()
  ordered.plm.reverse()
  ordered.register.rows.reverse()
  ordered.controls.reverse()
  ordered.allocations.reverse()
  ordered.inventoryReads[1].reverse().forEach((row, i) => { row.RowNo = i + 1 })
  assert.deepEqual(await reconcile(ordered), expected)
}

async function materialCases() {
  const aligned = await sample('aligned')
  const matched = await reconcile(aligned)
  assert.equal(matched.status, 'matched')
  assert.equal(matched.reviewCount, 0)
  assert.equal(matched.codeMatch.matchedCodes, 5)
  assert.equal(matched.items.find(r => r.componentCode === 'SYN-NEW').shortage, '5')
  for (const [column, field, reason] of [
    ['IdentityNo', 'componentCode', 'missing_component_code'], ['Unit', 'designUnit', 'missing_unit'],
  ]) {
    const data = structuredClone(aligned)
    const source = sourceRows()
    delete source.DN_PDM_PartLibraryInfo.find(row => row.OBJ_ID === 'new')[column]
    data.plm[1].expansion = await expand(source, data.plm[1].projectNo)
    const line = data.register.rows.find(row => row.componentCode === 'SYN-NEW')
    line[field] = '' // The actual reconciliation sheet exports an empty cell.
    const report = await reconcile(data)
    assert.equal(report.status, 'review')
    assert.equal(report.reviewCount, 1)
    assert.equal(report.items.find(r => r.reason === reason).shortage, null)
    assert.equal(report.items.find(r => r.componentCode === 'SYN-STEEL').shortage, '5.25')
    delete line[field]
    assert.equal((await reconcile(data)).reason, 'position_evidence_mismatch')
  }
  const plmAndSheet = (data, value) => {
    Object.assign(data.plm[0].expansion.rows[1], value)
    Object.assign(data.register.rows[1], value)
  }
  const conflict = structuredClone(aligned)
  plmAndSheet(conflict, { designUnit: 'KG' })
  const mixed = (await reconcile(conflict)).items.find(r => r.componentCode === 'SYN-STEEL')
  assert.deepEqual(mixed.designUnits, ['KG', 'kg'])
  assert.deepEqual([mixed.reason, mixed.demand, mixed.shortage], ['unit_mismatch', null, null])
  plmAndSheet(conflict, { designUnit: null })
  assert.equal((await reconcile(conflict)).items.find(r => r.componentCode === 'SYN-STEEL').reason, 'missing_unit')
  plmAndSheet(conflict, { componentCode: null })
  const missing = await reconcile(conflict)
  assert.equal(missing.codeMatch.missingCodeRows, 1)
  assert.equal(missing.items.find(r => !r.componentCode).reason, 'missing_component_code')

  const codes = structuredClone(aligned)
  codes.plm[1].expansion.rows.find(r => r.componentCode === 'SYN-NEW').componentCode = '001'
  codes.register.rows.find(r => r.componentCode === 'SYN-NEW').componentCode = '001'
  codes.controls.at(-1).MaterialCode = '1'
  for (const rows of codes.inventoryReads) rows.at(-1).MaterialCode = '1'
  const leadingZeros = await reconcile(codes)
  assert.deepEqual(leadingZeros.inventoryOnly, ['1'])
  assert.equal(leadingZeros.items.find(r => r.componentCode === '001').reason, 'code_not_in_stock')
  await refuses(aligned, 'invalid_inventory', data => {
    for (const rows of data.inventoryReads) rows[4].MaterialCode = 'SYN-ASSY'
  })
  const other = structuredClone(aligned)
  for (const rows of other.inventoryReads) rows[4].InventoryUnit = 'g'
  assert.equal((await reconcile(other)).items.find(r => r.componentCode === 'SYN-STEEL').reason, 'unit_mismatch')

  // Page boundaries must not discard a position or restart the second pass early.
  const pages = structuredClone(aligned)
  for (const rows of pages.inventoryReads) {
    for (let i = rows.length; i < 1001; i++) {
      rows.push({ ...rows[0], RecordKey: 'more-' + i, LocationCode: 'more-' + i, OnHand: '0', RowNo: i + 1 })
    }
    for (const row of rows) row.TotalRows = rows.length
  }
  pages.controls[0].DetailCount += 1001 - aligned.inventoryReads[0].length
  assert.equal((await reconcile(pages)).status, 'matched')
  await refuses(pages, 'inventory_changed', data => { data.inventoryReads[1].at(-1).OnHand = '1' })
}

function cliCases(expected) {
  const path = resolve(__dirname, '../../../scripts/ops/stock-prep-joint-reconciliation.mjs')
  const run = (...args) => spawnSync(process.execPath, [path, ...args], { encoding: 'utf8' })
  const baseline = run('--strict', '--json')
  assert.equal(baseline.status, 1)
  assert.deepEqual(JSON.parse(baseline.stdout), expected)
  assert.equal(run('--strict', '--scenario', 'aligned').status, 0)
  assert.equal(run('--strict', '--scenario', 'allocation').status, 2)
  const html = run('--html')
  assert.equal(html.status, 0)
  const embedded = JSON.parse(html.stdout.match(/<script type="application\/json" id="cases">(.*?)<\/script>/)[1])
  assert.deepEqual(Object.keys(embedded.reports), scenarios)
  assert.deepEqual(embedded.reports.baseline, expected)
  for (const args of [['--input', 'other'], ['--scenario', '../file'], ['--json', '--html'], ['--scenario', 'aligned', '--scenario', 'drift']]) {
    const result = run(...args)
    assert.equal(result.status, 64)
    assert.equal(result.stdout, '')
    assert.doesNotMatch(result.stderr, /\.\.\/file|other/)
  }
}

async function main() {
  const initial = await sample()
  await mappingCases(initial)
  const before = structuredClone(initial)
  const report = await reconcile(initial)
  assert.deepEqual(initial, before)
  await reservationCases(initial)
  await cutoffCases(initial, report)
  assert.equal(report.status, 'review')
  assert.deepEqual(report.codeMatch, { distinctCodes: 5, matchedCodes: 4, missingCodeRows: 0 })
  assert.equal(report.reviewCount, 2)
  assert.equal(report.positions.length, 6)
  assert.deepEqual(report.positions.filter(p => p.nativeLineId !== null).map(p => p.nativeLineId).sort(), ['001', '002'])
  const steel = report.positions.find(p => p.nativeLineId === '001')
  assert.equal(steel.positionId, initial.register.rows[1].positionId)
  assert.equal(steel.parentPositionId, initial.register.rows[0].positionId)
  assert.deepEqual(steel.path, ['assy', 'steel'])
  assert.deepEqual(steel.positions, ['left'])
  const item = code => report.items.find(r => r.componentCode === 'SYN-' + code)
  assert.deepEqual([item('STEEL').demand, item('STEEL').netAvailable, item('STEEL').shortage, item('STEEL').inTransit],
    ['10.25', '5', '5.25', '12'])
  assert.equal(item('WIRE').reason, 'unit_mismatch')
  assert.deepEqual(item('WIRE').inventoryUnits, ['卷'])
  assert.equal(item('NEW').reason, 'code_not_in_stock')
  assert.equal(item('WASHER').netAvailable, '0')
  const proof = report.controls.find(c => c.componentCode === 'SYN-STEEL')
  assert.deepEqual([proof.reservedTotal, proof.allocatedTotal, proof.inventoryReserved], ['1.25', '1.25', '1.25'])
  assert.deepEqual(proof.details.map(r => [r.batchNo, r.locationCode, r.reserved, r.netAvailable]), [
    ['001', 'L1', '0.75', '3.75'], ['001', 'L2', '0.25', '0.75'], ['002', 'L1', '0.25', '0.5'],
  ])
  assert.doesNotMatch(JSON.stringify(report), /ReservationKey|RecordKey|idempotencyKey|lot-0/)
  await materialCases()
  for (const [name, reason] of Object.entries({
    remapped: 'mapping_changed', quantity: 'position_evidence_mismatch', control: 'reservation_total_mismatch',
    allocation: 'allocation_mismatch', misplaced: 'allocation_mismatch', drift: 'inventory_changed', cutoff: 'cutoff_mismatch', warehouse: 'warehouse_unverified',
  })) {
    const blocked = await reconcile(await sample(name))
    assert.equal(blocked.status, 'blocked', name)
    assert.equal(blocked.reason, reason, name)
    assert.equal(blocked.items, undefined)
  }
  cliCases(report)
}

require('./support/fail-closed-suite-runner.cjs').runFailClosedMain('stock-preparation-joint-reconciliation.test.cjs', main)
