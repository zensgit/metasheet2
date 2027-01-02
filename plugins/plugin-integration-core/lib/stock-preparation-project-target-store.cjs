'use strict'

// 一个项目一张备料表 — THE REGISTRY (S1 of ADR adr-stock-prep-project-sheets-20261008, §1).
//
// One row per (tenant, business project number): WHICH managed sheet is that project's 备料表. The
// row is the ONLY authority for "project number -> sheet"; every read and write route that the
// project-sheets switch governs resolves its target through it (stock-preparation-table-actions.cjs,
// the `resolveProjectTarget` overlay) and NEVER through the env `action.target` while the switch is
// on. The env target stays configured (its `sheetId` is what `normalizeTarget` requires, its
// `objectId` is the fourth condition of the apply write gate) but its CONTENT is not read.
//
// WHY A SQL TABLE AND NOT A MULTITABLE RECORD. The unique index arbitrates concurrency: two pullers
// creating the same project's sheet at the same moment resolve to ONE row at the database, and the
// loser gets 23505 which this store turns into a typed 409 — a records-layer "registry" would have
// no constraint and no transaction (ADR §1.1). Same reasoning and the same shape as migration 079
// (source binding) and 084 (handoff cursor).
//
// VALUES-FREE. Every column is a handle (tenant id, project number — the same navigation handle the
// audit trail carries in `project_id` — sheet id, object id, actor ids), a closed enum (`status`,
// `last_pull_outcome`, `last_pull_code`), a small integer or a server clock. The three O2(a)
// project-level columns (负责人 / 备注 / 计划完成) are free text BY DESIGN and are written only by the
// S3 project-fields route; nothing in S1 writes them, and nothing here reads them back into a
// refusal, an audit row or a log line.
//
// NO `origin` COLUMN (Q3): the old mixed sheet is never registered; every row names a sheet THIS
// plugin created. NO workspace dimension, as with 084.
//
// THE LIFECYCLE (S4, ADR §6, register R-38): `archive` and `restore` are the only two state
// transitions, and archiving REPLACES deletion (Q2): neither touches the sheet, its grants, its rows,
// the confirmation ledger or the handoff cursor — they change THIS row's `status` and its outcome
// columns, nothing else, so they need no host port at all. Each runs in ONE transaction under the
// same per-tenant advisory lock `create` takes, reads the row FOR UPDATE, refuses a transition whose
// precondition does not hold (typed 409, never a silent no-op), and writes with a compare-and-set
// `where` that repeats the precondition. Migration 087's CHECK ties `archived_at` to the status, so
// archive sets it and restore clears it in the same statement.

const crypto = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const {
  readRegisteredMaterialChangeRules,
  parseMaterialChangeRules,
  parseMaterialChangeRulesHistory,
  MATERIAL_CHANGE_RULES_HISTORY_LIMIT,
} = require('./stock-preparation-material-change-rules.cjs')
const {
  RULE_PLAN_TABLE,
  RULE_PLAN_LIMIT,
  isRulePlanId,
  planDigest,
  rowToRulePlan,
  ruleOrigin,
  copyPlanIntoRules,
} = require('./stock-preparation-material-rule-plans.cjs')

const PROJECT_TARGET_TABLE = 'integration_stock_prep_project_target'
// The two unique indexes migration 087 installs. The scope index is the one the create race lands on.
const SCOPE_CONSTRAINT = 'uniq_integration_stock_prep_project_target_scope'
const SHEET_CONSTRAINT = 'uniq_integration_stock_prep_project_target_sheet'

const PROJECT_TARGET_STATUSES = Object.freeze(['active', 'archived'])

// E1 (S1 fix round 1): the per-tenant advisory-lock key `create` takes before it counts. The cap
// (200 rows per tenant, archived included) used to be count-then-insert in two autocommit
// statements, so N concurrent creates that all counted 199 all inserted; a 199-row probe with three
// concurrent creates ended at 202. Under `pg_advisory_xact_lock` the count and the insert of one
// tenant run one at a time, and the lock is released with the transaction.
const PROJECT_TARGET_CREATE_LOCK_PREFIX = 'stock-prep-project-target:'
const MATERIAL_RULES_ACCESS_TIMEOUT_MS = 2000

// S4: the three typed refusals of a lifecycle transition. ABSENT is the resolver's own code (the same
// fact, the same words); the other two are distinct so a client can say "someone already archived it"
// / "it is not archived" instead of a generic conflict.
const PROJECT_TARGET_ABSENT_CODE = 'STOCK_PREPARATION_PROJECT_ABSENT'
// S4 fix round 1: the resolver's own code for "archived" — the create replay answers it when the row
// flipped to archived after the route's first read.
const PROJECT_TARGET_ARCHIVED_CODE = 'STOCK_PREPARATION_PROJECT_ARCHIVED'
const PROJECT_TARGET_ALREADY_ARCHIVED_CODE = 'STOCK_PREPARATION_PROJECT_ALREADY_ARCHIVED'
const PROJECT_TARGET_NOT_ARCHIVED_CODE = 'STOCK_PREPARATION_PROJECT_NOT_ARCHIVED'

// S3 (ADR §5 O2(a), register R-37): THE THREE PROJECT-LEVEL COLUMNS, a CLOSED whitelist. These are
// the only free-text columns of the registry and `updateProjectFields` is the only writer; a fourth
// key is a 400 at the route and a throw here, never a silent extra column. Length caps bound what a
// cell may carry (the overview projects them into a sheet column, so they must stay cell-sized).
const PROJECT_FIELD_KEYS = Object.freeze(['responsibleLabel', 'note', 'plannedFinishOn'])
const PROJECT_FIELD_COLUMNS = Object.freeze({
  responsibleLabel: 'responsible_label',
  note: 'note',
  plannedFinishOn: 'planned_finish_on',
})
const PROJECT_FIELD_TEXT_LIMITS = Object.freeze({ responsibleLabel: 80, note: 500 })
const PROJECT_FIELDS_INVALID_CODE = 'STOCK_PREPARATION_PROJECT_FIELDS_INVALID'
const PROJECT_FIELDS_CONFLICT_CODE = 'STOCK_PREPARATION_PROJECT_FIELDS_CONFLICT'
// `planned_finish_on` is a DATE column: a calendar day, never a timestamp, never free text.
const PLANNED_FINISH_ON_PATTERN = /^\d{4}-\d{2}-\d{2}$/
// S3 fix round 1 (R13): the two free texts are single-line cell values. C0 / DEL / C1 control characters
// (NUL included) and the two Unicode line / paragraph separators are refused (typed 400, the field named,
// the value never echoed) — they would otherwise travel into a sheet cell, a CSV / xlsx export and a log
// viewer as invisible or line-breaking bytes.
const PROJECT_FIELD_CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/

// S3: the closed outcome enum the DB CHECK admits on `last_pull_outcome`, and the shape a
// `last_pull_code` must have (a closed error code — the same shape the pack-install wrapper admits —
// never a message, never a value).
//
// G1 field defect (R67): `failed` — an apply that RAN and wrote fewer rows than it planned (every row,
// or some, refused by the target: `counts.failed > 0`) is no longer stamped `applied`. Migration 087's
// CHECK admitted only the first three; the Kysely migration
// zzzz20261015090000_admit_stock_prep_project_target_failed_pull_outcome re-creates it with `failed`
// (its down() refuses while a `failed` row exists). Until that migration has run, a `failed` stamp is
// refused by the database and — like every stamp — logged and swallowed; the pull's answer stands.
const PROJECT_TARGET_PULL_OUTCOMES = Object.freeze(['applied', 'previewed', 'refused', 'failed'])
const PROJECT_TARGET_PULL_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/
// S3 fix round 1 (R10): what a refusal whose code does not have error-code shape is recorded as. The
// stamp never throws over a shape it was handed — it records this closed word instead (the route logs it).
const PROJECT_TARGET_PULL_CODE_UNKNOWN = 'UNKNOWN'
// Two codes the pages read (the web keeps the same two words in projectPosture.ts). With `failed`: a write, ordinary or in
// the background, has started and has not ended (the stored word is older than the ordinary mark).
// With `previewed`: the pull stopped on rows that need a decision, so nothing was written.
const PROJECT_TARGET_PULL_CODE_WRITE_UNFINISHED = 'STOCK_PREP_LARGE_WRITE_UNFINISHED'
const PROJECT_TARGET_PULL_CODE_HELD = 'STOCK_PREP_PULL_HELD'

// S3 fix round 1 (R3 / R5): the per-tenant advisory-lock key every WRITE of the project overview takes —
// the full refresh and the per-event row update alike — so two writers of one tenant's overview never
// interleave their read-then-create. A key of its own (not the registry's create/archive key): the
// overview write makes host calls while it holds the lock, and registry transitions must not wait on it.
const PROJECT_OVERVIEW_LOCK_PREFIX = 'stock-prep-project-overview:'

// What each built-in plan does before anyone changes it, for telling an adjusted plan from an untouched one.
// The editor owns these defaults (materialDisposition.ts, materialRuleOptions.ts); materialChangeRules.spec.ts
// compares every choice against them. Anything not listed is 'must' for a level and 'keep' for a manual column.
const PLAN_LEVEL_DEFAULTS = Object.freeze({
  std: Object.freeze({ added: 'auto', version_changed: 'warn', parent_changed: 'warn', name_changed: 'warn' }),
  custom: Object.freeze({}),
  spare: Object.freeze({ added: 'auto', version_changed: 'log', parent_changed: 'log', name_changed: 'log' }),
})
const PLAN_ACTION_DEFAULTS = Object.freeze({
  std: Object.freeze({ quantity_increase: 'supplement', added: 'append', designer_changed: 'log', remark_changed: 'log' }),
  custom: Object.freeze({ designer_changed: 'log', remark_changed: 'warn' }),
  spare: Object.freeze({ quantity_increase: 'independent', added: 'append', designer_changed: 'log', remark_changed: 'log' }),
})
const PLAN_MANUAL_DEFAULTS = Object.freeze({ arrival_date: 'reconfirm', warehouse_status: 'initialize' })

