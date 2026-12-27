#!/usr/bin/env node

import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// One snapshot for every item: a change made while this runs is seen by all of them or by none.
const BEGIN_READ_ONLY = 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'
const ROLLBACK = 'ROLLBACK'
const TRANSACTION_STATEMENTS = new Set([BEGIN_READ_ONLY, ROLLBACK])
const AFFECTED_TYPES = new Set(['postgres', 'postgresql', 'mysql'])
const STOCK_PREP_ACTION_ID = 'plm.stock-preparation.pull-bom.v1'
const STOCK_PREP_ACTIONS_ENV = 'INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON'
const LEGACY_TABLE_ACTIONS_ENV = 'INTEGRATION_CORE_TABLE_ACTIONS_JSON'

// Trimmed as String.prototype.trim does for the characters that occur.
const POINTER = `btrim(s.config ->> 'dataSourceId', E' \\t\\n\\r\\f\\x0b')`
// The MySQL driver reads dates in the source's own timezone when it has one, whatever the process runs in.
const OWN_TIMEZONE = `lower(type) = 'mysql' AND COALESCE(config #>> '{options,timezone}', 'local') NOT IN ('local', 'Z', '+00:00', '-00:00')`

// Tables are named without a schema, so they resolve through the search_path as the backend's do. The probes read
// pg_catalog, not information_schema: that one hides a column this login may not read, which would look like an
// older database instead of failing.
const QUERY_ALLOWLIST = Object.freeze({
  'session.timezone': {
    sql: `SELECT EXTRACT(TIMEZONE FROM NOW())::int AS offset_seconds`,
  },
  'probe.table_exists': {
    sql: `SELECT 1 FROM pg_catalog.pg_class WHERE oid = to_regclass($1) AND relkind IN ('r', 'p')`,
  },
  'probe.columns': {
    sql: `SELECT attname AS column_name FROM pg_catalog.pg_attribute WHERE attrelid = to_regclass($1) AND attnum > 0 AND NOT attisdropped`,
  },
  'count.data_sources.with_deleted_at': {
    sql: `SELECT lower(type) AS type, count(*)::bigint AS n, count(*) FILTER (WHERE ${OWN_TIMEZONE})::bigint AS own_timezone FROM data_sources WHERE deleted_at IS NULL GROUP BY lower(type)`,
  },
  'count.data_sources.without_deleted_at': {
    sql: `SELECT lower(type) AS type, count(*)::bigint AS n, count(*) FILTER (WHERE ${OWN_TIMEZONE})::bigint AS own_timezone FROM data_sources GROUP BY lower(type)`,
  },
  'list.pipelines.with_connection_id': {
    sql: `SELECT p.id AS pipeline_id,
          CASE WHEN jsonb_typeof(p.idempotency_key_fields) = 'array'
            THEN jsonb_array_length(p.idempotency_key_fields) END AS field_count
          FROM integration_pipelines p
          JOIN integration_external_systems s ON s.id = p.source_system_id
          JOIN data_sources d ON d.id::text = COALESCE(s.connection_id::text, ${POINTER})
          WHERE lower(d.type) IN ('postgres', 'postgresql', 'mysql')
          ORDER BY p.id`,
  },
  'list.pipelines.without_connection_id': {
    sql: `SELECT p.id AS pipeline_id,
          CASE WHEN jsonb_typeof(p.idempotency_key_fields) = 'array'
            THEN jsonb_array_length(p.idempotency_key_fields) END AS field_count
          FROM integration_pipelines p
          JOIN integration_external_systems s ON s.id = p.source_system_id
          JOIN data_sources d ON d.id::text = ${POINTER}
          WHERE lower(d.type) IN ('postgres', 'postgresql', 'mysql')
          ORDER BY p.id`,
  },
  'list.stock_prep_bindings.with_connection_id': {
    sql: `SELECT b.id AS binding_id,
          CASE
            WHEN lower(d.type) IN ('postgres', 'postgresql', 'mysql') THEN 'POSTGRESQL_MYSQL'
            WHEN lower(d.type) = 'sqlserver' THEN 'SQLSERVER'
            WHEN d.id IS NULL THEN 'UNRESOLVED'
            ELSE 'OTHER' END AS source_type
          FROM integration_stock_prep_source_binding b
          LEFT JOIN integration_external_systems s ON s.id = b.external_system_id
          LEFT JOIN data_sources d ON d.id::text = COALESCE(s.connection_id::text, ${POINTER})
          WHERE b.action_id = $1
          ORDER BY b.id`,
  },
  'list.stock_prep_bindings.without_connection_id': {
    sql: `SELECT b.id AS binding_id,
          CASE
            WHEN lower(d.type) IN ('postgres', 'postgresql', 'mysql') THEN 'POSTGRESQL_MYSQL'
            WHEN lower(d.type) = 'sqlserver' THEN 'SQLSERVER'
            WHEN d.id IS NULL THEN 'UNRESOLVED'
            ELSE 'OTHER' END AS source_type
          FROM integration_stock_prep_source_binding b
          LEFT JOIN integration_external_systems s ON s.id = b.external_system_id
          LEFT JOIN data_sources d ON d.id::text = ${POINTER}
          WHERE b.action_id = $1
          ORDER BY b.id`,
  },
  'select.stock_prep_default.with_connection_id': {
    sql: `SELECT CASE
            WHEN lower(d.type) IN ('postgres', 'postgresql', 'mysql') THEN 'POSTGRESQL_MYSQL'
            WHEN lower(d.type) = 'sqlserver' THEN 'SQLSERVER'
            WHEN d.id IS NULL THEN 'UNRESOLVED'
            ELSE 'OTHER' END AS source_type
          FROM integration_external_systems s
          LEFT JOIN data_sources d ON d.id::text = COALESCE(s.connection_id::text, ${POINTER})
          WHERE s.id = $1`,
  },
  'select.stock_prep_default.without_connection_id': {
    sql: `SELECT CASE
            WHEN lower(d.type) IN ('postgres', 'postgresql', 'mysql') THEN 'POSTGRESQL_MYSQL'
            WHEN lower(d.type) = 'sqlserver' THEN 'SQLSERVER'
            WHEN d.id IS NULL THEN 'UNRESOLVED'
            ELSE 'OTHER' END AS source_type
          FROM integration_external_systems s
          LEFT JOIN data_sources d ON d.id::text = ${POINTER}
          WHERE s.id = $1`,
  },
  'list.error_connections': {
    sql: `SELECT id FROM integration_external_systems WHERE status = 'error' ORDER BY id`,
  },
  'list.inactive_sources': {
    sql: `SELECT id FROM integration_external_systems WHERE status = 'inactive' ORDER BY id`,
  },
  'list.approved_read_sources': {
    sql: `SELECT DISTINCT system_id AS id FROM integration_read_source_configs WHERE status = 'approved'`,
  },
  'list.stock_prep_binding_sources': {
    sql: `SELECT DISTINCT external_system_id AS id FROM integration_stock_prep_source_binding`,
  },
})

