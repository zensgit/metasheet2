'use strict'

const { createHash } = require('node:crypto')
const { authorizeSheetRead } = require('./multitable-sheet-read-authority.cjs')
const { __internals: { makeIdempotencyKey } } = require('./stock-preparation-bom-expansion.cjs')
const { exportRowSourceOf, ROW_SOURCES } = require('./stock-preparation-manual-rows.cjs')
const { shortageQuantity } = require('./stock-preparation-shortage.cjs')

const FIELDS = [
  'projectNo', 'active', 'componentCode', 'designUnit', 'rawQuantity', 'totalQuantity',
  'componentSourceId', 'parentSourceId', 'path', 'idempotencyKey',
]
const HEADERS = [
  '生产编号', '来源', '图号', '单位', '单层用量', '总数量', 'BOM 行标识', '父行标识', 'BOM 路径', '安装位置路径', '核对提示',
]
const valid = value => typeof value === 'string' && value.length > 0 && value.length <= 32767
  && value.trim() === value && !/\p{Cc}/u.test(value)
const cell = value => valid(value) ? value : ''
const sourceLabel = { plm: 'PLM', manual_supplement: '人工补充', manual_other: '人工或未核实' }

function invalid() {
  return Object.assign(new Error('Cannot establish the BOM reconciliation fields or project scope.'), {
    status: 422, code: 'PREP_LINE_EXPORT_RECONCILIATION_INVALID',
  })
}

// A position in the project, never a claim to know the native PLM relationship id.
// The entire chain distinguishes children of two otherwise identical assemblies.
function bomPosition(row) {
  if (!valid(row.path) || typeof row.idempotencyKey !== 'string') return null
  let path
  let configs
  try {
    path = JSON.parse(row.path)
    configs = JSON.parse(row.idempotencyKey)?.relationshipConfigs
  } catch { return null }
  if (!Array.isArray(path) || !path.length || !path.every(valid) || new Set(path).size !== path.length
    || JSON.stringify(path) !== row.path || path.at(-1) !== row.componentSourceId
    || (path.at(-2) ?? null) !== (row.parentSourceId === '' ? null : row.parentSourceId ?? null)) return null
  if (configs !== undefined && (!Array.isArray(configs) || !configs.length || configs.length !== path.length - 1
    || !configs.every(valid) || JSON.stringify(configs).length > 32767)) return null
  const key = makeIdempotencyKey(row.projectNo, path.at(-1), path.at(-2), path, configs)
  if (key !== row.idempotencyKey) return null
  const parent = path.length === 1 ? null : makeIdempotencyKey(row.projectNo, path.at(-2), path.at(-3),
    path.slice(0, -1), configs?.length > 1 ? configs.slice(0, -1) : undefined)
  return { key, parent, path, depth: path.length - 1, configs }
}

// Sort the sequence of (part, position) pairs. A prefix precedes its descendants,
// even for re-used assemblies. Record ids only break ties between unverified rows.
function treeOrder(a, b) {
  if (a.pos && b.pos) {
    for (let i = 0; i < Math.min(a.pos.path.length, b.pos.path.length); i++) {
      const part = a.pos.path[i]
      if (part !== b.pos.path[i]) return part < b.pos.path[i] ? -1 : 1
      const left = a.pos.configs?.[i - 1] ?? ''
      const right = b.pos.configs?.[i - 1] ?? ''
      if (left !== right) return left < right ? -1 : 1
    }
    if (a.pos.depth !== b.pos.depth) return a.pos.depth - b.pos.depth
  } else if (a.pos || b.pos) return a.pos ? -1 : 1
  return a.row.recordId < b.row.recordId ? -1 : a.row.recordId > b.row.recordId ? 1 : 0
}

// A configuration or source id can itself contain "::duplicate:" or even
// "}::duplicate:". Only a suffix outside the complete canonical JSON names a copy.
function disputedKey(key) {
  if (typeof key !== 'string') return null
  const at = key.lastIndexOf('}::duplicate:')
  if (at === -1) return key
  const prefix = key.slice(0, at + 1)
  try {
    JSON.parse(prefix)
    return prefix
  } catch { return key }
}

function bomPositionId(tenantId, key) {
  return 'bom-v1-' + createHash('sha256').update(JSON.stringify([tenantId, key])).digest('hex')
}

