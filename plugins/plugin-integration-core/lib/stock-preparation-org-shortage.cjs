'use strict'

const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { authorizeSheetRead } = require('./multitable-sheet-read-authority.cjs')
const { buildProjectTargetBinding, isPlmLockTargetObjectId, MAX_PROJECT_TARGETS_PER_TENANT } = require('./stock-preparation-project-targets.cjs')
const { PROJECT_TARGET_PULL_CODE_HELD } = require('./stock-preparation-project-target-store.cjs')
const { sheetWriteScopeKey, generationMatchesObservation } = require('./stock-preparation-project-write-lock.cjs')
const { __internals: tableActionInternals } = require('./stock-preparation-table-actions.cjs')
const { EXISTING_ROW_CREATED_BY, EXISTING_ROW_RECORD_REF, EXISTING_ROW_AMBIGUOUS_FIELDS } = require('./stock-preparation-conflict-planner.cjs')
const { exportRowSourceOf, ROW_SOURCES } = require('./stock-preparation-manual-rows.cjs')
const { calculateStockPreparationShortage, shortageQuantity } = require('./stock-preparation-shortage.cjs')
const { formatDecimal } = require('./stock-preparation-quantity.cjs')
const { inventoryBasis } = require('./stock-preparation-inventory-basis.cjs')

const MAX_ROWS = 50_000
const MAX_READS = 3
const CACHE_TTL_MS = 60_000
const MAX_CACHE_ENTRIES = 16
class IncompleteRead extends Error {}

const REQUIRED = ['projectNo', 'idempotencyKey', 'active', 'componentCode', 'totalQuantity']
const MESSAGES = {
  default_warehouse_missing: '请先设置默认仓库。',
  warehouse_changed: '默认仓库已变更，请重试。',
  not_configured: '请先配置 K3 库存来源。',
  multiple_sources: '请确认唯一的 K3 库存来源。',
  source_config_invalid: '请检查 K3 库存来源设置。',
  inventory_missing: '请先刷新 K3 库存。',
  inventory_expired: '库存快照已过期，请刷新 K3 库存。',
  inventory_changed: '库存快照已更新，请重试。',
  inventory_unavailable: '无法读取库存，请稍后重试。',
  registry_incomplete: '项目清单不完整，请重试。',
  project_read_failed: '无法读取部分项目的备料主表，请重试。',
  project_incomplete: '备料主表没有读全，请核对后重试。',
  project_writing: '正在写入备料主表，请稍后重试。',
  project_changed: '读取期间项目数据已变更，请重试。',
  row_limit_exceeded: '在用项目的备料主表合计超过 50000 行。',
}

function conflict(reason, affected = [], reasons) {
  const projects = affected.map(project => project.projectNo).filter(no => typeof no === 'string' && no.trim()).slice(0, 20)
  const retryable = ['registry_incomplete', 'project_writing', 'project_changed', 'inventory_changed', 'warehouse_changed'].includes(reason)
  return Object.assign(new Error(MESSAGES[reason]), {
    status: 409, code: 'STOCK_PREP_SHORTAGE_UNAVAILABLE',
    details: { reason, projects, affectedProjectCount: affected.length, retryable, reasons },
  })
}

function forbidden() {
  return Object.assign(new Error('需要本组织全部在用项目的主表查看权限。'), { status: 403, code: 'STOCK_PREP_SHORTAGE_FORBIDDEN' })
}

async function activeProjects({ registry, scope: { tenantId }, provisioning, projectId }) {
  let rows
  try {
    rows = await registry.list({ tenantId })
    if (!Array.isArray(rows) || rows.length !== await registry.count({ tenantId })
      || rows.some(row => !['active', 'archived', 'deleted'].includes(row.status))) throw new Error()
  } catch (error) {
    if (error?.status === 403) throw forbidden()
    throw conflict('registry_incomplete')
  }
  const active = rows.filter(row => row.status === 'active').map(row => ({ ...row }))
  for (const row of active) {
    if (row.tenantId !== tenantId || !isPlmLockTargetObjectId(row.objectId)
      || row.sheetId !== provisioning.getObjectSheetId(projectId, row.objectId)) throw forbidden()
  }
  return active.sort((a, b) => compare(a.projectNo, b.projectNo))
}

