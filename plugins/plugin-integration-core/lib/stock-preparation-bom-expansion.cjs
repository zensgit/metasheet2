'use strict'

// #2253 C2: projectNo -> PLM BOM dry-run expansion helper.
// Runtime-safe but write-free: reads only through a data-source:sql-readonly-style
// source adapter using object + equality filters, expands the BOM app-side, and
// returns normalized logical stock-preparation rows. No route, UI, MetaSheet
// write, external DB write, raw SQL, stored procedure, or K3 path.

const { scrubSecretStringValue } = require('./payload-redaction.cjs')
const { MAX_READ_LIMIT } = require('./contracts.cjs')
const { createBomSqlBatch } = require('./stock-preparation-bom-sql-batch.cjs')
const { storableQuantity, toDecimal, multiplyDecimals, decimalText } = require('./stock-preparation-quantity.cjs')
const {
  applyExtFieldMapping,
  isNormalizedExtFieldMapping,
} = require('./stock-preparation-ext-field-mapping.cjs')
// Batch-refresh step 2b. Held as a namespace (not destructured) so the capture seam stays the
// module's own export — see `openDemandEvidenceCapture`.
const demandEvidenceCapture = require('./stock-preparation-demand-evidence.cjs')

const readWithStat = Symbol('readWithStat')
const DEFAULT_PAGE_LIMIT = 1000
const DEFAULT_MAX_PAGES = 100
const DEFAULT_MAX_DEPTH = 20
const DEFAULT_MAX_ROWS = 10000
const LARGE_BOM_BOUNDED_ERROR_TYPES = Object.freeze([
  'max_rows_exceeded',
  'read_page_limit_exceeded',
  'read_count_exceeded',
  'read_time_limit_exceeded',
])
// A BROKEN CURSOR (HG v1.2 §9.1(3), "cursor 断裂"), which is NOT a scale bound.
//
// `readAll`'s page loop stops when the adapter reports `done` or offers no `nextCursor`. A page that
// says `done: false` and then supplies NOWHERE TO CONTINUE FROM is neither: the source stated the
// batch was unfinished and then declined to say how to finish it. Before this constant the loop
// simply broke out of the loop and returned what it had — a SILENTLY TRUNCATED batch that reached
// the planner as a complete one, with `canApply: true`.
//
// It is deliberately NOT in `LARGE_BOM_BOUNDED_ERROR_TYPES`: those four mean "this BOM is too big
// for the interactive path, take the background job", and routing a broken cursor there would tell
// an operator to retry a read that will truncate again. It is a failed read, and it says so.
const READ_CURSOR_BROKEN_ERROR_TYPE = 'read_cursor_broken'
const READ_PAGE_INCOMPLETE_ERROR_TYPE = 'read_page_incomplete'
const INCOMPLETE_READ_ERROR_TYPES = Object.freeze([
  ...LARGE_BOM_BOUNDED_ERROR_TYPES,
  READ_CURSOR_BROKEN_ERROR_TYPE,
  READ_PAGE_INCOMPLETE_ERROR_TYPE,
])
// A READ THAT ANSWERED SOMETHING ELSE (R67 ③ fix rounds 1–2). Every read this module issues is an
// equality read, and a source that applied — or did not say it skipped — its filter must not return a
// row the filter excludes. Such a row is a transport cross-wire (one read handed another read's
// answer), not data, and believing it is how a swapped part answer turned into a quiet
// `missing_component` hold with an apply token. So it is a FAILED READ with its own closed code:
// global error, status `failed`, `canApply: false`, at every read width including 1 and on the
// pre-R67 path too. A source that DECLARES it did not filter (`filtersApplied: false`) is not refused:
// its answer is filtered locally by the same comparison instead (see `readPages`).
//
// Deliberately NOT a member of `INCOMPLETE_READ_ERROR_TYPES`: that list is the B2a seam's roster of
// classified bounds (b2a-trial-registry.cjs), and an armed read that hits this already refuses there
// as an unclassified global error (`C6_FULL_BATCH_INCOMPLETE`), fail-closed, with no roster change.
const READ_ROW_MISMATCH_ERROR_TYPE = 'read_row_mismatch'
const STRUCTURED_READ_ERROR_TYPES = Object.freeze([
  ...INCOMPLETE_READ_ERROR_TYPES,
  READ_ROW_MISMATCH_ERROR_TYPE,
])

// ---------------------------------------------------------------------------
// PROJECT-SUBTREE ROOT DISCOVERY — the OPTIONAL second root segment.
//
// The shipped plan reaches a project's top-level components through the ORDER MODULE
// (pathExAttr -> pathInfo -> orderHead -> orderDetail). A deployment whose projects carry their
// assemblies on the FOLDER TREE instead — BOM heads hanging off a project's directory nodes — has no
// order line to enter through, and the expansion returns zero rows and calls it a success.
//
// `readPlan.projectSubtree` is that second entry, and it is OPTIONAL AND ABSENT BY DEFAULT: the
// shipped `PLM_STOCK_PREPARATION_BOM_READ_PLAN` does not carry the block, so "off" is STRUCTURAL —
// the normalizer emits no key, the expander's second segment is one `if` that never runs, and the
// summary grows no counter. Nothing about the order path changes, in either state.
//
// THE THREE THINGS THAT MAKE IT SAFE (each has a test that fails if it is removed):
//
//   1. THE THREE READS THAT DECIDE WHICH PROJECT'S DATA THIS IS are re-filtered CLIENT-SIDE with
//      `matchesByField`: the pathExAttr ENTRY read (whose rows seed both root segments), the
//      pathInfo CHILD-NODE read, and the bomHead FIND-ROOTS read. `readAll` RECORDS `filtersApplied`
//      and never ENFORCES it, and `bridge:legacy-sql-readonly` may legally answer
//      `filtersApplied: false` (i.e. the whole table). Without the second filter one BFS step would
//      take every folder node in the catalog for a child of this project — and then read other
//      projects' BOM heads under this project's authorization. `visited` and `maxSubtreeDepth` do
//      not help there: the breach happens on the first read, at depth 1, on nodes seen once each.
//
//      The two reads `expandChildren` issues per row (bomHead by part+version, bomDetail by bom id)
//      are the ORDER path's own reads — both root segments call the same function. They used to be
//      believed as returned; since R67 ③ (fix round 2) EVERY read's rows are held to that read's own
//      equality filter in the page loop (`readPages`): a source that DECLARED it did not filter has
//      its answer filtered locally, any other source must match or the read fails
//      (`read_row_mismatch`). So an unfiltered source can no longer hand those two reads another
//      part's heads either; the project-subtree suite's G-04 now pins the whole expansion.
//   2. DE-DUPLICATION COVERS EVERY EXPANDED COMPONENT, not just roots. `makeIdempotencyKey` eats
//      {projectNo, componentSourceId, parentSourceId, path}; a part that is already an order root's
//      CHILD and is then re-rooted by the subtree produces a DIFFERENT key, so the conflict planner
//      cannot group them and the whole sub-assembly lands twice with two different totals. So the
//      registry holds every componentSourceId this run has expanded, roots and children alike, and a
//      subtree root that is already in it is skipped and counted. For multiple remaining candidates
//      we also resolve descendants before emitting any folder root. Two BOM heads on one `part_id` (a
//      measured customer shape) collapse to ONE root for the same reason.
//   3. THE READ BUDGET REALLY EXISTS. `maxReadCount`/`maxElapsedMs` are OPTIONAL on the expansion
//      and unset on the measured deployment, and `maxPages` counts pages WITHIN one `readAll`, not
//      reads overall — so "the subtree reuses the existing budget" would have been a budget of
//      nothing. Enabling the block therefore REQUIRES the plan to carry `maxReadCount`, and the
//      three structural bounds below are hard CEILINGS the normalizer refuses to exceed rather than
//      advisory defaults.
//
// Overruns, cycles and unexpanded skipped roots are GLOBAL errors, never rowErrors: the conflict planner's
// `missingFromPlmPolicy` is pinned to `mark_inactive`, so a HALF-DISCOVERED root set that "succeeds"
// would mark the missing half of last pull's rows invalid. A global error means status `failed` and
// `canApply: false`, which is the only safe posture for a truncated traversal.
// ---------------------------------------------------------------------------
const SUBTREE_CYCLE_DETECTED_ERROR_TYPE = 'subtree_cycle_detected'
const SUBTREE_NODE_LIMIT_EXCEEDED_ERROR_TYPE = 'subtree_node_limit_exceeded'
const SUBTREE_ROOT_LIMIT_EXCEEDED_ERROR_TYPE = 'subtree_root_limit_exceeded'
const SUBTREE_ROOT_NOT_EXPANDED_ERROR_TYPE = 'subtree_root_not_expanded'
// Deliberately NOT part of `LARGE_BOM_BOUNDED_ERROR_TYPES`, for the same reason
// `READ_CURSOR_BROKEN_ERROR_TYPE` is not: those four mean "this BOM is too big for the interactive
// path, take the background job". A folder traversal that hit its own structural ceiling will hit
// the identical ceiling on the retry, so routing it there tells an operator to re-run a read that
// cannot end differently.
const PROJECT_SUBTREE_ERROR_TYPES = Object.freeze([
  SUBTREE_CYCLE_DETECTED_ERROR_TYPE,
  SUBTREE_NODE_LIMIT_EXCEEDED_ERROR_TYPE,
  SUBTREE_ROOT_LIMIT_EXCEEDED_ERROR_TYPE,
  SUBTREE_ROOT_NOT_EXPANDED_ERROR_TYPE,
])

// Structural bounds on the folder traversal. `DEFAULT_*` is what an enabling plan gets when it says
// nothing; `MAX_*` is a CEILING the normalizer refuses to exceed, so a deployment cannot configure
// `maxSubtreeNodes: 100000` and call it a bound. `maxSubtreeDepth` counts FOLDER levels and has
// nothing to do with `maxDepth`, which counts BOM levels.
const DEFAULT_MAX_SUBTREE_DEPTH = 1
const MAX_SUBTREE_DEPTH_CEILING = 4
const DEFAULT_MAX_SUBTREE_NODES = 200
const MAX_SUBTREE_NODES_CEILING = 2000
const DEFAULT_MAX_SUBTREE_ROOTS = 200
const MAX_SUBTREE_ROOTS_CEILING = 500
const PROJECT_SUBTREE_LIMITS = Object.freeze({
  DEFAULT_MAX_SUBTREE_DEPTH,
  MAX_SUBTREE_DEPTH_CEILING,
  DEFAULT_MAX_SUBTREE_NODES,
  MAX_SUBTREE_NODES_CEILING,
  DEFAULT_MAX_SUBTREE_ROOTS,
  MAX_SUBTREE_ROOTS_CEILING,
})
// The quantity a subtree root carries. A folder-discovered root has NO order line, so there is no
// measured quantity to read — and `parseQuantity`'s hold-not-zero rule refuses an absent one rather
// than letting it become a real 0 that multiplies down. 1 is the declared neutral multiplier, and
// the summary counts how many roots took it (`rootQuantitySource.subtreeDefault`) against how many
// came from an order line, so "these rows carry a defaulted quantity" is visible in evidence instead
// of being indistinguishable from a measured 1.
const SUBTREE_ROOT_DEFAULT_QUANTITY = 1
const STOCK_PREPARATION_BOM_SOURCE_KINDS = Object.freeze([
  'data-source:sql-readonly',
  'bridge:legacy-sql-readonly',
])

// W3a — THE ONE VALUE-BEARING SIDE CHANNEL THIS MODULE PRODUCES, and the cap on it.
//
// A `missing_component` rowError says "a part the BOM points at is not in the part library". That
// blocks the WHOLE project (one such rowError makes the plan invalid, and apply refuses without an
// explicit manual-confirm hold), so an operator cannot act on it without knowing WHICH part numbers
// to create. The part number is a real customer value, and the rowError payload is emphatically NOT
// where it may travel: `expansion.rowErrors` is hashed whole into the dry-run revision
// (stock-preparation-table-actions.cjs buildRevision) and feeds the anonymous-hold identity and the
// confirmation ledger. Adding a key there would move every stored revision, supersede every pending
// hold on a project that has a missing component, and put a part number in the ledger.
//
// So the detail travels BESIDE the rowErrors, in its own top-level array, and `rowErrors` keeps the
// exact `{type, field, depth}` shape it has always had. `expansion.missingComponents` is projected
// by NOTHING that hashes, stores or evidences — it is read only by `summarizeMissingComponents`
// below, for the dry-run response's opt-in `missingComponents` key (gated operate ∧ proven tenant).
//
// THE CAP IS ON DISTINCT PART NUMBERS, NOT ON PROBES, and that distinction is the whole guard.
//
// A 10k-row BOM against an empty part library must not accumulate 10k detail objects on a read whose
// contract is that it is bounded — hence a cap. But an earlier cut capped the number of PROBES, and
// that was a correctness bug, not merely a smaller list: a BOM with 199 positions wanting part A and
// then 300 positions wanting part B produced `[A:199, B:1]`, and one more A position made B vanish
// from the list entirely. The operator would then create every part the list named, re-run, and find
// the project still held — by a part the list had silently dropped. Worse, the ordering ("create the
// most-blocking part first") inverted in exactly the case it exists for.
//
// So the collector is KEYED BY PART NUMBER: at most 200 distinct part numbers carry detail, and a
// part number already retained keeps accumulating its occurrence and parent counts however many
// times it is probed. `missingComponentDistinctCount` counts EVERY distinct part number — including
// the ones past the cap that carry no detail — so the summary's `distinctCount` is a true total and
// `truncated` can say honestly that the list is not the whole set.
const MISSING_COMPONENT_DETAIL_LIMIT = 200

// D-C — THE CAP ON `rowErrors`, and why the overflow is a HASHED FACT rather than a silent drop.
//
// `rowErrors` had no bound at all. One bad project — an empty part library, a BOM whose quantity
// column is prose, a mapping whose coercion refuses every cell — produces one entry per BOM
// POSITION, so a 40k-position project produced 40k entries. That array is not a local: it is
// returned in the dry-run response, hashed WHOLE into the dry-run revision
// (stock-preparation-table-actions.cjs `buildRevision`), and handed to the conflict planner, which
// emits one `manualConfirm` decision — with its own anonymous-hold identity — per entry. So the
// unbounded array became an unbounded response, an unbounded plan and an unbounded ledger.
//
// THE CAP IS ON RETAINED ENTRIES, NOT ON THE COUNTS. Past the limit the sample stops GROWING while
// `addRowError` keeps counting (X5 below decides WHICH N entries the sample then holds — the cap
// itself is unchanged), so `rowErrorsTotal` and the per-type totals in `rowErrorTypeCounts` are TRUE
// TOTALS and `summary.errorTypes` still names a type whose every occurrence was dropped. An
// operator reading a truncated expansion learns the real size of the problem; what they lose is the
// per-position enumeration of a project that was never actionable position-by-position anyway.
//
// BYTE-IDENTITY BELOW THE CAP IS THE OTHER HALF OF THE CONTRACT. The three summary keys and the
// revision's projection of them are mounted CONDITIONALLY, exactly like `subtree`: a project with
// 4999 rowErrors gets the same array, the same summary key set, the same evidence and the same
// revision hash it got before this change. Only a project that actually overflowed moves — and it
// must move, because otherwise two different overflowing projects sharing their first 5000 entries
// would hash the same and one's dry-run token would apply the other's plan.
//
// The ceiling exists so `rowErrorLimit` in a deploy config cannot un-bound the array by writing a
// big number: configuration may lower the cap or raise it within reach of the ceiling, never past.
const ROW_ERROR_LIMIT = 5000
const ROW_ERROR_LIMIT_CEILING = 20000

// X5 — WHICH entries survive the cap. "The first N that arrived" was not an answer.
//
// D-C bounded the array; X4 (#5674) took the truncated SAMPLE out of the dry-run revision hash and
// left only the overflow facts, so two reads retaining the same N entries in a different ORDER stop
// being two revisions. Measured afterwards (rowErrorLimit=1, one batch read in two source orders),
// a 409 survived both: the retained subset was still "whichever positions the source handed back
// first", so the two dry-runs kept entries of DIFFERENT TYPES. The conflict planner emits one
// manual_confirm decision per RETAINED entry, so `plan.summary.conflictTypes` came out as
// [add_missing, invalid_quantity] one way and [add_missing, missing_component] the other. Those are
// genuinely different plans; no hash recipe may paper over them, and none should. The selection
// itself had to stop depending on arrival order.
//
// SO THE RETAINED SET IS THE N SMALLEST BY ROW IDENTITY, not the first N seen — a classic bounded
// top-N (`createRowErrorCollector`): fill to N, then compare each later entry against the LARGEST
// retained one and swap when the newcomer sorts below it. The surviving set is therefore a property
// of the SET of rowErrors the batch produced, not of the order it produced them in, and the memory
// bound D-C exists for is untouched: at most N entries are ever held (see the collector's header).
//
// THE KEY IS ROW IDENTITY, THEN THE ENTRY'S OWN CONTENT: `type`, then `path`, then
// `idempotencyKey`, then `componentCode`, with `stableRowErrorContent` breaking ties. No timestamp,
// no counter, no arrival index — any of those would re-introduce the production order under a
// different name and this whole guard would be decoration.
//
// SCOPE OF THAT SENTENCE, BECAUSE THREE QUARTERS OF THE TUPLE IS EMPTY TODAY. Of the four identity
// fields only `type` is ever populated: every `addRowError` call site in this module emits
// `{type, field, depth}` (some with `relation`), and the ext-mapping branch adds
// `{type, target, sourceColumn, expectedType, depth}` — not one payload carries `path`,
// `idempotencyKey` or `componentCode`. So on production data the identity half degenerates to the
// type token and THE CONTENT TIEBREAKER IS THE HALF THAT DOES THE WORK: it is what separates two
// `invalid_quantity` entries differing only in `depth`, and dropping it would hand the cap back to
// arrival order for every same-type collision. The other three fields stay declared because a
// rowError carrying a row identity is a planned shape (the expanded ROW already has both
// `idempotencyKey` and `path`) and because X4's `rowHashIdentityToken` reads the same token types.
// `testTheSampleIsOrderBlindWhenTwoDefectsShareAType` pins the working half on a real expansion and
// pins the key set of the `invalid_quantity` payload ONLY; `missing_component` is pinned by its own
// `{type, field, depth} and nothing else` case; `ambiguous_component` and the ext-mapping payloads
// carry no key-set pin today, so a `path` added THERE would not turn any test red — re-read this
// paragraph before adding one. (The resemblance to X4 is in the TOKEN helper, not in
// the key: `canonicalHashOrder` orders rowErrors with an identity of `() => ''`, content alone.)
//
// ASYMMETRY, DELIBERATE AND NARROW: an expansion that did NOT overflow still reports its rowErrors
// in TRAVERSAL order — but NOT, as an earlier draft of this comment claimed, because sorting them
// would move every under-cap deployment's revision. It would not. `stock-preparation-table-actions`
// hashes the untruncated array through `canonicalHashOrder(expansion.rowErrors, () => '')`, which
// re-sorts it by content first, so the array's order is ALREADY invisible to the revision (measured
// on an 11-entry under-cap expansion: sorting changes the array's bytes and leaves the revision
// hash identical). The two reasons that do hold: (1) `expansion.rowErrors` is what an operator
// READS out of the dry-run response, and under the cap its order is the order the expander MET the
// defects — a real diagnostic sequence, and the only place it survives; (2) under the cap the
// retained set IS the whole set, so no selection is happening and no two reads can differ — sorting
// would buy no determinism at all, while renumbering the positional `index` that
// `stock-preparation-expansion-snapshot-mapper.cjs` hands `stampMissingChildLine`. Past the cap the
// sorted sample DOES renumber that index (deterministically), and the stamped lines' pathKeys move
// with it — that is the accepted price of determinism, not a contradiction of (2). The determinism
// this constant is about is only in question once something was dropped.
const ROW_ERROR_IDENTITY_FIELDS = Object.freeze(['type', 'path', 'idempotencyKey', 'componentCode'])

const FORBIDDEN_PLAN_KEYS = Object.freeze([
  'sql',
  'rawSql',
  'query',
  'where',
  'join',
  'joins',
  'cte',
  'recursiveCte',
  'storedProcedure',
  'vendorApi',
  'rows',
  'records',
  'data',
  'values',
  'payload',
])

class StockPreparationBomExpansionError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'StockPreparationBomExpansionError'
    this.details = details
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isBlank(value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
}

function trimString(value) {
  return typeof value === 'string' ? value.trim() : value
}

function toKey(value) {
  if (isBlank(value)) return null
  return String(trimString(value))
}

function isSecretShaped(value) {
  return typeof value === 'string' && scrubSecretStringValue(value) !== value
}

function assertNoForbiddenPlanKeys(value, path = 'readPlan') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoForbiddenPlanKeys(item, `${path}[${index}]`))
    return
  }
  if (!isPlainObject(value)) return
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PLAN_KEYS.includes(key)) {
      throw new StockPreparationBomExpansionError(`${path} must not carry ${key}`, { field: `${path}.${key}` })
    }
    assertNoForbiddenPlanKeys(value[key], `${path}.${key}`)
  }
}

function requiredObject(input, field) {
  if (!isPlainObject(input)) {
    throw new StockPreparationBomExpansionError(`${field} must be an object`, { field })
  }
  return input
}

function optionalObject(input, field) {
  if (input === undefined || input === null) return {}
  return requiredObject(input, field)
}

function requiredString(input, field, { fieldName = false, identifier = true } = {}) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new StockPreparationBomExpansionError(`${field} is required`, { field })
  }
  const value = input.trim()
  if (isSecretShaped(value)) {
    throw new StockPreparationBomExpansionError(`${field} must not be secret-shaped`, { field })
  }
  if (identifier) {
    const pattern = fieldName ? /^[A-Za-z_][A-Za-z0-9_]*$/ : /^[A-Za-z_][A-Za-z0-9_.]*$/
    if (!pattern.test(value)) {
      throw new StockPreparationBomExpansionError(`${field} must be a safe identifier`, { field, value })
    }
  }
  return value
}

function optionalString(input, field, opts = {}) {
  if (input === undefined || input === null || input === '') return undefined
  return requiredString(input, field, opts)
}

function positiveInteger(input, field, defaultValue) {
  if (input === undefined || input === null || input === '') return defaultValue
  const value = Number(input)
  if (!Number.isInteger(value) || value <= 0) {
    throw new StockPreparationBomExpansionError(`${field} must be a positive integer`, { field, value: input })
  }
  return value
}

function optionalPositiveInteger(input, field) {
  if (input === undefined || input === null || input === '') return undefined
  return positiveInteger(input, field, undefined)
}

