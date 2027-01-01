'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { generateStockPreparationMvp } = require('../lib/stock-preparation-mvp-generation.cjs')
const { calculateStockPreparationShortage: calculate } = require('../lib/stock-preparation-shortage.cjs')
const { cases } = require('./fixtures/stock-preparation/w12/shortage-cases.json')

const { input: base, expected: shared } = cases[0]
const [line, second] = base.lines
const [stock] = base.inventory

function review(reason) {
  return { status: 'review', reason, groups: null }
}

function checkOrders(input, expected) {
  for (const lines of [input.lines, [...input.lines].reverse()]) {
    for (const inventory of [input.inventory, [...input.inventory].reverse()]) {
      assert.deepEqual(calculate({ ...input, lines, inventory }), expected)
    }
  }
}

assert.equal(cases.length, 20)
for (const { id, note, input, expected } of cases) {
  test(id + ' ' + note, () => checkOrders(input, expected))
}

test('ready MVP lines use the final converted quantity including loss and rounding exactly once', () => {
  const material = { erpMaterialInternalId: 'M1', erpMaterialCode: 'A' }
  const generated = generateStockPreparationMvp({
    projectId: 'project', snapshotBatchId: 'batch',
    bomSnapshotLines: [{ snapshotLineId: 'part', childDrawingNo: 'D', designQty: 2, totalQuantity: 6, designUnit: 'pcs' }],
    materialMappings: [{ ...material, plmDrawingNo: 'D', matchStatus: 'matched' }],
    erpMaterials: [{ ...material, issueUnit: 'kg' }],
    unitConversionRules: [{
      plmUnit: 'pcs', erpIssueUnit: 'kg', conversionFactor: 1.5, lossRate: 0.1, roundingRule: 'ceil',
    }],
  })
  assert.equal(generated.status, 'ready')
  assert.equal(generated.lines[0].designQty, 2)
  assert.equal(generated.lines[0].issueQtyFinal, 10)
  const lines = generated.lines.map(row => ({ ...row, projectInstance: 'P1', warehouse: 'W1' }))
  const inventory = [{ ...stock, issueUnit: 'kg', netAvailable: '0.75' }]
  assert.deepEqual(calculate({ ...base, upstream: generated.status, lines, inventory }), {
    status: 'ready', lineCount: 1,
    groups: [{
      erpMaterialInternalId: 'M1', warehouse: 'W1', issueUnit: 'kg',
      demand: '10', netAvailable: '0.75', shortage: '9.25', inTransit: '0',
    }],
  })
})

test('an edit recomputes the same line identity in a new call', () => {
  assert.deepEqual(calculate(base), shared)
  assert.deepEqual(calculate({ ...base, lines: [{ ...line, issueQtyFinal: '80' }, second] }), cases[1].expected)
  assert.deepEqual(calculate(base), shared)
})

test('project instance, snapshot batch and line id independently distinguish equal quantities', () => {
  const lines = [
    line, { ...line, projectInstance: 'P2' }, { ...line, snapshotBatchId: 'S2' }, { ...line, stockPrepLineId: 'L2' },
  ]
  checkOrders({ ...base, lines }, {
    status: 'ready', lineCount: 4, groups: [{ ...shared.groups[0], demand: '240', shortage: '170' }],
  })
})

test('retransmission ignores display fields and compares exact decimal values across scales', () => {
  const lines = [line, second, { ...line, childDrawingNo: 'D', childVersion: 'B', issueQtyFinal: '60.00' }]
  const inventory = [stock, { ...stock, netAvailable: '70.0', inTransit: '0.00' }]
  checkOrders({ ...base, lines, inventory }, shared)
})

test('a retransmitted identity cannot change its material, warehouse, unit or precise demand', () => {
  for (const change of [
    { erpMaterialInternalId: 'M2' }, { warehouse: 'W2' }, { issueUnit: 'box' },
    { issueQtyFinal: '60.000000000000000001' },
  ]) {
    checkOrders({ ...base, lines: [line, { ...line, ...change }] }, review('conflicting_line'))
  }
})

