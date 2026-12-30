'use strict'

const { authorizeSheetRead } = require('./multitable-sheet-read-authority.cjs')
const { buildProjectTargetBinding, isPlmLockTargetObjectId, MAX_PROJECT_TARGETS_PER_TENANT } = require('./stock-preparation-project-targets.cjs')
const { PROJECT_TARGET_PULL_CODE_HELD } = require('./stock-preparation-project-target-store.cjs')
const { sheetWriteScopeKey, generationMatchesObservation } = require('./stock-preparation-project-write-lock.cjs')
const { __internals: tableActionInternals } = require('./stock-preparation-table-actions.cjs')
const { EXISTING_ROW_CREATED_BY, EXISTING_ROW_RECORD_REF, EXISTING_ROW_AMBIGUOUS_FIELDS } = require('./stock-preparation-conflict-planner.cjs')
const { manualPrefixRowsOf } = require('./stock-preparation-manual-rows.cjs')
const { calculateStockPreparationShortage, shortageQuantity } = require('./stock-preparation-shortage.cjs')
const { formatDecimal } = require('./stock-preparation-quantity.cjs')

const MAX_ROWS = 50_000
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
  pull_required: '有项目尚未确认拉取成功，请先完成拉取。',
  pull_incomplete: '有项目拉取未完成，请先核对。',
  project_read_failed: '无法读取部分项目的备料主表，请重试。',
  project_incomplete: '备料主表没有读全，请核对后重试。',
  project_writing: '正在写入备料主表，请稍后重试。',
  project_changed: '读取期间项目数据已变更，请重试。',
  row_limit_exceeded: '在用项目的备料主表合计超过 50000 行。',
}