/** Does this plan act differently from the built-in it is based on? Choosing the default again does not count. */
function materialChangePlanAdjusted(plan) {
  const differs = (choices, defaults, otherwise) =>
    Object.entries(choices || {}).some(([key, choice]) => choice !== (defaults[key] || otherwise))
  return differs(plan.overrides, PLAN_LEVEL_DEFAULTS[plan.preset], 'must')
    || differs(plan.actions, PLAN_ACTION_DEFAULTS[plan.preset], 'choose')
    || differs(plan.manual, PLAN_MANUAL_DEFAULTS, 'keep')
}

class StockPreparationProjectTargetStoreError extends Error {
  constructor(status, code, message, details = {}) {
    super(message)
    this.name = 'StockPreparationProjectTargetStoreError'
    this.status = status
    this.code = code
    this.details = details
  }
}

// Limit the wait for a membership verdict, including on older hosts that
// borrow a second connection. A late approval cannot resume the write.
// This does not cancel a database query or bound the time needed to roll back.
async function requireMaterialRulesAccess(recheckAccess) {
  let timer
  try {
    const approved = await Promise.race([
      recheckAccess(),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), MATERIAL_RULES_ACCESS_TIMEOUT_MS) }),
    ])
    if (approved !== true) {
      throw new StockPreparationProjectTargetStoreError(403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED', 'could not verify membership in the original tenant')
    }
  } finally {
    clearTimeout(timer)
  }
}

// Which shared plan was last copied into a sheet, at which version, and what was copied. Set and cleared together.
const NO_RULE_PLAN = Object.freeze({
  material_rule_plan_id: null,
  material_rule_plan_version: null,
  material_rule_plan_digest: null,
})
// Why a shared plan was not copied into a sheet (copyPlanIntoRules).
const RULE_PLAN_REFUSALS = Object.freeze({
  sheet_changed: [409, 'STOCK_PREP_RULE_PLAN_SHEET_CHANGED', 'the sheet has changes of its own that applying this plan would replace'],
  name_clash: [409, 'STOCK_PREP_RULE_PLAN_SHEET_NAME_CLASH', 'the sheet already has another copy with the name of this plan'],
  builtin_clash: [409, 'STOCK_PREP_RULE_PLAN_SHEET_BUILTIN_CLASH', 'the sheet has a renamed built-in plan with the name of this plan'],
  sheet_full: [409, 'STOCK_PREP_RULE_PLAN_SHEET_FULL', 'the sheet has no room for another copy'],
  internal: [500, 'STOCK_PREP_RULE_PLAN_CORRUPT', 'the shared plan could not be copied into the sheet'],
})

function rulePlansUnavailable() {
  return new StockPreparationProjectTargetStoreError(501, 'STOCK_PREP_RULE_PLAN_UNAVAILABLE', 'shared plans are unavailable on this server')
}

// Postgres unique-violation routing, same idiom as the handoff and source-binding stores.
function isUniqueViolation(error, constraint) {
  return Boolean(error) && error.code === '23505' && (!constraint || error.constraint === constraint)
}

function optionalString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function requiredString(value, field) {
  const normalized = optionalString(value)
  if (!normalized) {
    throw new StockPreparationProjectTargetStoreError(422, 'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID', `${field} is required`, { field })
  }
  return normalized
}

function firstRow(result) {
  if (Array.isArray(result)) return result[0] || null
  if (result && Array.isArray(result.rows)) return result.rows[0] || null
  return null
}

function allRows(result) {
  if (Array.isArray(result)) return result
  if (result && Array.isArray(result.rows)) return result.rows
  return []
}