async function checkProjects(projects, check) {
  const reasons = new Set()
  const affected = []
  for (const project of projects) {
    let reason
    try {
      reason = await check(project)
    } catch (error) {
      if (error?.status === 403) throw forbidden()
      reason = error instanceof IncompleteRead ? 'project_incomplete' : 'project_read_failed'
    }
    if (reason) {
      affected.push(project)
      reasons.add(reason)
    }
  }
  if (affected.length) throw conflict([...reasons][0], affected, [...reasons])
}

async function authorize({ context, scope }, projects) {
  for (let i = 0; i < projects.length; i += 4) {
    await Promise.all(projects.slice(i, i + 4).map(async project => {
      const columns = await authorizeSheetRead({ context, operatorId: scope.actorId, sheetId: project.sheetId })
      if (columns.hidden.size) throw forbidden()
      project.readable = columns.readable
    })).catch(() => { throw forbidden() })
  }
}

async function projectFacts({ provisioning, projectId, refreshFacts }, projects) {
  // Check each caller's actual columns even when another reader already computed the page.
  await checkProjects(projects, async project => {
    const installed = await provisioning.resolveExistingObjectFieldIds({
      projectId, objectId: project.objectId, fieldIds: [...REQUIRED, 'designUnit', 'lastPlmRefreshRunId', 'lastPlmRefreshAt'],
    })
    if (Object.values(installed).some(id => !project.readable.has(id))) throw forbidden()
    project.installed = installed
    project.hasUnit = Boolean(installed.designUnit)
  })
  let refresh
  try {
    refresh = await refreshFacts(projects)
  } catch (error) {
    if (error?.status === 403) throw forbidden()
    throw conflict('project_read_failed', projects)
  }
  if (!refresh?.ready || !(refresh.byProjectNo instanceof Map)) throw conflict('project_read_failed', projects)
  for (const project of projects) {
    project.blocked = refresh.byProjectNo.get(project.projectNo)?.refreshBlocked
    project.signature = JSON.stringify([project.projectNo, project.targetId, project.sheetId, project.objectId,
      project.updatedAt, project.lastPullAt, project.lastPullOutcome, project.lastPullCode, project.blocked, project.installed])
  }
}

async function recheckProjects(deps, projects) {
  const current = await activeProjects(deps)
  await authorize(deps, current)
  await projectFacts(deps, current)
  const previous = new Map(projects.map(row => [row.projectNo, row]))
  const changed = []
  for (const row of current) {
    const prior = previous.get(row.projectNo)
    previous.delete(row.projectNo)
    if (!prior || (prior.signature && row.signature !== prior.signature) || !isDeepStrictEqual(prior.readable, row.readable)) changed.push(row)
  }
  changed.push(...previous.values())
  if (changed.length) throw conflict('project_changed', changed)
}

async function readStats({ records, projectId }, projects) {
  let stats
  try {
    const rows = await records.readSheetChangeTimes({
      projectId, sheetIds: projects.map(row => row.sheetId), includeRowStats: true,
    })
    stats = new Map(rows.map(row => [row.sheetId, row]))
  } catch (error) {
    if (error?.status === 403) throw forbidden()
    throw conflict('project_read_failed', projects)
  }
  const total = projects.reduce((n, project) => n + (stats.get(project.sheetId)?.rowCount ?? 0), 0)
  // The host deliberately omits version sums when its bounded count overflows.
  if (total > MAX_ROWS) throw conflict('row_limit_exceeded', projects)
  await checkProjects(projects, project => {
    const stat = stats.get(project.sheetId)
    if (!stat || !Number.isSafeInteger(stat.rowCount) || stat.rowCount < 0
      || typeof stat.versionSum !== 'string') return 'project_incomplete'
  })
  return stats
}

async function checkWriters({ lock }, projects) {
  const observations = new Map()
  await checkProjects(projects, async project => {
    const observation = await lock.readGeneration(sheetWriteScopeKey(project.sheetId))
    if (observation.leaseId) return 'project_writing'
    observations.set(project.sheetId, observation)
  })
  return observations
}

async function prepareProjects({ provisioning, projectId }, projects) {
  await checkProjects(projects, async project => {
    if (project.blocked === 'unreadable') return 'project_read_failed'
    if (!project.targetId || !project.projectNo || REQUIRED.some(key => !project.installed[key])) return 'project_incomplete'
    const target = await buildProjectTargetBinding({ provisioning, projectId, target: project })
    if (Object.entries(project.installed).some(([key, id]) => target.fieldIdMap[key] !== id)) return 'project_incomplete'
    project.target = target
  })
}

