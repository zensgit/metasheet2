'use strict'

// ---------------------------------------------------------------------------
// DB helper — plugin-integration-core
//
// Security model (revised after PR #0 review):
//
//   This module does NOT accept raw SQL. A previous draft scanned user SQL
//   with regex to enforce an `integration_*` table prefix; that approach was
//   trivially bypassed by quoted identifiers (`FROM "users"`) and other
//   well-known SQL syntax variants, so it was removed.
//
//   The surface is now a narrow, structured CRUD builder: table and column
//   names pass through a strict identifier whitelist before any SQL is
//   constructed, and every generated statement is parameterized. There is no
//   escape hatch. If a future feature needs raw SQL, it must either (a) live
//   in the kernel with its own access control, or (b) be added here as a
//   new validated method.
//
//   Defence in depth: this is in addition to the `database.read` /
//   `database.write` plugin permissions; those gate the capability, this
//   narrows the scope inside that capability.
// ---------------------------------------------------------------------------

const ALLOWED_PREFIX = 'integration_'
const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const MAX_KEPT_HOLD_IDS = 50 // One page of refresh holds. Pinned to HOLD_PAGE_LIMIT_MAX by the audit-store suite.
const MAX_OPEN_HOLD_IDS = 5000 // One project's governance read. Pinned to READ_CEILINGS.hold by the same suite.

// Transaction isolation levels a caller may PIN on a transaction handle
// (`setTransactionIsolationLevel`), each mapped to the ONE fixed statement it renders. The level
// is a lookup key, never interpolated: anything outside this table is refused before any SQL is
// built. READ UNCOMMITTED is deliberately absent (PostgreSQL runs it as READ COMMITTED, so naming
// it would only mislead a reader).
const TRANSACTION_ISOLATION_STATEMENTS = Object.freeze({
  'read committed': 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED',
  'repeatable read': 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ',
  serializable: 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
})

// The ONE statement `setLocalLockTimeout` renders (handle-only, see below). `SET LOCAL lock_timeout = $1`
// is not valid SQL (SET takes no bind parameter), so the value rides as the one parameter of set_config
// with is_local = true — the same form packages/core-backend/src/attendance/w4c0-identity.ts uses.
const LOCAL_LOCK_TIMEOUT_STATEMENT = "SELECT set_config('lock_timeout', $1, true)"
// Bounds for the ONE parameter: a positive integer number of milliseconds, never above the host pool's
// statement_timeout (30 s, DB_STATEMENT_TIMEOUT) — a lock wait longer than that is the statement timeout
// anyway, and a caller naming one has the wrong tool.
const LOCAL_LOCK_TIMEOUT_MAX_MS = 30_000

class ScopeViolationError extends Error {
  constructor(message, { table, column } = {}) {
    super(message)
    this.name = 'ScopeViolationError'
    this.table = table
    this.column = column
  }
}

function isAllowedTable(name) {
  return (
    typeof name === 'string' &&
    name.startsWith(ALLOWED_PREFIX) &&
    name.length > ALLOWED_PREFIX.length &&
    IDENT_RE.test(name)
  )
}

function assertTable(name) {
  if (!isAllowedTable(name)) {
    throw new ScopeViolationError(
      `plugin-integration-core: table "${name}" is outside the "${ALLOWED_PREFIX}" scope`,
      { table: name },
    )
  }
  return name
}

function assertColumn(name) {
  if (typeof name !== 'string' || !IDENT_RE.test(name)) {
    throw new ScopeViolationError(
      `plugin-integration-core: invalid column identifier "${name}"`,
      { column: name },
    )
  }
  return name
}

function quoteIdent(name) {
  // Identifier has already passed the whitelist; surround with double quotes
  // so Postgres treats it as a plain identifier (also defends against any
  // future reserved-word collision).
  return `"${name}"`
}

// selectUnmatched keyset: the fixed UTC microsecond text its to_char renders (and the only `after.at` it accepts).
const KEYSET_KEYS = Object.freeze(['at', 'id', 'after'])
const KEYSET_AT_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z$/
function isKeysetAt(value) {
  if (typeof value !== 'string' || !KEYSET_AT_RE.test(value)) return false
  const instant = new Date(`${value.slice(0, 23)}Z`)
  // A real calendar instant (no 02-30): the millisecond prefix must survive a round trip unchanged.
  return Number.isFinite(instant.getTime()) && instant.toISOString().slice(0, 23) === value.slice(0, 23)
}

function isPlainObject(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && !Array.isArray(value)
    && !(value instanceof Date)
    && !(typeof Buffer !== 'undefined' && Buffer.isBuffer(value))
  )
}

function prepareParamValue(value) {
  // node-postgres treats JavaScript arrays as PostgreSQL array literals. That
  // breaks JSONB columns such as integration_pipelines.idempotency_key_fields
  // with 22P02 "invalid input syntax for type json". The integration_* schema
  // stores structured values as JSONB, so send arrays/plain objects as JSON
  // text and let PostgreSQL cast them to JSONB.
  if (Array.isArray(value) || isPlainObject(value)) return JSON.stringify(value)
  return value
}

function transactionIsolationStatement(level) {
  const statement = typeof level === 'string' && Object.prototype.hasOwnProperty.call(TRANSACTION_ISOLATION_STATEMENTS, level)
    ? TRANSACTION_ISOLATION_STATEMENTS[level]
    : null
  if (!statement) {
    throw new ScopeViolationError(
      'plugin-integration-core: transaction isolation level is not one of the whitelisted levels',
      {},
    )
  }
  return statement
}

function buildWhereClause(where, startParamIndex) {
  if (where === undefined || where === null) {
    return { sql: '', params: [], nextIndex: startParamIndex }
  }
  if (typeof where !== 'object' || Array.isArray(where)) {
    throw new ScopeViolationError('plugin-integration-core: where clause must be an object', {})
  }
  const parts = []
  const params = []
  let idx = startParamIndex
  for (const rawCol of Object.keys(where)) {
    const col = assertColumn(rawCol)
    const val = where[rawCol]
    if (val === null || val === undefined) {
      parts.push(`${quoteIdent(col)} IS NULL`)
      continue
    }
    parts.push(`${quoteIdent(col)} = $${idx}`)
    params.push(prepareParamValue(val))
    idx += 1
  }
  return {
    sql: parts.length > 0 ? ` WHERE ${parts.join(' AND ')}` : '',
    params,
    nextIndex: idx,
  }
}

function buildRangeClause(range, startParamIndex) {
  if (range === undefined || range === null) {
    return { sql: '', params: [], nextIndex: startParamIndex }
  }
  if (typeof range !== 'object' || Array.isArray(range)) {
    throw new ScopeViolationError('plugin-integration-core: range clause must be an object', {})
  }
  const parts = []
  const params = []
  let idx = startParamIndex
  for (const rawCol of Object.keys(range)) {
    const col = assertColumn(rawCol)
    const spec = range[rawCol]
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new ScopeViolationError('plugin-integration-core: range bound must be an object', { column: rawCol })
    }
    for (const key of Object.keys(spec)) {
      if (key !== 'gte' && key !== 'lte') {
        throw new ScopeViolationError('plugin-integration-core: range only supports gte/lte bounds', { column: rawCol })
      }
    }
    if (spec.gte !== undefined && spec.gte !== null) {
      parts.push(`${quoteIdent(col)} >= $${idx}`)
      params.push(prepareParamValue(spec.gte))
      idx += 1
    }
    if (spec.lte !== undefined && spec.lte !== null) {
      parts.push(`${quoteIdent(col)} <= $${idx}`)
      params.push(prepareParamValue(spec.lte))
      idx += 1
    }
  }
  return {
    sql: parts.join(' AND '),
    params,
    nextIndex: idx,
  }
}