test('same stock cannot disagree on transit, deducted reservations or fractional availability', () => {
  const original = { ...stock, reservedAlreadyDeducted: '1' }
  for (const change of [
    { inTransit: '0.1' }, { reservedAlreadyDeducted: '2' }, { netAvailable: '70.000000000000000001' },
  ]) {
    const inventory = [original, stock, { ...original, ...change }]
    checkOrders({ ...base, inventory }, review('conflicting_stock'))
  }
})

test('only explicitly unavailable transit allows a null quantity without blocking shortage', () => {
  const withoutTransit = { ...stock }
  delete withoutTransit.inTransit
  for (const inTransitReason of ['in_transit_not_configured', 'in_transit_permission_denied', 'in_transit_read_failed']) {
    const unknown = { inTransit: null, inTransitReason }
    const row = { ...stock, ...unknown }
    checkOrders({ ...base, inventory: [row, { ...row }] }, {
      ...shared, groups: [{ ...shared.groups[0], ...unknown }],
    })
    checkOrders({ ...base, inventory: [row, stock] }, review('conflicting_stock'))
    checkOrders({ ...base, inventory: [{ ...withoutTransit, inTransitReason }] }, review('invalid_quantity'))
  }
  const row = { ...stock, inTransit: null, inTransitReason: 'in_transit_read_failed' }
  const inventory = [row, { ...row, inTransitReason: 'in_transit_not_configured' }]
  checkOrders({ ...base, inventory }, review('conflicting_stock'))
  for (const input of [
    withoutTransit, { ...row, inTransitReason: 'reserved_read_failed' }, { ...row, inTransitReason: 'private-detail' },
  ]) {
    checkOrders({ ...base, inventory: [input] }, review('invalid_quantity'))
  }
})

test('large integer, fractional carry and tiny remainder survive addition and subtraction', () => {
  const lines = [
    { ...line, issueQtyFinal: '9007199254740993123456789.99999999999999999999' },
    { ...second, issueQtyFinal: '0.00000000000000000003' },
  ]
  const netAvailable = '9007199254740993123456790.00000000000000000001'
  const inventory = [{ ...stock, netAvailable, inTransit: '0.00000000000000000007000' }]
  checkOrders({ ...base, lines, inventory }, {
    status: 'ready', lineCount: 2,
    groups: [{
      ...shared.groups[0], demand: '9007199254740993123456790.00000000000000000002',
      netAvailable, shortage: '0.00000000000000000001', inTransit: '0.00000000000000000007',
    }],
  })
})

test('numeric final quantities from generation can be zero or rendered in scientific notation', () => {
  const lines = [{ ...line, issueQtyFinal: 0 }, { ...second, issueQtyFinal: 1e-7 }]
  const inventory = [{ ...stock, netAvailable: '0.00000001' }]
  checkOrders({ ...base, lines, inventory }, {
    status: 'ready', lineCount: 2,
    groups: [{ ...shared.groups[0], demand: '0.0000001', netAvailable: '0.00000001', shortage: '0.00000009' }],
  })
})

for (const field of ['issueQtyFinal', 'netAvailable', 'inTransit', 'reservedAlreadyDeducted']) {
  test(field + ' rejects negative, non-finite, lossy and malformed values without echoing them', () => {
    for (const value of [
      -1, '-0.00000000000000000001', Infinity, -Infinity, NaN, Number.MAX_SAFE_INTEGER + 1,
      'NaN', 'Infinity', '1e999', '0x10', '1.2.3', '1.', ' ', '', 'secret', false, null, [], {},
    ]) {
      const rows = field === 'issueQtyFinal'
        ? { lines: [{ ...line, [field]: value }, second] }
        : { inventory: [{ ...stock, [field]: value }] }
      assert.deepEqual(calculate({ ...base, ...rows }), review('invalid_quantity'))
    }
  })
}

test('scope failure hides even the presence of rows and takes precedence over other errors', () => {
  for (const completeScope of [false, undefined, null, 'true', 1]) {
    const input = {
      ...base, completeScope, upstream: 'partial',
      get lines() { assert.fail('read lines outside complete scope') },
      get inventory() { assert.fail('read inventory outside complete scope') },
    }
    assert.deepEqual(calculate(input), review('scope_incomplete'))
  }
  assert.deepEqual(calculate(Object.create(base)), review('scope_incomplete'))
})