// A positive integer with a CEILING the configuration cannot argue with. `positiveInteger` alone
// accepts any integer, which is how "recommended maximum 4" ends up as a comment while a plan
// carries 100000. Over the ceiling is a refusal at normalization time, before a single read.
//
// It is also stricter about the TYPE than `positiveInteger`, which coerces with `Number()` and so
// accepts `true` (-> 1) and `[3]` (-> 3). These three values are read budgets: the difference
// between "the operator wrote 3" and "the operator wrote something that happens to coerce to 3" is
// exactly the difference this module refuses to paper over elsewhere. The plan arrives as JSON, so
// a real number is always expressible and nothing legitimate is lost.
function ceilingBoundedPositiveInteger(input, field, defaultValue, ceiling) {
  if (input !== undefined && input !== null && input !== '' && !Number.isInteger(input)) {
    throw new StockPreparationBomExpansionError(`${field} must be a positive integer`, { field, value: input })
  }
  const value = positiveInteger(input, field, defaultValue)
  if (value > ceiling) {
    throw new StockPreparationBomExpansionError(`${field} must not exceed ${ceiling}`, {
      field,
      value,
      ceiling,
    })
  }
  return value
}

// Same no-coercion rule as `ceilingBoundedPositiveInteger`, for a value that has no ceiling but is
// just as load-bearing: `readPlan.maxReadCount` is the budget `projectSubtree` is REFUSED without.
// A key the normalizer insists on should not then accept `true` (-> 1) or `['200']` (-> 200) as if
// someone had chosen it. Absent stays absent — this is only about what a PRESENT value may be.
function strictOptionalPositiveInteger(input, field) {
  if (input === undefined || input === null || input === '') return undefined
  if (!Number.isInteger(input)) {
    throw new StockPreparationBomExpansionError(`${field} must be a positive integer`, { field, value: input })
  }
  return positiveInteger(input, field, undefined)
}

function optionalBoolean(input, field, defaultValue) {
  if (input === undefined || input === null || input === '') return defaultValue
  if (typeof input !== 'boolean') {
    throw new StockPreparationBomExpansionError(`${field} must be a boolean`, { field, value: input })
  }
  return input
}

function nonNegativeInteger(input, field, defaultValue) {
  if (input === undefined || input === null || input === '') return defaultValue
  const value = Number(input)
  if (!Number.isInteger(value) || value < 0) {
    throw new StockPreparationBomExpansionError(`${field} must be a non-negative integer`, { field, value: input })
  }
  return value
}

function normalizeObjectFields(input, field, requiredFields, optionalFields = []) {
  const value = requiredObject(input, field)
  const out = {}
  for (const key of requiredFields) {
    out[key] = requiredString(value[key], `${field}.${key}`, { fieldName: key !== 'object' })
  }
  for (const key of optionalFields) {
    const normalized = optionalString(value[key], `${field}.${key}`, { fieldName: key !== 'object' })
    if (normalized !== undefined) out[key] = normalized
  }
  return out
}

const PLM_STOCK_PREPARATION_BOM_READ_PLAN = Object.freeze({
  id: 'plm.stock-preparation.bom-read.dn-pdm.v1',
  sourceKind: 'data-source:sql-readonly',
  matchField: 'FileCode',
  pathExAttr: {
    object: 'DN_PDM_PathExAttrInfo',
    matchField: 'FileCode',
    pathIdField: 'Parent_OBJ_ID',
  },
  pathInfo: {
    object: 'DN_PDM_PathInfo',
    idField: 'OBJ_ID',
  },
  orderHead: {
    object: 'DN_PDM_OrderHeadInfo',
    idField: 'OBJ_ID',
    pathIdField: 'path_id',
  },
  orderDetail: {
    object: 'DN_PDM_OrderDetailInfo',
    orderIdField: 'order_id',
    componentIdField: 'part_id',
    quantityField: 'quantity',
    sortField: 'sort_id',
  },
  part: {
    object: 'DN_PDM_PartLibraryInfo',
    idField: 'OBJ_ID',
    codeField: 'IdentityNo',
    nameField: 'IdentityName',
    materialField: 'Material',
    versionField: 'SysVer',
    // specField / createTimeField are DECLARED-BUT-UNDEFAULTED on purpose.
    // designUnitField is likewise optional and must name the unit of the BOM quantity.
    //
    // 规格 and the material creation time are NOT part of this family's core part roles
    // (source-vendor-presets/dn-pdm-family.preset.json coreTables.part.roles declares exactly
    // rowId/id/code/name/material/version). Where they live is a PER-DEPLOYMENT reading: on the
    // measured customer catalog they surface as native view columns (`Specification`, `Createtime`
    // on DN_PartLibrary_View — docs/development/takeover-beiliao-20260821/onsite-connection-test-
    // runbook-20260901.md §0/§4), while on a stock DN_PDM catalog 规格 is a dictionary-assigned
    // `partExAttr` slot (preset semanticExpectations `part-spec`). Pinning either here would encode
    // ONE customer's dictionary row — the same refusal the preset applies to bomDetail quantity.
    //
    // Neither source column is guessed. Without specField the row can still derive its spec from
    // the declared name, and sibling deduplication keeps using the original unsplit name.
  },
  bomHead: {
    object: 'DN_PDM_BomHeadInfo',
    parentPartField: 'part_id',
    bomIdField: 'bom_id',
    versionField: 'SysVer',
    activeField: 'bom_able',
  },
  bomDetail: {
    object: 'DN_PDM_BomDetailsInfo',
    bomParentField: 'bom_pid',
    componentIdField: 'part_id',
    quantityField: 'Bom_ExAttr1',
    sortField: 'sort_id',
  },
})

function normalizeStockPreparationBomReadPlan(input = PLM_STOCK_PREPARATION_BOM_READ_PLAN) {
  const source = input || PLM_STOCK_PREPARATION_BOM_READ_PLAN
  assertNoForbiddenPlanKeys(source)
  const plan = requiredObject(source, 'readPlan')
  const sourceKind = requiredString(plan.sourceKind || 'data-source:sql-readonly', 'readPlan.sourceKind', { identifier: false })
  if (!STOCK_PREPARATION_BOM_SOURCE_KINDS.includes(sourceKind)) {
    throw new StockPreparationBomExpansionError('readPlan.sourceKind must be data-source:sql-readonly or bridge:legacy-sql-readonly', {
      field: 'readPlan.sourceKind',
      value: sourceKind,
    })
  }
  const out = {
    id: optionalString(plan.id, 'readPlan.id', { identifier: false }) || PLM_STOCK_PREPARATION_BOM_READ_PLAN.id,
    sourceKind,
    matchField: requiredString(plan.matchField || 'FileCode', 'readPlan.matchField', { fieldName: true }),
    pathExAttr: normalizeObjectFields(plan.pathExAttr, 'readPlan.pathExAttr', ['object', 'matchField', 'pathIdField']),
    pathInfo: normalizeObjectFields(plan.pathInfo, 'readPlan.pathInfo', ['object', 'idField']),
    orderHead: normalizeObjectFields(plan.orderHead, 'readPlan.orderHead', ['object', 'idField', 'pathIdField']),
    orderDetail: normalizeObjectFields(plan.orderDetail, 'readPlan.orderDetail', ['object', 'orderIdField', 'componentIdField', 'quantityField'], ['sortField']),
    part: normalizeObjectFields(plan.part, 'readPlan.part', ['object', 'idField'], ['codeField', 'nameField', 'materialField', 'versionField', 'specField',
      'createTimeField', 'designUnitField']),
    bomHead: normalizeObjectFields(plan.bomHead, 'readPlan.bomHead', ['object', 'parentPartField', 'bomIdField'], ['versionField', 'activeField']),
    bomDetail: normalizeObjectFields(plan.bomDetail, 'readPlan.bomDetail', ['object', 'bomParentField', 'componentIdField', 'quantityField'],
      ['sortField', 'relationshipIdField', 'relationshipConfigField', 'designUnitField']),
  }
  for (const role of ['part', 'bomDetail']) {
    const { designUnitField, object: _object, ...roleFields } = out[role]
    if (designUnitField && Object.values(roleFields).some(field => field.toLowerCase() === designUnitField.toLowerCase())) {
      throw new StockPreparationBomExpansionError('the BOM quantity unit requires its own source column', { field: `readPlan.${role}.designUnitField` })
    }
  }
  const detail = out.bomDetail
  if (detail.relationshipIdField || detail.relationshipConfigField) {
    const fields = [detail.relationshipIdField, detail.relationshipConfigField,
      detail.componentIdField, detail.bomParentField, detail.quantityField, detail.sortField].filter(Boolean)
    if (!detail.relationshipIdField || !detail.relationshipConfigField || new Set(fields.map(field => field.toLowerCase())).size !== fields.length) {
      throw new StockPreparationBomExpansionError('BOM relationship identity requires two distinct dedicated source columns', { field: 'readPlan.bomDetail' })
    }
  }
  // The DECLARED 备料 batch rule. The expansion itself never reads this — batch identity is minted
  // upstream of it (stock-preparation-batch-identity.cjs) — but the read plan is the deployment's
  // one configuration surface, so the declaration must SURVIVE normalization instead of being
  // silently dropped here. Absent stays absent; a present value is carried through verbatim and
  // validated by the minting module, which refuses an unknown mode rather than defaulting on a typo.
  if (isPlainObject(plan.batchIdentity)) {
    const mode = optionalString(plan.batchIdentity.mode, 'readPlan.batchIdentity.mode', { identifier: false })
    if (mode !== undefined) out.batchIdentity = { mode }
  }
  // The plan-level READ BUDGET. Optional, and ABSENT STAYS ABSENT — an existing plan normalizes to
  // the same object it always did. It exists because `maxReadCount` was reachable only as a
  // per-invocation input that the measured deployment never set, which made "the subtree reuses the
  // existing budget" a statement about a budget of nothing (see the projectSubtree banner).
  const planMaxReadCount = strictOptionalPositiveInteger(plan.maxReadCount, 'readPlan.maxReadCount')
  if (planMaxReadCount !== undefined) out.maxReadCount = planMaxReadCount

  // THE OPTIONAL PROJECT-SUBTREE BLOCK. Absent (the shipped default) => NO KEY AT ALL, so every
  // consumer of a normalized plan sees byte-for-byte what it saw before this feature existed.
  // `assertNoForbiddenPlanKeys` above already walked the raw block, so sql/where/join inside it are
  // refused exactly as they are anywhere else in the plan.
  if (plan.projectSubtree !== undefined && plan.projectSubtree !== null) {
    const block = requiredObject(plan.projectSubtree, 'readPlan.projectSubtree')
    out.projectSubtree = {
      // The folder tree's self-reference: PathInfo rows point at their parent node. Read with
      // `{ [parentIdField]: nodeId }` and then RE-FILTERED client-side, because a source may answer
      // a filtered read with the whole table.
      pathInfo: normalizeObjectFields(block.pathInfo, 'readPlan.projectSubtree.pathInfo', ['parentIdField']),
      // The BOM head's folder-node column: which directory node a head hangs off. Same re-filter.
      bomHead: normalizeObjectFields(block.bomHead, 'readPlan.projectSubtree.bomHead', ['pathIdField']),
      maxSubtreeDepth: ceilingBoundedPositiveInteger(
        block.maxSubtreeDepth, 'readPlan.projectSubtree.maxSubtreeDepth',
        DEFAULT_MAX_SUBTREE_DEPTH, MAX_SUBTREE_DEPTH_CEILING,
      ),
      maxSubtreeNodes: ceilingBoundedPositiveInteger(
        block.maxSubtreeNodes, 'readPlan.projectSubtree.maxSubtreeNodes',
        DEFAULT_MAX_SUBTREE_NODES, MAX_SUBTREE_NODES_CEILING,
      ),
      maxSubtreeRoots: ceilingBoundedPositiveInteger(
        block.maxSubtreeRoots, 'readPlan.projectSubtree.maxSubtreeRoots',
        DEFAULT_MAX_SUBTREE_ROOTS, MAX_SUBTREE_ROOTS_CEILING,
      ),
      // The project node itself is queried for heads too. One extra read, and on the measured
      // catalog the difference between "the project's own heads" and "no roots at all".
      includeSelf: optionalBoolean(block.includeSelf, 'readPlan.projectSubtree.includeSelf', true),
    }
    // MANDATORY READ BUDGET (see (3) in the projectSubtree banner). Refused HERE rather than
    // defaulted, because a default read ceiling picked by this module would be a number nobody
    // measured, and the deployments that need the subtree are exactly the ones whose read
    // amplification has to be a deliberate, reviewed figure.
    if (out.maxReadCount === undefined) {
      throw new StockPreparationBomExpansionError(
        'readPlan.maxReadCount is required when readPlan.projectSubtree is enabled',
        { field: 'readPlan.maxReadCount', reason: 'PROJECT_SUBTREE_REQUIRES_READ_BUDGET' },
      )
    }
  }
  if (out.matchField !== out.pathExAttr.matchField) {
    throw new StockPreparationBomExpansionError('readPlan.matchField must match readPlan.pathExAttr.matchField', {
      field: 'readPlan.matchField',
    })
  }
  return out
}

function requireSourceAdapter(adapter) {
  if (!adapter || typeof adapter.read !== 'function') {
    throw new StockPreparationBomExpansionError('C2 BOM expansion requires a source adapter with read()', {
      field: 'sourceAdapter',
    })
  }
  return adapter
}

function normalizeFilters(filters) {
  const out = {}
  for (const [key, value] of Object.entries(filters || {})) {
    const normalizedKey = requiredString(key, `filters.${key}`, { fieldName: true })
    if (value === undefined || value === null || value === '') continue
    if (!['string', 'number', 'boolean'].includes(typeof value)) {
      throw new StockPreparationBomExpansionError('filters support equality primitives only', {
        field: `filters.${normalizedKey}`,
      })
    }
    out[normalizedKey] = value
  }
  if (Object.keys(out).length === 0) {
    throw new StockPreparationBomExpansionError('read filters must not be empty', { field: 'filters' })
  }
  return out
}

function isLargeBomBoundedErrorType(type) {
  return LARGE_BOM_BOUNDED_ERROR_TYPES.includes(type)
}

// Recognizes every INCOMPLETE-READ type, not only the four scale bounds, so a broken cursor keeps
// its structural code instead of collapsing into `read_failed` with a driver message. What counts as
// "large BOM, use the background job" is still decided by `isLargeBomBoundedExpansion`, which asks
// the narrower `isLargeBomBoundedErrorType` — so this widening does not reroute a single expansion.
function isReadLimitError(error) {
  return Boolean(
    error &&
    error.name === 'StockPreparationBomExpansionError' &&
    error.details &&
    STRUCTURED_READ_ERROR_TYPES.includes(error.details.code),
  )
}

// A numeric-looking string in canonical form ('0010' -> '10', '10.0' -> '10', '+3' -> '3', '-0' ->
// '0'), or null. Exact — a string rewrite, not `Number()` — so two long numeric ids that differ past
// 2^53 still differ.
const NUMERIC_TEXT = /^([+-]?)(\d+)(?:\.(\d+))?$/
function canonicalNumericText(text) {
  const match = NUMERIC_TEXT.exec(text)
  if (!match) return null
  const integer = match[2].replace(/^0+(?=\d)/, '')
  const fraction = (match[3] || '').replace(/0+$/, '')
  const negative = match[1] === '-' && !(integer === '0' && fraction === '')
  return `${negative ? '-' : ''}${integer}${fraction ? `.${fraction}` : ''}`
}

// One returned value against one filter value — "would SQL Server's `=` have matched these?", erring
// toward YES, because a false mismatch fails a legal pull while a false match only lets through what
// the serial walk always believed:
//   * `toKey` on both sides — trimmed strings (SQL Server ignores trailing blanks in `=`);
//   * CASE-INSENSITIVE — SQL Server's default collations are, so one id stored upper-case in one table
//     and lower-case in another is one id;
//   * NUMERIC when both sides look numeric — SQL Server converts a char column to the int it is
//     compared with, so an int `bom_id` 10 and a char `bom_pid` '0010' are one key.
// Deliberately NOT folded: full-width / half-width forms and any other Unicode normalisation — an
// accent- or width-insensitive collation can match what this calls a mismatch (the read then fails
// closed as `read_row_mismatch` rather than expanding on a guess). A cross-wire hands back a DIFFERENT
// id, which none of the above folds.
function sameFilterValue(rowValue, filterValue) {
  const left = toKey(rowValue)
  const right = toKey(filterValue)
  if (left === null || right === null) return false
  if (left.toLowerCase() === right.toLowerCase()) return true
  const leftNumber = canonicalNumericText(left)
  return leftNumber !== null && leftNumber === canonicalNumericText(right)
}

// The first of the read's filter columns `record` does not satisfy, or `undefined`. The columns are
// the read's own (normalized) filter keys — i.e. the read plan's configured, dictionary-resolved
// names, never a literal — read through `readField` like every other column.
function filterFieldViolatedBy(record, normalizedFilters) {
  for (const [field, value] of Object.entries(normalizedFilters)) {
    if (!sameFilterValue(readField(record, field), value)) return field
  }
  return undefined
}

function readLimitErrorDetails(error, fallbackObject) {
  if (!isReadLimitError(error)) return null
  const details = error.details || {}
  const { code, ...rest } = details
  return {
    type: code,
    ...(fallbackObject && !rest.object ? { object: fallbackObject } : {}),
    ...rest,
  }
}

function assertReadBudget(options, readStats, object) {
  if (options.maxReadCount !== undefined && readStats.length >= options.maxReadCount) {
    throw new StockPreparationBomExpansionError('PLM read exceeded maxReadCount', {
      code: 'read_count_exceeded',
      object,
      maxReadCount: options.maxReadCount,
    })
  }
  assertElapsedBudget(options, object)
}

function assertElapsedBudget(options, object) {
  if (options.maxElapsedMs !== undefined && options.now() - options.startedAtMs > options.maxElapsedMs) {
    throw new StockPreparationBomExpansionError('PLM read exceeded maxElapsedMs', {
      code: 'read_time_limit_exceeded',
      object,
      maxElapsedMs: options.maxElapsedMs,
    })
  }
}

async function readAll(adapter, object, filters, options, readStats) {
  const normalizedFilters = normalizeFilters(filters)
  return readPages(adapter, object, normalizedFilters, options, readStats, () => assertReadBudget(options, readStats, object))
}

// THE ONE PAGE LOOP. R67 ③ lifted it out of `readAll` unchanged, so the walk's own reads and the
// read-ahead's (`createPlmReadAheadEngine` below) page through the source with the SAME code — the
// same maxPages refusal, the same stat shape, the same broken-cursor rule — and cannot drift apart.
// The two differences are parameters: WHERE the per-page stats go (`readAll`: the walk's own
// `readStats`; a read-ahead: a private list it hands over at the claim) and WHAT runs before each
// page (`readAll`: `assertReadBudget` against the walk's count; a read-ahead: nothing — its pages
// are budget-checked when the walk claims them, in walk order, by the same `assertReadBudget`).
async function readPages(adapter, object, normalizedFilters, options, stats, beforePage) {
  const rows = []
  const cursors = new Set()
  let cursor
  for (let page = 0; ; page += 1) {
    if (page >= options.maxPages) {
      throw new StockPreparationBomExpansionError('PLM read exceeded maxPages', {
        code: 'read_page_limit_exceeded',
        object,
        maxPages: options.maxPages,
      })
    }
    beforePage()
    const input = { object, filters: normalizedFilters, limit: options.pageLimit }
    if (cursor) input.cursor = cursor
    const stat = {
      object,
      filterFields: Object.keys(normalizedFilters).sort(),
      cursor: cursor || null,
      status: 'attempted',
      filtersSent: true,
    }
    stats.push(stat)
    let result
    try {
      result = adapter[readWithStat] ? await adapter[readWithStat](input, stat) : await adapter.read(input)
      stat.status = 'ok'
    } catch (error) {
      stat.status = 'failed'
      stat.errorCode = safeErrorCode(error)
      throw error
    }
    if (isPlainObject(result) && isPlainObject(result.metadata)) {
      stat.source = typeof result.metadata.source === 'string' ? result.metadata.source : undefined
      stat.filtersApplied = result.metadata.filtersApplied
      if (Array.isArray(result.metadata.filterFields)) stat.filterFields = result.metadata.filterFields.slice().sort()
    }
    const records = isPlainObject(result) && Array.isArray(result.records) ? result.records : []
    stat.count = records.length
    // SQL honours the normalized read limit and gives a cursor on every full page. Bridge
    // clamps again and must report its applied limit. Count BEFORE local filtering or dedupe.
    const metadata = result?.metadata
    const bridge = options.sourceKind === 'bridge:legacy-sql-readonly' || stat.source === 'bridge:legacy-sql-readonly'
    const limit = metadata?.limit === undefined && !bridge ? Math.min(input.limit, MAX_READ_LIMIT) : metadata?.limit
    const next = result?.nextCursor
    const claimsMore = result?.done !== true && Boolean(next)
    const canContinue = claimsMore && typeof next === 'string' && next.trim() !== '' && !cursors.has(next)
    // A legacy done:true proves nothing at the bound. Only an explicit negative lookahead
    // can finish a full page without a continuation. A larger job cannot repair this read.
    const invalidBound = !Number.isInteger(limit) || limit < 1 || limit > input.limit || records.length > limit
    const provenEnd = metadata?.hasMore === false && result.done !== false
    const needsNextPage = metadata?.hasMore === true || (records.length === limit && !provenEnd)
    if (invalidBound || (needsNextPage && !canContinue)) {
      stat.status = 'failed'
      stat.errorCode = READ_PAGE_INCOMPLETE_ERROR_TYPE
      throw new StockPreparationBomExpansionError('Cannot confirm that all BOM rows were read', {
        code: READ_PAGE_INCOMPLETE_ERROR_TYPE,
        object,
        page,
      })
    }
    // ROW SELF-VALIDATION (see READ_ROW_MISMATCH_ERROR_TYPE), for EVERY read kind, by `sameFilterValue`:
    //   * the source DECLARED it did not apply the filter (`filtersApplied === false` — a legal
    //     whole-table answer; `bridge:legacy-sql-readonly` is the only adapter that says so): its
    //     answer is FILTERED LOCALLY. A whole-table answer stays legal, and a cross-wired answer no
    //     longer expands silently — what survives is exactly what a filtering source would have sent;
    //   * otherwise (`true`, or not stated — the shipped SQL adapter states nothing because its WHERE
    //     always applies) every row must satisfy the filter, or the read fails.
    // `stat.count` stays what the source returned, so the diagnostics still show the source's answer.
    for (const record of records) {
      if (!isPlainObject(record)) continue
      const field = filterFieldViolatedBy(record, normalizedFilters)
      if (field === undefined) {
        rows.push(record)
      } else if (stat.filtersApplied !== false) {
        throw new StockPreparationBomExpansionError('PLM read answered a row its own filter excludes', {
          code: READ_ROW_MISMATCH_ERROR_TYPE,
          object,
          field,
          page,
        })
      }
    }
    // The stricter source check also refuses an explicitly unfinished SHORT page.
    if (options.requireCompleteBatch === true && result?.done === false && !canContinue) {
      throw new StockPreparationBomExpansionError('PLM read stopped on a broken cursor', {
        code: READ_CURSOR_BROKEN_ERROR_TYPE,
        object,
        page,
      })
    }
    // A short page that repeats its cursor still claims more. Read on to the page bound, never call it complete.
    if (!claimsMore) break
    cursors.add(next)
    cursor = next
  }
  return rows
}