for (const entry of Object.values(QUERY_ALLOWLIST)) Object.freeze(entry)

const TABLE_SPECS = Object.freeze({
  dataSources: {
    name: 'data_sources',
    required: ['id', 'type', 'config'],
    optional: ['deleted_at'],
  },
  externalSystems: {
    name: 'integration_external_systems',
    required: ['id', 'status'],
    optional: ['config', 'connection_id'],
  },
  pipelines: {
    name: 'integration_pipelines',
    required: ['id', 'source_system_id', 'idempotency_key_fields'],
    optional: [],
  },
  stockPrepBindings: {
    name: 'integration_stock_prep_source_binding',
    required: ['id', 'action_id', 'external_system_id'],
    optional: [],
  },
  readSourceConfigs: {
    name: 'integration_read_source_configs',
    required: ['system_id', 'status'],
    optional: [],
  },
})

function assertReadOnlyAllowlist(allowlist) {
  for (const entry of Object.values(allowlist)) {
    const trimmed = entry.sql.trim()
    if (!/^SELECT\b/i.test(trimmed)) throw new Error('PRECHECK_NON_SELECT_QUERY')
    const withoutTrailingSemicolon = trimmed.endsWith(';') ? trimmed.slice(0, -1) : trimmed
    if (withoutTrailingSemicolon.includes(';')) throw new Error('PRECHECK_STACKED_QUERY')
  }
}