test('scope is required at the top and inherits only for omitted row fields', () => {
  for (const key of ['tenant', 'ledger', 'inventorySnapshot']) {
    assert.deepEqual(calculate({ ...base, [key]: ' ' }), review('scope_incomplete'))
    for (const field of ['lines', 'inventory']) {
      for (const value of ['other', null, '', undefined, base[key]]) {
        const rows = base[field].map(row => ({ ...row, [key]: value }))
        checkOrders({ ...base, [field]: rows }, value === base[key] ? shared : review('scope_mismatch'))
      }
    }
  }
})

test('empty or malformed input and upstream results without ready status never imply zero demand', () => {
  for (const input of [null, undefined, {}]) assert.deepEqual(calculate(input), review('scope_incomplete'))
  assert.deepEqual(calculate(Object.assign([], base)), review('partial_input'))
  for (const change of [
    { lines: [] }, { lines: [null] }, { lines: {} }, { inventory: undefined }, { inventory: [null] },
    { upstream: 'blocked' }, { upstream: undefined }, { upstream: 'secret' },
  ]) assert.deepEqual(calculate({ ...base, ...change }), review('partial_input'))
})

test('incomplete identities cannot coalesce and missing quantities cannot become zero', () => {
  for (const field of ['projectInstance', 'snapshotBatchId', 'stockPrepLineId', 'erpMaterialInternalId', 'warehouse']) {
    assert.deepEqual(calculate({ ...base, lines: [{ ...line, [field]: ' ' }] }), review('partial_input'))
  }
  for (const field of ['erpMaterialInternalId', 'warehouse']) {
    assert.deepEqual(calculate({ ...base, inventory: [{ ...stock, [field]: null }] }), review('partial_input'))
  }
  assert.deepEqual(calculate({ ...base, lines: [{ ...line, issueQtyFinal: undefined }] }), review('invalid_quantity'))
  for (const field of ['netAvailable', 'inTransit']) {
    assert.deepEqual(calculate({ ...base, inventory: [{ ...stock, [field]: undefined }] }), review('invalid_quantity'))
  }
})

test('required input and quantities must belong to the record itself', () => {
  function inherited(row, field) {
    const { [field]: value, ...rest } = row
    return Object.assign(Object.create({ [field]: value }), rest)
  }
  for (const field of ['upstream', 'lines', 'inventory']) {
    assert.deepEqual(calculate(inherited(base, field)), review('partial_input'))
  }
  assert.deepEqual(calculate({ ...base, lines: [inherited(line, 'issueUnit')] }), review('missing_unit'))
  assert.deepEqual(calculate({ ...base, inventory: [inherited(stock, 'issueUnit')] }), review('missing_unit'))
  const lines = [inherited(line, 'issueQtyFinal')]
  assert.deepEqual(calculate({ ...base, lines }), review('invalid_quantity'))
  for (const field of ['netAvailable', 'inTransit']) {
    assert.deepEqual(calculate({ ...base, inventory: [inherited(stock, field)] }), review('invalid_quantity'))
  }
})

test('freshness is explicit and units are never inferred or folded to lower case', () => {
  for (const fresh of [undefined, 'true', 1]) {
    assert.deepEqual(calculate({ ...base, inventory: [{ ...stock, fresh }] }), review('stale_stock'))
  }
  const missing = { ...stock, issueUnit: ' ', unitName: 'pcs' }
  assert.deepEqual(calculate({ ...base, inventory: [missing] }), review('missing_unit'))
  const inventory = [{ ...stock, issueUnit: 'PCS' }]
  assert.deepEqual(calculate({ ...base, inventory }), review('unit_mismatch'))
})