function pullReason(project, pulled) {
  if (project.blocked || project.lastPullOutcome === 'failed' || project.lastPullCode === PROJECT_TARGET_PULL_CODE_HELD) {
    return 'pull_incomplete'
  }
  if (!project.lastPullAt || !pulled || !['applied', 'previewed', 'refused'].includes(project.lastPullOutcome)) return 'pull_required'
}

function componentCode(value) {
  return typeof value === 'string' ? value.trim() : ''
}

async function collectProject({ records, pullBatchBand }, project, stat) {
  const { sheetId, projectNo, target } = project
  const ids = new Set()
  const aliases = new Map()
  let versions = 0n
  const reader = {
    async queryRecords(input) {
      const page = await records.queryRecords(input)
      if (!Array.isArray(page) || page.length !== Math.min(input.limit, stat.rowCount - input.offset)) throw new IncompleteRead()
      for (const record of page) {
        if (record.sheetId !== sheetId || typeof record.id !== 'string' || !record.id.trim() || record.id !== record.id.trim()
          || ids.has(record.id) || !Number.isSafeInteger(record.version) || record.version < 1) throw new IncompleteRead()
        ids.add(record.id)
        versions += BigInt(record.version)
        // An unmapped logical cell may shadow a physical code or an active flag.
        const { data } = record
        if (Object.hasOwn(data, 'componentCode') || Object.hasOwn(data, 'active')) aliases.set(record.id, data)
      }
      return page
    },
  }
  const rows = await tableActionInternals.readExistingStockPreparationRows(reader, target, projectNo, {
    wholeSheetForDemand: true, pullBatchBand: pullBatchBand(target),
  })
  if (ids.size !== stat.rowCount || rows.length !== ids.size) throw new IncompleteRead()
  const demand = new Map()
  let pulled = project.lastPullOutcome === 'applied'
  for (const row of rows) {
    const id = row[EXISTING_ROW_RECORD_REF].id
    const source = exportRowSourceOf({ objectId: project.objectId, createdBy: row[EXISTING_ROW_CREATED_BY], recordId: id, key: row.idempotencyKey })
    const ambiguous = Boolean(row[EXISTING_ROW_AMBIGUOUS_FIELDS])
    if (!ambiguous && row.projectNo === projectNo && source === ROW_SOURCES.PLM
      && row.lastPlmRefreshRunId && Number.isFinite(Date.parse(row.lastPlmRefreshAt))) pulled = true
    const data = aliases.get(id)
    const values = key => data && Object.hasOwn(data, key) && Object.hasOwn(data, target.fieldIdMap[key])
      ? [data[key], data[target.fieldIdMap[key]]] : [row[key]]
    const flags = values('active')
    const codes = values('componentCode')
    const active = flags.map(value => tableActionInternals.stockPreparationRowIsActive(value, { strict: true }))
    demand.set(id, {
      projectNo: row.projectNo, flags, codes, key: row.idempotencyKey, totalQuantity: row.totalQuantity, designUnit: row.designUnit,
      inactive: active.every(flag => flag === false),
      unverified: ambiguous || row.projectNo !== projectNo || active.includes(null) || source === ROW_SOURCES.MANUAL_OTHER,
    })
  }
  return { demand, versionSum: String(versions), reason: pullReason(project, pulled) }
}