assertReadOnlyAllowlist(QUERY_ALLOWLIST)

async function runQuery(exec, tag, params = []) {
  const entry = QUERY_ALLOWLIST[tag]
  if (!entry) throw new Error('PRECHECK_QUERY_NOT_ALLOWLISTED')
  assertReadOnlyAllowlist({ entry })
  return exec(entry.sql, params)
}

async function runTransaction(exec, statement) {
  if (!TRANSACTION_STATEMENTS.has(statement)) throw new Error('PRECHECK_TRANSACTION_NOT_ALLOWLISTED')
  return exec(statement, [])
}

function normalizeCount(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) {
    const parsed = Number(value)
    if (Number.isSafeInteger(parsed)) return parsed
  }
  throw new Error('PRECHECK_INVALID_COUNT')
}

function normalizeId(value) {
  if (typeof value !== 'string' && typeof value !== 'number') throw new Error('PRECHECK_INVALID_ID')
  const id = String(value)
  if (!id) throw new Error('PRECHECK_INVALID_ID')
  return id
}

function inspectProcessTimezone() {
  let nonUtcDayCount = 0
  for (let time = Date.UTC(1900, 0, 1); time < Date.UTC(2100, 0, 1); time += 86_400_000) {
    if (new Date(time).getTimezoneOffset() !== 0) nonUtcDayCount += 1
  }
  return {
    status: nonUtcDayCount === 0 ? 'UTC' : 'NON_UTC',
    currentOffsetMinutes: -new Date().getTimezoneOffset(),
    nonUtcDayCount,
  }
}

function actionList(value) {
  if (value === undefined || value === null) return []
  if (Array.isArray(value)) return value
  if (typeof value === 'object') return Object.values(value)
  throw new Error('PRECHECK_STOCK_PREP_CONFIG_INVALID')
}

/** As the backend reads it: trimmed, and an action without an id is this one. */
function actionIdOf(action) {
  return (typeof action.actionId === 'string' && action.actionId.trim()) || STOCK_PREP_ACTION_ID
}

function readStockPreparationConfig(env) {
  const primary = typeof env[STOCK_PREP_ACTIONS_ENV] === 'string' ? env[STOCK_PREP_ACTIONS_ENV].trim() : ''
  const legacy = typeof env[LEGACY_TABLE_ACTIONS_ENV] === 'string' ? env[LEGACY_TABLE_ACTIONS_ENV].trim() : ''
  const raw = primary || legacy
  if (!raw) return { actionStatus: 'NOT_CONFIGURED', mappingStatus: 'ABSENT', defaultSystemId: null }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('PRECHECK_STOCK_PREP_CONFIG_INVALID')
  }
  const actions = actionList(parsed)
  if (actions.length === 0) return { actionStatus: 'NOT_CONFIGURED', mappingStatus: 'ABSENT', defaultSystemId: null }
  // The backend refuses an action it does not know, and the last of several entries is the one it uses.
  if (!actions.every(action => action && typeof action === 'object' && actionIdOf(action) === STOCK_PREP_ACTION_ID)) {
    throw new Error('PRECHECK_STOCK_PREP_CONFIG_INVALID')
  }

  const source = actions.at(-1).source
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('PRECHECK_STOCK_PREP_CONFIG_INVALID')
  }
  const defaultSystemId = typeof source.externalSystemId === 'string' ? source.externalSystemId.trim() : ''
  if (!defaultSystemId) throw new Error('PRECHECK_STOCK_PREP_CONFIG_INVALID')

  const part = source.readPlan?.part
  // Falsy means unmapped to the backend.
  const mapped = part?.createTimeField || undefined
  if (mapped !== undefined && (typeof mapped !== 'string' || !mapped.trim())) {
    throw new Error('PRECHECK_STOCK_PREP_CONFIG_INVALID')
  }
  return {
    actionStatus: 'CONFIGURED',
    mappingStatus: mapped ? 'PRESENT' : 'ABSENT',
    defaultSystemId,
  }
}