test('same material in the same warehouse with two matching units uses separate stocks', () => {
  const lines = [line, { ...second, issueUnit: 'box' }]
  const inventory = [stock, { ...stock, issueUnit: 'box', netAvailable: '5' }]
  checkOrders({ ...base, lines, inventory }, {
    status: 'ready', lineCount: 2, groups: [
      { ...shared.groups[0], issueUnit: 'box', demand: '40', netAvailable: '5', shortage: '35' },
      { ...shared.groups[0], demand: '60', shortage: '0' },
    ],
  })
})

test('padding around ids neither splits a material nor counts a retransmitted line twice', () => {
  for (const field of ['erpMaterialInternalId', 'warehouse']) {
    checkOrders({ ...base, lines: [line, { ...second, [field]: ` ${second[field]} ` }] }, shared)
    checkOrders({ ...base, inventory: [{ ...stock, [field]: `${stock[field]}  ` }] }, shared)
  }
  for (const field of ['projectInstance', 'snapshotBatchId', 'stockPrepLineId']) {
    checkOrders({ ...base, lines: [line, second, { ...line, [field]: `${line[field]} ` }] }, shared)
  }
})

test('delimiters, prototype names and control characters are ordinary tuple components', () => {
  const pairs = [
    { erpMaterialInternalId: 'a|b', warehouse: 'c' },
    { erpMaterialInternalId: 'a', warehouse: 'b|c' },
    { erpMaterialInternalId: '__proto__', warehouse: 'constructor' },
  ]
  const lines = [
    { ...line, ...pairs[0], projectInstance: 'a|b', snapshotBatchId: 'c' },
    { ...line, ...pairs[1], projectInstance: 'a', snapshotBatchId: 'b|c' },
    { ...line, ...pairs[2], projectInstance: '__proto__', stockPrepLineId: 'toString\u0000"' },
  ]
  const inventory = pairs.map(pair => ({ ...stock, ...pair, netAvailable: '5' }))
  const expected = {
    status: 'ready', lineCount: 3,
    groups: [pairs[2], pairs[1], pairs[0]].map(pair => ({
      ...pair, issueUnit: 'pcs', demand: '60', netAvailable: '5', shortage: '55', inTransit: '0',
    })),
  }
  checkOrders({ ...base, lines, inventory }, expected)
  checkOrders({ ...base, lines: [lines[1], lines[2], lines[0]], inventory }, expected)
})

function reviewGroup(reason, fields = {}) {
  return { erpMaterialInternalId: 'M1', warehouse: 'W1', issueUnit: 'pcs', ...fields, status: 'review', reason }
}

test('partial counts only distinct calculated lines and exposes no quantities for missing stock', () => {
  for (const change of [{ erpMaterialInternalId: 'M2' }, { warehouse: 'W2' }]) {
    const lines = [line, { ...second, stockPrepLineId: 'L3', ...change }, second, { ...line, issueQtyFinal: '60.00' }]
    checkOrders({ ...base, lines }, {
      status: 'partial', lineCount: 2,
      groups: [{ ...shared.groups[0], status: 'ready' }, reviewGroup('missing_stock', change)],
    })
  }
})

test('bad demand or stock without a unit affects all units of just that material and warehouse', () => {
  const box = { ...second, issueUnit: 'box' }
  const other = { ...line, warehouse: 'W2', stockPrepLineId: 'L3' }
  const inventory = [stock, { ...stock, issueUnit: 'box' }, { ...stock, warehouse: 'W2' }]
  for (const [reason, rows, extraStock, unit] of [
    ['invalid_quantity', [{ ...box, issueQtyFinal: '-1' }], [], 'box'],
    ['conflicting_line', [box, { ...box, issueQtyFinal: '41' }], [], 'box'],
    ['missing_unit', [{ ...box, issueUnit: ' ', unitName: 'box' }], [], ''],
    ['missing_unit', [box], [{ ...stock, issueUnit: undefined }], 'box'],
  ]) {
    checkOrders({ ...base, lines: [line, ...rows, other], inventory: [...inventory, ...extraStock] }, {
      status: 'partial', lineCount: 1, groups: [
        reviewGroup(reason, { issueUnit: unit }),
        reviewGroup(reason),
        { ...shared.groups[0], warehouse: 'W2', demand: '60', shortage: '0', status: 'ready' },
      ],
    })
  }
})