// ---------------------------------------------------------------------------
// R67 ③ — BOUNDED-CONCURRENCY READ-AHEAD FOR THE BOM WALK.
//
// THE MEASUREMENT (demo host, field team, values-free). The walk in `expandPlmProjectBom` issues one
// PLM read per step — the part, then its BOM head, then a detail list per active head — and awaits
// each before issuing the next, so one dry-run rides ONE pooled connection (80 s sampled: exactly one
// Established connection to the customer SQL Server; local PostgreSQL idle). Project A ≈ 1,414
// reads, B ≈ 460; at the customer PLM's ~15–130 ms per round trip A took 18–33 s on a good moment
// and > 120 s on a bad one — past the scheduled pull's timeout and nginx's 60 s.
//
// THE CHANGE IS A READ-AHEAD, NOT A NEW TRAVERSAL. The walk — every `if`, counter, dedupe set, cycle
// test, budget check, and the order in which it produces rows / rowErrors / readStats — is untouched
// and remains the ONLY thing that decides anything. What changes is where a read's answer comes
// from. When the walk learns reads it is about to make (a detail list names every child; a part row
// names its BOM head; a BOM head names its detail lists) it asks this engine to issue them now, at
// most `concurrency` at a time, and later CLAIMS each answer at exactly the point where it would have
// issued that read itself. Consequences, each pinned in
// __tests__/stock-preparation-bom-read-concurrency.test.cjs:
//
//   * SAME ANSWERS, SAME ORDER. A read-ahead keeps its per-page stats privately; the claim appends
//     them to the walk's `readStats` through the same `assertReadBudget`, i.e. in WALK order, not in
//     arrival order. For a source that answers one read the same way within one run (the property
//     the serial walk already relies on), rows, errors, rowErrors, missingComponents, the summary,
//     the evidence projection and the dry-run revision come out byte-identical to the serial walk —
//     on the abort paths too (cycle, maxRows, maxDepth, maxReadCount, a failed read), because the
//     walk that aborts is the same walk. The one thing outside that statement is `maxElapsedMs`,
//     which is a clock and was never deterministic.
//   * A CLAIM IS POSITIONAL AND CHECKED. The walk passes back the entry it was handed for this
//     position, and the entry is used only if its key (object + normalized filters) is exactly the
//     read the walk is about to issue. A read-ahead rule that drifted from the walk therefore costs a
//     wasted query and a direct read — never a different answer.
//   * CONCURRENCY 1 IS TODAY'S WALK: no limiter and no read-ahead, every read is the walk's own
//     `readAll`, through a wrapper that only counts (same reads, same order — pinned). An expansion
//     that is not handed `readConcurrency` at all (every caller that predates the knob, the large-BOM
//     background lane included) gets no engine whatsoever.
//   * THE COST, STATED. A read-ahead is wasted only when the walk stops early (a cycle, a cap, a
//     failed read) and never reaches reads that were already issued for it — real queries the serial
//     walk would not have made. They are BOUNDED: read-aheads are issued in the walk's own depth-first
//     order and never run more than READ_AHEAD_LEAD_PER_SLOT x `concurrency` queries ahead of what
//     the walk has consumed (single-page reads; a multi-page read finishes its pages) — so a run that
//     stops early, on `maxReadCount` included, issues at most that many queries more than the serial
//     walk would have; none starts once the walk has returned (it returns at its first global error);
//     queued read-aheads are dropped as the expansion returns and in-flight ones ask for no further
//     page. A run with no global error has nothing in flight by then; a run stopped early does not
//     wait for its in-flight read-aheads — they finish in the background and are discarded (see
//     `close`). And they are COUNTED:
//     `readPhase.queriesIssued` counts physical source requests, including catalog checks and
//     saturated re-reads. `summary.readCount` and the budget count logical pages consumed.
//     A shared query is unused only if none of its pages was claimed.
//   * Direct PostgreSQL lookups may share a parameterized IN on the first page of one object and
//     revision. All other sources and guarded wrappers retain one equality-filtered read per call.
//     The read-only gates, K3 boundary and connection pool are unchanged.
// ---------------------------------------------------------------------------
const DEFAULT_READ_CONCURRENCY = 4
const READ_CONCURRENCY_MIN = 1
const READ_CONCURRENCY_MAX = 8

// The knob's ONE normalizer: a number (or a numeric string — deploy JSON ships those) is floored and
// clamped into [1, 8]; anything else is "not set" and takes the default. A CLAMP, deliberately, where
// the budget caps around it refuse: this value changes how fast the walk reads, never what it reads
// or what is planned, so refusing it would take the whole action config down (422) over a typo in a
// performance setting.
function normalizeReadConcurrency(value, defaultValue = DEFAULT_READ_CONCURRENCY) {
  let numeric
  if (typeof value === 'number') numeric = value
  else if (typeof value === 'string' && value.trim() !== '') numeric = Number(value.trim())
  else return defaultValue
  if (!Number.isFinite(numeric)) return defaultValue
  return Math.min(READ_CONCURRENCY_MAX, Math.max(READ_CONCURRENCY_MIN, Math.floor(numeric)))
}

// The identity of ONE read: the object and its normalized equality filters, key-sorted.
// JSON.stringify keeps 1 and '1' apart, exactly as the source's equality would.
function readKeyOf(object, normalizedFilters) {
  return JSON.stringify([object, Object.keys(normalizedFilters).sort().map((field) => [field, normalizedFilters[field]])])
}

// Read-ahead POSITIONS: the walk's depth-first order as an integer path, compared lexicographically
// (a prefix sorts before its extensions — a node's own reads come before its children's). The
// read-ahead queue issues in this order, so what it reads early is what the walk will ask for NEXT,
// not whatever happened to be discovered first. Scheduling only: no answer depends on it.
function comparePositions(left, right) {
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1
  }
  return left.length - right.length
}

// How far the read-ahead may run in front of the walk: at most this many queries PER SLOT issued and
// not yet consumed by the walk (64 at the default width of 4). At the cap the read-ahead PAUSES —
// queued, not dropped; the walk's own reads still run — and resumes as the walk consumes. It is THE
// bound on what an early stop (a cycle, a cap, a failed read) can waste, whatever the shape of the
// BOM. 16 is measured, not guessed: on synthetic field-shaped BOMs of 150–1,200 reads (fan-out up to
// 40 at the root, depth 5) 8 per slot lost about 28% of the speed-up at width 4 (2.8x instead of
// 3.9x) and 16 matched an uncapped read-ahead exactly (__tests__/stock-preparation-bom-read-
// concurrency.test.cjs pins the cap; the PR records the measurement).
const READ_AHEAD_LEAD_PER_SLOT = 16

// A counting semaphore over LOGICAL reads (`active`); a logical read pages sequentially inside its
// slot, so at most `concurrency` adapter calls are ever in flight. Two lanes:
//   URGENT       FIFO. The walk's own reads, and read-aheads the walk is already waiting on. Always
//                served first, so the walk never queues behind work it may not need.
//   SPECULATIVE  a min-heap on (position, arrival). Served only while `mayStartSpeculative()`.
function createReadLimiter(concurrency, { mayStartSpeculative = () => true, sqlBatch } = {}) {
  const urgent = []
  const heap = []
  let active = 0
  let arrivals = 0
  const before = (left, right) => {
    const order = comparePositions(left.position, right.position)
    return order !== 0 ? order < 0 : left.arrival < right.arrival
  }
  const place = (task, index) => {
    heap[index] = task
    task.heapIndex = index
  }
  const siftUp = (index) => {
    let child = index
    while (child > 0) {
      const parent = (child - 1) >> 1
      if (!before(heap[child], heap[parent])) return
      const held = heap[parent]
      place(heap[child], parent)
      place(held, child)
      child = parent
    }
  }
  const siftDown = (index) => {
    let parent = index
    for (;;) {
      const left = parent * 2 + 1
      if (left >= heap.length) return
      const right = left + 1
      const first = right < heap.length && before(heap[right], heap[left]) ? right : left
      if (!before(heap[first], heap[parent])) return
      const held = heap[parent]
      place(heap[first], parent)
      place(held, first)
      parent = first
    }
  }
  const removeAt = (index) => {
    const task = heap[index]
    const last = heap.pop()
    if (index < heap.length) {
      place(last, index)
      siftDown(index)
      siftUp(index)
    }
    task.heapIndex = -1
    task.queue = null
    return task
  }
  const pump = () => {
    // Admit a small window of candidates per SQL slot. The inner limiter still uses
    // the configured connection width and the walk's lead cap still counts every page.
    while (active < (sqlBatch?.enabled ? 4 * concurrency : concurrency)) {
      let task
      if (urgent.length > 0) task = urgent.shift()
      else if (heap.length > 0 && mayStartSpeculative()) task = removeAt(0)
      else return
      task.queue = null
      active += 1
      const release = () => {
        active -= 1
        pump()
      }
      let running
      try {
        running = task.start()
      } catch {
        running = undefined
      }
      Promise.resolve(running).then(release, release)
    }
  }
  return {
    pump,
    submit(start, { urgent: isUrgent = false, position = [] } = {}) {
      const task = { start, position, arrival: arrivals, queue: null, heapIndex: -1 }
      arrivals += 1
      if (isUrgent) {
        task.queue = 'urgent'
        urgent.push(task)
      } else {
        task.queue = 'speculative'
        place(task, heap.length)
        siftUp(task.heapIndex)
      }
      pump()
      return task
    },
    promote(task) {
      if (!task || task.queue !== 'speculative') return
      removeAt(task.heapIndex)
      task.queue = 'urgent'
      urgent.push(task)
      pump()
    },
    remove(task) {
      if (!task || task.queue !== 'speculative') return false
      removeAt(task.heapIndex)
      return true
    },
    dropQueued() {
      const dropped = heap.splice(0, heap.length)
      for (const task of dropped) {
        task.queue = null
        task.heapIndex = -1
      }
      return dropped
    },
  }
}

/**
 * The engine behind one expansion's reads. `read(object, filters, entry)` is the walk's ONLY read
 * call; `prefetch(object, filters, position)` is the read-ahead's. See the banner above.
 *
 * An entry's outcome promise NEVER rejects — a failed read-ahead resolves `{ stats, error }` and the
 * error is re-thrown at the claim, where the walk would have met it — so a read-ahead the walk never
 * claims cannot surface as an unhandled rejection.
 */
function createPlmReadAheadEngine({ adapter, concurrency, options, readStats, plan }) {
  const sqlBatch = concurrency > 1 && plan?.sourceKind === 'data-source:sql-readonly'
    ? createBomSqlBatch({
      adapter, plan, concurrency, createReadLimiter, readField,
      refuseAfterClose, StockPreparationBomExpansionError,
    })
    : null
  const counters = { issued: 0, inFlight: 0, maxInFlight: 0 }
  // The lead cap counts logical pages, like the revision's readStats.
  // For grouped SQL reads the connection high-water mark comes from the physical limiter.
  const countingAdapter = {
    async read(input, stat) {
      counters.issued += 1
      counters.inFlight += 1
      if (counters.inFlight > counters.maxInFlight) counters.maxInFlight = counters.inFlight
      try {
        return sqlBatch ? await sqlBatch.read(input, stat) : await adapter.read(input)
      } finally {
        counters.inFlight -= 1
      }
    },
  }
  if (sqlBatch) countingAdapter[readWithStat] = countingAdapter.read
  // The lead: queries issued that the walk has not consumed. A walk read records its page stat BEFORE
  // it calls the source, so only read-aheads can ever make this positive.
  const leadCap = READ_AHEAD_LEAD_PER_SLOT * concurrency
  const limiter = concurrency > 1
    ? createReadLimiter(concurrency, { sqlBatch, mayStartSpeculative: () => counters.issued - readStats.length < leadCap })
    : null
  const entries = []
  let closed = false

  // Checked when a read-ahead is created and again when it would start. Only `closed`: the WASTE bound
  // is the lead cap above, for every way a walk can stop early. Deliberately NOT here:
  //   * "the walk recorded a global error" — every loop of the walk stops at its first global error and
  //     the walk returns straight into `close()` in the same microtask flow, which sets `closed`
  //     before any slot can free up, so such a test could never change which reads are issued;
  //   * `maxReadCount` / `maxElapsedMs` — the walk enforces both on its own reads exactly as before;
  //     past them a read-ahead can add at most the lead cap (64 queries at the default width) on top
  //     of a budget of thousands, which is what the lead cap already promises for any early stop.
  function speculationAllowed() {
    return !closed
  }

  // The walk's own read with no read-ahead behind it: `readAll` exactly as before, through the urgent
  // lane when there is a limiter, so the walk plus its read-aheads never exceed `concurrency`.
  function direct(object, filters) {
    if (!limiter) return readAll(countingAdapter, object, filters, options, readStats)
    return new Promise((resolve, reject) => {
      limiter.submit(() => readAll(countingAdapter, object, filters, options, readStats).then(resolve, reject), { urgent: true })
    })
  }

  function prefetch(object, filters, position) {
    if (!limiter || !speculationAllowed()) return null
    let normalizedFilters
    try {
      normalizedFilters = normalizeFilters(filters)
    } catch {
      // The walk's own read will throw the same refusal at the same point; nothing to issue early.
      return null
    }
    const entry = { key: readKeyOf(object, normalizedFilters), state: 'queued', claimed: false, task: null, outcome: null }
    let settle
    entry.outcome = new Promise((resolve) => { settle = resolve })
    entry.drop = () => {
      entry.state = 'dropped'
      settle({ dropped: true })
    }
    entry.task = limiter.submit(async () => {
      if (entry.claimed) {
        // The walk reached this read before it left the queue and is waiting on it: it is no longer
        // speculative, so it runs as the walk's OWN read — `readAll`, budget-checked page by page
        // against the walk's count, stats straight into `readStats` — exactly what a direct read does.
        entry.state = 'running_claimed'
        try {
          settle({ walkRead: true, rows: await readAll(countingAdapter, object, filters, options, readStats) })
        } catch (error) {
          settle({ walkRead: true, error })
        }
        return
      }
      if (!speculationAllowed()) {
        entry.state = 'skipped'
        settle({ skipped: true })
        return
      }
      entry.state = 'running'
      const stats = []
      try {
        // Before every page: once the expansion has returned, a multi-page read-ahead still in flight
        // does not ask for its next page — no NEW query reaches the source after the return.
        settle({ stats, rows: await readPages(countingAdapter, object, normalizedFilters, options, stats, refuseAfterClose) })
      } catch (error) {
        settle({ stats, error })
      }
    }, { position: Array.isArray(position) ? position : [] })
    entry.task.entry = entry
    entries.push(entry)
    return entry
  }

  async function read(object, filters, entry) {
    if (!entry || !limiter) return direct(object, filters)
    // The walk's own validation first, so a refusal lands where `readAll` would have thrown it.
    const key = readKeyOf(object, normalizeFilters(filters))
    if (entry.claimed || entry.key !== key) {
      // Not this read. A guess that has not started is dropped — so nothing can wait on it — and the
      // walk reads directly, exactly as it would have without a read-ahead.
      if (!entry.claimed && entry.state === 'queued' && limiter.remove(entry.task)) entry.drop()
      return direct(object, filters)
    }
    entry.claimed = true
    if (entry.state === 'queued') limiter.promote(entry.task)
    const outcome = await entry.outcome
    if (outcome.skipped || outcome.dropped) return direct(object, filters)
    if (outcome.walkRead) {
      if (outcome.error) throw outcome.error
      return outcome.rows
    }
    // Replay the read-ahead's pages into the walk's count IN WALK ORDER, through the same budget
    // check `readAll` runs before every page — a budget the serial walk would have hit on page N is
    // hit on page N here too, with the same `readStats` before it.
    for (const stat of outcome.stats) {
      assertReadBudget(options, readStats, object)
      readStats.push(stat)
    }
    // The walk just consumed what the read-ahead ran ahead with: a paused read-ahead may resume.
    limiter.pump()
    if (outcome.error) throw outcome.error
    return outcome.rows
  }

  function refuseAfterClose() {
    if (closed) {
      throw new StockPreparationBomExpansionError('read-ahead stopped: the expansion has returned', { code: 'read_ahead_closed' })
    }
  }

  // Called once, as the expansion returns. Drops every read-ahead still queued (they settle `dropped`
  // and are never issued) and stops in-flight ones from paging further — and does NOT wait for the
  // in-flight ones (R67 ③ fix round). Two cases, and only one of them can have anything in flight:
  //   * a run with no global error consumed every query it issued (`queriesNotConsumed` 0 — pinned),
  //     so every read-ahead it started has already settled: nothing is in flight, nothing outlives it;
  //   * a run the walk stopped early (a cycle, a cap, a failed read) may leave read-aheads in flight
  //     that the walk will never claim. Waiting for them would hold the failed request open for up to
  //     the source's own per-read timeout (mssql `requestTimeout`, 30 s by default, and `0` = none on a
  //     dormant deployment) after the error is already known. They complete in the background and are
  //     discarded. Their outcome promises never reject, so nothing surfaces as an unhandled rejection.
  // The counters are final here either way: no new adapter call can start after `closed`.
  async function close() {
    closed = true
    sqlBatch?.close()
    if (limiter) {
      for (const task of limiter.dropQueued()) task.entry.drop()
    }
  }

  // VALUES-FREE by construction: five integers.
  function report(wallMs) {
    return {
      readConcurrency: concurrency,
      ...(sqlBatch && sqlBatch.enabled !== false ? sqlBatch.report(readStats) : {
        maxReadsInFlight: counters.maxInFlight,
        queriesIssued: counters.issued,
        queriesNotConsumed: counters.issued - readStats.length,
      }),
      wallMs: Number.isFinite(wallMs) && wallMs > 0 ? Math.round(wallMs) : 0,
    }
  }

  return { concurrent: Boolean(limiter), leadCap, read, prefetch, close, report }
}

function readField(row, field) {
  if (!isPlainObject(row) || field === undefined) return undefined
  if (Object.prototype.hasOwnProperty.call(row, field)) return row[field]
  if (typeof field !== 'string' || field.trim() === '') return undefined
  const normalized = field.toLowerCase()
  const matchingKeys = Object.keys(row).filter((key) => key.toLowerCase() === normalized)
  if (matchingKeys.length !== 1) return undefined
  return row[matchingKeys[0]]
}

function matchesByField(rows, field, value) {
  const key = toKey(value)
  if (key === null) return []
  return rows.filter((row) => toKey(readField(row, field)) === key)
}

function parseQuantity(value, context, parentProduct) {
  // Hold-not-zero: a SQL NULL or blank/whitespace-only string is an ABSENT
  // quantity, not a measured one — Number(null) === 0 and Number('') === 0
  // are both finite, so without this guard an absent source quantity would
  // silently become a real 0 and multiply down as 0 through every descendant
  // (see totalQuantity below). Force it through the same invalid_quantity
  // path a garbled ('not-a-number') value already takes instead. A STATED
  // numeric 0 (isBlank(0) is false) is a real measured zero and stays valid.
  const numeric = isBlank(value) ? null : storableQuantity(value)
  // Round only the number stored on this row. Its children need the whole path's
  // decimal product, just as the snapshot comparison rebuilds it from designQty.
  const product = parentProduct && numeric !== null ? multiplyDecimals(parentProduct, toDecimal(numeric)) : undefined
  const total = product ? storableQuantity(decimalText(product)) : numeric
  if (total === null) {
    return {
      ok: false,
      error: {
        type: 'invalid_quantity',
        field: context.field,
        depth: context.depth,
        relation: context.relation,
      },
    }
  }
  return { ok: true, value: numeric, total, product }
}

function isActiveBomHead(row, activeField) {
  if (!activeField) return true
  const value = readField(row, activeField)
  if (value === undefined || value === null || value === '') return true
  if (value === false || value === 0) return false
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (['0', 'false', 'n', 'no', 'disabled', 'inactive'].includes(normalized)) return false
  }
  return true
}

// ---------------------------------------------------------------------------
// F1c — 老系统(StockInfoController.java)的三条 BOM 语义,照抄到这条管线上。
//
// 老系统是客户今天在用的备料系统,owner 裁决「阅读 StockInfoController.java,采用该逻辑」。
// 三条语义各自的老系统出处(行号为客户交付的只读源码副本):
//
//   1. 根选择 `doGetAllBomInfo` 1046-1095 —— 订单 BOM 行里若有 `J…-00` 总图,就只拿
//      sysVer 最高的那一张总图 + 所有 `J…-A`/`J…-B` 钣金件当根;一张总图都没有时全部订单行
//      当根,但把「按图号 dash 分段判定为别人子级」的行剔除(`checkHierarchyRelationship`
//      413-450)。
//   2. 同父去重 `iterHandle` 669-700 —— 同一父件之下,key =
//      父组件图号 + 当前组件图号 + 名称及规格 + 材质,首条胜出。老系统的注释写明了为什么要带
//      名称和材质:标准件图号一样,只按图号去重会把不同的标准件合并掉。本实现还比较本层
//      用量，以及配置过的独立规格和用量单位（见 siblingDedupeKey）。
//   3. 名称/规格切分 `fillBasicStockInfo` 762-770 —— identityName 按**第一个空格**切两段,
//      前段是名称、后段是规格;切不开则名称=全串、规格空。
//
// 全部是 PURE 函数,没有 IO,便于单独测。规则常量默认按老系统,但由 `rootSelection` 配置块可
// 覆盖(见 normalizeRootSelection):图号前后缀是一家工厂的编码约定,写死在代码里就成了一家客户
// 的字典。
// ---------------------------------------------------------------------------
const DEFAULT_ROOT_SELECTION = Object.freeze({
  enabled: true,
  mainDrawingPrefix: 'J',
  mainDrawingSuffix: '-00',
  sheetMetalSuffixes: Object.freeze(['-A', '-B']),
  // #5862 — how `sheetMetalSuffixes` is matched against a drawing number. `endsWith` is the老系统
  // reading (the list really is a suffix list); `contains` is the customer's stated rule (「图号含
  // -A/-B/-C/-D」), under which the list is a TOKEN list and a token hits anywhere AFTER the first
  // character (a code that merely STARTS with the token is not a hit). Total order of the two
  // shape checks is fixed by `hasSheetMetalShape`: 总图 first, so a 总图 is never also 钣金.
  sheetMetalMatch: 'endsWith',
  // #5862 — whether a 钣金 code must also start with `mainDrawingPrefix`. `true` is the老系统
  // reading (钣金 = `J…-A`); `false` lets a deployment whose 钣金 numbers do not share the 总图
  // prefix still name them by token.
  sheetMetalRequiresMainPrefix: true,
  dropDashDescendants: true,
})