/**
 * Build a scoped DB helper on top of `context.api.database`.
 * The returned object never exposes `rawQuery`. Every method validates table
 * and column identifiers before building SQL.
 */
function createDb({ database, logger } = {}) {
  if (!database || typeof database.query !== 'function') {
    throw new Error('createDb: context.api.database is required')
  }

  async function select(table, { where, range, orderBy, limit = 1000, offset = 0, sinceLastProjectDelete } = {}) {
    const tableIdent = quoteIdent(assertTable(table))
    const whereClause = buildWhereClause(where, 1)
    const rangeClause = buildRangeClause(range, whereClause.nextIndex)
    const filters = []
    if (whereClause.sql) filters.push(whereClause.sql.slice(' WHERE '.length))
    if (rangeClause.sql) filters.push(rangeClause.sql)
    if (sinceLastProjectDelete === true) {
      if (table !== 'integration_stock_prep_audit') {
        throw new ScopeViolationError('plugin-integration-core: project deletion history requires the stock-prep audit table', {})
      }
      // The two current-project export readers want deliveries. Refusals and
      // reconciliation downloads must not consume their bounded history window.
      // Full audit reads (no project deletion cutoff) retain every mode.
      if (where?.action === 'prep_line_export') {
        filters.push("mode IS DISTINCT FROM 'export_refused' AND mode IS DISTINCT FROM 'bom_reconciliation'")
      }
      // A later committed delete excludes this row even on shared sheets without a registration.
      // Compare database timestamps before paging. JS Date loses microseconds, and ties are ambiguous.
      filters.push(`NOT EXISTS (SELECT 1 FROM ${tableIdent} d
        WHERE d.tenant_id = ${tableIdent}.tenant_id AND d.project_id = ${tableIdent}.project_id
          AND d.action = 'project_delete' AND d.mode = 'confirmed'
          AND d.created_at > ${tableIdent}.created_at)`)
    }
    const filterSql = filters.length > 0 ? ` WHERE ${filters.join(' AND ')}` : ''
    let orderSql = ''
    if (orderBy) {
      const [col, dir] = Array.isArray(orderBy) ? orderBy : [orderBy, 'ASC']
      orderSql = ` ORDER BY ${quoteIdent(assertColumn(col))} ${dir === 'DESC' ? 'DESC' : 'ASC'}`
    }
    const lim = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 10000) : 1000
    const off = Number.isInteger(offset) && offset >= 0 ? offset : 0
    const sql = `SELECT * FROM ${tableIdent}${filterSql}${orderSql} LIMIT ${lim} OFFSET ${off}`
    return database.query(sql, whereClause.params.concat(rangeClause.params))
  }

  /**
   * `select` whose filter also carries IS NOT NULL columns and ONE anti-join, evaluated BEFORE ORDER BY / LIMIT /
   * OFFSET, so rows the caller would only discard never take a slot of a bounded page:
   *
   *   SELECT * FROM "<table>" WHERE <where> AND "<c>" IS NOT NULL …
   *     AND NOT EXISTS (SELECT 1 FROM "<other>" WHERE "<other>"."<innerCol>" = "<table>"."<outerCol>" AND …)
   *     ORDER BY "<col>" ASC|DESC LIMIT n OFFSET m
   *
   * `unmatched` = { table: <other integration_* table, not `table` itself>, on: { <innerCol>: <outerCol>, … } }
   * (1..4 column pairs). First caller: the YiDa issue-confirm recovery scan (yida-issue-confirm-writeback-ports.mjs),
   * which must not count already-traced or unbound ledger rows against its batch.
   *
   * Added under the module header's extension clause ("added here as a new validated method"): both tables pass
   * assertTable, every column (where, notNull, both sides of every pair, orderBy) passes assertColumn, every value is
   * a parameter (the anti-join and IS NOT NULL carry none). Both sides of a pair are table-qualified, so a column
   * name present in both tables can never bind to the wrong one. Root surface only (not on the transaction handle).
   *
   * `keyset` (optional) = { at: <timestamptz column>, id: <tie-break column>, after?: { at, id } } turns the page into a
   * keyset page: ORDER BY "<at>" ASC, "<id>" ASC (orderBy and a non-zero offset are refused with it), every row carries
   * `keyset_at` -- the EXACT database value of "<at>" as fixed UTC text with microseconds,
   * to_char("<at>" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), never a JS Date (which keeps milliseconds
   * only) -- and, with `after`, the filter also holds ("<at>", "<id>") > ($n::timestamptz, $m): a row comparison, so
   * rows of an equal timestamp are ordered and resumed by the id, neither repeated nor skipped. after.at must be that
   * same fixed text (ISO 8601 with "Z", read the same under every DateStyle / TimeZone); both values are parameters.
   */
  async function selectUnmatched(table, { where, notNull, unmatched, orderBy, limit = 1000, offset = 0, keyset } = {}) {
    const tableIdent = quoteIdent(assertTable(table))
    if (!isPlainObject(unmatched)) {
      throw new ScopeViolationError('plugin-integration-core: selectUnmatched needs an unmatched { table, on } clause', { table })
    }
    const otherIdent = quoteIdent(assertTable(unmatched.table))
    if (unmatched.table === table) {
      throw new ScopeViolationError('plugin-integration-core: selectUnmatched cannot anti-join a table with itself', { table })
    }
    const pairs = isPlainObject(unmatched.on) ? Object.keys(unmatched.on) : []
    if (pairs.length < 1 || pairs.length > 4) {
      throw new ScopeViolationError('plugin-integration-core: selectUnmatched needs 1..4 join column pairs', { table })
    }
    const joinSql = pairs.map((innerCol) => {
      const outerCol = unmatched.on[innerCol]
      return `${otherIdent}.${quoteIdent(assertColumn(innerCol))} = ${tableIdent}.${quoteIdent(assertColumn(outerCol))}`
    }).join(' AND ')
    if (notNull !== undefined && !Array.isArray(notNull)) {
      throw new ScopeViolationError('plugin-integration-core: selectUnmatched notNull must be an array of columns', { table })
    }
    const notNullSql = (notNull || []).map((col) => `${quoteIdent(assertColumn(col))} IS NOT NULL`)
    const whereClause = buildWhereClause(where, 1)
    const filters = []
    if (whereClause.sql) filters.push(whereClause.sql.slice(' WHERE '.length))
    filters.push(...notNullSql)
    filters.push(`NOT EXISTS (SELECT 1 FROM ${otherIdent} WHERE ${joinSql})`)
    const params = [...whereClause.params]
    let selectSql = '*'
    let orderSql = ''
    if (keyset !== undefined) {
      if (!isPlainObject(keyset) || Object.keys(keyset).some((key) => !KEYSET_KEYS.includes(key))) {
        throw new ScopeViolationError('plugin-integration-core: selectUnmatched keyset must be { at, id, after? }', { table })
      }
      if (orderBy !== undefined || offset !== 0) {
        throw new ScopeViolationError('plugin-integration-core: selectUnmatched keyset orders by itself (no orderBy, no offset)', { table })
      }
      const atIdent = `${tableIdent}.${quoteIdent(assertColumn(keyset.at))}`
      const idIdent = `${tableIdent}.${quoteIdent(assertColumn(keyset.id))}`
      if (keyset.at === keyset.id) {
        throw new ScopeViolationError('plugin-integration-core: selectUnmatched keyset needs two distinct columns', { table })
      }
      if (keyset.after !== undefined) {
        const after = keyset.after
        if (!isPlainObject(after) || Object.keys(after).length !== 2 || !isKeysetAt(after.at)
          || typeof after.id !== 'string' || after.id.length < 1 || after.id.length > 512 || after.id.includes('\u0000')) {
          throw new ScopeViolationError('plugin-integration-core: selectUnmatched keyset.after must be { at, id } of the fixed shape', { table })
        }
        params.push(after.at, after.id)
        filters.push(`(${atIdent}, ${idIdent}) > ($${params.length - 1}::timestamptz, $${params.length})`)
      }
      selectSql = `*, to_char(${atIdent} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "keyset_at"`
      orderSql = ` ORDER BY ${atIdent} ASC, ${idIdent} ASC`
    } else if (orderBy) {
      const [col, dir] = Array.isArray(orderBy) ? orderBy : [orderBy, 'ASC']
      orderSql = ` ORDER BY ${quoteIdent(assertColumn(col))} ${dir === 'DESC' ? 'DESC' : 'ASC'}`
    }
    const lim = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 10000) : 1000
    const off = Number.isInteger(offset) && offset >= 0 ? offset : 0
    const sql = `SELECT ${selectSql} FROM ${tableIdent} WHERE ${filters.join(' AND ')}${orderSql} LIMIT ${lim} OFFSET ${off}`
    return database.query(sql, params)
  }

  function inventoryScope(...values) {
    if (!values.every(value => typeof value === 'string' && value.trim())) {
      throw new ScopeViolationError('plugin-integration-core: missing inventory scope')
    }
    return values
  }

  // Two matches are enough to refuse an ambiguous source. Keep the binding fields in
  // their JSON types for comparison with the adapter after authorization.
  async function selectInventorySources(tenantId, { forShare = false } = {}) {
    const result = await database.query(
      `SELECT id, tenant_id AS "tenantId", workspace_id AS "workspaceId", created_at AS "createdAt",
              kind, role, status, jsonb_build_object(
                'server', config->'server', 'port', config->'port', 'database', config->'database',
                'objects', jsonb_build_object('inventory', jsonb_build_object(
                  'table', config #> '{objects,inventory,table}', 'ledger', config #> '{objects,inventory,ledger}',
                  'detailMode', config #> '{objects,inventory,detailMode}'
                ))) AS config
       FROM integration_external_systems
       WHERE tenant_id = $1 AND status = 'active' AND role = 'source' AND kind = 'erp:k3-wise-sqlserver'
         AND config #> '{objects,inventory}' <> 'null'::jsonb
       LIMIT 2${forShare === true ? ' FOR SHARE' : ''}`,
      inventoryScope(tenantId),
    )
    const rows = Array.isArray(result) ? result : result?.rows
    if (!Array.isArray(rows)) throw new Error('inventory_source_lookup_failed')
    return rows
  }

  // The fixed-width lease epoch in i1 ids orders captures independently of process clocks.
  async function inventorySnapshotHead(tenantId, ledger) {
    const result = await database.query(
      `SELECT id, tenant_id, ledger, complete, data_as_of, started_at, finished_at,
              inventory->0->>'erpMaterialCode' AS first_material_code, jsonb_array_length(inventory) AS row_count
       FROM integration_stock_prep_inventory_snapshot
       WHERE tenant_id = $1 AND ledger = $2 AND id LIKE 'i1:%'
       ORDER BY id COLLATE "C" DESC LIMIT 1`,
      inventoryScope(tenantId, ledger),
    )
    const rows = Array.isArray(result) ? result : result?.rows
    if (!Array.isArray(rows)) throw new Error('inventory_snapshot_read_failed')
    return rows[0] ?? null
  }

  // Root-only projection over the existing audit columns (066). Keep the two fixed predicates
  // literal so PostgreSQL can use the partial index even with a generic plan. The only variable
  // SQL is the number of placeholders. DISTINCT bounds the result even after repeated keeps.
  async function selectKeptHoldSubjects({ tenantId, holdIds } = {}) {
    if (typeof tenantId !== 'string' || !tenantId.trim() || !Array.isArray(holdIds)
      || holdIds.length < 1 || holdIds.length > MAX_KEPT_HOLD_IDS) {
      throw new ScopeViolationError('plugin-integration-core: a tenant and one non-empty page of hold ids are required')
    }
    const params = [tenantId]
    const placeholders = []
    for (const id of holdIds) {
      if (typeof id !== 'string' || !id.trim() || id.length > 80) {
        throw new ScopeViolationError('plugin-integration-core: invalid hold id')
      }
      params.push(id)
      placeholders.push(`$${params.length}`)
    }
    return database.query(
      `SELECT DISTINCT "subject_id" FROM "integration_stock_prep_audit"
       WHERE "tenant_id" = $1 AND "action" = 'exception_resolve' AND "mode" = 'continuation_hold_kept'
       AND "subject_id" IN (${placeholders.join(', ')})`,
      params,
    )
  }

  // Both root-only projections verify the entire authorized set in their own statement
  // snapshot. The two HAVING conditions also reject a same-size substitution. EXISTS
  // marks each hold only once even if several people kept it.
  function keptOpenHoldScope(input) {
    const { tenantId, sheetId, projectNo, holdIds } = input || {}
    if (![tenantId, sheetId, projectNo].every(value => typeof value === 'string' && value.trim())
      || !Array.isArray(holdIds) || holdIds.length > MAX_OPEN_HOLD_IDS) {
      throw new ScopeViolationError('plugin-integration-core: project scope and a bounded hold set are required')
    }
    const params = [tenantId, sheetId, projectNo, holdIds.length]
    const ids = new Set()
    const placeholders = []
    for (const id of holdIds) {
      if (typeof id !== 'string' || !id.trim() || id.length > 80 || ids.has(id)) {
        throw new ScopeViolationError('plugin-integration-core: invalid open hold set')
      }
      ids.add(id)
      params.push(id)
      placeholders.push(`$${params.length}`)
    }
    const inSet = placeholders.length ? `h."id" IN (${placeholders.join(', ')})` : 'FALSE'
    const kept = `EXISTS (
        SELECT 1 FROM "integration_stock_prep_audit" a
        WHERE a."tenant_id" = $1 AND a."subject_id" = h."id"
          AND a."action" = 'exception_resolve' AND a."mode" = 'continuation_hold_kept'
      )`
    const from = `FROM "integration_stock_prep_refresh_hold" h
      WHERE h."tenant_id" = $1 AND h."sheet_id" = $2 AND h."project_no" = $3 AND h."status" = 'open'`
    const having = `HAVING COUNT(*) = $4 AND COUNT(DISTINCT h."id") FILTER (WHERE ${inSet}) = $4`
    return { params, ids, kept, from, having }
  }

  // One authorized page only. A reconciliation opens and supersedes at one clock
  // instant. Establish a unique predecessor before checking archive membership
  // under the current registration and the old item's keep audit.
  // A protected reopening has no dispatch membership. For this hint only, trace
  // its exact invalidation back to the confirmed holds and their archived intake.
  // The two single-item digests mirror holdSetFingerprintOf and selected-runtime-source.
  // The pair proof covers consecutive intakes only. An intervening batch would
  // need its own verification before we could trace the retained sibling through it.
  async function listReviewAfterDeferralIds(input) {
    const { registrationId, holdIds } = input || {}
    if (typeof registrationId !== 'string' || !registrationId.trim() || registrationId.length > 80 || !Array.isArray(holdIds)
      || !holdIds.length || holdIds.length > MAX_KEPT_HOLD_IDS) throw new ScopeViolationError('expected a registered hold page')
    const { params, ids } = keptOpenHoldScope(input)
    params[3] = registrationId
    const placeholders = holdIds.map((_, i) => `$${i + 5}`).join(', ')
    const sql = `WITH predecessors AS (
      SELECT h.id AS current_id, s.id AS state_id, h.opened_at AS transition_at, min(p.id) AS prior_id,
        min(p.opened_at) AS prior_opened_at, min(GREATEST(t.created_at, t.restored_at)) AS registered_at,
        s.last_computation_source_content_digest AS current_digest, s.write_scope_key
      FROM integration_stock_prep_refresh_hold h
      JOIN integration_stock_prep_project_target t ON t.id = $4 AND t.status = 'active'
        AND t.tenant_id = h.tenant_id AND t.sheet_id = h.sheet_id AND t.project_no = h.project_no
      JOIN integration_stock_prep_refresh_state s
        ON s.tenant_id = h.tenant_id AND s.sheet_id = h.sheet_id AND s.project_no = h.project_no
        AND s.write_scope_key = h.write_scope_key
      JOIN integration_stock_prep_refresh_hold p ON p.tenant_id = h.tenant_id
        AND p.sheet_id = h.sheet_id AND p.project_no = h.project_no AND p.write_scope_key = h.write_scope_key
        AND p.kind = h.kind AND p.status = 'superseded' AND p.resolution = 'superseded_by_computation'
        AND p.resolved_at = h.opened_at AND p.detail->'recordId' = h.detail->'recordId'
        AND p.detail->'key' = h.detail->'key'
      WHERE h.tenant_id = $1 AND h.sheet_id = $2 AND h.project_no = $3 AND h.id IN (${placeholders})
        AND h.kind = 'content_change' AND h.status = 'open'
        AND jsonb_typeof(h.detail->'recordId') = 'string' AND btrim(h.detail->>'recordId') <> ''
        AND jsonb_typeof(h.detail->'key') = 'string' AND btrim(h.detail->>'key') <> ''
        AND h.subject->'recordId' = h.detail->'recordId'
      GROUP BY h.id, s.id
      HAVING count(*) = 1 AND bool_and(p.opened_at >= GREATEST(t.created_at, t.restored_at) AND p.opened_at < h.opened_at
        AND p.subject->'recordId' = p.detail->'recordId' AND p.fingerprint <> h.fingerprint
        AND jsonb_typeof(p.detail->'fields') = 'object' AND jsonb_typeof(h.detail->'fields') = 'object'
        AND p.detail->'fields' <> h.detail->'fields')
    ), linked AS (
      SELECT x.*, ARRAY(
        SELECT c.id FROM integration_stock_prep_change_plan c
        WHERE c.tenant_id = $1 AND c.sheet_id = $2 AND c.project_no = $3
          AND c.write_scope_key = x.write_scope_key AND c.status = 'invalidated'
          AND c.invalidated_reason = 'protected_spec_change' AND c.invalidated_at = x.prior_opened_at
          AND c.record_count = 2 LIMIT 2
      ) AS pair_ids FROM predecessors x WHERE EXISTS (
      SELECT 1 FROM integration_stock_prep_selected_source_member m
      WHERE m.registration_id = $4 AND m.state_id = x.state_id AND m.hold_id = x.current_id
      ) AND EXISTS (
        SELECT 1 FROM integration_stock_prep_audit a WHERE a.tenant_id = $1 AND a.subject_id = x.prior_id
          AND a.action = 'exception_resolve' AND a.mode = 'continuation_hold_kept'
          AND a.created_at BETWEEN x.prior_opened_at AND x.transition_at
      )
    ) SELECT current_id, NULL::jsonb AS pair FROM linked x WHERE cardinality(x.pair_ids) = 0 AND (EXISTS (
      SELECT 1 FROM integration_stock_prep_selected_source_member m
      WHERE m.registration_id = $4 AND m.state_id = x.state_id AND m.hold_id = x.prior_id
    ) OR EXISTS (
      SELECT 1 FROM integration_stock_prep_refresh_hold p
      JOIN integration_stock_prep_change_plan c ON c.tenant_id = p.tenant_id AND c.sheet_id = p.sheet_id
        AND c.project_no = p.project_no AND c.write_scope_key = p.write_scope_key
        AND c.status = 'invalidated' AND c.invalidated_reason = 'protected_spec_change' AND c.invalidated_at = p.opened_at
        AND c.execution_id IS NULL AND c.written_at IS NULL AND c.continuation_ids = '[]'::jsonb
        AND c.record_count = 1 AND c.write_record_count = 1
        AND c.hold_set_fingerprint = encode(sha256(convert_to('stock-preparation/hold-set/v1', 'UTF8')
          || decode('00', 'hex') || convert_to(jsonb_build_array(p.fingerprint)::text, 'UTF8')), 'hex')
      JOIN integration_stock_prep_refresh_hold o ON o.id = c.hold_ids->>0 AND c.hold_ids = jsonb_build_array(o.id)
        AND o.tenant_id = p.tenant_id AND o.sheet_id = p.sheet_id AND o.project_no = p.project_no
        AND o.write_scope_key = p.write_scope_key AND o.kind = p.kind AND o.fingerprint = p.fingerprint
        AND o.status = 'resolved' AND o.resolution = 'change_plan_confirmed'
        AND o.opened_at >= x.registered_at AND o.resolved_at = c.confirmed_at AND o.resolved_by = c.confirmed_by
        AND o.subject->'recordId' = p.detail->'recordId' AND o.detail->'recordId' = p.detail->'recordId'
        AND o.detail->'key' = p.detail->'key' AND o.detail->'fields' = p.detail->'fields'
      JOIN integration_stock_prep_selected_source_member m ON m.registration_id = $4 AND m.state_id = x.state_id
        AND m.hold_id = o.id AND m.source_content_digest = c.source_content_digest
        AND m.occurrence_digest = encode(sha256(convert_to(c.hold_ids::text, 'UTF8')), 'hex')
      JOIN integration_stock_prep_selected_source src ON src.registration_id = m.registration_id AND src.state_id = m.state_id
        AND src.occurrence_digest = m.occurrence_digest AND src.source_content_digest = m.source_content_digest
        AND src.tenant_id = $1 AND src.sheet_id = $2 AND src.project_no = $3
      JOIN integration_stock_prep_selected_source_member n ON n.registration_id = $4 AND n.state_id = x.state_id
        AND n.hold_id = x.current_id AND n.source_content_digest = x.current_digest
      JOIN integration_stock_prep_selected_source cur ON cur.registration_id = n.registration_id AND cur.state_id = n.state_id
        AND cur.occurrence_digest = n.occurrence_digest AND cur.source_content_digest = n.source_content_digest
        AND cur.tenant_id = $1 AND cur.sheet_id = $2 AND cur.project_no = $3
        AND cur.source_binding = src.source_binding AND cur.source_version > src.source_version
      WHERE p.id = x.prior_id
        AND jsonb_typeof(p.detail->'fields'->'componentSpec') = 'object'
        AND ((p.detail->>'reason' = 'plm_system_refresh'
          AND p.detail->'fields' = jsonb_build_object('componentSpec', p.detail->'fields'->'componentSpec'))
         OR (p.detail->>'reason' = 'component_identity_conflict'
          AND jsonb_typeof(p.detail->'fields'->'componentName') = 'object'
          AND p.detail->'fields' = jsonb_build_object('componentName', p.detail->'fields'->'componentName',
            'componentSpec', p.detail->'fields'->'componentSpec')))
      HAVING count(*) = 1
    ))
    UNION ALL
    SELECT x.current_id, jsonb_build_object('priorId', x.prior_id, 'plan', to_jsonb(c), 'state', to_jsonb(s),
      'registry', to_jsonb(t), 'original', to_jsonb(src), 'current', to_jsonb(cur), 'holds', held.rows,
      'pointers', ARRAY(
        SELECT to_jsonb(m) FROM integration_stock_prep_selected_source_member m
        WHERE m.registration_id = $4 AND m.state_id = x.state_id
          AND (m.occurrence_digest IN (src.occurrence_digest, cur.occurrence_digest) OR m.hold_id = ANY(held.ids))
        LIMIT 5
      )) AS pair
    FROM linked x
    JOIN integration_stock_prep_refresh_state s ON s.id = x.state_id
    JOIN integration_stock_prep_project_target t ON t.id = $4
    JOIN integration_stock_prep_change_plan c ON cardinality(x.pair_ids) = 1 AND c.id = x.pair_ids[1]
      AND c.write_scope_key = s.write_scope_key AND c.write_record_count = 2
      AND c.status = 'invalidated' AND c.invalidated_reason = 'protected_spec_change'
      AND c.source_content_digest <> x.current_digest
    JOIN integration_stock_prep_selected_source_member m ON m.registration_id = $4 AND m.state_id = x.state_id
      AND m.hold_id = c.hold_ids->>0 AND m.source_content_digest = c.source_content_digest
    JOIN integration_stock_prep_selected_source src ON src.registration_id = $4 AND src.state_id = x.state_id
      AND src.source_content_digest = m.source_content_digest AND src.occurrence_digest = m.occurrence_digest
    JOIN integration_stock_prep_selected_source_member n ON n.registration_id = $4 AND n.state_id = x.state_id
      AND n.hold_id = x.current_id AND n.source_content_digest = x.current_digest
    JOIN integration_stock_prep_selected_source cur ON cur.registration_id = $4 AND cur.state_id = x.state_id
      AND cur.source_content_digest = n.source_content_digest AND cur.occurrence_digest = n.occurrence_digest
      AND cur.source_binding = src.source_binding AND cur.source_version = src.source_version + 1
    JOIN LATERAL (
      SELECT array_agg(o.id) AS ids, jsonb_agg(to_jsonb(o)) AS rows FROM (
        SELECT h.* FROM integration_stock_prep_refresh_hold h
        WHERE h.tenant_id = $1 AND h.sheet_id = $2 AND h.project_no = $3 AND h.write_scope_key = s.write_scope_key
          AND (c.hold_ids ? h.id::text OR h.opened_at = c.invalidated_at OR h.status = 'open')
        LIMIT 6
      ) o HAVING count(*) = 5
    ) held ON true
    WHERE NOT EXISTS (SELECT 1 FROM integration_stock_prep_refresh_execution e
      WHERE e.sheet_id = $2 AND e.project_no = $3 AND e.refresh_binding->>'changePlanId' = c.id)
      AND (SELECT count(*) FROM integration_stock_prep_audit a WHERE a.tenant_id = $1 AND a.subject_id = c.id
        AND a.action = 'exception_resolve' AND a.mode = 'change_plan_confirmed' AND a.actor = c.confirmed_by
        AND a.detail @> '{"operation":"change_plan_confirmed","holdCount":2,"recordCount":2,"continuationCount":0}'::jsonb) = 1
      AND (SELECT count(*) FROM integration_stock_prep_audit a WHERE a.tenant_id = $1 AND a.subject_id = c.id
        AND a.action = 'exception_resolve' AND a.mode = 'change_plan_invalidated' AND a.actor IS NULL
        AND a.detail @> '{"operation":"change_plan_invalidated","recordCount":2,"reason":"protected_spec_change"}'::jsonb
        AND a.detail->>'lane' = (SELECT p.opened_lane FROM integration_stock_prep_refresh_hold p WHERE p.id = x.prior_id)) = 1
      AND EXISTS (SELECT 1 FROM integration_stock_prep_audit a WHERE a.tenant_id = $1 AND a.subject_id = x.prior_id
        AND a.action = 'exception_resolve' AND a.mode = 'continuation_hold_kept' AND btrim(a.actor) <> ''
        AND a.detail @> '{"operation":"continuation_hold_kept","kind":"content_change"}'::jsonb
        AND a.created_at BETWEEN x.prior_opened_at AND x.transition_at)`
    try {
      const result = await database.query(sql, params)
      const rows = Array.isArray(result) ? result : result?.rows
      if (!Array.isArray(rows)) throw new Error()
      const matches = []
      for (const row of rows) {
        if (!isPlainObject(row) || Object.keys(row).length !== (Object.hasOwn(row, 'pair') ? 2 : 1)
          || !ids.delete(row.current_id)) throw new Error()
        // Only the verified current ID leaves this projection. The two immutable
        // receipts and every old/new hold came from the same statement snapshot.
        if (row.pair !== null && Object.hasOwn(row, 'pair')
          && !require('./stock-preparation-selected-runtime-source.cjs').verifiedDualSpecDeferral(input, row.current_id, row.pair)) continue
        matches.push(row.current_id)
      }
      return matches
    } catch {
      throw new Error('plugin-integration-core: invalid prior deferral projection')
    }
  }

  // The project summary stays aggregate-only. No id or private detail leaves SQL.
  async function countKeptOpenHolds(input) {
    const { params, ids, kept, from, having } = keptOpenHoldScope(input)
    const sql = `SELECT CAST(COUNT(*) FILTER (WHERE ${kept}) AS INTEGER) AS "kept_count"
      ${from}
      ${having}`
    let result
    try {
      result = await database.query(sql, params)
    } catch {
      throw new Error('plugin-integration-core: could not count kept open holds')
    }
    const rows = Array.isArray(result) ? result : result?.rows
    const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : null
    const keys = isPlainObject(row) ? Object.keys(row) : []
    const count = keys.length === 1 && keys[0] === 'kept_count' ? row.kept_count : null
    if (!Number.isSafeInteger(count) || count < 0 || count > ids.size) {
      throw new Error('plugin-integration-core: stale or invalid kept hold count')
    }
    return count
  }

  // The left join yields (0, NULL) for a verified set with no keeps, including [].
  // A changed set yields no rows. Check the count to reject truncated projections.
  async function listKeptOpenHoldIds(input) {
    const { params, ids, kept, from, having } = keptOpenHoldScope(input)
    const sql = `WITH open_holds AS (
        SELECT h."id", ${kept} AS "kept" ${from}
      ), verified AS (
        SELECT CAST(COUNT(*) FILTER (WHERE h."kept") AS INTEGER) AS "kept_count"
        FROM open_holds h ${having}
      )
      SELECT v."kept_count", h."id" AS "kept_id"
      FROM verified v LEFT JOIN open_holds h ON h."kept"`
    const invalid = new Error('plugin-integration-core: stale or invalid kept hold list')
    try {
      const result = await database.query(sql, params)
      const rows = Array.isArray(result) ? result : result?.rows
      if (!Array.isArray(rows) || !rows.length || rows.length > Math.max(1, ids.size)) throw invalid
      const matches = []
      for (const row of rows) {
        const keys = isPlainObject(row) ? Object.keys(row) : []
        if (keys.length !== 2 || !keys.includes('kept_count') || !keys.includes('kept_id')) throw invalid
        const { kept_count: count, kept_id: id } = row
        if (rows.length === 1 && count === 0 && id === null) return []
        if (count !== rows.length || !ids.delete(id)) throw invalid
        matches.push(id)
      }
      return matches
    } catch {
      throw invalid
    }
  }

  async function selectOne(table, where) {
    if (!where || typeof where !== 'object') {
      throw new Error('selectOne: where clause is required')
    }
    const result = await select(table, { where, limit: 1 })
    // Host runtime returns rows as an array directly
    // (types/plugin.ts:685 DatabaseQueryResult = Record<string, unknown>[];
    // src/index.ts:324 `return (await pool.query(...)).rows`).
    // We defensively also accept the `{ rows: [...] }` shape in case the
    // caller supplies a different database binding.
    const rows = Array.isArray(result)
      ? result
      : (result && Array.isArray(result.rows) ? result.rows : [])
    return rows[0] || null
  }

  async function selectOneForUpdate(table, where, { nowait = false } = {}) {
    const tableIdent = quoteIdent(assertTable(table))
    if (!where || typeof where !== 'object' || Array.isArray(where)) {
      throw new Error('selectOneForUpdate: where clause is required')
    }
    const whereClause = buildWhereClause(where, 1)
    const result = await database.query(
      `SELECT * FROM ${tableIdent}${whereClause.sql} LIMIT 1 FOR UPDATE${nowait === true ? ' NOWAIT' : ''}`,
      whereClause.params,
    )
    const rows = Array.isArray(result)
      ? result
      : (result && Array.isArray(result.rows) ? result.rows : [])
    return rows[0] || null
  }

  /**
   * `SELECT ... LIMIT 1 FOR KEY SHARE` — the WRITER'S half of a row-existence lock protocol.
   *
   * Added under the module header's own extension clause ("added here as a new validated method"),
   * not as a raw-SQL escape hatch: the table and every where column pass the same identifier
   * whitelist as selectOneForUpdate, and every value is parameterized.
   *
   * WHY KEY SHARE and not FOR SHARE. A caller that is about to persist a POINTER at this row (a
   * stock-prep source binding, a read-source config version, a pipeline endpoint) needs exactly one
   * thing: that the row is not DELETED (nor has its key changed) between this read and the caller's
   * own COMMIT. FOR KEY SHARE conflicts with FOR UPDATE — which is what a delete-side guard takes and
   * what DELETE itself takes — and with nothing weaker: an ordinary UPDATE of a non-key column takes
   * FOR NO KEY UPDATE, which KEY SHARE does NOT block. So a binding being written never stalls an
   * admin renaming the same system, and vice versa. FOR SHARE would conflict with FOR NO KEY UPDATE
   * too, serializing pointer writes against every config edit for no protection gained. This is the
   * same lock PostgreSQL's own referential-integrity check takes on a referenced row, which is what
   * makes an application-level participant exactly as strong as a foreign key for THIS purpose,
   * on a table that deliberately carries none.
   *
   * Only meaningful INSIDE `transaction`: a lock taken in autocommit is released at statement end.
   * PostgreSQL requires UPDATE privilege on at least one column for any locking clause (same rule
   * that made migration 075 necessary for the sealed-export runtime role's FOR UPDATE).
   */
  async function selectOneForKeyShare(table, where) {
    const tableIdent = quoteIdent(assertTable(table))
    if (!where || typeof where !== 'object' || Array.isArray(where)) {
      throw new Error('selectOneForKeyShare: where clause is required')
    }
    const whereClause = buildWhereClause(where, 1)
    const result = await database.query(
      `SELECT * FROM ${tableIdent}${whereClause.sql} LIMIT 1 FOR KEY SHARE`,
      whereClause.params,
    )
    const rows = Array.isArray(result)
      ? result
      : (result && Array.isArray(result.rows) ? result.rows : [])
    return rows[0] || null
  }

  async function insertOne(table, row) {
    const tableIdent = quoteIdent(assertTable(table))
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error('insertOne: row must be a plain object')
    }
    const cols = Object.keys(row)
    if (cols.length === 0) throw new Error('insertOne: row must have at least one column')
    const colIdents = cols.map((c) => quoteIdent(assertColumn(c))).join(', ')
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ')
    const values = cols.map((c) => prepareParamValue(row[c]))
    const sql = `INSERT INTO ${tableIdent} (${colIdents}) VALUES (${placeholders}) RETURNING *`
    return database.query(sql, values)
  }

  /**
   * Single-statement UPSERT on a UNIQUE key: INSERT … ON CONFLICT (cols) DO UPDATE.
   *
   * Added under the module header's own extension clause ("added here as a new validated method"),
   * not as a raw-SQL escape hatch: the table, every row column and every conflict column pass the
   * same identifier whitelist as insertOne/updateRow, and every value is parameterized.
   *
   * Why a real UPSERT rather than selectOne-then-insert/update: the select-then-write shape has a
   * race window in which two concurrent writers both see "absent" and the second INSERT dies on the
   * unique index. Ledgers that are keyed by a natural identity (see
   * integration_stock_prep_pack_installs) need the atomic form so a re-install is idempotent under
   * concurrency, which is exactly the discipline the after-sales install ledger uses.
   *
   * `conflictColumns` names the UNIQUE index columns. `updateColumns` defaults to every row column
   * that is not a conflict column; passing it narrows what a conflict may overwrite (an
   * insert-only-immutable column such as `created_at` stays out).
   */
  async function upsertOne(table, row, { conflictColumns, updateColumns } = {}) {
    const tableIdent = quoteIdent(assertTable(table))
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error('upsertOne: row must be a plain object')
    }
    if (!Array.isArray(conflictColumns) || conflictColumns.length === 0) {
      throw new Error('upsertOne: conflictColumns must be a non-empty array (refusing an unkeyed UPSERT)')
    }
    const cols = Object.keys(row)
    if (cols.length === 0) throw new Error('upsertOne: row must have at least one column')
    const conflictIdents = conflictColumns.map((c) => quoteIdent(assertColumn(c)))
    const colIdents = cols.map((c) => quoteIdent(assertColumn(c))).join(', ')
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ')
    const values = cols.map((c) => prepareParamValue(row[c]))
    const conflictSet = new Set(conflictColumns)
    const updatable = Array.isArray(updateColumns)
      ? updateColumns.filter((c) => !conflictSet.has(c))
      : cols.filter((c) => !conflictSet.has(c))
    if (updatable.length === 0) {
      throw new Error('upsertOne: no updatable column remains (use insertOne for insert-only writes)')
    }
    const setPairs = updatable
      .map((c) => `${quoteIdent(assertColumn(c))} = EXCLUDED.${quoteIdent(c)}`)
      .join(', ')
    const sql = `INSERT INTO ${tableIdent} (${colIdents}) VALUES (${placeholders})`
      + ` ON CONFLICT (${conflictIdents.join(', ')}) DO UPDATE SET ${setPairs} RETURNING *`
    return database.query(sql, values)
  }

  /**
   * Single-statement INSERT … ON CONFLICT (cols) DO NOTHING: insert-once on a UNIQUE / PRIMARY key.
   *
   * Added under the module header's extension clause ("added here as a new validated method"), the
   * same way as upsertOne: table, row columns and conflict columns pass the identifier whitelist and
   * every value is parameterized. Returns the inserted row (RETURNING *), or NO row when the key was
   * already taken — the caller reads `rows.length`.
   *
   * Why not upsertOne: an append-only evidence table refuses UPDATE in a trigger, so DO UPDATE would
   * fail; and catching 23505 after a bare insertOne aborts an enclosing transaction. The first caller is
   * the YiDa issue-confirm write-back trace (yida-issue-confirm-writeback.cjs, one row per ledger row):
   * the loser of a race, or a retry whose first INSERT did commit, completes normally.
   */
  async function insertOneIfAbsent(table, row, { conflictColumns } = {}) {
    const tableIdent = quoteIdent(assertTable(table))
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error('insertOneIfAbsent: row must be a plain object')
    }
    if (!Array.isArray(conflictColumns) || conflictColumns.length === 0) {
      throw new Error('insertOneIfAbsent: conflictColumns must be a non-empty array (refusing an unkeyed DO NOTHING)')
    }
    const cols = Object.keys(row)
    if (cols.length === 0) throw new Error('insertOneIfAbsent: row must have at least one column')
    const conflictIdents = conflictColumns.map((c) => quoteIdent(assertColumn(c)))
    const colIdents = cols.map((c) => quoteIdent(assertColumn(c))).join(', ')
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ')
    const values = cols.map((c) => prepareParamValue(row[c]))
    const sql = `INSERT INTO ${tableIdent} (${colIdents}) VALUES (${placeholders})`
      + ` ON CONFLICT (${conflictIdents.join(', ')}) DO NOTHING RETURNING *`
    return database.query(sql, values)
  }

  async function insertMany(table, rows) {
    if (!Array.isArray(rows)) throw new Error('insertMany: rows must be an array')
    if (rows.length === 0) return []
    const tableIdent = quoteIdent(assertTable(table))
    // Deterministic column order from the first row; subsequent rows must
    // have the same keyset. This keeps the query plan stable and surfaces
    // schema-drift callers immediately.
    const cols = Object.keys(rows[0])
    if (cols.length === 0) throw new Error('insertMany: rows[0] must have at least one column')
    for (const col of cols) assertColumn(col)
    const colIdents = cols.map((c) => quoteIdent(c)).join(', ')
    const params = []
    const valueTuples = rows.map((row, rowIdx) => {
      if (!row || typeof row !== 'object') {
        throw new Error(`insertMany: rows[${rowIdx}] is not an object`)
      }
      const rowCols = Object.keys(row)
      if (rowCols.length !== cols.length || !cols.every((c) => Object.prototype.hasOwnProperty.call(row, c))) {
        throw new Error(`insertMany: rows[${rowIdx}] has inconsistent keys`)
      }
      const placeholders = cols.map((c) => {
        params.push(prepareParamValue(row[c]))
        return `$${params.length}`
      })
      return `(${placeholders.join(', ')})`
    })
    const sql = `INSERT INTO ${tableIdent} (${colIdents}) VALUES ${valueTuples.join(', ')} RETURNING *`
    return database.query(sql, params)
  }

  async function updateRow(table, set, where) {
    const tableIdent = quoteIdent(assertTable(table))
    if (!set || typeof set !== 'object' || Array.isArray(set) || Object.keys(set).length === 0) {
      throw new Error('updateRow: set must be a non-empty object')
    }
    if (!where || typeof where !== 'object' || Array.isArray(where) || Object.keys(where).length === 0) {
      throw new Error('updateRow: where must be a non-empty object (refusing unbounded UPDATE)')
    }
    const setCols = Object.keys(set)
    const params = []
    const setPairs = setCols.map((col) => {
      params.push(prepareParamValue(set[col]))
      return `${quoteIdent(assertColumn(col))} = $${params.length}`
    })
    const whereClause = buildWhereClause(where, params.length + 1)
    params.push(...whereClause.params)
    const sql = `UPDATE ${tableIdent} SET ${setPairs.join(', ')}${whereClause.sql} RETURNING *`
    return database.query(sql, params)
  }

  async function deleteRows(table, where) {
    const tableIdent = quoteIdent(assertTable(table))
    if (!where || typeof where !== 'object' || Array.isArray(where) || Object.keys(where).length === 0) {
      throw new Error('deleteRows: where must be a non-empty object (refusing unbounded DELETE)')
    }
    const whereClause = buildWhereClause(where, 1)
    const sql = `DELETE FROM ${tableIdent}${whereClause.sql} RETURNING *`
    return database.query(sql, whereClause.params)
  }

  async function countRows(table, where) {
    const tableIdent = quoteIdent(assertTable(table))
    const whereClause = buildWhereClause(where, 1)
    const sql = `SELECT COUNT(*)::int AS count FROM ${tableIdent}${whereClause.sql}`
    const result = await database.query(sql, whereClause.params)
    // Host runtime returns rows directly as an array (see selectOne note).
    const rows = Array.isArray(result)
      ? result
      : (result && Array.isArray(result.rows) ? result.rows : [])
    return rows[0] ? Number(rows[0].count) || 0 : 0
  }

  async function transaction(callback) {
    if (typeof database.transaction !== 'function') {
      throw new Error('transaction: underlying database.transaction is not available')
    }
    return database.transaction(async (trx) => {
      // Wrap the transaction object with the same structured API so callers
      // inside a transaction still cannot use raw SQL.
      const scoped = createDb({
        database: {
          query: (...args) => trx.query(...args),
          transaction: database.transaction.bind(database),
        },
      })
      /**
       * `SET TRANSACTION ISOLATION LEVEL <whitelisted level>` on THIS transaction.
       *
       * Added under the module header's extension clause ("added here as a new validated method"):
       * the level is a key into TRANSACTION_ISOLATION_STATEMENTS and the statement is a fixed
       * literal from that table — no caller text reaches the SQL, and nothing is parameterized
       * because nothing varies.
       *
       * It exists so a caller whose correctness DEPENDS on an isolation level can pin it instead of
       * inheriting whatever the server / database / role default is (a bare BEGIN inherits
       * `default_transaction_isolation`; `ALTER DATABASE ... SET default_transaction_isolation =
       * 'repeatable read'` silently changes every such transaction). The external-system delete
       * lock protocol is the first such caller (`external-system-pointer-lock.cjs`
       * pinLockProtocolIsolation).
       *
       * MUST be the transaction's FIRST statement. PostgreSQL enforces it where it matters: when the
       * inherited level differs from the requested one, a SET issued after any query fails with SQLSTATE
       * 25001 and aborts the transaction; when it already IS the requested one, a late SET is a no-op
       * (the transaction ran at that level all along) — a caller that gets the order wrong never completes
       * at another level. Offered ONLY on the transaction handle: outside a block PostgreSQL merely WARNS.
       */
      async function setTransactionIsolationLevel(level) {
        const statement = transactionIsolationStatement(level)
        await trx.query(statement, [])
      }
      /**
       * `SELECT pg_advisory_xact_lock(hashtext($1))` on THIS transaction — a per-key mutex PostgreSQL
       * releases at COMMIT / ROLLBACK, for "count, then insert under a cap" sequences that have no
       * row to lock (the handoff cursor locks its row with selectOneForUpdate; a per-tenant cap has
       * no parent row — stock-preparation-project-target-store.cjs `create` is the first caller).
       *
       * Added under the module header's extension clause: the statement is a fixed literal, the key
       * is its ONE parameter and never reaches the SQL text, and `hashtext` keys the lock space by a
       * string a caller can name (`<table>:<tenant>`) instead of an integer a caller must allocate
       * (a hash collision only serializes two unrelated callers, it never admits one). The key must
       * be a non-empty string. Offered ONLY on the transaction handle: `pg_advisory_xact_lock` is
       * transaction-scoped by definition, so outside a block it would guard nothing.
       */
      async function advisoryXactLock(key) {
        if (typeof key !== 'string' || key.trim().length === 0) {
          throw new ScopeViolationError('plugin-integration-core: advisory lock key must be a non-empty string', {})
        }
        await trx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key])
      }
      /**
       * The NON-BLOCKING sibling of `advisoryXactLock`: `SELECT pg_try_advisory_xact_lock(hashtext($1)) AS
       * locked` on THIS transaction. `true` = the lock is now held until COMMIT / ROLLBACK; `false` = another
       * transaction holds it, answered AT ONCE — this never queues. For a caller that must not hold a pooled
       * connection while it waits: the stock-preparation project overview writers (S3 fix round 2, F4), whose
       * lock holder needs MORE pool connections for its host calls, so N blocked waiters each holding one could
       * starve the very holder they wait on. Same key rules as `advisoryXactLock` (the key is the ONE parameter
       * of a fixed literal); only an explicit boolean `true` from PostgreSQL counts as acquired.
       */
      async function tryAdvisoryXactLock(key) {
        if (typeof key !== 'string' || key.trim().length === 0) {
          throw new ScopeViolationError('plugin-integration-core: advisory lock key must be a non-empty string', {})
        }
        const result = await trx.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked', [key])
        const rows = Array.isArray(result)
          ? result
          : (result && Array.isArray(result.rows) ? result.rows : [])
        return Boolean(rows[0] && rows[0].locked === true)
      }
      /**
       * `SELECT set_config('lock_timeout', $1, true)` on THIS transaction — bound how long the statements
       * that follow in it may WAIT for a row lock. Past the bound PostgreSQL aborts the waiting statement
       * with SQLSTATE 55P03 (lock_not_available) and the transaction, and the pooled connection is given
       * back at once instead of being pinned until statement_timeout (30 s). First caller: the stock-prep
       * sheet write lock (stock-preparation-project-write-lock.cjs), whose takeover / abandoned-lease clear /
       * release are non-key UPDATEs of a row a stalled holder's fenced write may be holding FOR SHARE
       * inside an open transaction; without a bound every contender blocked for 30 s on one of the 20
       * pool connections and then answered "store failed" instead of "a holder is writing" (PR #6501, S1).
       *
       * Added under the module header's extension clause: the statement is a fixed literal and the
       * timeout is its ONE parameter — a positive integer number of milliseconds, at most
       * LOCAL_LOCK_TIMEOUT_MAX_MS, rendered as its decimal text (set_config takes text; a bare integer is
       * read as milliseconds). `is_local = true` scopes it to this transaction, so nothing leaks to the next
       * user of the pooled connection. Offered ONLY on the transaction handle: in autocommit a local
       * setting ends with the statement that made it and bounds nothing.
       */
      async function setLocalLockTimeout(ms) {
        if (!Number.isInteger(ms) || ms <= 0 || ms > LOCAL_LOCK_TIMEOUT_MAX_MS) {
          throw new ScopeViolationError(
            `plugin-integration-core: lock timeout must be an integer between 1 and ${LOCAL_LOCK_TIMEOUT_MAX_MS} milliseconds`,
            {},
          )
        }
        await trx.query(LOCAL_LOCK_TIMEOUT_STATEMENT, [String(ms)])
      }
      // Choose the three retained ids before skipping locks. A busy older row
      // survives until a subsequent successful capture.
      async function pruneInventorySnapshots(tenantId, ledger) {
        await trx.query(
          `WITH candidates AS (
             SELECT id FROM integration_stock_prep_inventory_snapshot
             WHERE tenant_id = $1 AND ledger = $2 AND id LIKE 'i1:%'
             ORDER BY id COLLATE "C" DESC OFFSET 3
           ), unlocked AS (
             SELECT id FROM integration_stock_prep_inventory_snapshot
             WHERE tenant_id = $1 AND ledger = $2 AND id IN (SELECT id FROM candidates)
             FOR UPDATE SKIP LOCKED
           )
           DELETE FROM integration_stock_prep_inventory_snapshot
           WHERE tenant_id = $1 AND ledger = $2 AND id IN (SELECT id FROM unlocked)`,
          inventoryScope(tenantId, ledger),
        )
      }
      return callback({
        setTransactionIsolationLevel,
        advisoryXactLock,
        tryAdvisoryXactLock,
        setLocalLockTimeout,
        pruneInventorySnapshots,
        selectInventorySources: scoped.selectInventorySources,
        inventorySnapshotHead: scoped.inventorySnapshotHead,
        select: scoped.select,
        selectOne: scoped.selectOne,
        selectOneForUpdate: scoped.selectOneForUpdate,
        selectOneForKeyShare: scoped.selectOneForKeyShare,
        // Fixed, read-only proof on this checkout. No raw query handle leaves the wrapper.
        readProtectedSnapshotSpecEvidence: scope =>
          require('./stock-preparation-protected-snapshot-spec-reviews.cjs').selectProtectedSnapshotSpecEvidence(trx, scope),
        readAppliedSnapshotSpecEvidence: scope =>
          require('./stock-preparation-protected-snapshot-spec-reviews.cjs').selectAppliedSnapshotSpecEvidence(trx, scope),
        readSelectedDeferralEvidence: scope =>
          require('./stock-preparation-snapshot-deferrals.cjs').selectSelectedDeferralEvidence(trx, scope),
        readStandaloneDeferralEvidence: scope =>
          require('./stock-preparation-snapshot-deferrals.cjs').selectStandaloneDeferralEvidence(trx, scope),
        insertOne: scoped.insertOne,
        upsertOne: scoped.upsertOne,
        insertMany: scoped.insertMany,
        updateRow: scoped.updateRow,
        deleteRows: scoped.deleteRows,
        countRows: scoped.countRows,
        commit: () => trx.commit(),
        rollback: () => trx.rollback(),
      })
    })
  }

  return {
    ALLOWED_PREFIX,
    select,
    selectInventorySources,
    inventorySnapshotHead,
    selectKeptHoldSubjects,
    countKeptOpenHolds,
    listReviewAfterDeferralIds,
    listKeptOpenHoldIds,
    selectOne,
    selectOneForUpdate,
    selectOneForKeyShare,
    selectUnmatched,
    insertOne,
    insertOneIfAbsent,
    upsertOne,
    insertMany,
    updateRow,
    deleteRows,
    countRows,
    transaction,
  }
}

module.exports = {
  createDb,
  ScopeViolationError,
  ALLOWED_PREFIX,
  MAX_KEPT_HOLD_IDS,
  MAX_OPEN_HOLD_IDS,
  // Exposed for tests only.
  __internals: {
    isAllowedTable,
    assertTable,
    assertColumn,
    buildWhereClause,
    buildRangeClause,
    quoteIdent,
    prepareParamValue,
    transactionIsolationStatement,
    TRANSACTION_ISOLATION_STATEMENTS,
    LOCAL_LOCK_TIMEOUT_STATEMENT,
    LOCAL_LOCK_TIMEOUT_MAX_MS,
    IDENT_RE,
  },
}