async function readDemand(deps, projects) {
  await prepareProjects(deps, projects)
  let before = await readStats(deps, projects)
  let locks = await checkWriters(deps, projects)
  let pending = projects
  for (let round = 1; ; round++) {
    await checkProjects(pending, async project => {
      project.previous = project.sample
      try {
        project.sample = await collectProject(deps, project, before.get(project.sheetId))
      } catch (error) {
        if (!(error instanceof IncompleteRead)) throw error
        project.sample = null
      }
    })
    await recheckProjects(deps, projects)
    // Every sheet belongs to the same observation, including those skipped on a retry.
    const after = await readStats(deps, projects)
    const latestLocks = await checkWriters(deps, projects)
    const retry = []
    const sampled = new Set(pending)
    let confirmedPrevious = round > 1
    await checkProjects(projects, project => {
      const { sheetId, sample } = project
      const stat = after.get(sheetId)
      const writerChanged = !generationMatchesObservation(latestLocks.get(sheetId), locks.get(sheetId))
      const changed = writerChanged || !isDeepStrictEqual(before.get(sheetId), stat)
      const complete = sample && sample.demand.size === stat.rowCount && sample.versionSum === stat.versionSum
      if (!changed && !complete) return 'project_incomplete'
      // Only a fresh read can establish that a version bump left demand unchanged.
      const repeated = sampled.has(project) && complete && sample.reason === project.previous?.reason
        && isDeepStrictEqual(sample.demand, project.previous?.demand)
      if (writerChanged || (sampled.has(project) && (changed || !repeated))) confirmedPrevious = false
      if (writerChanged || (changed && !repeated)) retry.push(project)
      project.previous = null
    })
    // When every reread confirms the prior projection across a stable interval,
    // all samples were valid together at the start of this round. This also
    // lets alternating edits to unrelated warehouse fields converge.
    if (!retry.length || confirmedPrevious) break
    if (round >= MAX_READS) throw conflict('project_changed', retry)
    pending = retry
    before = after
    locks = latestLocks
  }

  const materials = new Map()
  for (const project of projects) {
    for (const [id, row] of project.sample.demand) {
      if (row.inactive) continue
      for (const code of new Set(row.codes.map(componentCode))) addDemand(materials, project, row, id, code)
    }
  }
  return materials
}

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function addAmount(total, amount) {
  const places = Math.max(total.places, amount.places)
  total.units = total.units * 10n ** BigInt(places - total.places) + amount.units * 10n ** BigInt(places - amount.places)
  total.places = places
}

function addDemand(materials, project, row, id, code) {
  const key = code || Symbol()
  if (!materials.has(key)) materials.set(key, { componentCode: code || null, lines: [], projects: new Map(), units: new Set() })
  const material = materials.get(key)
  const unit = project.hasUnit && typeof row.designUnit === 'string' && row.designUnit.trim() ? row.designUnit : null
  material.units.add(unit)
  const { projectNo, targetId, sheetId } = project
  if (!material.projects.has(projectNo)) material.projects.set(projectNo, { projectNo, unit, units: 0n, places: 0 })
  const detail = material.projects.get(projectNo)
  const amount = shortageQuantity(row.totalQuantity)
  if (row.unverified) material.unverified = true
  if (row.unverified || !amount || unit !== detail.unit) detail.invalid = true
  else addAmount(detail, amount)
  material.lines.push({
    projectInstance: targetId, snapshotBatchId: sheetId, stockPrepLineId: id,
    issueUnit: unit, issueQtyFinal: row.totalQuantity,
  })
}

function materialResult(material, inventory, scope, warehouse, warehouseInStock) {
  const { componentCode, units, lines } = material
  const [designUnit] = units
  const projects = [...material.projects.values()].slice(0, MAX_PROJECT_TARGETS_PER_TENANT).map(detail => ({
    projectNo: detail.projectNo, quantity: detail.invalid ? null : formatDecimal(detail.units, detail.places),
    ...(units.size > 1 && { designUnit: detail.invalid ? null : detail.unit }),
  }))
  const base = { componentCode, designUnit: units.size === 1 ? designUnit : null, projects, projectCount: material.projects.size }
  const review = reason => {
    const total = { units: 0n, places: 0 }
    let reliable = Boolean(componentCode && !material.unverified && base.designUnit)
    for (const detail of material.projects.values()) {
      if (detail.invalid) reliable = false
      else addAmount(total, detail)
    }
    return { ...base, status: 'review', reason, demand: reliable ? formatDecimal(total.units, total.places) : null, shortage: null }
  }
  if (!componentCode) return review('missing_component_code')
  if (material.unverified) return review('unverified_row')
  if (units.has(null) || inventory.some(row => !row.issueUnit)) return review('missing_unit')
  if (units.size > 1 || inventory.some(row => row.issueUnit !== designUnit)) return review('unit_mismatch')
  if (!warehouseInStock) return review('warehouse_not_in_stock')
  if (!inventory.length) return review('code_not_in_stock')
  const { erpMaterialInternalId, issueUnit } = inventory[0]
  if (inventory.some(row => row.erpMaterialInternalId !== erpMaterialInternalId)) return review('conflicting_stock')
  const local = inventory.filter(row => row.warehouse === warehouse)
  // Another warehouse establishes identity and unit, never a balance for this warehouse.
  // A missing local position is zero only when the selected warehouse itself was verified.
  if (local.length > 1) return review('conflicting_stock')
  const absent = !local.length
  if (absent) local.push({ warehouse, erpMaterialInternalId, issueUnit, fresh: true, netAvailable: '0', inTransit: '0' })
  const result = calculateStockPreparationShortage({
    ...scope, completeScope: true, upstream: 'ready', inventory: local,
    lines: lines.map(line => ({ ...line, warehouse, erpMaterialInternalId })),
  })
  if (result.status !== 'ready') return review(result.reason)
  const { demand, netAvailable, shortage, inTransit, inTransitReason } = result.groups[0]
  const stockBasis = absent
    ? { onHand: '0', reserved: '0', detailCount: 0, batchCount: 0, batches: [] }
    : inventoryBasis(local[0], netAvailable)
  if (stockBasis === null) return review('conflicting_stock')
  return {
    ...base, status: 'ready', demand, netAvailable, shortage, inTransit,
    ...(inTransitReason && { inTransitReason }), ...(stockBasis && { stockBasis }),
  }
}

