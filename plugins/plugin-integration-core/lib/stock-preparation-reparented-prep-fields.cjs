'use strict'

const { __internals: { makeIdempotencyKey } } = require('./stock-preparation-bom-expansion.cjs')

const PREP_FIELD_IDS = Object.freeze(['materialType', 'blankType', 'stockPreparationStatus'])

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

function byComponent(rows) {
  const groups = new Map()
  for (const row of rows) {
    if (isBlank(row.projectNo) || isBlank(row.componentSourceId)) continue
    const key = JSON.stringify([row.projectNo, row.componentSourceId])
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

// Compare the original branch edge by edge. The old root's raw quantity was
// order demand, so only its total quantity is comparable to a BOM child.
function unchangedBomPath({ source, target, existingByKey, expandedByKey }) {
  const prefixLength = target.path.length - source.path.length
  for (let depth = 1; depth <= source.path.length; depth += 1) {
    const oldPath = source.path.slice(0, depth)
    const newPath = target.path.slice(0, prefixLength + depth)
    const previous = existingByKey.get(keyForPath(source.row.projectNo, oldPath))
    const next = expandedByKey.get(keyForPath(target.row.projectNo, newPath))
    if (previous?.length !== 1 || next?.length !== 1
      || !hasCanonicalPosition(previous[0], oldPath) || !hasCanonicalPosition(next[0], newPath)) return false
    const [oldRow] = previous
    const [newRow] = next
    if (isBlank(oldRow.componentCode) || oldRow.componentCode !== newRow.componentCode
      || isBlank(oldRow.sourceVersion) || oldRow.sourceVersion !== newRow.sourceVersion
      || !Number.isFinite(oldRow.totalQuantity) || oldRow.totalQuantity !== newRow.totalQuantity
      || (depth > 1 && (!Number.isFinite(oldRow.rawQuantity) || oldRow.rawQuantity !== newRow.rawQuantity))) return false
  }
  return true
}

// Only a disappearing live position whose entire path moves under a new ancestor can donate.
// Uniqueness is measured before duplicate resolution, in both directions.
function planReparentedPrepFields({ existingRows, expandedRows, existingByKey, expandedByKey, resolvedByKey, canCarryFrom }) {
  const oldByComponent = byComponent(existingRows.filter((row) => row.active === true))
  const newByComponent = byComponent(expandedRows)
  const sources = new Map()
  const successors = new Map()
  const holds = new Map()
  const protectedKeys = new Set()

  for (const [identity, incoming] of newByComponent) {
    const prior = oldByComponent.get(identity) || []
    const candidates = prior.filter(({ row, path }) => !expandedByKey.has(row.idempotencyKey)
      && !resolvedByKey.has(row.idempotencyKey)
      && incoming.some((target) => isNestedPosition(path, target.path)))
    if (candidates.length === 0) continue

    const source = candidates[0]
    const target = incoming.find(({ path }) => isNestedPosition(source.path, path))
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
      || !unchangedBomPath({ source, target, existingByKey, expandedByKey })
      || Object.values(prepValues(source.row)).some((value) => typeof value !== 'string')
      || occupied) {
      conflict = 'carry_conflicting_source_content'
    }

    if (conflict) {
      for (const { row } of candidates) protectedKeys.add(row.idempotencyKey)
      for (const { row } of incoming) holds.set(row.idempotencyKey, conflict)
      continue
    }
    sources.set(newKey, oldKey)
    successors.set(oldKey, newKey)
  }

  return { sources, successors, holds, protectedKeys }
}

module.exports = { prepValues, samePrepValues, planReparentedPrepFields }
