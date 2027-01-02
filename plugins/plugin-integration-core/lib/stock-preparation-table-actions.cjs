'use strict'

// #2253 C5-1: backend parameterized table action contract for PLM project BOM
// -> stock-preparation. This module wires the already-landed C2/C3/C4 helpers
// without adding UI, migrations, external DB writes, or K3 paths.
//
// ---------------------------------------------------------------------------
// THE ONE VALUE-BEARING KEY IN THIS MODULE'S RESPONSES (W3a) — register it here
// ---------------------------------------------------------------------------
//
// The dry-run response is otherwise values-free by construction: statuses, counts, hashes, frozen
// error-type tokens and field ids, and an `evidence` stanza whose every branch is a projection that
// drops customer cells. This module is NOT covered by the `assertValuesFree*` self-checks (those
// live on the audit store, the pack-install store and the GIP read observability seam), so the
// registration is this comment plus the tests that pin it.
//
//   `missingComponents` — the ONLY key in any response this module produces that carries real
//   customer values (PLM part numbers, their parents, their BOM ids and paths). It is:
//     * OPT-IN: `dryRunStockPreparationAction({ includeMissingComponents: true })`, and nothing else
//       in this module sets it — the large-BOM lane and the confirmation-decision lane never do.
//     * CONDITIONAL: absent entirely when the flag is off OR the list is empty, so a caller that did
//       not ask, and a project with nothing missing, get byte-identical responses to before W3a.
//     * GATED at the route: operate ∧ a PROVEN tenant. `http-routes.cjs`'s dry-run handler calls
//       `resolveOperatorValueScope` before it will pass the flag down — the legacy `integration:read`
//       tier and the tenantless platform admin are refused there, 403.
//     * OUT of everything durable: it is not in `buildRevision`'s expansion projection, not in
//       `evidenceForDryRun`, not in the dry-run token, not in the ledger, not in the audit row.
//       Four negative guards pin those four.

const { bomReviewRules, bomReviewReceipts, sandboxOriginalReceiptRules } = require('./stock-preparation-bom-review-receipts.cjs')
const crypto = require('node:crypto')
const { hashPlanningRevision, hasOnlyScalarCells } = require('./stock-preparation-planning-hash.cjs')
const { setImmediate: yieldToEventLoop } = require('node:timers/promises')

// S1: the project-sheet objectId rule (own-base.cjs holds it beside the base pair; see its note on
// why it lives there). Read by the apply write gate's project-sheet branch and the field-id
// translation fallback below; never written here.
const { isStockPreparationProjectSheetObjectId } = require('./stock-preparation-own-base.cjs')

const {
  DEFAULT_MAX_PAGES,
  DEFAULT_MAX_ROWS,
  // R67 ③ — the read-ahead width: default and the expander's own clamp, reused by the config
  // normalizer below so config time and read time cannot disagree about what a value means.
  DEFAULT_READ_CONCURRENCY,
  normalizeReadConcurrency,
  PLM_STOCK_PREPARATION_BOM_READ_PLAN,
  READ_PAGE_INCOMPLETE_ERROR_TYPE,
  ROW_ERROR_LIMIT_CEILING,
  STOCK_PREPARATION_BOM_SOURCE_KINDS,
  // The expander's own error class, so the source check's bounded wait reports the SAME time-limit entry.
  StockPreparationBomExpansionError,
  // ... and its plan normalizer and record match, so that check counts the parts the expander would.
  normalizeStockPreparationBomReadPlan,
  matchesByField,
  expandPlmProjectBom,
  isLargeBomBoundedExpansion,
  summarizeBomExpansionForEvidence,
  // F1c 根选择规则的 config-time 校验器。Reused rather than reimplemented so a config can only
  // express what the expander can mean — one vocabulary, one refusal.
  normalizeRootSelection,
  // Values-BEARING (see the module header). The only import in this file that is.
  summarizeMissingComponents,
} = require('./stock-preparation-bom-expansion.cjs')
const {
  DECISIONS,
  EXISTING_ROW_CREATED_BY,
  EXISTING_ROW_RECORD_REF,
  EXISTING_ROW_AMBIGUOUS_FIELDS,
  __internals: { groupByKey },
  duplicateExpandedKeyDiagnosticsForRows,
  heldIdentityChangesOf,
  saysYesToIdentityUpdates,
  planStockPreparationConflicts,
  summarizeConflictPlanForEvidence,
} = require('./stock-preparation-conflict-planner.cjs')
const { holdFingerprint, isOrdinarySpecificationOnlyChange } = require('./stock-preparation-continuation-pairing.cjs')
const {
  buildConflictPolicyReview,
  loadTableScopeConflictPolicies,
  normalizeRunOnlyConflictPolicyReview,
  POLICY_BOUNDARY_STORED,
} = require('./stock-preparation-conflict-policies.cjs')
// W4 carry opt-in: the deploy-time carryPolicy knob is validated through the
// carry module's OWN closed vocabulary (configuration-not-code: the config can
// only say what the policy module can mean).
const { normalizeCarryPolicy } = require('./stock-preparation-carry-policy.cjs')
const {
  STOCK_PREPARATION_MAIN_TABLE_TEMPLATE,
  STOCK_PREPARATION_CONFIRMATION_DECISION_TABLE_TEMPLATE,
  STOCK_PREPARATION_PROJECT_OVERVIEW_TABLE_TEMPLATE,
  STOCK_PREPARATION_MVP_TABLE_TEMPLATES,
  // 批次标识 (BI-1a, R-65; design Q-BI-13): the two band ids join the `ext_` collision catalog (only there).
  STOCK_PREPARATION_PULL_BATCH_FIELD_IDS,
  // The machine write-back column(s) (today `issueConfirmDate`): out of the ARCHIVE revision only (withoutPeopleOwnedColumns).
  MACHINE_WRITEBACK_FIELD_IDS,
  normalizeStockPreparationTemplate,
  withOptionalColumns,
} = require('./stock-preparation-templates.cjs')
// Batch-refresh step 4 PR-3a: the lane helpers (the consult, the planner input, the one reconcile, the apply's
// refusals, the execution ledger). The lane module requires this module only lazily (its one call back is the
// source-content digest), so this top-level require is cycle-free.
const {
  assertChangePlanCurrent,
  assertNoReviewPending,
  assertNoUnfinishedExecution,
  assertPullNotSuspended,
  assertRefreshBindingCurrent,
  assertTokenCarriesNoRefreshBinding,
  consultForPlanning,
  continuationInputFor,
  executionFinishStatus,
  governanceVerdictOf,
  isCompleteComputation,
  mapContinuationStraddle,
  planDigestOf,
  previewRecoveryRechecked,
  previewReviewOf,
  reconcileComputation,
  recoverySettlementFor,
  selfSettlementFor,
  specSlotDeclaredFor,
  unitSlotDeclaredFor,
  pullActionForRevision,
} = require('./stock-preparation-refresh-lanes.cjs')
// Batch-refresh step 6a-1 (S6-1; R-91): the execution intent journal, built from the in-lease recompute.
const { buildExecutionIntent } = require('./stock-preparation-execution-intent.cjs')
// Batch-refresh step 6a-2 (S6-2; R-91): the recovery assessment (pure) and the refresh store's recovery vocabulary.
const executionRecovery = require('./stock-preparation-execution-recovery.cjs')
const { changesProtectedStockPreparationSpec } = require('./stock-preparation-selected-dispatch-plan.cjs')
const {
  REFRESH_STORE_ERROR_CODES, StockPreparationRefreshStoreError, UNFINISHED_EXECUTION_STATUSES, assertSelectedQuantityNotReduced,
} = require('./stock-preparation-continuation-store.cjs')
const {
  applyStockPreparationPlan,
  countAttemptedHostWrites,
  decisionChangesRow,
  summarizeApplyResultForEvidence,
  // ONE definition of logical->physical translation, not two. This file used to
  // carry its own byte-identical copy of `mapFieldName`, and the `pre_mapped`
  // translation-mode contract depends on the two agreeing; sharing the writer's
  // makes that agreement structural instead of a comment. It also means the
  // writer's refusal to fall back on an unmapped `ext_` id applies here too.
  __internals: { mapFieldName },
  assertHostFencedWriteSupported,
} = require('./stock-preparation-apply-writer.cjs')
const {
  assertExtensionFieldIdValid,
  isTenantExtensionField,
} = require('./stock-preparation-extension-namespace.cjs')
const {
  extFieldMappingTargetIds,
  isNormalizedExtFieldMapping,
  summarizeExtFieldMappingForEvidence,
} = require('./stock-preparation-ext-field-mapping.cjs')
const {
  normalizeStockPrepApplyProductionPolicy,
  assertProductionPolicyNotExpired,
} = require('./stock-preparation-production-policy.cjs')
const {
  // THE ONE field-existence probe readiness runs (db / computed / computed_scope_unavailable), and
  // the verdict readiness derives from it. Reused here, never re-implemented — see
  // `assertTargetFieldsExist` for why the plan layer needs the same probe and the same verdict.
  resolveFieldExistence,
  __internals: {
    templateFieldIds: templateLogicalFieldIds,
    missingPullFields,
  },
} = require('./stock-preparation-target-provisioning.cjs')
const {
  B2A_PURPOSE_STOCK_PREPARATION_MVP_PERSIST,
  B2A_PURPOSE_STOCK_PREPARATION_TABLE_ACTION,
  assertB2aReadAuthorization,
  assertB2aFullBatchComplete,
  assertB2aSchemaContract,
  assertB2aSourceUnchangedAfterRead,
  b2aSchemaContractEvidence,
  runB2aGuardedSourceRead,
  readPlanSourceObjects,
  requireResolvedB2aSourceObjects,
} = require('./b2a-trial-registry.cjs')
const {
  PROJECT_WRITE_ERROR_CODES,
  StockPreparationProjectWriteLockError,
  assertWriteBindingMatchesGuard,
  sheetWriteScopeKey,
} = require('./stock-preparation-project-write-lock.cjs')
// 人工补充行 B1 (ADR adr-stock-prep-manual-rows-20261030 §5.1 / §5.3): the `manual:` namespace, the predicate M′, the
// reminder and its one values-free plugin_kv record. Pure (the store is handed in), and it requires nothing of this
// module, so the edge is cycle-free.
const {
  classifyManualPrefixRow,
  createManualPrefixCollector,
  EXISTING_ROWS_MANUAL_PREFIX,
  persistManualRowsLastPull,
  summarizeManualSupplement,
} = require('./stock-preparation-manual-rows.cjs')
// R-69 1b-i: the optional abort signal / checkpoint of a governed entry (see the module header). With
// neither passed every helper below is a no-op and this module behaves exactly as before.
const {
  governSourceAdapterReads,
  normalizeGovernedEntryOptions,
  passGovernedCheckpoint,
} = require('./governed-entry-checkpoint.cjs')
// 批次标识 BI-1b (design §4.4, §6.1; register R-65): the reader's band strip (pure module) and the small lane's
// evaluation (the lanes helper; it requires nothing of this module — the canonical row order is injected).
const { normalizePullBatchReaderBand, stripPullBatchBand } = require('./stock-preparation-pull-batch.cjs')
const pullBatchLanes = require('./stock-preparation-pull-batch-lanes.cjs')

const PLM_STOCK_PREPARATION_ACTION_ID = 'plm.stock-preparation.pull-bom.v1'
const TABLE_ACTION_KIND = 'parameterized_table_action'
const GENERIC_TABLE_ACTION_KIND = 'apply_to_target_table'
const DRY_RUN_TOKEN_PREFIX = 'integration:table-action:dry-run-token:'
const DEFAULT_DRY_RUN_TOKEN_TTL_MS = 30 * 60 * 1000
const DEFAULT_EXISTING_ROWS_PAGE_LIMIT = 1000
const DEFAULT_EXISTING_ROWS_MAX_PAGES = 100
const HARD_APPLY_BLOCKING_ROW_ERROR_TYPES = new Set(['missing_child_bom'])
// THE FIRST PULL'S SOURCE CHECK ANSWERS INSIDE ONE REQUEST, behind a proxy that gives up after 60 s. A
// full expansion is about 1,400 PLM reads for an ordinary project and up to 20,502 at the 10,000-row
// cap, so on a large project or a slow PLM the check used to outlast the proxy: the browser got a 504,
// nothing was created, and every retry started again from zero. 20 s leaves the rest of the minute to
// the sheet's provisioning, pack install and grant, with slack. Counted from the moment the route's
// gate began, so authorization and the adapter load come out of the same 20 s.
const PROJECT_SOURCE_CHECK_BUDGET_MS = 20 * 1000

class StockPreparationTableActionError extends Error {
  constructor(status, code, message, details = {}) {
    super(message)
    this.name = 'StockPreparationTableActionError'
    this.status = status
    this.code = code
    this.details = details
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function optionalString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function requiredString(value, field) {
  const normalized = optionalString(value)
  if (!normalized) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', `${field} is required`, { field })
  }
  return normalized
}

function positiveInteger(value, field, defaultValue) {
  if (value === undefined || value === null || value === '') return defaultValue
  const number = Number(value)
  if (!Number.isInteger(number) || number <= 0) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', `${field} must be a positive integer`, { field })
  }
  return number
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function hashJson(value) {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex')
}

function normalizeFieldIdMap(value, field) {
  if (value === undefined || value === null) return {}
  if (!isPlainObject(value)) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', `${field} must be an object`, { field })
  }
  const out = {}
  for (const [logical, physical] of Object.entries(value)) {
    const logicalName = optionalString(logical)
    const physicalName = optionalString(physical)
    if (logicalName && physicalName) out[logicalName] = physicalName
  }
  return out
}

function normalizeTarget(input = {}) {
  if (!isPlainObject(input)) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', 'target must be an object', { field: 'target' })
  }
  return {
    sheetId: requiredString(input.sheetId, 'target.sheetId'),
    objectId: optionalString(input.objectId) || STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId,
    keyField: optionalString(input.keyField) || 'idempotencyKey',
    fieldIdMap: normalizeFieldIdMap(input.fieldIdMap, 'target.fieldIdMap'),
  }
}

function normalizeSource(input = {}) {
  if (!isPlainObject(input)) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', 'source must be an object', { field: 'source' })
  }
  const kind = optionalString(input.kind) || 'data-source:sql-readonly'
  if (!STOCK_PREPARATION_BOM_SOURCE_KINDS.includes(kind)) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', 'source.kind must be data-source:sql-readonly or bridge:legacy-sql-readonly', {
      field: 'source.kind',
    })
  }
  const readPlan = cloneJson(input.readPlan || PLM_STOCK_PREPARATION_BOM_READ_PLAN)
  if (!isPlainObject(readPlan)) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', 'source.readPlan must be an object', { field: 'source.readPlan' })
  }
  if (!input.readPlan || !optionalString(input.readPlan.sourceKind)) {
    readPlan.sourceKind = kind
  }
  if (optionalString(readPlan.sourceKind) !== kind) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', 'source.readPlan.sourceKind must match source.kind', {
      field: 'source.readPlan.sourceKind',
    })
  }
  return {
    externalSystemId: requiredString(input.externalSystemId, 'source.externalSystemId'),
    workspaceId: optionalString(input.workspaceId) || undefined,
    kind,
    readPlan,
  }
}

/**
 * The tenant `ext_` columns this action WRITES, and therefore the ones its
 * target must bind a physical id for.
 *
 * Plain `string[]`, deliberately: an action config is snapshotted through
 * `cloneJson` into a large-BOM job row (`actionSnapshot`), so anything that does
 * not survive a JSON round-trip would silently vanish on the stored path and
 * quietly weaken the completeness gate. The list is normally produced by
 * `extFieldMappingTargetIds(mapping)` (stock-preparation-ext-field-mapping.cjs);
 * the mapping object itself stays a runtime input and never enters this config.
 *
 * Fail-closed: every entry must be a valid tenant extension id that does not
 * collide with the template catalog, and duplicates are an error rather than
 * being deduped — a config that lists a column twice is a config someone should
 * look at.
 */
function normalizeActionExtensionFieldIds(input, template) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', 'extensionFieldIds must be an array', {
      field: 'extensionFieldIds',
    })
  }
  const templateIds = template.fields.map((field) => field.id).concat(STOCK_PREPARATION_PULL_BATCH_FIELD_IDS)
  const seen = new Set()
  const out = []
  for (let index = 0; index < input.length; index += 1) {
    const id = input[index]
    try {
      assertExtensionFieldIdValid(id, { templateFieldIds: templateIds })
    } catch (error) {
      throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', 'extensionFieldIds entry is not a valid tenant extension field id', {
        field: `extensionFieldIds[${index}]`,
        namespaceReason: error && error.reason ? error.reason : 'UNKNOWN',
      })
    }
    if (seen.has(id)) {
      throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', 'extensionFieldIds must be unique', {
        field: `extensionFieldIds[${index}]`,
      })
    }
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * W4 carry opt-in (execution-plan W4a; adjudication Layer 3). Deploy-time config
 * (the INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON world), validated
 * through the carry module's OWN closed vocabulary so config and runtime can
 * never disagree about what a policy means. Absent => null => the key is not
 * added to the normalized action at all (conditional spread, like
 * extensionFieldIds), so every existing config snapshot/hash is byte-identical
 * and the planner runs exactly the pre-wiring path. The normalized object is
 * plain JSON, so it survives the cloneJson ride into a large-BOM job's
 * actionSnapshot unchanged.
 */
function normalizeActionCarryPolicy(input) {
  if (input === undefined || input === null) return null
  try {
    return normalizeCarryPolicy(input)
  } catch (error) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', 'carryPolicy is not a valid carry policy', {
      field: 'carryPolicy',
      carryPolicyReason: error && error.reason ? error.reason : 'UNKNOWN',
    })
  }
}

// ---------------------------------------------------------------------------
// Large-BOM BACKGROUND caps (C0 "Cap policy", third row).
//
// The C0 design asks for THREE independent caps — smoke / reviewed synchronous
// dry-run / background full expansion — and only ONE was ever implemented: the
// background worker was handed the SAME `action.maxRows` the interactive
// dry-run uses. That made the whole large-BOM lane unreachable BY
// CONSTRUCTION: the only way to enter it is to exceed the interactive cap, and
// the background job then re-hit the identical cap, failed with
// `max_rows_exceeded`, and left `authoritative: false` — so the plan route
// refused with LARGE_BOM_ARTIFACT_NOT_AUTHORITATIVE and no large project could
// ever be planned. Measured end to end on the 222 box, 2026-09-05, on a 13151-
// row synthetic project.
//
// THE INTERACTIVE LANE IS NOT TOUCHED. `computeDryRun` still reads
// `action.maxRows` / `action.maxPages` / `action.maxReadCount` /
// `action.maxElapsedMs` directly, so a dry-run response is byte-identical
// whether or not a `largeBom` block exists. This block supplies the background
// lane's own numbers and nothing else.
//
// Precedence, per cap:
//   1. explicit `action.largeBom.<cap>` (deploy-time config), clamped to the
//      ceiling below;
//   2. otherwise the INTERACTIVE cap x the multiplier below, clamped to the
//      ceiling. For `maxRows`/`maxPages` the interactive cap is the expander's
//      own default when config named none (10000 / 100), because that default
//      is what the dry-run actually enforced.
//   3. `maxReadCount`/`maxElapsedMs` have NO expander default: absent in the
//      interactive lane means "no bound at all", and the background lane
//      INHERITS that rather than inventing one. A deployer who wants the
//      background lane bounded on those says so in the `largeBom` block.
//
// The ceilings are the "config cannot say infinite" half: a `largeBom` value
// above one is a 422 at config-load time (not a silent clamp — a deployer who
// typed 10_000_000 should be told), and a DERIVED value is clamped silently
// because it is arithmetic, not a statement of intent.
//
// There is deliberately NO floor tying a `largeBom` value to its interactive
// sibling: a block MAY name a value BELOW the interactive cap, which makes the
// background lane STRICTER than the dry-run that sends callers into it and
// reproduces exactly the failure this whole block exists to remove. That is a
// legitimate thing for a deployer to want (a deliberately small background
// budget on a shared box) and refusing it would be this module inventing
// policy, so it is allowed and documented in the customer delivery guide
// instead — unless intended, every `largeBom` value should be >= its
// interactive sibling.
//
// `maxArtifactChunks` is deliberately NOT a member of this family — see
// stock-preparation-large-bom-jobs.cjs `LARGE_BOM_ARTIFACT_CHUNK_COUNT`.
const LARGE_BOM_BACKGROUND_CAP_FIELDS = Object.freeze(['maxRows', 'maxPages', 'maxReadCount', 'maxElapsedMs'])

const LARGE_BOM_BACKGROUND_CAP_MULTIPLIERS = Object.freeze({
  maxRows: 20,
  maxPages: 10,
  maxReadCount: 20,
  maxElapsedMs: 6,
})

const LARGE_BOM_BACKGROUND_CAP_CEILINGS = Object.freeze({
  maxRows: 1000000,
  maxPages: 100000,
  maxReadCount: 5000000,
  maxElapsedMs: 21600000,
})

/**
 * Deploy-time `largeBom` cap block. STRICTER than the sibling `maxRows` family
 * above on purpose: those coerce (`Number(value)`) because legacy configs ship
 * numeric strings and moving them would be a behaviour change, while this block
 * is new and can refuse a string outright. Absent => null => the key is not
 * added to the normalized action at all (conditional spread, like
 * `carryPolicy`), so every existing config snapshot and hash stays
 * byte-identical.
 */
function normalizeActionLargeBomCaps(input) {
  if (input === undefined || input === null) return null
  if (!isPlainObject(input)) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', 'largeBom must be an object', { field: 'largeBom' })
  }
  for (const key of Object.keys(input)) {
    if (!LARGE_BOM_BACKGROUND_CAP_FIELDS.includes(key)) {
      throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', `unsupported largeBom cap: ${key}`, { field: `largeBom.${key}` })
    }
  }
  const caps = {}
  for (const field of LARGE_BOM_BACKGROUND_CAP_FIELDS) {
    const value = input[field]
    if (value === undefined || value === null || value === '') continue
    if (!Number.isInteger(value) || value <= 0) {
      throw new StockPreparationTableActionError(
        422,
        'TABLE_ACTION_CONFIG_INVALID',
        `largeBom.${field} must be a positive integer`,
        { field: `largeBom.${field}` },
      )
    }
    const ceiling = LARGE_BOM_BACKGROUND_CAP_CEILINGS[field]
    if (value > ceiling) {
      throw new StockPreparationTableActionError(
        422,
        'TABLE_ACTION_CONFIG_INVALID',
        `largeBom.${field} exceeds the background expansion ceiling`,
        { field: `largeBom.${field}`, ceiling },
      )
    }
    caps[field] = value
  }
  return Object.keys(caps).length ? caps : null
}

// An interactive cap only counts as a scaling base if it is a usable positive
// integer. The sibling `maxRows`/`maxDepth` keys are raw pass-throughs on the
// normalized action, so this has to tolerate whatever config wrote there.
function backgroundCapBase(value) {
  if (value === undefined || value === null || value === '') return undefined
  const number = Number(value)
  return Number.isInteger(number) && number > 0 ? number : undefined
}

/**
 * THE ONE definition of what the background full-expansion lane is allowed to
 * read. Returns only the four scale caps; `pageLimit` (a page SIZE, not a
 * bound) and `maxDepth` (a structural property of the BOM tree, not a scale
 * budget) stay on the interactive values, because widening them would change
 * WHAT is read rather than HOW MUCH.
 */
function largeBomBackgroundExpansionCaps(action = {}) {
  const configured = isPlainObject(action) && isPlainObject(action.largeBom) ? action.largeBom : {}
  const interactiveBase = {
    maxRows: backgroundCapBase(action && action.maxRows) || DEFAULT_MAX_ROWS,
    maxPages: backgroundCapBase(action && action.maxPages) || DEFAULT_MAX_PAGES,
    maxReadCount: backgroundCapBase(action && action.maxReadCount),
    maxElapsedMs: backgroundCapBase(action && action.maxElapsedMs),
  }
  const caps = {}
  for (const field of LARGE_BOM_BACKGROUND_CAP_FIELDS) {
    const ceiling = LARGE_BOM_BACKGROUND_CAP_CEILINGS[field]
    const explicit = configured[field]
    if (Number.isInteger(explicit) && explicit > 0) {
      caps[field] = Math.min(explicit, ceiling)
      continue
    }
    const base = interactiveBase[field]
    if (base === undefined) continue
    caps[field] = Math.min(base * LARGE_BOM_BACKGROUND_CAP_MULTIPLIERS[field], ceiling)
  }
  return caps
}

function normalizeStockPreparationActionConfig(input = {}) {
  if (!isPlainObject(input)) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', 'action config must be an object', { field: 'action' })
  }
  const actionId = optionalString(input.actionId) || PLM_STOCK_PREPARATION_ACTION_ID
  if (actionId !== PLM_STOCK_PREPARATION_ACTION_ID) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', `unsupported actionId: ${actionId}`, { field: 'actionId' })
  }
  const kind = optionalString(input.kind) || TABLE_ACTION_KIND
  if (kind !== TABLE_ACTION_KIND) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', `unsupported action kind: ${kind}`, { field: 'kind' })
  }
  const template = normalizeStockPreparationTemplate(input.template || STOCK_PREPARATION_MAIN_TABLE_TEMPLATE)
  const extensionFieldIds = normalizeActionExtensionFieldIds(input.extensionFieldIds, template)
  const carryPolicy = normalizeActionCarryPolicy(input.carryPolicy)
  const largeBom = normalizeActionLargeBomCaps(input.largeBom)
  const rowErrorLimit = normalizeActionRowErrorLimit(input.rowErrorLimit)
  const rootSelection = normalizeActionRootSelection(input.rootSelection)
  const readConcurrency = normalizeActionReadConcurrency(input.readConcurrency)
  const source = normalizeSource(input.source)
  // 保持未配置单位时的任务快照不变，探测时仍检查可缺列。
  template.fields = unitSlotDeclaredFor({ source })
    ? withOptionalColumns(template).fields
    : template.fields.filter(field => !field.optionalColumn)
  return {
    actionId,
    kind,
    label: optionalString(input.label) || 'PLM project BOM -> stock preparation',
    configured: true,
    source,
    target: normalizeTarget(input.target),
    template,
    // Spread CONDITIONALLY: an action config is snapshotted and hashed in
    // several places, and an unconditional key would move every legacy shape
    // for a feature that config did not ask for.
    ...(extensionFieldIds.length ? { extensionFieldIds } : {}),
    ...(carryPolicy ? { carryPolicy } : {}),
    // Background-lane caps only. Read by `largeBomBackgroundExpansionCaps`
    // (route -> background worker); `computeDryRun` never looks at it.
    ...(largeBom ? { largeBom } : {}),
    conflictStrategy: isPlainObject(input.conflictStrategy) ? cloneJson(input.conflictStrategy) : {},
    pageLimit: positiveInteger(input.pageLimit, 'pageLimit', undefined),
    maxPages: positiveInteger(input.maxPages, 'maxPages', undefined),
    maxReadCount: positiveInteger(input.maxReadCount, 'maxReadCount', undefined),
    maxElapsedMs: positiveInteger(input.maxElapsedMs, 'maxElapsedMs', undefined),
    maxDepth: input.maxDepth,
    maxRows: input.maxRows,
    // D-C `rowErrors` cap override. Spread CONDITIONALLY for the same reason the block above is:
    // an action config is snapshotted and hashed, and an unconditional key would move every legacy
    // config's shape for a knob it never set.
    ...(rowErrorLimit ? { rowErrorLimit } : {}),
    // F1c 根选择规则(总图前后缀 / 钣金后缀 / dash 层级剔除 / 整条规则的开关)。Spread
    // CONDITIONALLY for the same reason as every block above: absent on a config that never set it
    // => a normalized action byte-identical to the pre-F1c one => no stored snapshot or hash moves.
    // Absent also means the expander applies ITS default (`DEFAULT_ROOT_SELECTION`, 老系统规则),
    // which is the owner's ruling; a deployment that needs the pre-F1c root set writes
    // `rootSelection: { enabled: false }` HERE and it now actually reaches both lanes.
    // #5862: `sheetMetalMatch` / `sheetMetalRequiresMainPrefix` ride the SAME block — the whole
    // normalized object is stored and forwarded, so a new key needs no new wire here or in the
    // large-BOM lane; it needs the expander's normalizer to know it (and to refuse a misspelling).
    ...(rootSelection ? { rootSelection } : {}),
    // R67 ③ — how many PLM reads the BOM walk may have in flight (see `actionReadConcurrency`).
    // Spread CONDITIONALLY like every block above: a config that never set it normalizes byte-
    // identically to before, and then runs at DEFAULT_READ_CONCURRENCY.
    ...(readConcurrency !== undefined ? { readConcurrency } : {}),
    // S1 (ADR adr-stock-prep-project-sheets-20261008 §3): the PROJECT-SHEET OVERLAY MARKER. Set only
    // by the registry's `applyProjectTarget` below — the registry's config drain STRIPS the key from
    // deploy-time config (`withoutDeployTimeProjectTargetMarker`, R4), so this spread only ever sees
    // the marker on a resolved action a route is re-normalizing — and spread
    // CONDITIONALLY for the same reason every block above is: with the project-sheets switch off no
    // lookup ever carries it, so every normalized action — and every snapshot, hash and response
    // built from one — is byte-identical to pre-S1. Routes read it to decide whether the resolved
    // target must pass the tenant wall; `assertStockPreparationTargetReady` re-normalizes the action
    // and would otherwise drop it on the floor.
    ...(isPlainObject(input.projectTarget) ? { projectTarget: cloneJson(input.projectTarget) } : {}),
  }
}

/**
 * F1c — deploy-time validation of the根选择 rules.
 *
 * REFUSES rather than clamps (the same argument `normalizeActionRowErrorLimit` makes): a normalized
 * action config is snapshotted, echoed back and hashed, so silently storing a rule the expander will
 * not honour makes the stored config a lie about what runs. The vocabulary is the EXPANDER's
 * (`normalizeRootSelection`) — one definition of what a rule may say, including its fail-closed
 * refusal of an empty 总图 suffix (which would make every order line a 总图).
 *
 * The expander's own error class is translated to this module's 422 config error so a bad deploy
 * config fails where an operator can see it (config time) with the code every other bad key uses.
 * #5862: that vocabulary now includes `sheetMetalMatch` ('endsWith' | 'contains') and
 * `sheetMetalRequiresMainPrefix`, and the block is a CLOSED key set — an unknown key is a 422 too.
 */
function normalizeActionRootSelection(input) {
  if (input === undefined || input === null) return undefined
  try {
    return cloneJson(normalizeRootSelection(input))
  } catch (error) {
    const field = (error && error.details && error.details.field) || 'rootSelection'
    throw new StockPreparationTableActionError(
      422,
      'TABLE_ACTION_CONFIG_INVALID',
      (error && error.message) || 'rootSelection is invalid',
      { field },
    )
  }
}

// D-C. The config-time half of the cap override, and it REFUSES rather than clamps for two reasons
// the module already knows: a normalized action config is what gets snapshotted, echoed back and
// hashed, so silently storing 100000 while the expander runs 20000 makes the stored config a lie
// about what ran; and the operator gets no feedback at all about a knob they demonstrably meant to
// move. Type strictness matches `ceilingBoundedPositiveInteger` in the expander — `true` and `[3]`
// coerce to 1 and 3 under `Number()`, and a typo that silently cuts the retained defect list to one
// entry is exactly the shape of failure this key exists to bound.
//
// The expander still enforces the same ceiling (it is the only thing that reads the cap, so it has
// to). This is a second gate at the earlier boundary, not the only one.
function normalizeActionRowErrorLimit(input) {
  if (input === undefined || input === null || input === '') return undefined
  if (!Number.isInteger(input)) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', 'rowErrorLimit must be a positive integer', { field: 'rowErrorLimit' })
  }
  const value = positiveInteger(input, 'rowErrorLimit', undefined)
  if (value > ROW_ERROR_LIMIT_CEILING) {
    throw new StockPreparationTableActionError(
      422,
      'TABLE_ACTION_CONFIG_INVALID',
      `rowErrorLimit must not exceed ${ROW_ERROR_LIMIT_CEILING}`,
      { field: 'rowErrorLimit', ceiling: ROW_ERROR_LIMIT_CEILING },
    )
  }
  return value
}

// R67 ③ — the config-time half of the read-ahead knob (`readConcurrency` on the action config, i.e.
// the same deploy JSON as `maxReadCount` / `maxElapsedMs`). A CLAMP, not a refusal — unlike
// `rowErrorLimit` above, and on purpose: this value decides how many PLM reads the walk keeps in
// flight, never which rows are read or planned, so a 422 over it would take the whole stock-
// preparation action down for a performance typo. A number (or numeric string) is stored CLAMPED
// (0 -> 1, 99 -> 8), so the stored config says what will run; anything else is dropped, i.e. the
// default (DEFAULT_READ_CONCURRENCY, 4) runs — `actionReadConcurrency` below.
function normalizeActionReadConcurrency(input) {
  const numeric = typeof input === 'number'
    || (typeof input === 'string' && input.trim() !== '' && Number.isFinite(Number(input.trim())))
  if (!numeric || !Number.isFinite(Number(input))) return undefined
  return normalizeReadConcurrency(input)
}

// What `computeDryRun` hands the expander: the configured (already clamped) width, else the default.
// 1 is today's strictly serial walk. The PLM side sees up to this many concurrent read queries — and
// therefore up to this many pooled connections — from one dry-run/apply instead of one.
function actionReadConcurrency(action) {
  return action && action.readConcurrency !== undefined
    ? normalizeReadConcurrency(action.readConcurrency)
    : DEFAULT_READ_CONCURRENCY
}

function targetFieldMapHasExplicitBindings(fieldIdMap = {}) {
  return Object.keys(fieldIdMap || {}).some((field) => optionalString(fieldIdMap[field]))
}

function plmSystemFieldIds(template) {
  return template.fields
    .filter((field) => field.ownership === 'plm_system' && !field.optionalColumn)
    .map((field) => field.id)
}

