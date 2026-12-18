import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Offline readiness check for the automatic, source-position-bound review path.
// Its report deliberately contains no configuration values or file paths.
const keyPattern = /^[0-9a-f]{32}$/
const plmFields = ['key', 'tenant', 'org', 'root', 'before', 'after', 'side', 'line_id', 'line_config', 'child_id', 'child_config']
const stockFields = ['key', 'tenantId', 'projectNo', 'sheetId', 'viewId', 'componentSourceId', 'parentSourceId', 'path', 'sourceVersion', 'externalSystemId', 'sourceContentDigest', 'sourceLineId', 'sourceLineConfig']
const forbiddenStockFields = ['recordId', 'lastPlmRefreshRunId', 'executionId', 'lastPlmRefreshAt', 'idempotencyKey']
const limitations = [
  'SOURCE_IDENTITIES_NOT_VERIFIED',
  'BASELINE_CONTENT_AND_SIDE_NOT_VERIFIED',
  'PROJECT_AND_PART_MAPPING_NOT_VERIFIED',
  'RUNTIME_ACCESS_AND_RECEIPTS_NOT_VERIFIED',
  'DESTINATION_URL_NOT_VERIFIED',
  'LARGE_BATCH_NOT_VERIFIED',
]
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const present = value => typeof value === 'string' && value.trim().length > 0
const exactIdentity = value => present(value) && value === value.trim()
const token = field => field.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()

function expandedPath(entry) {
  try {
    const tokens = JSON.parse(entry.path)
    return Array.isArray(tokens) && tokens.length >= 2 && tokens.every(exactIdentity)
      && new Set(tokens).size === tokens.length && JSON.stringify(tokens) === entry.path
      && tokens.at(-2) === entry.parentSourceId && tokens.at(-1) === entry.componentSourceId
  } catch { return false }
}

export function positionKey(key, lineId, lineConfig) {
  return createHash('sha256').update(JSON.stringify(['qian/bom-position/v1', key, lineId, lineConfig])).digest('hex').slice(0, 32)
}