async function probeSchema(exec) {
  const schema = {}
  for (const [key, spec] of Object.entries(TABLE_SPECS)) {
    const exists = (await runQuery(exec, 'probe.table_exists', [spec.name])).rows.length > 0
    const wanted = [...spec.required, ...spec.optional]
    const rows = exists ? (await runQuery(exec, 'probe.columns', [spec.name])).rows : []
    const present = new Set(rows.map(row => row.column_name))
    schema[key] = {
      exists,
      columns: Object.fromEntries(wanted.map(column => [column, present.has(column)])),
    }
  }
  return schema
}

function hasSchema(schema, key, columns) {
  const table = schema[key]
  return table.exists && columns.every(column => table.columns[column] === true)
}

function incomplete(item) {
  return { status: 'INCOMPLETE', item }
}

function connectionPointerAvailable(schema) {
  return schema.externalSystems.columns.config === true
}

function connectionSuffix(schema) {
  return schema.externalSystems.columns.connection_id ? 'with_connection_id' : 'without_connection_id'
}

function bucketDataSources(rows) {
  const counts = { postgresql: 0, mysql: 0, sqlserver: 0, other: 0, affectedTotal: 0, ownTimezone: 0 }
  for (const row of rows) {
    const n = normalizeCount(row.n)
    if (row.type === 'postgres' || row.type === 'postgresql') counts.postgresql += n
    else if (row.type === 'mysql') counts.mysql += n
    else if (row.type === 'sqlserver') counts.sqlserver += n
    else counts.other += n
    if (AFFECTED_TYPES.has(row.type)) counts.affectedTotal += n
    counts.ownTimezone += normalizeCount(row.own_timezone)
  }
  return counts
}

async function checkDataSources(exec, schema) {
  if (!hasSchema(schema, 'dataSources', ['id', 'type', 'config'])) return incomplete(2)
  const tag = schema.dataSources.columns.deleted_at
    ? 'count.data_sources.with_deleted_at'
    : 'count.data_sources.without_deleted_at'
  const { rows } = await runQuery(exec, tag)
  return { status: 'OK', counts: bucketDataSources(rows) }
}

async function checkPipelines(exec, schema) {
  if (!hasSchema(schema, 'dataSources', ['id', 'type', 'config'])
    || !hasSchema(schema, 'externalSystems', ['id'])
    || !hasSchema(schema, 'pipelines', ['id', 'source_system_id', 'idempotency_key_fields'])
    || !connectionPointerAvailable(schema)) return incomplete(3)

  const { rows } = await runQuery(exec, `list.pipelines.${connectionSuffix(schema)}`)
  const pipelines = rows.map(row => ({
    id: normalizeId(row.pipeline_id),
    fieldCount: normalizeCount(row.field_count),
  }))
  return {
    status: 'OK',
    conclusion: pipelines.length > 0 ? 'MANUAL_CONFIRMATION_REQUIRED' : 'NO_MATCHING_PIPELINES',
    count: pipelines.length,
    pipelines,
  }
}

function sourceTypeCounts(rows) {
  const counts = { postgresqlMysql: 0, sqlserver: 0, other: 0, unresolved: 0 }
  for (const row of rows) {
    if (row.source_type === 'POSTGRESQL_MYSQL') counts.postgresqlMysql += 1
    else if (row.source_type === 'SQLSERVER') counts.sqlserver += 1
    else if (row.source_type === 'UNRESOLVED') counts.unresolved += 1
    else if (row.source_type === 'OTHER') counts.other += 1
    else throw new Error('PRECHECK_INVALID_SOURCE_TYPE')
  }
  return counts
}

