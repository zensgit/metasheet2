'use strict'

const { __internals: { makeIdempotencyKey } } = require('./stock-preparation-bom-expansion.cjs')
const { quantityProduct, toDecimal, multiplyDecimals, decimalText, storableQuantity } = require('./stock-preparation-quantity.cjs')
const { __internals: { isCalendarDay } } = require('./stock-preparation-pull-batch.cjs')

const PREP_FIELD_TYPES = Object.freeze({
  materialType: 'select',
  blankType: 'select',
  stockPreparationStatus: 'select',
  demandDate: 'date',
  leadTimeDays: 'number',
})
const PREP_FIELD_IDS = Object.freeze(Object.keys(PREP_FIELD_TYPES))

// Existing date cells can hold floating days, wall clocks, or integration-written instants.
// Validate their components without interpreting a timezone; the successor retains the original
// stored spelling. The sheet's date projection determines the effective business day.
function validStoredDate(value) {
  if (typeof value !== 'string') return false
  const text = value.trim().replace(/[０-９：－／．]/g, (ch) => ch.normalize('NFKC'))
    .replace(/^(\d{4})年(\d{1,2})月(\d{1,2})日\s*/, '$1-$2-$3 ').trim()
  const parts = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(.*)$/.exec(text)
  if (!parts) return false
  const [, year, separator, month, day, time] = parts
  if (!isCalendarDay(`${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`)) return false
  if (!time) return true
  const clock = /^[ T]([01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(Z|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)?$/i.exec(time)
  if (!clock) return false
  const [, hour, zone] = clock
  return !zone || (separator === '-' && month.length === 2 && day.length === 2 && hour.length === 2)
}

function validPrepValue(field, value) {
  if (field === 'demandDate') return validStoredDate(value)
  if (field === 'leadTimeDays') return Number.isSafeInteger(value) && value >= 0
  return PREP_FIELD_TYPES[field] === 'select' && typeof value === 'string'
}

function isBlank(value) {
  return value == null || (typeof value === 'string' && value.trim() === '')
}

function prepValues(row) {
  return Object.fromEntries(PREP_FIELD_IDS.filter((field) => !isBlank(row[field])).map((field) => [field, row[field]]))
}

function samePrepValues(left, right) {
  return PREP_FIELD_IDS.every((field) => (isBlank(left[field]) && isBlank(right[field])) || left[field] === right[field])
}

function pathOf(row) {
  let path = row.path
  if (typeof path === 'string') {
    try {
      path = JSON.parse(path)
    } catch {
      return null
    }
  }
  return Array.isArray(path) && path.length > 0 && path.every((token) => typeof token === 'string' && token !== '')
    ? path
    : null
}

function keyForPath(projectNo, path) {
  return makeIdempotencyKey(projectNo, path.at(-1), path.at(-2) ?? null, path)
}

function hasCanonicalPosition(row, path) {
  return path && row.componentSourceId === path.at(-1) && (row.parentSourceId ?? null) === (path.at(-2) ?? null)
    && row.idempotencyKey === keyForPath(row.projectNo, path)
}

function componentKey(row) {
  return JSON.stringify([row.projectNo, row.componentSourceId])
}

function byComponent(rows) {
  const groups = new Map()
  for (const row of rows) {
    if (isBlank(row.projectNo) || isBlank(row.componentSourceId)) continue
    const key = componentKey(row)
    const group = groups.get(key) || []
    group.push({ row, path: pathOf(row) })
    groups.set(key, group)
  }
  return groups
}

function isNestedPosition(oldPath, newPath) {
  if (!oldPath || !newPath || newPath.length <= oldPath.length) return false
  const offset = newPath.length - oldPath.length
  return oldPath.every((token, index) => token === newPath[offset + index])
}

// Keep only the positions, never the entries, during the sheet scan. As in the
// planner's retirement sweep, only an explicit false means already inactive.
function preparedPositionIndex(expandedRows, inactiveKeys) {
  const prepared = new Map()
  const retained = new Map()
  return {
    observe(row) {
      if (row.active === false || isBlank(row.projectNo) || isBlank(row.componentSourceId)) return
      if (!inactiveKeys.has(row.idempotencyKey)) {
        // A previous folder pull could write both the standalone branch and its
        // nested copy. The copy that stays can be blank and appear on either page.
        if (!isBlank(row.idempotencyKey)) retained.set(row.idempotencyKey, row.projectNo)
        return
      }
      if (!PREP_FIELD_IDS.some(field => !isBlank(row[field]))) return
      const key = componentKey(row)
      const group = prepared.get(key) || []
      group.push({ key: row.idempotencyKey, path: pathOf(row) })
      prepared.set(key, group)
    },
    // A descendant can keep its immediate parent while the whole path moves.
    // A rename prevents a carry, but retiring the filled row would still lose its entries.
    refusal(retiring = inactiveKeys) {
      if (!prepared.size) return null
      let reason = null
      for (const row of expandedRows) {
        const sources = prepared.get(componentKey(row))
        if (!sources) continue
        const path = pathOf(row)
        if (!sources.some(source => retiring.has(source.key) && isNestedPosition(source.path, path))) continue
        if (retained.get(row.idempotencyKey) === row.projectNo) return 'duplicate'
        reason = 'reparented'
      }
      return reason
    },
  }
}

function prepFieldsRefusal(existingRows, expandedRows, inactiveKeys) {
  const prepared = preparedPositionIndex(expandedRows, inactiveKeys)
  for (const row of existingRows) prepared.observe(row)
  return prepared.refusal()
}

function hasReparentedPrepFields(existingRows, expandedRows, inactiveKeys) {
  return prepFieldsRefusal(existingRows, expandedRows, inactiveKeys) !== null
}

// Rebuild demand from the old standalone root and the unchanged edges below it.
// A rounded parent total cannot prove what the new whole-path product should be.
function oldPathTotal(row, existingByKey) {
  const path = pathOf(row)
  let product
  for (let depth = 1; depth <= path.length; depth += 1) {
    const rows = existingByKey.get(keyForPath(row.projectNo, path.slice(0, depth)))
    if (rows?.length !== 1) return null
    const factor = depth === 1 ? rows[0].totalQuantity : rows[0].rawQuantity
    if (!Number.isFinite(factor)) return null
    product = product ? multiplyDecimals(product, toDecimal(factor)) : toDecimal(factor)
  }
  return storableQuantity(decimalText(product))
}

function sameQuantity(oldRow, newRow, oldParent, existingByKey) {
  if (!Number.isFinite(oldRow.totalQuantity) || !Number.isFinite(newRow.totalQuantity)) return false
  // A standalone root's raw quantity was order demand, not a BOM edge.
  if (!oldParent) return oldRow.totalQuantity === newRow.totalQuantity
  if (!Number.isFinite(oldRow.rawQuantity) || oldRow.rawQuantity !== newRow.rawQuantity) return false
  if (oldRow.totalQuantity === newRow.totalQuantity) return true
  // Both legacy calculations rounded at each level. Require an exact reproduction
  // of the old total as well as the corrected one, never a numeric tolerance.
  return Number.isFinite(oldParent.totalQuantity)
    && (oldParent.totalQuantity * oldRow.rawQuantity === oldRow.totalQuantity
      || quantityProduct(oldParent.totalQuantity, oldRow.rawQuantity) === oldRow.totalQuantity)
    && oldPathTotal(oldRow, existingByKey) === newRow.totalQuantity
}

function sameBomContent(oldRow, newRow, oldParent, existingByKey, nameUnchanged) {
  return !isBlank(oldRow.componentCode) && oldRow.componentCode === newRow.componentCode
    && nameUnchanged(oldRow, newRow)
    && !isBlank(oldRow.sourceVersion) && oldRow.sourceVersion === newRow.sourceVersion
    && ((isBlank(oldRow.material) && isBlank(newRow.material)) || oldRow.material === newRow.material)
    && sameQuantity(oldRow, newRow, oldParent, existingByKey)
}

// A changed ancestor also invalidates a descendant's match.
function unchangedBomPath({ source, target, existingByKey, expandedByKey, nameUnchanged }) {
  const prefixLength = target.path.length - source.path.length
  let oldParent
  for (let depth = 1; depth <= source.path.length; depth += 1) {
    const oldPath = source.path.slice(0, depth)
    const newPath = target.path.slice(0, prefixLength + depth)
    const previous = existingByKey.get(keyForPath(source.row.projectNo, oldPath))
    const next = expandedByKey.get(keyForPath(target.row.projectNo, newPath))
    if (previous?.length !== 1 || next?.length !== 1
      || !hasCanonicalPosition(previous[0], oldPath) || !hasCanonicalPosition(next[0], newPath)
      || !sameBomContent(previous[0], next[0], oldParent, existingByKey, nameUnchanged)) return false
    oldParent = previous[0]
  }
  return true
}

function childrenByParent(rows) {
  const index = new Map()
  for (const row of rows) {
    const path = pathOf(row)
    if (!path || path.length < 2) continue
    const key = keyForPath(row.projectNo, path.slice(0, -1))
    const children = index.get(key) || []
    children.push({ row, path })
    index.set(key, children)
  }
  return index
}

// Protect removed branches by position before checking whether any candidate
// can carry. A version or identity conflict must not let the sweep retire them.
function protectRemovedBranches({ oldChildren, expandedByKey, protectedKeys }) {
  const visited = new Set()
  function visit(row, targetPath) {
    const targetKey = targetPath && keyForPath(row.projectNo, targetPath)
    const pair = JSON.stringify([row.idempotencyKey, targetKey])
    if (visited.has(pair)) return
    visited.add(pair)
    const present = targetKey && expandedByKey.has(targetKey)
    if (!present) protectedKeys.add(row.idempotencyKey)
    for (const child of oldChildren.get(row.idempotencyKey) || []) {
      visit(child.row, present ? targetPath.concat(child.path.at(-1)) : null)
    }
  }
  return visit
}

// Compare the whole subtree before carrying fields on an assembly.
function compareSubtrees({ oldChildren, expandedRows, existingByKey, expandedByKey, nameUnchanged }) {
  const newChildren = childrenByParent(expandedRows)
  const compared = new Map()

  function unchanged(source, target) {
    const cacheKey = JSON.stringify([source.row.idempotencyKey, target.row.idempotencyKey])
    if (compared.has(cacheKey)) return compared.get(cacheKey)
    const children = newChildren.get(target.row.idempotencyKey) || []
    let matched = 0
    let ok = true
    for (const child of oldChildren.get(source.row.idempotencyKey) || []) {
      const path = target.path.concat(child.path.at(-1))
      const key = keyForPath(target.row.projectNo, path)
      const next = expandedByKey.get(key)
      const liveSuccessor = existingByKey.get(key)
      // A previous partial pull may already have moved an unaffected sibling.
      // Ignore other inactive history when comparing the old assembly.
      if (child.row.active !== true && !(next && liveSuccessor?.length === 1 && liveSuccessor[0].active === true)) continue
      if (!next) {
        ok = false
        continue
      }
      matched += 1
      if (next.length !== 1 || existingByKey.get(child.row.idempotencyKey)?.length !== 1
        || !hasCanonicalPosition(child.row, child.path) || !hasCanonicalPosition(next[0], path)) {
        ok = false
        continue
      }
      const descendantsMatch = unchanged(child, { row: next[0], path })
      if (!sameBomContent(child.row, next[0], source.row, existingByKey, nameUnchanged) || !descendantsMatch) ok = false
    }
    const same = ok && matched === children.length
    compared.set(cacheKey, same)
    return same
  }

  return unchanged
}

// Only a disappearing live position whose entire path moves under a new ancestor can donate.
// Uniqueness is measured before duplicate resolution, in both directions.
function planReparentedPrepFields({ existingRows, expandedRows, existingByKey, expandedByKey, resolvedByKey, canCarryFrom, nameUnchanged }) {
  const oldByComponent = byComponent(existingRows.filter((row) => row.active === true))
  const newByComponent = byComponent(expandedRows)
  const sources = new Map()
  const successors = new Map()
  const holds = new Map()
  const protectedKeys = new Set()
  const oldChildren = childrenByParent(existingRows)
  const protectRemoved = protectRemovedBranches({ oldChildren, expandedByKey, protectedKeys })
  const unchangedSubtree = compareSubtrees({ oldChildren, expandedRows, existingByKey, expandedByKey, nameUnchanged })
  const reparentedGroups = []

  for (const [identity, incoming] of newByComponent) {
    const prior = oldByComponent.get(identity) || []
    const candidates = []
    for (const source of prior) {
      const key = source.row.idempotencyKey
      if (expandedByKey.has(key) || resolvedByKey.has(key)) continue
      const targets = incoming.filter((target) => isNestedPosition(source.path, target.path))
      if (targets.length === 0) continue
      for (const target of targets) protectRemoved(source.row, target.path)
      candidates.push({ source, target: targets[0] })
    }
    if (candidates.length > 0) reparentedGroups.push({ prior, incoming, candidates })
  }

  for (const { prior, incoming, candidates } of reparentedGroups) {
    const { source, target } = candidates[0]
    const oldKey = source.row.idempotencyKey
    const newKey = target.row.idempotencyKey
    const oldRootKey = keyForPath(source.row.projectNo, [source.path[0]])
    const oldRoot = existingByKey.get(oldRootKey)
    const occupied = existingByKey.get(newKey)
    let conflict = null

    const otherPrior = prior.filter(({ row }) => row.idempotencyKey !== newKey)
    if (otherPrior.length !== 1 || incoming.length !== 1 || (occupied && occupied.length !== 1)) {
      conflict = 'carry_ambiguous_component_source'
    } else if (!hasCanonicalPosition(source.row, source.path) || !hasCanonicalPosition(target.row, target.path)
      || oldRoot?.length !== 1 || expandedByKey.has(oldRootKey)
      || resolvedByKey.get(newKey)?.length !== 1 || !canCarryFrom(source.row)
      || protectedKeys.has(oldKey)
      || !unchangedBomPath({ source, target, existingByKey, expandedByKey, nameUnchanged })
      || !unchangedSubtree(source, target)
      || Object.entries(prepValues(source.row)).some(([field, value]) => !validPrepValue(field, value))
      || occupied) {
      conflict = 'carry_conflicting_source_content'
    }

    if (conflict) {
      for (const { source } of candidates) protectedKeys.add(source.row.idempotencyKey)
      for (const { row } of incoming) holds.set(row.idempotencyKey, conflict)
      continue
    }
    sources.set(newKey, oldKey)
    successors.set(oldKey, newKey)
  }

  return { sources, successors, holds, protectedKeys }
}

module.exports = { PREP_FIELD_TYPES, validPrepValue, prepValues, samePrepValues, preparedPositionIndex, prepFieldsRefusal, hasReparentedPrepFields, planReparentedPrepFields }