const ROOT_SELECTION_SHEET_METAL_MATCH_MODES = Object.freeze(['endsWith', 'contains'])

// THE CLOSED KEY SET of a `rootSelection` block. A key outside it is refused rather than ignored: the
// block is deploy config that is snapshotted and hashed, and an ignored misspelling
// (`sheetMetalMatchMode`, `sheetMetalSuffix`) would store a rule the expander never runs — the same
// "the stored config must not lie about what runs" argument the action normalizer makes.
const ROOT_SELECTION_KEYS = Object.freeze([
  'enabled',
  'mainDrawingPrefix',
  'mainDrawingSuffix',
  'sheetMetalSuffixes',
  'sheetMetalMatch',
  'sheetMetalRequiresMainPrefix',
  'dropDashDescendants',
])

function optionalStringList(input, field) {
  if (input === undefined || input === null) return undefined
  if (!Array.isArray(input)) {
    throw new StockPreparationBomExpansionError(`${field} must be an array of strings`, { field })
  }
  return input.map((entry, index) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new StockPreparationBomExpansionError(`${field}[${index}] must be a non-empty string`, { field: `${field}[${index}]` })
    }
    return entry.trim()
  })
}

// A PREFIX may legitimately be '' ("no prefix rule on this deployment"); a SUFFIX may not, because
// an empty suffix makes `endsWith` true for every code and silently turns every order line into a
// 总图. Absent (`undefined`) keeps the老系统 default; an explicit '' for the suffix is a refusal.
function optionalRuleToken(input, field, { allowEmpty = false } = {}) {
  if (input === undefined || input === null) return undefined
  if (typeof input !== 'string') {
    throw new StockPreparationBomExpansionError(`${field} must be a string`, { field })
  }
  const trimmed = input.trim()
  if (trimmed === '' && !allowEmpty) {
    throw new StockPreparationBomExpansionError(`${field} must not be empty`, { field })
  }
  return trimmed
}

function normalizeRootSelection(input) {
  if (input === undefined || input === null) return DEFAULT_ROOT_SELECTION
  if (!isPlainObject(input)) {
    throw new StockPreparationBomExpansionError('rootSelection must be an object', { field: 'rootSelection' })
  }
  for (const key of Object.keys(input)) {
    if (!ROOT_SELECTION_KEYS.includes(key)) {
      throw new StockPreparationBomExpansionError(`rootSelection.${key} is not a recognized key`, { field: `rootSelection.${key}` })
    }
  }
  const prefix = optionalRuleToken(input.mainDrawingPrefix, 'rootSelection.mainDrawingPrefix', { allowEmpty: true })
  const suffix = optionalRuleToken(input.mainDrawingSuffix, 'rootSelection.mainDrawingSuffix')
  const sheetMetal = optionalStringList(input.sheetMetalSuffixes, 'rootSelection.sheetMetalSuffixes')
  const sheetMetalMatch = optionalRuleToken(input.sheetMetalMatch, 'rootSelection.sheetMetalMatch')
  if (sheetMetalMatch !== undefined && !ROOT_SELECTION_SHEET_METAL_MATCH_MODES.includes(sheetMetalMatch)) {
    throw new StockPreparationBomExpansionError(
      `rootSelection.sheetMetalMatch must be one of ${ROOT_SELECTION_SHEET_METAL_MATCH_MODES.join(', ')}`,
      { field: 'rootSelection.sheetMetalMatch' },
    )
  }
  return Object.freeze({
    enabled: optionalBoolean(input.enabled, 'rootSelection.enabled', DEFAULT_ROOT_SELECTION.enabled),
    mainDrawingPrefix: prefix === undefined ? DEFAULT_ROOT_SELECTION.mainDrawingPrefix : prefix,
    mainDrawingSuffix: suffix === undefined ? DEFAULT_ROOT_SELECTION.mainDrawingSuffix : suffix,
    sheetMetalSuffixes: Object.freeze(sheetMetal === undefined ? [...DEFAULT_ROOT_SELECTION.sheetMetalSuffixes] : sheetMetal),
    sheetMetalMatch: sheetMetalMatch === undefined ? DEFAULT_ROOT_SELECTION.sheetMetalMatch : sheetMetalMatch,
    sheetMetalRequiresMainPrefix: optionalBoolean(input.sheetMetalRequiresMainPrefix, 'rootSelection.sheetMetalRequiresMainPrefix', DEFAULT_ROOT_SELECTION.sheetMetalRequiresMainPrefix),
    dropDashDescendants: optionalBoolean(input.dropDashDescendants, 'rootSelection.dropDashDescendants', DEFAULT_ROOT_SELECTION.dropDashDescendants),
  })
}

function hasMainDrawingShape(code, rules) {
  const text = toKey(code)
  if (text === null) return false
  return text.startsWith(rules.mainDrawingPrefix) && text.endsWith(rules.mainDrawingSuffix)
}

// ORDER IS THE CONTRACT: the 总图 shape is checked FIRST and wins. Under `endsWith` the two shapes
// could not overlap (a code cannot end with both `-00` and `-A`), so the old body never had to say
// so; under `contains` they can (`J1-A-00` contains `-A`), and a 总图 that also counted as 钣金 would
// survive root selection as a 钣金 root even when a newer version of the same 总图 superseded it.
function hasSheetMetalShape(code, rules) {
  const text = toKey(code)
  if (text === null) return false
  if (hasMainDrawingShape(text, rules)) return false
  if (rules.sheetMetalRequiresMainPrefix !== false && !text.startsWith(rules.mainDrawingPrefix)) return false
  if (rules.sheetMetalMatch === 'contains') {
    // A hit must sit AFTER the first character: `-A` at index 0 is a code that starts with the token,
    // which the customer's rule (「图号含 -A」 — a segment separator followed by the letter) does not mean.
    return rules.sheetMetalSuffixes.some((token) => text.indexOf(token, 1) > 0)
  }
  return rules.sheetMetalSuffixes.some((suffix) => text.endsWith(suffix))
}

// 老系统 `Comparator.comparingInt(BomInfo::getSysVer)` 比的是 int。这条管线上的版本是读计划声明
// 的一列,到手是字符串('V1'/'2'/...),所以:两边都能取出数字就按数字比(老系统口径),否则退回
// 码点序 —— 绝不用 localeCompare(宿主 locale 会让同一批数据在 CI 和客户服务器上排出两种结果)。
function versionRank(value) {
  const text = toKey(value)
  if (text === null) return null
  const digits = text.replace(/[^0-9]/g, '')
  if (digits === '') return null
  const numeric = Number(digits)
  return Number.isFinite(numeric) ? numeric : null
}

function compareSourceVersion(left, right) {
  const leftRank = versionRank(left)
  const rightRank = versionRank(right)
  if (leftRank !== null && rightRank !== null) {
    if (leftRank === rightRank) return 0
    return leftRank < rightRank ? -1 : 1
  }
  const leftText = toKey(left) || ''
  const rightText = toKey(right) || ''
  if (leftText === rightText) return 0
  return leftText < rightText ? -1 : 1
}

// 老系统 `checkHierarchyRelationship` 413-450 的逐行等价物:
//   1  -> code1 是 code2 的父级;2 -> code2 是 code1 的父级;0 -> 无直接层级关系;-1 -> 图号不可判定。
// 老系统先用 `Utils.regx` 判图号格式合法(那条正则在客户的 Utils 里,没有随源码交付),这里退到
// 「非空才判定」:判不了就答 -1,而 -1 从不导致剔除 —— 判不出层级时保留行,而不是猜一个关系把行删掉。
function dashHierarchyRelationship(code1, code2) {
  const left = toKey(code1)
  const right = toKey(code2)
  if (left === null || right === null) return -1
  const leftParts = left.split('-')
  const rightParts = right.split('-')
  if (leftParts[0] !== rightParts[0]) return 0
  if (leftParts.length === rightParts.length) return 0
  const leftIsShorter = leftParts.length < rightParts.length
  const parent = leftIsShorter ? leftParts : rightParts
  const child = leftIsShorter ? rightParts : leftParts
  for (let index = 0; index < parent.length; index += 1) {
    if (parent[index] !== child[index]) return 0
  }
  return leftIsShorter ? 1 : 2
}

/**
 * 老系统 `doGetAllBomInfo` 1046-1095 的根选择,作用在**订单行候选**上。
 *
 * 入参是 `{ componentSourceId, componentCode, sourceVersion }` 形状的候选数组(候选顺序=读到的
 * 顺序),回 `{ selected, droppedCount }`。selected 保持候选的相对顺序:展示顺序由树序比较器决定
 * (orderRowsAsBomTree),这里只决定「谁是根」。
 *
 * 只会 **缩小** 根集合,永远不会造出一个新根 —— 被剔除的行不是被丢掉,它还会作为它父件的子级
 * 展开出来(那正是老系统剔除它的理由:它已经是别人的子级)。
 */
function selectOrderRootCandidates(candidates, rules) {
  if (!rules || rules.enabled !== true) {
    return { selected: candidates.slice(), droppedCount: 0, report: makeRootSelectionReport({ mode: 'disabled' }) }
  }
  const mains = candidates.filter((candidate) => hasMainDrawingShape(candidate.componentCode, rules))
  if (mains.length === 0) {
    // 无总图:全部订单行当根,但互为 dash 层级关系的,把作为子级的那条剔除。
    if (rules.dropDashDescendants !== true) {
      return {
        selected: candidates.slice(),
        droppedCount: 0,
        report: makeRootSelectionReport({ mode: 'no_main_drawing', selectedCount: candidates.length }),
      }
    }
    const dropped = new Set()
    for (let i = 0; i < candidates.length; i += 1) {
      for (let j = 0; j < candidates.length; j += 1) {
        if (i === j) continue
        // 老系统按 pliObjId 跳过同一行(`Objects.equals(bomInfo.getPliObjId(), info.getPliObjId())`);
        // 这里的等价物是部件源 id。同一个部件出现两次的订单行不会互删。
        if (candidates[i].componentSourceId === candidates[j].componentSourceId) continue
        if (dashHierarchyRelationship(candidates[i].componentCode, candidates[j].componentCode) === 1) {
          dropped.add(j)
        }
      }
    }
    const selected = candidates.filter((_, index) => !dropped.has(index))
    const droppedCount = candidates.length - selected.length
    return {
      selected,
      droppedCount,
      report: makeRootSelectionReport({ mode: 'no_main_drawing', selectedCount: selected.length, dashDescendantsDropped: droppedCount }),
    }
  }
  // 有总图:钣金件全要 + 总图只要版本最高的那一张(老系统 `Stream.max`,并列时取先到的那条)。
  let best = mains[0]
  for (const candidate of mains.slice(1)) {
    if (compareSourceVersion(candidate.sourceVersion, best.sourceVersion) > 0) best = candidate
  }
  const keep = new Set([best])
  let sheetMetalRoots = 0
  for (const candidate of candidates) {
    // `hasSheetMetalShape` is false for every 总图 (see its header), so a superseded 总图 version
    // can never sneak back in here as a 钣金 root, whatever the match mode.
    if (hasSheetMetalShape(candidate.componentCode, rules)) {
      keep.add(candidate)
      sheetMetalRoots += 1
    }
  }
  const selected = candidates.filter((candidate) => keep.has(candidate))
  const droppedCount = candidates.length - selected.length
  return {
    selected,
    droppedCount,
    report: makeRootSelectionReport({
      mode: 'main_drawing',
      mainDrawingCandidates: mains.length,
      sheetMetalRoots,
      // Superseded 总图 versions are dropped too but are NOT "other": they are `mainDrawingCandidates - 1`.
      otherCandidatesDropped: droppedCount - (mains.length - 1),
    }),
  }
}

/**
 * Batch-refresh step 2b — WHY each candidate was kept or dropped, one label per candidate, aligned
 * with `candidates`. PURE, and it does NOT decide: the decision is read off `result.selected` (what
 * `selectOrderRootCandidates` actually returned, by object identity) and this function only names
 * the rule that branch of the selector applied, plus the candidates the decision was taken against
 * (`related`, as indexes into `candidates`). If the label it derives disagrees with the real
 * decision — the selector changed and this did not — the rule is `unexplained`, never a guess.
 *
 * Rules: `root_selection_disabled`; no 总图: `no_main_drawing_keep_all` (dash rule off),
 * `dash_descendant` (related = EVERY dash parent among the candidates, not just the first) or
 * `not_dash_descendant`; with 总图: `main_drawing_chosen` (related = the 总图 lines not chosen),
 * `main_drawing_not_chosen` (related = the chosen one; `ruleDetail` says whether it is the SAME part
 * — a second order line for the chosen 总图 is dropped today because the keep-set holds one object —
 * and whether it lost on a lower version or a tie), `sheet_metal`, `not_main_or_sheet_metal`.
 */
function explainRootSelection(candidates, result, rules) {
  const list = Array.isArray(candidates) ? candidates : []
  const selected = new Set(result && Array.isArray(result.selected) ? result.selected : [])
  const decisionOf = (candidate) => (selected.has(candidate) ? 'selected' : 'dropped')
  const label = (candidate, rule, impliedKeep, related = [], ruleDetail = {}) => {
    const decision = decisionOf(candidate)
    const consistent = impliedKeep === (decision === 'selected')
    return { decision, rule: consistent ? rule : 'unexplained', related, ruleDetail }
  }
  if (!rules || rules.enabled !== true) {
    return list.map((candidate) => label(candidate, 'root_selection_disabled', true))
  }
  const mainIndexes = []
  list.forEach((candidate, index) => {
    if (hasMainDrawingShape(candidate.componentCode, rules)) mainIndexes.push(index)
  })
  if (mainIndexes.length === 0) {
    if (rules.dropDashDescendants !== true) {
      return list.map((candidate) => label(candidate, 'no_main_drawing_keep_all', true))
    }
    return list.map((candidate, j) => {
      const parents = []
      for (let i = 0; i < list.length; i += 1) {
        if (i === j) continue
        if (list[i].componentSourceId === candidate.componentSourceId) continue
        if (dashHierarchyRelationship(list[i].componentCode, candidate.componentCode) === 1) parents.push(i)
      }
      return parents.length > 0
        ? label(candidate, 'dash_descendant', false, parents)
        : label(candidate, 'not_dash_descendant', true)
    })
  }
  // Same tie rule as the selector: the first 总图 with the highest version wins.
  let bestIndex = mainIndexes[0]
  for (const index of mainIndexes.slice(1)) {
    if (compareSourceVersion(list[index].sourceVersion, list[bestIndex].sourceVersion) > 0) bestIndex = index
  }
  const best = list[bestIndex]
  return list.map((candidate, index) => {
    if (index === bestIndex) {
      return label(candidate, 'main_drawing_chosen', true, mainIndexes.filter((other) => other !== bestIndex))
    }
    if (mainIndexes.includes(index)) {
      return label(candidate, 'main_drawing_not_chosen', false, [bestIndex], {
        sameComponentAsChosen: candidate.componentSourceId === best.componentSourceId,
        versionAgainstChosen: compareSourceVersion(candidate.sourceVersion, best.sourceVersion) < 0 ? 'lower' : 'tie',
      })
    }
    if (hasSheetMetalShape(candidate.componentCode, rules)) return label(candidate, 'sheet_metal', true)
    return label(candidate, 'not_main_or_sheet_metal', false)
  })
}

/**
 * #5862 — VALUES-FREE 根选择报告:一个模式 token、四个整数、若干 flag token。没有图号、没有名称。
 *
 * 它回答的是操作员在 dry-run 里最常问的那一句「为什么根是这几条」:有没有认出总图、认出了几张
 * 钣金、剔了几条、有没有可疑形状(一张总图配两张以上钣金 / 有总图却一张钣金都没有 / 没总图却
 * 多根)。flag 只是提示,不阻断 —— 「可疑」在一家工厂是常态,在另一家是错配,那是配置的事。
 */
function makeRootSelectionReport({ mode, mainDrawingCandidates = 0, sheetMetalRoots = 0, otherCandidatesDropped = 0, dashDescendantsDropped = 0, selectedCount = 0 }) {
  const flags = []
  if (mode === 'main_drawing') {
    if (sheetMetalRoots > 1) flags.push('multipleSheetMetalRoots')
    if (sheetMetalRoots === 0) flags.push('sheetMetalRootMissing')
  } else if (mode === 'no_main_drawing' && selectedCount > 1) {
    flags.push('noMainDrawingMultipleRoots')
  }
  return {
    mode,
    mainDrawingCandidates,
    sheetMetalRoots,
    otherCandidatesDropped,
    dashDescendantsDropped,
    flags,
  }
}

/**
 * 老系统 `fillBasicStockInfo` 762-770:名称及规格按**第一个**空格切两段。
 * 切不开(无空格 / 非字符串)=> 名称是全串、规格 undefined。多个空格只切首个,后半段原样保留
 * (老系统 `split(" ", 2)` 就是这样,第二段带着它自己的前导空格)。
 */
function splitNameAndSpec(value) {
  if (typeof value !== 'string') return { componentName: value, spec: undefined }
  const index = value.indexOf(' ')
  if (index < 0) return { componentName: value, spec: undefined }
  return { componentName: value.slice(0, index), spec: value.slice(index + 1) }
}

// 声明的独立规格列优先。空值按老系统从名称及规格派生,不猜测其它源列。
function resolvePartSpec(nameAndSpec, declaredSpec) {
  if (!isBlank(declaredSpec)) return declaredSpec
  const derivedSpec = splitNameAndSpec(nameAndSpec).spec
  return isBlank(derivedSpec) ? undefined : derivedSpec
}

// 同父去重和展开行都以明细单位为准。只有空值才回退到零件单位，非空的非法值仍由 createRow 拒绝。
function resolveDesignUnit(plan, partRow, detailUnit) {
  return isBlank(detailUnit) && plan.part.designUnitField ? readField(partRow, plan.part.designUnitField) : detailUnit
}

/**
 * 老系统 `iterHandle` 686-693 的同父去重键:父组件图号 + 当前组件图号 + 名称及规格 + 材质,
 * 另比本层用量。名称及规格保留未切分原串。若规格另列,还要比较实际规格,否则同图号的
 * 不同标准件会连同子树被合并。未声明独立列时沿用原键,来源零件 ID 仍不参与同父去重。
 *
 * 用 JSON 数组而不是老系统的字符串拼接:拼接会让 ('AB','C') 和 ('A','BC') 撞成同一个键。
 * 这个键 **只在展开层用**,不进幂等键 —— 幂等键 {projectNo, componentSourceId, parentSourceId,
 * pathTokens} 一个字符都没动(dry-run revision / hold / 确认账本全挂在它上面)。
 *
 * 为什么多一项用量(这是对老系统的一处**有意偏离**,写进 PR 正文):
 * 老系统那四样一致就合并,首条胜出 —— 同一父件下两条明细指着同一个零件、用量却一个 1 一个 2 时,
 * 它静悄悄取了第一条的用量。这条管线上,那种形状今天会走到 `duplicate_expanded_key` 的
 * manual_confirm(冲突规划器的 fail-closed 挂起,人来裁),而「按老系统合并」会把这个挂起
 * **消掉** —— 那是把一道已有的守卫放松。所以:上述内容一致 **且用量也一致** 才合并(真正的重复,
 * 例如两条 active bomHead 指着同一条明细);用量不一致的同键行仍交给规划器挂起。
 */
function siblingDedupeKey({ parentComponentCode, componentCode, nameAndSpec, material, rawQuantity, spec, detailUnit }) {
  const key = [
    toKey(parentComponentCode),
    toKey(componentCode),
    toKey(nameAndSpec),
    toKey(material),
    rawQuantity === undefined ? null : String(rawQuantity),
  ]
  if (spec !== undefined) key.push(String(spec))
  // 规格可缺省，单位单独标记以免与规格撞键。
  if (!isBlank(detailUnit)) key.push({ detailUnit: typeof detailUnit === 'string' ? detailUnit : null })
  return JSON.stringify(key)
}

// These columns are an explicit source contract. Order, material and quantity cannot identify a mounting position.
function relationshipIdentity(detail, plan) {
  const id = readField(detail, plan.relationshipIdField)
  const config = readField(detail, plan.relationshipConfigField)
  const exactString = value => typeof value === 'string' && value.length > 0 && value === value.trim()
  return exactString(id) && exactString(config) ? { id, config } : null
}

function makePath(pathTokens) {
  return JSON.stringify(pathTokens)
}

function makeIdempotencyKey(projectNo, componentSourceId, parentSourceId, pathTokens, relationshipConfigs) {
  return JSON.stringify({
    projectNo,
    componentSourceId,
    parentSourceId: parentSourceId || null,
    path: pathTokens,
    ...(relationshipConfigs ? { relationshipConfigs } : {}),
  })
}

function makeActions(rowsExpanded) {
  return {
    add: 0,
    update: 0,
    skip: 0,
    inactive: 0,
    manualConfirm: 0,
    candidateRows: rowsExpanded,
    plannerPending: true,
  }
}

function safeErrorCode(error) {
  if (!error) return undefined
  if (typeof error.code === 'string' && error.code.trim()) return error.code.trim()
  if (typeof error.name === 'string' && error.name.trim()) return error.name.trim()
  return undefined
}

function readDiagnostic(entry = {}) {
  const diagnostic = {
    object: entry.object,
    filterFields: Array.isArray(entry.filterFields) ? entry.filterFields.slice().sort() : [],
    cursor: entry.cursor || null,
    status: entry.status || 'attempted',
  }
  if (entry.filtersSent !== undefined) diagnostic.filtersSent = entry.filtersSent === true
  if (entry.source) diagnostic.source = entry.source
  if (entry.filtersApplied !== undefined) diagnostic.filtersApplied = entry.filtersApplied === true
  if (Number.isInteger(entry.count)) diagnostic.count = entry.count
  if (entry.errorCode) diagnostic.errorCode = entry.errorCode
  return diagnostic
}

function scaleErrorTypes(errors = []) {
  return Array.from(new Set(errors.map((entry) => entry.type).filter(isLargeBomBoundedErrorType))).sort()
}

function isLargeBomBoundedExpansion(result = {}) {
  const errors = Array.isArray(result.errors) ? result.errors : []
  const rowErrors = Array.isArray(result.rowErrors) ? result.rowErrors : []
  return errors.length > 0 && rowErrors.length === 0 && errors.every((entry) => isLargeBomBoundedErrorType(entry.type))
}