function assertTargetFieldMapCompleteness(action) {
  if (!targetFieldMapHasExplicitBindings(action.target.fieldIdMap)) return
  // The gate used to cover ONLY the frozen template's plm_system columns, which
  // was complete for as long as no other column could be written. It no longer
  // is: a source->`ext_` mapping puts tenant extension columns into the write
  // payload, and an `ext_` id absent from the map is now a hard failure at the
  // records-API boundary (apply-writer `mapFieldName`) rather than a silent
  // fallback. Covering them HERE turns that late, per-row failure into an
  // up-front, whole-config one — which is the only place a deployer can fix it.
  const extensionFieldIds = Array.isArray(action.extensionFieldIds) ? action.extensionFieldIds : []
  const requiredFields = plmSystemFieldIds(action.template).concat(extensionFieldIds)
  const missingFields = requiredFields.filter((field) => !optionalString(action.target.fieldIdMap[field]))
  if (missingFields.length === 0) return
  throw new StockPreparationTableActionError(
    422,
    'TARGET_SCHEMA_INCOMPLETE',
    'target.fieldIdMap is missing C5 PLM/system fields',
    {
      targetObjectId: action.target.objectId,
      fieldMapMode: 'explicit',
      missingFields,
      requiredFields,
      // Values-free split so a deployer can tell "the canonical schema drifted"
      // from "a pack column is not bound yet" without diffing two lists.
      ...(missingFields.some((field) => isTenantExtensionField(field))
        ? { missingExtensionFields: missingFields.filter((field) => isTenantExtensionField(field)) }
        : {}),
    },
  )
}

/**
 * The two halves of "this action writes tenant columns" must agree.
 *
 * `action.extensionFieldIds` is the DURABLE half — it rides the JSON config and
 * the stored job snapshot, and it is what the completeness gate above checks the
 * target against. `extFieldMapping` is the RUNTIME half — the branded object
 * that actually produces the values. A mapping that writes a column the config
 * never declared would slip past the gate and only fail at the records-API
 * boundary, so it is refused here instead.
 *
 * The reverse (a declared id that the mapping does not fill) is NOT an error: a
 * deployer may legitimately bind a column ahead of wiring its source.
 */
function assertExtFieldMappingAgreesWithAction(action, extFieldMapping) {
  if (extFieldMapping === undefined || extFieldMapping === null) return
  if (!isNormalizedExtFieldMapping(extFieldMapping)) {
    throw new StockPreparationTableActionError(
      422,
      'TABLE_ACTION_CONFIG_INVALID',
      'extFieldMapping must be a normalized ext field mapping (normalizeExtFieldMapping)',
      { field: 'extFieldMapping' },
    )
  }
  const declared = new Set(Array.isArray(action.extensionFieldIds) ? action.extensionFieldIds : [])
  const undeclared = extFieldMappingTargetIds(extFieldMapping).filter((id) => !declared.has(id))
  if (undeclared.length === 0) return
  throw new StockPreparationTableActionError(
    422,
    'TARGET_SCHEMA_INCOMPLETE',
    'extFieldMapping writes extension columns the action config does not declare',
    {
      targetObjectId: action.target.objectId,
      mappingId: extFieldMapping.mappingId,
      undeclaredExtensionFields: undeclared,
    },
  )
}

function assertStockPreparationTargetReady(input = {}) {
  const action = normalizeStockPreparationActionConfig(input)
  assertTargetFieldMapCompleteness(action)
  return action
}

/**
 * 目标表字段存在性探针 — THE PLAN-TIME HALF OF THE READINESS PROBE.
 *
 * THE INCIDENT (2026-09-14). A customer deleted five template columns from the managed 备料 table.
 * Readiness and ensure answered `sandbox_incomplete` / 422 TARGET_SCHEMA_INCOMPLETE, because they
 * run `resolveFieldExistence` against `meta_fields`. Dry-run and apply never looked: the only gate
 * on this path was `assertTargetFieldMapCompleteness` above, which inspects the SHAPE of the pasted
 * `fieldIdMap` and cannot know whether the column behind an id still exists. So the existing-row
 * read came back with the deleted columns as `undefined` in `row.data`, the planner read a missing
 * `componentSourceId`/`path` as `lineage_mismatch` (580 manual_confirm on one project), and a project
 * with NO existing rows took the ADD branch and reported `ready` for 211 rows it could not write.
 *
 * WHAT THIS DOES. Before a single source row is read, and before any plan exists, ask the SAME probe
 * readiness asks — `resolveFieldExistence` from stock-preparation-target-provisioning.cjs — and apply
 * the SAME verdict (`missingPullFields`: required columns + the action's declared `ext_` fields),
 * refusing with the code readiness/ensure already use when the DB-backed read says a column is gone.
 *
 * THE THREE MODES, AND THE ONE THAT REFUSES:
 *   db                         — the host read `meta_fields`; a missing field is a fact => 422.
 *   computed                   — an older host without the DB read; its compute-only map never omits
 *                                a field, so there is nothing to act on => no refusal, no log, no
 *                                change to the result.
 *   computed_scope_unavailable — the DB read refused the object scope (MultitableObjectScopeError:
 *                                a sheet this plugin never claimed) and the probe degraded to the
 *                                compute-only map => same as `computed`.
 * A host without provisioning at all, or a caller that threads nothing, is the pre-probe path verbatim.
 *
 * THE INPUT IS SERVER-HELD. `targetFieldExistence` is `{ provisioning, projectId }`, threaded by the
 * routes exactly like `installedFieldProperties`: the host's own provisioning surface and the staging
 * project derived from the AUTHENTICATED tenant (`resolveIntegrationStagingProjectId(tenantId,
 * undefined)` in http-routes.cjs). No request field reaches it — the body allowlists cannot name it.
 *
 * CAPABILITY-DETECTED HERE TOO, on purpose: the probe is skipped outright — not one host call — when
 * the host lacks the DB read. `resolveFieldExistence` would answer `computed` for such a host, which
 * can never refuse, so calling it would only add a host round-trip to every legacy dry-run; the
 * roughly forty provisioning fakes in this suite that do not implement the read stay untouched. This
 * detects the same capability `resolveFieldExistence` detects; it is not a second existence
 * judgement — the verdict, whenever there is one, is always its.
 *
 * VALUES-FREE: the refusal carries logical ids only — never a physical field id, never a sheet id.
 *
 * THE SHEET IT JUDGES IS THE SHEET THE PLAN READS AND WRITES, OR IT JUDGES NOTHING. The host's DB
 * read takes `(projectId, objectId)` and keys `meta_fields` on the sheet id it DERIVES from that pair
 * (`getObjectSheetId`, packages/core-backend/src/multitable/provisioning.ts — one-way, no IO). The
 * plan does not use that pair: every existing-row read and every write on this path addresses
 * `action.target.sheetId` verbatim, and `normalizeTarget` accepts any sheetId while DEFAULTING the
 * objectId independently, so the two halves of a binding are not required to name one tuple —
 * pre-registry installs do not (see THE CARRY TENANT WALL in http-routes.cjs, which retired exactly
 * this derived-id rule as a refusal). Left unguarded, a divergent binding would let the probe refuse
 * a healthy sheet on the strength of a different one, or pass a broken sheet because the derived
 * one is whole. So the probe derives the id the DB read is about to judge, through the same
 * `getObjectSheetId` the host itself keys on, and runs ONLY when that id is the bound sheet. Any
 * other binding degrades exactly like `computed_scope_unavailable`: no refusal, no log, no host
 * read, the pre-probe result byte for byte. That is the fail-open posture the carry wall settled
 * on for such installs; readiness answers them the same way it always did.
 *
 * HOST FAILURE IS A VALUES-FREE 503, NOT A PLAN. `resolveFieldExistence` degrades a scope refusal
 * and rethrows everything else — a pool or query failure on `meta_fields`. Before this probe no
 * metadata-store error could reach the plan path at all; it must not now reach the operator as a
 * driver string with an inferred status. It is refused as 503 TARGET_SCHEMA_UNAVAILABLE carrying
 * the object id and nothing else (the original stays on `cause` for the server log), the same
 * posture the source side takes for an unreachable source database (SOURCE_UNAVAILABLE, #5586).
 */
async function assertTargetFieldsExist(action, targetFieldExistence, { optionalFieldIds = [] } = {}) {
  // 批次标识 BI-1b (design §6.1 step 2): OPTIONAL ids (the pull-batch band) ride the same round trip and NEVER refuse —
  // appended only when non-empty, so every call without them is byte-identical. The probe answers null on every early
  // return and `{ fieldExistenceMode, optional: { [id]: physical | null } }` once a verdict exists.
  const optionalIds = Array.isArray(optionalFieldIds) ? optionalFieldIds.filter((id) => typeof id === 'string' && id) : []
  if (!isPlainObject(targetFieldExistence)) return null
  const provisioning = targetFieldExistence.provisioning
  const projectId = optionalString(targetFieldExistence.projectId)
  if (!provisioning || !projectId) return null
  // The DB read, the compute-only fallback `resolveFieldExistence` degrades through, and the
  // derivation that names the sheet the read is about: the contract the shared probe calls into,
  // and what every real host has exposed since the provisioning surface existed.
  if (
    typeof provisioning.resolveExistingObjectFieldIds !== 'function'
    || typeof provisioning.resolveFieldIds !== 'function'
    || typeof provisioning.getObjectSheetId !== 'function'
  ) return null
  const objectId = action.target.objectId
  const extensionFieldIds = Array.isArray(action.extensionFieldIds) ? action.extensionFieldIds : []
  let verdict
  try {
    // THE DERIVATION MUST ANSWER A STRING SYNCHRONOUSLY, OR THE PROBE HAS NOT DEGRADED - IT HAS
    // GONE BLIND. `optionalString` here accepts nothing but a string (:137), so ANY other value a
    // future host returns - a Promise above all, which is what `getObjectSheetId` becomes the day
    // the host makes it `async` - normalises to null and falls into the `!judgedSheetId` return
    // below. That return is the DEGRADE path, and it is only safe when the host TOLD us something:
    // an absent or different id is a fact about the binding (see the divergent-binding paragraph
    // above). A Promise is not that fact. It would silently turn the probe off for every install of
    // that host - the incident-shaped target plans and writes unprobed again, with nothing in the
    // response, the log or this suite to show for it. Fail-open by accident is exactly what this
    // probe exists to remove, so the contract is asserted rather than inferred.
    //
    // WHICH OF THE TWO PERMITTED ANSWERS THIS TAKES: the 503. A value the probe cannot compare
    // means the derivation contract it depends on no longer holds, which is the same predicament
    // as a `meta_fields` read that blew up - the probe cannot answer - and it is refused through
    // the SAME values-free 503 TARGET_SCHEMA_UNAVAILABLE below, no new response vocabulary, the
    // reason on `cause` for the server log. Loud and retryable beats silent: readiness/ensure still
    // answer, and the host upgrade gets noticed on the first plan instead of on the next incident.
    //
    // `undefined`/`null` KEEP THEIR EXISTING READING, deliberately: a host answering "I have no id
    // for this pair" is an absence, the same information an empty string already carries here, and
    // it degrades exactly like a divergent binding did before this line existed. Today's host is a
    // pure `stableMetaId` derivation (packages/core-backend/src/multitable/provisioning.ts:187) and
    // returns neither, so no shipped host changes behaviour from this assertion.
    const derivedSheetId = provisioning.getObjectSheetId(projectId, objectId)
    if (derivedSheetId !== undefined && derivedSheetId !== null && typeof derivedSheetId !== 'string') {
      throw new Error('provisioning.getObjectSheetId must answer a string sheet id synchronously')
    }
    const judgedSheetId = optionalString(derivedSheetId)
    if (!judgedSheetId || judgedSheetId !== action.target.sheetId) return null
    const probedFieldIds = templateLogicalFieldIds(withOptionalColumns(action.template)).concat(extensionFieldIds)
    verdict = await resolveFieldExistence({
      provisioning,
      projectId,
      objectId,
      fieldIds: optionalIds.length > 0 ? probedFieldIds.concat(optionalIds) : probedFieldIds,
    })
  } catch (error) {
    const unavailable = new StockPreparationTableActionError(
      503,
      'TARGET_SCHEMA_UNAVAILABLE',
      'target table schema could not be read; retry once the metadata store answers',
      { targetObjectId: objectId },
    )
    unavailable.cause = error
    throw unavailable
  }
  const resolvedIds = isPlainObject(verdict.resolved) ? verdict.resolved : {}
  const bindings = action.target.fieldIdMap
  const unitId = targetFieldMapHasExplicitBindings(bindings) ? bindings.designUnit : 'designUnit'
  const installedUnitId = verdict.fieldExistenceMode === 'db' && optionalString(resolvedIds.designUnit)
  const answer = Object.freeze({
    fieldExistenceMode: verdict.fieldExistenceMode,
    designUnitWritable: Boolean(installedUnitId) && installedUnitId === unitId,
    unboundUnitId: installedUnitId && installedUnitId !== unitId ? installedUnitId : null,
    optional: Object.freeze(Object.fromEntries(optionalIds.map((id) => [id, typeof resolvedIds[id] === 'string' && resolvedIds[id] ? resolvedIds[id] : null]))),
  })
  if (verdict.fieldExistenceMode !== 'db') return answer
  const missingFields = missingPullFields(action.template, verdict.resolved, extensionFieldIds)
  if (missingFields.length === 0) return answer
  throw new StockPreparationTableActionError(
    422,
    'TARGET_SCHEMA_INCOMPLETE',
    'target table is missing template or extension fields; run target readiness/ensure before planning',
    { targetObjectId: objectId, missingFields, fieldExistenceMode: verdict.fieldExistenceMode },
  )
}

function publicActionMetadata(action) {
  const configured = Boolean(action && action.configured === true)
  return {
    actionId: PLM_STOCK_PREPARATION_ACTION_ID,
    kind: TABLE_ACTION_KIND,
    label: 'Apply to target table',
    configured,
    display: {
      genericActionKind: GENERIC_TABLE_ACTION_KIND,
      commandLabel: 'Apply to target table',
      commandLabelZh: 'Apply 到目标表',
      targetLabel: 'configured target table',
      targetLabelZh: '已配置目标表',
      presetLabel: 'PLM stock-preparation preset',
      presetLabelZh: 'PLM 备料预设',
      policyLabel: 'fresh dry-run token + server recompute',
      policyLabelZh: 'fresh dry-run token + 服务端重新计算',
    },
    parameters: [{
      id: 'projectNo',
      label: 'Project number',
      type: 'string',
      required: true,
      trim: true,
    }],
    permissions: {
      dryRun: 'read',
      apply: 'write',
    },
    evidence: {
      valuesFreeIssueEvidence: true,
    },
  }
}

function normalizeActionList(actions) {
  if (actions === undefined || actions === null) return []
  if (Array.isArray(actions)) return actions
  if (isPlainObject(actions)) return Object.values(actions)
  throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CONFIG_INVALID', 'table actions config must be an array/object')
}

/**
 * R4 (S1 fix round 1): the `projectTarget` overlay marker is the REGISTRY's to set (`applyProjectTarget`
 * below) and nobody else's. `normalizeStockPreparationActionConfig` keeps the key when it is present
 * because the routes re-normalize a RESOLVED action through it (`assertStockPreparationTargetReady`)
 * and the marker must survive that trip — which also means a deploy-time config that happened to
 * carry the key would be normalized with it, and a route would then treat the env target as a
 * registry-resolved project sheet (the gate's project branch and the tenant wall both key off the
 * marker). So the config drain strips it: switch on or off, a deployment cannot stamp the marker on
 * itself. Non-objects pass through untouched so the normalizer still raises its own 422.
 */
function withoutDeployTimeProjectTargetMarker(action) {
  if (!isPlainObject(action) || !('projectTarget' in action)) return action
  const { projectTarget: _ignored, ...deployTime } = action
  return deployTime
}

/**
 * The registry, and THE ONE SEAM THAT MAKES REBINDING A SOURCE A RUNTIME ACT.
 *
 * `actions` is still the deploy-time config, still drained into a Map ONCE at construction (which
 * happens inside `createHandlers`, i.e. at plugin activation). That is correct for everything in it
 * — the target sheet, the template, the read plan, the bounds — because all of those are decisions
 * a deployment makes about ITSELF and a restart is a fine cadence for changing them.
 *
 * `source.externalSystemId` is not that kind of fact, and treating it as one is the single biggest
 * onboarding cost this product has. It is a foreign key into a table the customer's own admin
 * already manages from the same workbench, and "point us at your PLM instead of the demo source"
 * was a change that required an implementer to SSH in, edit
 * INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON, and `pm2 restart` — because the value was
 * captured in this Map at activation and every later request read the snapshot.
 *
 * `resolveSourceBinding` is how that stops being true, and WHERE it sits is the whole design:
 *
 *   * it is consulted INSIDE `getTableAction`, which every stock-prep route already calls per
 *     request (dry-run, apply, mvp-persist, large-BOM start/run, reconcile, readiness, the hub
 *     overview join). So a binding written at 10:00 is read by the 10:00:01 request. No restart, no
 *     plugin reload, no cache to invalidate — because there is no cache: the override was never
 *     read until the request asked for it.
 *   * it is consulted AFTER `cloneJson`, so the override mutates this request's private copy and
 *     the deploy-time snapshot in `configs` is never written to. Two tenants resolving different
 *     sources concurrently cannot see each other's.
 *   * it overrides EXACTLY ONE FIELD. `kind`, `readPlan`, `workspaceId`, target, template and bounds
 *     all stay deploy-time. A persisted value that could move `kind` or `readPlan` would let a
 *     workbench click change WHAT IS READ and HOW, not merely WHERE FROM, and would put a
 *     request-reachable path into the B2a registration's `sourceSystemType` / `objectScope`
 *     matching. It cannot: this assigns to `externalSystemId` and nothing else.
 *   * the override is then RE-NORMALIZED through `normalizeSource`, so a stored empty string, a
 *     stored non-string, or a stored value that would fail `requiredString` is refused HERE rather
 *     than reaching `loadTableActionSourceAdapter` as a malformed lookup.
 *
 * FAIL-CLOSED, in both of its directions:
 *   * a resolver that THROWS propagates. It does not fall back to the env default — "the binding
 *     table is unreachable" and "no binding exists" are different facts, and quietly serving the
 *     synthetic demo source because a query failed is exactly the silent-wrong-source failure this
 *     whole line exists to prevent.
 *   * a resolver that returns null/undefined means NO OVERRIDE, and the env default stands. That is
 *     the pre-migration state and it is byte-identical to the behaviour before this seam existed —
 *     which is what lets an existing deployment upgrade without touching anything.
 *   * a wired resolver invoked WITHOUT a tenant scope is refused, not skipped. Silently declining to
 *     look up an override because the caller forgot to pass a tenant would resolve the env default
 *     while an admin's chosen source sat unread in the table, and it would do so invisibly. Every
 *     stock-prep call site passes a scope; a future one that forgets gets a 500 naming the omission.
 *
 * NOTE WHAT THIS DOES NOT RELAX. `loadTableActionSourceAdapter` still re-checks the resolved system:
 * it must exist in the caller's tenant, and `system.kind` must equal `action.source.kind`, or the
 * read is refused with TABLE_ACTION_SOURCE_INVALID before any adapter is built. So a binding row
 * left dangling by a later delete, or one written against a system whose kind no longer matches,
 * fails loudly at read time rather than reading the wrong place.
 */
function createStockPreparationTableActionRegistry({ actions, resolveSourceBinding, resolveProjectTarget, checkDeletedProject } = {}) {
  const configs = new Map()
  for (const action of normalizeActionList(actions)) {
    const normalized = normalizeStockPreparationActionConfig(withoutDeployTimeProjectTargetMarker(action))
    configs.set(normalized.actionId, normalized)
  }
  const sourceBindingResolver = typeof resolveSourceBinding === 'function' ? resolveSourceBinding : null
  // S1: the PROJECT-SHEET overlay (ADR §3 「统一接缝」), applied AFTER the source binding. Wired by the
  // route layer only when the registry store exists; the resolver itself reads the switch PER CALL
  // and answers null while it is off, so for every lookup that carries a tenant a wired resolver
  // with the switch off answers byte-identically to no resolver at all (T-03 pins it deep-equal).
  // The one thing that does NOT follow the switch is the tenant-scope rule below: a wired resolver
  // refuses a tenant-less lookup 500 TABLE_ACTION_SOURCE_BINDING_SCOPE_REQUIRED BEFORE the resolver
  // (and so the switch) is consulted — the same rule the source binding applies, and every shipped
  // route lookup carries a tenant. The same three fail-closed rules the source binding states apply:
  // a throw propagates (ABSENT / ARCHIVED / PROJECT_NO_REQUIRED are the resolver's own typed
  // refusals), null means NO OVERRIDE, and a lookup without a tenant is refused rather than skipped.
  const projectTargetResolver = typeof resolveProjectTarget === 'function' ? resolveProjectTarget : null

  async function applyProjectTarget(action, input) {
    if (!projectTargetResolver) return action
    const tenantId = optionalString(input.tenantId)
    if (!tenantId) {
      throw new StockPreparationTableActionError(
        500,
        'TABLE_ACTION_SOURCE_BINDING_SCOPE_REQUIRED',
        'a project-sheet resolver is configured but this table-action lookup carried no tenant scope',
        { actionId: action.actionId },
      )
    }
    const resolved = await projectTargetResolver({
      tenantId,
      projectNo: optionalString(input.projectNo),
      targetPurpose: optionalString(input.targetPurpose) || 'write',
      actionId: action.actionId,
      // S2 (ADR §2 「客户包」): the action's declared `ext_` band — server config, never request input
      // — so the project binding maps those columns too and the completeness gate is satisfied by a
      // sheet that carries them. Spread only when declared: an action without a band hands the
      // resolver exactly the S1 input.
      ...(Array.isArray(action.extensionFieldIds) && action.extensionFieldIds.length > 0
        ? { extensionFieldIds: [...action.extensionFieldIds] }
        : {}),
    })
    if (!resolved || !isPlainObject(resolved.target)) return action
    // Re-normalize through `normalizeTarget`, the ONE definition of a valid target, exactly as the
    // source binding re-normalizes through `normalizeSource`. The marker rides beside it so a route
    // can tell a resolved project sheet from the env target without comparing ids.
    return {
      ...action,
      target: normalizeTarget(resolved.target),
      projectTarget: {
        projectNo: resolved.projectNo,
        status: resolved.status,
        // The DEPLOYMENT's own env target objectId, captured before the overlay replaces it: the
        // fourth condition of the apply write gate reads it (ADR §3 「写入门」), and it is the one
        // value from the env action the switch still reads.
        deploymentTargetObjectId: action.target.objectId,
      },
    }
  }

  async function applyPersistedSourceBinding(action, input) {
    if (!sourceBindingResolver) return action
    const tenantId = optionalString(input.tenantId)
    if (!tenantId) {
      throw new StockPreparationTableActionError(
        500,
        'TABLE_ACTION_SOURCE_BINDING_SCOPE_REQUIRED',
        'a persisted source binding is configured but this table-action lookup carried no tenant scope',
        { actionId: action.actionId },
      )
    }
    const bound = optionalString(await sourceBindingResolver({
      tenantId,
      workspaceId: optionalString(input.workspaceId),
      actionId: action.actionId,
    }))
    if (!bound) return action
    // Re-normalize rather than assigning in place: `normalizeSource` is the ONE definition of what a
    // valid source is, and a stored value has to clear the same bar a configured one does.
    return { ...action, source: normalizeSource({ ...action.source, externalSystemId: bound }) }
  }

  return {
    getDeploymentTarget() {
      const action = configs.get(PLM_STOCK_PREPARATION_ACTION_ID)
      return action ? cloneJson(action.target) : null
    },
    async listTableActions() {
      const action = configs.get(PLM_STOCK_PREPARATION_ACTION_ID)
      // Deliberately NOT binding-resolved: `publicActionMetadata` projects the action's SHAPE
      // (parameters, permissions, labels, whether it is configured at all) and names no source, so
      // resolving one here would be a per-request lookup nothing reads.
      return [publicActionMetadata(action)]
    },
    async getTableAction(input = {}) {
      const actionId = optionalString(input.actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      if (actionId !== PLM_STOCK_PREPARATION_ACTION_ID) {
        throw new StockPreparationTableActionError(404, 'TABLE_ACTION_NOT_FOUND', `table action not found: ${actionId}`, { actionId })
      }
      const action = configs.get(actionId)
      if (!action) {
        throw new StockPreparationTableActionError(422, 'TABLE_ACTION_NOT_CONFIGURED', `table action is not configured: ${actionId}`, { actionId })
      }
      // Refuse an already deleted project before even consulting its saved source binding.
      // Provisioning and readiness lookups do not name a project and can still recreate it.
      if (checkDeletedProject && optionalString(input.projectNo) && optionalString(input.tenantId)) {
        await checkDeletedProject({ tenantId: optionalString(input.tenantId), projectNo: optionalString(input.projectNo),
          targetPurpose: optionalString(input.targetPurpose) || 'write', boundTarget: action.target })
      }
      return applyProjectTarget(await applyPersistedSourceBinding(cloneJson(action), input), input)
    },
  }
}

function normalizeActionParameters(value) {
  if (!isPlainObject(value)) {
    throw new StockPreparationTableActionError(400, 'TABLE_ACTION_PARAMETERS_INVALID', 'parameters must be an object', { field: 'parameters' })
  }
  const allowed = new Set(['projectNo'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new StockPreparationTableActionError(400, 'TABLE_ACTION_PARAMETERS_INVALID', `unsupported parameter: ${key}`, { field: `parameters.${key}` })
    }
  }
  const projectNo = optionalString(value.projectNo)
  if (!projectNo) {
    throw new StockPreparationTableActionError(400, 'TABLE_ACTION_PARAMETERS_INVALID', 'projectNo is required', { field: 'parameters.projectNo' })
  }
  return { projectNo }
}

function ensureRecordsApi(recordsApi) {
  if (!recordsApi || typeof recordsApi.queryRecords !== 'function') {
    throw new StockPreparationTableActionError(501, 'TABLE_ACTION_RECORDS_API_UNAVAILABLE', 'table action requires multitable.records.queryRecords')
  }
  return recordsApi
}

function ensureWriteRecordsApi(recordsApi) {
  ensureRecordsApi(recordsApi)
  if (typeof recordsApi.createRecord !== 'function' || typeof recordsApi.patchRecord !== 'function') {
    throw new StockPreparationTableActionError(501, 'TABLE_ACTION_RECORDS_API_UNAVAILABLE', 'table action apply requires queryRecords/createRecord/patchRecord')
  }
  return recordsApi
}

// A shadowed key can conceal a second candidate for an otherwise unique target.
const EXISTING_ROW_AMBIGUOUS_KEY = Symbol('existingRow.ambiguousKey')

function unmapRecordFields(record, fieldIdMap = {}) {
  return unmapRecordWithInverse(record, invertFieldIdMap(fieldIdMap || {}))
}

// GOV-05: the ONE place the records API's `createdBy` (meta_records.created_by) used to be dropped.
// It rides out on the planner's Symbol key — never as a string key, so it is not a column, not in
// `Object.keys`, not in stableStringify (buildRevision), not in JSON (responses / token store). Set
// only when the host surfaced a non-blank string; a NULL created_by (plugin-written row) leaves the
// key ABSENT. Read from the RECORD envelope, never from `data`: a `createdBy` cell cannot forge it.
function unmapRecordWithInverse(record, inverse) {
  const data = isPlainObject(record && record.data) ? record.data : record
  const out = {}
  let ambiguous = false
  for (const [field, value] of Object.entries(data || {})) {
    const logical = inverse[field] || field
    if (Object.hasOwn(out, logical)) {
      ambiguous = true
      if (logical === 'idempotencyKey') Object.defineProperty(out, EXISTING_ROW_AMBIGUOUS_KEY, { value: true })
    }
    out[logical] = value
  }
  if (ambiguous) Object.defineProperty(out, EXISTING_ROW_AMBIGUOUS_FIELDS, { value: true })
  const createdBy = isPlainObject(record) && data !== record ? record.createdBy : undefined
  if (typeof createdBy === 'string' && createdBy.trim() !== '') out[EXISTING_ROW_CREATED_BY] = createdBy
  return out
}

// Batch-refresh step 4 (PR-1, design §6.5): the record id + version the project-scoped read used to
// drop, on the planner's Symbol key — hash-neutral exactly like EXISTING_ROW_CREATED_BY above (pinned
// by stock-preparation-continuation-golden.test.cjs). ENVELOPE records only (`data` present, read from
// the envelope, never from `data`), and only for a non-blank string id; otherwise the key is ABSENT.
// Nothing outside the continuation pairing module reads it.
function withExistingRowRecordRef(row, record) {
  const id = isPlainObject(record) && isPlainObject(record.data) ? record.id : undefined
  if (typeof id !== 'string' || id.trim() === '') return row
  const version = Number.isInteger(record.version) ? record.version : null
  row[EXISTING_ROW_RECORD_REF] = Object.freeze({ id, version })
  return row
}

// 人工补充行 B1 (ADR §5.1): which `manual:` prefix row a record is — 'manual' (M′), 'unbound_prefix', or null (not a
// prefix row). M′ reads the record ENVELOPE directly (its `id` and `createdBy`, never a `data` cell and never the
// EXISTING_ROW_RECORD_REF Symbol) and the key from the unmapped row; (a′) is the bound target's objectId.
function manualPrefixKindOf(target, record, row) {
  const envelope = isPlainObject(record) && isPlainObject(record.data) ? record : null
  return classifyManualPrefixRow({
    objectId: target && target.objectId,
    createdBy: envelope ? envelope.createdBy : undefined,
    recordId: envelope ? envelope.id : undefined,
    key: row.idempotencyKey,
  })
}

async function readExistingStockPreparationRows(recordsApi, target, projectNo, options = {}) {
  const api = ensureRecordsApi(recordsApi)
  const limit = positiveInteger(options.limit, 'existingRows.limit', DEFAULT_EXISTING_ROWS_PAGE_LIMIT)
  const maxPages = positiveInteger(options.maxPages, 'existingRows.maxPages', DEFAULT_EXISTING_ROWS_MAX_PAGES)
  // 批次标识 BI-1b (design §4.4): the server-held band (PHYSICAL ids), validated before the first page. Absent => the
  // rows and the parked-prefix Symbol are byte-identical (no strip, no Symbol).
  const pullBatchBand = normalizePullBatchReaderBand(options.pullBatchBand, { fieldIdMap: target.fieldIdMap })
  const rows = []
  const inverse = invertFieldIdMap(target.fieldIdMap || {})
  // 人工补充行 B1 (ADR §5.1): EVERY row whose key starts with `manual:` leaves planning here, page by page — the M′
  // rows as manual rows, the rest counted as unbound prefix rows. Neither enters the array the planner, the
  // revision, the settlement digest, the change plan, the export gate's digest or pilot readiness read; both ride on
  // the array's non-enumerable Symbol (stock-preparation-manual-rows.cjs EXISTING_ROWS_MANUAL_PREFIX), attached only
  // when the read found one, so a sheet without a prefix row reads byte-identically (continuation golden).
  const prefixRows = createManualPrefixCollector()
  // Only the read-only demand scan needs foreign rows and unbound manual keys.
  const wholeSheet = options.wholeSheetForDemand === true
  const filters = wholeSheet ? {} : {
    [mapFieldName('projectNo', target.fieldIdMap)]: projectNo,
  }
  for (let page = 0; page < maxPages; page += 1) {
    const offset = page * limit
    const pageRows = await api.queryRecords({
      sheetId: target.sheetId,
      filters,
      limit,
      offset,
    })
    if (!Array.isArray(pageRows)) {
      throw new StockPreparationTableActionError(500, 'TABLE_ACTION_RECORDS_API_INVALID', 'queryRecords must return an array')
    }
    for (const record of pageRows) {
      const row = withExistingRowRecordRef(unmapRecordWithInverse(record, inverse), record)
      // 批次标识 BI-1b: BEFORE the prefix classification, so a parked manual row carries the Symbol too (BI-2 reads it).
      if (pullBatchBand) stripPullBatchBand(row, record, pullBatchBand)
      if (wholeSheet) {
        rows.push(row)
        continue
      }
      const prefixKind = manualPrefixKindOf(target, record, row)
      if (prefixKind) {
        prefixRows.add(prefixKind, row, isPlainObject(record) && isPlainObject(record.data) ? record.id : null)
        continue
      }
      // 清空后的 null 与旧表缺列等价。
      const unitKey = options.unboundUnitId || 'designUnit'
      const unit = options.unboundUnitId ? (record.data || record)[unitKey] : row.designUnit
      if (unit == null || (typeof unit === 'string' && !unit.trim())) {
        delete row[unitKey]
      } else if (options.unboundUnitId) {
        throw new StockPreparationTableActionError(422, 'TARGET_SCHEMA_INCOMPLETE', '主表中还有单位，请先恢复单位列映射。', {
          targetObjectId: target.objectId, fieldMapMode: 'explicit', missingFields: ['designUnit'],
        })
      }
      rows.push(row)
    }
    // THE RAW PAGE decides (ADR §5.1, the two fixed rules): the last page is the one the HOST returned short, and
    // maxPages counts the host's pages — never the rows left after the prefix rows came out, or a page that held a
    // manual row would read as the last one and the PLM rows behind it would never be planned.
    if (pageRows.length < limit) return prefixRows.attachTo(rows)
  }
  throw new StockPreparationTableActionError(422, 'TABLE_ACTION_EXISTING_ROWS_TOO_LARGE', 'existing stock-preparation rows exceeded maxPages', {
    maxPages,
  })
}

// Archive replay and selected dispatch use the same server-derived batch columns
// as a live pull. Labels must never enter the material comparison or its digest.
function readSelectedProjectRows(recordsApi, provisioning, scope, target) {
  const pullBatchBand = pullBatchLanes.derivePullBatchBand({
    provisioning, projectId: scope.tenantId + ':integration-core', target,
  })
  return readExistingStockPreparationRows(recordsApi, target, scope.projectNo, { pullBatchBand })
}

// #5860 option A — ONE SHEET = ONE PROJECT, enforced at the table level.
//
// `readExistingStockPreparationRows` above is project-scoped by design (its filter is the projectNo
// field), so `missingFromPlmPolicy=mark_inactive` only ever sweeps rows of the SAME project. A pull of
// project B into a sheet that already holds project A therefore leaves A's rows `active=true` and the
// fill views (sorted by parentComponentCode) show A first. This guard looks at the rows the
// project-scoped read cannot see: ACTIVE rows whose projectNo differs from `parameters.projectNo`.
//
// BOUNDED READ, SAME BOUNDS, SAME TRUNCATION POLICY AS THE PROJECT-SCOPED READ. The scan pages the
// WHOLE sheet, unfiltered (the records API only speaks equality, so "projectNo != X" cannot be pushed
// down, and an `active = 'true'` text-equality filter would miss the 1 / "1" / "yes" / "y" values the
// fill view reads as true — see `stockPreparationRowIsActive`), with the SAME page limit / maxPages,
// and when the bound is hit:
//   * >= 1 foreign active row already seen -> refuse with TARGET_SHEET_FOREIGN_PROJECT and
//     `scanTruncated: true` (a partial scan that saw one foreign row is proof enough);
//   * 0 foreign rows seen -> refuse with TABLE_ACTION_EXISTING_ROWS_TOO_LARGE exactly like the
//     project-scoped read does at its own bound. That read never tolerates truncation (it throws
//     rather than plan off a partial set), so this one does not either: there is no ALLOW-on-truncation
//     branch, and `scanTruncated` only ever travels on a refusal.
//
// VALUES-FREE. The details carry two integers and an optional boolean — never a project number, never a
// row value.
//
// WHAT COUNTS AS ACTIVE is the FILL VIEW's reading, not the planner's: the view's `active` filter goes
// through `toComparableBoolean` (packages/core-backend/src/routes/univer-meta.ts, ~:2836), and the
// automation `update_record` bare UPDATE can store any of the shapes it accepts. The helper below is
// that rule set copied verbatim, so the rows this guard counts are exactly the rows the customer sees.
//
// WHAT COUNTS AS THE SAME PROJECT is RAW exact equality with `parameters.projectNo` — the same text
// equality the project-scoped read pushes down as SQL. A stored "P-001 " is NOT "P-001" to that read
// (mark_inactive will never sweep it), so it is foreign here too; trimming would open exactly the hole
// the guard exists to close.
function stockPreparationRowIsActive(value, options) {
  // Copied from toComparableBoolean (univer-meta.ts): null/undefined -> null; boolean as is; number
  // -> !== 0; string -> trim+lower: '' -> null, true/1/yes/y -> true, false/0/no/n -> false, any other
  // non-empty string -> true; anything else -> Boolean(value). Only a strict `true` is active here.
  // Demand must distinguish an explicit false from a fallback coercion.
  const strict = options?.strict === true
  if (value === null || value === undefined) return strict ? null : false
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return strict && value !== 0 && value !== 1 ? null : value !== 0
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase()
    if (s === '') return strict ? null : false
    if (s === 'true' || s === '1' || s === 'yes' || s === 'y') return true
    if (s === 'false' || s === '0' || s === 'no' || s === 'n') return false
    return strict ? null : true
  }
  return strict ? null : Boolean(value)
}