// Both the live shortage page and a frozen read-only reconciliation share the same
// code, unit, warehouse and single-deduction rules. Only the live page adds cache metadata.
function matchInventory(materials, snapshot, warehouseCode) {
  const { tenant, ledger, inventorySnapshot } = snapshot
  const stock = new Map()
  let warehouseInStock = false
  for (const row of snapshot.inventory) {
    if (row.warehouse === warehouseCode) warehouseInStock = true
    if (!materials.has(row.erpMaterialCode)) continue
    if (!stock.has(row.erpMaterialCode)) stock.set(row.erpMaterialCode, [])
    stock.get(row.erpMaterialCode).push(row)
  }
  const scope = { tenant, ledger, inventorySnapshot }
  const items = []
  let reviewCount = 0
  let missingCodeRows = 0
  for (const material of materials.values()) {
    if (material.componentCode === null) missingCodeRows++
    const item = materialResult(material, stock.get(material.componentCode) || [], scope, warehouseCode, warehouseInStock)
    if (item.status === 'review') reviewCount++
    items.push(item)
  }
  // Each blank row has its own key. Stock already contains only demand codes, across all warehouses.
  const codeMatch = { distinctCodes: materials.size - missingCodeRows, matchedCodes: stock.size, missingCodeRows }
  items.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'ready' ? -1 : 1
    if (a.status === 'ready') {
      const order = compare(b.shortage.split('.')[0].length, a.shortage.split('.')[0].length) || compare(b.shortage, a.shortage)
      if (order) return order
    } else if ((a.demand === null) !== (b.demand === null)) return a.demand === null ? 1 : -1
    return compare(a.componentCode === null, b.componentCode === null) || compare(a.componentCode, b.componentCode)
  })
  return { items, reviewCount, warehouseInStock, codeMatch }
}

function matchBomPositions(positions, snapshot, warehouseCode) {
  const materials = new Map()
  for (const row of positions) {
    const project = {
      projectNo: row.projectNo, hasUnit: true, targetId: row.projectNo, sheetId: snapshot.inventorySnapshot,
    }
    addDemand(materials, project, row, row.positionId, row.componentCode)
  }
  return matchInventory(materials, snapshot, warehouseCode)
}

function summarize(materials, snapshot, warehouseCode, projects) {
  const { inventorySnapshot, dataAsOf } = snapshot
  const { items, reviewCount, warehouseInStock, codeMatch } = matchInventory(materials, snapshot, warehouseCode)
  const incomplete = projects.filter(p => p.sample.reason).map(p => ({ projectNo: p.projectNo, reason: p.sample.reason }))
  const summary = {
    inventorySnapshot, dataAsOf, warehouseCode,
    warehouseInStock,
    projectCount: projects.length, excludedIssuedRowCount: 0,
    complete: incomplete.length === 0, incompleteProjectCount: incomplete.length, incompleteProjects: incomplete.slice(0, 200),
    total: items.length, reviewCount, projectDetailLimit: MAX_PROJECT_TARGETS_PER_TENANT, codeMatch,
  }
  // Pagination compares the entire sorted result, independent of cache lifetime or worker.
  const hash = createHash('sha256').update(JSON.stringify(summary))
  for (const item of items) hash.update(JSON.stringify(item))
  return { ...summary, resultVersion: hash.digest('hex'), computedAt: new Date(Date.now()).toISOString(), items }
}

