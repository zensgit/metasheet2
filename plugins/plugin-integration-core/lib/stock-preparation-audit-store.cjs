'use strict'

// #3751 stock-prep MVP — W5b (#3890): VALUES-FREE audit trail for the stock-preparation DECISION
// surface — confirms / retires / candidate sync / generation runs / exception resolution plus the
// bounded P4 one-shot repair operation (9 actions), plus the project materials export (10th, added for
// the 按项目导出物料 Excel route — the export leaves the system as a downloadable file, so it gets the
// same audit trail discipline as a write, even though the route itself is a GET).
// Provisioning/ensure/option-sync/plan/persist keep their own run records and are deliberately NOT
// routed through this trail. Stored in plugin SQL (integration_stock_prep_audit, migrations 066/067).
// The structural gate below is a BACKSTOP on top of call-site discipline: enum-shaped short strings
// pass by shape, so call sites still only put counts/enums/booleans in detail (handles go in the
// dedicated subject_id column).
//
// HARD boundary:
//   - values-free BY CONSTRUCTION, not by caller discipline alone: `detail` passes a structural
//     guard — scalars (finite numbers / booleans / enum-shaped strings) and ONE nested level of
//     numeric count maps — and the two SERVER-GENERATED columns `mode` and `subject_id` pass the
//     same enum/handle shape gate (assertValuesFreeColumn). A drawing number with spaces, an
//     exception message, a URL, or any long / unshaped string is REJECTED fail-closed before it can
//     reach the table. project_id / workspace_id / actor carry caller data and are NOT shape-gated —
//     gating them refuses real work instead of protecting anything (see assertValuesFreeColumn), so
//     their discipline lives at the ROUTES: no route forwards a caller's raw ?workspaceId here.
//   - closed action vocabulary (9 actions) — an unknown action is refused, never stored.
//   - subject_id / actor are internal handles (content-hash ids / user id) — never business values.
//   - append-only: the store exposes no update or delete surface.
// (Forbidden-value tokens above appear ONLY in this prose header — never as code.)

const crypto = require('node:crypto')
const { MAX_KEPT_HOLD_IDS, MAX_OPEN_HOLD_IDS } = require('./db.cjs')

const AUDIT_TABLE = 'integration_stock_prep_audit'
// The constraint the vocabulary migrations (067/080/081/082/085) drop and re-add. Named here so the
// probe below can tell "this action is outside the DB's vocabulary" from any other write failure.
const AUDIT_ACTION_CHECK_CONSTRAINT = 'integration_stock_prep_audit_action_check'

/**
 * Is this a CHECK-constraint violation on the named constraint? PostgreSQL reports 23514 and names
 * the constraint; a driver that reports neither is treated as "not this", which keeps the probe's
 * fail-open posture (see supportsAction).
 */
function isCheckConstraintViolation(error, constraintName) {
  if (!error) return false
  const code = String(error.code || (error.cause && error.cause.code) || '')
  if (code !== '23514') return false
  const named = String(error.constraint || (error.cause && error.cause.constraint) || '')
  if (named) return named === constraintName
  return String(error.message || '').includes(constraintName)
}