// Only computeDryRun's private review lane collects the physical marker set. All other
// callers still refuse split rows, including the pre-token and in-lease apply checks.
const SELECTED_REVIEW_SCAN = Symbol('selectedReviewScan')
const splitMarker = value => typeof value === 'string' && value.trimStart().startsWith('split:')

function refuseSelectedReview() {
  throw new StockPreparationTableActionError(
    409,
    'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED',
    '此表已有下发的拆分记录，请先到批次历史核对来源和数量。',
    { reason: 'selected_append_review_required', partial: false },
  )
}

// Whole-plan confirmation can change the old side of an existing relationship.
// Match both its physical record and key during the existing full-sheet scan.
// Hold presence flags are not evidence of what a department has completed.
function specificationCheck(records, target, projectNo) {
  const changes = records?.filter(record => Object.hasOwn(record.fields, 'componentSpec'))
  if (!changes?.length) return null
  const byId = new Map(changes.map(record => [record.recordId, record]))
  const keys = new Set(changes.map(record => record.key))
  const matched = new Set()
  const physicalKey = target.fieldIdMap?.idempotencyKey
  let ambiguous = byId.size !== changes.length || keys.size !== changes.length
  let protectedChange = false
  return {
    observe(raw, row) {
      const change = byId.get(raw?.id)
      if (!change && !keys.has(row.idempotencyKey) && !keys.has(raw?.data?.idempotencyKey)
        && !(physicalKey && keys.has(raw?.data?.[physicalKey]))) return
      if (!change || matched.has(raw.id) || row[EXISTING_ROW_AMBIGUOUS_FIELDS]
        || !Number.isSafeInteger(raw.version) || raw.version < 1 || (raw.sheetId != null && raw.sheetId !== target.sheetId)
        // For an automatic two-row reopening both observations must still be current under the lock.
        || (Object.hasOwn(change, 'recordVersion') && (raw.version !== change.recordVersion || !row.parentSourceId
          || (row.componentSpec ?? null) !== change.fields.componentSpec.before))
        || row.projectNo !== projectNo || row.active !== true || row.idempotencyKey !== change.key) {
        ambiguous = true
        return
      }
      matched.add(raw.id)
      if (changesProtectedStockPreparationSpec(row, change.fields.componentSpec.after)) protectedChange = true
    },
    refusal() {
      if (ambiguous || matched.size !== changes.length) return 'protected_spec_unverified'
      return protectedChange ? 'protected_spec_change' : null
    },
  }
}

async function assertTargetSheetHoldsNoForeignActiveRows(recordsApi, target, projectNo, options = {}) {
  const api = ensureRecordsApi(recordsApi)
  const limit = positiveInteger(options.limit, 'existingRows.limit', DEFAULT_EXISTING_ROWS_PAGE_LIMIT)
  const maxPages = positiveInteger(options.maxPages, 'existingRows.maxPages', DEFAULT_EXISTING_ROWS_MAX_PAGES)
  const filters = {}
  const foreignProjects = new Set()
  // All pages use the same resolved target. Keep this lookup local to this scan.
  const inverse = invertFieldIdMap(target.fieldIdMap || {})
  const physicalKey = target.fieldIdMap?.idempotencyKey
  const specs = specificationCheck(options.specRecords, target, projectNo)
  const retryRunId = options.prepCheck?.retryRunId
  const retryKey = retryRunId && mapFieldName(target.keyField || 'idempotencyKey', target.fieldIdMap)
  const landed = new Set()
  let rowCount = 0
  let foreignActiveRowCount = 0
  let hasSelectedAppendMarker = false
  let scanTruncated = true
  for (let page = 0; page < maxPages; page += 1) {
    const offset = page * limit
    const pageRows = await api.queryRecords({
      sheetId: target.sheetId,
      filters,
      limit,
      offset,
    })
    if (!Array.isArray(pageRows)) {
      throw new StockPreparationTableActionError(500, 'TABLE_ACTION_RECORDS_API_INVALID', 'queryRecords must return an array')
    }
    rowCount += pageRows.length
    for (const raw of pageRows) {
      const row = unmapRecordWithInverse(raw, inverse)
      specs?.observe(raw, row)
      options.quantities?.get(row.idempotencyKey)?.push({
        recordId: raw?.id, totalQuantity: row.totalQuantity,
        rawQuantity: row.projectNo === projectNo && row.active === true && !row[EXISTING_ROW_AMBIGUOUS_FIELDS] ? row.rawQuantity : null,
      })
      options.prepCheck?.observe(row)
      // Use the writer's lookup column. A logical alias on a mapped sheet cannot prove a hit.
      if (retryRunId && raw?.id && row.projectNo === projectNo && !row[EXISTING_ROW_AMBIGUOUS_FIELDS]
        && row.lastPlmRefreshRunId === retryRunId && row.lastPlmRefreshDecision === DECISIONS.ADD) {
        const key = raw.data?.[retryKey]
        if (typeof key === 'string' && key) landed.add(key)
      }
      if (options.protectSelectedAppends === true && !hasSelectedAppendMarker) {
        const data = isPlainObject(raw?.data) ? raw.data : raw
        // The key is only a stop marker here. Proving a dispatched split requires its server-held
        // receipt. Inspect both aliases before normalization and include inactive rows until a
        // receipt-aware retirement can distinguish retired rows from accidental inactivation.
        const physical = physicalKey ? data?.[physicalKey] : undefined
        const logical = data?.idempotencyKey
        if (splitMarker(physical) || splitMarker(logical)) {
          const markers = options[SELECTED_REVIEW_SCAN]
          if (!markers || row[EXISTING_ROW_AMBIGUOUS_FIELDS] || row.projectNo !== projectNo || row.active !== true
            || !/^split:v1:[a-f0-9]{64}$/.test(row.idempotencyKey) || !raw.id || markers.has(raw.id)) {
            hasSelectedAppendMarker = true
          } else markers.set(raw.id, { key: row.idempotencyKey, version: raw.version })
        }
      }
      if (!stockPreparationRowIsActive(row.active)) continue
      if (row.projectNo === projectNo) continue
      foreignActiveRowCount += 1
      foreignProjects.add(typeof row.projectNo === 'string' ? row.projectNo : JSON.stringify(row.projectNo === undefined ? null : row.projectNo))
    }
    if (pageRows.length < limit) {
      scanTruncated = false
      break
    }
  }
  if (foreignActiveRowCount > 0) {
    throw new StockPreparationTableActionError(
      409,
      'TARGET_SHEET_FOREIGN_PROJECT',
      '目标表已包含其他项目的有效行，请为新项目新建备料表',
      {
        foreignProjectCount: foreignProjects.size,
        foreignActiveRowCount,
        ...(scanTruncated ? { scanTruncated: true } : {}),
      },
    )
  }
  if (scanTruncated) {
    throw new StockPreparationTableActionError(422, 'TABLE_ACTION_EXISTING_ROWS_TOO_LARGE', 'existing stock-preparation rows exceeded maxPages', {
      maxPages,
      scan: 'foreign_project',
    })
  }
  if (hasSelectedAppendMarker) refuseSelectedReview()
  return {
    specRefusal: specs?.refusal(),
    // The next full-sheet scan must still end on a SHORT page. Inactive and manual
    // rows still occupy space, and retiring a row never offsets an ADD.
    assertPlanFits(plan, attemptedEnd = 0) {
      options.prepCheck?.assertSafe(plan)
      let additions = 0
      for (const [index, decision] of plan.decisions.entries()) {
        if (decision.decision !== DECISIONS.ADD) continue
        if (index < attemptedEnd && plan.runId === retryRunId && landed.has(decision.idempotencyKey)) continue
        additions += 1
      }
      if (rowCount + additions >= limit * maxPages) {
        throw new StockPreparationTableActionError(422, 'TABLE_ACTION_CAPACITY_EXCEEDED',
          '本次未写入。算上已停用的行，新增后备料表将达到或超过 10 万行，系统无法完整读取。请联系备料管理员，等表容量问题解决后再拉取。',
          { partial: false })
      }
    },
  }
}

// ── #4160: logical-key <-> physical fieldId translation, bound to the ONE records entry point ──────
//
// The frozen templates declare LOGICAL field keys ('snapshotBatchId'); provisioning materializes each
// one as a DERIVED physical fieldId ('fld_<sha1(projectId:objectId:fieldId)>' — see the platform's
// getObjectFieldId). The multitable records service only ever speaks physical ids: an unknown key is
// rejected outright by buildNormalizedPatch (writes) and normalizeQueryFilters (filters), and the rows
// it returns are keyed by physical id. So EVERY stock-preparation read and write must translate.
//
// The translation is bound HERE — inside the single target-scoped records API that every stock-prep
// records call already goes through — precisely so that "forgot to call resolveFieldIds" stops being a
// convention a module can silently omit (which is exactly how #4160 shipped) and becomes structurally
// impossible. There are exactly TWO modes and a target that declares NEITHER is REJECTED (fail-closed):
//
//   'logical'    (default) — the caller passes `provisioning` + the staging `projectId`; the map is
//                  resolved HERE from the target's frozen template via provisioning.resolveFieldIds.
//                  Writes (data / changes) and reads (filters) are translated key-by-key, an UNKNOWN
//                  logical key THROWS (never a silent drop), and returned rows are translated BACK so
//                  callers keep reading/writing logical keys.
//   'pre_mapped'          — the C4 apply path only: its writer already maps every payload key through
//                  the operator-configured `target.fieldIdMap`, so this API must not map a second time.
//                  Both of its call sites pass the mode EXPLICITLY — an opt-out you cannot fall into.
const FIELD_ID_TRANSLATION_MODES = Object.freeze(['logical', 'pre_mapped'])
const MVP_TEMPLATE_BY_OBJECT_ID = new Map(
  // The confirmation-decision LEDGER template rides the same registry so its
  // scoped records API translates logical keys exactly like the MVP tables'.
  // It is NOT thereby part of the frozen nine-table MVP surface.
  //
  // The CANONICAL main-table template rides it too. It was added for ONE consumer
  // — confirm-writes' applyCarryViaConfirm, whose K2 confirm write used to address
  // a provisioning-resolved canonical sheet by logical field keys — and that
  // consumer NO LONGER USES IT: the carry executor now takes the bound table
  // action's `target` and translates through the target's own `fieldIdMap`,
  // because this registry is keyed by objectId and a sandbox twin's restamped
  // objectId is not in it (see that module's carry header). The entry is retained
  // rather than removed: membership grants TRANSLATION only, never authorization,
  // and each module's own guard (confirm-writes MVP_OBJECT_ID_SET, the ledger's
  // pinned OBJECT_ID, the carry executor's bound target) stays the wall.
  //
  // S3 (R-37): the PROJECT OVERVIEW template rides it for the same reason the ledger does — its
  // refresh writes rows by logical key through the one scoped records API. Translation only; the
  // overview module's pinned OBJECT_ID is its wall, and the host's capability clamp is the people's.
  [...STOCK_PREPARATION_MVP_TABLE_TEMPLATES, STOCK_PREPARATION_CONFIRMATION_DECISION_TABLE_TEMPLATE, STOCK_PREPARATION_MAIN_TABLE_TEMPLATE, STOCK_PREPARATION_PROJECT_OVERVIEW_TABLE_TEMPLATE]
    .map((template) => [template.objectId, template]),
)

// Resolve the target objectId's frozen logical field ids to physical ids. Fail-closed on every step:
// an unknown objectId, a provisioning API without resolveFieldIds, or ANY declared logical field the
// platform did not resolve — a partial map would silently drop columns on write.
async function resolveTargetFieldIds(provisioning, projectId, objectId) {
  // S1: a PROJECT SHEET carries exactly the frozen main-table columns under a per-project objectId
  // (stock-preparation-project-targets.cjs `projectSheetTemplate`), so it translates through the
  // main template. Membership here grants TRANSLATION only, never authorization — each module's own
  // guard stays the wall, exactly as the registry's header says of the canonical entry.
  const template = isStockPreparationProjectSheetObjectId(objectId)
    ? STOCK_PREPARATION_MAIN_TABLE_TEMPLATE
    : MVP_TEMPLATE_BY_OBJECT_ID.get(objectId)
  if (!template) {
    throw new StockPreparationTableActionError(500, 'TABLE_ACTION_FIELD_IDS_UNRESOLVED', 'target objectId has no frozen stock-preparation template to resolve field ids from', { objectId })
  }
  if (!provisioning || typeof provisioning.resolveFieldIds !== 'function' || !optionalString(projectId)) {
    throw new StockPreparationTableActionError(503, 'TABLE_ACTION_FIELD_IDS_UNRESOLVED', 'target-scoped records API requires multitable.provisioning.resolveFieldIds and the resolution projectId', { objectId })
  }
  const fieldIds = template.fields.map((field) => field.id)
  const resolved = await provisioning.resolveFieldIds({ projectId, objectId, fieldIds })
  const map = {}
  const missingFields = []
  for (const fieldId of fieldIds) {
    const physical = optionalString(isPlainObject(resolved) ? resolved[fieldId] : null)
    if (physical) map[fieldId] = physical
    else missingFields.push(fieldId)
  }
  if (missingFields.length > 0) {
    throw new StockPreparationTableActionError(500, 'TABLE_ACTION_FIELD_IDS_UNRESOLVED', 'target-scoped records API could not resolve every declared field id', { objectId, missingFields })
  }
  return map
}

function validateResolvedTargetFieldIds(objectId, candidate) {
  const template = MVP_TEMPLATE_BY_OBJECT_ID.get(objectId)
  if (!template || !isPlainObject(candidate)) {
    throw new StockPreparationTableActionError(500, 'TABLE_ACTION_FIELD_IDS_UNRESOLVED', 'pre-resolved target field ids are invalid', { objectId })
  }
  const expected = template.fields.map((field) => field.id)
  if (Object.keys(candidate).length !== expected.length) {
    throw new StockPreparationTableActionError(500, 'TABLE_ACTION_FIELD_IDS_UNRESOLVED', 'pre-resolved target field ids are incomplete', { objectId })
  }
  const out = {}
  for (const fieldId of expected) {
    const physical = optionalString(candidate[fieldId])
    if (!physical) {
      throw new StockPreparationTableActionError(500, 'TABLE_ACTION_FIELD_IDS_UNRESOLVED', 'pre-resolved target field ids are incomplete', { objectId })
    }
    out[fieldId] = physical
  }
  return out
}

function invertFieldIdMap(fieldIds) {
  const inverse = {}
  for (const [logical, physical] of Object.entries(fieldIds)) inverse[physical] = logical
  return inverse
}

// Fail-closed key translation: an unknown logical key THROWS. Silently dropping it would write a row
// that is missing a column the caller believed it had written — a green lie.
function toPhysicalFieldId(logicalKey, fieldIds, objectId, part) {
  const physical = fieldIds[logicalKey]
  if (!physical) {
    throw new StockPreparationTableActionError(500, 'TABLE_ACTION_UNKNOWN_LOGICAL_FIELD', 'records API call used a field the target template does not declare', {
      field: logicalKey,
      part,
      targetObjectId: objectId,
    })
  }
  return physical
}

function toPhysicalKeys(source, fieldIds, objectId, part) {
  const out = {}
  for (const [key, value] of Object.entries(isPlainObject(source) ? source : {})) {
    out[toPhysicalFieldId(key, fieldIds, objectId, part)] = value
  }
  return out
}

// Reverse direction: the records service returns { id, sheetId, version, data: { <physical>: value } }.
// Only `data` keys are translated — id / sheetId / version (and the recordId the callers patch by) are
// platform identities and pass through untouched. A physical key with no logical twin (a field outside
// the frozen template) is passed through as-is rather than dropped.
function toLogicalRecord(record, inverse) {
  if (!isPlainObject(record) || !isPlainObject(record.data)) return record
  const data = {}
  for (const [key, value] of Object.entries(record.data)) {
    data[Object.prototype.hasOwnProperty.call(inverse, key) ? inverse[key] : key] = value
  }
  return { ...record, data }
}

async function createTargetScopedRecordsApi(recordsApi, target, options = {}) {
  const readOnly = options.readOnly === true
  const api = readOnly ? ensureRecordsApi(recordsApi) : ensureWriteRecordsApi(recordsApi)
  const mode = optionalString(options.fieldIdTranslation) || 'logical'
  if (!FIELD_ID_TRANSLATION_MODES.includes(mode)) {
    throw new StockPreparationTableActionError(500, 'TABLE_ACTION_FIELD_ID_TRANSLATION_INVALID', 'unsupported fieldIdTranslation mode', { fieldIdTranslation: mode })
  }
  const objectId = optionalString(target && target.objectId)
  const fieldIds = mode === 'logical'
    ? options.resolvedFieldIds
      ? validateResolvedTargetFieldIds(objectId, options.resolvedFieldIds)
      : await resolveTargetFieldIds(options.provisioning, options.projectId, objectId)
    : null
  const inverse = fieldIds ? invertFieldIdMap(fieldIds) : null

  function withTargetSheet(input = {}) {
    if (input.sheetId && input.sheetId !== target.sheetId) {
      throw new StockPreparationTableActionError(403, 'TABLE_ACTION_TARGET_SCOPE_VIOLATION', 'records API call attempted to leave configured target sheet')
    }
    return { ...input, sheetId: target.sheetId }
  }

  async function queryRecords(input = {}) {
    const scoped = withTargetSheet(input)
    if (mode === 'pre_mapped') return api.queryRecords(scoped)
    if (scoped.filters !== undefined) scoped.filters = toPhysicalKeys(scoped.filters, fieldIds, objectId, 'filters')
    const rows = await api.queryRecords(scoped)
    // A non-array passes straight through so each caller's own "queryRecords must return an array"
    // guard still fires (rather than being masked by a mapping TypeError).
    return Array.isArray(rows) ? rows.map((row) => toLogicalRecord(row, inverse)) : rows
  }

  const scopedApi = { queryRecords }
  // W8-4 (L1): forward the host's request-scoped metadata memo. It carries no sheetId, reads no
  // row and grants nothing, so there is nothing here for withTargetSheet to fence — but the scoped
  // api is a FRESH object, so anything not forwarded is invisible to every caller behind this
  // fence, and the memo would silently never engage. Absent on a host that does not offer it.
  // Placed BEFORE the read-only return on purpose: a read-only caller may also open a scope. That
  // widens the surface that can open one beyond the write path, which is accepted because opening a
  // scope authorizes nothing — a read-only api still cannot write, and every records call inside a
  // scope still runs its own first-time ownership assertion.
  if (typeof api.withMetadataCache === 'function') {
    scopedApi.withMetadataCache = (operation) => api.withMetadataCache(operation)
  }
  // W9: forward the host's array-filter-value declaration across the fence. Like the memo above it
  // is a FRESH object, so an unforwarded declaration is invisible and the batch key lookup would
  // never engage. Honest in BOTH translation modes: `toPhysicalKeys` rewrites filter KEYS only and
  // never touches values, so a list value crosses the fence byte-identical to a scalar one. Only
  // ever copied from the surface underneath — this fence asserts nothing on its own.
  if (api.supportsFilterValueLists === true) {
    scopedApi.supportsFilterValueLists = true
  }
  // PR #6501 (P1-a): forward the host's fenced-write declaration the same way — copied, never asserted.
  // The writer refuses to run a fenced plan when it is absent; `writeFence` itself rides `...input`.
  if (api.supportsWriteFence === true) {
    scopedApi.supportsWriteFence = true
  }
  if (readOnly) return scopedApi

  if (typeof api.replaceStockPreparationRecord === 'function') {
    scopedApi.replaceStockPreparationRecord = async (input = {}) => {
      const scoped = withTargetSheet(input)
      if (mode === 'pre_mapped') return api.replaceStockPreparationRecord(scoped)
      scoped.data = toPhysicalKeys(scoped.data, fieldIds, objectId, 'data')
      scoped.predecessorChanges = toPhysicalKeys(scoped.predecessorChanges, fieldIds, objectId, 'predecessorChanges')
      return toLogicalRecord(await api.replaceStockPreparationRecord(scoped), inverse)
    }
  }
  scopedApi.createRecord = async function createRecord(input = {}) {
    const scoped = withTargetSheet(input)
    if (mode === 'pre_mapped') return api.createRecord(scoped)
    scoped.data = toPhysicalKeys(scoped.data, fieldIds, objectId, 'data')
    return toLogicalRecord(await api.createRecord(scoped), inverse)
  }
  scopedApi.patchRecord = async function patchRecord(input = {}) {
    const scoped = withTargetSheet(input)
    if (mode === 'pre_mapped') return api.patchRecord(scoped)
    scoped.changes = toPhysicalKeys(scoped.changes, fieldIds, objectId, 'changes')
    return toLogicalRecord(await api.patchRecord(scoped), inverse)
  }
  return scopedApi
}

function emptyPlan() {
  return {
    valid: true,
    runId: 'dry-run',
    plannedAt: null,
    decisions: [],
    counts: {
      [DECISIONS.ADD]: 0,
      [DECISIONS.UPDATE]: 0,
      [DECISIONS.SKIP]: 0,
      [DECISIONS.INACTIVE]: 0,
      [DECISIONS.MANUAL_CONFIRM]: 0,
    },
    summary: {
      runIdPresent: false,
      plannedAtPresent: false,
      counts: {
        [DECISIONS.ADD]: 0,
        [DECISIONS.UPDATE]: 0,
        [DECISIONS.SKIP]: 0,
        [DECISIONS.INACTIVE]: 0,
        [DECISIONS.MANUAL_CONFIRM]: 0,
      },
      expandedRows: 0,
      existingRows: 0,
      rowErrors: 0,
      humanPreservedFields: [],
      plmSystemFields: [],
      conflictTypes: [],
    },
  }
}

// The expansion's OWN verdict on whether it dropped rowErrors. Read in two places that must never
// disagree: the overflow facts below, and the decision to stop hashing the sample at all (X4-b).
function rowErrorsWereTruncated(expansion = {}) {
  const summary = isPlainObject(expansion.summary) ? expansion.summary : {}
  return summary.rowErrorsTruncated === true
}

// The D-C overflow facts, read off the expansion's OWN summary (the expander is the only thing in a
// position to count what it dropped) and reduced to the three that change what will be written.
// `{}` — and therefore no key at all — for every expansion under the cap.
function rowErrorTruncationRevisionKeys(expansion = {}) {
  const summary = isPlainObject(expansion.summary) ? expansion.summary : {}
  if (!rowErrorsWereTruncated(expansion)) return {}
  return {
    rowErrorsTruncated: true,
    rowErrorsTotal: Number(summary.rowErrorsTotal || 0),
    rowErrorTypeCounts: isPlainObject(summary.rowErrorTypeCounts) ? { ...summary.rowErrorTypeCounts } : {},
  }
}