async function checkStockPreparation(exec, schema, env) {
  let config
  try {
    config = readStockPreparationConfig(env)
  } catch {
    return incomplete(4)
  }
  if (!hasSchema(schema, 'dataSources', ['id', 'type', 'config'])
    || !hasSchema(schema, 'externalSystems', ['id'])
    || !hasSchema(schema, 'stockPrepBindings', ['id', 'action_id', 'external_system_id'])
    || !connectionPointerAvailable(schema)) return incomplete(4)

  const suffix = connectionSuffix(schema)
  const bindingRows = (await runQuery(exec, `list.stock_prep_bindings.${suffix}`, [STOCK_PREP_ACTION_ID])).rows
  const bindings = bindingRows.map(row => ({
    id: normalizeId(row.binding_id),
    sourceType: row.source_type,
  }))
  const bindingCounts = sourceTypeCounts(bindingRows)

  let defaultSource = { status: 'NOT_CONFIGURED' }
  if (config.defaultSystemId) {
    const { rows } = await runQuery(exec, `select.stock_prep_default.${suffix}`, [config.defaultSystemId])
    if (rows.length > 1) throw new Error('PRECHECK_INVALID_SOURCE_CARDINALITY')
    defaultSource = {
      status: 'RESOLVED',
      sourceType: rows.length === 0 ? 'UNRESOLVED' : rows[0].source_type,
    }
    sourceTypeCounts(rows.length === 0 ? [{ source_type: 'UNRESOLVED' }] : rows)
  }

  const defaultNeedsReview = config.mappingStatus === 'PRESENT'
    && defaultSource.status === 'RESOLVED'
    && ['POSTGRESQL_MYSQL', 'UNRESOLVED'].includes(defaultSource.sourceType)
  const bindingsNeedReview = config.mappingStatus === 'PRESENT'
    && (bindingCounts.postgresqlMysql > 0 || bindingCounts.unresolved > 0)
  const conclusion = config.mappingStatus === 'ABSENT'
    ? 'NO_DATE_MAPPING'
    : defaultNeedsReview || bindingsNeedReview
      ? 'MANUAL_CONFIRMATION_REQUIRED'
      : 'NO_AFFECTED_SOURCE'

  return {
    status: 'OK',
    actionStatus: config.actionStatus,
    mappingStatus: config.mappingStatus,
    defaultSource,
    bindingCount: bindings.length,
    bindingCounts,
    bindings,
    conclusion,
  }
}

async function checkErrorConnections(exec, schema) {
  if (!hasSchema(schema, 'externalSystems', ['id', 'status'])) return incomplete(5)
  const { rows } = await runQuery(exec, 'list.error_connections')
  const ids = rows.map(row => normalizeId(row.id))
  return {
    status: 'OK',
    conclusion: ids.length > 0 ? 'REVIEW_INACTIVE_INTENT' : 'NO_ERROR_CONNECTIONS',
    count: ids.length,
    ids,
  }
}

async function listIds(exec, tag) {
  return (await runQuery(exec, tag)).rows.map(row => normalizeId(row.id))
}

async function checkInactiveSources(exec, schema, env) {
  if (!hasSchema(schema, 'externalSystems', ['id', 'status'])) return incomplete(6)
  let defaultSystemId = null
  try {
    defaultSystemId = readStockPreparationConfig(env).defaultSystemId
  } catch {
    // Item 4 is incomplete for this already.
  }
  // An installation without one of the tables is older than what the table is for.
  const uses = {
    APPROVED_READ: schema.readSourceConfigs.exists ? await listIds(exec, 'list.approved_read_sources') : [],
    STOCK_PREP_BINDING: schema.stockPrepBindings.exists ? await listIds(exec, 'list.stock_prep_binding_sources') : [],
    STOCK_PREP_SETTINGS: [defaultSystemId],
  }
  const sources = []
  for (const id of await listIds(exec, 'list.inactive_sources')) {
    const usedBy = Object.keys(uses).filter(use => uses[use].includes(id))
    if (usedBy.length > 0) sources.push({ id, usedBy })
    // The settings are not in the database. Without them here, only a person can compare.
    else if (!defaultSystemId) sources.push({ id, usedBy: ['UNKNOWN'] })
  }
  return {
    status: 'OK',
    conclusion: sources.length > 0 ? 'MANUAL_CONFIRMATION_REQUIRED' : 'NO_INACTIVE_SOURCE_IN_USE',
    count: sources.length,
    sources,
  }
}