const STOCK_PREP_AUDIT_ACTIONS = Object.freeze([
  'mapping_candidates_sync',
  'mapping_confirm',
  'mapping_retire',
  'unit_confirm',
  'unit_retire',
  'generation_run',
  'exception_resolve',
  'exception_bulk_resolve',
  'persist_repair_once',
  // 工作台里选源 (migration 080): an admin repointed the stock-preparation pull action at a different
  // source external system. The only action here that records a decision about WHERE data comes
  // from rather than about the data itself — and the one that was previously unauditable by
  // construction, because the source lived in a server env file.
  'source_binding_set',
  // 按项目导出物料 Excel: the workbook leaves the system as a file, so the export itself is audited —
  // counts only (rowCount/activeRowCount), never a material name/quantity (see stock-preparation-
  // prep-line-export.cjs, which computes them, and the route, which is the only caller).
  'prep_line_export',
  // 一线看得见自己工厂的项目 (migration 082): an operator listed THEIR OWN tenant's project directory,
  // which is the first READ on this trail that carries customer values (project numbers and names) to
  // the caller. The audited ROW stays values-free regardless — project_id is NULL, mode is the
  // operator_directory|operator_directory_idle enum, and detail is counts + booleans only. Audited
  // because the reopened OD-E3 gate requires an audit vocabulary for the value plane, not merely a
  // permission for it.
  'project_directory_read',
  // 通知下一步 (migration 085): a person finished their step of the 备料 handoff chain and handed it
  // to the next one — or, on the last step, finished the project and had 仓库/采购 told. The only
  // action here that records a decision about the WORK rather than about the data. Values-free:
  // `subject_id` is a step key from the closed handoff vocabulary, `detail` carries cursor integers
  // and booleans only (see stock-preparation-handoff.cjs and the route, its only caller).
  // HANDOFF MODES ADDED AFTER 085 (085 is shipped and never edited; its header lists the first four modes, this
  // addendum the rest — the handoff suite's J7 reads both):
  //   terminal_refused  pre-pilot fix batch 8(d) (register R-91): the LAST hop was refused by the refresh-state gate
  //                     (STOCK_PREP_HANDOFF_BLOCKED_BY_REFRESH_STATE) after the existence probe — no cursor move, no
  //                     claim, no notification. detail { operation: 'handoff_advance', fromStepIndex, stepCount,
  //                     terminal: true, refusal, reason, status, governed, store?, storeOperation?, sqlState?,
  //                     generationMoved?, epochMoved? } — closed tokens, integers and booleans only.
  // END HANDOFF MODES ADDED AFTER 085
  'handoff_advance',
  // 项目备料页 (migration 086): an operator opened ONE project's board — the page that strings the
  // pull, the queue, the export and the handoff together. It is the fourth value-bearing read on
  // this trail (it carries a projectNo and a projectName to the caller), so it is audited for the
  // same reason project_directory_read is. The audited ROW stays values-free in the same sense:
  // project_id is NULL, mode is the operator_project_board|operator_project_board_miss enum, and
  // detail is counts and booleans only — never the projectNo that was asked for, found or not.
  'project_board_read',
  // 一个项目一张备料表 (migration 088; ADR adr-stock-prep-project-sheets-20261008 §1.2). Listed in
  // FULL here and in 088 at once — S1 writes the first two (`project_target_create`,
  // `project_target_grant`), S3 / S4 write the other four — so the vocabulary migration is replaced
  // exactly once for the whole ADR instead of once per slice. Every row is values-free in the
  // sense the rest of this trail is: `project_id` carries the business project NUMBER (the same
  // navigation handle `prep_line_export` carries), `subject_id` a sheet id, `mode` a closed enum,
  // `detail` counts and booleans. `project_fields_update` records WHICH project-level column
  // changed, never its value.
  'project_target_create',
  'project_target_archive',
  'project_target_restore',
  'project_target_grant',
  'project_fields_update',
  'project_overview_refresh',
  // 备料分批拉取第一期 step 3 PR B (migration 101): an administrator (stock-prep:admin) ENABLED THE
  // PILOT of one project sheet — from then on the large-BOM lane refuses the project, an over-cap
  // preview refuses instead of falling to the large lane, and the host keeps the sheet's generic grid
  // export closed. Written ONCE per project (a re-POST that only repairs a missing host stamp writes no
  // second row). Values-free: `project_id` the project NUMBER, `subject_id` the sheet id, `mode` the
  // enum `enabled`, `detail` the readiness version, the objectId handle and booleans about the stamp.
  'project_pilot_enable',
  'project_delete',
])
const ACTION_SET = new Set(STOCK_PREP_AUDIT_ACTIONS)

const MAX_LIST_LIMIT = 500
const DEFAULT_LIST_LIMIT = 100
// enum-shaped / handle-shaped strings only (mode names, status enums, sha16 handles, user ids).
const SAFE_STRING_PATTERN = /^[A-Za-z0-9@._:|-]{1,80}$/

class StockPreparationAuditError extends Error {
  constructor(status, code, message, details = {}) {
    super(message)
    this.name = 'StockPreparationAuditError'
    this.status = status
    this.code = code
    this.details = details
  }
}

function optionalString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function isSafeScalar(value) {
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'boolean') return true
  if (typeof value === 'string') return SAFE_STRING_PATTERN.test(value)
  return false
}