// ── X4: CANONICAL ORDER FOR THE HASHED ARRAYS (222/r34) ───────────────────────────────────────
//
// THE FIELD FACT. A project carrying 581 existing rows answered four consecutive READ-ONLY
// dry-runs with identical counts (update 579 / skip 2) and 1490 byte-identical leaf keys — and
// four DIFFERENT `revision` values that then started repeating. A finite set being permuted, not a
// clock: nothing in the hash is time-derived. `--apply` 409'd
// TABLE_ACTION_DRY_RUN_TOKEN_MISMATCH every single time on a batch nobody had touched.
//
// THE CAUSE. `stableStringify` sorts object KEYS and leaves ARRAY ORDER alone, by design — array
// order is data. But `expansion.rows` comes off an MSSQL read plus a tree walk (siblings sharing a
// sort number have no total order) and `existingRows` comes off a paged records read, so THOSE TWO
// arrays are the same set in an incidental order (`expansion.rowErrors` is too — but only while it
// is under the cap; see X4-b). Apply re-expands and re-reads before comparing
// its recomputed revision to the token (see applyStockPreparationAction), so one reshuffle between
// the two reads is indistinguishable from "the data moved under review".
//
// THE FIX, AND ITS TWO BOUNDS.
//  1. HASH-LOCAL. The sort happens on a COPY that only `hashJson` ever sees. `computeDryRun`
//     hands `expansion` and `existingRows` back BY REFERENCE and callers keep reading them
//     AFTER the revision exists: `prepareStockPreparationMvpSnapshot` returns `expansion.rows`
//     verbatim as `expansionResult` — the snapshot LINE ORDER — and the large-BOM
//     `boundedPreview` slices the same array. Stated precisely, because the overclaim is easy:
//     THIS module's own apply path would survive an in-place sort, since it plans before it
//     hashes. That is an accident of ordering, not a guarantee, so the copy is asserted head-on
//     in the table-action tests ('buildRevision hashes a COPY') instead of being relied upon.
//  2. ORDER-ONLY. Every row still enters the hash whole. "One field of one row changed => the
//     revision changes" is the pre-existing promise this must not weaken, so nothing is projected
//     away, deduped or rounded here — the same multiset is hashed in a canonical order. The ONE
//     documented exception is the TRUNCATED rowError sample (X4-b below), where the array is not a
//     multiset of the batch at all and no ordering could make it one.
//  3. WHAT IT COVERS, named rather than implied. FIVE arrays reach this hash from an order that a
//     re-read can permute: `expansion.rows`, `expansion.rowErrors`, `existingRows`, the review's
//     `selectedPolicies`, and the planner summary's `resolvedPolicies` / `heldPolicies`. All of
//     them are canonicalised here — except a TRUNCATED `rowErrors`, which leaves the hash instead
//     (X4-b), and with the residual named there. Everything else in the projection is either a
//     scalar, an object (stableStringify sorts keys) or an already-sorted set (`conflictTypes` is
//     `Array.from(new Set(...)).sort()` in the planner). NOT covered, and out of this change's reach: a paged
//     `existingRows` read spanning >1000 rows can return a different MULTISET (a row seen twice or
//     missed) if the table moves between pages — that is not a permutation and a sort cannot fix
//     it; and the large-BOM job revision (`largeBomPlanRevision`) hashes its own projection.
//
// THE KEY IS ROW IDENTITY (idempotencyKey / record id), never a refresh-time column: identity is
// the part that survives a re-read unchanged. Refresh stamps DO stay in the hash as CONTENT — they
// just must not decide the order, or a re-stamped batch would reshuffle itself.
//
// WHY THE CONTENT TIEBREAKER IS NOT OPTIONAL: duplicate idempotencyKeys are a real, planned-for
// shape here (duplicate_expanded_key / resolveDuplicateExpandedRows). Sorting on identity alone
// would leave those rows tied, and a tied sort keeps INPUT order — precisely the nondeterminism
// being removed. So identity orders the rows and `stableStringify` breaks the ties; rows that tie
// on BOTH are equal values, and swapping equal values cannot move a hash.
function rowHashIdentityToken(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

// Stock-preparation row identity, in the order the row itself declares it: the expander's
// idempotencyKey (projectNo + component + parent + path) first, its `path` when a row predates or
// fails that key, and — via the caller's tiebreaker — the row's own content when it has neither.
function expandedRowHashIdentity(row) {
  if (!isPlainObject(row)) return ''
  return rowHashIdentityToken(row.idempotencyKey) || rowHashIdentityToken(row.path)
}

// Existing target rows are addressed by RECORD id when the records API surfaced one (that is the
// id the writer patches), and by idempotencyKey otherwise — `unmapRecordFields` projects a record
// down to its `data`, so whether `id` is present is a property of the host's row shape, not of the
// batch. Both are stable across a re-read; the row's 最近刷新时间 / RunID columns are not, which is
// exactly why neither is consulted here.
function existingRowHashIdentity(row) {
  if (!isPlainObject(row)) return ''
  return rowHashIdentityToken(row.id) || rowHashIdentityToken(row.idempotencyKey)
}

// A COPY of `value` in canonical order, or `value` untouched when it is not an array (an absent
// `rows`/`rowErrors` must keep hashing exactly as it did — stableStringify emits `undefined` for
// it, and turning that into `[]` would move every legacy revision).
function canonicalHashOrder(value, identityOf) {
  if (!Array.isArray(value)) return value
  return value
    .map((item) => ({ item, identity: identityOf(item), content: undefined }))
    .sort((left, right) => {
      if (left.identity !== right.identity) return left.identity < right.identity ? -1 : 1
      // Only tied identities need the content tiebreaker. The hash still covers every row.
      left.content ??= stableStringify(left.item)
      right.content ??= stableStringify(right.item)
      if (left.content !== right.content) return left.content < right.content ? -1 : 1
      return 0
    })
    .map((entry) => entry.item)
}

// 批次标识 BI-1b (design §3.7): the canonical order the pull-batch source digest hashes the expansion rows in — the
// same order buildSourceContentRevision uses, injected into the portable digest on BOTH lanes (cross-lane join).
function pullBatchCanonicalRows(rows) {
  return canonicalHashOrder(rows, expandedRowHashIdentity)
}

// X4-c: THE PLANNER'S OWN DIAGNOSTIC ARRAYS, which are hashed WHOLE and are themselves built by
// walking the expansion. `buildConflictPolicyReview` maps over the duplicate diagnostics' groups
// (stock-preparation-conflict-policies.cjs `groups.map(...)`, groups being keyed off `expansion.rows`)
// and `resolveDuplicateExpandedRows` pushes one entry per group as it walks the same map
// (stock-preparation-conflict-planner.cjs `summary.resolvedPolicies.push` / `heldPolicies.push`).
// So a project with >= 2 duplicate-key GROUPS still reshuffled its revision after the three arrays
// above were made order-blind — and, crucially, not only in the held case: a group the table-scope
// policy RESOLVES needs no operator action at all, the batch is plain `ready`, and apply 409'd.
// Each entry is addressed by its group `fingerprint` (a stable hash of the identity tuple, not a
// position), so the same hash-local sort applies verbatim.
function policyRowHashIdentity(row) {
  if (!isPlainObject(row)) return ''
  return rowHashIdentityToken(row.fingerprint)
}

// A COPY of the review with its policy list in canonical order — `{ ...review }` so no key is added
// or dropped (stableStringify sorts keys, so the spread cannot move a hash on its own), and the
// review the CALLER holds keeps the order evidence renders it in.
function canonicalHashOrderConflictPolicyReview(review) {
  if (!isPlainObject(review) || !Array.isArray(review.selectedPolicies)) return review
  return { ...review, selectedPolicies: canonicalHashOrder(review.selectedPolicies, policyRowHashIdentity) }
}

// Same, for the planner's duplicate-resolution summary. Both arrays are CONDITIONAL keys on that
// summary (`compactDuplicateResolutionSummary` only sets them when non-empty), so they are rewritten
// in place on the copy rather than defaulted — a summary that never had `heldPolicies` must not
// grow one, or every stored revision for the resolved-only shape would move.
function canonicalHashOrderDuplicateResolution(resolution) {
  if (!isPlainObject(resolution)) return resolution
  const out = { ...resolution }
  if (Array.isArray(out.resolvedPolicies)) out.resolvedPolicies = canonicalHashOrder(out.resolvedPolicies, policyRowHashIdentity)
  if (Array.isArray(out.heldPolicies)) out.heldPolicies = canonicalHashOrder(out.heldPolicies, policyRowHashIdentity)
  return out
}

function buildRevision(input) {
  return hashJson(revisionInput(input))
}

function revisionInput({ action, parameters, expansion, existingRows, conflictPolicyReview, plan, archive = false }) {
  // The human transfer affects the write authorization, but is outside immutable snapshot content.
  const prepFieldTransfers = archive ? [] : (plan?.decisions ?? []).flatMap((decision) => decision.prepFieldsSuccessorKey
    ? [[decision.idempotencyKey, decision.prepFieldsSuccessorKey]]
    : [])
  return {
    actionId: action.actionId,
    parameters,
    source: {
      externalSystemId: action.source.externalSystemId,
      workspaceId: action.source.workspaceId,
      readPlan: action.source.readPlan,
    },
    target: pullActionForRevision(action, plan).target,
    expansion: {
      status: expansion.status,
      // X4: hashed in canonical row-identity order (see canonicalHashOrder). `errors` is
      // deliberately NOT sorted — not because its order is proven stable, but because a batch that
      // carries a GLOBAL error is `canApply: !hasGlobalErrors && ...` false and therefore never
      // MINTS a token at all (`if (dryRun.canApply)` in dryRunStockPreparationAction), so an
      // unstable order there cannot produce the failure X4 exists to remove (a 409 on an applyable
      // batch). Stated that way on purpose: apply checks the token BEFORE it checks applyability
      // (TOKEN_MISMATCH at the top of the recompute block, NOT_APPLYABLE right after), so it is the
      // absent token — not that ordering — that keeps a global-error batch out of this.
      rows: canonicalHashOrder(expansion.rows, expandedRowHashIdentity),
      errors: expansion.errors,
      // The bounded sample has no row identity to sort on, so its canonical order is its content —
      // but ONLY while the sample is the whole set.
      //
      // X4-b, THE TRUNCATED CASE. When X4-b was written the array past the cap was a SUBSET chosen
      // by production order, so a reshuffled read retained DIFFERENT entries and sorting here could
      // not rescue it; such a batch is still applyable (only `missing_child_bom` is hard blocking),
      // so that was the second reachable 409.
      //
      // X5 CHANGED THE FIRST HALF OF THAT: the truncated sample is now the deterministic top-N by
      // row identity (`createRowErrorCollector`, stock-preparation-bom-expansion.cjs — see
      // ROW_ERROR_IDENTITY_FIELDS' header), so two reads that produce one SET of rowErrors retain the SAME N
      // entries in the same order whatever order the source produced them in (an early-exit batch —
      // max_rows_exceeded and friends — is a different set, fenced by canApply=false above), and
      // `plan.summary.conflictTypes` —
      // one manual_confirm decision per retained entry — no longer disagrees between two dry-runs.
      // That was the residual this comment used to record as open; it is closed at the expander,
      // which is where it had to be closed, not by a different hash recipe here.
      //
      // THE SAMPLE STILL LEAVES THE HASH WHEN IT IS TRUNCATED, for a weaker reason than before: not
      // "the selection is unstable" but "the sample is not a projection of the BATCH". Past the cap
      // it is N entries out of a larger set, while the order-free overflow facts below — total,
      // per-type composition, the truncation flag, all counted BEFORE the cap — are properties of
      // the whole batch. The trade is stated rather than hidden: two batches with identical totals
      // and identical per-type composition but different retained diagnostics share a revision.
      // What will be WRITTEN is unaffected: rowErrors are diagnostics, the decisions they produce
      // are counted in `plan.counts`, and the rows themselves are hashed above.
      //
      // PUTTING THE TRUNCATED SAMPLE BACK IN IS NOW A REAL OPTION, deliberately not taken. It would
      // be sound (the sample is deterministic), and it would cost this: `rowErrorLimit` is a deploy
      // config, so two deployments reading the same batch with different caps would hash different
      // revisions, and a cap change would invalidate every outstanding dry-run token of an
      // overflowing project. The overflow facts already distinguish the batches the sample would.
      //
      // Spread CONDITIONALLY so an UNDER-CAP expansion hashes byte-identically to before X4-b.
      ...(rowErrorsWereTruncated(expansion)
        ? {}
        : { rowErrors: canonicalHashOrder(expansion.rowErrors, () => '') }),
      // D-C. `rowErrors` is now a BOUNDED SAMPLE, so hashing it alone stopped being enough: two
      // projects that overflow the cap with the same first 5000 entries and different totals would
      // hash identically, and one project's dry-run token would then validate against the other's
      // plan. The overflow facts go into the hash so they cannot.
      //
      // Spread CONDITIONALLY — stableStringify emits explicitly-undefined keys, so an unconditional
      // key would move every revision ever computed. Under the cap this contributes nothing and the
      // hash is byte-identical to the pre-cap one.
      ...rowErrorTruncationRevisionKeys(expansion),
    },
    existingRows: canonicalHashOrder(existingRows, existingRowHashIdentity),
    // X4-c: hash-local copy, fingerprint-ordered (see canonicalHashOrderConflictPolicyReview).
    conflictPolicyReview: canonicalHashOrderConflictPolicyReview(conflictPolicyReview) || null,
    plan: plan
      ? {
          counts: plan.counts,
          valid: plan.valid === true,
          conflictTypes: plan.summary && plan.summary.conflictTypes,
          ...(plan.summary?.plmSystemFields?.includes('designUnit') ? { designUnitWritable: true } : {}),
          ...(prepFieldTransfers.length > 0 ? { prepFieldTransfers: canonicalHashOrder(prepFieldTransfers, () => '') } : {}),
          // X4-c: same, for `resolvedPolicies` / `heldPolicies` inside the summary.
          duplicateExpandedKeyResolution: canonicalHashOrderDuplicateResolution(
            plan.summary && plan.summary.duplicateExpandedKeyResolution,
          ),
          // A dry-run token is a promise about WHAT WILL BE WRITTEN, so the pack-aware
          // writable/human bands belong in the revision: if a pack install lands between
          // dry-run and apply, the projected payloads move and the token must stop matching.
          // Spread CONDITIONALLY — stableStringify emits explicitly-undefined keys, so an
          // unconditional key would move every legacy revision hash.
          ...(plan.summary && plan.summary.packAwareOwnership
            ? { packAwareOwnership: plan.summary.packAwareOwnership }
            : {}),
        }
      : null,
  }
}

// #6475 fix round 2 — WHAT A SYNC'S WRITE READ, AS CONTENT.
//
// The project-sync panel's archive (④, mvp-persist) is a SECOND read of the source, after the write
// (③, apply). Round 1 made ④ prove it reads the same SOURCE as ③ (http-routes.cjs
// `stockPreparationSourceScopeDigest`). That says nothing about the source's CONTENT: a PLM edit
// between ③ and ④ (a quantity, a part added or removed) used to be archived as this sync's batch
// while the sheet held what ③ wrote.
//
// This revision is the content half: one hash over exactly what the expansion produced for this
// project — the rows in canonical identity order, the status, the action, the parameters and the
// read plan. It deliberately leaves out everything that differs between ③ and ④ while the source
// does not:
//   * the target sheet's rows and the plan (③ plans against the sheet BEFORE its write, ④ after);
//   * the source binding's workspace row (③ resolves with the page's workspace hint, ④ with none —
//     WHICH system was read is the scope digest's job, not this one's);
//   * the tenant `ext_` keys an `extFieldMapping` adds to a row. The apply expands WITH the mapping
//     and mvp-persist deliberately WITHOUT it (see `prepareStockPreparationMvpSnapshot`), and the
//     snapshot vocabulary has no `ext_` key, so they are not part of what the archive keeps;
//   * row errors. A plan that carries any is held (every row error is a manual_confirm), so neither
//     the panel's apply nor mvp-persist's readiness gate reaches a state where they could differ.
// Values-free on the wire: only the truncated, domain-separated digest below ever leaves the process.
const SOURCE_CONTENT_REVISION_SCHEME = 'stock-preparation/source-content/v1'
const STOCK_PREPARATION_SOURCE_CONTENT_DIGEST_PATTERN = /^[0-9a-f]{32}$/

function withoutTenantExtensionKeys(row) {
  if (!isPlainObject(row)) return row
  const out = {}
  for (const [key, value] of Object.entries(row)) {
    if (!isTenantExtensionField(key)) out[key] = value
  }
  return out
}

function buildSourceContentRevision(input) {
  return hashJson(sourceContentInput(input))
}

function sourceContentInput({ action, parameters, expansion }) {
  const rows = Array.isArray(expansion && expansion.rows) ? expansion.rows.map(withoutTenantExtensionKeys) : []
  return {
    scheme: SOURCE_CONTENT_REVISION_SCHEME,
    actionId: action.actionId,
    parameters,
    readPlan: action.source.readPlan,
    status: expansion ? expansion.status : null,
    rows: canonicalHashOrder(rows, expandedRowHashIdentity),
  }
}

// What the apply answers as `sourceContentDigest` and what mvp-persist compares it with. One
// definition, so the two sides cannot drift.
function stockPreparationSourceContentDigest(sourceContentRevision) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([SOURCE_CONTENT_REVISION_SCHEME, sourceContentRevision]))
    .digest('hex')
    .slice(0, 32)
}

const STOCK_PREPARATION_MVP_SYNC_PARITY_MISMATCH_CODE = 'STOCK_PREPARATION_MVP_SYNC_PARITY_MISMATCH'

// #6475 fix round 2 — THE REVISION mvp-persist MINTS ITS IDS FROM.
//
// The dry-run `revision` hashes the target sheet's rows as they stand, so a 备注 edit — a column the
// sync never writes and the archive never keeps — moved the archive's run id and, under the default
// rule, its batch id: a duplicate batch of identical lines, or (creation-hour rule) a permanent
// idempotency conflict. This is that same revision over the same inputs with ONE difference: each
// existing row loses the columns PEOPLE own — the template's human_preserved columns, and every tenant
// `ext_` column outside the action's declared extension band (the only `ext_` columns a sync writes:
// `assertExtFieldMappingAgreesWithAction` refuses a mapping that writes an undeclared one).
// It also loses the machine write-back column(s) (MACHINE_WRITEBACK_FIELD_IDS, today `issueConfirmDate`): the
// sync never writes them (the planner and the apply writer refuse to), their only originating writer is the
// YiDa issue-confirm write-back (lib/yida-issue-confirm-writeback.cjs; the carry confirm only copies an existing
// value onto the re-keyed successor row), and that date is not batch content — left
// in, one write-back moved the run id and, under the default rule, minted a second batch of identical lines.
// The key is dropped whenever present: a row never written back has no such key (no sync or host write
// path creates it), so absent, null, '' and a date all hash alike and no kept batch is re-keyed.
// Everything the sync itself wrote stays, the refresh stamps included, so a sync that really rewrote
// the sheet still mints a new run (a BOM that changed and changed back still gets its own batch under
// the default rule, as before). For rows that carry no such column it is byte-identical to `revision`,
// so a batch kept from an untouched sheet keeps its id. Not used for tokens or the ledger: `revision`
// (buildRevision) keeps every column, so a dry-run token minted before a write-back still mismatches after it.
function withoutPeopleOwnedColumns(row, humanFieldIds, declaredExtensionFieldIds) {
  if (!isPlainObject(row)) return row
  const out = {}
  for (const [key, value] of Object.entries(row)) {
    if (humanFieldIds.has(key)) continue
    if (MACHINE_WRITEBACK_FIELD_IDS.includes(key)) continue
    if (isTenantExtensionField(key) && !declaredExtensionFieldIds.has(key)) continue
    out[key] = value
  }
  return out
}

function buildArchiveRevision({ action, parameters, dryRun }) {
  const humanFieldIds = new Set((action.template && Array.isArray(action.template.fields) ? action.template.fields : [])
    .filter((field) => field && field.ownership === 'human_preserved')
    .map((field) => field.id))
  const declaredExtensionFieldIds = new Set(Array.isArray(action.extensionFieldIds) ? action.extensionFieldIds : [])
  return buildRevision({
    action,
    parameters,
    expansion: dryRun.expansion,
    existingRows: (Array.isArray(dryRun.existingRows) ? dryRun.existingRows : [])
      .map((row) => withoutPeopleOwnedColumns(row, humanFieldIds, declaredExtensionFieldIds)),
    conflictPolicyReview: dryRun.conflictPolicyReview,
    plan: dryRun.plan,
    archive: true,
  })
}

// Confirmation-ledger readback merge (FIRST CUT: duplicate_expanded_key x
// keep_multiple_rows only). The ledger review arrives in the SAME shape the
// stored table-scope review uses ({ policies: [{ fingerprint, policy }] }), so
// the planner consumes ONE review vocabulary. When the stored table-scope
// policy and a confirmed ledger decision disagree on a fingerprint, NEITHER
// wins: the selection is dropped and the planner holds the group.
function mergeTableScopeConflictPolicyReviews(tableScopeReview, confirmationDecisionReview) {
  const existingRows = isPlainObject(tableScopeReview) && Array.isArray(tableScopeReview.policies)
    ? tableScopeReview.policies
    : []
  const confirmedRows = isPlainObject(confirmationDecisionReview) && Array.isArray(confirmationDecisionReview.policies)
    ? confirmationDecisionReview.policies
    : []
  const byFingerprint = new Map()
  const conflicts = new Set()
  for (const row of existingRows) {
    if (!isPlainObject(row) || typeof row.fingerprint !== 'string' || typeof row.policy !== 'string') continue
    byFingerprint.set(row.fingerprint, { ...row })
  }
  for (const row of confirmedRows) {
    if (!isPlainObject(row) || typeof row.fingerprint !== 'string' || typeof row.policy !== 'string') continue
    const existing = byFingerprint.get(row.fingerprint)
    if (existing && existing.policy !== row.policy) {
      // Two durable sources disagree. Removing the selection makes the planner
      // hold the group; neither source silently wins.
      byFingerprint.delete(row.fingerprint)
      conflicts.add(row.fingerprint)
      continue
    }
    if (!conflicts.has(row.fingerprint)) byFingerprint.set(row.fingerprint, { ...row })
  }
  return {
    scope: 'table_scope',
    policies: Array.from(byFingerprint.values()),
    confirmationDecisionPolicyCount: confirmedRows.length,
    conflictingPolicyCount: conflicts.size,
  }
}

function confirmationDecisionEvidence(review, inputRevision) {
  if (!isPlainObject(review)) return undefined
  return {
    inputRevision,
    matchedPolicyCount: Number(review.confirmationDecisionPolicyCount || 0),
    conflictingPolicyCount: Number(review.conflictingPolicyCount || 0),
  }
}

function duplicateReviewEffectSummary(resolution) {
  if (!isPlainObject(resolution) || resolution.conflictType !== 'duplicate_expanded_key') return null
  const effects = new Map()
  const resolved = Array.isArray(resolution.resolvedPolicies) ? resolution.resolvedPolicies : []
  for (const row of resolved) {
    if (isPlainObject(row) && typeof row.fingerprint === 'string') effects.set(row.fingerprint, 'add_decisions_require_ack')
  }
  const held = Array.isArray(resolution.heldPolicies) ? resolution.heldPolicies : []
  for (const row of held) {
    if (isPlainObject(row) && typeof row.fingerprint === 'string' && !effects.has(row.fingerprint)) {
      effects.set(row.fingerprint, 'manual_confirm_held')
    }
  }
  if (effects.size === 0) return null
  return effects
}

function conflictPolicyReviewForEvidence(review, plan) {
  if (!isPlainObject(review)) return review
  const resolution = plan && plan.summary && plan.summary.duplicateExpandedKeyResolution
  const effects = duplicateReviewEffectSummary(resolution)
  if (!effects) return review
  let resolvedCount = 0
  let heldCount = 0
  const selectedPolicies = Array.isArray(review.selectedPolicies)
    ? review.selectedPolicies.map((row) => {
        if (!isPlainObject(row) || typeof row.fingerprint !== 'string') return row
        const writeEffect = effects.get(row.fingerprint)
        if (!writeEffect) return { ...row }
        if (writeEffect === 'add_decisions_require_ack') resolvedCount += 1
        if (writeEffect === 'manual_confirm_held') heldCount += 1
        return { ...row, writeEffect }
      })
    : review.selectedPolicies
  let writeEffect = review.writeEffect
  if (resolvedCount > 0 && heldCount > 0) {
    writeEffect = 'mixed_duplicate_resolution'
  } else if (resolvedCount > 0) {
    writeEffect = 'add_decisions_require_ack'
  }
  return {
    ...review,
    writeEffect,
    selectedPolicies,
  }
}

function tokenStoreKey(token) {
  return `${DRY_RUN_TOKEN_PREFIX}${token}`
}

async function hasIssuedDryRunToken(tokenStore, token) {
  return isPlainObject(await requireTokenStore(tokenStore).get(tokenStoreKey(token)))
}

function requireTokenStore(tokenStore) {
  if (!tokenStore || typeof tokenStore.get !== 'function' || typeof tokenStore.set !== 'function') {
    throw new StockPreparationTableActionError(501, 'TABLE_ACTION_TOKEN_STORE_UNAVAILABLE', 'table action requires plugin storage for dry-run tokens')
  }
  return tokenStore
}

async function createDryRunToken(tokenStore, record) {
  const store = requireTokenStore(tokenStore)
  const token = crypto.randomBytes(24).toString('base64url')
  await store.set(tokenStoreKey(token), {
    ...record,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + DEFAULT_DRY_RUN_TOKEN_TTL_MS).toISOString(),
  })
  return token
}

// THE CLAIM STORE MUST BE ABLE TO CLAIM. A single-use token is only single-use if taking it is ONE
// atomic step: `get` then `delete` lets two concurrent applies both read the record before either
// removes it, and both proceed to write. The host's plugin storage offers `consume` — one
// `DELETE ... RETURNING` on the durable store (packages/core-backend/src/plugins/plugin-durable-storage.ts),
// one synchronous Map step in memory — so of two concurrent claims exactly one answers the record.
// A store without it is refused (501) rather than claimed non-atomically: there is deliberately no
// get+delete fallback here.
function requireConsumableTokenStore(tokenStore) {
  const store = requireTokenStore(tokenStore)
  if (typeof store.consume !== 'function') {
    throw new StockPreparationTableActionError(501, 'TABLE_ACTION_TOKEN_STORE_UNAVAILABLE', 'table action requires plugin storage with an atomic consume to claim dry-run tokens')
  }
  return store
}

// ── PROJECT WRITE GUARD (batch-refresh phase 0 step 1) ─────────────────────────────────────────────
// See lib/stock-preparation-project-write-lock.cjs for the protocol. This module never acquires the
// lease itself: the route holds it around the whole apply (so a busy refusal costs no B2a claim, no
// adapter load and no token) and hands the guard in. What this module enforces is that the guard is
// there, is for THIS write scope, and that the claimed token was planned under the generation the
// lease grant observed.

// The binding a dry-run token stores ALONGSIDE its existing fields. Exactly these three keys; never
// hashed into a revision, never answered.
const WRITE_BINDING_KEYS = Object.freeze(['writeScope', 'writeGeneration', 'writeGenerationToken'])

function normalizeWriteBinding(binding) {
  if (!isPlainObject(binding)
    || typeof binding.writeScope !== 'string' || !binding.writeScope
    || typeof binding.writeGenerationToken !== 'string' || !binding.writeGenerationToken
    || !Number.isInteger(binding.writeGeneration) || binding.writeGeneration < 0) {
    throw new StockPreparationProjectWriteLockError(500, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'the project write generation binder returned no usable binding', { reason: 'binding_malformed' })
  }
  return Object.fromEntries(WRITE_BINDING_KEYS.map((key) => [key, binding[key]]))
}

function requireProjectWriteGuard(guard) {
  if (!guard || typeof guard.beforeWrite !== 'function' || typeof guard.scopeKey !== 'string' || typeof guard.generationToken !== 'string') {
    throw new StockPreparationProjectWriteLockError(501, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'stock-prep apply requires the sheet write lock; nothing is written without it')
  }
  return guard
}

// S5: the guard the route acquired must be for exactly this target sheet (the write scope, R-52; the project
// number was validated just above). A mismatch is a programming error in the caller, never a client error.
function assertProjectWriteGuardScope(guard, action) {
  if (guard.scopeKey !== sheetWriteScopeKey(action.target.sheetId)) {
    throw new StockPreparationProjectWriteLockError(500, PROJECT_WRITE_ERROR_CODES.GUARD_SCOPE_MISMATCH, 'the sheet write guard does not cover this target sheet')
  }
}

// A fenced stop of the writer surfaces as the fence's own typed error, with the partial outcome
// attached (values-free counts). `partial` means ROWS MAY HAVE LANDED: at least one host write was
// attempted (a confirmed write, or a host call that raised and may have committed — review round 2). It
// is `false` only when no host write was issued at all, and it tells the route to stamp `failed`, not
// `refused`. `written` stays the confirmed count; `attemptedWrites` is the attempted one.
function projectWriteAbortError(applyResult) {
  const source = applyResult.abort && applyResult.abort.error
  const counts = isPlainObject(applyResult.counts) ? { ...applyResult.counts } : {}
  const written = Number(applyResult.written || 0)
  const attemptedWrites = countAttemptedHostWrites(applyResult)
  const details = {
    ...(source && isPlainObject(source.details) ? source.details : {}),
    partial: attemptedWrites > 0,
    written,
    attemptedWrites,
    counts,
    abortedAtDecisionIndex: applyResult.abort.index,
  }
  const status = source && Number.isInteger(source.status) ? source.status : 409
  const code = source && typeof source.code === 'string' ? source.code : PROJECT_WRITE_ERROR_CODES.LEASE_LOST
  const message = source && source.message ? source.message : 'the project write stopped before finishing its plan'
  return new StockPreparationProjectWriteLockError(status, code, message, details)
}