function boundedPreviewSummary(summary = {}, errorTypes = []) {
  if (errorTypes.length === 0) return undefined
  const out = {
    complete: false,
    authoritative: false,
    rowsExpanded: Number(summary.rowsExpanded || 0),
    readCount: Number(summary.readCount || 0),
    errorTypes: errorTypes.slice(),
  }
  if (summary.maxRows !== undefined) out.maxRows = summary.maxRows
  if (summary.maxPages !== undefined) out.maxPages = summary.maxPages
  if (summary.maxReadCount !== undefined) out.maxReadCount = summary.maxReadCount
  if (summary.maxElapsedMs !== undefined) out.maxElapsedMs = summary.maxElapsedMs
  return out
}

/**
 * A COUNTS-ONLY projection of the subtree segment. Every member is an integer; not one business
 * value crosses into it, and the keys exist only when the block is enabled — the same
 * conditional-key discipline `createRow` applies to `spec`/`sortLine`, so a plan without the block
 * produces a summary whose key set is byte-identical to the pre-feature one.
 *
 * `rootQuantitySource` is the honest half: it says how many depth-0 rows carried a MEASURED order
 * quantity and how many carried the defaulted `SUBTREE_ROOT_DEFAULT_QUANTITY`. The row itself cannot
 * say which it is, so the evidence does.
 */
function subtreeSummaryOf(counters) {
  if (!isPlainObject(counters)) return undefined
  return {
    nodesVisited: Number(counters.nodesVisited || 0),
    // Redundant arrivals at a folder node already queued by another branch — a DAG-shaped
    // directory, a duplicate parent row, or a project naming both an ancestor and its descendant.
    // Ordinary, counted, never an error (see the LOOP/RE-VISIT note on `discoverSubtreeRoots`).
    nodesSkippedAlreadyVisited: Number(counters.nodesSkippedAlreadyVisited || 0),
    rootsDiscovered: Number(counters.rootsDiscovered || 0),
    rootsExpanded: Number(counters.rootsExpanded || 0),
    rootsSkippedAlreadyExpanded: Number(counters.rootsSkippedAlreadyExpanded || 0),
    rootsWithoutChildren: Number(counters.rootsWithoutChildren || 0),
    rootQuantitySource: {
      orderDetail: Number((counters.rootQuantitySource || {}).orderDetail || 0),
      subtreeDefault: Number((counters.rootQuantitySource || {}).subtreeDefault || 0),
    },
  }
}

// X5 — the sort key, and nothing but the entry's own identity in it.
//
// Scalars only, like X4's `rowHashIdentityToken`: a non-scalar contributes the empty token and the
// content tiebreaker below is what tells such entries apart. The four fields are joined on U+0000,
// the smallest code unit there is, so comparing the JOINED strings is the same total order as
// comparing the tuples (no token can straddle the separator).
function rowErrorIdentityToken(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function rowErrorSortIdentity(entry) {
  if (!isPlainObject(entry)) return ''
  return ROW_ERROR_IDENTITY_FIELDS.map((field) => rowErrorIdentityToken(entry[field])).join('\u0000')
}

// Key-sorted JSON, so the tiebreaker is the entry's VALUE rather than its key insertion order —
// `{type, field, depth}` and `{depth, field, type}` are the same rowError and must not compete.
function stableRowErrorContent(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableRowErrorContent(item)).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableRowErrorContent(value[key])}`).join(',')}}`
  }
  const encoded = JSON.stringify(value)
  return encoded === undefined ? 'undefined' : encoded
}

// Identity first, content second. For the scalar-only payloads this module emits, entries that tie on
// BOTH are equal VALUES (the content projection serialises Date/Map/Set as '{}', so a non-scalar
// payload — none exists today — could tie without being equal), so which of them the collector
// happens to keep cannot change a single byte of what leaves this module.
function compareRetainedRowErrors(left, right) {
  if (left.identity !== right.identity) return left.identity < right.identity ? -1 : 1
  if (left.content !== right.content) return left.content < right.content ? -1 : 1
  return 0
}

/**
 * X5 — THE BOUNDED, ORDER-BLIND rowError sample. See ROW_ERROR_IDENTITY_FIELDS' header for why the
 * selection could not stay "the first N that arrived".
 *
 * THE MEMORY BOUND IS THE POINT AND IT IS STRUCTURAL: `entries` is pushed to only while it is
 * SHORTER than `capacity`, and every later entry either replaces an existing slot or is dropped on
 * the spot. There is no second buffer, no "collect then sort", no per-entry bookkeeping outside the
 * retained set — a 40k-position project past a cap of 5000 holds 5000 decorated entries at its peak
 * and the other 35k are unreferenced the moment `add` returns. That is the same O(N) ceiling D-C
 * bought, and a regression to O(M) would be a return of the unbounded response D-C removed.
 *
 * The heap is built ONCE, on the first entry that does not fit — i.e. exactly when the expansion
 * becomes truncated. Until then `entries` is untouched TRAVERSAL order, which is what lets
 * `finalize` hand an under-cap expansion byte-identically the array it had before X5. Past that
 * point `entries` is a MAX-heap on the sort key: the root is the worst entry retained, a newcomer
 * that sorts below it takes its place, and anything else is refused. O(M log N).
 */
function createRowErrorCollector(capacity) {
  const limit = Number.isInteger(capacity) && capacity > 0 ? capacity : ROW_ERROR_LIMIT
  const entries = []
  // `true` exactly when something was refused a slot or evicted an incumbent — which is exactly when the expansion is
  // truncated, i.e. the same condition `rowErrorTruncationOf` reports as `total > retained`. ONE
  // fact, read here to choose between traversal order and sorted order, so the array's shape and
  // the summary's `rowErrorsTruncated` can never disagree.
  let overflowed = false
  const decorate = (entry) => ({
    entry,
    identity: rowErrorSortIdentity(entry),
    content: stableRowErrorContent(entry),
  })
  const siftDown = (from) => {
    let parent = from
    for (;;) {
      const left = parent * 2 + 1
      if (left >= entries.length) return
      const right = left + 1
      const largest = right < entries.length && compareRetainedRowErrors(entries[right], entries[left]) > 0
        ? right
        : left
      if (compareRetainedRowErrors(entries[largest], entries[parent]) <= 0) return
      const held = entries[parent]
      entries[parent] = entries[largest]
      entries[largest] = held
      parent = largest
    }
  }
  return {
    add(entry) {
      if (entries.length < limit) {
        entries.push(decorate(entry))
        return
      }
      if (!overflowed) {
        for (let index = Math.floor(entries.length / 2) - 1; index >= 0; index -= 1) siftDown(index)
        overflowed = true
      }
      const candidate = decorate(entry)
      // `>= 0` keeps the incumbent on a tie: a tie is value-equality (see compareRetainedRowErrors),
      // so keeping either is the same output, and keeping the incumbent costs no sift.
      if (compareRetainedRowErrors(candidate, entries[0]) >= 0) return
      entries[0] = candidate
      siftDown(0)
    },
    size() {
      return entries.length
    },
    // TRAVERSAL order while nothing was dropped (byte-identity with the pre-X5 array), the sorted
    // top-N once something was. A COPY is sorted, so calling this twice — the failure return
    // threads the array into both the result and its summary — cannot disturb the heap.
    finalize() {
      const retained = overflowed ? entries.slice().sort(compareRetainedRowErrors) : entries
      return retained.map((decorated) => decorated.entry)
    },
  }
}

/**
 * The D-C overflow stanza, or `undefined` when nothing overflowed.
 *
 * `undefined` is the whole point: an expansion under the cap mounts NO key, which is what keeps its
 * summary — and therefore its evidence and its revision hash — byte-identical to the pre-cap one.
 *
 * VALUES-FREE by construction. The keys of `rowErrorTypeCounts` are rowError `type` tokens, the
 * same closed vocabulary `summary.errorTypes` has always published; the values are integers.
 */
function rowErrorTruncationOf({ total, retained, typeTotals }) {
  if (!(Number.isFinite(total) && Number.isFinite(retained) && total > retained)) return undefined
  const rowErrorTypeCounts = {}
  for (const type of Array.from(typeTotals.keys()).sort()) rowErrorTypeCounts[type] = typeTotals.get(type)
  return {
    rowErrorsTotal: total,
    rowErrorsRetained: retained,
    rowErrorsTruncated: true,
    rowErrorTypeCounts,
  }
}

// EVERY type the expansion produced — retained and dropped alike — for an expansion that overflowed.
// A SUPERSET of the dropped types, deliberately: `errorTypes` unions this in, so a superset of the
// truth is exactly as correct as the truth and costs one Map instead of a second one tracking which
// types happened to lose their last array slot. Empty (and therefore invisible to the `Set` below)
// when nothing overflowed, so `errorTypes` is unchanged for every expansion under the cap.
function truncatedRowErrorTypes(rowErrorTruncation) {
  if (!isPlainObject(rowErrorTruncation)) return []
  return Object.keys(rowErrorTruncation.rowErrorTypeCounts || {})
}

function makeSummary({ projectNoPresent, matchField, status, rowsExpanded, rootMatches, maxDepth, maxRows, maxPages, maxReadCount, maxElapsedMs, readStats, errors, rowErrors, subtree, rowErrorTruncation, duplicateSiblingsCollapsed, rootsFilteredOut, rootSelectionReport }) {
  const summary = {
    projectNoPresent,
    matchField,
    status,
    rowsExpanded,
    rootMatches,
    maxDepth,
    maxRows,
    maxPages,
    maxReadCount,
    maxElapsedMs,
    readObjects: Array.from(new Set(readStats.map((entry) => entry.object))).sort(),
    readCount: readStats.length,
    readDiagnostics: readStats.map(readDiagnostic),
    // `.concat` of the TRUNCATED expansion's types keeps this honest: a type whose every occurrence
    // was refused an array slot still has to be named here, or the summary would say the project has
    // no such defect. Empty concat under the cap => the identical set => the identical hash.
    errorTypes: Array.from(new Set([...(errors || []), ...(rowErrors || [])].map((entry) => entry.type || entry.code).concat(truncatedRowErrorTypes(rowErrorTruncation)).filter(Boolean))).sort(),
    actions: makeActions(status === 'expanded' ? rowsExpanded : 0),
  }
  if (status === 'not_found') {
    summary.actions = {
      add: 0,
      update: 0,
      skip: 0,
      inactive: 0,
      manualConfirm: 0,
    }
  }
  // CONDITIONAL KEY — present only when the deployment enabled the block. Appended last so the
  // preceding key order is untouched.
  const subtreeCounts = subtreeSummaryOf(subtree)
  if (subtreeCounts) summary.subtree = subtreeCounts
  // CONDITIONAL KEYS — see ROW_ERROR_LIMIT's header. Mounted only by an expansion that actually
  // overflowed, and appended after `subtree` so neither conditional block can move the other.
  if (isPlainObject(rowErrorTruncation)) Object.assign(summary, rowErrorTruncation)
  // F1c — 老系统语义的两个计数,VALUES-FREE(两个整数,没有图号、没有名称)。
  //
  // CONDITIONAL by the same discipline as every block above it, and appended LAST so neither
  // existing conditional block can be moved by them: an expansion that collapsed nothing and
  // filtered no root produces a summary byte-identical to the pre-F1c one, which is what keeps
  // the dry-run revision of an untouched project stable.
  //
  // WHY THEY MUST BE VISIBLE AT ALL: both are行数变化的原因。去重掉的兄弟行和被剔除的根都会
  // 让「重拉后行数变少」,没有这两个数,操作员分不清「PLM 少了件」和「我们按老系统合并了」。
  if (Number.isFinite(duplicateSiblingsCollapsed) && duplicateSiblingsCollapsed > 0) {
    summary.duplicateSiblingsCollapsed = duplicateSiblingsCollapsed
  }
  if (Number.isFinite(rootsFilteredOut) && rootsFilteredOut > 0) {
    summary.rootsFilteredOut = rootsFilteredOut
  }
  // #5862 — the根选择 report, VALUES-FREE (mode / flag tokens and four integers). Mounted whenever
  // the expander ran root selection (mode `disabled` included: "the rule is off" is itself the
  // answer to 「为什么根是这几条」). Appended last so no conditional block above moves.
  if (isPlainObject(rootSelectionReport)) summary.rootSelectionReport = cloneRootSelectionReport(rootSelectionReport)
  return summary
}

function cloneRootSelectionReport(report) {
  return {
    mode: report.mode,
    mainDrawingCandidates: Number(report.mainDrawingCandidates || 0),
    sheetMetalRoots: Number(report.sheetMetalRoots || 0),
    otherCandidatesDropped: Number(report.otherCandidatesDropped || 0),
    dashDescendantsDropped: Number(report.dashDescendantsDropped || 0),
    flags: Array.isArray(report.flags) ? report.flags.filter((flag) => typeof flag === 'string') : [],
  }
}

// THE ROW-PRODUCTION BOUNDARY.
//
// `createRow` emits the fixed canonical shape and, when — and only when — an
// `extFieldMapping` is configured, the tenant `ext_` values that mapping
// produced. `extValues` is merged AFTER the canonical keys and is guaranteed by
// the mapping normalizer to contain nothing but `ext_`-prefixed ids that the
// customer pack declared `plm_system`, so it can neither shadow a canonical
// column nor smuggle a human-owned one past the refresh wall.
//
// Omit the mapping and this function is byte-identical to the pre-change one:
// no key is added, not even an empty one.
function createRow({ projectNo, parentSourceId, pathTokens, depth, partRow, rawQuantity, totalQuantity, active, sortLine, extValues, occurrence }) {
  const componentSourceId = toKey(readField(partRow, 'OBJ_ID'))
  const path = makePath(pathTokens)
  const row = {
    projectNo,
    idempotencyKey: makeIdempotencyKey(projectNo, componentSourceId, parentSourceId, pathTokens, occurrence?.configs),
    ...(occurrence ? { sourceRelationship: occurrence.relation, parentOccurrenceKey: occurrence.parentKey } : {}),
    componentSourceId,
    parentSourceId: parentSourceId || null,
    path,
    depth,
    componentCode: readField(partRow, 'IdentityNo'),
    // F1c — 名称 is the FIRST SEGMENT of 名称及规格, never the whole cell any more. See
    // splitNameAndSpec (老系统 fillBasicStockInfo 762-770). The UNSPLIT string stays reachable
    // as `nameAndSpec` below, because 名称及规格 is a column of the customer's own workbook.
    componentName: splitNameAndSpec(readField(partRow, 'IdentityName')).componentName,
    material: readField(partRow, 'Material'),
    sourceVersion: readField(partRow, 'SysVer'),
    rawQuantity,
    totalQuantity,
    active,
  }
  // F1c — 名称及规格, the customer's own column (老系统 StockInfo.nameAndStandard). Carried
  // VERBATIM and only when the source row had one, so a part library with no name still produces
  // no key. The planner maps it onto the customer pack's `ext_nameAndSpec` where that pack
  // declares the column; on a pack-less deployment it simply travels no further.
  const nameAndSpec = readField(partRow, 'IdentityName')
  if (!isBlank(nameAndSpec)) row.nameAndSpec = nameAndSpec
  const spec = resolvePartSpec(nameAndSpec, readField(partRow, 'Spec'))
  if (spec !== undefined) row.spec = spec
  const createTime = readField(partRow, 'Createtime')
  if (!isBlank(createTime)) row.createTime = createTime
  const designUnit = readField(partRow, 'DesignUnit')
  if (typeof designUnit === 'string' && designUnit !== '' && designUnit.trim() === designUnit
    && !/[\u0000-\u001f\u007f]/.test(designUnit)) row.designUnit = designUnit
  if (!isBlank(sortLine)) row.sortLine = sortLine
  if (isPlainObject(extValues)) {
    for (const [fieldId, value] of Object.entries(extValues)) {
      row[fieldId] = value
    }
  }
  return row
}

function rowFromPart(plan, { projectNo, parentSourceId, pathTokens, depth, partRow, rawQuantity, totalQuantity, active, sortLine, detailUnit, extFieldMapping, occurrence }) {
  const componentSourceId = toKey(readField(partRow, plan.part.idField))
  if (componentSourceId === null) {
    return {
      error: { type: 'missing_component_source_id', depth, field: plan.part.idField },
    }
  }
  const normalizedPart = {
    OBJ_ID: componentSourceId,
    IdentityNo: plan.part.codeField ? readField(partRow, plan.part.codeField) : undefined,
    IdentityName: plan.part.nameField ? readField(partRow, plan.part.nameField) : undefined,
    Material: plan.part.materialField ? readField(partRow, plan.part.materialField) : undefined,
    SysVer: plan.part.versionField ? readField(partRow, plan.part.versionField) : undefined,
    Spec: plan.part.specField ? readField(partRow, plan.part.specField) : undefined,
    Createtime: plan.part.createTimeField ? readField(partRow, plan.part.createTimeField) : undefined,
    DesignUnit: resolveDesignUnit(plan, partRow, detailUnit),
  }
  // The mapping reads the RAW source row, not `normalizedPart`: the canonical
  // declared keys are the only ones the read plan knows about, and the whole
  // point of a tenant mapping is to reach the columns it does not.
  //
  // `readField` is handed over rather than reimplemented, so a mapped source
  // column resolves through EXACTLY the same lookup (own key first, then a
  // single case-insensitive match, ambiguity refused) as a canonical one.
  const mapped = extFieldMapping
    ? applyExtFieldMapping(extFieldMapping, partRow, { readField })
    : null
  return {
    row: createRow({
      projectNo,
      parentSourceId,
      pathTokens,
      depth,
      partRow: normalizedPart,
      occurrence,
      rawQuantity,
      totalQuantity,
      active,
      sortLine,
      extValues: mapped ? mapped.values : undefined,
    }),
    componentSourceId,
    sourceVersion: normalizedPart.SysVer,
    // A refused cell is reported, never guessed at. It does NOT drop the row:
    // one unparseable legacy cell must not cost a BOM component its PLM data.
    extErrors: mapped && mapped.errors.length ? mapped.errors.map((entry) => ({ ...entry, depth })) : undefined,
  }
}

function failureResult({ projectNoPresent, matchField, status = 'failed', rows, errors, rowErrors, missingComponents = [], missingComponentDistinctCount = 0, readStats, rootMatches, maxDepth, maxRows, maxPages, maxReadCount, maxElapsedMs, subtree, rowErrorTruncation }) {
  return {
    valid: false,
    status,
    rows,
    errors,
    rowErrors,
    // Present on EVERY return path (see the constant's header), so a consumer never has to ask
    // whether this particular expansion has the keys. Deliberately NOT passed to makeSummary:
    // `summary` is the values-free projection and stays that way.
    missingComponents,
    missingComponentDistinctCount,
    summary: makeSummary({
      projectNoPresent,
      matchField,
      status,
      rowsExpanded: rows.length,
      rootMatches,
      maxDepth,
      maxRows,
      maxPages,
      maxReadCount,
      maxElapsedMs,
      readStats,
      errors,
      rowErrors,
      subtree,
      rowErrorTruncation,
    }),
  }
}

// Fail-closed on the mapping itself: an `extFieldMapping` that has not been
// through `normalizeExtFieldMapping` has not been checked against a customer
// pack, so its targets could be human-owned, canonical, or simply not installed.
// This module refuses to be the place where that check is skipped. Absent is
// fine (every existing caller); present-but-unvalidated is not.
function requireNormalizedExtFieldMapping(extFieldMapping) {
  if (extFieldMapping === undefined || extFieldMapping === null) return null
  if (!isNormalizedExtFieldMapping(extFieldMapping)) {
    throw new StockPreparationBomExpansionError(
      'extFieldMapping must be produced by normalizeExtFieldMapping (stock-preparation-ext-field-mapping.cjs)',
      { field: 'extFieldMapping', reason: 'EXT_FIELD_MAPPING_NOT_NORMALIZED' },
    )
  }
  return extFieldMapping
}

// R67 ③ — the public entry point. The walk below is the expansion; this wrapper only guarantees that
// the read-ahead engine (when the caller opted in with `readConcurrency`) is CLOSED on every exit —
// a return, an early failure, a throw — before the result is handed back, and then mounts the
// values-free `readPhase` stanza beside the result's other keys. NOT inside `summary`: the summary is
// what evidence and the large-BOM job record project, and `wallMs` is a clock reading, so putting it
// there would make two dry-runs of an unchanged project differ.
async function expandPlmProjectBom(input = {}) {
  const run = {}
  let result
  try {
    result = await walkPlmProjectBom(input, run)
  } finally {
    if (run.readEngine) await run.readEngine.close()
  }
  if (run.readEngine) result.readPhase = run.readEngine.report(run.now() - run.startedAt)
  // Batch-refresh step 2b — OPT-IN demand evidence, mounted beside `readPhase` and for the same
  // reason NOT inside `summary` (or `rows`, or anything `summarizeBomExpansionForEvidence` projects):
  // every revision, token, ledger fingerprint and artifact hash reads those, and none reads the
  // expansion object whole. Absent request => no recorder => no key at all. Runs on every return
  // path the walk has (failureResult and not_found included); `finalize` cannot throw.
  if (run.demand) result.demandEvidence = run.demand.finalize({ projectNo: run.projectNo, result })
  return result
}