function conflict(reason, affectedProjectCount, reasons) {
  const retryable = ['project_writing', 'project_changed', 'inventory_changed', 'warehouse_changed'].includes(reason)
  return Object.assign(new Error(MESSAGES[reason]), {
    status: 409, code: 'STOCK_PREP_SHORTAGE_UNAVAILABLE',
    details: { reason, affectedProjectCount, retryable, reasons },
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
  } catch {
    throw conflict('registry_incomplete')
  }
  const active = rows.filter(row => row.status === 'active')
  for (const row of active) {
    if (row.tenantId !== tenantId || !isPlmLockTargetObjectId(row.objectId)
      || row.sheetId !== provisioning.getObjectSheetId(projectId, row.objectId)) throw forbidden()
  }
  return active.sort((a, b) => compare(a.projectNo, b.projectNo))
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

async function recheckProjects(deps, projects) {
  const current = await activeProjects(deps)
  await authorize(deps, current)
  const previous = new Map(projects.map(row => [row.projectNo, row]))
  let changed = 0
  for (const row of current) {
    const prior = previous.get(row.projectNo)
    previous.delete(row.projectNo)
    if (!prior || row.targetId !== prior.targetId || row.sheetId !== prior.sheetId
      || row.updatedAt !== prior.updatedAt || row.lastPullAt !== prior.lastPullAt
      || row.lastPullOutcome !== prior.lastPullOutcome || row.lastPullCode !== prior.lastPullCode
      || [...prior.readable].some(id => !row.readable.has(id)) || row.readable.size !== prior.readable.size) changed++
  }
  changed += previous.size
  if (changed) throw conflict('project_changed', changed)
}

async function checkProjects(projects, check) {
  const reasons = []
  for (const project of projects) {
    try {
      const reason = await check(project)
      if (reason) reasons.push(reason)
    } catch (error) {
      if (error?.status === 403) throw forbidden()
      reasons.push(error instanceof IncompleteRead ? 'project_incomplete' : 'project_read_failed')
    }
  }
  if (reasons.length) throw conflict(reasons[0], reasons.length, [...new Set(reasons)])
}

async function readStats({ records, projectId }, projects) {
  try {
    const stats = await records.readSheetChangeTimes({
      projectId, sheetIds: projects.map(row => row.sheetId), includeRowStats: true,
    })
    return new Map(stats.map(row => [row.sheetId, row]))
  } catch {
    throw conflict('project_read_failed', projects.length)
  }
}

async function prepareProjects(deps, projects) {
  const { provisioning, projectId, lock, refreshFacts } = deps
  const stats = await readStats(deps, projects)
  const refresh = await refreshFacts(projects)
  let total = 0
  await checkProjects(projects, async project => {
    const { sheetId, objectId, projectNo, lastPullOutcome, lastPullCode } = project
    const stat = stats.get(sheetId)
    if (!project.targetId || !projectNo || !stat || !Number.isSafeInteger(stat.rowCount)
      || stat.rowCount < 0 || typeof stat.versionSum !== 'string') return 'project_incomplete'
    total += stat.rowCount
    project.stat = stat
    project.before = await lock.readGeneration(sheetWriteScopeKey(sheetId))
    if (project.before.leaseId) return 'project_writing'
    if (!refresh?.ready || refresh.byProjectNo.get(projectNo)?.refreshBlocked
      || lastPullOutcome === 'failed' || lastPullCode === PROJECT_TARGET_PULL_CODE_HELD) return 'pull_incomplete'
    if (!['applied', 'previewed', 'refused'].includes(lastPullOutcome) || !project.lastPullAt) return 'pull_required'

    const target = await buildProjectTargetBinding({ provisioning, projectId, target: project })
    const installed = await provisioning.resolveExistingObjectFieldIds({ projectId, objectId, fieldIds: [...REQUIRED, 'designUnit'] })
    if (REQUIRED.some(key => !installed[key])) return 'project_incomplete'
    for (const [key, id] of Object.entries(installed)) {
      if (target.fieldIdMap[key] !== id) return 'project_incomplete'
      if (!project.readable.has(id)) throw forbidden()
    }
    project.target = target
    project.hasUnit = Boolean(installed.designUnit)
  })
  if (total > MAX_ROWS) throw conflict('row_limit_exceeded', projects.length)
}

async function collectProject({ records, pullBatchBand }, project, materials) {
  const { sheetId, projectNo, target, stat } = project
  const ids = new Set()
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
      }
      return page
    },
  }
  const rows = await tableActionInternals.readExistingStockPreparationRows(reader, target, projectNo, { pullBatchBand: pullBatchBand(target) })
  const prefix = manualPrefixRowsOf(rows)
  if (ids.size !== stat.rowCount || String(versions) !== stat.versionSum || prefix?.unboundKeyCount) return 'project_incomplete'
  // A later preview or refusal can replace the successful pull stamp, but cannot clear an unfinished write.
  let pulled = project.lastPullOutcome === 'applied'
  for (const row of rows) {
    if (row[EXISTING_ROW_AMBIGUOUS_FIELDS] || row.projectNo !== projectNo) return 'project_incomplete'
    if (row[EXISTING_ROW_CREATED_BY]) continue
    if (row.lastPlmRefreshRunId && Number.isFinite(Date.parse(row.lastPlmRefreshAt))) pulled = true
    if (row.active === true) addDemand(materials, project, row)
  }
  if (!pulled) return 'pull_required'
  for (const { row } of prefix?.manualRows || []) {
    if (row[EXISTING_ROW_AMBIGUOUS_FIELDS] || row.projectNo !== projectNo) return 'project_incomplete'
    if (row.active === true || row.active == null) addDemand(materials, project, row)
  }
}

async function verifyProjects(deps, projects) {
  const stats = await readStats(deps, projects)
  await checkProjects(projects, async ({ sheetId, before, stat }) => {
    const after = await deps.lock.readGeneration(sheetWriteScopeKey(sheetId))
    const latest = stats.get(sheetId)
    if (after.leaseId || !generationMatchesObservation(after, before)
      || latest?.changedAt !== stat.changedAt || latest?.rowCount !== stat.rowCount
      || latest?.versionSum !== stat.versionSum) return 'project_changed'
  })
}

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function addDemand(materials, project, row) {
  const code = typeof row.componentCode === 'string' ? row.componentCode.trim() : ''
  const key = code || Symbol()
  if (!materials.has(key)) materials.set(key, { componentCode: code || null, lines: [], projects: new Map(), units: new Set() })
  const material = materials.get(key)
  const unit = project.hasUnit && typeof row.designUnit === 'string' && row.designUnit.trim() ? row.designUnit : null
  material.units.add(unit)
  const { projectNo, targetId, sheetId } = project
  if (!material.projects.has(projectNo)) material.projects.set(projectNo, { projectNo, unit, units: 0n, places: 0 })
  const detail = material.projects.get(projectNo)
  const amount = shortageQuantity(row.totalQuantity)
  if (!amount || unit !== detail.unit) detail.invalid = true
  else {
    const places = Math.max(detail.places, amount.places)
    detail.units = detail.units * 10n ** BigInt(places - detail.places) + amount.units * 10n ** BigInt(places - amount.places)
    detail.places = places
  }
  material.lines.push({
    projectInstance: targetId, snapshotBatchId: sheetId, stockPrepLineId: row[EXISTING_ROW_RECORD_REF].id,
    issueUnit: unit, issueQtyFinal: row.totalQuantity,
  })
}