function finalizeReport(checks) {
  const incompleteItems = Object.values(checks).filter(check => check.status === 'INCOMPLETE').map(check => check.item)
  const manualItems = []
  const sources = checks.dataSources
  if (sources.status === 'OK' && (sources.counts.ownTimezone > 0
    || (checks.timezone.process.status === 'NON_UTC' && sources.counts.affectedTotal > 0))) manualItems.push(2)
  // Even when this process runs in UTC: it may not have been given the backend's environment.
  if (checks.pipelines.conclusion === 'MANUAL_CONFIRMATION_REQUIRED') manualItems.push(3)
  if (checks.stockPreparation.conclusion === 'MANUAL_CONFIRMATION_REQUIRED') manualItems.push(4)
  if (checks.errorConnections.conclusion === 'REVIEW_INACTIVE_INTENT') manualItems.push(5)
  if (checks.inactiveSources.conclusion === 'MANUAL_CONFIRMATION_REQUIRED') manualItems.push(6)

  const status = incompleteItems.length > 0
    ? 'INCOMPLETE'
    : manualItems.length > 0 ? 'MANUAL_CONFIRMATION_REQUIRED' : 'NO_ACTION_REQUIRED'
  return {
    status,
    exitCode: status === 'INCOMPLETE' ? 2 : status === 'MANUAL_CONFIRMATION_REQUIRED' ? 1 : 0,
    manualItems,
    incompleteItems,
    checks,
  }
}

async function buildReport({ exec, env = process.env }) {
  const processTimezone = inspectProcessTimezone()
  const timezoneRows = (await runQuery(exec, 'session.timezone')).rows
  if (timezoneRows.length !== 1 || !Number.isSafeInteger(timezoneRows[0].offset_seconds)) {
    throw new Error('PRECHECK_INVALID_TIMEZONE')
  }
  const schema = await probeSchema(exec)
  const checks = {
    timezone: {
      status: 'OK',
      process: processTimezone,
      databaseSession: {
        status: timezoneRows[0].offset_seconds === 0 ? 'UTC_AT_CURRENT_TIME' : 'NON_UTC_AT_CURRENT_TIME',
        currentOffsetSeconds: timezoneRows[0].offset_seconds,
      },
    },
    dataSources: await checkDataSources(exec, schema),
    pipelines: await checkPipelines(exec, schema),
    stockPreparation: await checkStockPreparation(exec, schema, env),
    errorConnections: await checkErrorConnections(exec, schema),
    inactiveSources: await checkInactiveSources(exec, schema, env),
  }
  return finalizeReport(checks)
}

