'use strict'

const { isDeepStrictEqual } = require('node:util')
const { bomPosition, bomPositionId } = require('./stock-preparation-bom-reconciliation.cjs')
const { ROW_SOURCES } = require('./stock-preparation-manual-rows.cjs')
const { shortageQuantity } = require('./stock-preparation-shortage.cjs')
const { multiplyDecimals, decimalText, formatDecimal, storableQuantity } = require('./stock-preparation-quantity.cjs')

const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 32767
  && id === id.trim() && !/\p{Cc}/u.test(id)
const positionId = value => typeof value === 'string' && /^bom-v1-[a-f0-9]{64}$/.test(value)
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
const nativeKey = row => JSON.stringify([row.projectNo, row.parentPositionId, row.nativeLineId])
const complete = result => result?.valid === true && result.status === 'expanded'
  && Array.isArray(result.rows) && result.rows.length > 0 && result.summary?.rowsExpanded === result.rows.length
  && result.summary.status === 'expanded' && result.summary.projectNoPresent === true
  && result.summary.rootMatches > 0 && !result.summary.rootsFilteredOut
  && Array.isArray(result.summary.errorTypes) && !result.summary.errorTypes.length
  && !result.summary.duplicateSiblingsCollapsed && !result.summary.rowErrorsTruncated && !result.summary.rowErrorsTotal
  && result.missingComponentDistinctCount === 0 && Array.isArray(result.missingComponents) && !result.missingComponents.length
  && Array.isArray(result.errors) && !result.errors.length && Array.isArray(result.rowErrors) && !result.rowErrors.length

// The native relationship ID belongs to an edge, not to a part. Reusing a subassembly
// reuses its detail IDs, so the parent *occurrence* is part of the reverse lookup.
function indexBindings(rows) {
  const byPosition = new Map()
  const byNative = new Map()
  for (const row of rows) {
    if (!row || !positionId(row.positionId) || byPosition.has(row.positionId)) return null
    if (row.parentPositionId === null) {
      if (row.nativeLineId !== null) return null
    } else {
      if (!positionId(row.parentPositionId) || !validId(row.nativeLineId)) return null
      const key = nativeKey(row)
      if (byNative.has(key)) return null
      byNative.set(key, row.positionId)
    }
    byPosition.set(row.positionId, row)
  }
  return { byPosition, byNative }
}

function mapBomPositions(scope, captures, register) {
  const expected = indexBindings(register.rows)
  if (!expected) return { reason: 'invalid_register' }
  const all = []
  const slots = new Set()
  for (const { projectNo, expansion } of captures) {
    if (!complete(expansion)) return { reason: 'incomplete_plm' }
    for (const row of expansion.rows) {
      if (row?.projectNo !== projectNo || row.active !== true
        || (row.source !== undefined && row.source !== ROW_SOURCES.PLM)) return { reason: 'incomplete_plm' }
      const pos = bomPosition(row)
      if (!pos || row.depth !== pos.depth) return { reason: 'invalid_position' }
      const { sourceRelationship: relation, parentOccurrenceKey } = row
      if (pos.depth === 0) {
        if (relation != null || parentOccurrenceKey != null) return { reason: 'invalid_position' }
      } else {
        if (!pos.configs || parentOccurrenceKey !== pos.parent || !validId(relation?.id)
          || relation.config !== pos.configs.at(-1)) return { reason: 'invalid_position' }
        const slot = JSON.stringify([pos.parent, relation.config])
        if (slots.has(slot)) return { reason: 'duplicate_position' }
        slots.add(slot)
      }
      all.push({ row, pos })
    }
  }
  // Validate every ancestor, regardless of arrival order. Reproduce the expansion's path
  // product before rounding to the stored number, including legitimate zero quantities.
  all.sort((a, b) => compare(a.row.projectNo, b.row.projectNo)
    || a.pos.depth - b.pos.depth || compare(a.pos.key, b.pos.key))
  const ancestors = new Map()
  const positions = []
  for (const { row, pos } of all) {
    const parent = ancestors.get(pos.parent)
    if (pos.parent && !parent) return { reason: 'parent_missing' }
    if (ancestors.has(pos.key)) return { reason: 'duplicate_position' }
    const raw = shortageQuantity(row.rawQuantity)
    const total = shortageQuantity(row.totalQuantity)
    if (!raw || !total) return { reason: 'invalid_quantity' }
    const product = parent ? multiplyDecimals(parent.product, raw) : raw
    const agrees = typeof row.totalQuantity === 'number'
      ? storableQuantity(decimalText(product)) === row.totalQuantity
      : formatDecimal(product.units, product.places) === total.text
    if (!agrees) return { reason: 'quantity_mismatch' }
    const id = bomPositionId(scope.tenant, pos.key)
    ancestors.set(pos.key, { product, id })
    positions.push({
      projectNo: row.projectNo, positionId: id, parentPositionId: parent?.id ?? null,
      nativeLineId: row.sourceRelationship?.id ?? null, path: pos.path, positions: pos.configs || [],
      componentCode: validId(row.componentCode) ? row.componentCode : null,
      designUnit: validId(row.designUnit) ? row.designUnit : null, rawQuantity: raw.text, totalQuantity: total.text,
    })
  }
  const actual = indexBindings(positions)
  if (!actual) return { reason: 'duplicate_relationship' }
  if (expected.byPosition.size !== positions.length) return { reason: 'mapping_incomplete' }
  for (const current of positions) {
    const prior = expected.byPosition.get(current.positionId)
    if (!prior || prior.projectNo !== current.projectNo || prior.parentPositionId !== current.parentPositionId
      || prior.nativeLineId !== current.nativeLineId) {
      return {
        reason: 'mapping_changed',
        difference: {
          projectNo: current.projectNo, positionId: current.positionId, parentPositionId: current.parentPositionId,
          expectedId: prior?.nativeLineId ?? null, observedId: current.nativeLineId,
          previousPositionId: expected.byNative.get(nativeKey(current)) ?? null,
        },
      }
    }
    // A stable ID alone cannot prove that the exported line still reflects this
    // occurrence's quantity and unit. Reject stale sheets even if totals cancel.
    // The sheet renders missing codes and units as empty cells. Missing columns
    // must still fail, and a blank must never erase an actual code or unit.
    const field = ['path', 'positions', 'componentCode', 'designUnit', 'rawQuantity', 'totalQuantity']
      .find(key => {
        const blankCell = (key === 'componentCode' || key === 'designUnit') && prior[key] === ''
        return !isDeepStrictEqual(blankCell ? null : prior[key], current[key])
      })
    if (field) {
      return {
        reason: 'position_evidence_mismatch',
        difference: { projectNo: current.projectNo, positionId: current.positionId, field },
      }
    }
  }
  return { positions }
}

module.exports = { mapBomPositions }