// Structural values-free gate: scalars at depth 1; depth-2 objects must be pure numeric count maps
// whose KEYS are enum-shaped. Anything else (long strings, arrays of strings, deep nesting) fails
// closed with the offending PATH only — never the value.
function assertValuesFreeDetail(detail) {
  if (detail === undefined || detail === null) return {}
  if (typeof detail !== 'object' || Array.isArray(detail)) {
    throw new StockPreparationAuditError(422, 'AUDIT_DETAIL_INVALID', 'detail must be a plain object', { field: 'detail' })
  }
  for (const [key, value] of Object.entries(detail)) {
    if (!SAFE_STRING_PATTERN.test(key)) {
      // The offending KEY is itself the potential leak vector — never echo it, not even truncated.
      throw new StockPreparationAuditError(422, 'AUDIT_DETAIL_INVALID', 'detail key is not enum-shaped', { field: 'detail.<invalid-key>' })
    }
    if (isSafeScalar(value)) continue
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [innerKey, innerValue] of Object.entries(value)) {
        if (!SAFE_STRING_PATTERN.test(innerKey) || typeof innerValue !== 'number' || !Number.isFinite(innerValue)) {
          throw new StockPreparationAuditError(422, 'AUDIT_DETAIL_INVALID', 'nested detail must be a numeric count map with enum-shaped keys', { field: `detail.${key}` })
        }
      }
      continue
    }
    throw new StockPreparationAuditError(422, 'AUDIT_DETAIL_INVALID', 'detail value is not a values-free scalar or count map', { field: `detail.${key}` })
  }
  return detail
}

/**
 * THE SHAPE GATE, AND THE TWO COLUMNS IT MAY GOVERN.
 *
 * `assertValuesFreeDetail` above covers `detail`. This covers `mode` and `subject_id` — and
 * DELIBERATELY NOT `project_id`, `workspace_id` or `actor`.
 *
 * WHY THE LINE IS DRAWN THERE. A shape gate is safe only on a column whose contents the SERVER
 * generates. `mode` is chosen from a frozen set in this repository's own code and `subject_id` is a
 * content handle, so a non-conforming value there is a bug here, and failing closed is right.
 *
 * The other three carry CALLER and CUSTOMER data, and an earlier cut of this change gated them too.
 * That was a fail-closed bug in both directions:
 *
 *   * `project_id` is where the export route stamps the customer's own projectNo — deliberately;
 *     it is that route's subject. A project number containing a Chinese character, a space or a
 *     slash is ordinary, and with the gate on that column the operator's export 422s. The workbook
 *     they came for would be refused in order to protect the trail from a value the trail EXISTS to
 *     carry.
 *   * eight write routes append AFTER their effect. A 422 there prevents nothing — the write has
 *     already happened — it merely destroys the row that was supposed to record it, turning an
 *     audited write into an unaudited write plus an error. That is strictly worse than the leak it
 *     was guarding against.
 *
 * The values-free property for those columns is kept where it can be kept without refusing real
 * work: AT THE ROUTES. No stock-prep route forwards a caller's raw `?workspaceId` into this store
 * any more (there is no workspace registry to validate one against, so the honest answer is to
 * select nothing from it), and `project_id` is written only by routes whose subject IS a project:
 * the MVP mapping / unit / exception family, `prep_line_export`, `handoff_advance`, and — since
 * 对账/确认的审计行带项目号 — the confirmation-queue reconcile and confirm. Deliberately NULL, and
 * to be kept that way: the project BOARD read and `project_directory_read` (migration 086 says why
 * — a hit/miss carrying the number would make this trail an existence oracle) and
 * `source_binding_set`, whose subject is an external system, not a project.
 *
 * FAIL-CLOSED and value-blind on what it does gate: the refusal names the COLUMN, never the value.
 */
function assertValuesFreeColumn(value, field) {
  const normalized = optionalString(value)
  if (normalized === null) return null
  if (!SAFE_STRING_PATTERN.test(normalized)) {
    throw new StockPreparationAuditError(422, 'AUDIT_FIELD_INVALID', 'audit column value is not enum/handle-shaped', { field })
  }
  return normalized
}

function rowToPublicEntry(row) {
  if (!row) return null
  return {
    id: row.id,
    tenantId: row.tenant_id,
    workspaceId: row.workspace_id ?? null,
    projectId: row.project_id ?? null,
    action: row.action,
    subjectId: row.subject_id ?? null,
    mode: row.mode ?? null,
    actor: row.actor ?? null,
    detail: row.detail ?? {},
    createdAt: row.created_at ?? null,
  }
}