function renderHumanSummary(report) {
  const lines = [`Data source upgrade precheck: ${report.status}`]
  const { timezone, dataSources, pipelines, stockPreparation, errorConnections, inactiveSources } = report.checks
  lines.push(`1. Process timezone: ${timezone.process.status}; current offset minutes=${timezone.process.currentOffsetMinutes}; non-UTC days=${timezone.process.nonUtcDayCount}`)
  lines.push(`   Database session: ${timezone.databaseSession.status}; current offset seconds=${timezone.databaseSession.currentOffsetSeconds}`)
  lines.push('   Run this script with the same environment as the backend process. If that process runs in UTC and no MySQL source has a timezone of its own, items 2 to 4 need no action even where they are listed for review.')

  if (dataSources.status === 'INCOMPLETE') lines.push('2. Data sources: INCOMPLETE (required schema is unavailable)')
  else {
    const counts = dataSources.counts
    lines.push(`2. Data sources: PostgreSQL=${counts.postgresql}; MySQL=${counts.mysql}; SQL Server=${counts.sqlserver}; other=${counts.other}; affected total=${counts.affectedTotal}; MySQL with a timezone of its own=${counts.ownTimezone}`)
  }

  if (pipelines.status === 'INCOMPLETE') lines.push('3. Pipeline idempotency keys: INCOMPLETE (required schema is unavailable)')
  else {
    lines.push(`3. Pipeline idempotency keys: ${pipelines.conclusion}; pipelines=${pipelines.count}`)
    for (const pipeline of pipelines.pipelines) lines.push(`   pipeline id=${pipeline.id}; field count=${pipeline.fieldCount}`)
    if (pipelines.count > 0) lines.push('   The database cannot prove whether a key field is a calendar date; manual confirmation is required.')
  }

  if (stockPreparation.status === 'INCOMPLETE') lines.push('4. Stock-preparation create-time mapping: INCOMPLETE (configuration or required schema is unavailable)')
  else {
    lines.push(`4. Stock-preparation create-time mapping: ${stockPreparation.conclusion}; action=${stockPreparation.actionStatus}; mapping=${stockPreparation.mappingStatus}; bindings=${stockPreparation.bindingCount}`)
    lines.push(`   Binding source types: PostgreSQL/MySQL=${stockPreparation.bindingCounts.postgresqlMysql}; SQL Server=${stockPreparation.bindingCounts.sqlserver}; other=${stockPreparation.bindingCounts.other}; unresolved=${stockPreparation.bindingCounts.unresolved}`)
    if (stockPreparation.defaultSource.status === 'RESOLVED') lines.push(`   Default source type: ${stockPreparation.defaultSource.sourceType}`)
    for (const binding of stockPreparation.bindings) lines.push(`   binding id=${binding.id}; source type=${binding.sourceType}`)
    if (stockPreparation.conclusion === 'MANUAL_CONFIRMATION_REQUIRED') {
      lines.push('   The database cannot prove whether the mapped field is a calendar date; manual confirmation is required.')
    }
  }

  if (errorConnections.status === 'INCOMPLETE') lines.push('5. Error connections: INCOMPLETE (required schema is unavailable)')
  else {
    lines.push(`5. Error connections: ${errorConnections.conclusion}; count=${errorConnections.count}`)
    for (const id of errorConnections.ids) lines.push(`   connection id=${id}; status=error`)
    if (errorConnections.count > 0) lines.push('   After #7396, archiving reads these sources; set sources intended to be disabled to inactive.')
  }

  if (inactiveSources.status === 'INCOMPLETE') lines.push('6. Inactive sources in use: INCOMPLETE (required schema is unavailable)')
  else {
    lines.push(`6. Inactive sources in use: ${inactiveSources.conclusion}; count=${inactiveSources.count}`)
    for (const source of inactiveSources.sources) lines.push(`   source id=${source.id}; status=inactive; used by=${source.usedBy.join(',')}`)
    if (inactiveSources.count > 0) {
      lines.push('   After #7374 and #7396, an approved read of an inactive source is refused, in the stock-preparation source runs too. What stock preparation pulls from one it is bound to is not archived. Set the sources still needed to active.')
    }
    if (inactiveSources.sources.some(source => source.usedBy.includes('UNKNOWN'))) {
      lines.push(`   The stock-preparation settings are missing here, cannot be read, or name no source. Compare the ids marked UNKNOWN with source.externalSystemId in the backend's ${STOCK_PREP_ACTIONS_ENV} (or ${LEGACY_TABLE_ACTIONS_ENV}); without either, stock preparation does not use them.`)
    }
  }

  if (report.incompleteItems.length > 0) lines.push(`Incomplete items: ${report.incompleteItems.join(',')}`)
  if (report.manualItems.length > 0) lines.push(`Items needing review: ${report.manualItems.join(',')}`)
  return `${lines.join('\n')}\n`
}

function parseArgs(argv) {
  const options = { json: false, help: false }
  for (const argument of argv) {
    if (argument === '--json') options.json = true
    else if (argument === '--help' || argument === '-h') options.help = true
    else throw new Error('PRECHECK_ARGUMENT_INVALID')
  }
  return options
}