function projectLines(tenantId, rows, notes) {
  const lines = rows.map(row => ({
    row, pos: row.source === ROW_SOURCES.PLM ? bomPosition(row) : null, continued: notes?.has(row.recordId),
  }))
  const seen = new Set()
  const duplicates = new Set()
  const legacy = new Set()
  const disputed = new Set()
  for (const { row, pos } of lines) {
    if (!pos) {
      // A kept duplicate or a stale path can still dispute another row's claim to this key.
      if (row.source === ROW_SOURCES.PLM) disputed.add(disputedKey(row.idempotencyKey))
      continue
    }
    if (pos.depth && !pos.configs) {
      legacy.add(row.path)
      continue
    }
    // Configuration names must be unique within a parent, even for different parts.
    pos.slot = JSON.stringify([pos.parent, pos.configs?.at(-1) ?? row.componentSourceId])
    if (seen.has(pos.slot)) duplicates.add(pos.slot)
    seen.add(pos.slot)
  }

  // Resolve parents before children, independently of scan order. A missing, disputed or
  // continued ancestor cannot establish an installation position for a descendant.
  lines.sort(treeOrder)
  const ids = new Map()
  let reviewCount = 0
  const cells = lines.map(({ row, pos, continued }) => {
    const code = cell(row.componentCode)
    const unit = cell(row.designUnit)
    const raw = cell(shortageQuantity(row.rawQuantity)?.text)
    const total = cell(shortageQuantity(row.totalQuantity)?.text)
    const issues = []
    let id = ''
    let parentId = ''
    if (row.source !== ROW_SOURCES.PLM) issues.push('非 PLM 行')
    else if (continued) issues.push('沿用行')
    else if (!pos) issues.push('路径与行键不一致')
    else if (legacy.has(row.path)) issues.push('缺少安装位置')
    else if (disputed.has(pos.key) || duplicates.has(pos.slot)) issues.push('安装位置重复')
    else if (pos.parent && !ids.has(pos.parent)) issues.push('上级未定位')
    else {
      id = bomPositionId(tenantId, pos.key)
      parentId = ids.get(pos.parent) || ''
      ids.set(pos.key, id)
    }
    if (!code) issues.push('缺少图号')
    if (!unit) issues.push('单位未确认')
    if (!raw || !total) issues.push('用量未确认')
    if (issues.length) reviewCount++
    const note = issues.length ? '待核（' + issues.join('、') + '）' : pos.depth ? '按安装位置核对' : '根件'
    return [
      row.projectNo, sourceLabel[row.source], code, unit, raw, total, id, parentId, pos ? row.path : '',
      pos && (!pos.depth || pos.configs) ? JSON.stringify(pos.configs || []) : '', note,
    ]
  })
  return { headers: HEADERS.slice(), rows: cells, reviewCount, continuedRowCount: lines.filter(line => line.continued).length }
}

// Read only bound physical cells. No fallback to same-named logical leftovers on an
// explicitly mapped sheet. Check the caller's column grants before the read and after build.
function createBomReconciliation({ context, operatorId, tenantId, projectNo, target }) {
  const bindings = target.fieldIdMap || {}
  const explicit = Object.keys(bindings).length > 0
  const fields = FIELDS.map(key => [key, explicit ? bindings[key] : key]).filter(([, id]) => id)
  const recordIds = new Set()
  async function authorize() {
    if (!valid(tenantId) || !valid(projectNo) || fields.some(([key, id]) =>
      !valid(id) || Object.entries(bindings).some(([other, column]) => key !== other && column === id))) throw invalid()
    await authorizeSheetRead({ context, operatorId, sheetId: target.sheetId, requiredFieldIds: fields.map(([, id]) => id) })
  }
  function project(record) {
    if (!valid(record?.id) || recordIds.has(record.id) || !record.data
      || record.sheetId !== target.sheetId) throw invalid()
    recordIds.add(record.id)
    const row = { recordId: record.id }
    for (const [key, id] of fields) {
      const value = record.data[id]
      if (id !== key && Object.hasOwn(record.data, key) && record.data[key] !== value) throw invalid()
      row[key] = value
    }
    if (row.projectNo !== projectNo || typeof row.active !== 'boolean') throw invalid()
    row.source = exportRowSourceOf({
      objectId: target.objectId, recordId: record.id, createdBy: record.createdBy, key: row.idempotencyKey,
    })
    return row
  }
  return { authorize, project, build: (rows, notes) => projectLines(tenantId, rows, notes) }
}

module.exports = { createBomReconciliation, bomPosition, bomPositionId }