async function walkPlmProjectBom(input, run) {
  const sourceAdapter = requireSourceAdapter(input.sourceAdapter)
  const projectNo = typeof input.projectNo === 'string' ? input.projectNo.trim() : ''
  if (!projectNo) {
    throw new StockPreparationBomExpansionError('projectNo is required', { field: 'projectNo' })
  }
  const extFieldMapping = requireNormalizedExtFieldMapping(input.extFieldMapping)
  const plan = normalizeStockPreparationBomReadPlan(input.readPlan || PLM_STOCK_PREPARATION_BOM_READ_PLAN)
  // F1c — 老系统根选择的规则常量。默认就是老系统那套(J…-00 总图 / J…-A、J…-B 钣金 / dash 层级
  // 剔除),但图号编码是一家工厂的约定,所以整块可由调用方(动作配置)覆盖,包括整条规则关掉
  // (`enabled: false` => 订单行全部当根,即 F1c 之前的行为)。
  const rootSelection = normalizeRootSelection(input.rootSelection)
  const options = {
    sourceKind: plan.sourceKind,
    pageLimit: positiveInteger(input.pageLimit, 'pageLimit', DEFAULT_PAGE_LIMIT),
    maxPages: positiveInteger(input.maxPages, 'maxPages', DEFAULT_MAX_PAGES),
    maxDepth: nonNegativeInteger(input.maxDepth, 'maxDepth', DEFAULT_MAX_DEPTH),
    maxRows: positiveInteger(input.maxRows, 'maxRows', DEFAULT_MAX_ROWS),
    // The per-invocation budget still wins where it is given; the PLAN's budget is the floor under
    // it. Both absent stays both absent, so nothing about an existing caller changes — but a plan
    // that enabled `projectSubtree` cannot be budget-less, because the normalizer refused it.
    maxReadCount: optionalPositiveInteger(input.maxReadCount, 'maxReadCount') !== undefined
      ? optionalPositiveInteger(input.maxReadCount, 'maxReadCount')
      : plan.maxReadCount,
    maxElapsedMs: optionalPositiveInteger(input.maxElapsedMs, 'maxElapsedMs'),
    startedAtMs: Number.isFinite(input.startedAtMs) ? Number(input.startedAtMs) : Date.now(),
    now: typeof input.now === 'function' ? input.now : Date.now,
    // B2a and the first-pull source check additionally reject broken short pages.
    requireCompleteBatch: input.requireCompleteBatch === true,
    // D-C. Configuration may move this within reach of the ceiling and no further — see
    // ROW_ERROR_LIMIT's header. The enforcement lives HERE, in the only place that reads the cap, so
    // a caller that forgot to validate cannot un-bound the array by threading a big number through.
    //
    // `ceilingBoundedPositiveInteger`, not a silent `Math.min`: over the ceiling is a REFUSAL, and
    // the type is not coerced. A clamp would have let `rowErrorLimit: 100000` read as "hard cap
    // 20000" with no feedback anywhere, which is the exact "recommended maximum 4 as a comment while
    // the plan carries 100000" failure that helper exists to prevent; and `positiveInteger` alone
    // would have accepted `true` (-> 1), silently cutting the retained sample — and the operator's
    // defect list — to a single entry over a config typo.
    rowErrorLimit: ceilingBoundedPositiveInteger(
      input.rowErrorLimit,
      'rowErrorLimit',
      ROW_ERROR_LIMIT,
      ROW_ERROR_LIMIT_CEILING,
    ),
  }
  // Batch-refresh step 2b — the demand-evidence recorder, or `null` when the caller did not ask
  // (every existing caller). Every `if (demand)` line below is a no-op on `null`, and a present
  // recorder is guarded: its hooks return nothing, swallow their own faults and never read.
  const demand = demandEvidenceCapture.openDemandEvidenceCapture(input.demandEvidence, {
    plan,
    rootSelection,
    explainRootSelection,
  })
  if (demand) {
    run.demand = demand
    run.projectNo = projectNo
  }
  const readStats = []
  const errors = []
  // X5. The retained SAMPLE lives here now, not in a bare array: bounded by `rowErrorLimit` exactly
  // as D-C left it, but the N it keeps are the N smallest by row identity rather than the N that
  // arrived first. `finalize()` — called once per return path — is what produces the array that
  // leaves the module (traversal order under the cap, sorted top-N past it).
  const rowErrorCollector = createRowErrorCollector(options.rowErrorLimit)
  // D-C counters. `rowErrorsTotal` counts EVERY call to `addRowError`, including the ones the cap
  // refused an array slot; `rowErrorTypeTotals` does the same per type. Both are read only through
  // `rowErrorTruncationOf`, which returns `undefined` — and therefore mounts nothing — when the
  // expansion stayed under the cap.
  let rowErrorsTotal = 0
  const rowErrorTypeTotals = new Map()
  // F1c counters — values-free, reported through `makeSummary`'s two conditional keys.
  let duplicateSiblingsCollapsed = 0
  let rootsFilteredOut = 0
  let rootSelectionReport
  const rows = []
  // Zeroed the moment the block is enabled — so "enabled" and "the summary carries subtree counts"
  // are the same fact on every exit path, including `not_found` and an entry-read failure. Stays
  // `undefined` when the block is absent, which is what keeps the disabled summary byte-identical.
  const subtreeCounters = plan.projectSubtree
    ? {
      nodesVisited: 0,
      nodesSkippedAlreadyVisited: 0,
      rootsDiscovered: 0,
      rootsExpanded: 0,
      rootsSkippedAlreadyExpanded: 0,
      rootsWithoutChildren: 0,
      rootQuantitySource: { orderDetail: 0, subtreeDefault: 0 },
    }
    : undefined
  // The side channel, keyed by part number — see MISSING_COMPONENT_DETAIL_LIMIT's header. Three
  // structures, because three different questions have to stay answerable:
  //   * `missingComponents`        the DETAIL that leaves this module, at most one entry per distinct
  //                               part number and at most MISSING_COMPONENT_DETAIL_LIMIT of them;
  //   * `missingComponentParents`  the distinct parents per retained part (a Set, so `parentCount`
  //                               counts places-it-is-wanted rather than probes);
  //   * `missingComponentIds`      EVERY distinct part number probed, capped by nothing, so the
  //                               reported `distinctCount` is the truth and not the page size.
  const missingComponents = []
  const missingComponentIndex = new Map()
  const missingComponentParents = new Map()
  const missingComponentIds = new Set()

  // R67 ③ — OPT-IN. `readConcurrency` absent => no engine and the literal pre-R67 `read` below.
  // Present => clamped by `normalizeReadConcurrency` (1–8, non-numeric => 4) and every read of the run
  // goes through one engine; 1 is the serial walk with counters, >1 adds the read-ahead.
  const readEngine = input.readConcurrency === undefined
    ? null
    : createPlmReadAheadEngine({
      adapter: sourceAdapter,
      plan,
      concurrency: normalizeReadConcurrency(input.readConcurrency),
      options,
      readStats,
    })
  if (readEngine) {
    run.readEngine = readEngine
    run.now = () => options.now()
    run.startedAt = options.now()
  }
  const read = readEngine
    ? (object, filters, entry) => readEngine.read(object, filters, entry)
    : (object, filters) => readAll(sourceAdapter, object, filters, options, readStats)
  // R67 ③ — THE READ-AHEAD RULES. Each MIRRORS the walk step whose reads it issues early (the same
  // pre-checks, in the same order) and each is ADVISORY: the walk claims an entry only when its key is
  // exactly the read it is about to make, so a rule that drifted costs a query, never an answer.
  // `readAhead` is false on every serial run, so none of these is ever called there.
  //
  // POSITIONS (scheduling only, see `comparePositions`): order-module read-aheads [0, n] in creation
  // order; selected root i [1, i]; a node at P reads its head at [P, 0], head k's detail list at
  // [P, 1, k, 0], that list's child j's part at [P, 1, k, 1, j, 0], and child j's own reads under
  // [P, 1, k, 1, j, 1]; a sibling set the walk had to start itself (no node read-ahead) [2, n].
  const readAhead = Boolean(readEngine && readEngine.concurrent)
  let orderModulePositions = 0
  let walkStartedPositions = 0
  // The bomHead read for a component — ONE definition, used by `expandChildren` itself and by the
  // read-ahead, so the two cannot build different filters for the same node.
  function bomHeadFiltersFor(componentSourceId, sourceVersion) {
    const filters = { [plan.bomHead.parentPartField]: componentSourceId }
    if (plan.bomHead.versionField && !isBlank(sourceVersion)) {
      filters[plan.bomHead.versionField] = sourceVersion
    }
    return filters
  }
  function readDetailUnit(detail) {
    return plan.bomDetail.designUnitField ? readField(detail, plan.bomDetail.designUnitField) : undefined
  }
  // 预读与正式遍历按同一组源列去重,本层用量均已过 parseQuantity('1' 与 1 相同)。
  function siblingKeyForPart(parentComponentCode, partRow, rawQuantity, detailUnit) {
    const nameAndSpec = readField(partRow, plan.part.nameField)
    return siblingDedupeKey({
      parentComponentCode,
      componentCode: readField(partRow, plan.part.codeField),
      nameAndSpec,
      material: readField(partRow, plan.part.materialField),
      rawQuantity,
      detailUnit: resolveDesignUnit(plan, partRow, detailUnit),
      spec: plan.part.specField ? resolvePartSpec(nameAndSpec, readField(partRow, plan.part.specField)) : undefined,
    })
  }
  // A node the walk is going to descend into, described by exactly what `expandChildren` reads off
  // its row: the component id and version (its bomHead filter), its 图号 (the parent half of its
  // children's dedupe key), its total (quantity checks), depth (max_depth) and path (cycle checks).
  function nodeInfoOf(row, pathTokens, position, product) {
    return {
      componentSourceId: row.componentSourceId,
      sourceVersion: row.sourceVersion,
      componentCode: row.componentCode,
      product,
      depth: row.depth,
      pathTokens,
      position,
    }
  }
  // A node: its bomHead read now; once that answers, one detail-list read per active head with a bom
  // id (unless `expandChildren` would refuse the node for depth); once a detail list answers, that
  // head's children (`readAheadSiblings`). The children of head k are deduped AFTER those of heads
  // 0..k-1 and against the same set — `expandChildren` keeps ONE dedupe set per parent across all of
  // its heads — which is what `previous` sequences.
  function readAheadNode(info) {
    const head = readEngine.prefetch(plan.bomHead.object, bomHeadFiltersFor(info.componentSourceId, info.sourceVersion), info.position.concat(0))
    if (!head) return null
    const heads = head.outcome.then((outcome) => {
      if (!outcome || outcome.error || !Array.isArray(outcome.rows) || info.depth + 1 > options.maxDepth) return []
      const keys = new Set()
      let previous = Promise.resolve()
      return outcome.rows
        .filter((row) => isActiveBomHead(row, plan.bomHead.activeField))
        .map((row, headIndex) => {
          const bomId = readField(row, plan.bomHead.bomIdField)
          if (isBlank(bomId)) return undefined
          const detail = readEngine.prefetch(
            plan.bomDetail.object,
            { [plan.bomDetail.bomParentField]: bomId },
            info.position.concat(1, headIndex, 0),
          )
          if (!detail) return undefined
          const after = previous
          const siblings = detail.outcome.then((detailOutcome) => {
            if (!detailOutcome || detailOutcome.error || !Array.isArray(detailOutcome.rows) || detailOutcome.rows.length === 0) return null
            return readAheadSiblings(info, detailOutcome.rows, keys, after, info.position.concat(1, headIndex, 1))
          }).catch(() => null)
          previous = siblings.then((created) => (created ? created.decided : after))
          return { detail, siblings }
        })
    }).catch(() => [])
    return { head, heads, position: info.position }
  }
  // One head's children: every child's part read now (the walk's own pre-checks, stopping where its
  // cycle refusal would stop the run), then — in detail order, after `chainStart`, against `keys` —
  // the node read-ahead of each child the walk will actually descend into. A dedupe-collapsed, missing
  // or ambiguous part gets none, which is what keeps a run with no global error waste-free.
  function readAheadSiblings(info, details, keys, chainStart, position, graph) {
    const nextDepth = info.depth + 1
    const parts = []
    const nodes = []
    let live = true
    let chain = Promise.resolve(chainStart)
    for (let index = 0; index < details.length; index += 1) {
      const detail = details[index]
      const childSourceId = toKey(readField(detail, plan.bomDetail.componentIdField))
      if (childSourceId === null) continue
      if (info.pathTokens.includes(childSourceId)) break
      const qty = parseQuantity(readField(detail, plan.bomDetail.quantityField), {
        field: plan.bomDetail.quantityField,
        depth: nextDepth,
        relation: 'child',
      }, info.product)
      if (!qty.ok) continue
      // A folder graph can reach the same part from several siblings. Share one part read
      // and leave descent to the first visit, which also checks ancestry.
      if (graph && (graph.parts.has(childSourceId) || graph.pending.has(childSourceId))) continue
      const part = readEngine.prefetch(plan.part.object, { [plan.part.idField]: childSourceId }, position.concat(index, 0))
      if (!part) break
      if (graph) {
        graph.pending.set(childSourceId, part)
        continue
      }
      parts[index] = part
      chain = chain.then(async () => {
        if (!live) return null
        const outcome = await part.outcome
        if (!outcome || outcome.error || !Array.isArray(outcome.rows)) {
          // The walk throws on this part (or speculation stopped): nothing after it gets a read-ahead.
          live = false
          return null
        }
        const candidates = matchesByField(outcome.rows, plan.part.idField, childSourceId)
        if (candidates.length !== 1) return null
        const partRow = candidates[0]
        const relation = plan.bomDetail.relationshipIdField ? relationshipIdentity(detail, plan.bomDetail) : null
        if (plan.bomDetail.relationshipIdField && !relation) return null
        const dedupeKey = relation ? relation.config : siblingKeyForPart(info.componentCode, partRow, qty.value, readDetailUnit(detail))
        if (keys.has(dedupeKey)) return null
        keys.add(dedupeKey)
        const componentSourceId = toKey(readField(partRow, plan.part.idField))
        if (componentSourceId === null) return null
        return readAheadNode({
          componentSourceId,
          sourceVersion: plan.part.versionField ? readField(partRow, plan.part.versionField) : undefined,
          componentCode: plan.part.codeField ? readField(partRow, plan.part.codeField) : undefined,
          product: qty.product,
          depth: nextDepth,
          pathTokens: info.pathTokens.concat(childSourceId),
          position: position.concat(index, 1),
        })
      }).catch(() => {
        live = false
        return null
      })
      nodes[index] = chain
    }
    // `decided` settles once every dedupe decision above is made — the next head's chain starts there.
    return { part: (index) => parts[index], node: (index) => nodes[index], decided: chain }
  }
  // The sibling set of a node that had no read-ahead (or whose head's read-ahead produced none): the
  // walk starts it itself, against `siblingKeys` as the walk holds it at this point.
  function readAheadSiblingsFromWalk(parentRow, pathTokens, ahead, headIndex, details, siblingKeys, graph, product) {
    const nodePosition = ahead ? ahead.position : [2, walkStartedPositions++]
    return readAheadSiblings(
      nodeInfoOf(parentRow, pathTokens, nodePosition, product),
      details,
      new Set(siblingKeys),
      undefined,
      nodePosition.concat(1, headIndex, 1),
      graph,
    )
  }
  // The order module's two fan-outs: every order head's detail list, then every order line's part.
  function readAheadOrderDetails(orderHeads) {
    return orderHeads.map((orderHead) => {
      const orderId = readField(orderHead, plan.orderHead.idField)
      if (isBlank(orderId)) return undefined
      return readEngine.prefetch(plan.orderDetail.object, { [plan.orderDetail.orderIdField]: orderId }, [0, orderModulePositions++]) || undefined
    })
  }
  function readAheadRootParts(details) {
    return details.map((detail) => {
      const componentSourceId = toKey(readField(detail, plan.orderDetail.componentIdField))
      if (componentSourceId === null) return undefined
      const qty = parseQuantity(readField(detail, plan.orderDetail.quantityField), {
        field: plan.orderDetail.quantityField,
        depth: 0,
        relation: 'root',
      })
      if (!qty.ok) return undefined
      return readEngine.prefetch(plan.part.object, { [plan.part.idField]: componentSourceId }, [0, orderModulePositions++]) || undefined
    })
  }
  // The selected order roots, all at once: root selection already decided which ones the walk expands.
  function readAheadRoots(candidates) {
    return candidates.map((candidate, candidateIndex) => {
      const componentSourceId = toKey(readField(candidate.partRow, plan.part.idField))
      if (componentSourceId === null) return undefined
      return readAheadNode({
        componentSourceId,
        sourceVersion: candidate.sourceVersion,
        componentCode: candidate.componentCode,
        product: toDecimal(candidate.rawQuantity),
        depth: 0,
        pathTokens: candidate.pathTokens,
        position: [1, candidateIndex],
      }) || undefined
    })
  }
  const addGlobalError = (type, details = {}) => {
    errors.push({ type, ...details })
  }
  const addReadError = (err, object) => {
    const bounded = readLimitErrorDetails(err, object)
    if (bounded) {
      addGlobalError(bounded.type, bounded)
      return
    }
    // The read-only ORIGINAL CAUSE CLASS, kept alongside the message. `message` is dynamic and is
    // never allowed into evidence; `causeClass` is `error.code || error.name` — a symbolic token —
    // and it is the only thing a downstream seam can classify a driver failure by. Without it an
    // mssql request timeout is indistinguishable from any other failed read, and the B2a seam has to
    // call it "incomplete" when it is specifically "timed out".
    addGlobalError('read_failed', { object, causeClass: safeErrorCode(err), message: err && err.message })
  }
  // COUNT FIRST, OFFER SECOND (D-C). Every caller keeps being counted; only the SAMPLE is bounded.
  // The type key mirrors `makeSummary`'s `entry.type || entry.code` exactly, so the per-type totals
  // and `errorTypes` can never disagree about what a rowError's type is.
  const addRowError = (error) => {
    rowErrorsTotal += 1
    const type = isPlainObject(error) ? (error.type || error.code) : undefined
    if (type) rowErrorTypeTotals.set(type, (rowErrorTypeTotals.get(type) || 0) + 1)
    // X5. The collector decides what the cap keeps — the N smallest by row identity, so the same
    // SET of rowErrors retains the same N whatever order the source produced them in. The counters
    // above are updated BEFORE it and unconditionally, so `rowErrorsTotal` / `rowErrorTypeCounts`
    // stay true totals whether an entry took a slot, replaced one, or was refused.
    rowErrorCollector.add(error)
  }
  const rowErrorTruncation = () => rowErrorTruncationOf({
    total: rowErrorsTotal,
    retained: rowErrorCollector.size(),
    typeTotals: rowErrorTypeTotals,
  })
  // Deliberately separate from `addRowError`: the two payloads have different audiences and
  // different rules, and merging them is exactly the mistake this design exists to prevent.
  //
  // AGGREGATES AT THE POINT OF COLLECTION. Creating a part in PLM is a per-part job, so the unit of
  // this list is the part number, not the BOM position. A part number already retained keeps
  // counting no matter how many positions want it — the cap can cost the list a WHOLE PART, never a
  // wrong count for a part that is on it.
  const addMissingComponent = ({ componentSourceId, parentSourceId, bomId, path, depth }) => {
    missingComponentIds.add(componentSourceId)
    let entry = missingComponentIndex.get(componentSourceId)
    if (!entry) {
      // Only a NEW part number can be refused by the cap, and `missingComponentIds` has already
      // recorded it so `distinctCount` still counts it.
      if (missingComponents.length >= MISSING_COMPONENT_DETAIL_LIMIT) return
      // parent / bom / path / depth are the FIRST place this part was wanted, and stay so.
      entry = { componentSourceId, parentSourceId, bomId, path, depth, occurrenceCount: 0, parentCount: 0 }
      missingComponents.push(entry)
      missingComponentIndex.set(componentSourceId, entry)
      missingComponentParents.set(componentSourceId, new Set())
    }
    entry.occurrenceCount += 1
    const parents = missingComponentParents.get(componentSourceId)
    // `null` for the BOM root ("wanted directly by the order"), which is a distinct place a part is
    // wanted and is counted as one. It can never collide with a String() parent id.
    parents.add(parentSourceId === null || parentSourceId === undefined ? null : String(parentSourceId))
    entry.parentCount = parents.size
  }
  const pushRow = (row) => {
    if (rows.length + 1 > options.maxRows) {
      addGlobalError('max_rows_exceeded', { maxRows: options.maxRows })
      return false
    }
    rows.push(row)
    return true
  }

  let pathMatches = []
  try {
    // THE ENTRY READ, RE-FILTERED CLIENT-SIDE — the one read in this module that was not.
    //
    // Every other filtered read whose result decides WHICH PROJECT'S DATA we are looking at already
    // goes through `matchesByField`, because `readAll` RECORDS `filtersApplied` and never ENFORCES
    // it, and `bridge:legacy-sql-readonly` may legally answer with the whole table. This read was
    // the exception, and it is the most load-bearing one of all: its rows ARE the project — they
    // seed the order loop's folder-node lookups AND the subtree segment's BFS.
    //
    // Unfiltered, a single say-anything source turns every other project's directory node into a
    // depth-0 node of THIS project, and the resulting rows land as this project's stock-preparation
    // lines with `status: expanded`, `valid: true`, `errors: []` — a clean bill of health on
    // cross-project data, with `dataScopeRef` still naming the one project the request asked for.
    //
    // Filtering HERE rather than in the subtree segment is deliberate: one clean `pathMatches`
    // serves both root segments, and the order path — which had the identical exposure before this
    // change — is closed by the same line. Against a source that applies its filters, this is a
    // no-op; the behaviour only differs against a source that lied.
    const pathExAttrRows = await read(plan.pathExAttr.object, { [plan.pathExAttr.matchField]: projectNo })
    pathMatches = matchesByField(pathExAttrRows, plan.pathExAttr.matchField, projectNo)
  } catch (err) {
    addReadError(err, plan.pathExAttr.object)
    // X5: materialised ONCE and threaded on, so the result and the summary built from it are the
    // same array rather than two independently-sorted copies.
    const rowErrors = rowErrorCollector.finalize()
    return failureResult({
      projectNoPresent: true,
      matchField: plan.matchField,
      rows,
      errors,
      rowErrors,
      missingComponents,
      missingComponentDistinctCount: missingComponentIds.size,
      readStats,
      rootMatches: 0,
      maxDepth: options.maxDepth,
      maxRows: options.maxRows,
      maxPages: options.maxPages,
      maxReadCount: options.maxReadCount,
      maxElapsedMs: options.maxElapsedMs,
      subtree: subtreeCounters,
      rowErrorTruncation: rowErrorTruncation(),
    })
  }

  if (pathMatches.length === 0) {
    return {
      valid: true,
      status: 'not_found',
      rows: [],
      errors: [],
      rowErrors: [],
      missingComponents: [],
      missingComponentDistinctCount: 0,
      summary: makeSummary({
        projectNoPresent: true,
        matchField: plan.matchField,
        status: 'not_found',
        rowsExpanded: 0,
        rootMatches: 0,
        maxDepth: options.maxDepth,
        maxRows: options.maxRows,
        maxPages: options.maxPages,
        maxReadCount: options.maxReadCount,
        maxElapsedMs: options.maxElapsedMs,
        readStats,
        errors: [],
        rowErrors: [],
        subtree: subtreeCounters,
        // NO `rowErrorTruncation` here, and that is not an omission: this is the ONE `makeSummary`
        // call site reached before `addRowError` can have run even once (the project-number lookup
        // came back empty, so nothing was expanded), which is why `rowErrors` is a hardcoded `[]`
        // two lines up. Threading the counters would mount nothing. The other two call sites are
        // both downstream of expansion and MUST thread it — do not copy this exception into one.
      }),
    }
  }

  // `locus` is the W3a context for the missing-component side channel ONLY: the parent, the BOM head
  // and the path this probe happened under. It never reaches `addRowError` — the rowError payload is
  // frozen at `{type, field, depth}` and a test pins its `Object.keys()`.
  //
  // `ambiguous_component` gets NO such channel, deliberately. Two candidate rows for one part id is a
  // SOURCE DATA defect nobody on the floor can fix by creating a part, so naming the part would put a
  // customer value on the wire for no operator action — and every value-bearing key is a leak surface
  // that has to earn its keep.
  // Batch-refresh step 2b: which way the LAST `readPart` went, for the demand recorder only (a read
  // that returns `undefined` is either a missing or an ambiguous part, and the evidence names which).
  let lastPartOutcome
  async function readPart(componentSourceId, depth, locus = {}, entry, graph) {
    lastPartOutcome = undefined
    let candidates = graph?.parts.get(componentSourceId)
    if (!candidates) {
      const matches = await read(plan.part.object, { [plan.part.idField]: componentSourceId }, entry)
      candidates = matchesByField(matches, plan.part.idField, componentSourceId)
      graph?.parts.set(componentSourceId, candidates)
    }
    // A missing or ambiguous part makes no edge. Report it only on the real path(s) below.
    if (graph?.indexing) return candidates.length === 1 ? candidates[0] : undefined
    if (candidates.length > 1) {
      lastPartOutcome = 'part_ambiguous'
      addRowError({ type: 'ambiguous_component', field: plan.part.idField, depth })
      return undefined
    }
    const row = candidates[0]
    if (!row) {
      lastPartOutcome = 'part_missing'
      addRowError({ type: 'missing_component', field: plan.part.idField, depth })
      addMissingComponent({
        componentSourceId,
        parentSourceId: locus.parentSourceId === undefined ? null : locus.parentSourceId,
        bomId: locus.bomId === undefined ? null : locus.bomId,
        path: locus.path === undefined ? null : locus.path,
        depth,
      })
      return undefined
    }
    return row
  }

  async function expandChildren(parentRow, pathTokens, ahead, parentRelationshipConfigs = [], graph, product) {
    if (errors.length > 0) return
    const parentSourceId = parentRow.componentSourceId
    const nextDepth = parentRow.depth + 1
    const node = graph?.nodes.get(parentSourceId)
    const indexing = graph?.indexing
    // The folder index only checks individual edges. Demand is known on replay.
    if (!indexing && parentRow.depth === 0) product = toDecimal(parentRow.totalQuantity)
    const replay = node && !indexing
    if (replay) assertElapsedBudget(options, plan.bomHead.object)
    // F1c 同父去重 (老系统 iterHandle 686-693). ONE set PER PARENT, declared here rather than per
    // BOM head on purpose: 老系统 dedupes the parent's WHOLE child list, which it gets by
    // `parentId` — i.e. across every BOM head that named this parent. That is also exactly the
    // shape of 差异A (两条 active bomHead 让同一个子件以相同 pathTokens 重复入行,banner :72-78
    // 自承): the second head's identical child now collapses into the first head's row instead of
    // producing a second row the conflict planner cannot even see as related.
    //
    // 老系统的重复节点整个不进 `iterHandle`。只展开首条的子树,因此要在去重前区分规格。
    const siblingKeys = new Set()
    const siblingRelationshipIds = new Set()
    const headFilters = bomHeadFiltersFor(parentSourceId, parentRow.sourceVersion)
    let heads
    try {
      heads = replay ? node.heads : (await read(plan.bomHead.object, headFilters, ahead && ahead.head)).filter((head) => isActiveBomHead(head, plan.bomHead.activeField))
    } catch (err) {
      addReadError(err, plan.bomHead.object)
      return
    }
    if (nextDepth > options.maxDepth && heads.length > 0) {
      addGlobalError('max_depth_exceeded', { maxDepth: options.maxDepth, parentDepth: parentRow.depth })
      return
    }
    if (indexing) node.heads = heads
    // R67 ③ — what this node's read-ahead issued off this very head read: one slot per active head, in
    // this order, each `{ detail, siblings }` (`undefined` where there is none).
    //
    // LIVENESS. Every read-ahead promise this function awaits — `ahead.heads`, `headAhead.siblings`,
    // `siblingAheads.node(i)` — depends only on entries the walk has ALREADY claimed (this node's head,
    // this head's detail list, the parts of the children before `i`, and the same for earlier heads),
    // and a claimed entry runs on the urgent lane, which the lead cap never pauses; a wrong guess is
    // dropped at the claim. Awaiting read-ahead state the walk did not claim could wait forever — the
    // concurrency suite's virtual source fails such a run with a deadlock error rather than hanging.
    const headAheads = ahead ? await ahead.heads : undefined
    for (const [headIndex, head] of heads.entries()) {
      const headAhead = headAheads ? headAheads[headIndex] : undefined
      if (errors.length > 0) return
      const bomId = readField(head, plan.bomHead.bomIdField)
      if (isBlank(bomId)) {
        if (!indexing) addRowError({ type: 'missing_bom_id', field: plan.bomHead.bomIdField, depth: parentRow.depth })
        continue
      }
      let details
      try {
        details = replay ? node.details[headIndex] : await read(plan.bomDetail.object, { [plan.bomDetail.bomParentField]: bomId }, headAhead && headAhead.detail)
      } catch (err) {
        addReadError(err, plan.bomDetail.object)
        return
      }
      if (indexing) node.details[headIndex] = details
      if (details.length === 0) {
        if (!indexing) addRowError({
          type: 'missing_child_bom',
          field: plan.bomDetail.bomParentField,
          depth: nextDepth,
        })
        continue
      }
      // R67 ③ — this head's children, read ahead: the ones the node's read-ahead already started, or —
      // when there were none — started now, against `siblingKeys` as the walk holds it at this point
      // (every earlier head's children already deduped), which is what the walk will test against.
      let siblingAheads
      if (readAhead && !replay) {
        siblingAheads = (headAhead && await headAhead.siblings)
          || readAheadSiblingsFromWalk(parentRow, pathTokens, ahead, headIndex, details, siblingKeys, graph, product)
      }
      for (const [detailIndex, detail] of details.entries()) {
        if (errors.length > 0) return
        const relation = plan.bomDetail.relationshipIdField ? relationshipIdentity(detail, plan.bomDetail) : null
        if (plan.bomDetail.relationshipIdField) {
          if (!relation || siblingRelationshipIds.has(relation.id) || siblingKeys.has(relation.config)) {
            addGlobalError(relation ? 'ambiguous_bom_relationship' : 'missing_bom_relationship', { depth: nextDepth })
            return
          }
          siblingRelationshipIds.add(relation.id)
          siblingKeys.add(relation.config)
        }
        const childSourceId = toKey(readField(detail, plan.bomDetail.componentIdField))
        if (childSourceId === null) {
          if (!indexing) addRowError({ type: 'missing_component_source_id', field: plan.bomDetail.componentIdField, depth: nextDepth })
          continue
        }
        if (pathTokens.includes(childSourceId)) {
          addGlobalError('cycle_detected', { depth: nextDepth })
          return
        }
        const qty = parseQuantity(readField(detail, plan.bomDetail.quantityField), {
          field: plan.bomDetail.quantityField,
          depth: nextDepth,
          relation: 'child',
        }, product)
        if (!qty.ok) {
          if (!indexing) addRowError(qty.error)
          continue
        }
        const childTokens = pathTokens.concat(childSourceId)
        const partRow = await readPart(childSourceId, nextDepth, {
          parentSourceId,
          bomId,
          path: makePath(childTokens),
        }, graph ? graph.pending.get(childSourceId) : siblingAheads && siblingAheads.part(detailIndex), graph)
        if (!partRow) continue
        const detailUnit = readDetailUnit(detail)
        if (!relation) {
          const dedupeKey = siblingKeyForPart(parentRow.componentCode, partRow, qty.value, detailUnit)
          if (siblingKeys.has(dedupeKey)) {
            if (!indexing) duplicateSiblingsCollapsed += 1
            continue
          }
          siblingKeys.add(dedupeKey)
        }
        if (indexing) {
          // Only a detail that survives all checks and sibling deduplication produces a child.
          // Each accepted edge requires at least one row in addition to the root.
          graph.edgeCount += 1
          if (rows.length + graph.edgeCount >= options.maxRows) {
            addGlobalError('max_rows_exceeded', { maxRows: options.maxRows })
            return
          }
          graph.children.add(childSourceId)
          await indexPart(graph, childSourceId, partRow, childTokens)
          continue
        }
        const configs = relation ? [...parentRelationshipConfigs, relation.config] : undefined
        const rowResult = rowFromPart(plan, {
          projectNo,
          parentSourceId,
          pathTokens: childTokens,
          occurrence: relation ? { relation, configs, parentKey: parentRow.idempotencyKey } : undefined,
          depth: nextDepth,
          partRow,
          rawQuantity: qty.value,
          totalQuantity: qty.total,
          active: true,
          sortLine: plan.bomDetail.sortField ? readField(detail, plan.bomDetail.sortField) : undefined,
          detailUnit,
          extFieldMapping,
        })
        if (rowResult.error) {
          addRowError(rowResult.error)
          continue
        }
        if (rowResult.extErrors) rowResult.extErrors.forEach(addRowError)
        if (!pushRow(rowResult.row)) return
        await expandChildren(rowResult.row, childTokens, siblingAheads ? await siblingAheads.node(detailIndex) : undefined,
          configs, graph, qty.product)
      }
    }
  }

  // Cache source answers once per part. Only the walk from retained roots records row errors,
  // missing-component paths and duplicate counts, once for every occurrence of a shared part.
  async function indexPart(graph, componentSourceId, partRow, pathTokens) {
    // expandChildren checks the current ancestry for cycles before this lookup.
    if (graph.nodes.has(componentSourceId)) return
    if (rows.length + graph.nodes.size >= options.maxRows) {
      addGlobalError('max_rows_exceeded', { maxRows: options.maxRows })
      return
    }
    graph.nodes.set(componentSourceId, { details: [] })
    await expandChildren({
      componentSourceId, depth: pathTokens.length - 1,
      componentCode: readField(partRow, plan.part.codeField),
      sourceVersion: readField(partRow, plan.part.versionField),
    }, pathTokens, undefined, [], graph)
  }

  async function indexSubtreeCandidates(candidates) {
    const graph = {
      indexing: true, edgeCount: 0, parts: new Map(), pending: new Map(), nodes: new Map(), children: new Set(),
    }
    for (const id of candidates) {
      if (errors.length) break
      if (graph.nodes.has(id)) continue
      const partRow = await readPart(id, 0, {}, undefined, graph)
      if (partRow) await indexPart(graph, id, partRow, [id])
    }
    graph.indexing = false
    return graph
  }

  /**
   * BREADTH-FIRST over the project's FOLDER subtree, returning the `part_id`s of the BOM heads that
   * hang off it — in discovery order, de-duplicated.
   *
   * Returns `null` when the traversal refused (cycle / node ceiling / root ceiling). A refusal is a
   * GLOBAL error by then, so the caller must not treat `null` as "no roots".
   *
   * Two properties do the safety work, and both are testable by making the source misbehave:
   *
   *   RE-FILTERING. Both reads THIS function issues — child nodes by parent, heads by folder node —
   *   go through `matchesByField` before anything is believed, and the SEEDS are covered by the
   *   same discipline one level up (`pathMatches` is re-filtered at the entry read). A source
   *   answering `filtersApplied: false` hands back the WHOLE table; without those filters the first
   *   hop would adopt every folder node in the catalog as this project's child and then read other
   *   projects' BOM heads under this project's authorization, with `dataScopeRef` still naming the
   *   one project the request asked for. The reads `expandChildren` makes for each discovered root
   *   are the order path's reads, shared verbatim; the page loop holds their rows to their own
   *   filter (see the banner and `readPages`).
   *
   *   TERMINATION, and the difference between a LOOP and a RE-VISIT. These are two different facts
   *   and they get two different answers:
   *
   *     A LOOP is a node that is its own ancestor — the parent chain that led here comes back to
   *     this node. That is a mis-shaped directory whose traversal cannot terminate on its own, and
   *     it is refused: `subtree_cycle_detected`, global, fail-closed. Each queue item therefore
   *     carries its ANCESTOR CHAIN (bounded by `maxSubtreeDepth` <= 4, so it is a 4-element array,
   *     not a data structure worth optimizing).
   *
   *     A RE-VISIT is a node reached a second time by a DIFFERENT branch: a DAG-shaped directory
   *     where two folders share a child, or — the case that matters most — a project whose
   *     pathExAttr rows name BOTH an ancestor and one of its descendants, which is an ordinary
   *     directory shape and not a fault at all. It is SKIPPED (its heads were already collected the
   *     first time) and COUNTED as `nodesSkippedAlreadyVisited`. Refusing it would kill the entire
   *     pull — the ALREADY-COMPLETED order path included — over a perfectly well-formed directory.
   */
  const subtreeRootNodeIds = new Map()
  async function discoverSubtreeRoots(seedPathIds, subtree, counters) {
    // Membership is decided AT ENQUEUE, not at dequeue. Deciding it at dequeue is functionally
    // identical but lets one node enter the queue once per PARENT EDGE pointing at it, so a
    // pathInfo table with many rows naming the same child (duplicates, a wide DAG) inflates the
    // queue to `pageLimit * maxPages` entries per visited node while doing exactly the same work.
    // The structural ceilings bound the WORK, not that array. Enqueueing each node at most once
    // bounds both. BFS is FIFO, so the first enqueue of a node is always its minimum depth and
    // dropping the later ones cannot cost a child.
    const queued = new Set(seedPathIds)
    const roots = []
    const rootsSeen = new Set()
    const queue = seedPathIds.map((nodeId) => ({ nodeId, depth: 0, ancestors: [] }))

    while (queue.length > 0) {
      if (errors.length > 0) return null
      const { nodeId, depth, ancestors } = queue.shift()
      if (counters.nodesVisited >= subtree.maxSubtreeNodes) {
        addGlobalError(SUBTREE_NODE_LIMIT_EXCEEDED_ERROR_TYPE, {
          object: plan.pathInfo.object,
          maxSubtreeNodes: subtree.maxSubtreeNodes,
        })
        return null
      }
      counters.nodesVisited += 1

      // The heads hanging off THIS node. `includeSelf` decides whether the project node itself is
      // asked; every deeper node always is.
      if (depth > 0 || subtree.includeSelf) {
        const headRows = await read(plan.bomHead.object, { [subtree.bomHead.pathIdField]: nodeId })
        const heads = matchesByField(headRows, subtree.bomHead.pathIdField, nodeId)
          .filter((head) => isActiveBomHead(head, plan.bomHead.activeField))
        for (const head of heads) {
          const rootSourceId = toKey(readField(head, plan.bomHead.parentPartField))
          if (rootSourceId === null) continue
          // ONE ROOT PER PART, not one per head. A part with two heads (a measured customer shape)
          // would otherwise become two roots whose idempotencyKeys are byte-identical, which the
          // conflict planner groups and HOLDS — turning the whole plan into manual_confirm.
          if (rootsSeen.has(rootSourceId)) continue
          rootsSeen.add(rootSourceId)
          if (roots.length >= subtree.maxSubtreeRoots) {
            addGlobalError(SUBTREE_ROOT_LIMIT_EXCEEDED_ERROR_TYPE, {
              object: plan.bomHead.object,
              maxSubtreeRoots: subtree.maxSubtreeRoots,
            })
            return null
          }
          roots.push(rootSourceId)
          // Batch-refresh step 2b: the folder node a subtree root hangs off, for the recorder only.
          if (demand) subtreeRootNodeIds.set(rootSourceId, nodeId)
        }
      }

      if (depth >= subtree.maxSubtreeDepth) continue
      const childRows = await read(plan.pathInfo.object, { [subtree.pathInfo.parentIdField]: nodeId })
      const children = matchesByField(childRows, subtree.pathInfo.parentIdField, nodeId)
      const childAncestors = ancestors.concat(nodeId)
      for (const child of children) {
        const childId = toKey(readField(child, plan.pathInfo.idField))
        if (childId === null) continue
        // ORDER MATTERS: the ancestor test comes FIRST. A node on this branch's own chain is a
        // LOOP — descending would walk that chain forever — and it is refused whether or not some
        // other branch has already queued it. `childAncestors` includes `nodeId`, so a
        // self-referencing node (the simplest and commonest form) is caught by the same test.
        if (childAncestors.includes(childId)) {
          addGlobalError(SUBTREE_CYCLE_DETECTED_ERROR_TYPE, {
            object: plan.pathInfo.object,
            depth: depth + 1,
          })
          return null
        }
        // Not a loop, but already spoken for: a DAG merge, a duplicate parent row, or a seed that
        // is this node's ancestor. Counted and dropped — never re-queued, so redundant parent edges
        // cost a counter increment rather than a queue slot.
        if (queued.has(childId)) {
          counters.nodesSkippedAlreadyVisited += 1
          continue
        }
        queued.add(childId)
        queue.push({ nodeId: childId, depth: depth + 1, ancestors: childAncestors })
      }
    }
    return roots
  }

  // ---- FIRST ROOT SEGMENT: the order module, in TWO PHASES since F1c -------------------------
  //
  // 老系统 `doGetAllBomInfo` 1046-1095 决定哪些订单行当根,决定的依据是**整个项目的订单 BOM 行
  // 集合**(`selectBomFromBomOrderByProductCode` 一次取全量,再挑总图/钣金)。一条行是不是根,
  // 取决于同一批里有没有别的行 —— 所以在这条管线上,「读一行展开一行」的老形状表达不了这条规则。
  //
  // 于是订单段拆成两段:先把候选根**读齐**(路径 -> 订单头 -> 订单明细 -> 部件行),再按老系统规则
  // 选根,最后才展开。读的对象、过滤器、每行的错误分类一个没变,变的只有顺序:所有根的 part 读
  // 现在都发生在第一次 bomHead 读之前。预算(maxReadCount/maxElapsedMs)仍由同一个 `read` 记账,
  // 超了仍是全局错误 -> status failed -> canApply false。
  const rootCandidates = []
  try {
    for (const pathRow of pathMatches) {
      if (errors.length > 0) break
      const pathId = readField(pathRow, plan.pathExAttr.pathIdField)
      if (isBlank(pathId)) {
        if (demand) demand.pathNode(pathId, 'missing_path_id')
        addRowError({ type: 'missing_path_id', field: plan.pathExAttr.pathIdField, depth: 0 })
        continue
      }
      const pathInfoMatches = await read(plan.pathInfo.object, { [plan.pathInfo.idField]: pathId })
      const pathInfoCandidates = matchesByField(pathInfoMatches, plan.pathInfo.idField, pathId)
      if (pathInfoCandidates.length > 1) {
        if (demand) demand.pathNode(pathId, 'ambiguous_path')
        addRowError({ type: 'ambiguous_path', field: plan.pathInfo.idField, depth: 0 })
        continue
      }
      if (!pathInfoCandidates[0]) {
        if (demand) demand.pathNode(pathId, 'missing_path')
        addRowError({ type: 'missing_path', field: plan.pathInfo.idField, depth: 0 })
        continue
      }
      if (demand) demand.pathNode(pathId, 'ok')
      const orderHeads = await read(plan.orderHead.object, { [plan.orderHead.pathIdField]: pathId })
      if (demand) demand.orderHeadsRead(orderHeads.length)
      const orderDetailAheads = readAhead ? readAheadOrderDetails(orderHeads) : undefined
      for (const [orderHeadIndex, orderHead] of orderHeads.entries()) {
        if (errors.length > 0) break
        const orderId = readField(orderHead, plan.orderHead.idField)
        // The order-head id: read here and, before step 2b, used only as the detail filter below.
        if (demand) demand.orderHead(orderId)
        if (isBlank(orderId)) {
          addRowError({ type: 'missing_order_id', field: plan.orderHead.idField, depth: 0 })
          continue
        }
        const details = await read(plan.orderDetail.object, { [plan.orderDetail.orderIdField]: orderId }, orderDetailAheads && orderDetailAheads[orderHeadIndex])
        if (demand) demand.orderLinesRead(details.length)
        const rootPartAheads = readAhead ? readAheadRootParts(details) : undefined
        for (const [detailIndex, detail] of details.entries()) {
          if (errors.length > 0) break
          const componentSourceId = toKey(readField(detail, plan.orderDetail.componentIdField))
          if (componentSourceId === null) {
            if (demand) demand.orderLine({ detail, componentSourceId })
            addRowError({ type: 'missing_component_source_id', field: plan.orderDetail.componentIdField, depth: 0 })
            continue
          }
          const qty = parseQuantity(readField(detail, plan.orderDetail.quantityField), {
            field: plan.orderDetail.quantityField,
            depth: 0,
            relation: 'root',
          })
          // Before the quantity refusal, so a line excluded for its quantity is still observed.
          if (demand) demand.orderLine({ detail, componentSourceId, quantity: qty })
          if (!qty.ok) {
            addRowError(qty.error)
            continue
          }
          const pathTokens = [componentSourceId]
          // The BOM root: the order detail names the part directly, so there is no parent and no BOM
          // head above it. Both are null rather than absent — the shape is uniform for the UI.
          const partRow = await readPart(componentSourceId, 0, {
            parentSourceId: null,
            bomId: null,
            path: makePath(pathTokens),
          }, rootPartAheads && rootPartAheads[detailIndex])
          if (!partRow) {
            if (demand) demand.orderLinePart(lastPartOutcome)
            continue
          }
          // PHASE 1 ends here: a candidate, not yet a row. 图号/版本 are read through the read
          // plan's declared part slots — the same two values 老系统 selects roots by.
          const candidate = {
            componentSourceId,
            componentCode: plan.part.codeField ? readField(partRow, plan.part.codeField) : undefined,
            sourceVersion: plan.part.versionField ? readField(partRow, plan.part.versionField) : undefined,
            partRow,
            rawQuantity: qty.value,
            sortLine: plan.orderDetail.sortField ? readField(detail, plan.orderDetail.sortField) : undefined,
            pathTokens,
          }
          rootCandidates.push(candidate)
          if (demand) demand.orderLinePart('found', candidate)
        }
      }
    }
  } catch (err) {
    const bounded = readLimitErrorDetails(err)
    if (bounded) addGlobalError(bounded.type, bounded)
    else addGlobalError('read_failed', { causeClass: safeErrorCode(err), message: err && err.message })
  }

  // PHASE 2 — 老系统根选择。PURE: no read, no row, just which candidates survive.
  const rootSelectionResult = selectOrderRootCandidates(rootCandidates, rootSelection)
  rootsFilteredOut = rootSelectionResult.droppedCount
  rootSelectionReport = rootSelectionResult.report
  // Batch-refresh step 2b — the decision per candidate, labelled by `explainRootSelection` (pure,
  // and it reads the decision off this result rather than re-deciding).
  if (demand) demand.rootSelection(rootCandidates, rootSelectionResult)

  // PHASE 3 — expansion, in candidate (read) order. Byte-identical to the pre-F1c loop body.
  try {
    // R67 ③ — every selected root's BOM head (and detail lists) read ahead at once.
    const rootAheads = readAhead ? readAheadRoots(rootSelectionResult.selected) : undefined
    for (const [candidateIndex, candidate] of rootSelectionResult.selected.entries()) {
      if (errors.length > 0) break
      const rowResult = rowFromPart(plan, {
        projectNo,
        parentSourceId: null,
        pathTokens: candidate.pathTokens,
        depth: 0,
        partRow: candidate.partRow,
        rawQuantity: candidate.rawQuantity,
        totalQuantity: candidate.rawQuantity,
        active: true,
        sortLine: candidate.sortLine,
        extFieldMapping,
      })
      if (rowResult.error) {
        if (demand) demand.rootRow(candidate, false)
        addRowError(rowResult.error)
        continue
      }
      if (rowResult.extErrors) rowResult.extErrors.forEach(addRowError)
      const pushed = pushRow(rowResult.row)
      if (demand) demand.rootRow(candidate, pushed)
      if (!pushed) break
      // The ONLY line the order loop gained, and it is a no-op unless the optional block is
      // configured. Counted HERE, where an order root is actually produced, rather than
      // re-derived later from `rows`: the subtree segment does not run on every exit path (an
      // early failure, a `not_found`), and a count derived there would report 0 order-sourced
      // roots for a run that produced several — the one number `rootQuantitySource` exists to
      // get right.
      if (subtreeCounters) subtreeCounters.rootQuantitySource.orderDetail += 1
      await expandChildren(rowResult.row, candidate.pathTokens, rootAheads && rootAheads[candidateIndex])
    }
  } catch (err) {
    const bounded = readLimitErrorDetails(err)
    if (bounded) addGlobalError(bounded.type, bounded)
    else addGlobalError('read_failed', { causeClass: safeErrorCode(err), message: err && err.message })
  }

  // ---- SECOND ROOT SEGMENT: the project's folder subtree (optional, off by default) ------------
  //
  // Everything above this line is the order path, unchanged to the character. Everything below runs
  // only when `plan.projectSubtree` exists, and only when the order path finished clean: after a
  // `max_rows_exceeded` or a `cycle_detected` the run is already failed, and continuing to read
  // would burn budget and re-push the same global error once per remaining root.
  //
  // Its own try/catch, INSIDE the function, for the reason the order loop has one: a read that
  // blows `maxReadCount`/`maxElapsedMs` throws, and an uncaught throw here would reject the whole
  // expansion into a 500 instead of the global error -> `status: failed` -> `canApply: false` this
  // design depends on.
  if (plan.projectSubtree && errors.length === 0) {
    const subtree = plan.projectSubtree
    // EVERY component this run has already expanded — roots AND children. See (2) in the banner:
    // de-duplicating only against order ROOTS leaves the common case (a part that is an order root's
    // child and a subtree root) producing two rows the planner cannot even see as related.
    const expandedComponentIds = new Set()
    for (const row of rows) {
      if (row.componentSourceId !== null && row.componentSourceId !== undefined) {
        expandedComponentIds.add(row.componentSourceId)
      }
    }
    try {
      // The project's folder nodes, taken from the pathExAttr rows the entry read ALREADY returned.
      // No extra read, and the order loop above is not touched to produce them.
      const seedPathIds = []
      for (const pathRow of pathMatches) {
        const pathId = toKey(readField(pathRow, plan.pathExAttr.pathIdField))
        if (pathId !== null && !seedPathIds.includes(pathId)) seedPathIds.push(pathId)
      }

      const discovered = await discoverSubtreeRoots(seedPathIds, subtree, subtreeCounters)
      if (discovered) {
        subtreeCounters.rootsDiscovered = discovered.length
        const candidates = discovered.filter((id) => !expandedComponentIds.has(id))
        const graph = candidates.length > 1 ? await indexSubtreeCandidates(candidates) : undefined
        // If a missing child is itself a candidate, count both probes but retain its first
        // concrete parent path in the missing-component list, as in a parent-first walk.
        // The source order is kept otherwise: it decides which of two equal siblings stays.
        if (graph) discovered.sort((a, b) => Number(graph.nodes.has(b)) - Number(graph.nodes.has(a)))
        for (const rootSourceId of discovered) {
          if (errors.length > 0) break
          if (expandedComponentIds.has(rootSourceId) || graph?.children.has(rootSourceId)) {
            if (demand) demand.subtreeRoot(rootSourceId, subtreeRootNodeIds.get(rootSourceId), true)
            subtreeCounters.rootsSkippedAlreadyExpanded += 1
            continue
          }
          if (demand) demand.subtreeRoot(rootSourceId, subtreeRootNodeIds.get(rootSourceId), false)
          const pathTokens = [rootSourceId]
          // W3a: the SUBTREE root, and it is a root in exactly the sense the order path's root is —
          // no parent above it, no BOM head that named it (the folder walk found it, not a BOM). Same
          // locus shape as the order root, so a missing subtree root reads identically in the
          // operator's list to a missing order root. Without this argument the sidecar would carry
          // the part number with a silently `null` parent/bom/path anyway, but by accident rather
          // than by statement — and `path` would be missing, which the UI's column expects.
          const partRow = await readPart(rootSourceId, 0, {
            parentSourceId: null,
            bomId: null,
            path: makePath(pathTokens),
          }, undefined, graph)
          if (!partRow) {
            if (demand) demand.subtreeRootPart(lastPartOutcome)
            continue
          }
          if (demand) {
            demand.subtreeRootPart('found', {
              componentCode: plan.part.codeField ? readField(partRow, plan.part.codeField) : undefined,
              sourceVersion: plan.part.versionField ? readField(partRow, plan.part.versionField) : undefined,
            })
          }
          const rowResult = rowFromPart(plan, {
            projectNo,
            parentSourceId: null,
            pathTokens,
            depth: 0,
            partRow,
            rawQuantity: SUBTREE_ROOT_DEFAULT_QUANTITY,
            totalQuantity: SUBTREE_ROOT_DEFAULT_QUANTITY,
            active: true,
            extFieldMapping,
          })
          if (rowResult.error) {
            if (demand) demand.subtreeRootRow(false)
            addRowError(rowResult.error)
            continue
          }
          if (rowResult.extErrors) rowResult.extErrors.forEach(addRowError)
          const pushed = pushRow(rowResult.row)
          if (demand) demand.subtreeRootRow(pushed)
          if (!pushed) break
          subtreeCounters.rootsExpanded += 1
          subtreeCounters.rootQuantitySource.subtreeDefault += 1
          const rowsBefore = rows.length
          await expandChildren(rowResult.row, pathTokens, undefined, [], graph)
          // A root whose head SysVer does not match its part's SysVer gets NO children, because
          // `expandChildren` reads bomHead filtered by the part's version. Counted rather than
          // silent, so "we pulled six bare roots" is a number in evidence and not a surprise.
          if (rows.length === rowsBefore) subtreeCounters.rootsWithoutChildren += 1
        }
        // The index sees individual edges. A cumulative quantity can still reject a path
        // during replay. Only after every parent has run can we rule out another valid path.
        if (graph && errors.length === 0) {
          const unexpanded = new Set(candidates.filter((id) => graph.children.has(id)))
          for (const row of rows) unexpanded.delete(row.componentSourceId)
          if (unexpanded.size > 0) addGlobalError(SUBTREE_ROOT_NOT_EXPANDED_ERROR_TYPE)
        }
      }
    } catch (err) {
      const bounded = readLimitErrorDetails(err)
      if (bounded) addGlobalError(bounded.type, bounded)
      else addGlobalError('read_failed', { causeClass: safeErrorCode(err), message: err && err.message })
    }
  }

  // `rowErrorsTotal`, not `rowErrors.length`: a project whose rowErrors were ALL past the cap is
  // still a failed project. (Unreachable today — the cap is 5000 and the array fills before it
  // overflows — but the status must follow the truth, not the retained sample.)
  const status = errors.length > 0 || rowErrorsTotal > 0 ? 'failed' : 'expanded'
  // X5: the retained sample, materialised once for both the result and its summary.
  const rowErrors = rowErrorCollector.finalize()
  return {
    valid: status === 'expanded',
    status,
    rows,
    errors,
    rowErrors,
    // Same on the bounded (large-BOM) path, which reaches this return with its scale error in
    // `errors`: the keys are always present, empty/zero when nothing was missing.
    missingComponents,
    missingComponentDistinctCount: missingComponentIds.size,
    summary: makeSummary({
      projectNoPresent: true,
      matchField: plan.matchField,
      status,
      rowsExpanded: rows.length,
      rootMatches: pathMatches.length,
      maxDepth: options.maxDepth,
      maxRows: options.maxRows,
      maxPages: options.maxPages,
      maxReadCount: options.maxReadCount,
      maxElapsedMs: options.maxElapsedMs,
      readStats,
      errors,
      rowErrors,
      subtree: subtreeCounters,
      rowErrorTruncation: rowErrorTruncation(),
      duplicateSiblingsCollapsed,
      rootsFilteredOut,
      rootSelectionReport,
    }),
  }
}