test('all materials and warehouses claimed by a conflicting identity need review in any order', () => {
  const moved = { ...line, warehouse: 'W2' }
  const changed = { ...line, erpMaterialInternalId: 'M2' }
  const good = { ...second, erpMaterialInternalId: 'M3' }
  const inventory = [
    stock, { ...stock, warehouse: 'W2' }, { ...stock, erpMaterialInternalId: 'M2' }, { ...stock, erpMaterialInternalId: 'M3' },
  ]
  const expected = {
    status: 'partial', lineCount: 1, groups: [
      reviewGroup('conflicting_line'),
      reviewGroup('conflicting_line', { warehouse: 'W2' }),
      reviewGroup('conflicting_line', { erpMaterialInternalId: 'M2' }),
      { ...shared.groups[0], erpMaterialInternalId: 'M3', demand: '40', shortage: '0', status: 'ready' },
    ],
  }
  checkOrders({ ...base, lines: [line, moved, changed, good], inventory }, expected)
  const shuffled = [inventory[2], stock, inventory[3], inventory[1]]
  checkOrders({ ...base, lines: [changed, good, line, moved], inventory: shuffled }, expected)
})

test('stock problems affect only the matching unit, even alongside a valid retransmission', () => {
  const lines = [line, { ...second, issueUnit: 'box' }]
  const box = { ...stock, issueUnit: 'box' }
  for (const [reason, rows] of [
    ['unit_mismatch', []],
    ['stale_stock', [box, { ...box, fresh: false }]],
    ['invalid_quantity', [box, { ...box, reservedAlreadyDeducted: '-1' }]],
    ['conflicting_stock', [box, { ...box, netAvailable: '71' }]],
    ['stale_stock', [box, { ...box, fresh: false }, { ...box, inTransit: '-1' }, { ...box, netAvailable: '71' }]],
  ]) {
    checkOrders({ ...base, lines, inventory: [...rows, stock] }, {
      status: 'partial', lineCount: 1, groups: [
        reviewGroup(reason, { issueUnit: 'box' }),
        { ...shared.groups[0], demand: '60', shortage: '0', status: 'ready' },
      ],
    })
  }
})

test('unused inventory is ignored only after checking scope and attribution', () => {
  const unused = { ...stock, erpMaterialInternalId: 'M2' }
  const inventory = [
    stock, unused, { ...unused, netAvailable: '1' }, { ...unused, fresh: false },
    { ...unused, issueUnit: '' }, { ...unused, inTransit: '-1' }, { ...stock, issueUnit: 'box', fresh: false },
  ]
  checkOrders({ ...base, inventory }, shared)
  checkOrders({ ...base, inventory: [stock, { ...unused, ledger: 'other' }] }, review('scope_mismatch'))
  checkOrders({ ...base, inventory: [stock, { ...unused, warehouse: '' }] }, review('partial_input'))
})

test('batch failures take precedence and multiple review reasons have a stable priority', () => {
  const invalid = { ...line, issueQtyFinal: '-5' }
  const foreign = { ...second, inventorySnapshot: 'other' }
  checkOrders({ ...base, lines: [invalid, foreign] }, review('scope_mismatch'))
  const mixed = { ...base, lines: [invalid, { ...second, issueUnit: '' }] }
  checkOrders(mixed, review('missing_unit'))
  const lines = [line, { ...second, warehouse: 'W2' }]
  const inventory = [{ ...stock, warehouse: 'W2', fresh: false }]
  checkOrders({ ...base, lines, inventory }, review('stale_stock'))
})

test('frozen input stays intact, including row order, and results share no mutable state', () => {
  const input = structuredClone(cases[4].input)
  for (const rows of [input.lines, input.inventory]) {
    rows.reverse().forEach(Object.freeze)
    Object.freeze(rows)
  }
  const before = structuredClone(input)
  Object.freeze(input)
  const result = calculate(input)
  assert.deepEqual(result, cases[4].expected)
  result.groups[0].demand = 'changed'
  assert.deepEqual(calculate(input), cases[4].expected)
  assert.deepEqual(input, before)
})