function printHelp() {
  process.stdout.write([
    'Usage: DATABASE_URL=postgres://… node scripts/ops/data-source-upgrade-precheck.mjs [--json]',
    'Run with the same environment as the backend process. The check uses one READ ONLY transaction and rolls back.',
    'Exit codes: 0=no action; 1=manual confirmation required; 2=check incomplete.',
    '',
  ].join('\n'))
}

/** As the backend's connection-config.ts. */
function databaseSsl(env) {
  if (env.NODE_ENV !== 'production' || ['false', '0', 'off', 'no'].includes((env.DB_SSL || '').trim().toLowerCase())) return false
  return { rejectUnauthorized: env.DB_SSL_REJECT_UNAUTHORIZED !== 'false', ca: env.DB_SSL_CA, cert: env.DB_SSL_CERT, key: env.DB_SSL_KEY }
}

async function createPgExecutor(databaseUrl, env) {
  // The repository root has no pg of its own.
  const { Client } = createRequire(new URL('../../packages/core-backend/package.json', import.meta.url))('pg')
  const client = new Client({ connectionString: databaseUrl, ssl: databaseSsl(env), connectionTimeoutMillis: 30_000, statement_timeout: 30_000 })
  // A dropped connection also rejects the query in flight or the next one. Unheard, this event would end the process
  // with exit code 1, which means "confirm by hand".
  client.on('error', () => {})
  await client.connect()
  return { exec: (sql, params) => client.query(sql, params), close: () => client.end() }
}

function sqlState(error) {
  return typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : 'UNKNOWN'
}

function writeFailure(json, error) {
  if (json) {
    process.stderr.write(`${JSON.stringify({ status: 'INCOMPLETE', reason: 'PRECHECK_FAILED', sqlstate: sqlState(error) })}\n`)
  } else {
    process.stderr.write(`PRECHECK_FAILED SQLSTATE=${sqlState(error)}\n`)
  }
}

async function main(argv = process.argv.slice(2), env = process.env, { executorFactory = createPgExecutor } = {}) {
  let options
  try {
    options = parseArgs(argv)
  } catch {
    process.stderr.write('PRECHECK_ARGUMENT_INVALID\n')
    return 2
  }
  if (options.help) {
    printHelp()
    return 0
  }
  if (env.SECRET_PROVIDER === 'file' && env.SECRET_FILE_PATH) {
    // The backend takes its database from that file; DATABASE_URL here may be another one.
    process.stderr.write('PRECHECK_DATABASE_URL_IN_SECRET_FILE: set SECRET_PROVIDER=env and DATABASE_URL to the backend\'s database\n')
    return 2
  }
  if (typeof env.DATABASE_URL !== 'string' || !env.DATABASE_URL.trim()) {
    process.stderr.write('PRECHECK_DATABASE_URL_REQUIRED\n')
    return 2
  }

  let executor = null
  let failure = null
  let report = null
  try {
    executor = await executorFactory(env.DATABASE_URL, env)
    await runTransaction(executor.exec, BEGIN_READ_ONLY)
    try {
      report = await buildReport({ exec: executor.exec, env })
    } finally {
      await runTransaction(executor.exec, ROLLBACK)
    }
  } catch (error) {
    failure = error
  }
  if (executor) {
    try {
      await executor.close()
    } catch (error) {
      if (!failure) failure = error
    }
  }
  if (failure) {
    writeFailure(options.json, failure)
    return 2
  }

  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  else process.stdout.write(renderHumanSummary(report))
  return report.exitCode
}

/** Through a symbolic link argv keeps the link while import.meta.url has the target. */
function isEntryPoint() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  main().then(code => {
    process.exitCode = code
  }, () => {
    process.stderr.write('PRECHECK_FAILED SQLSTATE=UNKNOWN\n')
    process.exitCode = 2
  })
}

export {
  QUERY_ALLOWLIST,
  BEGIN_READ_ONLY,
  ROLLBACK,
  assertReadOnlyAllowlist,
  runQuery,
  runTransaction,
  inspectProcessTimezone,
  readStockPreparationConfig,
  probeSchema,
  databaseSsl,
  buildReport,
  renderHumanSummary,
  parseArgs,
  main,
}