// Batch-refresh step 5 PR-8 (design §10.3 (2) last sentence, D-2; the F15 hazard): the VERSION each UPDATE /
// INACTIVE decision of THIS in-lease recompute was planned against — `Map<idempotencyKey, { id, version, row }>` from
// the record reference the project-scoped reader attached to the ONE existing row of that key
// (`withExistingRowRecordRef`). Built from THIS request's read (O-10), never from the token, a preview or a stored
// artifact. A key whose existing group is not exactly one row with an integer version gets no entry, and the writer
// patches it exactly as before. Every small apply passes it, governed or not (register R-63 ①).
// Pre-pilot fix batch 8(e) (R-91): for a DUPLICATED key "exactly as before" means NOT AT ALL — the writer's lookup
// (per key and the batched prefetch alike) refuses a key matching more than one row `duplicate_target_key` before any
// patch (stock-preparation-apply-writer.cjs findExistingRecord), so no unfenced UPDATE / INACTIVE of a duplicated key is
// ever sent (EV-12). The remaining unfenced case is a single row whose record carries no integer version.
function expectedRecordsOf(dryRun) {
  const groups = new Map()
  for (const row of Array.isArray(dryRun.existingRows) ? dryRun.existingRows : []) {
    const key = isPlainObject(row) && typeof row.idempotencyKey === 'string' ? row.idempotencyKey.trim() : ''
    if (!key) continue
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  const out = new Map()
  const decisions = dryRun.plan && Array.isArray(dryRun.plan.decisions) ? dryRun.plan.decisions : []
  for (const decision of decisions) {
    if (!decision || (decision.decision !== DECISIONS.UPDATE && decision.decision !== DECISIONS.INACTIVE)) continue
    const key = typeof decision.idempotencyKey === 'string' ? decision.idempotencyKey.trim() : ''
    const group = key ? groups.get(key) : null
    if (!group || group.length !== 1) continue
    const ref = group[0][EXISTING_ROW_RECORD_REF]
    if (!ref || typeof ref.id !== 'string' || ref.id.trim() === '' || !Number.isSafeInteger(ref.version) || ref.version < 1) continue
    out.set(key, Object.freeze({ id: ref.id, version: ref.version, row: group[0] }))
  }
  return out
}

// Both preview and apply use their own project read. A hold's presence flags cannot
// establish completion, and the preview cannot vouch for the later in-lease row.
function assertSelectedSpecificationUpdate(prior, patch) {
  if (!Object.hasOwn(patch, 'componentSpec')) return
  if (!prior || prior.row[EXISTING_ROW_AMBIGUOUS_FIELDS]) {
    throw new StockPreparationRefreshStoreError(409, REFRESH_STORE_ERROR_CODES.CHANGE_PLAN_STALE,
      'the specification target could not be verified', { reason: 'protected_spec_unverified', partial: false })
  }
  if (changesProtectedStockPreparationSpec(prior.row, patch.componentSpec)) {
    throw new StockPreparationRefreshStoreError(409, REFRESH_STORE_ERROR_CODES.CHANGE_PLAN_NOT_ALLOWED,
      'a department has completed this row', { reason: 'protected_spec_change', partial: false })
  }
}

// PR-3a (P3-X3): an execution whose apply THREW is finished `failed` with the thrown error's code (a closed
// token, or `apply_threw`), best effort. A finish that fails here leaves the row `running` — after the
// release it derives 失败待恢复 and blocks the next apply (RECOVERY_PENDING) until step 6 — and is logged
// values-free (codes only). The caller rethrows the ORIGINAL error either way.
// Step 6a-1 (design §3.3, RR G8): ONLY a throw the writer itself marked `writerPhase === 'pre_io'` (its closed
// WRITER_PRE_IO_REASONS list) reports `written: 0, attemptedWrites: 0` — then the store self-verifies the run. Any other
// throw (a `details.partial === false` included) reports no counts and stays recoverable.
const EXECUTION_ERROR_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/
async function finishExecutionFailedBestEffort(handle, input, error, logger) {
  const code = error && typeof error.code === 'string' && EXECUTION_ERROR_CODE_PATTERN.test(error.code) ? error.code : 'apply_threw'
  const preIo = Boolean(error) && error.writerPhase === 'pre_io'
  try {
    await handle.store.finishExecution({ ...input, status: 'failed', errorCodes: [code], ...(preIo ? { written: 0, attemptedWrites: 0 } : {}) })
  } catch (finishError) {
    const finishCode = finishError && typeof finishError.code === 'string' && EXECUTION_ERROR_CODE_PATTERN.test(finishError.code) ? finishError.code : 'finish_threw'
    if (logger && typeof logger.warn === 'function') {
      logger.warn('[plugin-integration-core] stock-prep apply: the execution could not be finished after the apply threw; it stays running until recovered', { code: finishCode, applyCode: code })
    }
  }
}

// PR-3a (P3-X4): the writer returned but its execution could not be finished — never a 200. The store's typed
// status / code are kept; `partial` says whether a host write was attempted.
function executionFinishFailedError(error, { attemptedWrites, written }) {
  const status = error && Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 503
  const code = error && typeof error.code === 'string' && EXECUTION_ERROR_CODE_PATTERN.test(error.code) ? error.code : 'STOCK_PREP_REFRESH_STORE_FAILED'
  const storeDetails = error && isPlainObject(error.details) ? error.details : {}
  return new StockPreparationTableActionError(status, code, 'the apply ran but its execution record could not be closed; the result is unknown until recovered', {
    ...storeDetails,
    partial: attemptedWrites > 0,
    written,
    attemptedWrites,
  })
}

function dryRunTokenGoneError() {
  return new StockPreparationTableActionError(409, 'TABLE_ACTION_DRY_RUN_TOKEN_INVALID', 'dryRunToken is missing, expired, or already used')
}

async function consumeDryRunToken(tokenStore, token, expected) {
  const store = requireConsumableTokenStore(tokenStore)
  const dryRunToken = optionalString(token)
  if (!dryRunToken) {
    throw new StockPreparationTableActionError(400, 'TABLE_ACTION_DRY_RUN_TOKEN_REQUIRED', 'dryRunToken is required for apply', { field: 'confirm.dryRunToken' })
  }
  const key = tokenStoreKey(dryRunToken)
  // ATOMIC CLAIM: read-and-remove in one store operation. Validation runs AFTER the claim, so a token
  // refused below (expired / mismatched) stays burned — the same single-use semantics as before.
  const stored = await store.consume(key)
  if (!isPlainObject(stored)) throw dryRunTokenGoneError()
  const expiresAt = Date.parse(stored.expiresAt)
  if (!Number.isNaN(expiresAt) && expiresAt < Date.now()) {
    // The record was still there, so nobody had used this token: the page may say that nothing was written. A missing
    // record (above) carries no reason, because an earlier copy of the same request may have used it and written.
    throw new StockPreparationTableActionError(409, 'TABLE_ACTION_DRY_RUN_TOKEN_INVALID', 'dryRunToken is expired', { reason: 'expired' })
  }
  if (stored.actionId !== expected.actionId || stored.parametersHash !== expected.parametersHash || (expected.revision && stored.revision !== expected.revision)) {
    throw new StockPreparationTableActionError(409, 'TABLE_ACTION_DRY_RUN_TOKEN_MISMATCH', 'dryRunToken does not match the current dry-run revision')
  }
  return stored
}

// `installedFieldProperties` (OPTIONAL) is the ownership projection of what is actually
// installed on the target sheet — the `property.stockPreparation` stanza per column. It is
// threaded through, never fetched here: this module still has no fields-listing primitive
// (multitable provisioning exposes only per-field reads, and adding an enumeration primitive
// would be a plugin-API contract change handing every plugin whole-schema access).
//
// THE SEAM IS NOW PLUGGED IN. The gap this comment used to describe — "no pack-installation
// registry exists to enumerate the pack's ids, so today's HTTP route supplies nothing" — was
// closed by the customer-pack INSTALL LEDGER (integration_stock_prep_pack_installs, migration
// 076) plus the read-back seam in stock-preparation-pack-installed-fields.cjs: the ledger names
// the candidate `ext_` ids, readObjectFieldsContent says which of them are still live and how
// they are classified, and the small-BOM dry-run/apply routes supply the result here. The
// large-BOM checkpoint path supplies it too now (`tableActionLargeBomExpansionJobPlan` per plan;
// the apply-job START route freezes one band into the job, and every chunk writes through that
// snapshot rather than re-reading the ledger per HTTP request).
//
// The LEGACY POSTURE remains safe by construction and remains the fallback: omission yields
// exactly the pre-pack writable set, and since the pack's `ext_` columns are then in neither
// band, the refresh writes strictly FEWER columns rather than more. That is why the seam
// degrades to `undefined` on any ledger/host read failure instead of failing the refresh.
// See derivePackAwarePlmWritableFields in the conflict planner.
//
// `extFieldMapping` (OPTIONAL) is the third input of the same family and is threaded the same way:
// produced once at route registration from server config (stock-preparation-ext-field-mapping-
// config.cjs), never built here, never request-influenced. Absent -> `rowFromPart` adds no key.
//
// THE TWO TRAVEL TOGETHER, AND THE ASYMMETRY BETWEEN THEM IS DELIBERATE.
// `installedFieldProperties` decides whether an `ext_` column is in the planner's writable band;
// `extFieldMapping` decides whether a row carries an `ext_` value at all. Supply the mapping
// without the bands and the expansion produces values the planner then drops on the floor — the
// same "built but never reached" defect one layer down; that ordering is the dangerous one and is
// never shipped. The reverse — bands without a mapping — is the SAFE half-state: the band widens
// over columns nothing fills, and a column nothing fills contributes no key to the row, so
// `pickFields` omits it and a patch does not blank what it omits. What the band still buys on its
// own is the human WALL, which is enforced by NAME at write time. On the SMALL route both are
// resolved per request, immediately before one in-process expansion, so they cannot disagree, and
// they are wired together here.
//
// ON THE LARGE-BOM CHECKPOINT PATH ONLY `extFieldMapping` IS STILL UNWIRED, AND THAT IS NOT
// "INERT". `installedFieldProperties` now travels on that path as well, so the planner's band there
// is the same pack-aware band the small route computes — but with no mapper the expansion rows
// carry no MAPPER-FILLED `ext_` key, and `pickFields` skips `row[field] === undefined`, so every
// mapper-territory `ext_` id stays out of the update patch exactly as it did before. The ONLY `ext_`
// ids that can reach the patch on this path are the (<=5) F1c/F1c-b planner-derived pack columns
// (parentDrawingNo/parentName/parentSortNo/componentSortNo/nameAndSpec), and only when the action
// declares them AND the pack classifies them plm_system AND the incoming cell is blank — the
// installed-fields-wiring suite pins that positively. And a patch does not blank what it
// omits. Any `ext_` value an earlier SMALL-path refresh wrote SURVIVES while every canonical column
// around it moves to today's source: the row reads fresh and its tenant columns sit at an older
// epoch. Nor is the path an operator's choice, or even stable — `read_time_limit_exceeded` is a
// bounded-expansion trigger, so one unchanged project can go small one day and large the next
// because the source was slow. The two large-BOM route families therefore stamp a conditional,
// values-free `extFieldMappingConfiguredButNotAppliedOnThisPath` notice onto every response
// (`largeBomJobResponse` in http-routes.cjs) so the divergence is announced rather than silent.
//
// What the band DOES buy on this path is the write side: the human wall in the apply writer now
// rejects a pack `ext_` human column BY NAME on the chunked apply, not merely by its absence from
// the frozen template, and the wall only ever grows (derivePackAwarePlmWritableFields is
// fail-closed, so an unclassified pack column is in neither band).
//
// WHAT ACTUALLY REMAINS OPEN, stated precisely, because the earlier version of this note overstated
// it and risked deferring a small change forever:
//   * the mapping does NOT need to enter `job.actionSnapshot`. `installedFieldProperties` does not
//     either — `planLargeBomBackgroundExpansionJob` takes it as an ordinary runtime parameter — so
//     "a branded object cannot survive `cloneJson`" was never the obstacle.
//   * the mapping's OUTPUT is already revision-covered: `expansionArtifactRevision` hashes
//     `expansion.rows`, so rows produced under a different mapping produce a different
//     `artifactRevision`. Only the mapping's IDENTITY (mappingId/mappingVersion) is uncovered.
//   * the one genuinely open item is that plan-time bands are read LIVE in a later request than the
//     one that sealed the artifact. That is a PRE-EXISTING property of `installedFieldProperties` on
//     this path, not something the mapping introduces — and it is now bounded rather than removed:
//     the plan band is read once per plan request, and the APPLY band is read once per approval and
//     frozen onto the job, so no single plan and no single approved apply can straddle two bands.
//     Plan and apply are still two separate live reads, exactly as they are on the small route.
// So wiring the mapping is threading ONE remaining runtime parameter plus stamping the mapping id
// into the job for evidence; it is not migration-shaped. It is out of scope here only because it
// needs its own route-level tests for the stale-artifact case.
/**
 * THE B2a SEAM for every stock-preparation path that reads an external source through this module.
 *
 * WHERE IT SITS AND WHY. Each caller invokes this AFTER `normalizeActionParameters` (which is where
 * `projectNo` becomes a validated string) and BEFORE `computeDryRun` (which is the first thing that
 * touches `sourceAdapter` — `expandPlmProjectBom` is its first statement). Nothing between those two
 * points performs a source read, so a refusal here means the external system was never contacted.
 * That is asserted, not asserted-by-reading: the RED suite drives every refusal through a
 * call-recording fake adapter and requires `read` to have been called exactly zero times.
 *
 * It is deliberately NOT inside `computeDryRun`. That function is also the large-BOM planner's
 * compute path and takes no tenant; putting the gate there would either need a tenant plumbed into a
 * pure planning function or would silently skip when one was absent — a gate that is easy to omit is
 * not a gate.
 *
 * EVERY INPUT IS SERVER-RESOLVED. `registry` is built once at route registration from server config;
 * `tenantId` is the route's own resolved tenant (the SAME value `loadTableActionSourceAdapter` scopes
 * the external-system lookup with, so the gate and the adapter can never be talking about different
 * tenants); `externalSystemId`/`systemKind` come off the normalized action config; `purpose` is a
 * frozen module constant per call site. The request body's key allowlist
 * (`normalizeTableActionBody`) does not contain any of them, and `normalizeActionParameters` accepts
 * exactly one key (`projectNo`), so none of this is request-supplied.
 *
 * Returns `null` when the registry is dormant — callers then add nothing to their evidence, which is
 * what keeps a dormant deployment byte-identical.
 */
/**
 * THE ONE OBJECT LIST an armed stock-preparation read is guarded and contracted against (R-02, both
 * halves). `null` when dormant — nothing downstream reads it: the guard returns before looking, and
 * both contract seams return on a `null` authorization.
 *
 * Armed, it is the ROUTE's resolved list (`input.b2aSourceObjects`: the plan's objects plus the
 * source system's config-bound `lookupProjection.lookupObject`, resolved through the non-decrypting
 * accessor by http-routes.cjs's `b2aTableActionSourceObjects` and matched by the route's own guard),
 * unioned with the plan's own objects. Computed ONCE per entry point, BEFORE the guard, and handed
 * unchanged to `assertB2aTrialForStockPreparationRead` (the guard's `objectScope` match) and to
 * `computeDryRun` (the pre-read pin/compare AND the post-read E3-05 check), so the guard, the pin
 * and the re-check consume one array — not three derivations that could disagree, which is how the
 * lookup table's columns went unpinned before this seam existed. That array comes from the
 * authorization-time, non-decrypting config read; these stock-prep paths have no H-3 config
 * snapshot binding (only pipeline-runner has one), so if lookupProjection changes between that read
 * and the adapter's own (decrypting) config read, the contract covers the authorization-time lookup
 * table, not the one the adapter reads. `requireResolvedB2aSourceObjects` holds the fail-closed leg: armed, a kind whose config
 * can hide an object, and no resolved list => refused here, ahead of the guard, so no operation
 * claim is spent on a read whose scope could not be stated.
 */
function stockPreparationB2aSourceObjects({ registry, action, resolvedSourceObjects }) {
  if (registry === null || registry === undefined) return null
  const source = (action && action.source) || {}
  return requireResolvedB2aSourceObjects({
    resolvedSourceObjects,
    planSourceObjects: readPlanSourceObjects(source.readPlan),
    sourceSystemType: source.kind,
  })
}

async function assertB2aTrialForStockPreparationRead({ registry, store, operationClaim, tenantId, action, parameters, purpose, runId, now, sourceObjects }) {
  const source = (action && action.source) || {}
  return assertB2aReadAuthorization({
    registry,
    store,
    // Migration 078: the DB-enforced one-shot claim. Threaded, never defaulted — an armed read that
    // arrives here without it is refused by the guard, not quietly given the kv-only path.
    operationClaim,
    tenantScope: tenantId,
    // The system TYPE the runtime can actually verify is the adapter kind
    // (`data-source:sql-readonly` / `bridge:legacy-sql-readonly`). Naming it here rather than a
    // human product label means a binding repointed at a different adapter kind stops matching a
    // registration written for the old one — which is the property worth having. The product name a
    // human would use lives in the reviewed file's prose fields, not in anything code can check.
    sourceSystemType: source.kind,
    sourceBindingRef: source.externalSystemId,
    dataScopeRef: parameters ? parameters.projectNo : null,
    // The ONE list (`stockPreparationB2aSourceObjects`): the plan's own objects — so a plan repointed
    // at one extra table stops matching a registration that did not enumerate it — plus the config-
    // bound lookup object the route resolved. Threaded, never re-derived here: the same array goes
    // on to the schema contract, so what this guard authorizes is what the contract pins.
    sourceObjects,
    purpose,
    runId,
    now,
  })
}

/**
 * THE READ-HARDENING AND FULL-BATCH SEAM, for every stock-preparation path that expands a BOM.
 *
 * All three entry points (dry-run, apply, MVP-persist) funnel through `computeDryRun`, so this is
 * the one place the four properties can be enforced once rather than three times:
 *
 *   R-05  a source timeout or a row/page bound surfaces as the FIXED B2a code, mapped from the
 *         underlying cause class at the seam — `runB2aGuardedSourceRead` for a throw,
 *         `assertB2aFullBatchComplete` for the bounds the expander catches and returns as data.
 *   R-06  the schema contract is pinned on the first armed read and compared on every one after,
 *         BEFORE the source is touched and therefore before any plan, row, revision or evidence.
 *   E3-02 an incomplete batch refuses BEFORE the plan is built, rather than planning off a partial
 *         read that merely cannot be applied. WHICH fixed code depends on what explains the
 *         shortfall: a hardened bound names itself (`B2A_SOURCE_TIMEOUT` / `B2A_PAGE_LIMIT_EXCEEDED`,
 *         which is what R-05 asks for and what a caller can act on), and everything else — a broken
 *         cursor, an unclassifiable read failure, a source that moved mid-read — names the property
 *         (`C6_FULL_BATCH_INCOMPLETE`). All of them carry `fullBatch: false` and produce no plan.
 *   E3-05 the source schema is re-read after the batch and must not have moved under it.
 *
 * ALL FOUR ARE ARMED-ONLY. `b2aTrialRegistration` is `null` on a dormant deployment and every one of
 * these calls returns immediately, so the dormant path performs the same reads, builds the same
 * plan, and produces the same evidence keys it did before this seam existed.
 *
 * BOUNDED PAGING AND THE REGISTRATION SCOPE — CHECKED, AND THE ANSWER IS NO. §6.1's record carries
 * `sourceReadOperationLimit` (fixed at 1, and about OPERATIONS, not pages) and `artifactReplayLimit`
 * (fixed at 0). There is no page-, row- or time-bound field in the registration schema, so an armed
 * read's paging limits are the ACTION's (`action.maxPages`/`maxRows`/`maxReadCount`/`maxElapsedMs`),
 * exactly as they are when dormant. Adding such a field was explicitly out of scope, and inventing
 * one to clamp against would be a new schema key, not a use of an existing one.
 */
async function assertB2aReadHardeningBeforeExpansion({ b2aTrialRegistration, b2aClaimStore, b2aSourceObjects, sourceAdapter, extFieldMapping, now }) {
  if (!b2aTrialRegistration) return null
  return assertB2aSchemaContract({
    store: b2aClaimStore,
    authorization: b2aTrialRegistration,
    sourceAdapter,
    // THE SAME LIST THE GUARD MATCHED against `objectScope` (`stockPreparationB2aSourceObjects`): the
    // plan's own objects PLUS the source system's config-bound lookup object, resolved once by the
    // route. The guard, this pre-read pin and the post-read E3-05 check all consume this one array —
    // not a hardcoded roster that would keep passing when the plan grew a section, and not the plan
    // alone, which would leave the lookup table's columns unpinned (R-02, contract half). But the
    // array is what the route read through the NON-DECRYPTING config accessor AT AUTHORIZATION TIME.
    // This path (table-action dry-run/MVP-persist/apply) carries no H-3 config-snapshot
    // binding between that authorization read and the adapter's own decrypting
    // reload the way pipeline-runner.cjs:443,651 binds pipeline-runner reads. If `lookupProjection` is
    // changed, added or removed between the two reads, the contract still covers the lookup table AS
    // AUTHORIZED — not necessarily the one `loadTableActionSourceAdapter` actually goes on to read.
    // Deliberately NOT re-derived from the plan here: an armed call that arrives without the list gets
    // `schema_scope_empty`, fail-closed (i.e. fail-closed when no list was passed — not a claim about
    // the authorization-vs-adapter-read gap above, which this contract does not close).
    sourceObjects: b2aSourceObjects,
    extFieldMapping,
    now,
  })
}
// `confirmationDecisionResolver` (OPTIONAL) is the FOURTH member of the same
// server-held input family as `installedFieldProperties` / `extFieldMapping`:
// resolved by the route module at request time from server-side context (the
// staging ledger sheet), threaded here as a parameter, and NEVER
// request-supplied — the route body allowlists cannot even name it. Absent, the
// plan is byte-identical to the pre-ledger behaviour. Present, it is consulted
// ONLY when the first plan holds manual-confirm rows: it recomputes nothing
// itself and returns confirmed duplicate_expanded_key x keep_multiple_rows
// decisions for the CURRENT input revision as a table-scope policy review,
// which is merged and the plan recomputed once. A confirmed decision therefore
// downgrades a hold ONLY when its stored fingerprint matches today's input —
// any stale confirmation leaves the hold standing.
// `refreshGovernance` (batch-refresh step 4 PR-3a) is the FIFTH member of that server-held family: the route's
// frozen, tenant-bound governance handle (http-routes.cjs `refreshGovernanceFor`). Absent (a direct lib caller)
// = the pre-step-4 plan byte for byte; every route passes it, unconditionally (an unwired service is 501 at
// consult time). It is consulted after the field probe and BEFORE the B2a pre-read pin, so a 503 / 409 / 501 /
// 422 refuses before any source read. For a GOVERNED project it also replaces `installedFieldProperties` and
// `extFieldMapping` with the strict inputs the handle reads (TD-22): a governed computation plans, verifies,
// settles and writes with those only.
function planRefreshConflicts({ action, parameters, expansion, existingRows, runId, plannedAt, designUnitWritable = false,
  review, installedFieldProperties, complete, refresh, sourceContentDigest, reopenProtectedSpecification, acceptIdentityUpdates }) {
  return mapContinuationStraddle(planStockPreparationConflicts)({
    template: action.template,
    designUnitWritable,
    targetObjectId: action.target.objectId,
    conflictStrategy: action.conflictStrategy,
    expandedRows: expansion.rows,
    ...(action.source.readPlan.bomDetail?.relationshipIdField ? { relationshipProjectNo: parameters.projectNo } : {}),
    existingRows,
    rowErrors: expansion.rowErrors,
    runId: runId || `table-action:${action.actionId}`,
    plannedAt: plannedAt || new Date().toISOString(),
    duplicatePolicyReview: review,
    installedFieldProperties,
    // The declared extension band also governs which derived pack values the target can bind.
    extensionFieldIds: action.extensionFieldIds,
    carryPolicy: action.carryPolicy,
    preserveReparentedPrepFields: complete,
    ...(reopenProtectedSpecification ? { reopenProtectedSpecification: true } : {}),
    ...(acceptIdentityUpdates === true ? { acceptIdentityUpdates: true } : {}),
    specificationFromName: !specSlotDeclaredFor(action),
    ...(refresh?.governed ? { continuation: continuationInputFor(refresh, { action, expansion, sourceContentDigest }) } : {}),
  })
}

// Re-plan against fresh scoped rows and the decision's consult. The caller must prove that
// this complete expansion belongs to the immutable received batch before using the result.
// Project-specific extension values are outside the raw BOM archive projection.
function observeSelectedDispatchFromArchive({ action, parameters, expansion, existingRows, consult,
  generationToken, sourceContentDigest, installedFieldProperties, runOnlyReview, tableScopeReview }) {
  if (!action || action.extensionFieldIds?.length || consult?.governed !== true
    || action.projectTarget?.status !== 'active' || action.projectTarget.projectNo !== parameters?.projectNo
    || consult.scope?.projectNo !== parameters.projectNo || consult.scope.sheetId !== action.target?.sheetId
    || typeof generationToken !== 'string' || consult.lock?.generation?.generationToken !== generationToken
    || !Array.isArray(existingRows) || expansion?.valid !== true || expansion.status !== 'expanded'
    || !Array.isArray(expansion.rows) || !expansion.rows.length || !Array.isArray(expansion.errors)
    || !Array.isArray(expansion.rowErrors) || !isCompleteComputation(expansion, { hasGlobalErrors: expansion.errors.length > 0 })) return null
  const observedDigest = stockPreparationSourceContentDigest(buildSourceContentRevision({ action, parameters, expansion }))
  if (observedDigest !== sourceContentDigest) return null
  const review = buildConflictPolicyReview({
    diagnostics: duplicateExpandedKeyDiagnosticsForRows(expansion.rows), runOnlyReview, tableScopeReview,
  })
  const plan = planRefreshConflicts({
    action, parameters, expansion, existingRows, installedFieldProperties, review, complete: true,
    refresh: { governed: true, consult }, sourceContentDigest: observedDigest,
  })
  return { complete: true, generationToken, sourceContentDigest: observedDigest, plan }
}

// This is a read comparison only. The host proves the complete registered ledger and
// archived occurrences. Locally require the SAME physical split set in both sheet reads,
// and require every other row (including the manual collector) to survive by reference.
async function selectedReviewFor({ project, markers, existingRows, action, parameters, refresh, complete, expansion, sourceContentRevision }) {
  const originals = []
  for (const row of existingRows) {
    if (!splitMarker(row.idempotencyKey)) {
      originals.push(row)
      continue
    }
    const ref = row[EXISTING_ROW_RECORD_REF]
    const marker = markers.get(ref?.id)
    if (!marker || marker.key !== row.idempotencyKey || marker.version !== ref.version) refuseSelectedReview()
    markers.delete(ref.id)
  }
  if (markers.size) refuseSelectedReview()
  const consult = refresh?.consult
  if (originals.length === existingRows.length) {
    if (!refresh?.governed || !consult?.state || typeof project.hasSelectedReduction !== 'function') return null
    const reduced = await project.hasSelectedReduction(consult.scope)
    if (reduced === false) return null
    if (reduced !== true) refuseSelectedReview()
  }
  if (!complete || expansion.valid !== true || expansion.status !== 'expanded' || !expansion.rows?.length
    || !refresh?.governed || action.projectTarget?.status !== 'active' || action.projectTarget.projectNo !== parameters.projectNo
    || consult.scope?.projectNo !== parameters.projectNo || consult.scope.sheetId !== action.target.sheetId
    || !consult.lock?.generation?.generationToken || action.extensionFieldIds?.length
    || !consult.state || consult.state.settledAt || consult.state.settledSheetMachineDigest
    || consult.changePlans?.some(plan => ['written', 'confirmed'].includes(plan.status))) refuseSelectedReview()
  const sourceContentDigest = stockPreparationSourceContentDigest(sourceContentRevision)
  const review = await project({ action, parameters, consult, existingRows, expansion, sourceContentDigest })
  const rows = review?.comparisonRows
  if (review?.ok !== true || review.canApply !== false || !Array.isArray(rows) || rows.length !== originals.length
    || originals.some((row, i) => rows[i] !== row) || rows[EXISTING_ROWS_MANUAL_PREFIX] !== existingRows[EXISTING_ROWS_MANUAL_PREFIX]
    || (review.projectHolds !== undefined && (typeof review.projectHolds !== 'function'
      || consult.state.lastComputationLane !== 'small_preview' || consult.state.lastComputationSuspended !== true
      || consult.state.lastComputationGenerationToken !== consult.lock.generation.generationToken
      || consult.state.lastComputationSourceContentDigest !== sourceContentDigest))) refuseSelectedReview()
  return review
}

// Only closed content lifetimes may leave a re-observation. Never turn an empty
// review into a clean canonical plan, settlement, export approval or apply token.
async function selectedReviewPlan(plan, review, consult) {
  const holds = plan.holds
  if (!Array.isArray(holds) || !plan.continuation) refuseSelectedReview()
  let pending = holds
  if (review.projectHolds) {
    const result = await review.projectHolds({ holds, plan })
    if (!Array.isArray(result?.pending) || !Array.isArray(result.processed)) refuseSelectedReview()
    const processed = new Set(result.processed)
    const open = new Set(consult.holds.map(hold => hold.fingerprint))
    pending = holds.filter(hold => !processed.has(hold))
    if (processed.size !== result.processed.length || pending.length + processed.size !== holds.length
      || pending.length !== result.pending.length || pending.some((hold, i) => result.pending[i] !== hold)
      || result.processed.some(hold => hold.kind !== 'content_change' || hold.confirmable !== false
        || hold.notConfirmableReason !== 'needs_step5' || hold.runbookOnly || open.has(hold.fingerprint))) refuseSelectedReview()
  }
  const kinds = {}
  for (const hold of pending) kinds[hold.kind] = (kinds[hold.kind] || 0) + 1
  const continuation = { ...plan.continuation, suspended: true,
    holds: { count: pending.length, confirmable: pending.filter(hold => hold.confirmable).length, kinds } }
  // An empty original comparison alone proves nothing about prior dispatch.
  // Keep this fact outside the plan, revision and evidence. It only describes
  // the exact, nonempty partition verified by the private projection above.
  return {
    coveredByDispatch: (holds.length > 0 || review.exactReductionReplay === true) && !pending.length && !consult.holds.length,
    plan: { ...plan, suspended: true, valid: false, holds: pending, continuation, summary: { ...plan.summary, continuation } },
  }
}

function mayReopenProtectedSpecification(consult) {
  if (consult?.governed !== true || !Array.isArray(consult.changePlans) || !Array.isArray(consult.executions)) return false
  const plan = consult.changePlans.find(item => item.status === 'confirmed')
  return Boolean(plan && [1, 2].includes(plan.recordCount) && plan.writeRecordCount === plan.recordCount && plan.executionId === null
    && Array.isArray(plan.continuationIds) && plan.continuationIds.length === 0 && plan.absorbedCount === 0
    && !consult.changePlans.some(item => item.status === 'written')
    && !consult.executions.some(item => item.refreshBinding?.changePlanId === plan.id
      || UNFINISHED_EXECUTION_STATUSES.includes(item.status)))
}

// The pre-create check and actual preview must agree on the source, root selection, bounds and
// read hardening. Only the latter has a sheet, a refresh ledger and a write plan.
async function readProjectExpansion({
  action, parameters, sourceAdapter, extFieldMapping, b2aTrialRegistration, b2aClaimStore,
  b2aSourceObjects, b2aNow, governedEntry = null, refresh = null, requireCompleteBatch = false,
  // The first pull's source check passes its own, shorter limit; every other caller reads on the action's.
  maxElapsedMs = action.maxElapsedMs,
}) {
  // R-69 1b-i — CHECKPOINT 1, BEFORE THE SOURCE READ: the signal, then `await checkpoint()`, ahead of the
  // first call that can touch the source (the armed B2a schema pin just below reads its schema). No-op
  // unless a governed entry passed a signal or a checkpoint.
  await passGovernedCheckpoint(governedEntry, 'read')
  // R-06, BEFORE the first source row. A drifted schema refuses here, which is before `expansion`,
  // before `plan`, before `revision` and before any evidence exists to be produced.
  const b2aSchemaContract = await assertB2aReadHardeningBeforeExpansion({
    b2aTrialRegistration, b2aClaimStore, b2aSourceObjects, sourceAdapter, extFieldMapping, now: b2aNow,
  })
  // The expansion records a failed read as a global error and returns; a governed refusal is kept here and
  // re-raised right after it, so a stop is never reported as a source fault. Stays null ungoverned.
  let governedReadRefusal = null
  const expansion = await runB2aGuardedSourceRead(b2aTrialRegistration, () => expandPlmProjectBom({
    // R-69 1b-i — CHECKPOINT 2, BEFORE EACH PAGE: every `read()` the expansion issues passes the signal and
    // `checkpoint()` first. Without a governed entry this is the adapter itself (same object).
    sourceAdapter: governSourceAdapterReads(sourceAdapter, governedEntry, (refusal) => {
      if (!governedReadRefusal) governedReadRefusal = refusal
    }),
    projectNo: parameters.projectNo,
    readPlan: action.source.readPlan,
    pageLimit: action.pageLimit,
    maxPages: action.maxPages,
    maxReadCount: action.maxReadCount,
    maxElapsedMs,
    maxDepth: action.maxDepth,
    maxRows: action.maxRows,
    // D-C. Absent on every existing config => the expander's default cap, which is the whole point:
    // the bound arrives without a deployment having to ask for it.
    rowErrorLimit: action.rowErrorLimit,
    // F1c. THE WIRE for the根选择 switch — without this line the `rootSelection` block is config
    // that no code reads, and a deployment could not get back to the pre-F1c root set at all
    // (this input list is an explicit allowlist: an unlisted key simply never reaches the expander).
    // Absent on every existing config => `undefined` => the expander's老系统 default, i.e. the
    // owner's ruling arrives without anyone having to configure it.
    rootSelection: action.rootSelection,
    extFieldMapping,
    // R67 ③ — the read-ahead width. Always passed on this lane (dry-run, apply, MVP-persist,
    // reconcile all come through here), so this lane's expansion always carries `readPhase`.
    // The walk's output does not depend on it; only how many reads are in flight does.
    readConcurrency: actionReadConcurrency(action),
    // E3-02's 断游标 half: a page that claims `done: false` and offers no cursor stops being a silent
    // truncation and becomes a refusal. Armed only, and for the first pull's source check, which says whether an
    // assembly has components: a batch that broke off cannot.
    requireCompleteBatch: requireCompleteBatch || Boolean(b2aTrialRegistration),
    // PR-3a: the #6502 demand-evidence recorder opens on THIS key, for a governed project only (a conditional
    // spread, never `demandEvidence: undefined`): a not-governed expansion stays byte-identical.
    ...(refresh && refresh.governed ? { demandEvidence: refresh.evidenceOptions } : {}),
  }))
  if (governedReadRefusal) throw governedReadRefusal
  // R-05 + E3-02, result side: the expander CATCHES its own bounds and returns them as global error
  // entries, so a truncated batch arrives as data rather than as a throw. Classified here, before
  // the plan.
  assertB2aFullBatchComplete(b2aTrialRegistration, expansion.errors)
  // E3-05: the source must not have changed shape while the batch was being read. Over the SAME
  // list the pre-read pin walked — a narrower list here would digest one object fewer than the
  // contract and refuse every lookup-bearing read as `source_changed_mid_read`.
  await assertB2aSourceUnchangedAfterRead({
    authorization: b2aTrialRegistration,
    contract: b2aSchemaContract,
    sourceAdapter,
    sourceObjects: b2aSourceObjects,
    extFieldMapping,
  })
  return { expansion, b2aSchemaContract }
}

// THE SOURCE CHECK'S TIME LIMIT, AND A WAIT THAT CANNOT OUTLAST IT. The expander tests `maxElapsedMs`
// only BETWEEN reads (`assertReadBudget`, before each page), so one read that never answers would hold
// the request open whatever the limit says. This wraps the adapter for the check alone: at the limit
// every read still waiting is answered with the expander's own `read_time_limit_exceeded`, and a read
// asked for after it is refused without reaching the source.
//
// A read already at the source cannot be withdrawn (no adapter takes a cancel). It ends on the
// driver's own request timeout and frees its pooled connection then; its late answer or failure lands
// on a promise that has already settled, so nothing surfaces as an unhandled rejection. At most the
// expansion's read width (`readConcurrency`, 8 at most) can be in that state.
//
// The limit is the check budget's remainder, or the action's own `maxElapsedMs` when that is shorter
// (`ownLimit` then says so, and the verdict keeps what that limit always meant).
//
// `limitTimer(fire, ms) => cancel` is a test seam (a suite fires the limit itself instead of sleeping);
// the route passes none and gets a real timer.
const realLimitTimer = (fire, ms) => {
  const timer = setTimeout(fire, ms)
  return () => clearTimeout(timer)
}
function openProjectSourceCheckLimit({ action, sourceAdapter, startedAtMs, limitTimer = realLimitTimer }) {
  const spentMs = Number.isFinite(startedAtMs) ? Math.max(0, Date.now() - startedAtMs) : 0
  const leftMs = Math.floor(PROJECT_SOURCE_CHECK_BUDGET_MS - spentMs)
  // The expander takes a positive integer, hence at least 1 ms.
  const remainingMs = Math.max(1, leftMs)
  const ownLimit = action.maxElapsedMs !== undefined && action.maxElapsedMs < remainingMs
  const maxElapsedMs = ownLimit ? action.maxElapsedMs : remainingMs
  const waiting = new Set()
  // A budget already spent before the first read (a slow authorization or adapter load) sends nothing.
  let expired = leftMs <= 0
  // The expander reads the part of EVERY order line before it makes its first row, so a project with many
  // lines can run out of time with hundreds of parts read and no row. A part that was read is material too:
  // the one that was ASKED FOR, since a source may legally answer unfiltered (`filtersApplied: false`).
  const { object: partObject, idField: partIdField } = normalizeStockPreparationBomReadPlan(action.source.readPlan).part
  let partRead = false
  const outOfTime = (input) => new StockPreparationBomExpansionError('PLM read exceeded maxElapsedMs', {
    code: 'read_time_limit_exceeded', object: input && input.object, maxElapsedMs,
  })
  const cancelTimer = limitTimer(() => {
    expired = true
    for (const refuse of Array.from(waiting)) refuse()
  }, maxElapsedMs)
  return {
    maxElapsedMs,
    ownLimit,
    partWasRead: () => partRead,
    sourceAdapter: {
      read(input) {
        if (expired) return Promise.reject(outOfTime(input))
        return new Promise((resolve, reject) => {
          const refuse = () => reject(outOfTime(input))
          const settled = (finish) => (value) => {
            waiting.delete(refuse)
            finish(value)
          }
          waiting.add(refuse)
          let answer
          try {
            answer = Promise.resolve(sourceAdapter.read(input))
          } catch (error) {
            answer = Promise.reject(error)
          }
          answer.then(settled((page) => {
            if (!expired && !partRead && input && input.object === partObject && Array.isArray(page && page.records)) {
              partRead = matchesByField(page.records, partIdField, (input.filters || {})[partIdField]).length === 1
            }
            resolve(page)
          }), settled(reject))
        })
      },
    },
    close() {
      cancelTimer()
      waiting.clear()
    },
  }
}

function hasIncompletePage(expansion) {
  return expansion.errors.some(error => error.type === READ_PAGE_INCOMPLETE_ERROR_TYPE)
}

function assertNoIncompletePage(expansion) {
  if (hasIncompletePage(expansion)) {
    throw new StockPreparationTableActionError(409, 'STOCK_PREP_READ_PAGE_INCOMPLETE',
      'Cannot confirm that all BOM rows were read. Nothing was written.', { partial: false })
  }
}

// Only a verdict leaves this read. Never return source rows or mint a write token for a missing target.
//
// THE VERDICTS, and what running out of time means. A project that is read to the end inside the limit
// gets the full check, exactly as before. When the limit is the ONLY thing that stopped the read:
//   * the project was matched and at least one of its parts was read => `ready`. The sheet is created
//     and the trial that follows reads the whole BOM in the background lane
//     (stock-preparation-dry-run-jobs.cjs) and reports its own findings there;
//   * an active BOM without component rows was already seen => `incomplete`, as on a full read;
//   * otherwise (the project not reached, or matched with no part yet) => `slow`: nothing is known that
//     would justify a sheet. An action whose own `maxElapsedMs` is the shorter limit keeps `failed` here.
// An unproven page keeps its own verdict. Any other read fault is `failed`.
//
// AN ARMED B2a REGISTRATION IS NOT GIVEN THE LIMIT. A governed batch may not be truncated
// (`requireCompleteBatch`, `assertB2aFullBatchComplete`) and its one-time claim is already spent when
// the read starts, so that path reads on the action's own bounds and refuses as it always did.
async function checkStockPreparationProjectSource(input) {
  const action = normalizeStockPreparationActionConfig(input.action)
  const parameters = normalizeActionParameters(input.parameters)
  assertExtFieldMappingAgreesWithAction(action, input.extFieldMapping)
  const b2aSourceObjects = stockPreparationB2aSourceObjects({
    registry: input.b2aTrialRegistry, action, resolvedSourceObjects: input.b2aSourceObjects,
  })
  const b2aTrialRegistration = await assertB2aTrialForStockPreparationRead({
    registry: input.b2aTrialRegistry, store: input.b2aClaimStore, operationClaim: input.b2aOperationClaim,
    tenantId: input.tenantId, action, parameters, runId: input.b2aRunId,
    purpose: B2A_PURPOSE_STOCK_PREPARATION_TABLE_ACTION, now: input.now, sourceObjects: b2aSourceObjects,
  })
  const limit = b2aTrialRegistration
    ? null
    : openProjectSourceCheckLimit({
      action, sourceAdapter: input.sourceAdapter, startedAtMs: input.startedAtMs,
      ...(typeof input.limitTimer === 'function' ? { limitTimer: input.limitTimer } : {}),
    })
  let expansion
  try {
    ({ expansion } = await readProjectExpansion({
      action, parameters, sourceAdapter: limit ? limit.sourceAdapter : input.sourceAdapter, extFieldMapping: input.extFieldMapping,
      b2aTrialRegistration, b2aSourceObjects, b2aClaimStore: input.b2aClaimStore, b2aNow: input.now,
      requireCompleteBatch: true,
      ...(limit ? { maxElapsedMs: limit.maxElapsedMs } : {}),
    }))
  } finally {
    if (limit) limit.close()
  }
  if (hasIncompletePage(expansion)) return READ_PAGE_INCOMPLETE_ERROR_TYPE
  if (expansion.status === 'not_found' && !expansion.errors.length) return 'not_found'
  if (limit && expansion.errors.length && expansion.errors.every(error => error.type === 'read_time_limit_exceeded')) {
    if (expansion.summary.rootMatches > 0 && (expansion.rows.length > 0 || limit.partWasRead())) {
      return hasHardApplyBlockingRowErrors(expansion) ? 'incomplete' : 'ready'
    }
    return limit.ownLimit ? 'failed' : 'slow'
  }
  if (!(expansion.summary.rootMatches > 0)) return 'failed'
  // The regular preview can route a large BOM to background processing, or refer individual
  // rows for review. Neither is permission to write. A read fault or timeout is never a match.
  if (expansion.errors.length && (!isLargeBomBoundedExpansion(expansion)
    || expansion.errors.some(error => error.type === 'read_time_limit_exceeded'))) return 'failed'
  // PLM answered, and an active BOM in it has no component rows: trying again changes nothing until PLM is completed.
  if (hasHardApplyBlockingRowErrors(expansion)) return 'incomplete'
  if (expansion.rows.length > 0) return 'ready'
  return expansion.status === 'expanded' ? 'empty' : 'failed'
}

async function yieldDuringPlanning(governedEntry) {
  await yieldToEventLoop()
  // Observe cancellation on this turn without scheduling extra business checkpoints.
  if (governedEntry?.signal) await passGovernedCheckpoint({ signal: governedEntry.signal }, 'plan')
}

async function computeDryRun({ action, parameters, sourceAdapter, recordsApi, plannedAt, runId, runOnlyReview, tableScopeReview, installedFieldProperties, extFieldMapping, confirmationDecisionResolver, b2aTrialRegistration, b2aClaimStore, b2aSourceObjects, b2aNow, targetFieldExistence, refreshGovernance, governedEntry = null, pullBatchLane = null, projectSelectedDispatchReview, prepareProtectedSpecReopen }) {
  assertExtFieldMappingAgreesWithAction(action, extFieldMapping)
  // 目标表字段存在性 — BEFORE the B2a contract, before the first source row, before any plan. A target
  // whose template/ext columns are gone refuses here (422 TARGET_SCHEMA_INCOMPLETE), so no source read,
  // no records read and no plan ever happens on a schema the writer could not address. Every entry
  // point that plans (dry-run, reconcile, mvp-persist, apply) comes through this one line.
  // 批次标识 BI-1b: while the switch is on, the two band ids ride the same round trip as OPTIONAL ids (never refusing).
  const fields = await assertTargetFieldsExist(action, targetFieldExistence, pullBatchLanes.pullBatchProbeOptions(pullBatchLane))
  const pullBatch = pullBatchLanes.pullBatchProbeStanza(pullBatchLane, fields)
  // THE GOVERNANCE CONSULT (PR-3a, P3-G1): before the B2a pre-read pin below (it can read the source schema
  // when B2a is armed), so before every source read.
  const refresh = refreshGovernance === undefined ? null : await consultForPlanning(refreshGovernance, { action, parameters })
  if (refresh && refresh.governed) {
    installedFieldProperties = refresh.planningInputs.installedFieldProperties
    extFieldMapping = refresh.planningInputs.extFieldMapping
    assertExtFieldMappingAgreesWithAction(action, extFieldMapping)
  }
  const { expansion, b2aSchemaContract } = await readProjectExpansion({
    action, parameters, sourceAdapter, extFieldMapping, b2aTrialRegistration, b2aClaimStore,
    b2aSourceObjects, b2aNow, governedEntry, refresh,
  })
  const hasGlobalErrors = Array.isArray(expansion.errors) && expansion.errors.length > 0
  const hasHardRowErrors = hasHardApplyBlockingRowErrors(expansion)
  // Never plan additions or removals against a partial list of components.
  if (expansion.status === 'not_found' || hasIncompletePage(expansion)) {
    const revision = buildRevision({ action, parameters, expansion, existingRows: [] })
    // `extFieldMapping` rides this early return too. Without it the evidence stanza would appear or
    // vanish according to whether the PROJECT exists in the source, which is a property of the data;
    // whether a mapping is configured is a property of the deployment, and evidence should only ever
    // report the second.
    return {
      expansion,
      existingRows: [],
      plan: emptyPlan(),
      revision,
      sourceContentRevision: buildSourceContentRevision({ action, parameters, expansion }),
      canApply: false,
      hasGlobalErrors,
      extFieldMapping,
      b2aSchemaContract,
      // 批次标识 BI-1b: the probe stanza rides this early return too (ON only; RESULT only, never hashed or answered).
      ...(pullBatch ? { pullBatch } : {}),
      // PR-3a: the verdict and the private refresh context ride the RESULT (never `plan`, never hashed). A
      // missing or truncated read is never complete, so nothing reconciles from it.
      ...(refresh ? {
        governance: governanceVerdictOf(refresh),
        refresh: Object.freeze({ handle: refreshGovernance, consult: refresh.consult, governed: refresh.governed, complete: false, installedFieldProperties }),
      } : {}),
    }
  }
  // R-69 1b-i — CHECKPOINT 3, BEFORE PLANNING: the source read is over; nothing of the plan (the target
  // sheet read, the planner, the ledger readback) starts once the caller must stop. No-op ungoverned.
  await passGovernedCheckpoint(governedEntry, 'plan')
  const existingRows = await readExistingStockPreparationRows(recordsApi, action.target, parameters.projectNo, {
    pullBatchBand: pullBatchLanes.readerBandOf(pullBatchLane), unboundUnitId: fields?.unboundUnitId,
  })
  // #5860: one sheet = one project. BEFORE the plan (dry-run) and, because apply recomputes this very
  // dry-run before its first write, BEFORE any write on the apply path. Sits after the project-scoped
  // read so the first records read stays the project read every caller and test already pins.
  const markers = typeof projectSelectedDispatchReview === 'function' ? new Map() : null
  const { assertPlanFits } = await assertTargetSheetHoldsNoForeignActiveRows(recordsApi, action.target, parameters.projectNo, {
    protectSelectedAppends: true, [SELECTED_REVIEW_SCAN]: markers,
  })
  const duplicateDiagnostics = duplicateExpandedKeyDiagnosticsForRows(expansion.rows)
  let conflictPolicyReview = buildConflictPolicyReview({
    diagnostics: duplicateDiagnostics,
    runOnlyReview,
    tableScopeReview,
  })
  // #6475 round 2: the content half of the read (see buildSourceContentRevision) — built ONCE, BEFORE planning (step 5
  // PR-8: a confirmed change plan is bound to the source content digest of the computation that opened its holds, and
  // the planner compares it with THIS one); the same value rides the result below.
  const multiPage = Math.max(expansion.rows.length, existingRows.length) > DEFAULT_EXISTING_ROWS_PAGE_LIMIT
  // Only interleave a request's own scalar snapshots. The selected-review callback
  // can retain the rows on governed pulls, and nested values can alias a reader.
  const chunked = multiPage && !refresh?.governed
    && expansion.rows.every(hasOnlyScalarCells) && existingRows.every(hasOnlyScalarCells)
  const pause = () => yieldDuringPlanning(governedEntry)
  const source = sourceContentInput({ action, parameters, expansion })
  const sourceContentRevision = chunked ? await hashPlanningRevision(source, stableStringify, pause) : hashJson(source)
  if (chunked || (multiPage && governedEntry?.signal?.aborted)) await pause()
  const complete = isCompleteComputation(expansion, { hasGlobalErrors })
  const reviewOnly = markers ? await selectedReviewFor({ project: projectSelectedDispatchReview, markers,
    existingRows, action, parameters, refresh, complete, expansion, sourceContentRevision }) : null
  const reopenProtectedSpecification = typeof prepareProtectedSpecReopen === 'function' && !reviewOnly && complete
    && mayReopenProtectedSpecification(refresh?.consult)
  // PR-3a: BOTH planner calls (the first plan and the re-plan after the ledger readback) carry the projection
  // for a governed project (P3-G10), and a straddling consult maps to a retryable 409 (P3-G9).
  function planWithReview(review, acceptIdentityUpdates = false) {
    return planRefreshConflicts({
      action, parameters, expansion, existingRows: reviewOnly?.comparisonRows ?? existingRows, runId, plannedAt, review, installedFieldProperties, complete, refresh,
      designUnitWritable: fields?.designUnitWritable,
      sourceContentDigest: refresh?.governed ? stockPreparationSourceContentDigest(sourceContentRevision) : null,
      reopenProtectedSpecification,
      acceptIdentityUpdates,
    })
  }
  let plan = planWithReview(conflictPolicyReview)
  if (chunked || (multiPage && governedEntry?.signal?.aborted)) await pause()
  // The revision the LEDGER binds its decisions to is the PRE-MERGE one: it is
  // what reconcile stores (prepareStockPreparationConfirmationDecisions calls
  // computeDryRun WITHOUT a resolver) and it stays stable across dry-run ->
  // reconcile -> confirm -> dry-run as long as the actual inputs are unchanged.
  const preMerge = revisionInput({ action, parameters, expansion, existingRows, conflictPolicyReview, plan })
  const confirmationInputRevision = chunked ? await hashPlanningRevision(preMerge, stableStringify, pause) : hashJson(preMerge)
  let confirmationReview
  const consultConfirmation = !reviewOnly && typeof confirmationDecisionResolver === 'function' && plan.counts[DECISIONS.MANUAL_CONFIRM] > 0
  if (consultConfirmation) {
    const resolved = await confirmationDecisionResolver({
      projectNo: parameters.projectNo,
      plan,
      sourceRevision: confirmationInputRevision,
    })
    const mergedTableScopeReview = mergeTableScopeConflictPolicyReviews(tableScopeReview, resolved)
    if (mergedTableScopeReview.confirmationDecisionPolicyCount > 0 || mergedTableScopeReview.conflictingPolicyCount > 0) {
      conflictPolicyReview = buildConflictPolicyReview({
        diagnostics: duplicateDiagnostics,
        runOnlyReview,
        tableScopeReview: mergedTableScopeReview,
      })
      plan = planWithReview(conflictPolicyReview)
      confirmationReview = mergedTableScopeReview
    }
  }
  const selectedReview = reviewOnly && await selectedReviewPlan(plan, reviewOnly, refresh.consult)
  if (selectedReview) plan = selectedReview.plan
  // Recompute after either review. Without a callback the inputs above are unchanged.
  const revision = reviewOnly || consultConfirmation
    ? buildRevision({ action, parameters, expansion, existingRows, conflictPolicyReview, plan })
    : confirmationInputRevision
  // 人工补充行 B1 (ADR §5.1 / §5.3): the manual rows the read took out, compared with THIS plan's ADD decisions only.
  // Computed AFTER the revision and outside the plan, so nothing hashed moves; null for a sheet without a prefix row.
  const manualSupplement = summarizeManualSupplement({ existingRows, addRecords: addRecordsOfPlan(plan) })
  return {
    expansion,
    existingRows,
    assertPlanFits,
    plan,
    revision,
    // #6475 round 2: the content half only — see buildSourceContentRevision. NOT an input to
    // `revision` (which keeps hashing exactly what it always did, so no token or batch id moves).
    sourceContentRevision,
    // PR-3a (O-2): a SUSPENDED plan is never applicable — no token, no `small_preview` bump; a governed
    // computation over an incomplete read is never applicable either. `plan.suspended` is absent on every
    // not-governed plan, so that term is true and the not-governed answer is unchanged.
    ...(reviewOnly ? { selectedReviewOnly: true } : {}),
    ...(reviewOnly?.emptyPreviewContext && plan.holds.length === 0 ? {
      emptyPreviewContext: reviewOnly.emptyPreviewContext, coveredByDispatch: selectedReview.coveredByDispatch,
    } : {}),
    canApply: !reviewOnly && !hasGlobalErrors && !hasHardRowErrors && plan.suspended !== true && !(refresh && refresh.governed && !complete),
    hasGlobalErrors,
    // For the apply only, after the person's yes: this expansion and these rows once more, with the held identity
    // changes as updates. `plan` and `revision` above stay the held ones that were shown.
    planWithIdentityUpdates: () => planWithReview(conflictPolicyReview, true),
    conflictPolicyReview,
    confirmationDecision: confirmationDecisionEvidence(confirmationReview, confirmationInputRevision),
    // Returned so evidence can name WHICH mapping produced the `ext_` half of these rows. It is not
    // an input to `buildRevision`: the revision already covers the expansion the mapping produced,
    // and hashing the mapping as well would move every stored revision for deployments that have
    // none.
    extFieldMapping,
    // `null` when dormant, so a caller merging it into evidence adds no key at all.
    b2aSchemaContract,
    // 人工补充行 B1: on the RESULT only (precedent: `governance` / `refresh` below) — never on `plan`, never hashed.
    // Present only when the read took a prefix row out (rowCount or unboundKeyCount > 0).
    ...(manualSupplement ? { manualSupplement } : {}),
    // 批次标识 BI-1b (design §6.1 step 2): `{ fieldIds, mode, present }` while the switch is on — on the RESULT only
    // (precedent: `governance` / `refresh` below): never on `plan`, never hashed, never serialized by any caller.
    ...(pullBatch ? { pullBatch } : {}),
    // PR-3a: the verdict the writer requires (design §7.2) and the PRIVATE refresh context the lanes use (the
    // handle, the consult with its private member keys, the strict band) — on the RESULT only: never on
    // `plan`, never hashed, never serialized by any caller (the egress suites pin that).
    ...(refresh ? {
      governance: governanceVerdictOf(refresh),
      refresh: Object.freeze({ handle: refreshGovernance, consult: refresh.consult, governed: refresh.governed, complete, installedFieldProperties }),
    } : {}),
  }
}

// The `record` of every ADD decision of `plan` — what the manual-row reminder compares against (ADR §5.3: ADD only).
function addRecordsOfPlan(plan) {
  const decisions = plan && Array.isArray(plan.decisions) ? plan.decisions : []
  return decisions.filter((decision) => isPlainObject(decision) && decision.decision === DECISIONS.ADD && isPlainObject(decision.record)).map((decision) => decision.record)
}

// 人工补充行 B1 (ADR §5.3): the last small-lane pull's reminder, persisted through the server-held store the route
// hands in (`manualRowsStore`, the plugin's own context.storage) — best effort, never the answer (the timestamp is
// taken inside the store helper's own try, so not even a bad clock value escapes). A direct lib caller without the
// store persists nothing. Two computations have no authoritative ADD set and so leave the record alone:
//   * one that never read the sheet — the source does not know the project (`not_found`);
//   * one over a TRUNCATED or BOUNDED read (`hasGlobalErrors`: a small-lane cap, a page bound, a source read error) —
//     its plan holds only part of the ADD rows, so its "nothing matched" would overwrite a true reminder with a
//     false one (verification r1 MF-1).
async function persistManualRowsReminder(input, dryRun, mode, action) {
  if (!input || !input.manualRowsStore) return
  if (dryRun.expansion && dryRun.expansion.status === 'not_found') return
  if (dryRun.hasGlobalErrors === true) return
  await persistManualRowsLastPull({
    store: input.manualRowsStore,
    sheetId: action.target.sheetId,
    mode,
    now: input.now,
    summary: dryRun.manualSupplement || null,
    logger: input.logger,
  })
}

function evidenceForDryRun({ action, parameters, expansion, plan, revision, canApply, conflictPolicyReview, extFieldMapping, confirmationDecision }) {
  const planEvidence = summarizeConflictPlanForEvidence(plan)
  if (planEvidence && conflictPolicyReview) planEvidence.conflictPolicyReview = conflictPolicyReviewForEvidence(conflictPolicyReview, plan)
  return {
    actionId: action.actionId,
    projectNoPresent: Boolean(parameters.projectNo),
    dryRunRevision: revision,
    canApply: canApply === true,
    expansion: summarizeBomExpansionForEvidence(expansion),
    plan: planEvidence,
    // CONDITIONAL like extFieldMapping below: no ledger consultation, no key —
    // deployments without the ledger produce byte-identical evidence. The
    // stanza itself is values-free (a revision hash and two counts).
    ...(confirmationDecision ? { confirmationDecision: cloneJson(confirmationDecision) } : {}),
    // CONDITIONAL, so a deployment with no mapping produces byte-identical evidence to the one it
    // produced before this key existed. With a mapping the projection is the module's own
    // values-free one: schema ids, coercion types and counts, never a source cell.
    ...(extFieldMapping ? { extFieldMapping: summarizeExtFieldMappingForEvidence(extFieldMapping) } : {}),
  }
}

function largeBomBoundedPreview(expansion) {
  if (!isLargeBomBoundedExpansion(expansion)) return undefined
  const evidence = summarizeBomExpansionForEvidence(expansion)
  return evidence.boundedPreview
}

// PR-3a: `outcome` is the governed computation's reconcile outcome (null otherwise). A suspended pull answers
// `suspended` (never `manual_confirm_required`, which the scheduled pull skips quietly). A governed computation
// over an INCOMPLETE read has no outcome by design, so it falls through to `failed` even when its plan is
// suspended (AMB-2).
function dryRunStatus(dryRun, outcome = null) {
  if (dryRun.expansion.status === 'not_found') return 'not_found'
  if (isLargeBomBoundedExpansion(dryRun.expansion)) return 'large_bom_bounded'
  if (outcome && outcome.suspended === true) return 'suspended'
  if (dryRun.canApply) return dryRun.plan.valid ? 'ready' : 'manual_confirm_required'
  return 'failed'
}

// Step 5 PR-8: `review_pending` (a written change awaits its review and this preview is not its controlled update)
// replaces only what would otherwise read as applicable — recovery_pending and suspended keep precedence; not_found /
// large_bom_bounded / failed say something else about the read and stay.
function withReviewStatus(status, review) {
  if (review && review.blocksMint && (status === 'ready' || status === 'manual_confirm_required')) return 'review_pending'
  return status
}

// D-C FAIL-CLOSED. Once `rowErrors` is a bounded SAMPLE, "no hard-blocking entry in the array" stops
// being the same claim as "no hard-blocking rowError happened": a project whose every
// `missing_child_bom` landed past the cap would look applicable. The per-type TOTALS the expander
// publishes when it truncated are the authority, and they are consulted first.
function hasHardApplyBlockingRowErrors(expansion) {
  const summary = isPlainObject(expansion && expansion.summary) ? expansion.summary : {}
  if (summary.rowErrorsTruncated === true) {
    const counts = isPlainObject(summary.rowErrorTypeCounts) ? summary.rowErrorTypeCounts : {}
    for (const type of Object.keys(counts)) {
      if (HARD_APPLY_BLOCKING_ROW_ERROR_TYPES.has(type) && Number(counts[type]) > 0) return true
    }
  }
  const rowErrors = Array.isArray(expansion && expansion.rowErrors) ? expansion.rowErrors : []
  return rowErrors.some((entry) => isPlainObject(entry) && HARD_APPLY_BLOCKING_ROW_ERROR_TYPES.has(entry.type))
}

// The intake transaction may roll back AFTER the preview reconciles. Only the immediately
// preceding, unchanged consultation can attest to that preview's time. The intake still
// checks the locked state, both physical targets and the original withdrawal lifetime.
function restorationRetryEvidence(dryRun, result, generationToken, sourceContentDigest) {
  const { scope, state, holds, decisionVersionObserved } = dryRun.refresh.consult
  const inScope = row => row && row.tenantId === scope.tenantId && row.sheetId === scope.sheetId && row.projectNo === scope.projectNo
  const at = state?.lastComputationAt
  if (dryRun.selectedReviewOnly || !inScope(state) || !optionalString(state.id) || state.id !== result.stateId
    || !Number.isSafeInteger(state.version) || state.version < 1 || !Number.isSafeInteger(result.version)
    || state.version + 1 !== result.version || !Number.isSafeInteger(state.decisionVersion) || state.decisionVersion < 0
    || state.decisionVersion !== decisionVersionObserved || state.decisionVersion !== result.decisionVersion
    || state.lastComputationLane !== 'small_preview' || state.lastComputationSuspended !== true
    || typeof at !== 'string' || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at
    || !optionalString(generationToken) || state.lastComputationGenerationToken !== generationToken
    || state.lastComputationSourceContentDigest !== sourceContentDigest || state.holdSetFingerprint !== result.holdSetFingerprint
    || holds?.length !== 1 || dryRun.plan.holds.length !== 1 || result.holds?.kept !== 1
    || result.holds.opened !== 0 || result.holds.superseded !== 0 || result.holds.open !== 1) return null
  const prior = holds[0]
  const current = dryRun.plan.holds[0]
  if (!inScope(prior) || !optionalString(prior.id) || prior.status !== 'open' || prior.lastSeenAt !== at
    || prior.kind !== 'content_change' || prior.confirmable !== false || prior.notConfirmableReason !== 'needs_step5'
    || prior.runbookOnly || prior.continuationId !== null || !isOrdinarySpecificationOnlyChange(prior.detail)
    || prior.fingerprint !== current.fingerprint || holdFingerprint(prior) !== prior.fingerprint
    || !isOrdinarySpecificationOnlyChange(current.detail)) return null
  // A record version is intentionally outside the hold fingerprint. Compare it explicitly.
  const { recordId, recordVersion, key } = prior.detail
  if (!optionalString(recordId) || !optionalString(key) || !Number.isSafeInteger(recordVersion) || recordVersion < 1
    || prior.subject?.recordId !== recordId || current.detail.recordId !== recordId
    || current.detail.recordVersion !== recordVersion || current.detail.key !== key) return null
  const restorationTargets = []
  for (const row of dryRun.existingRows) {
    if (row[EXISTING_ROW_AMBIGUOUS_KEY]) return null
    const ref = row[EXISTING_ROW_RECORD_REF]
    restorationTargets.push(Object.freeze({
      recordId: ref?.id ?? null, recordVersion: ref?.version ?? null, key: row.idempotencyKey, projectNo: row.projectNo,
      active: row.active, parentSourceId: row.parentSourceId ?? null, componentSpec: row.componentSpec ?? null,
      ambiguous: !!row[EXISTING_ROW_AMBIGUOUS_FIELDS] || !Number.isSafeInteger(ref?.version) || ref.version < 1,
      procurementDone: row.procurementDone, warehouseDone: row.warehouseDone,
    }))
  }
  return {
    previousPreview: Object.freeze({
      stateId: state.id, stateVersion: state.version, decisionVersion: state.decisionVersion,
      lastComputationAt: at, generationToken, sourceContentDigest, holdSetFingerprint: state.holdSetFingerprint,
      member: Object.freeze({ id: prior.id, fingerprint: prior.fingerprint, recordId, recordVersion, key }),
    }),
    restorationTargets: Object.freeze(restorationTargets),
  }
}

async function dryRunStockPreparationAction(input = {}) {
  const action = assertStockPreparationTargetReady(input.action)
  const parameters = normalizeActionParameters(input.parameters)
  // R-69 1b-i: `input.signal` / `input.checkpoint` come only from a governed entry; `null` (neither) is
  // the pre-1b-i path. Validated here, before the B2a claim, so a malformed one costs nothing.
  const governedEntry = normalizeGovernedEntryOptions({ signal: input.signal, checkpoint: input.checkpoint })
  // 批次标识 BI-1b: the route's server-held lane input (band + switch + ledger), validated before any IO.
  const pullBatchLane = pullBatchLanes.normalizePullBatchLaneInput(input.pullBatch)
  // B2a: BEFORE the source is read. Dormant unless INTEGRATION_CORE_B2A_REGISTRY_PATH is set.
  // R-02: the ONE object list — resolved by the route, unioned with the plan — that the guard
  // matches and the schema contract pins. Ahead of the guard, so its fail-closed leg spends no claim.
  const b2aSourceObjects = stockPreparationB2aSourceObjects({
    registry: input.b2aTrialRegistry, action, resolvedSourceObjects: input.b2aSourceObjects,
  })
  const b2aTrialRegistration = await assertB2aTrialForStockPreparationRead({
    registry: input.b2aTrialRegistry,
    store: input.b2aClaimStore,
    operationClaim: input.b2aOperationClaim,
    tenantId: input.tenantId,
    action,
    parameters,
    runId: input.b2aRunId,
    purpose: B2A_PURPOSE_STOCK_PREPARATION_TABLE_ACTION,
    now: input.now,
    sourceObjects: b2aSourceObjects,
  })
  const runOnlyReview = normalizeRunOnlyConflictPolicyReview(input.conflictPolicyReview)
  const tableScopeReview = input.policyStore
    ? await loadTableScopeConflictPolicies({ action, policyStore: input.policyStore })
    : null
  const dryRun = await computeDryRun({
    action,
    parameters,
    sourceAdapter: input.sourceAdapter,
    recordsApi: input.recordsApi,
    plannedAt: input.plannedAt,
    runId: input.runId,
    runOnlyReview,
    tableScopeReview,
    installedFieldProperties: input.installedFieldProperties,
    // 目标表字段存在性 — server-held `{ provisioning, projectId }`, same family as the two inputs
    // around it (see `assertTargetFieldsExist`). Absent => the pre-probe plan, byte for byte.
    targetFieldExistence: input.targetFieldExistence,
    // The RUNTIME half of "this action writes tenant columns". Server-held, resolved once at route
    // registration (stock-preparation-ext-field-mapping-config.cjs) and threaded — never fetched
    // here, and never request-influenced. Absent/null is the default and reproduces the pre-mapper
    // row shape exactly; `computeDryRun` reconciles a present one against `action.extensionFieldIds`
    // before a single row is read.
    extFieldMapping: input.extFieldMapping,
    // Confirmation-ledger readback, same server-held family (see computeDryRun).
    confirmationDecisionResolver: input.confirmationDecisionResolver,
    // B2a read hardening (R-05/R-06) and the full-batch guards (E3-02/E3-05). Every one of them
    // is a no-op when `b2aTrialRegistration` is null, which is the dormant case.
    b2aTrialRegistration,
    b2aClaimStore: input.b2aClaimStore,
    // R-02: the list the guard above matched, unchanged — the contract pins and re-checks it.
    b2aSourceObjects,
    b2aNow: input.now,
    // PR-3a: the route's governance handle (absent = a direct lib caller = the pre-step-4 path).
    refreshGovernance: input.refreshGovernance,
    // Private server callback, deliberately absent from apply and every other compute entry point.
    projectSelectedDispatchReview: input.projectSelectedDispatchReview,
    prepareProtectedSpecReopen: input.prepareProtectedSpecReopen,
    // R-69 1b-i: `null` unless a governed entry passed a signal or a checkpoint.
    governedEntry,
    // 批次标识 BI-1b: the reader strip (always) and, while the switch is on, the band probe fold.
    pullBatchLane,
  })
  // 备料分批拉取第一期 step 3 PR B (plan §5.1 「超过小车道上限时明确拒绝,不自动转大车道」): when the
  // expansion hit a small-lane cap, the route's pilot guard runs HERE — after the expansion (that is when
  // the cap is known), before the token block and before the response that would tell the panel to start
  // the large lane. A pilot project is refused 409 STOCK_PREP_PILOT_SMALL_LANE_LIMIT_EXCEEDED by the guard
  // (an unreadable pilot state is its 503); a non-pilot project returns through the guard and keeps its
  // `large_bom_bounded` answer byte for byte. Absent guard (a direct lib caller) = the pre-PR-B path.
  if (isLargeBomBoundedExpansion(dryRun.expansion) && typeof input.pilotLaneGuard === 'function') {
    await input.pilotLaneGuard()
  }
  // PR-3a review round 1 (lens A note 2): a GOVERNED project with an execution that did not finish cleanly
  // previews `recovery_pending` — read off the SAME consult rows the apply refuses 409 RECOVERY_PENDING on
  // (RL `previewRecoveryOf`: partial / failed / aborted, or `running` under a lease that is not live) — so a
  // preview never promises an apply that will be refused: canApply false, no token, no bump. It takes precedence
  // over every other status (not_found and large_bom_bounded included), as RECOVERY_PENDING precedes every other
  // refusal of the apply. The apply's order is kept — the hold reconciliation below still runs — but it NEVER
  // settles: `settlementForComputation` reads only the NEWEST execution, so an older failure beside a newer
  // success would otherwise settle a project the apply refuses.
  // PR-3a follow-up (delta verification, 2026-10-26): the consult reads the executions inside its snapshot and the
  // lock after it, so a run that finished between the two looks like a dead `running` row. When the answer rests
  // only on such rows, the preview consults ONCE more (RL `previewRecoveryRechecked`): still open => recovery_pending;
  // none left => 409 STATE_MOVED `execution_finished_during_preview` (preview again), before the reconciliation. The
  // preview's answer is advisory; the apply's in-lease row check is the guarantee.
  const recovery = dryRun.refresh && dryRun.refresh.governed ? await previewRecoveryRechecked(dryRun.refresh) : null
  // PR-3a (design §8.4, D-13 / TD-24): THE ONE hold reconciliation of a governed, COMPLETE preview — after the
  // pilot guard and BEFORE the token block, so a store failure (503) or a decision that landed since the consult
  // (409 STATE_MOVED) leaves no token and no `small_preview` bump. A settling preview settles here.
  const refreshOutcome = await reconcileComputation(dryRun, {
    lane: 'small_preview',
    ...(recovery || dryRun.selectedReviewOnly ? {} : { settle: { template: action.template } }),
    prepareProtectedSpecReopen: input.prepareProtectedSpecReopen,
  })
  // A held refresh can still be a complete raw receipt. Hand its private expansion to
  // the optional intake only after reconciliation has accepted the complete source.
  // Never attach this input to the HTTP response or the write token.
  let receivedArchive
  if (!recovery && refreshOutcome?.suspended && dryRun.refresh?.complete === true && dryRun.plan.holds?.length
    && typeof input.onSelectedDispatchPreview === 'function') {
    const { consult } = dryRun.refresh
    const { tenantId, projectNo, sheetId } = consult.scope
    const generationToken = consult.lock?.generation?.generationToken ?? null
    const sourceContentDigest = stockPreparationSourceContentDigest(dryRun.sourceContentRevision)
    receivedArchive = await input.onSelectedDispatchPreview(Object.freeze({
      action,
      parameters,
      scope: { tenantId, projectNo, sheetId },
      generationToken,
      sourceContentDigest,
      ...restorationRetryEvidence(dryRun, refreshOutcome.result, generationToken, sourceContentDigest),
      stateId: refreshOutcome.result.stateId,
      stateVersion: refreshOutcome.result.version,
      decisionVersion: refreshOutcome.result.decisionVersion,
      openedCount: refreshOutcome.result.holds?.opened,
      supersededCount: refreshOutcome.result.holds?.superseded,
      holdSetFingerprint: refreshOutcome.result.holdSetFingerprint,
      holds: dryRun.plan.holds,
      expansion: dryRun.expansion,
    }))
  }
  // Step 5 PR-8 (design §9.3, C04 / C12): a WRITTEN change awaiting review (变更待复核). The preview still reconciled and
  // settled above (the 核对 of what the controlled update wrote); it mints no token unless THIS computation is the
  // controlled update of a confirmed plan it matches — the apply's REVIEW_PENDING refusal, answered in advance.
  const review = dryRun.refresh && dryRun.refresh.governed ? previewReviewOf(dryRun.refresh.consult, refreshOutcome ? refreshOutcome.changePlan : null) : null
  // A preview mints only when it is applicable, its reconcile left the pull unsuspended (no hold open), no
  // earlier execution awaits recovery and no written change awaits its review (unless this IS a bound update).
  const mintable = dryRun.canApply && !(refreshOutcome && refreshOutcome.suspended) && !recovery && !(review && review.blocksMint)
  let dryRunToken = null
  if (mintable) {
    // The route supplies this callback only for a registered sandbox puller.
    // Eligible plans already reopened during reconciliation. Check
    // the remaining matched updates before superseding any earlier preview.
    if (typeof input.prepareProtectedSpecReopen === 'function' && refreshOutcome?.changePlan?.verdict === 'matches') {
      const expected = expectedRecordsOf(dryRun)
      for (const decision of dryRun.plan.decisions) {
        if (decision.decision !== DECISIONS.UPDATE) continue
        assertSelectedSpecificationUpdate(expected.get(decision.idempotencyKey), decision.patch)
      }
    }
    // PLAN GENERATION (batch-refresh phase 0 step 1): an applicable preview SUPERSEDES every earlier
    // plan of this write scope. The route's binder bumps the generation (refused 409 while a live
    // writer holds the sheet — then no token is minted) and the token records the generation it was
    // planned under, ALONGSIDE its existing fields: never hashed, never answered, so the revision,
    // the evidence and the response are byte-identical with or without it. No binder (the lock
    // service is not wired) mints an UNBOUND token, which apply refuses (token_unbound).
    const writeBinding = typeof input.projectWriteGenerationBinder === 'function'
      ? normalizeWriteBinding(await input.projectWriteGenerationBinder())
      : null
    dryRunToken = await createDryRunToken(input.tokenStore, {
      actionId: action.actionId,
      parametersHash: hashJson(parameters),
      revision: dryRun.revision,
      conflictPolicyReview: runOnlyReview,
      ...(writeBinding || {}),
      // PR-3a: the relationships this preview was planned against (governed only; ALONGSIDE, never hashed,
      // never answered). The apply compares it with the binding its in-lease recompute derives.
      ...(refreshOutcome ? { refreshBinding: refreshOutcome.binding } : {}),
    })
  }
  // 批次标识 BI-1b (P-2): ON only, AFTER the token — whether the coming apply would stamp; fail-soft, never refuses.
  const pullBatchPreview = dryRun.selectedReviewOnly ? null : await pullBatchLanes.previewSmallPullBatch({ lane: pullBatchLane, dryRun, action, parameters })
  // W3a. Computed ONLY when the caller explicitly asked and the route's operator-scope gate let the
  // flag through (http-routes.cjs `tableActionDryRun`) — see the module header. Note the position:
  // AFTER the token was minted from `dryRun.revision`, so it is structurally impossible for this to
  // influence what the token promises.
  const missingComponents = input.includeMissingComponents === true && !hasIncompletePage(dryRun.expansion)
    ? summarizeMissingComponents(dryRun.expansion)
    : null
  // 人工补充行 B1 (ADR §5.3): every refusal above has passed — this preview finished, so its reminder is the latest.
  if (!dryRun.selectedReviewOnly) await persistManualRowsReminder(input, dryRun, 'dry_run', action)
  const status = recovery ? 'recovery_pending' : withReviewStatus(dryRunStatus(dryRun, refreshOutcome), review)
  // An empty selected review can archive its raw observation independently.
  // Never include private rows in the response, job storage or an apply token.
  let reviewContext
  let alreadyCoveredByDispatch = false
  if (status === 'suspended' && dryRun.selectedReviewOnly && !dryRunToken && !dryRun.plan.holds.length
    && refreshOutcome?.result.holds?.open === 0 && refreshOutcome.result.holdSetFingerprint === null
    && typeof dryRun.emptyPreviewContext === 'function') {
    const empty = await dryRun.emptyPreviewContext(refreshOutcome.result, dryRun.coveredByDispatch)
    reviewContext = empty?.context
    if (typeof reviewContext === 'string' && /^[a-f0-9]{64}$/.test(reviewContext)) {
      if (dryRun.coveredByDispatch) alreadyCoveredByDispatch = empty.alreadyCoveredByDispatch === true
      else receivedArchive = empty.receivedArchive
    }
  }
  return {
    action: publicActionMetadata(action),
    status,
    ...(alreadyCoveredByDispatch ? { alreadyCoveredByDispatch: true } : {}),
    ...(status === 'suspended' && (receivedArchive === 'available' || receivedArchive === 'unavailable') ? { receivedArchive } : {}),
    ...(typeof reviewContext === 'string' && /^[a-f0-9]{64}$/.test(reviewContext) ? { restoredQuantityReviewContext: reviewContext } : {}),
    largeBom: isLargeBomBoundedExpansion(dryRun.expansion),
    boundedPreview: largeBomBoundedPreview(dryRun.expansion),
    dryRunToken,
    revision: dryRun.revision,
    canApply: mintable,
    counts: cloneJson(dryRun.plan.counts),
    evidence: {
      ...evidenceForDryRun({
        action,
        parameters,
        expansion: dryRun.expansion,
        plan: dryRun.plan,
        revision: dryRun.revision,
        canApply: mintable,
        conflictPolicyReview: dryRun.conflictPolicyReview,
        extFieldMapping: dryRun.extFieldMapping,
        confirmationDecision: dryRun.confirmationDecision,
      }),
      // CONDITIONAL, and merged HERE rather than inside `evidenceForDryRun`, for two reasons: the
      // dormant payload then has provably not one extra key (the ext-field-mapping wiring suite
      // compares route evidence against a recomputed baseline by deepEqual and would catch a stray
      // one), and `evidenceForDryRun` stays a pure function of the plan, which the large-BOM path
      // also calls without ever having a tenant.
      ...(b2aTrialRegistration ? { b2aTrialRegistration } : {}),
      // R-06's values-free half: one digest, three integers and two booleans — no column name, no
      // object name. Conditional for the same reason as the stanza above: a dormant deployment adds
      // no key, so its evidence stays byte-identical to what it produced before R-06 existed.
      ...(dryRun.b2aSchemaContract ? { b2aSchemaContract: b2aSchemaContractEvidence(dryRun.b2aSchemaContract) } : {}),
    },
    // R67 ③ — the PLM read phase, measured: the configured read-ahead width, the most reads that were
    // ever in flight at once, every query the source received, how many of those the walk never
    // consumed (0 on a run with no global error), and the phase's wall time. VALUES-FREE (five
    // integers). Beside `evidence`, NOT inside it: `evidence` is what is stored, compared and shipped
    // to audit rows, and two dry-runs of an unchanged project must keep producing identical evidence
    // (pinned deep-equal across two runs by the b2a / ext-field-mapping / operator-value-read
    // suites) — a wall-clock reading would break that. `summary.readCount` inside evidence is
    // unchanged and stays the walk's own query count.
    ...(isPlainObject(dryRun.expansion.readPhase) ? { plmReadPhase: cloneJson(dryRun.expansion.readPhase) } : {}),
    // PR-3a (P3-V3): the values-free hold stanza of a governed, reconciled preview — counts, closed kind tokens
    // and the hold-set digest. Beside `evidence`, never inside it; absent for every not-governed preview.
    ...(refreshOutcome ? { refreshHold: refreshOutcome.stanza } : {}),
    // Review round 1: the values-free recovery stanza (a count) of a governed preview awaiting recovery; absent
    // otherwise (every not-governed response is byte-identical).
    ...(recovery ? { refreshRecovery: recovery } : {}),
    // Step 5 PR-8: the values-free review stanza (a count and whether it blocks this preview's token) of a governed
    // project whose written change awaits review; absent otherwise.
    ...(review ? { refreshReview: { pending: true, pendingReviews: review.pendingReviews, blocksMint: review.blocksMint } } : {}),
    // 人工补充行 B1 (ADR §5.1): counts and record handles only (never a cell), beside `evidence` and never inside it;
    // absent for a sheet without a `manual:` prefix row, so every such response is byte-identical.
    ...(dryRun.manualSupplement ? { manualSupplement: cloneJson(dryRun.manualSupplement) } : {}),
    // 批次标识 BI-1b: { preview, wouldStamp, reason, gapRows? } while the switch is on; absent otherwise (byte-identical).
    ...(pullBatchPreview ? { pullBatch: pullBatchPreview } : {}),
    // W3a — THE VALUE-BEARING KEY, and the only one. Top-level and AFTER `evidence`, never inside
    // it: `evidence` is what gets stored, compared and shipped to an audit row, and this must not
    // ride along into any of that. Conditional in the same style as the two stanzas above, on BOTH
    // the opt-in and a non-empty list, so:
    //   * a caller that did not ask gets a byte-identical response to the pre-W3a one, and
    //   * a project with nothing missing gets no key either, so the frontend's "render no node when
    //     the list is empty" rule needs no special case.
    ...(missingComponents && missingComponents.distinctCount > 0 ? { missingComponents } : {}),
  }
}

// Internal handoff for the confirmation-decision RECONCILE route. It repeats
// the readonly table-action plan SERVER-SIDE — the request contributes only
// parameters and the (validated) run-only policy review, never a plan or
// revision — and returns exactly the values-free trio the ledger needs. It is
// deliberately called WITHOUT confirmationDecisionResolver so the revision it
// yields is the ledger's stable PRE-MERGE input revision (see computeDryRun).
async function prepareStockPreparationConfirmationDecisions(input = {}) {
  const action = assertStockPreparationTargetReady(input.action)
  const parameters = normalizeActionParameters(input.parameters)
  const runOnlyReview = normalizeRunOnlyConflictPolicyReview(input.conflictPolicyReview)
  const tableScopeReview = input.policyStore
    ? await loadTableScopeConflictPolicies({ action, policyStore: input.policyStore })
    : null
  const dryRun = await computeDryRun({
    action,
    parameters,
    sourceAdapter: input.sourceAdapter,
    recordsApi: input.recordsApi,
    plannedAt: input.plannedAt,
    runId: input.runId,
    runOnlyReview,
    tableScopeReview,
    installedFieldProperties: input.installedFieldProperties,
    extFieldMapping: input.extFieldMapping,
    targetFieldExistence: input.targetFieldExistence,
    // PR-3a: the route's governance handle (this lane plans through computeDryRun like every other).
    refreshGovernance: input.refreshGovernance,
    // 批次标识 BI-1b: the reader strip only (this lane hashes rows; no probe fold, no ledger IO, no stanza).
    pullBatchLane: pullBatchLanes.readerOnlyLaneOf(input.pullBatch),
  })
  assertNoIncompletePage(dryRun.expansion)
  if (dryRun.expansion.status === 'not_found') {
    throw new StockPreparationTableActionError(404, 'CONFIRMATION_DECISION_SOURCE_PROJECT_NOT_FOUND', 'source project was not found')
  }
  if (isLargeBomBoundedExpansion(dryRun.expansion)) {
    throw new StockPreparationTableActionError(409, 'CONFIRMATION_DECISION_SOURCE_EXPANSION_BOUNDED', 'source expansion requires the large-BOM workflow')
  }
  // PR-3a: the governed, complete computation reconciles its holds HERE, in the lib — so before the route's
  // audit intent and ledger write; a 503 / 409 writes neither. No settlement on this lane.
  await reconcileComputation(dryRun, { lane: 'reconcile' })
  return {
    action,
    parameters,
    plan: dryRun.plan,
    revision: dryRun.revision,
    canApply: dryRun.canApply,
  }
}

// Internal handoff for the MVP snapshot committer. This deliberately returns the
// value-bearing expansion only to the route module in-process; no HTTP handler
// serializes it. The same bounded expansion and conflict checks as the visible
// dry-run are recomputed immediately before the internal-only persist.
async function prepareStockPreparationMvpSnapshot(input = {}) {
  const action = assertStockPreparationTargetReady(input.action)
  const parameters = normalizeActionParameters(input.parameters)
  // B2a: this handoff RE-READS the external source (it recomputes a full dry-run), so it is gated on
  // the same footing as the visible dry-run — before `computeDryRun`, before any adapter call. It
  // carries its OWN purpose: a registration written for the refresh action does not implicitly
  // authorize committing that customer's BOM into the MVP snapshot tables, and an entry with
  // `forbidReuse: true` will say so.
  // R-02: the same one-list rule as the dry-run — see `stockPreparationB2aSourceObjects`.
  const b2aSourceObjects = stockPreparationB2aSourceObjects({
    registry: input.b2aTrialRegistry, action, resolvedSourceObjects: input.b2aSourceObjects,
  })
  const b2aTrialRegistration = await assertB2aTrialForStockPreparationRead({
    registry: input.b2aTrialRegistry,
    store: input.b2aClaimStore,
    operationClaim: input.b2aOperationClaim,
    tenantId: input.tenantId,
    action,
    parameters,
    runId: input.b2aRunId,
    purpose: B2A_PURPOSE_STOCK_PREPARATION_MVP_PERSIST,
    now: input.now,
    sourceObjects: b2aSourceObjects,
  })
  const dryRun = await computeDryRun({
    action,
    parameters,
    sourceAdapter: input.sourceAdapter,
    recordsApi: input.recordsApi,
    plannedAt: input.plannedAt,
    runId: input.runId,
    runOnlyReview: null,
    tableScopeReview: null,
    targetFieldExistence: input.targetFieldExistence,
    // `extFieldMapping` is NOT wired here for a NOT-governed project, deliberately, and for a different
    // reason than the large-BOM path: this handoff never writes the canonical sheet. It feeds the
    // MetaSheet-internal MVP snapshot tables through stock-preparation-expansion-snapshot-mapper.cjs, which
    // projects each expansion row onto a CLOSED snapshot-line vocabulary (`toSnapshotLine` /
    // `sourceIdentity` name every key they read). A tenant `ext_` key is not in it, so wiring the mapping
    // here would coerce values that the very next function drops. Carrying `ext_` into a snapshot line is
    // a snapshot-schema change with its own migration.
    // PR-3a (TD-22 / M-1): a GOVERNED project is the exception — the governance handle hands this
    // computation the same strict band AND mapping the dry-run plans with, so its continuation verification,
    // its holds and its plan equal the dry-run's (a narrower input set would verify a valid continuation as
    // `evidence_changed`). The snapshot mapper still drops the `ext_` keys.
    refreshGovernance: input.refreshGovernance,
    // B2a read hardening (R-05/R-06) and the full-batch guards (E3-02/E3-05). Every one of them
    // is a no-op when `b2aTrialRegistration` is null, which is the dormant case.
    b2aTrialRegistration,
    b2aClaimStore: input.b2aClaimStore,
    // R-02: the list the guard above matched, unchanged — the contract pins and re-checks it.
    b2aSourceObjects,
    b2aNow: input.now,
    // 批次标识 BI-1b: the reader strip only (the archive revision hashes rows; no probe fold, no ledger IO, no stanza).
    pullBatchLane: pullBatchLanes.readerOnlyLaneOf(input.pullBatch),
  })
  if (dryRun.expansion.status === 'not_found') {
    throw new StockPreparationTableActionError(404, 'STOCK_PREPARATION_MVP_SOURCE_PROJECT_NOT_FOUND', 'source project was not found')
  }
  if (isLargeBomBoundedExpansion(dryRun.expansion)) {
    throw new StockPreparationTableActionError(409, 'STOCK_PREPARATION_MVP_SOURCE_EXPANSION_BOUNDED', 'source expansion requires the large-BOM workflow')
  }
  // #6475 fix round 2 — WITH THE APPLY'S CONTENT DIGEST, THE ARCHIVE IS WHAT THE SYNC WROTE, OR NOTHING.
  //
  // The panel hands step ③'s `sourceContentDigest` back to step ④. Present, it makes two claims this
  // function now proves before anything is persisted:
  //   1. the source still says what ③ read (the digest of THIS expansion equals ③'s) — checked BEFORE
  //      the readiness gate, so a PLM change between ③ and ④ is named as such even where it also
  //      makes the recomputed plan unready (an identity or lineage change does both);
  //   2. the sheet holds all of it: this recomputed plan, against the sheet ③ just wrote, has nothing
  //      left to add, update or mark inactive. A partial write (some rows failed) or a hand edit of a
  //      PLM-owned cell since ③ leaves such rows, and archiving then would keep a batch the sheet does
  //      not hold.
  // Absent, nothing here runs and the route is the admin's direct "archive the source now" it always
  // was — that caller makes no claim about a write, and this cannot hold it to one.
  // The digest selects nothing: it can only make this function refuse.
  const writtenSourceContentDigest = input.writtenSourceContentDigest === undefined ? null : input.writtenSourceContentDigest
  if (writtenSourceContentDigest !== null) {
    if (stockPreparationSourceContentDigest(dryRun.sourceContentRevision) !== writtenSourceContentDigest) {
      throw new StockPreparationTableActionError(409, STOCK_PREPARATION_MVP_SYNC_PARITY_MISMATCH_CODE, 'the source no longer holds what this sync wrote; nothing was stored', { reason: 'source_changed_since_write' })
    }
  }
  // PR-3a (D-5, TD-12 as replaced by TD-22): archiving a governed project's pull while it is suspended — or
  // while ANY hold of it is open — is refused by name. This lane does not reconcile (previews persist holds).
  if (dryRun.refresh && dryRun.refresh.governed && (dryRun.plan.suspended === true || dryRun.refresh.consult.holds.length > 0)) {
    throw new StockPreparationTableActionError(409, 'STOCK_PREPARATION_MVP_SOURCE_EXPANSION_NOT_READY', 'source expansion is not ready for internal persistence', { reason: 'refresh_suspended' })
  }
  if (!dryRun.canApply || !dryRun.plan.valid) {
    throw new StockPreparationTableActionError(409, 'STOCK_PREPARATION_MVP_SOURCE_EXPANSION_NOT_READY', 'source expansion is not ready for internal persistence')
  }
  if (writtenSourceContentDigest !== null) {
    const pending = {
      add: Number(dryRun.plan.counts[DECISIONS.ADD] || 0),
      update: Number(dryRun.plan.counts[DECISIONS.UPDATE] || 0),
      inactive: Number(dryRun.plan.counts[DECISIONS.INACTIVE] || 0),
    }
    if (pending.add + pending.update + pending.inactive > 0) {
      throw new StockPreparationTableActionError(409, STOCK_PREPARATION_MVP_SYNC_PARITY_MISMATCH_CODE, 'the sheet does not hold everything this sync read; nothing was stored', { reason: 'sheet_not_settled', pending })
    }
  }
  // Keep the full expansion private. The paired MVP re-read can prove the first
  // committed write by parity and journal, without changing formal settlement.
  if (writtenSourceContentDigest !== null && dryRun.refresh?.governed && dryRun.refresh.complete === true
    && typeof input.onSelectedOriginalPrepared === 'function') {
    const { consult } = dryRun.refresh
    const state = consult.state
    const generationToken = consult.lock?.generation?.generationToken
    const settled = state?.settledAt && state.settledSourceContentDigest === writtenSourceContentDigest
    const first = consult.executions?.length === 1 ? consult.executions[0] : null
    const firstWriteParity = input.allowFirstWriteParity === true && state?.settledAt === null && state.settledExecutionId === null
      && state.lastComputationLane === 'small_apply' && state.lastComputationSuspended === false && state.holdSetFingerprint === null
      && state.lastComputationSourceContentDigest === writtenSourceContentDigest && state.lastComputationGenerationToken === generationToken
      && first?.written > 0 && first.generationToken === generationToken
    const execution = settled ? consult.executions?.find(item => item.id === state.settledExecutionId) : firstWriteParity && first
    if (generationToken && state?.id && state.version
      && execution?.lane === 'small_apply' && execution.status === 'succeeded' && execution.leaseRunId
      && consult.scope.tenantId === input.tenantId && consult.scope.projectNo === parameters.projectNo
      && consult.scope.sheetId === action.target.sheetId) {
      input.onSelectedOriginalPrepared(Object.freeze({
        expansion: dryRun.expansion, stateId: state.id, stateVersion: state.version, generationToken,
        executionId: execution.id, leaseRunId: execution.leaseRunId,
        ...(firstWriteParity ? { firstWriteParity: true } : {}),
      }))
    }
  }
  return {
    action,
    parameters,
    expansionResult: dryRun.expansion.rows,
    revision: dryRun.revision,
    archiveRevision: buildArchiveRevision({ action, parameters, dryRun }),
    evidence: {
      ...evidenceForDryRun({
        action,
        parameters,
        expansion: dryRun.expansion,
        plan: dryRun.plan,
        revision: dryRun.revision,
        canApply: dryRun.canApply,
        conflictPolicyReview: dryRun.conflictPolicyReview,
        extFieldMapping: dryRun.extFieldMapping,
        confirmationDecision: dryRun.confirmationDecision,
      }),
      ...(b2aTrialRegistration ? { b2aTrialRegistration } : {}),
      // R-06's values-free half: one digest, three integers and two booleans — no column name, no
      // object name. Conditional for the same reason as the stanza above: a dormant deployment adds
      // no key, so its evidence stays byte-identical to what it produced before R-06 existed.
      ...(dryRun.b2aSchemaContract ? { b2aSchemaContract: b2aSchemaContractEvidence(dryRun.b2aSchemaContract) } : {}),
    },
  }
}

// FOS-4b-3 (sandbox-only apply) — P0 gate. apply may run ONLY when sandbox mode is enabled AND the target
// is in the sandbox allowlist, and NEVER against the production canonical stock-prep object. Fail-closed by
// default: a missing/disabled policy, an unallowlisted target, or the prod canonical → 403. This is the
// FIRST thing apply does (before token consume / dry-run / write). Production apply = separate FOS-4b-3-prod
// owner gate. Error is values-free (only a coarse reason).
function assertStockPrepApplySandboxAllowed(target, sandboxPolicy, projectSheetGate) {
  // Mirror the writer's target identity: objectId defaults to the prod canonical when unset, so a target
  // missing objectId is treated as canonical (and rejected) rather than slipping through on sheetId.
  const objectId = (target && optionalString(target.objectId)) || STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId
  // Defense-in-depth: the prod canonical target is never appliable on the sandbox path, regardless of policy.
  if (objectId === STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId) {
    throw new StockPreparationTableActionError(403, 'STOCK_PREP_APPLY_SANDBOX_ONLY', 'apply is sandbox-only; the production canonical stock-prep target is not appliable (production apply is a separate owner gate)', { reason: 'prod_canonical' })
  }
  const policy = isPlainObject(sandboxPolicy) ? sandboxPolicy : {}
  // S1 (ADR §3 「写入门」, Q6): ONE additive branch for a PROJECT SHEET. A project sheet's objectId is
  // derived per project and can never be in the deployment's env allowlist, so without this branch
  // every apply through the overlay would refuse `target_not_allowlisted`. It ADMITS only when ALL
  // FOUR hold — each one is pinned individually by the suite, and a missing one falls through to the
  // existing checks below (which then refuse exactly as they always did):
  //   1. the project-sheets switch is on for this request;
  //   2. `objectId` equals the one the route just resolved FROM THE REGISTRY ROW (server-held, never
  //      request-supplied) AND matches the project-sheet pattern — a hand-named sandbox twin, the
  //      canonical object or a mismatched id all fail here;
  //   3. the sandbox policy is enabled (`policy.enabled === true`), the same switch the env path needs;
  //   4. the deployment's OWN env `target.objectId` is in the allowlist — i.e. the deployment had
  //      already authorized sandbox writes; the project sheet inherits THAT authorization (Q6) and
  //      cannot widen it.
  // Nothing below this branch changed: with the switch off, `projectSheetGate` is never passed.
  if (isPlainObject(projectSheetGate)
    && projectSheetGate.enabled === true
    && typeof projectSheetGate.registeredProjectObjectId === 'string'
    && objectId === projectSheetGate.registeredProjectObjectId
    && isStockPreparationProjectSheetObjectId(objectId)
    && policy.enabled === true
    && Array.isArray(policy.allowedTargetObjectIds)
    && typeof projectSheetGate.deploymentTargetObjectId === 'string'
    && policy.allowedTargetObjectIds.includes(projectSheetGate.deploymentTargetObjectId)) {
    return
  }
  if (policy.enabled !== true) {
    throw new StockPreparationTableActionError(403, 'STOCK_PREP_APPLY_SANDBOX_ONLY', 'apply is sandbox-only; sandbox mode is not enabled', { reason: 'sandbox_disabled' })
  }
  const allowed = Array.isArray(policy.allowedTargetObjectIds) ? policy.allowedTargetObjectIds : []
  if (!allowed.includes(objectId)) {
    throw new StockPreparationTableActionError(403, 'STOCK_PREP_APPLY_SANDBOX_ONLY', 'apply target is not in the sandbox allowlist', { reason: 'target_not_allowlisted' })
  }
}

// FOS-4b-3: resolve the sandbox policy from server config. Explicit config wins (config-file / tests);
// otherwise the recommended env gate STOCK_PREP_SANDBOX_MODE=true + STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS
// (comma-separated allowlist). Absent / mode!=='true' → undefined → apply fail-closed (gate rejects).
function resolveStockPrepApplySandboxPolicy(config, env = process.env) {
  if (config && isPlainObject(config.stockPrepApplySandbox)) {
    return config.stockPrepApplySandbox
  }
  if (env && env.STOCK_PREP_SANDBOX_MODE === 'true') {
    return {
      enabled: true,
      allowedTargetObjectIds: String(env.STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS || '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean),
    }
  }
  return undefined
}

// FOS-4b-3-prod P2: resolve the production policy from SERVER CONFIG ONLY (no env — dormant by default).
// Absent → undefined → the apply path stays on the sandbox gate (canonical rejected). A production policy is
// only ever present when an owner explicitly sets context.config.stockPrepApplyProduction. There is
// deliberately no env switch: production must require explicit server config, never an environment variable.
function resolveStockPrepApplyProductionPolicy(config) {
  if (config && isPlainObject(config.stockPrepApplyProduction)) {
    return config.stockPrepApplyProduction
  }
  return undefined
}

// FOS-4b-3-prod P2: the SINGLE apply gate for BOTH write entry points (small-BOM in-function + large-BOM
// route), so route parity is structural and the two paths cannot drift. It branches on the PRESENCE of a
// production policy (not on validation success): a configured production policy takes the production path and
// ANY failure is a hard reject (never a silent demotion to sandbox); absent → the unchanged sandbox gate
// (canonical rejected). The controlled canonical exception requires a valid + unexpired + in-window policy,
// an EXPLICIT canonical objectId, and matching route + action. Returns { mode, maxCleanRows } for the later
// post-plan bound. Values-free errors (coarse reason only). now is the caller-supplied current time.
function assertStockPrepApplyAllowed(target, gateContext = {}) {
  const { sandboxPolicy, productionPolicy, now, route, actionId } = gateContext
  if (productionPolicy !== undefined && productionPolicy !== null) {
    const policy = normalizeStockPrepApplyProductionPolicy(productionPolicy) // throws (422) on malformed
    assertProductionPolicyNotExpired(policy, now) // throws (422) expired / expiry_too_far / missing_now
    const objectId = target && optionalString(target.objectId)
    // Require an EXPLICIT canonical objectId — an omitted/defaulted objectId must not authorize a prod write.
    if (!objectId || objectId !== policy.authorizedTargetObjectId) {
      throw new StockPreparationTableActionError(403, 'STOCK_PREP_PRODUCTION_APPLY_DENIED', 'production apply target is not the authorized canonical target', { reason: 'target_mismatch' })
    }
    if (policy.allowedRoute !== 'both' && policy.allowedRoute !== route) {
      throw new StockPreparationTableActionError(403, 'STOCK_PREP_PRODUCTION_APPLY_DENIED', 'production apply route is not authorized', { reason: 'route_mismatch' })
    }
    if (!actionId || policy.allowedActionId !== actionId) {
      throw new StockPreparationTableActionError(403, 'STOCK_PREP_PRODUCTION_APPLY_DENIED', 'production apply action is not authorized', { reason: 'action_mismatch' })
    }
    return { mode: 'production', maxCleanRows: policy.maxCleanRows }
  }
  // No production policy configured → sandbox gate (unchanged; canonical rejected; sandbox allowlist).
  // S1: the project-sheet branch rides the same call — absent (switch off) it is a no-op.
  assertStockPrepApplySandboxAllowed(target, sandboxPolicy, gateContext.projectSheetGate)
  return { mode: 'sandbox', maxCleanRows: null }
}

// FOS-4b-3-prod P2: post-plan, pre-write bound. Only enforced on the production path; rejects before any
// write if the plan's clean (add/update) row count exceeds the authorized maxCleanRows.
function assertProductionCleanRowsWithinBound(gateResult, cleanRowCount) {
  if (gateResult && gateResult.mode === 'production' && cleanRowCount > gateResult.maxCleanRows) {
    throw new StockPreparationTableActionError(403, 'STOCK_PREP_PRODUCTION_APPLY_DENIED', 'production apply clean-row count exceeds the authorized bound', { reason: 'max_clean_rows_exceeded' })
  }
}

async function applyStockPreparationAction(input = {}) {
  const action = assertStockPreparationTargetReady(input.action)
  // FOS-4b-3-prod P2: shared apply gate FIRST — fail-closed before any token consume, dry-run, or write.
  // No production policy → sandbox gate (canonical rejected). A configured production policy may authorize
  // the canonical (small route) per the controlled exception.
  const applyGate = assertStockPrepApplyAllowed(action.target, {
    sandboxPolicy: input.sandboxPolicy,
    productionPolicy: input.productionPolicy,
    now: input.now,
    route: 'small',
    actionId: action.actionId,
    // S1: server-held by the route (the registry row's objectId + the deployment env target's);
    // undefined while the switch is off, so the gate below is byte-identical to pre-S1.
    projectSheetGate: input.projectSheetGate,
  })
  const parameters = normalizeActionParameters(input.parameters)
  const selectedSandbox = input.captureSelectedOriginal === true && applyGate.mode === 'sandbox'
    && action.projectTarget?.status === 'active' && action.projectTarget.projectNo === parameters.projectNo
  const captureSelectedOriginal = selectedSandbox && !action.extensionFieldIds?.length
    && unitSlotDeclaredFor(action)
  // 批次标识 BI-1b: the route's server-held lane input (band + switch + ledger + holder), validated before any IO.
  const pullBatchLane = pullBatchLanes.normalizePullBatchLaneInput(input.pullBatch)
  // PROJECT WRITE GUARD (S5): held by the route around this whole call. Required — no guard, no write
  // (501) — and for exactly this target sheet (500 otherwise). Both refusals come before
  // the B2a claim, the reads and the token claim, so neither burns the token.
  const projectWriteGuard = requireProjectWriteGuard(input.projectWriteGuard)
  assertProjectWriteGuardScope(projectWriteGuard, action)
  // P1-a: every record write of this run is host-fenced. A records host that cannot honour the fence
  // refuses here (501), before the token is claimed; the writer re-checks on the scoped api it is handed.
  assertHostFencedWriteSupported(input.recordsApi, projectWriteGuard)
  // A token that is already gone: a browser sends the same apply again when its connection drops, and the first copy may
  // have written. Say so before the checks below, which can fail BECAUSE of what it wrote (too many rows now) and would
  // then read as "refused, nothing written". Only a look: a live token goes through every check and the atomic claim.
  const suppliedToken = optionalString(input.dryRunToken)
  if (suppliedToken && !(await hasIssuedDryRunToken(input.tokenStore, suppliedToken))) throw dryRunTokenGoneError()
  // B2a: BEFORE the token is consumed and long before the re-expansion. Ahead of the token consume
  // on purpose — a refusal must not burn a single-use dry-run token, or an operator who is simply
  // outside their registered scope would also lose the artifact that proves what they planned.
  // R-02: the same one-list rule as the dry-run — see `stockPreparationB2aSourceObjects`.
  const b2aSourceObjects = stockPreparationB2aSourceObjects({
    registry: input.b2aTrialRegistry, action, resolvedSourceObjects: input.b2aSourceObjects,
  })
  const b2aTrialRegistration = await assertB2aTrialForStockPreparationRead({
    registry: input.b2aTrialRegistry,
    store: input.b2aClaimStore,
    operationClaim: input.b2aOperationClaim,
    tenantId: input.tenantId,
    action,
    parameters,
    runId: input.b2aRunId,
    // The SAME purpose the dry-run used. Apply re-expands the identical source read; splitting them
    // into two purposes would mean a deployment could register a customer for planning and then find
    // apply refused with a valid token in hand, which is a worse failure than the gate prevents.
    purpose: B2A_PURPOSE_STOCK_PREPARATION_TABLE_ACTION,
    now: input.now,
    sourceObjects: b2aSourceObjects,
  })
  // Column existence BEFORE the token consume as well, for the reason B2a gives above: a target whose
  // columns vanished between plan and apply is refused without burning the single-use token, so the
  // operator who runs ensure can apply the plan they proved instead of planning again. The line
  // inside `computeDryRun` runs once more a moment later; that second indexed read is the price of
  // keeping "everything that plans through computeDryRun is probed" a property of computeDryRun
  // itself rather than of whoever calls it.
  await assertTargetFieldsExist(action, input.targetFieldExistence)
  // #5860, same treatment: a foreign project's rows that landed between plan and apply refuse here,
  // BEFORE the single-use token is burned, so the operator who creates a fresh sheet (or sweeps the
  // other project) can still apply the plan they proved. The call inside `computeDryRun` runs once
  // more a moment later for the same reason the existence probe does.
  await assertTargetSheetHoldsNoForeignActiveRows(input.recordsApi, action.target, parameters.projectNo, { protectSelectedAppends: true })
  // I4: claimed only now — the lease is held, so a busy refusal never reached this line.
  const tokenRecord = await consumeDryRunToken(input.tokenStore, input.dryRunToken, {
    actionId: action.actionId,
    parametersHash: hashJson(parameters),
  })
  // I3 (S8): the token must have been planned under the generation the lease GRANT observed. A newer
  // applicable preview (or a large approval) of this project since then refuses here — before any
  // re-read and before any write — 409 STOCK_PREP_PROJECT_PLAN_SUPERSEDED. The token stays burned.
  assertWriteBindingMatchesGuard(tokenRecord, projectWriteGuard, { unboundReason: 'token_unbound' })
  // Stored boundary: consumeDryRunToken returns the record verbatim from the token store and merges
  // nothing from the request, so this content is server-minted and was already validated at
  // selection time. Re-validating it as a fresh selection would 422 an in-flight token issued before
  // the policy-honesty guard landed — turning a stored artifact into a new failure.
  const runOnlyReview = normalizeRunOnlyConflictPolicyReview(tokenRecord.conflictPolicyReview, { boundary: POLICY_BOUNDARY_STORED })
  const tableScopeReview = input.policyStore
    ? await loadTableScopeConflictPolicies({ action, policyStore: input.policyStore })
    : null
  const dryRun = await computeDryRun({
    action,
    parameters,
    sourceAdapter: input.sourceAdapter,
    recordsApi: input.recordsApi,
    plannedAt: input.plannedAt,
    // The original archive's provenance joins the row stamp to this exact lease and execution.
    runId: captureSelectedOriginal ? input.projectWriteRunId : input.runId,
    runOnlyReview,
    tableScopeReview,
    installedFieldProperties: input.installedFieldProperties,
    // Same server-held probe input the dry-run used: a column deleted between plan and apply is
    // refused here before the re-expansion rather than surfacing as a write on a schema that moved.
    targetFieldExistence: input.targetFieldExistence,
    // Apply RE-EXPANDS the source and compares the recomputed revision against the token, so it must
    // expand with the SAME mapping the dry-run used. Passing it on one path and not the other would
    // turn every apply into a TABLE_ACTION_DRY_RUN_TOKEN_MISMATCH.
    extFieldMapping: input.extFieldMapping,
    // Same token-parity requirement for the ledger readback: a dry-run whose
    // plan a confirmed decision downgraded minted its token on the MERGED
    // revision, so apply must consult the same server-held resolver. A decision
    // confirmed or superseded between the two calls changes the recomputed
    // revision and fails the token check — fail-closed, never fail-open.
    confirmationDecisionResolver: input.confirmationDecisionResolver,
    // B2a read hardening (R-05/R-06) and the full-batch guards (E3-02/E3-05). Every one of them
    // is a no-op when `b2aTrialRegistration` is null, which is the dormant case.
    b2aTrialRegistration,
    b2aClaimStore: input.b2aClaimStore,
    // R-02: the list the guard above matched, unchanged — the contract pins and re-checks it.
    b2aSourceObjects,
    b2aNow: input.now,
    // PR-3a: the consult runs HERE, under the lease (no confirm can bump meanwhile, I2).
    refreshGovernance: input.refreshGovernance,
    ...(selectedSandbox ? { prepareProtectedSpecReopen: input.prepareProtectedSpecReopen } : {}),
    // 批次标识 BI-1b: the reader strip (always) and, while the switch is on, the band probe fold.
    pullBatchLane,
  })
  // PR-3a — THE APPLY LIB'S REFUSALS (E-1 layer (a); design §7.1 row 1; TD-11 as replaced by R-4), from the
  // in-lease recompute and its consult, BEFORE the revision compare (a plan that turned suspended also moves the
  // revision, and TOKEN_MISMATCH would mask the specific code):
  //   reconcile (creates the state row a self-settling finish needs, O-14) -> recovery from the consult's ROWS
  //   (O-22: this lease's own live lease would derive `executing` and mask an earlier failure) -> an incomplete
  //   computation is never applicable (no outcome to bind against) -> suspended (forged / stale tokens and
  //   acceptManualConfirmHold included: a suspension is never a manual_confirm) -> the token's refresh binding.
  // Not governed: a token carrying a refresh binding was minted for a governed project and is refused.
  let refreshOutcome = null
  if (dryRun.refresh && dryRun.refresh.governed) {
    refreshOutcome = await reconcileComputation(dryRun, {
      lane: 'small_apply',
      prepareProtectedSpecReopen: input.prepareProtectedSpecReopen,
    })
    assertNoUnfinishedExecution(dryRun.refresh.consult, projectWriteGuard)
    assertNoIncompletePage(dryRun.expansion)
    if (!dryRun.refresh.complete) {
      throw new StockPreparationTableActionError(409, 'TABLE_ACTION_DRY_RUN_NOT_APPLYABLE', 'current dry-run is not applyable', { reason: 'refresh_incomplete_computation', partial: false })
    }
    // Step 5 PR-8 (design §10.3 (2), §9.3): a token minted for a confirmed change plan applies only while THIS in-lease
    // recompute still authorizes that plan (else 409 STOCK_PREP_CHANGE_PLAN_STALE — its reconciliation above has just
    // invalidated it); before SUSPENDED / BINDING_STALE / TOKEN_MISMATCH, so the specific code answers.
    assertChangePlanCurrent(tokenRecord, refreshOutcome.changePlan)
    assertPullNotSuspended(dryRun, refreshOutcome)
    // A written change awaiting review refuses every write but the controlled update of a plan this recompute matches.
    assertNoReviewPending(dryRun.refresh.consult, refreshOutcome.changePlan)
    assertRefreshBindingCurrent(tokenRecord, refreshOutcome)
  } else {
    assertTokenCarriesNoRefreshBinding(tokenRecord)
    assertNoIncompletePage(dryRun.expansion)
  }
  if (tokenRecord.revision !== dryRun.revision) {
    throw new StockPreparationTableActionError(409, 'TABLE_ACTION_DRY_RUN_TOKEN_MISMATCH', 'dryRunToken does not match the current dry-run revision')
  }
  if (!dryRun.canApply) {
    throw new StockPreparationTableActionError(409, 'TABLE_ACTION_DRY_RUN_NOT_APPLYABLE', 'current dry-run is not applyable')
  }
  // The yes to parts that were renamed in PLM (name, code, material, version), and to old rows of a part with several
  // lines that nobody can pair with today's lines. Only here, behind the token check: the same source and the same sheet
  // as shown. Any other held row, and a renamed part of a governed project, keeps the held plan.
  if (saysYesToIdentityUpdates(input, heldIdentityChangesOf(dryRun.plan))) {
    dryRun.plan = dryRun.planWithIdentityUpdates()
  }
  if (dryRun.plan.counts[DECISIONS.MANUAL_CONFIRM] > 0 && input.acceptManualConfirmHold !== true) {
    throw new StockPreparationTableActionError(409, 'TABLE_ACTION_MANUAL_CONFIRM_REQUIRED', 'manual-confirm rows require acceptManualConfirmHold=true')
  }
  const duplicateResolution = dryRun.plan.summary && dryRun.plan.summary.duplicateExpandedKeyResolution
  if (duplicateResolution && Number(duplicateResolution.resolvedGroupCount || 0) > 0 && input.acceptDuplicateResolution !== true) {
    throw new StockPreparationTableActionError(409, 'TABLE_ACTION_DUPLICATE_RESOLUTION_REVIEW_REQUIRED', 'resolved duplicate groups require acceptDuplicateResolution=true')
  }
  // FOS-4b-3-prod P2: post-plan production bound — clean (add/update) rows must be within maxCleanRows.
  // No-op on the sandbox path (mode!=='production'); rejects before any write on the production path.
  const cleanRowCount = (dryRun.plan.counts[DECISIONS.ADD] || 0) + (dryRun.plan.counts[DECISIONS.UPDATE] || 0)
  assertProductionCleanRowsWithinBound(applyGate, cleanRowCount)
  dryRun.assertPlanFits(dryRun.plan)
  const governedApply = Boolean(dryRun.refresh && dryRun.refresh.governed)
  const intentExpectedRecords = governedApply ? expectedRecordsOf(dryRun) : null
  // A confirmation may predate opt-in. A governed project can also receive
  // direct updates after its pilot marker is cleared. Check every planned
  // quantity and specification against the in-lease rows before starting any execution.
  const archivedQuantityUpdate = !selectedSandbox && governedApply && action.projectTarget?.status === 'active'
    && dryRun.plan.decisions.some(d => d.decision === DECISIONS.UPDATE && Object.hasOwn(d.patch, 'totalQuantity'))
    && await input.hasSelectedArchive(parameters.projectNo)
  if (governedApply && (selectedSandbox || archivedQuantityUpdate)) {
    const quantities = groupByKey(dryRun.existingRows).keyed
    const expanded = groupByKey(dryRun.expansion.rows).keyed
    for (const decision of dryRun.plan.decisions) {
      if (decision.decision !== DECISIONS.UPDATE) continue
      const prior = intentExpectedRecords.get(decision.idempotencyKey)
      if (Object.hasOwn(decision.patch, 'totalQuantity')) {
        assertSelectedQuantityNotReduced(prior?.row.totalQuantity, decision.patch.totalQuantity, decision.idempotencyKey, quantities, expanded)
      }
      if (selectedSandbox) assertSelectedSpecificationUpdate(prior, decision.patch)
    }
  }
  // 批次标识 BI-1b (design §6.1, P-1): the ONE evaluation of this execution — after every refusal above, BEFORE the
  // execution is begun (a pull-batch refusal — 409 INSTALL_IN_PROGRESS, 503 STORE_FAILED — never leaves a governed
  // execution behind). Switch off => null: zero ledger IO, byte-identical writer call and answer.
  const pullBatchRun = await pullBatchLanes.prepareSmallApplyPullBatch({ lane: pullBatchLane, dryRun, action, parameters, runId: input.projectWriteRunId, canonicalRows: pullBatchCanonicalRows, writeFence: projectWriteGuard, logger: input.logger })
  // C4 apply: the writer already maps every payload key through the operator-configured
  // target.fieldIdMap, so the scoped API must NOT translate a second time (#4160). PR-3a (TD-30, R-11):
  // built BEFORE the execution is begun, so a throw here leaves no `running` row behind.
  const scopedRecordsApi = await createTargetScopedRecordsApi(input.recordsApi, action.target, { fieldIdTranslation: 'pre_mapped' })
  const refreshScope = governedApply ? dryRun.refresh.consult.scope : null
  const storeScope = refreshScope ? { tenantId: refreshScope.tenantId, sheetId: refreshScope.sheetId, projectNo: refreshScope.projectNo } : null
  // Batch-refresh step 6a-1 (S6-1, design §3.2; R-91): the values-free INTENT JOURNAL of this execution, from THIS
  // in-lease recompute (O-10: the plan the writer receives, the versions it fences on, the writer's own pack-aware band)
  // — never the token or a preview. Governed only: a not-governed apply begins no execution and journals nothing (C09).
  const executionPlanDigest = governedApply ? planDigestOf(dryRun.plan) : null
  const executionIntent = governedApply
    ? buildExecutionIntent({
      plan: dryRun.plan,
      planDigest: executionPlanDigest,
      // The SAME versions the writer fences on (expectedRecordsOf is a pure function of this dryRun; the writer call below
      // computes its own copy, so EV-10's one-writer-call pin stays exact).
      expectedRecords: intentExpectedRecords,
      template: action.template,
      installedFieldProperties: dryRun.refresh.installedFieldProperties,
    })
    : null
  // PR-3a (O-13; design §4.2 / §9.3): THE EXECUTION LEDGER — governed only (TD-4), begun BEFORE the first
  // write, bound to the lease grant (its lease id only through the host fence), the token, the plan digest and
  // the refresh binding the apply just verified. A begin failure refuses before any write (partial: false).
  // Step 6a-1: ONE transaction with the journal; 批次标识's unprefixed source digest rides along only when this run
  // stamps (R-65; the switch off => no pull-batch run => no key at all).
  const sourceContentDigest = stockPreparationSourceContentDigest(dryRun.sourceContentRevision)
  const externalSystemId = action.source.externalSystemId
  const reviewRules = governedApply && process.env.QIAN_STOCK_REVIEW_TARGETS
    ? bomReviewRules(process.env.QIAN_STOCK_REVIEW_TARGETS, storeScope, externalSystemId, sourceContentDigest)
    : []
  if (captureSelectedOriginal && governedApply) {
    reviewRules.push(...sandboxOriginalReceiptRules({ rules: reviewRules, dryRun, externalSystemId, sourceContentDigest }))
  }
  const execution = governedApply
    ? await dryRun.refresh.handle.store.beginExecution({
      ...storeScope,
      lane: 'small_apply',
      ...(reviewRules.length ? { prepareBomReviewReceipts: true } : {}),
      guard: {
        leaseRunId: input.projectWriteRunId,
        leaseId: projectWriteGuard.hostWriteFence().leaseId,
        fencingEpoch: projectWriteGuard.fencingEpoch,
        generation: projectWriteGuard.generation,
        generationToken: projectWriteGuard.generationToken,
      },
      tokenRevision: tokenRecord.revision,
      planDigest: executionPlanDigest,
      plannedCounts: dryRun.plan.counts,
      refreshBinding: refreshOutcome.binding,
      startedBy: input.startedBy,
      intent: executionIntent,
      ...(pullBatchRun && pullBatchRun.evaluation.ready && typeof pullBatchRun.sourceDigest === 'string' ? { pullBatchSourceDigest: pullBatchRun.sourceDigest } : {}),
    })
    : null
  // From the moment the execution exists, every way out finishes it (P3-X3): a throw — the writer's or anything
  // before its first write — finishes it `failed` (best effort; a failed finish leaves it `running`, which
  // derives 失败待恢复 after the release) and rethrows the original error.
  let applyResult
  try {
    // The route's note that this project is being written: stored before the first row, or nothing is written. A governed
    // project has its execution for that.
    if (!governedApply && typeof input.onBeforeRowsChange === 'function' && dryRun.plan.decisions.some(decisionChangesRow)) {
      await input.onBeforeRowsChange()
    }
    applyResult = await applyStockPreparationPlan({
      permission: input.permission,
      plan: dryRun.plan,
      target: action.target,
      template: action.template,
      // Same projection the plan was built from, so the writer's human wall rejects the
      // pack's `ext_` human columns BY NAME rather than by their absence from the template. A governed plan
      // was built with the STRICT band (TD-22), so the writer gets that one.
      installedFieldProperties: governedApply ? dryRun.refresh.installedFieldProperties : input.installedFieldProperties,
      recordsApi: scopedRecordsApi,
      // I1: one holder CAS (lease + epoch + seq + generation) immediately before every host write, and the
      // same lease + generation re-checked by the host inside every record write transaction (P1-a).
      writeFence: projectWriteGuard,
      writeFenceRequired: true,
      // PR-3a (design §7.2 (b)): the verdict of THIS computation's consult; the writer refuses without it.
      governance: dryRun.governance,
      // PR-8 (register R-63 ①): every UPDATE / INACTIVE carries the version of the row THIS in-lease recompute
      // planned against; a conflict re-reads once (human-only move => one retry; a plugin-written column moved =>
      // the run stops 409 STOCK_PREP_CHANGE_PLAN_STALE). Governed or not.
      expectedRecords: expectedRecordsOf(dryRun),
      ...(selectedSandbox && governedApply ? { protectCompletedSpecifications: true } : {}),
      // 批次标识 BI-1b (design §3.4): the create leg's side input — built AFTER the execution exists (critic M9), so the
      // lazy allocation links the exec_ id. Absent => byte-identical writer call.
      ...(pullBatchRun && pullBatchRun.evaluation.ready ? { pullBatchStamp: pullBatchRun.stampFor(execution) } : {}),
    })
  } catch (error) {
    if (pullBatchRun) await pullBatchRun.finishFailed()
    if (execution) {
      await finishExecutionFailedBestEffort(dryRun.refresh.handle, { ...storeScope, executionId: execution.id }, error, input.logger)
    }
    throw error
  }
  // 批次标识 BI-1b (design §3.6): the link is finished by value (best effort, never the answer), before the execution
  // finish and the abort rethrow below.
  if (pullBatchRun) await pullBatchRun.finish(applyResult)
  // PR-3a (TD-9, design §9.2): close the execution inside the lease with the mapped status; a zero-write run of
  // a plan with nothing pending settles itself in the same statement. A finish that fails is never a success:
  // a typed error whose `partial` says whether a host write was attempted (P3-X4).
  if (execution) {
    const attemptedWrites = countAttemptedHostWrites(applyResult)
    const settlement = selfSettlementFor({ dryRun, outcome: refreshOutcome, applyResult, guard: projectWriteGuard, template: action.template })
    try {
      const receipts = bomReviewReceipts({
        rules: reviewRules, dryRun, applyResult,
        recordRef: row => row[EXISTING_ROW_RECORD_REF],
      })
      await dryRun.refresh.handle.store.finishExecution({
        ...(receipts ? { bomReviewReceipts: receipts } : {}),
        ...storeScope,
        executionId: execution.id,
        status: executionFinishStatus(applyResult),
        written: Number(applyResult.written || 0),
        attemptedWrites,
        counts: applyResult.counts,
        ...(applyResult.status === 'aborted' && applyResult.abort && typeof applyResult.abort.code === 'string' ? { abortCode: applyResult.abort.code } : {}),
        errorCodes: summarizeApplyResultForEvidence(applyResult).errorCodes,
        ...(settlement ? { settlement } : {}),
      })
    } catch (error) {
      throw executionFinishFailedError(error, { attemptedWrites, written: Number(applyResult.written || 0) })
    }
  }
  // The fence stopped the run (lease lost / plan superseded / lock store failed): an ERROR, carrying
  // the partial counts and the decision index it stopped at — never a plausible `partial` success.
  if (applyResult.status === 'aborted') throw projectWriteAbortError(applyResult)
  // 人工补充行 B1 (ADR §5.3): the run finished (its execution, if governed, is closed above), so the in-lease
  // recompute's reminder is the latest — persisted best effort, after every write and never instead of the answer.
  await persistManualRowsReminder(input, dryRun, 'apply', action)
  return {
    action: publicActionMetadata(action),
    status: applyResult.status,
    permission: applyResult.permission,
    dryRunRevision: dryRun.revision,
    // #6475 round 2: the content this write read. The route answers only its digest
    // (`stockPreparationSourceContentDigest`) and strips this key from the response.
    sourceContentRevision: dryRun.sourceContentRevision,
    apply: summarizeApplyResultForEvidence(applyResult),
    // 批次标识 BI-1b (design §6.1 step 6): beside apply, never inside evidence; while the switch is on only.
    ...(pullBatchRun ? { pullBatch: pullBatchRun.answer(applyResult) } : {}),
    // 人工补充行 B1 (ADR §5.1): the in-lease recompute's stanza (counts + record handles), absent without a prefix row.
    ...(dryRun.manualSupplement ? { manualSupplement: cloneJson(dryRun.manualSupplement) } : {}),
    evidence: {
      actionId: action.actionId,
      projectNoPresent: Boolean(parameters.projectNo),
      dryRunRevision: dryRun.revision,
      dryRun: evidenceForDryRun({
        action,
        parameters,
        expansion: dryRun.expansion,
        plan: dryRun.plan,
        revision: dryRun.revision,
        canApply: dryRun.canApply,
        conflictPolicyReview: dryRun.conflictPolicyReview,
        extFieldMapping: dryRun.extFieldMapping,
      }),
      apply: summarizeApplyResultForEvidence(applyResult),
      ...(b2aTrialRegistration ? { b2aTrialRegistration } : {}),
      // R-06's values-free half: one digest, three integers and two booleans — no column name, no
      // object name. Conditional for the same reason as the stanza above: a dormant deployment adds
      // no key, so its evidence stays byte-identical to what it produced before R-06 existed.
      ...(dryRun.b2aSchemaContract ? { b2aSchemaContract: b2aSchemaContractEvidence(dryRun.b2aSchemaContract) } : {}),
    },
  }
}

// ── batch-refresh step 6a-2 (S6-2; register R-91): the recovery verify-and-close ─────────────────────────────────────

const RECOVERY_OPERATIONS = Object.freeze(['verify', 'close', 'inspect', 'close_unverified'])

function recoveryError(status, code, message, details = {}) {
  return new StockPreparationRefreshStoreError(status, code, message, { ...details, partial: false })
}

/**
 * THE RECOVERY of one unfinished governed execution (design §3.5-§3.8; G4 「恢复入口」). Called by the route INSIDE the
 * `recovery_verify` lease it holds (`projectWriteGuard`), never with a token, and it performs NO record write.
 *   verify            read -> in-lease recompute -> classify -> the values-free report + ONE audited page of the pending list
 *   close             the same, then (refusals: UNPROVABLE / STALE) the store's close transaction inside guard.withHostWrite
 *                     (the heartbeat skips while it holds the lock row — rebaseline (d), N6)
 *   inspect           close-unverified's read: the SHEET only (no source read — the escape works when the source cannot be
 *                     read), a best-effort classification and its `inspectDigest`
 *   close_unverified  the runbook close: `verified_result = unknown`, no settlement, every write record of a bound plan to
 *                     review (P5 / P9), 批次标识's link finished with the sheet-only count, the batch kept open
 * 批次标识 (rebaseline (a), (b)): readBatchLink / batchWithin only when the lane is ON and has a ledger; the close hands the
 * execution's UNPREFIXED source digest. The guard's holder assert (`holderWithin`, reason recovery_close) and the audit
 * hooks are the route's. Allowed while 批次标识's sheet install is in progress (N-INSTALLING): the recovery never touches
 * the `_sheet` row and classifies band-blind.
 */
async function recoverStockPreparationExecution(input = {}) {
  const operation = input.operation
  if (!RECOVERY_OPERATIONS.includes(operation)) throw recoveryError(500, REFRESH_STORE_ERROR_CODES.INPUT_INVALID, 'the recovery operation is not one of verify / close / inspect / close_unverified', { field: 'operation' })
  const action = assertStockPreparationTargetReady(input.action)
  const parameters = normalizeActionParameters(input.parameters)
  const pullBatchLane = pullBatchLanes.normalizePullBatchLaneInput(input.pullBatch)
  const guard = requireProjectWriteGuard(input.projectWriteGuard)
  assertProjectWriteGuardScope(guard, action)
  if (typeof guard.withHostWrite !== 'function' || typeof guard.hostWriteFence !== 'function') {
    throw new StockPreparationProjectWriteLockError(501, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'the recovery needs the sheet write guard\'s host-write bracket; nothing is closed without it')
  }
  const handle = input.refreshGovernance
  const store = handle && handle.store
  if (!store || typeof store.readExecutionForRecovery !== 'function' || typeof store.closeExecution !== 'function') {
    throw recoveryError(501, REFRESH_STORE_ERROR_CODES.STORE_UNAVAILABLE, 'the refresh store on this deployment cannot recover an execution', { reason: 'recovery_store' })
  }
  const executionId = optionalString(input.executionId)
  if (!executionId) throw recoveryError(404, REFRESH_STORE_ERROR_CODES.EXECUTION_NOT_FOUND, 'this project has no such execution')
  const tenantId = optionalString(input.tenantId)
  if (!tenantId) throw recoveryError(500, REFRESH_STORE_ERROR_CODES.INPUT_INVALID, 'the recovery needs the proven tenant', { field: 'tenantId' })
  const scope = { tenantId, sheetId: action.target.sheetId, projectNo: parameters.projectNo }
  const runbook = operation === 'inspect' || operation === 'close_unverified'

  // a. THE READ (one snapshot), in scope and unfinished — decided again under the close's locks.
  const read = await store.readExecutionForRecovery({ ...scope, executionId })
  if (!read) throw recoveryError(404, REFRESH_STORE_ERROR_CODES.EXECUTION_NOT_FOUND, 'this project has no such execution')
  if (!UNFINISHED_EXECUTION_STATUSES.includes(read.execution.status)) {
    throw recoveryError(409, REFRESH_STORE_ERROR_CODES.EXECUTION_NOT_UNFINISHED, 'this execution is not unfinished; there is nothing to recover', { reason: read.execution.status === 'verified_closed' ? 'verified_closed' : 'execution_finished' })
  }
  const bandOn = Boolean(pullBatchLane && pullBatchLane.enabled === true && pullBatchLane.store && typeof pullBatchLane.store.readBatchLink === 'function')
  const link = bandOn ? await pullBatchLane.store.readBatchLink({ ...scope, refreshExecutionId: executionId }) : null

  // b. THE RECOMPUTE under the lease (verify / close): the same read the apply makes, its consult and the band strip —
  // never reconciled (no computation lane is recorded). close-unverified reads the SHEET only.
  let dryRun = null
  let rows
  if (!runbook) {
    const b2aSourceObjects = stockPreparationB2aSourceObjects({ registry: input.b2aTrialRegistry, action, resolvedSourceObjects: input.b2aSourceObjects })
    const b2aTrialRegistration = await assertB2aTrialForStockPreparationRead({
      registry: input.b2aTrialRegistry,
      store: input.b2aClaimStore,
      operationClaim: input.b2aOperationClaim,
      tenantId,
      action,
      parameters,
      runId: input.b2aRunId,
      purpose: B2A_PURPOSE_STOCK_PREPARATION_TABLE_ACTION,
      now: input.now,
      sourceObjects: b2aSourceObjects,
    })
    const tableScopeReview = input.policyStore ? await loadTableScopeConflictPolicies({ action, policyStore: input.policyStore }) : null
    dryRun = await computeDryRun({
      action,
      parameters,
      sourceAdapter: input.sourceAdapter,
      recordsApi: input.recordsApi,
      plannedAt: input.plannedAt,
      runId: input.runId,
      runOnlyReview: normalizeRunOnlyConflictPolicyReview(undefined),
      tableScopeReview,
      installedFieldProperties: input.installedFieldProperties,
      targetFieldExistence: input.targetFieldExistence,
      extFieldMapping: input.extFieldMapping,
      confirmationDecisionResolver: input.confirmationDecisionResolver,
      b2aTrialRegistration,
      b2aClaimStore: input.b2aClaimStore,
      b2aSourceObjects,
      b2aNow: input.now,
      refreshGovernance: input.refreshGovernance,
      // 批次标识 (BI §3.4, RS-2): the reader strip (always) and, while the switch is on, the band probe fold.
      pullBatchLane,
    })
    if (!dryRun.refresh || dryRun.refresh.governed !== true) {
      throw recoveryError(500, REFRESH_STORE_ERROR_CODES.INPUT_INVALID, 'an execution exists, so the project must be governed; the recompute says otherwise', { reason: 'recovery_recompute_not_governed' })
    }
    if (dryRun.refresh.complete !== true) {
      throw recoveryError(409, REFRESH_STORE_ERROR_CODES.RECOVERY_RECOMPUTE_INCOMPLETE, 'the source could not be read completely under the recovery lease; nothing was closed — retry once the source reads cleanly')
    }
    rows = dryRun.existingRows
  } else {
    if (typeof input.readSheetRows !== 'function') throw recoveryError(500, REFRESH_STORE_ERROR_CODES.INPUT_INVALID, 'close-unverified needs the route\'s sheet read', { field: 'readSheetRows' })
    rows = await input.readSheetRows()
  }

  // c-e. CLASSIFY over the lease's own read, the consistency rule, the plan-bound mapping, 批次标识's sheet count.
  const assessment = executionRecovery.assessExecutionRecovery({ read, rows, plan: dryRun ? dryRun.plan : null, link, template: action.template })
  const intentDigest = read.execution.intentDigest
  const transparentShape = read.changePlanBound !== true

  if (runbook) {
    const inspectDigest = executionRecovery.inspectDigestOf({ executionId, intentDigest, assessment })
    if (operation === 'inspect') {
      const report = executionRecovery.recoveryReportOf({ read, assessment, plan: null, bandOn, link, settlesIfClosedNow: false, digestKey: 'inspectDigest', digest: inspectDigest })
      if (typeof input.auditVerifyRead !== 'function') throw recoveryError(500, REFRESH_STORE_ERROR_CODES.INPUT_INVALID, 'the inspect read is audited', { field: 'auditVerifyRead' })
      await input.auditVerifyRead({ operation: 'execution_inspect_read', pageIndex: 0, entryCount: 0, pendingTotal: assessment.pendingTotal, intended: assessment.counts.intended })
      return Object.freeze({ operation, report })
    }
    if (input.inspectDigest !== inspectDigest) throw recoveryError(409, REFRESH_STORE_ERROR_CODES.RECOVERY_STALE, 'the sheet changed since it was inspected; inspect again')
    if (!input.acknowledge || input.acknowledge.resultUnknown !== true) throw recoveryError(500, REFRESH_STORE_ERROR_CODES.INPUT_INVALID, 'close-unverified acknowledges resultUnknown', { field: 'acknowledge' })
    // P5 / P9: EVERY write record of the bound plan goes to review (fail-safe); the store takes them all for `unknown`.
    const closed = await guard.withHostWrite(() => store.closeExecution({
      ...scope,
      executionId,
      mode: 'runbook',
      classification: {
        result: 'unknown',
        intentDigest,
        counts: assessment.counts,
        landedRecordIds: [],
        landedAddCount: assessment.landedAddCount,
        verifiedCreatedRows: assessment.verifiedCreatedRows,
      },
      lease: { leaseId: guard.hostWriteFence().leaseId, leaseRunId: input.projectWriteRunId, fencingEpoch: guard.fencingEpoch },
      closedBy: input.closedBy,
      runbookRef: input.runbookRef,
    }, {
      auditWithin: input.auditCloseWithin,
      holderWithin: input.holderWithin,
      batchWithin: bandOn && typeof pullBatchLane.store.batchWithin === 'function' ? (trx, args) => pullBatchLane.store.batchWithin(trx, args) : null,
    }))
    return Object.freeze({ operation, closed })
  }

  // f. The report and its digest; the settlement a close would carry (re-decided by the store under its lock).
  const verifyDigest = executionRecovery.verifyDigestOf({ executionId, intentDigest, assessment })
  const settlement = assessment.result === 'landed' || assessment.result === 'mixed' || (assessment.result === 'nothing_landed' && !transparentShape)
    ? recoverySettlementFor({ dryRun, guard, template: action.template })
    : null
  const report = executionRecovery.recoveryReportOf({ read, assessment, plan: dryRun.plan, bandOn, link, settlesIfClosedNow: assessment.refusalReasons.length === 0 && settlement !== null, digestKey: 'verifyDigest', digest: verifyDigest })

  // g. verify: the report + ONE page of the private pending list, audited FIRST (a refusing audit => no values).
  if (operation === 'verify') {
    const page = executionRecovery.pendingPageOf({ assessment, expansionRows: dryRun.expansion && dryRun.expansion.rows, existingRows: rows, cursor: input.pageCursor === undefined ? null : input.pageCursor })
    if (typeof input.auditVerifyRead !== 'function') throw recoveryError(500, REFRESH_STORE_ERROR_CODES.INPUT_INVALID, 'the verify page is audited', { field: 'auditVerifyRead' })
    await input.auditVerifyRead({ operation: 'execution_verify_read', pageIndex: page.pageIndex, entryCount: page.entries.length, pendingTotal: assessment.pendingTotal, intended: assessment.counts.intended })
    return Object.freeze({ operation, report, pending: page })
  }
  if (assessment.refusalReasons.length > 0) {
    throw recoveryError(409, REFRESH_STORE_ERROR_CODES.RECOVERY_UNPROVABLE, 'what landed cannot be proven from the sheet; the execution stays unfinished — follow the runbook', {
      reasons: assessment.refusalReasons.slice(),
      counts: { ...assessment.counts },
    })
  }
  if (input.verifyDigest !== verifyDigest) throw recoveryError(409, REFRESH_STORE_ERROR_CODES.RECOVERY_STALE, 'the sheet or the source changed since it was verified; verify again')
  const closed = await guard.withHostWrite(() => store.closeExecution({
    ...scope,
    executionId,
    mode: 'puller_verified',
    classification: {
      result: assessment.result,
      intentDigest,
      counts: assessment.counts,
      landedRecordIds: assessment.landedRecordIds,
      landedAddCount: assessment.landedAddCount,
      verifiedCreatedRows: assessment.verifiedCreatedRows,
    },
    lease: { leaseId: guard.hostWriteFence().leaseId, leaseRunId: input.projectWriteRunId, fencingEpoch: guard.fencingEpoch },
    closedBy: input.closedBy,
    ...(settlement ? { settlement } : {}),
  }, {
    auditWithin: input.auditCloseWithin,
    holderWithin: input.holderWithin,
    batchWithin: bandOn && typeof pullBatchLane.store.batchWithin === 'function' ? (trx, args) => pullBatchLane.store.batchWithin(trx, args) : null,
  }))
  return Object.freeze({ operation, closed })
}

// ── batch-refresh step 6d-2a (S6-6; register R-91): the doubled-sheet repair's source read ─────────────────────────

/**
 * THE SOURCE READ OF A SHEET REPAIR (step-6 design §6.6 「Recipes」: 「S's old root key is absent from the current
 * expansion (fresh admin dry-run in the lease)」). The same read every pull makes — the B2a authorization, the target
 * field probe, the governance consult, the source expansion, the project-scoped sheet read with the batch band stripped —
 * and NOTHING ELSE: no token, no reconciliation, no record write. Called by the repair route twice: for a preview
 * (no guard) and, for an execute, INSIDE the `sheet_repair` lease it holds (`projectWriteGuard`, scope-checked here).
 * Answers what the repair's preconditions are decided from:
 *   governed        the consult's verdict (a governed project is never repaired — RP-01)
 *   complete        the source was read completely (no global error, no row error, not truncated, found): only then
 *                   does a key's absence from `expansionKeys` prove anything
 *   rows            the project's existing rows (logical ids, the record ref on its Symbol, band cells stripped)
 *   expansionKeys   the idempotency keys of the current expansion
 * A deployment without the refresh governance wired is refused 501: "not governed" is never assumed.
 */
async function readStockPreparationSheetRepairSource(input = {}) {
  const action = assertStockPreparationTargetReady(input.action)
  const parameters = normalizeActionParameters(input.parameters)
  const pullBatchLane = pullBatchLanes.normalizePullBatchLaneInput(input.pullBatch)
  if (input.projectWriteGuard !== undefined && input.projectWriteGuard !== null) {
    assertProjectWriteGuardScope(requireProjectWriteGuard(input.projectWriteGuard), action)
  }
  if (input.refreshGovernance === undefined || input.refreshGovernance === null) {
    throw recoveryError(501, REFRESH_STORE_ERROR_CODES.STORE_UNAVAILABLE, 'the refresh governance is not wired on this deployment; a sheet repair never assumes a project is not governed', { reason: 'governance_handle' })
  }
  const tenantId = optionalString(input.tenantId)
  if (!tenantId) throw recoveryError(500, REFRESH_STORE_ERROR_CODES.INPUT_INVALID, 'the sheet repair needs the proven tenant', { field: 'tenantId' })
  const b2aSourceObjects = stockPreparationB2aSourceObjects({ registry: input.b2aTrialRegistry, action, resolvedSourceObjects: input.b2aSourceObjects })
  const b2aTrialRegistration = await assertB2aTrialForStockPreparationRead({
    registry: input.b2aTrialRegistry,
    store: input.b2aClaimStore,
    operationClaim: input.b2aOperationClaim,
    tenantId,
    action,
    parameters,
    runId: input.b2aRunId,
    purpose: B2A_PURPOSE_STOCK_PREPARATION_TABLE_ACTION,
    now: input.now,
    sourceObjects: b2aSourceObjects,
  })
  const tableScopeReview = input.policyStore ? await loadTableScopeConflictPolicies({ action, policyStore: input.policyStore }) : null
  const dryRun = await computeDryRun({
    action,
    parameters,
    sourceAdapter: input.sourceAdapter,
    recordsApi: input.recordsApi,
    plannedAt: input.plannedAt,
    runId: input.runId,
    runOnlyReview: normalizeRunOnlyConflictPolicyReview(undefined),
    tableScopeReview,
    installedFieldProperties: input.installedFieldProperties,
    targetFieldExistence: input.targetFieldExistence,
    extFieldMapping: input.extFieldMapping,
    b2aTrialRegistration,
    b2aClaimStore: input.b2aClaimStore,
    b2aSourceObjects,
    b2aNow: input.now,
    refreshGovernance: input.refreshGovernance,
    // 批次标识 (BI §3.4, RS-2): the reader strip (always) — a repair never reads or writes a band cell (ruling C7).
    pullBatchLane,
  })
  if (!dryRun.refresh) throw recoveryError(501, REFRESH_STORE_ERROR_CODES.STORE_UNAVAILABLE, 'the source read of the sheet repair carries no governance verdict; nothing was decided', { reason: 'governance_verdict' })
  const expansionRows = dryRun.expansion && Array.isArray(dryRun.expansion.rows) ? dryRun.expansion.rows : []
  const expansionKeys = new Set()
  for (const row of expansionRows) {
    if (isPlainObject(row) && typeof row.idempotencyKey === 'string' && row.idempotencyKey.trim() !== '') expansionKeys.add(row.idempotencyKey)
  }
  return Object.freeze({
    governed: dryRun.refresh.governed === true,
    complete: dryRun.refresh.complete === true,
    rows: dryRun.existingRows,
    expansionKeys,
  })
}

module.exports = {
  hasIssuedDryRunToken,
  DEFAULT_DRY_RUN_TOKEN_TTL_MS,
  GENERIC_TABLE_ACTION_KIND,
  LARGE_BOM_BACKGROUND_CAP_CEILINGS,
  LARGE_BOM_BACKGROUND_CAP_FIELDS,
  LARGE_BOM_BACKGROUND_CAP_MULTIPLIERS,
  PLM_STOCK_PREPARATION_ACTION_ID,
  TABLE_ACTION_KIND,
  StockPreparationTableActionError,
  applyStockPreparationAction,
  assertProductionCleanRowsWithinBound,
  assertStockPrepApplyAllowed,
  assertStockPrepApplySandboxAllowed,
  assertStockPreparationTargetReady,
  createStockPreparationTableActionRegistry,
  resolveStockPrepApplyProductionPolicy,
  resolveStockPrepApplySandboxPolicy,
  resolveTargetFieldIds,
  createTargetScopedRecordsApi,
  dryRunStockPreparationAction,
  checkStockPreparationProjectSource,
  PROJECT_SOURCE_CHECK_BUDGET_MS,
  observeSelectedDispatchFromArchive,
  largeBomBackgroundExpansionCaps,
  prepareStockPreparationConfirmationDecisions,
  prepareStockPreparationMvpSnapshot,
  STOCK_PREPARATION_MVP_SYNC_PARITY_MISMATCH_CODE,
  STOCK_PREPARATION_SOURCE_CONTENT_DIGEST_PATTERN,
  stockPreparationSourceContentDigest,
  normalizeActionParameters,
  normalizeStockPreparationActionConfig,
  publicActionMetadata,
  // Batch-refresh step 6a-2 (S6-2).
  RECOVERY_OPERATIONS,
  recoverStockPreparationExecution,
  // Batch-refresh step 6d-2a (S6-6).
  readStockPreparationSheetRepairSource,
  __internals: {
    // Step 6a-1 (XS-03): the best-effort failed finish and its pre-IO rule.
    finishExecutionFailedBestEffort,
    assertB2aTrialForStockPreparationRead,
    assertExtFieldMappingAgreesWithAction,
    assertTargetFieldMapCompleteness,
    assertTargetFieldsExist,
    buildArchiveRevision,
    buildRevision,
    buildSourceContentRevision,
    // 批次标识 BI-1b: the canonical row order of the pull-batch digest (the large lane hashes with it too).
    canonicalHashOrder,
    expandedRowHashIdentity,
    pullBatchCanonicalRows,
    confirmationDecisionEvidence,
    hasHardApplyBlockingRowErrors,
    mergeTableScopeConflictPolicyReviews,
    normalizeActionLargeBomCaps,
    normalizeActionReadConcurrency,
    actionReadConcurrency,
    consumeDryRunToken,
    requireConsumableTokenStore,
    WRITE_BINDING_KEYS,
    assertProjectWriteGuardScope,
    expectedRecordsOf,
    normalizeWriteBinding,
    projectWriteAbortError,
    requireProjectWriteGuard,
    createDryRunToken,
    hashJson,
    normalizeActionExtensionFieldIds,
    plmSystemFieldIds,
    addRecordsOfPlan,
    manualPrefixKindOf,
    readExistingStockPreparationRows,
    readSelectedProjectRows,
    assertTargetSheetHoldsNoForeignActiveRows,
    stockPreparationRowIsActive,
    stableStringify,
    targetFieldMapHasExplicitBindings,
    unmapRecordFields,
  },
}