function createStockPreparationAuditStore({ db, idGenerator = crypto.randomUUID } = {}) {
  if (!db || typeof db.insertOne !== 'function' || typeof db.select !== 'function') {
    throw new Error('createStockPreparationAuditStore: scoped db helper (insertOne + select) is required')
  }

  function buildRow({ tenantId, workspaceId, projectId, action, subjectId, mode, actor, detail } = {}) {
    const tenant = optionalString(tenantId)
    if (!tenant) {
      throw new StockPreparationAuditError(422, 'AUDIT_CONFIG_INVALID', 'tenantId is required', { field: 'tenantId' })
    }
    const normalizedAction = optionalString(action)
    if (!normalizedAction || !ACTION_SET.has(normalizedAction)) {
      throw new StockPreparationAuditError(422, 'AUDIT_ACTION_INVALID', 'action must be one of the stock-prep audit vocabulary', { field: 'action' })
    }
    const safeDetail = assertValuesFreeDetail(detail)
    return {
      id: idGenerator(),
      tenant_id: tenant,
      // CALLER/CUSTOMER columns — stored as given. See assertValuesFreeColumn for why gating these
      // would refuse real work rather than protect anything.
      workspace_id: optionalString(workspaceId),
      project_id: optionalString(projectId),
      action: normalizedAction,
      // SERVER-GENERATED columns — shape-gated, fail-closed.
      subject_id: assertValuesFreeColumn(subjectId, 'subjectId'),
      mode: assertValuesFreeColumn(mode, 'mode'),
      actor: optionalString(actor),
      detail: safeDetail,
    }
  }

  async function append(entry = {}) {
    const row = buildRow(entry)
    await db.insertOne(AUDIT_TABLE, row)
    return { id: row.id, action: row.action }
  }

  /**
   * THE SAME ROW, INSIDE THE CALLER'S TRANSACTION (pre-enable hardening F-4(c), step-4 design §23.4).
   * `trx` is a transaction handle of the scoped db helper (lib/db.cjs wraps it with the same structured
   * API, `insertOne` included) — the transaction of the write this row records, so the effect and its
   * audit row commit or roll back TOGETHER: a crash between them cannot leave the effect unaudited. Same
   * vocabulary, same values-free gates, same columns as `append`; a refusal throws inside the caller's
   * transaction and rolls the effect back with it.
   */
  async function appendWithin(trx, entry = {}) {
    if (!trx || typeof trx.insertOne !== 'function') {
      throw new StockPreparationAuditError(500, 'AUDIT_TRANSACTION_INVALID', 'appendWithin needs the transaction handle of the write it records', { field: 'trx' })
    }
    const row = buildRow(entry)
    await trx.insertOne(AUDIT_TABLE, row)
    return { id: row.id, action: row.action }
  }

  // Only business reads opt in. The audit history itself spans every project incarnation.
  async function list({ tenantId, workspaceId, projectId, action, limit, sinceLastProjectDelete } = {}) {
    const tenant = optionalString(tenantId)
    if (!tenant) {
      throw new StockPreparationAuditError(422, 'AUDIT_CONFIG_INVALID', 'tenantId is required', { field: 'tenantId' })
    }
    const normalizedAction = optionalString(action)
    if (normalizedAction && !ACTION_SET.has(normalizedAction)) {
      throw new StockPreparationAuditError(422, 'AUDIT_ACTION_INVALID', 'action must be one of the stock-prep audit vocabulary', { field: 'action' })
    }
    const bounded = Math.min(Math.max(Number(limit) || DEFAULT_LIST_LIMIT, 1), MAX_LIST_LIMIT)
    const where = { tenant_id: tenant }
    if (normalizedAction) where.action = normalizedAction
    const project = optionalString(projectId)
    if (project) where.project_id = project
    const workspace = optionalString(workspaceId)
    if (workspace) where.workspace_id = workspace
    const rows = await db.select(AUDIT_TABLE, {
      where,
      sinceLastProjectDelete,
      orderBy: ['created_at', 'DESC'],
      limit: bounded,
    })
    const list = Array.isArray(rows) ? rows : (rows && Array.isArray(rows.rows) ? rows.rows : [])
    return { rowCount: list.length, entries: list.map(rowToPublicEntry) }
  }

  // Only the caller's already-authorized open page is eligible. keepHold records the unique
  // hold id, not a project number, fingerprint or decision to close the hold.
  async function listKeptHoldIds({ tenantId, holdIds } = {}) {
    const tenant = optionalString(tenantId)
    if (!tenant) {
      throw new StockPreparationAuditError(422, 'AUDIT_CONFIG_INVALID', 'tenantId is required', { field: 'tenantId' })
    }
    if (!Array.isArray(holdIds) || holdIds.length > MAX_KEPT_HOLD_IDS) {
      throw new StockPreparationAuditError(422, 'AUDIT_FIELD_INVALID', 'expected one page of hold ids', { field: 'holdIds' })
    }
    const ids = [...new Set(holdIds)]
    if (!ids.length) return []
    if (ids.some((id) => typeof id !== 'string' || !SAFE_STRING_PATTERN.test(id))) {
      throw new StockPreparationAuditError(422, 'AUDIT_FIELD_INVALID', 'invalid hold id', { field: 'holdIds' })
    }
    const result = await db.selectKeptHoldSubjects({ tenantId: tenant, holdIds: ids })
    const rows = Array.isArray(result) ? result : result?.rows
    if (!Array.isArray(rows) || rows.some((row) => !ids.includes(row?.subject_id))) {
      throw new StockPreparationAuditError(500, 'AUDIT_READ_INVALID', 'invalid hold audit projection')
    }
    const matches = new Set(rows.map((row) => row.subject_id))
    return ids.filter((id) => matches.has(id))
  }

  // Both projections require the complete open set from the governance consult for
  // one authorized project sheet. Never accept a page or client-provided ids here.
  function openHoldScope(input) {
    const { tenantId, sheetId, projectNo, holdIds } = input || {}
    if (![tenantId, sheetId, projectNo].every(optionalString)
      || !Array.isArray(holdIds) || holdIds.length > MAX_OPEN_HOLD_IDS) {
      throw new StockPreparationAuditError(422, 'AUDIT_FIELD_INVALID', 'expected a project scope and a bounded hold set')
    }
    const ids = Object.freeze([...holdIds])
    if (ids.some(id => typeof id !== 'string' || !SAFE_STRING_PATTERN.test(id)) || new Set(ids).size !== ids.length) {
      throw new StockPreparationAuditError(422, 'AUDIT_FIELD_INVALID', 'invalid open hold set', { field: 'holdIds' })
    }
    return Object.freeze({ tenantId, sheetId, projectNo, holdIds: ids })
  }

  async function countKeptOpenHolds(input) {
    const scope = openHoldScope(input)
    let count
    try {
      count = await db.countKeptOpenHolds(scope)
    } catch {
      // A moved set and a failed read are equally unusable. Do not forward driver text.
      throw new StockPreparationAuditError(503, 'AUDIT_READ_INVALID', 'kept hold count unavailable')
    }
    if (!Number.isSafeInteger(count) || count < 0 || count > scope.holdIds.length) {
      throw new StockPreparationAuditError(503, 'AUDIT_READ_INVALID', 'invalid kept hold count')
    }
    return count
  }

  // Internal filter for the authorized detail reader. Preserve consult order and
  // reject a malformed, repeated or out-of-scope id before returning any matches.
  async function listKeptOpenHoldIds(input) {
    const scope = openHoldScope(input)
    const { holdIds } = scope
    try {
      const result = await db.listKeptOpenHoldIds(scope)
      if (Array.isArray(result) && result.length <= holdIds.length) {
        const kept = new Set(result)
        const matches = holdIds.filter(id => kept.has(id))
        if (matches.length === result.length) return matches
      }
    } catch {
      // A changed set and a failed query both make the filter unavailable.
    }
    throw new StockPreparationAuditError(503, 'AUDIT_READ_INVALID', 'kept hold list unavailable')
  }

  /**
   * IS THE DATABASE'S CHECK CONSTRAINT ACTUALLY WIDE ENOUGH FOR `action` YET? (RC1)
   *
   * `STOCK_PREP_AUDIT_ACTIONS` above is what this PROCESS believes the vocabulary is. The DATABASE
   * believes whatever the last vocabulary migration installed, and the two are different facts:
   * `db:migrate` is a separate CLI (packages/core-backend/src/db/migrate.ts), not a boot step, so a
   * deployment can legitimately be running code that knows about `handoff_advance` against a schema
   * whose CHECK constraint stops at 082. Every write of the new action then failed at the database —
   * with a raw constraint-violation message, at a point in the caller's flow where the damage was
   * already done.
   *
   * So a caller that is ABOUT to write a new action can ask first, and refuse by name instead.
   *
   * HOW: a real INSERT inside a transaction that is then ROLLED BACK. Reading `pg_constraint` would
   * mean raw SQL, which the plugin's db helper deliberately does not offer (lib/db.cjs exposes a
   * structured API precisely so a plugin cannot hand-write SQL). The dry insert asks the question the
   * only way this layer can: it makes the database answer it.
   *
   * The row can never survive — the callback always throws, so the transaction always rolls back —
   * and it is written with `tenant_id` of the caller's own probe scope so that a database which
   * somehow DID commit it would leave something recognisable rather than a foreign-tenant row.
   *
   * FAIL-OPEN ON AN UNKNOWN ERROR, deliberately: this is a diagnostic, and a probe that cannot tell
   * "constraint too narrow" from "connection blipped" must not turn a transient blip into a refusal
   * of a route that would have worked. `{ supported: true, reason: 'probe_unavailable' }` means "ask
   * the real write", which then behaves exactly as it did before this method existed.
   */
  async function supportsAction(action, { tenantId } = {}) {
    const normalizedAction = optionalString(action)
    if (!normalizedAction || !ACTION_SET.has(normalizedAction)) {
      return { supported: false, reason: 'action_not_in_store_vocabulary' }
    }
    if (typeof db.transaction !== 'function') {
      return { supported: true, reason: 'probe_unavailable' }
    }
    const sentinel = new Error('stock-prep audit vocabulary probe: rolling back on purpose')
    sentinel.__stockPrepAuditProbe = true
    try {
      await db.transaction(async (trx) => {
        await trx.insertOne(AUDIT_TABLE, {
          id: idGenerator(),
          tenant_id: optionalString(tenantId) || '__probe__',
          workspace_id: null,
          project_id: null,
          action: normalizedAction,
          subject_id: null,
          mode: 'vocabulary_probe',
          actor: null,
          detail: { operation: 'vocabulary_probe' },
        })
        throw sentinel
      })
      // A transaction that swallowed our throw is not a transaction we can reason about.
      return { supported: true, reason: 'probe_unavailable' }
    } catch (error) {
      if (error === sentinel || (error && error.__stockPrepAuditProbe === true)) {
        return { supported: true, reason: 'check_constraint_accepts' }
      }
      if (isCheckConstraintViolation(error, AUDIT_ACTION_CHECK_CONSTRAINT)) {
        return { supported: false, reason: 'action_not_in_check_constraint' }
      }
      return { supported: true, reason: 'probe_unavailable' }
    }
  }

  // Older helpers cannot make this bounded projection. Never fall back to a general audit
  // listing (which could miss older keeps) or report an unavailable projection as no matches.
  const store = { append, appendWithin, list, supportsAction }
  if (typeof db.selectKeptHoldSubjects === 'function') store.listKeptHoldIds = listKeptHoldIds
  if (typeof db.countKeptOpenHolds === 'function') store.countKeptOpenHolds = countKeptOpenHolds
  if (typeof db.listReviewAfterDeferralIds === 'function') {
    store.listReviewAfterDeferralIds = async input => {
      const scope = openHoldScope(input)
      const { registrationId } = input
      if (!optionalString(registrationId) || !scope.holdIds.length || scope.holdIds.length > MAX_KEPT_HOLD_IDS) {
        throw new StockPreparationAuditError(422, 'AUDIT_FIELD_INVALID', 'expected a registered hold page')
      }
      return db.listReviewAfterDeferralIds({ ...scope, registrationId, action: input.action })
    }
  }
  if (typeof db.listKeptOpenHoldIds === 'function') store.listKeptOpenHoldIds = listKeptOpenHoldIds
  return store
}

module.exports = {
  AUDIT_TABLE,
  STOCK_PREP_AUDIT_ACTIONS,
  StockPreparationAuditError,
  createStockPreparationAuditStore,
  __internals: {
    assertValuesFreeColumn,
    assertValuesFreeDetail,
    isSafeScalar,
    rowToPublicEntry,
    SAFE_STRING_PATTERN,
    MAX_LIST_LIMIT,
    DEFAULT_LIST_LIMIT,
  },
}