export function checkReviewConfigs(plmBindings, stockTargets) {
  const errors = []
  const counts = { plmBindings: Array.isArray(plmBindings) ? plmBindings.length : 0, stockTargets: Array.isArray(stockTargets) ? stockTargets.length : 0, matched: 0 }
  const add = (code, source, index, relatedIndex) => errors.push({ code, source, ...(index === undefined ? {} : { index }), ...(relatedIndex === undefined ? {} : { relatedIndex }) })
  const valid = { plm: new Set(), stock: new Set() }
  for (const [source, entries, fields] of [['plm', plmBindings, plmFields], ['stock', stockTargets, stockFields]]) {
    if (!Array.isArray(entries)) { add('CONFIG_NOT_ARRAY', source); continue }
    if (!entries.length) add('CONFIG_EMPTY', source)
    const keys = new Map()
    for (const [index, entry] of entries.entries()) {
      const start = errors.length
      if (!object(entry)) { add('ENTRY_NOT_OBJECT', source, index); continue }
      for (const field of fields) if (!present(entry[field])) add(`INVALID_${token(field)}`, source, index)
      if (present(entry.key) && !keyPattern.test(entry.key)) add('INVALID_KEY', source, index)
      if (typeof entry.key === 'string') {
        if (keys.has(entry.key)) add('DUPLICATE_KEY', source, index, keys.get(entry.key))
        else keys.set(entry.key, index)
      }
      if (source === 'plm') {
        for (const field of ['line_id', 'line_config']) if (!exactIdentity(entry[field])) add(`INVALID_${token(field)}`, source, index)
        if (Object.keys(entry).some(field => !plmFields.includes(field) && field !== 'bind_source_position')) add('UNKNOWN_PLM_FIELD', source, index)
        if (!['before', 'after'].includes(entry.side)) add('INVALID_SIDE', source, index)
        if (entry.before === entry.after) add('IDENTICAL_BASELINES', source, index)
        if (entry.bind_source_position !== true) add('POSITION_BINDING_REQUIRED', source, index)
      } else {
        for (const field of ['sourceLineId', 'sourceLineConfig']) if (!exactIdentity(entry[field])) add(`INVALID_${token(field)}`, source, index)
        if (!expandedPath(entry)) add('INVALID_EXPANDED_PATH', source, index)
        if (present(entry.sourceContentDigest) && !keyPattern.test(entry.sourceContentDigest)) add('INVALID_SOURCE_CONTENT_DIGEST', source, index)
        if (forbiddenStockFields.some(field => Object.hasOwn(entry, field))) add('AUTOMATIC_RECEIPT_FIELDS_REQUIRED', source, index)
      }
      if (errors.length === start) valid[source].add(index)
    }
  }
  const plm = Array.isArray(plmBindings) ? plmBindings : []
  const stock = Array.isArray(stockTargets) ? stockTargets : []
  const duplicates = (entries, source, fields, code) => {
    const seen = new Map()
    for (const index of valid[source]) {
      const identity = JSON.stringify(fields.map(field => entries[index][field]))
      if (seen.has(identity)) add(code, source, index, seen.get(identity))
      else seen.set(identity, index)
    }
  }
  duplicates(plm, 'plm', ['tenant', 'org', 'root', 'before', 'after', 'side', 'line_id', 'line_config', 'child_id', 'child_config'], 'DUPLICATE_PLM_POSITION')
  duplicates(stock, 'stock', stockFields.filter(field => !['key', 'viewId'].includes(field)), 'DUPLICATE_STOCK_POSITION')
  // Migration 087 permits one sheet per tenant/project and one project per sheet.
  // The occurrence entry point also requires the project's current fill view.
  const sheets = new Map()
  const projects = new Map()
  for (const index of valid.stock) {
    const entry = stock[index]
    const prior = sheets.get(entry.sheetId)
    if (prior !== undefined && ['tenantId', 'projectNo', 'viewId'].some(field => stock[prior][field] !== entry[field])) add('CONFLICTING_PROJECT_TARGET', 'stock', index, prior)
    else sheets.set(entry.sheetId, index)
    const project = JSON.stringify([entry.tenantId, entry.projectNo])
    const priorProject = projects.get(project)
    if (priorProject !== undefined && stock[priorProject].sheetId !== entry.sheetId) add('CONFLICTING_PROJECT_SHEET', 'stock', index, priorProject)
    else projects.set(project, index)
  }
  for (const index of valid.plm) {
    const binding = plm[index]
    const matches = stock.flatMap((entry, i) => object(entry) && entry.key === binding.key ? [i] : [])
    if (matches.length !== 1) { add(matches.length ? 'AMBIGUOUS_STOCK_TARGET' : 'STOCK_TARGET_MISSING', 'plm', index); continue }
    const targetIndex = matches[0]
    if (!valid.stock.has(targetIndex)) continue
    const target = stock[targetIndex]
    if (binding.tenant !== target.tenantId) add('TENANT_MISMATCH', 'plm', index, targetIndex)
    if (binding.line_id !== target.sourceLineId || binding.line_config !== target.sourceLineConfig
      || positionKey(binding.key, binding.line_id, binding.line_config) !== positionKey(target.key, target.sourceLineId, target.sourceLineConfig)) {
      add('SOURCE_POSITION_MISMATCH', 'plm', index, targetIndex)
    } else if (binding.tenant === target.tenantId) counts.matched++
  }
  for (const index of valid.stock) {
    if (!plm.some(entry => object(entry) && entry.key === stock[index].key)) add('PLM_BINDING_MISSING', 'stock', index)
  }
  return { ok: errors.length === 0, counts, errors, limitations: [...limitations] }
}

export async function checkConfigFiles(args) {
  const paths = new Map()
  if (args.length !== 4) return invalidArguments()
  for (let index = 0; index < args.length; index += 2) {
    if (!['--plm-bindings', '--stock-targets'].includes(args[index]) || paths.has(args[index]) || !present(args[index + 1])) return invalidArguments()
    paths.set(args[index], args[index + 1])
  }
  if (paths.size !== 2) return invalidArguments()
  const values = []
  const errors = []
  for (const [source, flag] of [['plm', '--plm-bindings'], ['stock', '--stock-targets']]) {
    try { values.push(JSON.parse(await readFile(paths.get(flag), 'utf8'))) } catch {
      errors.push({ code: 'CONFIG_READ_OR_JSON_FAILED', source })
      values.push(undefined)
    }
  }
  if (errors.length) return { ok: false, counts: { plmBindings: 0, stockTargets: 0, matched: 0 }, errors, limitations: [...limitations] }
  return checkReviewConfigs(...values)
}

function invalidArguments() {
  return { ok: false, counts: { plmBindings: 0, stockTargets: 0, matched: 0 }, errors: [{ code: 'INVALID_ARGUMENTS' }], limitations: [...limitations] }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const report = await checkConfigFiles(process.argv.slice(2))
  process.stdout.write(JSON.stringify(report) + '\n')
  process.exitCode = report.ok ? 0 : 1
}