/**
 * W3a — THE OPERATOR-FACING MISSING-COMPONENT LIST. Values-BEARING, and the only function in this
 * module that is.
 *
 * Deliberately NOT built on `summarizeBomExpansionForEvidence`, and deliberately not called by it:
 * that one is the values-free projection every evidence stanza, audit row and ledger entry rides on,
 * and the single most valuable property it has is that no part number can reach it. Sharing code
 * between the two is how that property gets lost in a later refactor, so they share none.
 *
 * ONE ROW PER PART NUMBER, not per probe — and the deduplication has ALREADY HAPPENED, in the
 * expander's keyed collector. Creating a part in PLM is a per-part job, so a list that repeated a
 * part once per BOM position would be a worklist with the same work written out fifty times. The
 * parent / BOM / path / depth reported are the FIRST place the part was wanted; `parentCount` says
 * how many distinct parents wanted it, which is the "this one is holding up several assemblies"
 * signal. This function ranks, bounds and reports; it does not re-derive counts the collector is the
 * only thing in a position to get right (it sees the probes the cap dropped detail for).
 *
 * ORDER: `occurrenceCount` descending (do the most-blocking part first), ties broken by
 * `componentSourceId` ascending — total, so the same expansion always summarizes identically.
 *
 * TOTALS ARE TRUE TOTALS.
 *   `distinctCount` — every distinct missing part number, from the expander's uncapped id set, so a
 *                     BOM whose missing parts overran the detail cap still reports how many there
 *                     really are rather than the page size.
 *   `probeCount`    — every missing-component probe (one per probe). Counted off the rowErrors, but
 *                     `rowErrors` is a bounded sample once D-C truncated, so the expander's true
 *                     per-type total is preferred whenever it says the array is short — and
 *                     `distinctCount` is a hard floor, because a part cannot be missing without
 *                     having been probed.
 *   `truncated`     — true whenever the items are not the whole set: distinct parts beyond the
 *                     collector's cap, or `limit` cutting the list here. A truncated list is a
 *                     "fix these first, export for the rest" signal, never a total.
 */