async function latestInventory({ scope: { tenantId }, inventory }, headOnly = false) {
  let result
  try {
    result = await inventory.latest({ tenantId, headOnly })
  } catch {
    throw conflict('inventory_unavailable')
  }
  if (result.reason) throw conflict(result.reason)
  return result
}

// Route contexts have independent stores. Within one, never run two scans for one tenant.
const readers = new WeakMap()

async function sharedResult(context, tenantId, key, projects, compute) {
  if (!readers.has(context)) readers.set(context, { cache: new Map(), running: new Map() })
  const { cache, running } = readers.get(context)
  while (running.has(tenantId)) {
    const flight = running.get(tenantId)
    // A different input or another caller's permission failure cannot be shared.
    try {
      const result = await flight.promise
      if (flight.key === key) return result
    } catch (error) {
      if (flight.key === key && error?.code === 'STOCK_PREP_SHORTAGE_UNAVAILABLE'
        && error.details.projects.every(no => projects.some(p => p.projectNo === no))) throw error
    }
  }
  const cached = cache.get(tenantId)
  if (cached?.key === key && cached.expires > Date.now()) return cached.result
  cache.delete(tenantId)
  const promise = compute()
  running.set(tenantId, { key, promise })
  try {
    const result = await promise
    // Pull state is part of the key, so an answer naming unfinished projects is as reusable as a complete one.
    if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value)
    cache.set(tenantId, { key, result, expires: Date.parse(result.computedAt) + CACHE_TTL_MS })
    return result
  } finally {
    running.delete(tenantId)
  }
}

async function verifySource(deps, setting, inventorySnapshot) {
  const current = await deps.warehouse.read({ tenantId: deps.scope.tenantId })
  if (current.version !== setting.version || current.warehouseCode !== setting.warehouseCode) throw conflict('warehouse_changed')
  const head = await latestInventory(deps, true)
  if (head.inventorySnapshot !== inventorySnapshot) throw conflict('inventory_changed')
  return head
}

async function readOrgShortage(deps, { page, pageSize }) {
  const { context, scope: { tenantId }, warehouse } = deps
  let projects
  let checked = false
  async function finish() {
    checked = true
    try {
      if (projects) await recheckProjects(deps, projects)
    } finally {
      await deps.recheckAccess()
    }
  }
  try {
    const active = await activeProjects(deps)
    await authorize(deps, active)
    projects = active
    await projectFacts(deps, projects)
    const setting = await warehouse.read({ tenantId })
    if (!setting.warehouseCode) throw conflict('default_warehouse_missing')
    const { inventorySnapshot } = await latestInventory(deps, true)
    // Each reader finishes its own access checks. Never cache a countdown or hash it into resultVersion.
    let verifiedHead
    function remainingMs() {
      const ms = deps.inventory.remainingMs(verifiedHead)
      if (!Number.isSafeInteger(ms) || ms <= 0) throw conflict('inventory_expired')
      return ms
    }
    const key = JSON.stringify([inventorySnapshot, setting.version, setting.warehouseCode, projects.map(p => p.signature)])
    const data = await sharedResult(context, tenantId, key, projects, async () => {
      const snapshot = await latestInventory(deps)
      if (snapshot.inventorySnapshot !== inventorySnapshot) throw conflict('inventory_changed')
      const materials = await readDemand(deps, projects)
      const result = summarize(materials, snapshot, setting.warehouseCode, projects)
      verifiedHead = await verifySource(deps, setting, inventorySnapshot)
      await finish()
      remainingMs() // Don't publish an expired scan to the shared cache.
      return result
    })
    if (!checked) {
      await checkWriters(deps, projects)
      verifiedHead = await verifySource(deps, setting, inventorySnapshot)
      await finish()
    }
    const offset = (page - 1) * pageSize
    return { ...data, page, pageSize, items: data.items.slice(offset, offset + pageSize), inventoryRemainingMs: remainingMs() }
  } catch (error) {
    // A later grant must never turn an earlier denial into a detailed conflict.
    if (error?.status === 403) projects = null
    throw error
  } finally {
    // Failures before the final checks still require permission to return error details.
    if (!checked) await finish()
  }
}

module.exports = { readOrgShortage, matchBomPositions }