function isoOrNull(value) {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

/**
 * The public projection of a row. HANDLES AND ENUMS ONLY: the three free-text project-level columns
 * are deliberately NOT projected here — S3's project-fields route projects them on its own read, so
 * no S1 surface (the GET target, the list, the preflight) can carry them by accident.
 */
function rowToPublicTarget(row) {
  if (!row) return null
  return {
    targetId: row.id,
    tenantId: row.tenant_id,
    projectNo: row.project_no,
    sheetId: row.sheet_id,
    objectId: row.object_id,
    status: row.status,
    createdBy: row.created_by ?? null,
    createdAt: isoOrNull(row.created_at),
    archivedAt: isoOrNull(row.archived_at),
    restoredAt: isoOrNull(row.restored_at),
    updatedAt: isoOrNull(row.updated_at),
    lastPullAt: isoOrNull(row.last_pull_at),
    lastPullOutcome: row.last_pull_outcome ?? null,
    lastPullCode: row.last_pull_code ?? null,
    rowCount: intOrNull(row.row_count),
    activeRowCount: intOrNull(row.active_row_count),
    countsBounded: row.counts_bounded === null || row.counts_bounded === undefined ? null : Boolean(row.counts_bounded),
    // S3: the three remaining bounded counts the overview projects (ADR §1.2 / §5).
    missingComponentsCount: intOrNull(row.missing_components_count),
    procurementOpenCount: intOrNull(row.procurement_open_count),
    warehouseOpenCount: intOrNull(row.warehouse_open_count),
    countsAt: isoOrNull(row.counts_at),
  }
}

function intOrNull(value) {
  if (value === null || value === undefined) return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/**
 * 备料分批拉取第一期 step 3 PR B (migration 101) — THE PILOT PROJECTION, kept APART from
 * `rowToPublicTarget` on purpose: the public target is what every S1–S4 surface answers and it must stay
 * byte-identical to what it answered before the pilot columns existed; the pilot state is read by the
 * lane gates, the readiness route and the step-4 governance consult, and by nothing else.
 *
 * COLUMN TOLERANCE (step-4 design §12): a row read on a database where migration 101 has NOT run carries
 * no `pilot_enabled_at` key at all (`SELECT *`), and that reads as NOT pilot — nothing could have been
 * enabled there. A read that FAILS is the caller's `unreadable` (the store throws; it never answers
 * "not pilot" for a failure). Handles, enums, a server clock and an integer only.
 */
function rowToPilotState(row) {
  if (!row) return null
  const enabledAt = row.pilot_enabled_at
  const pilot = enabledAt !== undefined && enabledAt !== null
  return {
    tenantId: row.tenant_id,
    projectNo: row.project_no,
    sheetId: row.sheet_id,
    objectId: row.object_id,
    status: row.status,
    pilot,
    pilotEnabledAt: pilot ? isoOrNull(enabledAt) : null,
    pilotEnabledBy: pilot ? (row.pilot_enabled_by ?? null) : null,
    pilotReadinessVersion: pilot ? intOrNull(row.pilot_readiness_version) : null,
  }
}

// PR B: the CAS of `markPilotEnabled` found the row moved between the FOR UPDATE read and the update —
// impossible under the per-tenant advisory lock, so it is a typed 409 rather than a silent retry.
const PROJECT_TARGET_PILOT_STATE_MOVED_CODE = 'STOCK_PREP_PILOT_STATE_MOVED'
// SQLSTATE 42P01 undefined_table: the ONE failure `probeTableReadable` reports by name (values-free).
const UNDEFINED_TABLE_SQLSTATE = '42P01'

/**
 * A DATE column as the calendar day it holds (`YYYY-MM-DD`), or null.
 *
 * S3 fix round 1 (R2): node-postgres parses a DATE as LOCAL midnight (`new Date(y, m - 1, d)`,
 * postgres-date), so the old `toISOString().slice(0, 10)` handed back the PREVIOUS day on every host east
 * of UTC (Asia/Shanghai: local midnight is 16:00Z the day before). The day is read from the LOCAL calendar
 * components — the exact inverse of that parse, in any process time zone — and never goes through UTC.
 * (The plugin's db helper is `SELECT *` only, so a `::text` projection is not available here; a host
 * whose driver hands DATE back as text takes the string branch.) Anything that is not a real calendar day
 * — `Infinity` for PostgreSQL's 'infinity', a malformed string — reads as null, never as a guess.
 */
function dayOrNull(value) {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null
    const year = value.getFullYear()
    if (year < 1 || year > 9999) return null
    return `${String(year).padStart(4, '0')}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
  }
  const text = String(value)
  return PLANNED_FINISH_ON_PATTERN.test(text) ? text : null
}

/**
 * S3: THE ONE PROJECTION THAT CARRIES THE THREE PROJECT-LEVEL TEXTS (O2(a)). Read by the
 * project-fields routes and by the overview refresh — and by nothing else: `rowToPublicTarget`
 * above deliberately omits them, so no S1 / S4 surface (GET target, the list, a refusal, an audit
 * row) can carry a free-text value by accident.
 */
function rowToProjectFields(row) {
  if (!row) return null
  return {
    projectNo: row.project_no,
    // A re-created project can have the same sheet and empty fields. Bind the edit to this registration.
    registrationVersion: crypto.createHash('sha256').update('project-fields:').update(row.id).digest('hex'),
    status: row.status,
    sheetId: row.sheet_id,
    responsibleLabel: typeof row.responsible_label === 'string' && row.responsible_label ? row.responsible_label : null,
    note: typeof row.note === 'string' && row.note ? row.note : null,
    plannedFinishOn: dayOrNull(row.planned_finish_on),
    projectFieldsUpdatedBy: row.project_fields_updated_by ?? null,
    projectFieldsUpdatedAt: isoOrNull(row.project_fields_updated_at),
  }
}

/**
 * S3: normalize ONE project-fields patch against the closed whitelist. Returns the column set to
 * write (at least one key). Each value: a trimmed string within its cap, `null` (= clear), or — for
 * the date — a `YYYY-MM-DD` calendar day that really exists. An unknown key, an empty patch, an
 * over-long text or a malformed day is a typed 422 that names the FIELD and never echoes the value.
 */
function normalizeProjectFieldValues(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new StockPreparationProjectTargetStoreError(422, PROJECT_FIELDS_INVALID_CODE, 'project fields must be an object', { field: 'body' })
  }
  const set = {}
  const changed = []
  for (const key of Object.keys(input)) {
    if (!PROJECT_FIELD_KEYS.includes(key)) {
      throw new StockPreparationProjectTargetStoreError(422, PROJECT_FIELDS_INVALID_CODE, 'unknown project field', { field: key })
    }
  }
  for (const key of PROJECT_FIELD_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue
    const raw = input[key]
    let value = null
    if (raw !== null && raw !== undefined) {
      if (typeof raw !== 'string') {
        throw new StockPreparationProjectTargetStoreError(422, PROJECT_FIELDS_INVALID_CODE, 'project field must be a string or null', { field: key })
      }
      const trimmed = raw.trim()
      if (trimmed) {
        if (key === 'plannedFinishOn') {
          // S3 fix round 1 (R2): year 0000 is not a day PostgreSQL can store as given (there is no year 0
          // AD); the shape, the year floor and the round trip are checked BEFORE any IO.
          if (!PLANNED_FINISH_ON_PATTERN.test(trimmed) || Number(trimmed.slice(0, 4)) < 1 || Number.isNaN(Date.parse(`${trimmed}T00:00:00Z`)) || new Date(`${trimmed}T00:00:00Z`).toISOString().slice(0, 10) !== trimmed) {
            throw new StockPreparationProjectTargetStoreError(422, PROJECT_FIELDS_INVALID_CODE, 'plannedFinishOn must be a calendar day (YYYY-MM-DD) in year 0001 or later', { field: key })
          }
        } else if (PROJECT_FIELD_CONTROL_CHARACTER_PATTERN.test(raw)) {
          // S3 fix round 1 (R13): tested on the RAW value — a control character is refused even where
          // trimming would have removed it, so what the caller sent is what the rule judged.
          throw new StockPreparationProjectTargetStoreError(400, PROJECT_FIELDS_INVALID_CODE, 'project field must not contain control characters', { field: key, reason: 'control_character' })
        } else if (trimmed.length > PROJECT_FIELD_TEXT_LIMITS[key]) {
          throw new StockPreparationProjectTargetStoreError(422, PROJECT_FIELDS_INVALID_CODE, 'project field exceeds its length limit', { field: key, limit: PROJECT_FIELD_TEXT_LIMITS[key] })
        }
        value = trimmed
      }
    }
    set[PROJECT_FIELD_COLUMNS[key]] = value
    changed.push(key)
  }
  if (changed.length === 0) {
    throw new StockPreparationProjectTargetStoreError(422, PROJECT_FIELDS_INVALID_CODE, 'at least one project field is required', { field: 'body' })
  }
  return { set, changed }
}

function normalizeProjectFieldsPatch(input = {}, expected, expectedRegistrationVersion) {
  const patch = normalizeProjectFieldValues(input)
  if (expected === undefined || typeof expectedRegistrationVersion !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRegistrationVersion)) {
    throw new StockPreparationProjectTargetStoreError(409, 'STOCK_PREPARATION_PROJECT_RELOAD_REQUIRED', '请刷新页面，核对项目信息后再保存。 Refresh the page and check the project details before saving.')
  }
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)
    || Object.keys(expected).length !== patch.changed.length
    || patch.changed.some((key) => !Object.hasOwn(expected, key) || expected[key] === undefined)) {
    throw new StockPreparationProjectTargetStoreError(422, PROJECT_FIELDS_INVALID_CODE, '请刷新页面，核对原值后再保存。 Refresh the page and check the original values before saving.', { field: 'body' })
  }
  return { ...patch, expected: normalizeProjectFieldValues(expected).set }
}

/**
 * S3 fix round 1 (R10): a pull's refusal code as the registry may store it. Absent / blank → null; an
 * error-code-shaped string → itself; anything else (a message, an object, a code built from a value) → the
 * closed word UNKNOWN, with `mapped: true` so the caller can log that a shape was replaced. Pure.
 */
function normalizeProjectPullCode(value) {
  if (value === null || value === undefined) return { code: null, mapped: false }
  if (typeof value !== 'string') return { code: PROJECT_TARGET_PULL_CODE_UNKNOWN, mapped: true }
  const trimmed = value.trim()
  if (!trimmed) return { code: null, mapped: false }
  if (PROJECT_TARGET_PULL_CODE_PATTERN.test(trimmed)) return { code: trimmed, mapped: false }
  return { code: PROJECT_TARGET_PULL_CODE_UNKNOWN, mapped: true }
}

function createStockPreparationProjectTargetStore({ db, idGenerator = crypto.randomUUID, now = () => new Date(), sheetAuthority } = {}) {
  if (
    !db ||
    typeof db.selectOne !== 'function' ||
    typeof db.select !== 'function' ||
    typeof db.insertOne !== 'function' ||
    typeof db.countRows !== 'function' ||
    // E1: `transaction` is REQUIRED, not nice-to-have — `create` serializes its count and insert
    // under a per-tenant advisory lock, and a lock in autocommit guards nothing.
    typeof db.transaction !== 'function'
  ) {
    throw new Error('createStockPreparationProjectTargetStore: scoped db helper (selectOne + select + insertOne + countRows + transaction) is required')
  }

  function scope(input = {}) {
    return {
      tenantId: requiredString(input.tenantId, 'tenantId'),
      // Trimmed exactly as `normalizeActionParameters` trims it (table-actions.cjs), so the registry
      // key and the pull parameter can never differ by whitespace.
      projectNo: requiredString(input.projectNo, 'projectNo'),
    }
  }

  // Every row read below passes here, a list being of one tenant. Where the host requires an organization, a row whose
  // sheet is not its tenant's counts as no row.
  async function ownRows(rows) {
    if (!sheetAuthority || !sheetAuthority.requiresOrganization || rows.length === 0) return rows
    const sheetIds = rows.map((row) => row.sheet_id)
    const own = new Set(await sheetAuthority.sheetsInOrganization({ tenantId: rows[0].tenant_id, sheetIds }))
    return rows.filter((row) => own.has(row.sheet_id))
  }

  async function ownRow(row) {
    return row ? (await ownRows([row]))[0] || null : row
  }

  /** The registry row for this project, or null — `null` is a state (ABSENT), never an error. */
  async function get(input = {}) {
    const { tenantId, projectNo } = scope(input)
    return rowToPublicTarget(await ownRow(await db.selectOne(PROJECT_TARGET_TABLE, { tenant_id: tenantId, project_no: projectNo })))
  }

  // A separate projection keeps names and overrides out of the registry list, audit and overview.
  function materialChangeState(row) {
    if (!row) {
      throw new StockPreparationProjectTargetStoreError(409, PROJECT_TARGET_ABSENT_CODE, 'this project has no matching registered sheet', { field: 'projectNo' })
    }
    const version = row.material_change_rules_version
    if (version === undefined || row.material_change_rules === undefined) {
      throw new StockPreparationProjectTargetStoreError(501, 'STOCK_PREP_MATERIAL_CHANGE_RULES_UNAVAILABLE', 'the project settings migration is required')
    }
    const rules = readRegisteredMaterialChangeRules(row)
    if (!rules || !optionalString(row.id) || !optionalString(row.sheet_id) || !PROJECT_TARGET_STATUSES.includes(row.status)) {
      throw new StockPreparationProjectTargetStoreError(500, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CORRUPT', 'the registered material change settings are invalid')
    }
    return { targetId: row.id, projectNo: row.project_no, sheetId: row.sheet_id, status: row.status, version, rules }
  }

  function materialChangeHistory(row) {
    if (row.material_change_rules_history === undefined) {
      throw new StockPreparationProjectTargetStoreError(501, 'STOCK_PREP_MATERIAL_CHANGE_RULES_UNAVAILABLE', 'the project settings history migration is required')
    }
    const history = parseMaterialChangeRulesHistory(row.material_change_rules_history, row.material_change_rules_version)
    if (!history) {
      throw new StockPreparationProjectTargetStoreError(500, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CORRUPT', 'the registered material change history is invalid')
    }
    return history
  }

  // The private change-plan page and the settings endpoint are separate reads. A project
  // number and even a sheet handle can be reused after recreation. Pin the registration
  // before reading any plan rows, without projecting any of its configuration or history.
  async function registrationRow(input, selectOne = db.selectOne.bind(db)) {
    const { tenantId, projectNo } = scope(input)
    const sheetId = requiredString(input.sheetId, 'sheetId')
    const row = await ownRow(await selectOne(PROJECT_TARGET_TABLE, {
      tenant_id: tenantId, project_no: projectNo, sheet_id: sheetId,
    }))
    if (!row || row.tenant_id !== tenantId || row.project_no !== projectNo || row.sheet_id !== sheetId
      || !optionalString(row.id) || !PROJECT_TARGET_STATUSES.includes(row.status)) return null
    return row
  }

  function activeRegistrationId(row) {
    return row?.status === 'active' ? row.id : null
  }

  async function getActiveRegistrationId(input = {}) {
    return activeRegistrationId(await registrationRow(input))
  }

  // Compare with the registration pinned before reading the decision's holds or change plan.
  // Hold the registration row through the audit commit so an archive cannot slip past it.
  async function getActiveRegistrationIdWithin(input = {}, trx) {
    if (!trx || trx === db || typeof trx.selectOneForUpdate !== 'function') {
      throw new StockPreparationProjectTargetStoreError(501, 'STOCK_PREP_REFRESH_STORE_UNAVAILABLE', 'the decision requires a transaction that can lock its project registration')
    }
    return activeRegistrationId(await registrationRow(input, trx.selectOneForUpdate.bind(trx)))
  }

  async function getMaterialRulesBinding(input = {}) {
    const row = await registrationRow(input)
    if (!row || !Number.isSafeInteger(row.material_change_rules_version) || row.material_change_rules_version < 0) return null
    return { projectNo: row.project_no, sheetId: row.sheet_id, targetId: row.id, version: row.material_change_rules_version, status: row.status }
  }

  async function getMaterialChangeRules(input = {}) {
    const { tenantId, projectNo } = scope(input)
    const sheetId = requiredString(input.sheetId, 'sheetId')
    const row = await ownRow(await db.selectOne(PROJECT_TARGET_TABLE, {
      tenant_id: tenantId, project_no: projectNo, sheet_id: sheetId,
    }))
    const state = materialChangeState(row)
    return input.includeHistory === true ? { ...state, history: materialChangeHistory(row) } : state
  }

  // Which plan each of this tenant's sheets uses, in one query. The plan's name and whether it was changed:
  // no levels, choices or history. A damaged document marks its own row, and the other rows are still listed.
  // A second query reads the shared plans, only when one was copied into some sheet (`origin`).
  async function listMaterialChangeRulesUsage(input = {}) {
    const tenantId = requiredString(input.tenantId, 'tenantId')
    const rows = await tenantRows(tenantId)
    const sharedPlans = new Map()
    if (rows.some(row => optionalString(row.material_rule_plan_id))) {
      for (const row of allRows(await db.select(RULE_PLAN_TABLE, { where: { tenant_id: tenantId }, limit: RULE_PLAN_LIMIT }))) {
        sharedPlans.set(row.id, rowToRulePlan(row))
      }
    }
    // An archived registration of the same sheet counts too: the sheet no longer identifies one project.
    const registrations = new Map()
    for (const row of rows) if (row.sheet_id) registrations.set(row.sheet_id, (registrations.get(row.sheet_id) || 0) + 1)
    return rows.map(row => {
      let state = null
      try {
        state = materialChangeState(row)
      } catch (error) {
        if (error?.code !== 'STOCK_PREP_MATERIAL_CHANGE_RULES_CORRUPT') throw error
      }
      return {
        projectNo: row.project_no,
        targetId: optionalString(row.id),
        sheetId: optionalString(row.sheet_id) || null,
        status: PROJECT_TARGET_STATUSES.includes(row.status) ? row.status : null,
        shared: registrations.get(row.sheet_id) > 1,
        readable: state !== null,
        version: state ? state.version : null,
        plan: state ? {
          name: state.rules.active.name,
          preset: state.rules.active.preset,
          adjusted: materialChangePlanAdjusted(state.rules.active),
        } : null,
        copies: state ? state.rules.saved.map(copy => copy.name) : [],
        origin: ruleOrigin(row, state?.rules.active, sharedPlans.get(row.material_rule_plan_id)),
      }
    })
  }

  async function updateMaterialChangeRules(input = {}) {
    const { tenantId, projectNo } = scope(input)
    const { expectedTargetId, expectedVersion, recheckAccess, onUpdated } = input
    const rules = parseMaterialChangeRules(input.rules)
    if (!rules || !optionalString(expectedTargetId) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
      throw new StockPreparationProjectTargetStoreError(400, 'STOCK_PREP_MATERIAL_CHANGE_RULES_INVALID', '规则或版本无效，请刷新页面后重试。')
    }
    if (typeof recheckAccess !== 'function' || typeof onUpdated !== 'function') {
      throw new StockPreparationProjectTargetStoreError(501, 'STOCK_PREP_MATERIAL_CHANGE_RULES_UNAVAILABLE', 'the settings transaction requires access and audit callbacks')
    }
    return writeMaterialRules({ tenantId, projectNo, expectedTargetId, expectedVersion, recheckAccess, onUpdated }, async (_trx, row, current) => {
      // Older editors can replace a saved copy by name when restoring history. They can still
      // activate or append a plan if every existing copy stays intact.
      if (input.editorVersion !== 2 && current.rules.saved.some((copy, i) => !isDeepStrictEqual(copy, rules.saved[i]))) {
        throw new StockPreparationProjectTargetStoreError(409, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT', '请刷新页面后再修改已有副本。')
      }
      if (isDeepStrictEqual(current.rules, rules)) return null
      // A sheet that now works from another plan no longer follows the shared one. An edit under the same name does.
      const leaves = optionalString(row.material_rule_plan_id)
        && rules.active.name.toLowerCase() !== current.rules.active.name.toLowerCase()
      return leaves ? { rules, columns: NO_RULE_PLAN } : { rules }
    })
  }

  /**
   * Copy a shared plan into one sheet and make it that sheet's active plan. The caller names the plan and the
   * version it saw. The content comes from the plan's own row, locked until this commits, so an edit running
   * at the same moment is copied completely or not at all. What the sheet changed itself is replaced only with
   * `replaceExisting` (copyPlanIntoRules). Applying what is already there writes and audits nothing.
   *
   * Lock order, everywhere: the tenant's target lock, the registration row, the plan row. The library's own
   * saves never take the target lock. Access is confirmed after the registration row and again after the plan row.
   */
  async function applyMaterialRulePlan(input = {}) {
    const { tenantId, projectNo } = scope(input)
    const { expectedTargetId, expectedVersion, planId, expectedPlanVersion, replaceExisting, recheckAccess, onUpdated } = input
    if (!optionalString(expectedTargetId) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || !isRulePlanId(planId)
      || !Number.isSafeInteger(expectedPlanVersion) || expectedPlanVersion < 1 || typeof replaceExisting !== 'boolean') {
      throw new StockPreparationProjectTargetStoreError(400, 'STOCK_PREP_RULE_PLAN_REQUEST_INVALID', 'invalid shared plan request')
    }
    if (typeof recheckAccess !== 'function' || typeof onUpdated !== 'function') throw rulePlansUnavailable()
    let outcome
    const state = await writeMaterialRules({ tenantId, projectNo, expectedTargetId, expectedVersion, recheckAccess, onUpdated }, async (trx, row, current) => {
      if (row.material_rule_plan_id === undefined) throw rulePlansUnavailable()
      let planRow
      try {
        planRow = await trx.selectOneForUpdate(RULE_PLAN_TABLE, { tenant_id: tenantId, id: planId })
      } catch (error) {
        throw error?.code === UNDEFINED_TABLE_SQLSTATE ? rulePlansUnavailable() : error
      }
      // The library may have held this row for a while, so the check made before the wait no longer counts.
      // Ask again before answering anything about the plan.
      await requireMaterialRulesAccess(recheckAccess)
      if (!planRow) {
        throw new StockPreparationProjectTargetStoreError(409, 'STOCK_PREP_RULE_PLAN_ABSENT', 'this shared plan does not exist')
      }
      const shared = rowToRulePlan(planRow)
      if (shared.version !== expectedPlanVersion) {
        throw new StockPreparationProjectTargetStoreError(409, 'STOCK_PREP_RULE_PLAN_CONFLICT', 'the shared plan changed, reload before applying it')
      }
      if (shared.status !== 'active') {
        throw new StockPreparationProjectTargetStoreError(409, 'STOCK_PREP_RULE_PLAN_RETIRED', 'restore the retired shared plan before applying it')
      }
      if (!shared.plan) {
        throw new StockPreparationProjectTargetStoreError(500, 'STOCK_PREP_RULE_PLAN_CORRUPT', 'the shared plan cannot be read')
      }
      const copied = copyPlanIntoRules({
        rules: current.rules,
        origin: optionalString(row.material_rule_plan_id) ? { planId: row.material_rule_plan_id, digest: row.material_rule_plan_digest } : null,
        planId,
        plan: shared.plan,
        replaceExisting,
      })
      if (copied.refusal) throw new StockPreparationProjectTargetStoreError(...RULE_PLAN_REFUSALS[copied.refusal])
      const { rules, replaced } = copied
      const columns = { material_rule_plan_id: planId, material_rule_plan_version: shared.version, material_rule_plan_digest: planDigest(shared.plan) }
      outcome = { replaced, origin: ruleOrigin(columns, rules.active, shared) }
      if (isDeepStrictEqual(current.rules, rules) && holdsColumns(row, columns)) return null
      return { rules, columns, event: { planId, planVersion: shared.version, replaced } }
    })
    return { ...state, ...outcome }
  }

  function holdsColumns(row, columns) {
    return Object.entries(columns).every(([column, value]) => row[column] === value)
  }

  // The only writer of a sheet's rules. `decide(trx, row, current)` runs under both locks, once the caller's
  // access, the registration and its version are confirmed. It returns null when there is nothing to change, or
  // { rules, columns, event }: the new document, more columns for the same statement and more audit handles.
  async function writeMaterialRules({ tenantId, projectNo, expectedTargetId, expectedVersion, recheckAccess, onUpdated }, decide) {
    const conflict = () => new StockPreparationProjectTargetStoreError(409, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT', 'the registration or settings changed, reload before saving')
    return db.transaction(async (trx) => {
      // A tenant lock can wait longer than a user's membership lasts. When the
      // directory shares this transaction, it must see a fresh statement snapshot
      // after both locks, never a repeatable-read snapshot taken before the wait.
      if (typeof trx?.setTransactionIsolationLevel !== 'function') {
        throw new StockPreparationProjectTargetStoreError(501, 'STOCK_PREP_MATERIAL_CHANGE_RULES_UNAVAILABLE', 'the settings transaction cannot establish its isolation level')
      }
      await trx.setTransactionIsolationLevel('read committed')
      await trx.advisoryXactLock(`${PROJECT_TARGET_CREATE_LOCK_PREFIX}${tenantId}`)
      const key = { tenant_id: tenantId, project_no: projectNo }
      const row = await ownRow(await trx.selectOneForUpdate(PROJECT_TARGET_TABLE, key))
      await requireMaterialRulesAccess(recheckAccess)
      const current = materialChangeState(row)
      if (current.status !== 'active') {
        throw new StockPreparationProjectTargetStoreError(409, PROJECT_TARGET_ARCHIVED_CODE, 'restore the archived sheet before changing its rules', { field: 'projectNo' })
      }
      // Even an unchanged submission must belong to this registration and this revision.
      if (current.targetId !== expectedTargetId || current.version !== expectedVersion) throw conflict()
      const change = await decide(trx, row, current)
      if (!change) return { ...current, written: false }
      const { rules, columns = {}, event = {} } = change
      // Copy-only edits still advance the revision. Retain the active plan for that revision,
      // without the saved copies. The parser returns an independent array, safe to trim here.
      const history = materialChangeHistory(row)
      if (current.version > 0) {
        history.unshift({ version: current.version, active: current.rules.active })
        if (history.length > MATERIAL_CHANGE_RULES_HISTORY_LIMIT) history.pop()
      }
      const version = expectedVersion + 1
      const updated = firstRow(await trx.updateRow(
        PROJECT_TARGET_TABLE,
        {
          material_change_rules: rules,
          material_change_rules_version: version,
          material_change_rules_history: history,
          updated_at: now(),
          ...columns,
        },
        { ...key, id: expectedTargetId, sheet_id: current.sheetId, status: 'active', material_change_rules_version: expectedVersion },
      ))
      if (!updated) throw conflict()
      const result = materialChangeState(updated)
      // A shorter window can be valid after migration, but RETURNING must confirm the full change.
      if (updated.tenant_id !== tenantId || result.projectNo !== projectNo || result.targetId !== expectedTargetId
        || result.sheetId !== current.sheetId || result.status !== 'active' || result.version !== version
        || !isDeepStrictEqual(result.rules, rules) || !isDeepStrictEqual(updated.material_change_rules_history, history)
        || !holdsColumns(updated, columns)) {
        throw new StockPreparationProjectTargetStoreError(500, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CORRUPT', 'could not verify the saved material change settings')
      }
      await onUpdated(trx, { targetId: result.targetId, projectNo, sheetId: result.sheetId, version, ...event })
      return { ...result, written: true }
    }).catch(error => {
      // The project deletion fence raises lock_not_available. Never retry a write
      // against a registration which might disappear while we wait.
      if (error?.code === '55P03') throw conflict()
      throw error
    })
  }

  async function tenantRows(tenantId) {
    return ownRows(allRows(await db.select(PROJECT_TARGET_TABLE, {
      where: { tenant_id: tenantId },
      orderBy: ['created_at', 'ASC'],
      limit: 1000,
    })))
  }

  /** Every row of this tenant (active and archived), oldest first. The 200-row cap counts both. */
  async function list(input = {}) {
    return (await tenantRows(requiredString(input.tenantId, 'tenantId'))).map(rowToPublicTarget)
  }

  // A registration whose sheet is not its tenant's reads as no row (ownRows), but it is kept: it still counts against the cap
  // and holds its project number until it is repaired. These two say so, and answer nothing without that requirement.
  async function holdsUnusableRegistration(input = {}) {
    const { tenantId, projectNo } = scope(input)
    if (!sheetAuthority || !sheetAuthority.requiresOrganization) return false
    const row = await db.selectOne(PROJECT_TARGET_TABLE, { tenant_id: tenantId, project_no: projectNo })
    return Boolean(row) && !(await ownRow(row))
  }

  async function countUnusableRegistrations(input = {}) {
    const tenantId = requiredString(input.tenantId, 'tenantId')
    if (!sheetAuthority || !sheetAuthority.requiresOrganization) return 0
    const registered = await db.countRows(PROJECT_TARGET_TABLE, { tenant_id: tenantId })
    return Math.max(0, registered - (await tenantRows(tenantId)).length)
  }

  /** Registered rows of this tenant, archived INCLUDED — an archived sheet is still a live sheet. */
  async function count(input = {}) {
    const tenantId = requiredString(input.tenantId, 'tenantId')
    return db.countRows(PROJECT_TARGET_TABLE, { tenant_id: tenantId })
  }

  /** The per-tenant cap `create` enforces under its lock: a positive integer, or null for no cap. */
  function normalizeCap(value) {
    if (value === undefined || value === null) return null
    if (!Number.isInteger(value) || value < 1) {
      throw new StockPreparationProjectTargetStoreError(422, 'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID', 'maxPerTenant must be a positive integer', { field: 'maxPerTenant' })
    }
    return value
  }

  /**
   * Register a freshly provisioned sheet as this project's 备料表.
   *
   * THE UNIQUE INDEX IS THE ARBITER. Two pullers who both read ABSENT and both provision land here
   * together; the sheet id is deterministic (derived from (staging project, objectId)), so both
   * provisioned the SAME sheet and only the registry insert can disagree. The loser's 23505 becomes a
   * typed 409 `STOCK_PREPARATION_PROJECT_TARGET_EXISTS` rather than a second row — pinned by the
   * store suite with a db whose insert raises the violation, and by the real-DB suite with two
   * concurrent creates against PostgreSQL.
   *
   * THE CAP IS ENFORCED HERE, UNDER A LOCK (E1). `maxPerTenant` (the route passes the 200-row cap)
   * is checked inside ONE transaction that first takes the tenant's advisory lock, then counts, then
   * inserts — so two creates for DIFFERENT projects of a tenant sitting at the cap cannot both read
   * "one below" and both land. The route's own pre-count stays (it refuses before provisioning a
   * sheet); this one is the authority. Order pinned by the store suite: transaction → lock → count →
   * insert, all on the transaction handle.
   */
  async function create(input = {}) {
    const { tenantId, projectNo } = scope(input)
    const sheetId = requiredString(input.sheetId, 'sheetId')
    const objectId = requiredString(input.objectId, 'objectId')
    const createdBy = optionalString(input.createdBy)
    const maxPerTenant = normalizeCap(input.maxPerTenant)
    try {
      return await db.transaction(async (trx) => {
        if (!trx || typeof trx.advisoryXactLock !== 'function') {
          throw new Error('createStockPreparationProjectTargetStore: the transaction handle must expose advisoryXactLock')
        }
        await trx.advisoryXactLock(`${PROJECT_TARGET_CREATE_LOCK_PREFIX}${tenantId}`)
        if (maxPerTenant !== null) {
          const registered = await trx.countRows(PROJECT_TARGET_TABLE, { tenant_id: tenantId })
          if (registered >= maxPerTenant) {
            throw new StockPreparationProjectTargetStoreError(
              409,
              'STOCK_PREPARATION_PROJECT_TARGET_LIMIT',
              `this tenant already has ${maxPerTenant} registered stock-preparation project sheets (archived included)`,
              { limit: maxPerTenant },
            )
          }
        }
        const row = firstRow(await trx.insertOne(PROJECT_TARGET_TABLE, {
          id: idGenerator(),
          tenant_id: tenantId,
          project_no: projectNo,
          sheet_id: sheetId,
          object_id: objectId,
          status: 'active',
          created_by: createdBy,
        }))
        return rowToPublicTarget(row)
      })
    } catch (error) {
      if (isUniqueViolation(error, SCOPE_CONSTRAINT) || isUniqueViolation(error, SHEET_CONSTRAINT)) {
        throw new StockPreparationProjectTargetStoreError(
          409,
          'STOCK_PREPARATION_PROJECT_TARGET_EXISTS',
          'this project already has a registered stock-preparation sheet',
          { field: 'projectNo' },
        )
      }
      throw error
    }
  }

  /**
   * ONE lifecycle transition (S4). Order pinned by the store suite: transaction → the tenant's
   * advisory lock (the SAME key `create` takes) → pin the route's lease → the registration FOR
   * UPDATE → the precondition → the compare-and-set update, all on the transaction handle.
   *
   * A recreated project can reuse both the number and the sheet. Check the confirmed registration
   * on the locked row before its status, then repeat both predicates in the update.
   *
   * THE CAP IS NOT RE-CHECKED (restore): the row already counts against the 200 — `count` includes
   * archived rows — so moving it back to active changes nothing the cap measures.
   */
  async function transition(input, { from, conflictCode, conflictMessage, set }) {
    const { tenantId, projectNo } = scope(input)
    const actorId = optionalString(input.actorId)
    const at = now()
    return db.transaction(async (trx) => {
      if (!trx || typeof trx.advisoryXactLock !== 'function' || typeof trx.selectOneForUpdate !== 'function' || typeof trx.updateRow !== 'function') {
        throw new Error('createStockPreparationProjectTargetStore: the transaction handle must expose advisoryXactLock, selectOneForUpdate and updateRow')
      }
      await trx.advisoryXactLock(`${PROJECT_TARGET_CREATE_LOCK_PREFIX}${tenantId}`)
      // Same row order as selected dispatch. Never acquire a lease while holding the registry row.
      const { fence } = input
      if (fence) await fence.holderWithin(trx)
      const key = { tenant_id: tenantId, project_no: projectNo }
      const current = await ownRow(await trx.selectOneForUpdate(PROJECT_TARGET_TABLE, key))
      if (current && (!optionalString(input.expectedTargetId) || current.id !== input.expectedTargetId)) {
        throw new StockPreparationProjectTargetStoreError(409, 'STOCK_PREPARATION_PROJECT_TARGET_REPLACED', 'the project was recreated. Reopen it before confirming', { field: 'expectedTargetId' })
      }
      if (!current || (fence && (current.sheet_id !== fence.sheetId || current.object_id !== fence.objectId))) {
        throw new StockPreparationProjectTargetStoreError(409, PROJECT_TARGET_ABSENT_CODE, 'this project has no registered stock-preparation sheet', { field: 'projectNo' })
      }
      if (current.status !== from) {
        throw new StockPreparationProjectTargetStoreError(409, conflictCode, conflictMessage, { field: 'projectNo' })
      }
      const updated = firstRow(await trx.updateRow(PROJECT_TARGET_TABLE, set(at, actorId), { ...key, id: current.id, status: from }))
      if (!updated) {
        throw new StockPreparationProjectTargetStoreError(409, conflictCode, conflictMessage, { field: 'projectNo' })
      }
      return rowToPublicTarget(updated)
    })
  }

  /**
   * ARCHIVE (Q2: 归档代替删除). active → archived, `archived_at` / `archived_by` stamped. The sheet is
   * not this store's to touch and it does not: no soft delete, no rename, no grant change.
   */
  async function archive(input = {}) {
    return transition(input, {
      from: 'active',
      conflictCode: PROJECT_TARGET_ALREADY_ARCHIVED_CODE,
      conflictMessage: 'this project\'s stock-preparation sheet is already archived',
      set: (at, actorId) => ({ status: 'archived', archived_at: at, archived_by: actorId, updated_at: at }),
    })
  }

  /**
   * RESTORE. archived → active, `restored_at` / `restored_by` stamped. `archived_at` is cleared in
   * the same statement because migration 087's CHECK ties it to the status; `archived_by` keeps the
   * last archiver as a fact (the audit trail keeps every transition).
   */
  async function restore(input = {}) {
    return transition(input, {
      from: 'archived',
      conflictCode: PROJECT_TARGET_NOT_ARCHIVED_CODE,
      conflictMessage: 'this project\'s stock-preparation sheet is not archived',
      set: (at, actorId) => ({ status: 'active', archived_at: null, restored_at: at, restored_by: actorId, updated_at: at }),
    })
  }

  /**
   * S4 fix round 1 — THE CREATE REPLAY'S GUARD. The create route reads the row OUTSIDE any lock (it
   * must, to choose between the create and the replay leg), so an archive can commit between that
   * read and the replay's heal — which would then re-run the G1 grant (and audit it) and may
   * re-install packs onto an archived sheet. This runs `fn(row)` INSIDE one transaction that first
   * takes the SAME per-tenant advisory lock archive / restore / create take, reads the row FOR
   * UPDATE and refuses unless it is still ACTIVE (409 STOCK_PREPARATION_PROJECT_ARCHIVED; a row gone
   * is ABSENT). The lock is HELD while `fn` runs, so an archive that arrives during the heal waits for
   * it to finish instead of slipping in between the check and the writes. `fn`'s own host writes are
   * not part of this transaction (it only holds the lock); a throw from `fn` propagates.
   */
  async function withActiveRowLocked(input = {}, fn) {
    const { tenantId, projectNo } = scope(input)
    if (typeof fn !== 'function') {
      throw new Error('withActiveRowLocked: a callback is required')
    }
    return db.transaction(async (trx) => {
      if (!trx || typeof trx.advisoryXactLock !== 'function' || typeof trx.selectOneForUpdate !== 'function') {
        throw new Error('createStockPreparationProjectTargetStore: the transaction handle must expose advisoryXactLock and selectOneForUpdate')
      }
      if (input.lockTimeoutMs !== undefined) await trx.setLocalLockTimeout(input.lockTimeoutMs)
      await trx.advisoryXactLock(`${PROJECT_TARGET_CREATE_LOCK_PREFIX}${tenantId}`)
      const current = await ownRow(await trx.selectOneForUpdate(PROJECT_TARGET_TABLE, { tenant_id: tenantId, project_no: projectNo }))
      if (!current) {
        throw new StockPreparationProjectTargetStoreError(409, PROJECT_TARGET_ABSENT_CODE, 'this project has no registered stock-preparation sheet', { field: 'projectNo' })
      }
      if (current.status !== 'active') {
        throw new StockPreparationProjectTargetStoreError(409, PROJECT_TARGET_ARCHIVED_CODE, 'this project\'s stock-preparation sheet was archived; restore it instead of creating a second one', { field: 'projectNo' })
      }
      return fn(rowToPublicTarget(current))
    })
  }

  /**
   * S3 (ADR §5 O2(a); register R-37): WRITE THE PROJECT-LEVEL COLUMNS. The ONLY writer of the three
   * free-text columns. Same discipline as a lifecycle transition: one transaction, the SAME per-tenant
   * advisory lock, the row FOR UPDATE, then the precondition — an absent row is ABSENT, an ARCHIVED
   * row is 409 STOCK_PREPARATION_PROJECT_ARCHIVED (ADR §6 route table: 「项目级列修改 | 同一个 409」)
   * — then a compare-and-set update whose `where` repeats `status: 'active'`. Returns the project
   * fields projection and WHICH keys changed (names only; the route audits the names, never a value).
   */
  async function updateProjectFields(input = {}) {
    const { tenantId, projectNo } = scope(input)
    const actorId = optionalString(input.actorId)
    const { expectedRegistrationVersion } = input
    const { set, changed, expected } = normalizeProjectFieldsPatch(input.fields, input.expected, expectedRegistrationVersion)
    const at = now()
    return db.transaction(async (trx) => {
      if (!trx || typeof trx.advisoryXactLock !== 'function' || typeof trx.selectOneForUpdate !== 'function' || typeof trx.updateRow !== 'function') {
        throw new Error('createStockPreparationProjectTargetStore: the transaction handle must expose advisoryXactLock, selectOneForUpdate and updateRow')
      }
      await trx.advisoryXactLock(`${PROJECT_TARGET_CREATE_LOCK_PREFIX}${tenantId}`)
      const key = { tenant_id: tenantId, project_no: projectNo }
      const current = await ownRow(await trx.selectOneForUpdate(PROJECT_TARGET_TABLE, key))
      if (!current) {
        throw new StockPreparationProjectTargetStoreError(409, PROJECT_TARGET_ABSENT_CODE, 'this project has no registered stock-preparation sheet', { field: 'projectNo' })
      }
      if (current.status !== 'active') {
        throw new StockPreparationProjectTargetStoreError(409, PROJECT_TARGET_ARCHIVED_CODE, 'this project\'s stock-preparation sheet is archived; restore it before changing its project-level fields', { field: 'projectNo' })
      }
      // Compare the same representation as GET (including nullable DATE) under the row lock.
      const fields = rowToProjectFields(current)
      if (fields.registrationVersion !== expectedRegistrationVersion) {
        throw new StockPreparationProjectTargetStoreError(409, 'STOCK_PREPARATION_PROJECT_TARGET_REPLACED', '项目已重新建立，请刷新页面。 The project was recreated. Refresh the page.')
      }
      if (changed.some((key) => fields[key] !== expected[PROJECT_FIELD_COLUMNS[key]])) {
        throw new StockPreparationProjectTargetStoreError(409, PROJECT_FIELDS_CONFLICT_CODE, 'project fields changed since they were read')
      }
      const updated = firstRow(await trx.updateRow(
        PROJECT_TARGET_TABLE,
        { ...set, project_fields_updated_by: actorId, project_fields_updated_at: at, updated_at: at },
        { ...key, id: current.id, status: 'active' },
      ))
      if (!updated) {
        throw new StockPreparationProjectTargetStoreError(409, PROJECT_TARGET_ARCHIVED_CODE, 'this project\'s stock-preparation sheet is archived; restore it before changing its project-level fields', { field: 'projectNo' })
      }
      return { fields: rowToProjectFields(updated), changed }
    })
  }

  /** S3: the project-level columns of ONE row (null when absent). The only read that carries them. */
  async function getProjectFields(input = {}) {
    const { tenantId, projectNo } = scope(input)
    return rowToProjectFields(await ownRow(await db.selectOne(PROJECT_TARGET_TABLE, { tenant_id: tenantId, project_no: projectNo })))
  }

  /** S3: the project-level columns of EVERY row of the tenant, keyed by project number (the overview refresh). */
  async function listProjectFields(input = {}) {
    const tenantId = requiredString(input.tenantId, 'tenantId')
    const rows = await tenantRows(tenantId)
    const out = new Map()
    for (const row of rows) {
      const fields = rowToProjectFields(row)
      if (fields) out.set(fields.projectNo, fields)
    }
    return out
  }

  /**
   * S3 (ADR §1.2 `last_pull_*`): stamp the outcome of ONE pull (dry-run = previewed, apply = applied,
   * a typed refusal = refused + its code; R67: an apply whose target refused rows = failed + the
   * dominant row error code). An archived row may legitimately record the refusal that
   * archiving caused. `missingComponentsCount`, when given, is the run's distinct count (the board's
   * number). Values-free by shape: the outcome is a closed enum, the code must have error-code shape.
   * Returns whether a row was stamped (false = no registry row, or nothing to stamp; never a throw for that).
   *
   * A `previewed` or `refused` pull wrote nothing, so it does not make a table whole that a `failed` write left
   * incomplete. A complete preview or all-skip apply must have started strictly after the failure to clear it
   * without writing. A stopped apply cannot finish an earlier write either.
   *
   * A pull that stopped at held rows stays the last word as well until a `complete` preview or an apply: an attempt that
   * could not read the source, a first look at a large project, or a pull that began reading before that one ended
   * knows nothing newer. The same goes for such an earlier pull whose apply had nothing to write (`wroteNothing`).
   */
  async function recordPullOutcome(input = {}) {
    const { tenantId, projectNo } = scope(input)
    if (typeof db.updateRow !== 'function') return false
    const outcome = input.outcome
    // S3 fix round 1 (R10): a stamp is a by-product of a pull that already happened; it never throws over
    // the SHAPE it was handed. An outcome outside the closed enum stamps nothing (false); a code that does
    // not have error-code shape is recorded as the closed word UNKNOWN (`normalizeProjectPullCode`; the
    // route logs that it happened, values-free).
    if (!PROJECT_TARGET_PULL_OUTCOMES.includes(outcome)) return false
    const code = normalizeProjectPullCode(input.code).code
    // An apply whose token is already gone is not a pull of its own: when a connection drops, the browser sends the
    // same apply again, and the copy that used the token has stamped (or will stamp) what really happened.
    if (outcome === 'refused' && code === 'TABLE_ACTION_DRY_RUN_TOKEN_INVALID') return false
    const at = input.at instanceof Date ? input.at : now()
    const key = { tenant_id: tenantId, project_no: projectNo }
    const marking = outcome === 'failed' && code === PROJECT_TARGET_PULL_CODE_WRITE_UNFINISHED
    const unchanged = outcome === 'previewed' && code === null && input.complete === true && input.nothingToWrite === true
    // A competing stamp can change the answer even when both outcomes are 'failed'.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const row = await ownRow(await db.selectOne(PROJECT_TARGET_TABLE, key))
      if (!row) return false
      const where = {
        ...key,
        last_pull_at: row.last_pull_at ?? null,
        last_pull_outcome: row.last_pull_outcome ?? null,
        last_pull_code: row.last_pull_code ?? null,
      }
      const failed = where.last_pull_outcome === 'failed'
      const unfinished = failed && where.last_pull_code === PROJECT_TARGET_PULL_CODE_WRITE_UNFINISHED
      const markedAt = where.last_pull_at === null ? NaN : new Date(where.last_pull_at).getTime()
      const ownMark = input.writtenThrough instanceof Date && input.writtenThrough.getTime() >= markedAt
      const newerPull = input.startedAt instanceof Date && input.startedAt.getTime() > markedAt
      // A row failure in place of our unfinished mark belongs to another write. Recheck on every
      // retry, including a timestamp tie. An apply without a mark must have started later.
      if (failed && !unfinished && outcome === 'applied' && (input.writtenThrough !== undefined || !newerPull)) return false
      const olderPull = input.startedAt instanceof Date && input.startedAt.getTime() < markedAt
      const canFinish = !input.stopped && (ownMark || newerPull)
      const held = where.last_pull_outcome === 'previewed' && where.last_pull_code === PROJECT_TARGET_PULL_CODE_HELD
      const preview = outcome === 'previewed' && code === null
      const saysLess = outcome === 'refused' || (preview && input.complete !== true) || (olderPull && (preview || input.wroteNothing === true))
      // Without a write, only a complete comparison known to have started after the failure can supersede it.
      const keepFailure = failed && (
        outcome === 'refused'
        || (outcome === 'previewed' && !(unchanged && newerPull))
        || (outcome === 'applied' && input.wroteNothing === true && (!newerPull || input.stopped))
      )
      const keep = keepFailure || (held && saysLess) || (unfinished && !marking && !canFinish)
      const set = { updated_at: at }
      if (Number.isInteger(input.missingComponentsCount) && input.missingComponentsCount >= 0) {
        set.missing_components_count = input.missingComponentsCount
      } else if (keep) return false
      if (!keep) Object.assign(set, { last_pull_at: at, last_pull_outcome: outcome, last_pull_code: code })
      if (allRows(await db.updateRow(PROJECT_TARGET_TABLE, set, where)).length > 0) return true
    }
    return false
  }

  /**
   * Take back the mark of a write that ended before it changed a row: what the project said `before` it (a `get` answer)
   * stands again. Only the very mark set `at` that moment; a newer stamp stays. Returns whether it was taken back.
   */
  async function takeBackWriteMark({ at, before, ...input } = {}) {
    const { tenantId, projectNo } = scope(input)
    return allRows(await db.updateRow(PROJECT_TARGET_TABLE, {
      last_pull_at: before.lastPullAt === null ? null : new Date(before.lastPullAt),
      last_pull_outcome: before.lastPullOutcome,
      last_pull_code: before.lastPullCode,
      updated_at: now(),
    }, {
      tenant_id: tenantId, project_no: projectNo, last_pull_at: at, last_pull_outcome: 'failed', last_pull_code: PROJECT_TARGET_PULL_CODE_WRITE_UNFINISHED,
    })).length > 0
  }

  /**
   * S3 (ADR §5 「截至」): stamp the BOUNDED counts of ONE project's sheet, as the overview refresh
   * measured them. Integers ≥ 0 (or null = not counted), `countsBounded` says whether they are a
   * floor, `countsAt` is the server clock of the measurement. Keyed by (tenant, project), no lock —
   * a refresh racing another refresh writes the same facts twice.
   *
   * `onlyIfStill` (the target as it was read before the count) is for a count that nobody waits for: it is written only
   * while that registration is active, and only if no count that began later was written meanwhile. Returns whether it was.
   */
  async function recordCounts(input = {}) {
    const { tenantId, projectNo } = scope(input)
    if (typeof db.updateRow !== 'function') return false
    const count = (value, field) => {
      if (value === null || value === undefined) return null
      if (!Number.isInteger(value) || value < 0) {
        throw new StockPreparationProjectTargetStoreError(422, 'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID', `${field} must be a non-negative integer`, { field })
      }
      return value
    }
    const at = input.countsAt instanceof Date ? input.countsAt : now()
    const set = {
      row_count: count(input.rowCount, 'rowCount'),
      active_row_count: count(input.activeRowCount, 'activeRowCount'),
      counts_bounded: input.countsBounded === true,
      procurement_open_count: count(input.procurementOpenCount, 'procurementOpenCount'),
      warehouse_open_count: count(input.warehouseOpenCount, 'warehouseOpenCount'),
      counts_at: at,
      updated_at: at,
    }
    if (input.missingComponentsCount !== undefined) set.missing_components_count = count(input.missingComponentsCount, 'missingComponentsCount')
    const key = { tenant_id: tenantId, project_no: projectNo }
    const { onlyIfStill } = input
    if (!onlyIfStill) return allRows(await db.updateRow(PROJECT_TARGET_TABLE, set, key)).length > 0
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const row = await ownRow(await db.selectOne(PROJECT_TARGET_TABLE, key))
      if (!row || row.sheet_id !== onlyIfStill.sheetId || isoOrNull(row.created_at) !== onlyIfStill.createdAt) return false
      const before = row.counts_at ?? null
      if (before !== null && new Date(before).getTime() > at.getTime()) return false
      if (allRows(await db.updateRow(PROJECT_TARGET_TABLE, set, { ...key, id: row.id, status: 'active', counts_at: before })).length > 0) return true
    }
    return false
  }

  /**
   * S3 fix round 1 (R3 / R5), fix round 2 (F4): run `fn` holding the tenant's OVERVIEW advisory lock
   * (`PROJECT_OVERVIEW_LOCK_PREFIX`) — IF it is free. One transaction that only holds the lock (`fn`'s own host
   * calls are not part of it); every writer of the overview (the refresh, the per-event row update) runs inside
   * this, so two of them for one tenant never interleave a read-then-create and leave two rows for one project.
   *
   * IT NEVER WAITS (F4). The holder's `fn` needs MORE pool connections for its host calls, so a writer that
   * BLOCKED on the lock while holding its own pooled connection could, N times over, starve the holder it waits
   * for. `pg_try_advisory_xact_lock` answers at once: busy → `{ acquired: false }` and the transaction ends
   * (connection released) without calling `fn`; free → `{ acquired: true, value: await fn() }`, released when
   * `fn` settles. What a busy writer does instead is the caller's (stock-preparation-project-overview.cjs).
   */
  async function tryWithOverviewLock(input = {}, fn) {
    const tenantId = requiredString(input.tenantId, 'tenantId')
    if (typeof fn !== 'function') {
      throw new Error('tryWithOverviewLock: a callback is required')
    }
    return db.transaction(async (trx) => {
      if (!trx || typeof trx.tryAdvisoryXactLock !== 'function') {
        throw new Error('createStockPreparationProjectTargetStore: the transaction handle must expose tryAdvisoryXactLock')
      }
      const acquired = await trx.tryAdvisoryXactLock(`${PROJECT_OVERVIEW_LOCK_PREFIX}${tenantId}`)
      if (acquired !== true) return { acquired: false }
      return { acquired: true, value: await fn() }
    })
  }

  // ── 备料分批拉取第一期 step 3 PR B (migration 101): the pilot marker ──────────────────────────────

  /**
   * The handle a pilot read runs ON. `options.executor` (optional) is a scoped-db TRANSACTION handle of the
   * caller's: the step-4 governance consult passes its REPEATABLE READ snapshot handle so the registry row and
   * the step-4 rows it is compared with come from ONE snapshot (stock-preparation-continuation-store.cjs
   * readGovernanceRows, #6514 review X-1). Absent => this store's own db, exactly as before. A handle that
   * cannot read is refused (a throw is the caller's unreadable, never "not pilot").
   */
  function pilotReadHandle(options) {
    const executor = options && typeof options === 'object' ? options.executor : undefined
    if (executor === undefined || executor === null) return db
    if (typeof executor.selectOne !== 'function') {
      throw new Error('createStockPreparationProjectTargetStore: a pilot read executor must expose selectOne')
    }
    return executor
  }

  /** The pilot state of ONE project, by (tenant, project). `null` is ABSENT; a throw is the caller's unreadable. */
  async function getPilotState(input = {}, options = {}) {
    const { tenantId, projectNo } = scope(input)
    return rowToPilotState(await ownRow(await pilotReadHandle(options).selectOne(PROJECT_TARGET_TABLE, { tenant_id: tenantId, project_no: projectNo })))
  }

  /**
   * The pilot state of the project registered on ONE sheet — the lane gates' read: a large-BOM job and a
   * chunk carry the SHEET they write, and migration 087's unique index makes "sheet -> row" one row. Not
   * tenant-scoped on purpose (sheet ids are globally unique; the caller compares `tenantId` if it must);
   * a refusal derived from it is values-free, so no tenant learns anything it could not already see.
   * D2 (generic-writer machine-column strip; its counts are a switch-on precondition in register R-96 ⑦): the
   * governed-sheet probe's `registryBindingBySheet` also reads this, and hands the row's `tenantId` / `objectId`
   * IN-PROCESS to its one consumer, resolveRegisteredSheetMachineColumns in lib/generic-writer-machine-columns.cjs (the
   * generic writers' machine-column strip set). That consumer never returns, logs or puts them in an error; its single
   * call site is pinned by B-10 (generic-writer-machine-column-binding.test.cjs).
   */
  async function getPilotStateBySheetId(input = {}, options = {}) {
    const sheetId = requiredString(input.sheetId, 'sheetId')
    return rowToPilotState(await ownRow(await pilotReadHandle(options).selectOne(PROJECT_TARGET_TABLE, { sheet_id: sheetId })))
  }

  /**
   * Pre-pilot fix batch 8(c) (register R-91): the pilot state of EVERY registry row of one tenant (active and archived),
   * in one read — the operator directory's governed-candidate index. Same projection as getPilotState (a database
   * without migration 101 reads every row as not pilot); a failed read throws (the caller's unreadable).
   */
  async function listPilotStates(input = {}) {
    const tenantId = requiredString(input.tenantId, 'tenantId')
    const rows = await tenantRows(tenantId)
    return rows.map(rowToPilotState)
  }

  /**
   * MARK ONE PROJECT PILOT — set-once. Same discipline as a lifecycle transition: one transaction, the
   * SAME per-tenant advisory lock `create` / `archive` / `restore` take, the row FOR UPDATE, then the
   * preconditions — an absent row is ABSENT, an ARCHIVED row is 409 STOCK_PREPARATION_PROJECT_ARCHIVED
   * (a pilot is a live sheet), a row ALREADY pilot answers `{ enabled: false, alreadyEnabled: true }` with
   * the ORIGINAL stamp (a re-POST repairs the host stamp and writes nothing here, no second audit row) —
   * then ONE compare-and-set update whose `where` repeats `status: 'active'` AND `pilot_enabled_at IS NULL`,
   * so even a caller that bypassed the read could not move a row that is not active-and-unmarked. All
   * three columns land in the same statement (migration 101's CHECK ties the stamp to its version).
   * There is NO unset counterpart (R-53 ②).
   *
   * Pre-enable hardening F-4(c) (step-4 design §23.4): `onMarked(trx, { pilot })`, when given, runs INSIDE
   * this transaction right after the compare-and-set landed — and ONLY then (never on alreadyEnabled) — so
   * the caller's audit row commits or rolls back with the mark itself. A throw from it rolls the mark back.
   */
  async function markPilotEnabled(input = {}) {
    const { tenantId, projectNo } = scope(input)
    const actorId = optionalString(input.actorId)
    const readinessVersion = input.readinessVersion
    if (!Number.isInteger(readinessVersion) || readinessVersion < 1) {
      throw new StockPreparationProjectTargetStoreError(422, 'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID', 'readinessVersion must be a positive integer', { field: 'readinessVersion' })
    }
    const onMarked = input.onMarked === undefined ? null : input.onMarked
    if (onMarked !== null && typeof onMarked !== 'function') {
      throw new StockPreparationProjectTargetStoreError(422, 'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID', 'onMarked must be a function', { field: 'onMarked' })
    }
    const at = now()
    return db.transaction(async (trx) => {
      if (!trx || typeof trx.advisoryXactLock !== 'function' || typeof trx.selectOneForUpdate !== 'function' || typeof trx.updateRow !== 'function') {
        throw new Error('createStockPreparationProjectTargetStore: the transaction handle must expose advisoryXactLock, selectOneForUpdate and updateRow')
      }
      await trx.advisoryXactLock(`${PROJECT_TARGET_CREATE_LOCK_PREFIX}${tenantId}`)
      const key = { tenant_id: tenantId, project_no: projectNo }
      const current = await ownRow(await trx.selectOneForUpdate(PROJECT_TARGET_TABLE, key))
      if (!current) {
        throw new StockPreparationProjectTargetStoreError(409, PROJECT_TARGET_ABSENT_CODE, 'this project has no registered stock-preparation sheet', { field: 'projectNo' })
      }
      if (current.status !== 'active') {
        throw new StockPreparationProjectTargetStoreError(409, PROJECT_TARGET_ARCHIVED_CODE, 'this project\'s stock-preparation sheet is archived; restore it before enabling the pilot', { field: 'projectNo' })
      }
      const already = rowToPilotState(current)
      if (already.pilot) return { enabled: false, alreadyEnabled: true, pilot: already }
      const updated = firstRow(await trx.updateRow(
        PROJECT_TARGET_TABLE,
        { pilot_enabled_at: at, pilot_enabled_by: actorId, pilot_readiness_version: readinessVersion, updated_at: at },
        { ...key, status: 'active', pilot_enabled_at: null },
      ))
      if (!updated) {
        throw new StockPreparationProjectTargetStoreError(409, PROJECT_TARGET_PILOT_STATE_MOVED_CODE, 'the project row moved while the pilot was being enabled; read it again', { field: 'projectNo' })
      }
      const pilot = rowToPilotState(updated)
      if (onMarked) await onMarked(trx, { pilot })
      return { enabled: true, alreadyEnabled: false, pilot }
    })
  }

  /**
   * PR B readiness: is a plugin table READABLE on this database? `{ readable: true }` after one bounded
   * SELECT; `{ readable: false, reason: 'undefined_table' }` for SQLSTATE 42P01 (a later migration has not
   * run); `{ readable: false, reason: 'read_failed', sqlState? }` for anything else. Never throws, never
   * answers readable for a failure. The table name goes through the db helper's own `integration_` scope.
   */
  async function probeTableReadable(table) {
    try {
      await db.select(table, { limit: 1 })
      return { readable: true }
    } catch (error) {
      const sqlState = error && typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : undefined
      if (sqlState === UNDEFINED_TABLE_SQLSTATE) return { readable: false, reason: 'undefined_table' }
      return { readable: false, reason: 'read_failed', ...(sqlState ? { sqlState } : {}) }
    }
  }

  return {
    now,
    get, list, count, create, archive, restore, withActiveRowLocked, updateProjectFields, getProjectFields, listProjectFields, recordPullOutcome, takeBackWriteMark, recordCounts, tryWithOverviewLock,
    getActiveRegistrationId, getActiveRegistrationIdWithin, getMaterialRulesBinding, getMaterialChangeRules, listMaterialChangeRulesUsage, updateMaterialChangeRules, applyMaterialRulePlan,
    getPilotState, getPilotStateBySheetId, listPilotStates, markPilotEnabled, probeTableReadable,
    holdsUnusableRegistration, countUnusableRegistrations,
  }
}

module.exports = {
  PROJECT_TARGET_TABLE,
  PROJECT_TARGET_STATUSES,
  PROJECT_TARGET_CREATE_LOCK_PREFIX,
  PROJECT_TARGET_ABSENT_CODE,
  PROJECT_TARGET_ARCHIVED_CODE,
  PROJECT_TARGET_ALREADY_ARCHIVED_CODE,
  PROJECT_TARGET_NOT_ARCHIVED_CODE,
  SCOPE_CONSTRAINT,
  SHEET_CONSTRAINT,
  // S3 (R-37): the project-level column whitelist, its caps and codes; the pull-outcome enum.
  PROJECT_FIELD_KEYS,
  PROJECT_FIELD_TEXT_LIMITS,
  PROJECT_FIELDS_INVALID_CODE,
  PROJECT_FIELDS_CONFLICT_CODE,
  PROJECT_TARGET_PULL_OUTCOMES,
  PROJECT_TARGET_PULL_CODE_UNKNOWN,
  PROJECT_TARGET_PULL_CODE_WRITE_UNFINISHED,
  PROJECT_TARGET_PULL_CODE_HELD,
  PROJECT_OVERVIEW_LOCK_PREFIX,
  // PR B (migration 101): the pilot projection, apart from the public target.
  PROJECT_TARGET_PILOT_STATE_MOVED_CODE,
  rowToPilotState,
  StockPreparationProjectTargetStoreError,
  // Shared with the plan library, whose saves need the same access check inside their transaction.
  requireMaterialRulesAccess,
  createStockPreparationProjectTargetStore,
  normalizeProjectFieldsPatch,
  normalizeProjectPullCode,
  __internals: {
    rowToPublicTarget,
    rowToProjectFields,
    rowToPilotState,
    dayOrNull,
    isUniqueViolation,
    materialChangePlanAdjusted,
  },
}