function summarizeMissingComponents(expansion = {}, { limit = MISSING_COMPONENT_DETAIL_LIMIT } = {}) {
  const entries = Array.isArray(expansion.missingComponents) ? expansion.missingComponents : []
  const rowErrors = Array.isArray(expansion.rowErrors) ? expansion.rowErrors : []
  const boundedLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : MISSING_COMPONENT_DETAIL_LIMIT

  const positiveInt = (value, fallback) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback)

  const byComponent = new Map()
  let retainedProbes = 0
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue
    const componentSourceId = toKey(entry.componentSourceId)
    if (componentSourceId === null) continue
    // Defensive against a second entry for the same part (the collector never emits one, but this
    // function is also handed hand-built objects): fold rather than shadow.
    const existing = byComponent.get(componentSourceId)
    const occurrenceCount = positiveInt(entry.occurrenceCount, 1)
    retainedProbes += occurrenceCount
    if (existing) {
      existing.occurrenceCount += occurrenceCount
      existing.parentCount = Math.max(existing.parentCount, positiveInt(entry.parentCount, 1))
      continue
    }
    byComponent.set(componentSourceId, {
      componentSourceId,
      parentSourceId: entry.parentSourceId === undefined ? null : entry.parentSourceId,
      bomId: entry.bomId === undefined ? null : entry.bomId,
      path: entry.path === undefined ? null : entry.path,
      depth: Number.isFinite(entry.depth) ? Number(entry.depth) : null,
      occurrenceCount,
      parentCount: positiveInt(entry.parentCount, 1),
    })
  }

  const ranked = [...byComponent.values()].sort((a, b) => {
    if (b.occurrenceCount !== a.occurrenceCount) return b.occurrenceCount - a.occurrenceCount
    return a.componentSourceId < b.componentSourceId ? -1 : a.componentSourceId > b.componentSourceId ? 1 : 0
  })

  let probeCount = 0
  for (const rowError of rowErrors) {
    if (isPlainObject(rowError) && rowError.type === 'missing_component') probeCount += 1
  }
  // A caller may hand this function a bare `{ missingComponents }` with no rowErrors and no id count
  // at all (the frontend clamp tests do). Never report fewer than what the details themselves show.
  if (retainedProbes > probeCount) probeCount = retainedProbes
  // D-C. `rowErrors` became a BOUNDED SAMPLE, so counting the array stopped being the same claim as
  // counting the probes — and the undercount is not merely low, it is SELF-CONTRADICTORY: the
  // `distinctCount` below comes off the uncapped id set, so a truncated expansion rendered
  // "5100 parts missing across 5000 references", which is arithmetically impossible (a probe per
  // part, at least). The expander publishes the true per-type total the moment it truncates, and it
  // is the authority here — exactly the discipline `hasHardApplyBlockingRowErrors` follows.
  const summary = isPlainObject(expansion.summary) ? expansion.summary : {}
  if (summary.rowErrorsTruncated === true && isPlainObject(summary.rowErrorTypeCounts)) {
    const trueProbes = Number(summary.rowErrorTypeCounts.missing_component || 0)
    if (Number.isFinite(trueProbes) && trueProbes > probeCount) probeCount = trueProbes
  }
  const distinctCount = Math.max(
    Number.isFinite(expansion.missingComponentDistinctCount) ? Math.floor(expansion.missingComponentDistinctCount) : 0,
    ranked.length,
  )
  // Structural floor, and the last line of defence for the invariant above: every distinct missing
  // part was probed at least once, so `probeCount >= distinctCount` can never be false for real
  // data. Holding it here means no future truncation anywhere upstream can make this pair
  // self-contradictory again, whatever it does to the array.
  if (distinctCount > probeCount) probeCount = distinctCount
  const items = ranked.slice(0, boundedLimit)

  return {
    distinctCount,
    probeCount,
    truncated: distinctCount > items.length,
    items,
  }
}

function summarizeBomExpansionForEvidence(result = {}) {
  const summary = isPlainObject(result.summary) ? result.summary : {}
  const evidence = {
    valid: result.valid === true,
    status: typeof result.status === 'string' ? result.status : summary.status,
    projectNoPresent: summary.projectNoPresent === true,
    matchField: summary.matchField,
    rowsExpanded: Number(summary.rowsExpanded || 0),
    rootMatches: Number(summary.rootMatches || 0),
    maxDepth: summary.maxDepth,
    maxRows: summary.maxRows,
    maxPages: summary.maxPages,
    maxReadCount: summary.maxReadCount,
    maxElapsedMs: summary.maxElapsedMs,
    readObjects: Array.isArray(summary.readObjects) ? summary.readObjects.slice() : [],
    readCount: Number(summary.readCount || 0),
    readDiagnostics: Array.isArray(summary.readDiagnostics) ? summary.readDiagnostics.map(readDiagnostic) : [],
    errorTypes: Array.isArray(summary.errorTypes) ? summary.errorTypes.slice() : [],
    largeBom: isLargeBomBoundedExpansion(result),
    boundedPreview: isLargeBomBoundedExpansion(result) ? boundedPreviewSummary(summary, scaleErrorTypes(result.errors)) : undefined,
    actions: isPlainObject(summary.actions) ? { ...summary.actions } : undefined,
  }
  // Same conditional key as the summary's: absent block => absent key => an evidence object whose
  // key set is byte-identical to the pre-feature one.
  const subtree = subtreeSummaryOf(summary.subtree)
  if (subtree) evidence.subtree = subtree
  // D-C. Same conditional discipline, and values-free by the same argument the summary makes: four
  // integers, a boolean, and type tokens `errorTypes` already publishes. An expansion under the cap
  // mounts nothing, so its evidence stanza is byte-identical to the pre-cap one.
  if (summary.rowErrorsTruncated === true) {
    evidence.rowErrorsTotal = Number(summary.rowErrorsTotal || 0)
    evidence.rowErrorsRetained = Number(summary.rowErrorsRetained || 0)
    evidence.rowErrorsTruncated = true
    evidence.rowErrorTypeCounts = isPlainObject(summary.rowErrorTypeCounts)
      ? { ...summary.rowErrorTypeCounts }
      : {}
  }
  // F1c — 老系统语义的两个计数,PROJECTED HERE ON PURPOSE.
  //
  // 这个函数是白名单投影:summary 上新长出来的键,不写在这里就**永远到不了 dry-run 证据**
  // (`evidenceForDryRun` 只拿这个投影,路由不另外回原始 summary)。而这两个数正是「重拉之后行数
  // 变少」的唯一解释 —— 少了这一步,操作员在 dry-run 里看到的只有一个变小的 rowsExpanded,分不清
  // 「PLM 少了件」和「我们按老系统合并/剔根了」。
  //
  // 同 `subtree` 的 conditional discipline:0 不长键,所以一次什么都没合并、什么根都没剔的展开,
  // 证据对象与本改动之前**逐字节相同**(dry-run revision 不动)。追加在最后,不移动既有条件块。
  // VALUES-FREE:两个整数,没有图号、没有名称、没有材质。
  if (Number.isFinite(summary.duplicateSiblingsCollapsed) && summary.duplicateSiblingsCollapsed > 0) {
    evidence.duplicateSiblingsCollapsed = Number(summary.duplicateSiblingsCollapsed)
  }
  if (Number.isFinite(summary.rootsFilteredOut) && summary.rootsFilteredOut > 0) {
    evidence.rootsFilteredOut = Number(summary.rootsFilteredOut)
  }
  // #5862 — the根选择 report rides the same allow-list projection (this is the ONLY way onto
  // dry-run evidence, see above). Re-projected field by field, never spread: a future key on the
  // summary object must be named here to reach evidence. VALUES-FREE by construction.
  if (isPlainObject(summary.rootSelectionReport)) {
    evidence.rootSelectionReport = cloneRootSelectionReport(summary.rootSelectionReport)
  }
  return evidence
}

module.exports = {
  relationshipIdentity,
  DEFAULT_PAGE_LIMIT,
  DEFAULT_MAX_PAGES,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_ROWS,
  LARGE_BOM_BOUNDED_ERROR_TYPES,
  INCOMPLETE_READ_ERROR_TYPES,
  MISSING_COMPONENT_DETAIL_LIMIT,
  ROW_ERROR_LIMIT,
  ROW_ERROR_LIMIT_CEILING,
  READ_CURSOR_BROKEN_ERROR_TYPE,
  READ_PAGE_INCOMPLETE_ERROR_TYPE,
  READ_ROW_MISMATCH_ERROR_TYPE,
  SUBTREE_CYCLE_DETECTED_ERROR_TYPE,
  SUBTREE_NODE_LIMIT_EXCEEDED_ERROR_TYPE,
  SUBTREE_ROOT_LIMIT_EXCEEDED_ERROR_TYPE,
  SUBTREE_ROOT_NOT_EXPANDED_ERROR_TYPE,
  PROJECT_SUBTREE_ERROR_TYPES,
  PROJECT_SUBTREE_LIMITS,
  SUBTREE_ROOT_DEFAULT_QUANTITY,
  FORBIDDEN_PLAN_KEYS,
  PLM_STOCK_PREPARATION_BOM_READ_PLAN,
  STOCK_PREPARATION_BOM_SOURCE_KINDS,
  DEFAULT_ROOT_SELECTION,
  ROOT_SELECTION_KEYS,
  ROOT_SELECTION_SHEET_METAL_MATCH_MODES,
  // R67 ③ — the read-ahead knob: default, clamp bounds and the one normalizer the action config uses.
  DEFAULT_READ_CONCURRENCY,
  READ_CONCURRENCY_MIN,
  READ_CONCURRENCY_MAX,
  normalizeReadConcurrency,
  StockPreparationBomExpansionError,
  normalizeStockPreparationBomReadPlan,
  // The one rule for "is this the record that was asked for", shared with the project source check.
  matchesByField,
  // PUBLIC because the根选择 rules are DEPLOY CONFIG, not an internal: the action-config normalizer
  // validates `action.rootSelection` through THIS function at config time, so a config can only say
  // what the expander can mean (and a typo is refused where an operator sees it, not at read time).
  normalizeRootSelection,
  expandPlmProjectBom,
  isLargeBomBoundedExpansion,
  summarizeBomExpansionForEvidence,
  // Values-BEARING — see its header. Exported separately from the evidence summary so a reader of
  // this list can see at a glance which of the two carries customer values.
  summarizeMissingComponents,
  __internals: {
    isBlank,
    isActiveBomHead,
    matchesByField,
    makeIdempotencyKey,
    makePath,
    parseQuantity,
    readAll,
    readPages,
    readKeyOf,
    createReadLimiter,
    createPlmReadAheadEngine,
    comparePositions,
    READ_AHEAD_LEAD_PER_SLOT,
    // R67 ③ fix round 2 — the one row/filter comparison, so its rule can be pinned case by case.
    sameFilterValue,
    readField,
    toKey,
    nonNegativeInteger,
    // X5 — the bounded top-N sample collector, exposed so the memory bound can be asserted DIRECTLY
    // (feed it M entries, ask its size) instead of only through an expansion's output length, which
    // a "collect everything then slice" regression would satisfy just as well.
    createRowErrorCollector,
    // The row-production boundary, exposed so a test can pin what a row CARRIES
    // without standing up an adapter and a whole expansion.
    createRow,
    rowFromPart,
    requireNormalizedExtFieldMapping,
    // F1c — 老系统语义的纯函数,单独暴露给测试:根选择、dash 层级判定、版本比较、名称规格切分、
    // 同父去重键。它们不做 IO,所以「老系统这条规则在这里是什么行为」可以不起适配器就钉住。
    // (`normalizeRootSelection` 已在上面公开导出 —— 它是配置契约的一部分,不只是测试钩子。)
    selectOrderRootCandidates,
    // Batch-refresh step 2b — the per-candidate label of what `selectOrderRootCandidates` decided.
    explainRootSelection,
    hasMainDrawingShape,
    hasSheetMetalShape,
    makeRootSelectionReport,
    dashHierarchyRelationship,
    compareSourceVersion,
    splitNameAndSpec,
    siblingDedupeKey,
  },
}
