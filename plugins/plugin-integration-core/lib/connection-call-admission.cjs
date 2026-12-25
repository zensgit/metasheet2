'use strict'

// iPaaS S1-b (ADR adr-ipaas-steps-s1-s4-20261116.md §3.2, §3.3, §4.1, §4.6): which approved configured reads
// an automation may call, and whether what came back is the whole answer. Pure: no store, no network, no clock.

const { normalizeReadSourceProbeContract } = require('./read-source-probe-contract.cjs')
const { resolveReadPrincipal } = require('./connection-read-principal.cjs')

/**
 * The one row cap an automation read may ask for, and the only value the governed entry accepts as `rowCap`.
 * It equals the row limit of the only row-set consumer of this line. A read that fills it is refused, so a
 * step publishes at most one row less.
 */
const CONFIGURED_READ_AUTOMATION_ROW_CAP = 100

/** Closed. Adding a kind takes a transport review (ADR §3.2); the row plane is fixed per kind, never chosen. */
const ADMITTED_KINDS = Object.freeze({
  'data-source:sql-readonly': Object.freeze({ rowSource: 'adapter_records', pages: false, ownerBound: true }),
})
/** The modes whose data plane is one `primary` container. */
const ADMITTED_MODES = Object.freeze(['list_page', 'single_record'])
const COLUMN_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const RESERVED_COLUMN_NAMES = new Set(['__proto__', 'prototype', 'constructor'])

function isCallConnectionEnabled(env = process.env) {
  return env.INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED === 'true'
}

function isAdmittedKind(kind) {
  return Object.prototype.hasOwnProperty.call(ADMITTED_KINDS, kind)
}

function admittedColumns(fieldMap) {
  const columns = Array.isArray(fieldMap) ? fieldMap.map((entry) => entry && entry.target) : []
  const usable = columns.length > 0
    && new Set(columns).size === columns.length
    && columns.every((name) => typeof name === 'string' && COLUMN_NAME.test(name) && !RESERVED_COLUMN_NAMES.has(name))
  return usable ? columns : null
}

/**
 * `row` is the approved config row, `system` the credential-free public row and `systemConfig` its stored config,
 * which carries the server-stamped owner of its connection. The order is the ADR's; a missing system, another kind and another owner share one
 * reason on purpose, because the host tells a non-owner only "not found".
 */
function admitConfiguredRead({ row, system, systemConfig, principalId, pageIndex, grant }) {
  const refuse = (reason) => ({ ok: false, reason })
  const { config } = row
  if (!system || system.kind !== config.requiredKind) return refuse('system_unavailable')
  if (!isAdmittedKind(system.kind)) return refuse('kind_not_admitted')
  const kind = ADMITTED_KINDS[system.kind]
  if (system.status === 'inactive') return refuse('system_inactive')
  if (!ADMITTED_MODES.includes(config.mode)) return refuse('mode_not_admitted')
  // A SQL list saved in the older path-carrying shape asks for its key but never filters by it.
  if (kind.ownerBound && config.mode === 'list_page' && config.readPath !== undefined && config.keyField) {
    return refuse('mode_not_admitted')
  }
  if (pageIndex !== undefined && (config.mode !== 'list_page' || (!kind.pages && pageIndex !== 1))) return refuse('page_not_admitted')
  const columns = admittedColumns(config.fieldMap)
  if (!columns) return refuse('columns_not_admitted')
  const { lookupProjection, schema } = systemConfig || {}
  // A projection replaces the approved read with a join of its own, capped below what this caller asks for.
  if (lookupProjection !== undefined && lookupProjection !== null) return refuse('system_overrides_request')
  // A schema on the connection is put in front of a bare table name, so editing the connection would move the read.
  if (config.readPath === undefined && !config.object.includes('.') && typeof schema === 'string' && schema.trim()) {
    return refuse('system_overrides_request')
  }
  const principal = resolveReadPrincipal({ kind: system.kind, systemConfig, requesterId: principalId, grant })
  if (!principal.ok) return principal
  // A share lends the owner's database account, so only the owner decides which tables it opens.
  if (principal.grantId && row.updatedBy !== principal.principalId) return refuse('operation_not_shared')
  return {
    ok: true,
    ...(principal.grantId ? { share: { grantId: principal.grantId, ownerId: principal.principalId } } : {}),
    systemId: row.systemId,
    requiredKind: config.requiredKind,
    workspaceId: row.workspaceId ?? null,
    contentKey: row.contentKey,
    mode: config.mode,
    rowSource: kind.rowSource,
    requiredNamedInputs: [...normalizeReadSourceProbeContract({ config }).requiredNamedInputs],
    columns,
  }
}

/** null when the page is the whole answer, else the first ADR §4.6 signal that says it is not. */
function incompleteReason(evidence, page) {
  if (evidence.capReached === true) return 'row_cap_reached'
  if (!page || page.done !== true || page.nextCursor) return 'source_incomplete'
  const rows = page.adapterRecordCount
  if (page.effectiveLimit !== null && rows >= page.effectiveLimit) return 'source_incomplete'
  if (page.sourceTotalCount !== null && page.sourceTotalCount > rows) return 'source_incomplete'
  return null
}

module.exports = {
  CONFIGURED_READ_AUTOMATION_ROW_CAP,
  admitConfiguredRead,
  incompleteReason,
  isAdmittedKind,
  isCallConnectionEnabled,
}