function materialResult(material, inventory, scope, warehouse) {
  const { componentCode, units, lines } = material
  const [designUnit] = units
  const projects = [...material.projects.values()].slice(0, MAX_PROJECT_TARGETS_PER_TENANT).map(detail => ({
    projectNo: detail.projectNo, quantity: detail.invalid ? null : formatDecimal(detail.units, detail.places),
    ...(units.size > 1 && { designUnit: detail.invalid ? null : detail.unit }),
  }))
  const base = { componentCode, designUnit: units.size === 1 ? designUnit : null, projects, projectCount: material.projects.size }
  const review = reason => ({ ...base, status: 'review', reason, shortage: null })
  if (!componentCode) return review('missing_component_code')
  if (units.has(null) || inventory.some(row => !row.issueUnit)) return review('missing_unit')
  if (units.size > 1 || inventory.some(row => row.issueUnit !== designUnit)) return review('unit_mismatch')
  if (inventory.some(row => row.erpMaterialInternalId !== inventory[0].erpMaterialInternalId)) return review('conflicting_stock')
  // One material per call keeps the individual reason even when every material needs review.
  const erpMaterialInternalId = inventory[0]?.erpMaterialInternalId || componentCode
  const result = calculateStockPreparationShortage({
    ...scope, completeScope: true, upstream: 'ready', inventory,
    lines: lines.map(line => ({ ...line, warehouse, erpMaterialInternalId })),
  })
  if (result.status !== 'ready') return review(result.reason)
  const { demand, netAvailable, shortage, inTransit, inTransitReason } = result.groups[0]
  return { ...base, status: 'ready', demand, netAvailable, shortage, inTransit, ...(inTransitReason && { inTransitReason }) }
}

function summarize(materials, snapshot, warehouseCode, projectCount, { page, pageSize }) {
  const { tenant, ledger, inventorySnapshot, dataAsOf } = snapshot
  const stock = new Map()
  for (const row of snapshot.inventory) {
    if (row.warehouse !== warehouseCode || !materials.has(row.erpMaterialCode)) continue
    if (!stock.has(row.erpMaterialCode)) stock.set(row.erpMaterialCode, [])
    stock.get(row.erpMaterialCode).push(row)
  }
  const scope = { tenant, ledger, inventorySnapshot }
  const items = Array.from(materials.values(), m => materialResult(m, stock.get(m.componentCode) || [], scope, warehouseCode))
  let reviewCount = 0
  for (const item of items) if (item.status === 'review') reviewCount++
  items.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'ready' ? -1 : 1
    if (a.status === 'ready') {
      const order = compare(b.shortage.split('.')[0].length, a.shortage.split('.')[0].length) || compare(b.shortage, a.shortage)
      if (order) return order
    }
    return compare(a.componentCode === null, b.componentCode === null) || compare(a.componentCode, b.componentCode)
  })
  const offset = (page - 1) * pageSize
  return {
    inventorySnapshot, dataAsOf, warehouseCode, projectCount, excludedIssuedRowCount: 0,
    page, pageSize, total: items.length, reviewCount, projectDetailLimit: MAX_PROJECT_TARGETS_PER_TENANT,
    items: items.slice(offset, offset + pageSize),
  }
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

async function readOrgShortage(deps, pagination) {
  const { scope: { tenantId }, warehouse } = deps
  const projects = await activeProjects(deps)
  await authorize(deps, projects)
  const setting = await warehouse.read({ tenantId })
  if (!setting.warehouseCode) throw conflict('default_warehouse_missing')
  const snapshot = await latestInventory(deps)
  let result
  let reading = false
  try {
    await prepareProjects(deps, projects)
    reading = true
    const materials = new Map()
    await checkProjects(projects, project => collectProject(deps, project, materials))
    result = summarize(materials, snapshot, setting.warehouseCode, projects.length, pagination)
  } finally {
    await recheckProjects(deps, projects)
    if (reading) await verifyProjects(deps, projects)
  }
  const current = await warehouse.read({ tenantId })
  if (current.version !== setting.version || current.warehouseCode !== setting.warehouseCode) throw conflict('warehouse_changed')
  const head = await latestInventory(deps, true)
  if (head.inventorySnapshot !== snapshot.inventorySnapshot) throw conflict('inventory_changed')
  return result
}

module.exports = { readOrgShortage }
