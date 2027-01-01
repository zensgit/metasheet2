'use strict'

const crypto = require('node:crypto')

// #2342 C3/C4 large-BOM job contract.
// This module owns the route-facing job store/projection helpers while
// intentionally leaving dry-run composition and apply to later slices. The
// worker seam below produces the sealed expansion artifact used by those
// later slices while keeping public evidence values-free.

const { scrubSecretStringValue } = require('./payload-redaction.cjs')
const {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_PAGES,
  DEFAULT_MAX_ROWS,
  expandPlmProjectBom,
  LARGE_BOM_BOUNDED_ERROR_TYPES,
  summarizeBomExpansionForEvidence,
} = require('./stock-preparation-bom-expansion.cjs')
const {
  acceptedIdentityUpdateCount,
  heldIdentityChangesOf,
  saysYesToIdentityUpdates,
  planStockPreparationConflicts,
  summarizeConflictPlanForEvidence,
} = require('./stock-preparation-conflict-planner.cjs')
const { prepFieldsRefusal, preparedPositionIndex } = require('./stock-preparation-reparented-prep-fields.cjs')
const {
  applyStockPreparationPlan,
  assertHostFencedWriteSupported,
  assertWriterAdmitsPlan,
  countAttemptedHostWrites,
  decisionChangesRow,
  summarizeApplyResultForEvidence,
} = require('./stock-preparation-apply-writer.cjs')
// Batch-refresh phase 0 step 1: the project write lock. An approval BUMPS the plan generation and binds the
// job to it; every chunk runs inside the project write lease and refuses a job whose binding is not the
// generation the lease grant observed.
const {
  PROJECT_WRITE_ERROR_CODES,
  StockPreparationProjectWriteLockError,
  assertWriteBindingMatchesGuard,
  generationMatchesObservation,
  normalizeGenerationExpectation,
} = require('./stock-preparation-project-write-lock.cjs')
// 批次标识 BI-1b (design §6.4; register R-65): the stored pull-batch plan's shape and the job's values-free run summary.
const { mergeLargePullBatchRun, normalizeStoredPullBatchPlan } = require('./stock-preparation-pull-batch-lanes.cjs')
const { specSlotDeclaredFor, pullActionForRevision } = require('./stock-preparation-refresh-lanes.cjs')

const WRITE_BINDING_KEYS = Object.freeze(['writeScope', 'writeGeneration', 'writeGenerationToken'])

const LARGE_BOM_BACKGROUND_EXPANSION_STATUSES = Object.freeze([
  'queued',
  'running',
  'paused',
  'failed',
  'completed',
  'cancelled',
  'expired',
])

const LARGE_BOM_CHECKPOINT_APPLY_STATUSES = Object.freeze([
  'queued',
  'running',
  'paused',
  'partial',
  'succeeded',
  'failed',
  'cancelled',
  'expired',
])

// Pre-enable hardening F-3 (step-4 design §23.4): the checkpoint-apply statuses after which a job can
// never write again. `runLargeBomCheckpointApplyJobChunk` returns `succeeded` / `partial` as they are and
// refuses `cancelled` / `expired`; every OTHER status — `queued`, `paused`, `failed` (resumable after a
// fenced stop), `running` (a run that died mid-chunk), and any token this build does not know — is OPEN:
// the job may still land rows on its sheet.
const LARGE_BOM_CHECKPOINT_APPLY_TERMINAL_STATUSES = Object.freeze(['succeeded', 'partial', 'cancelled', 'expired'])
// Every checkpoint-apply job is stored under this prefix (`checkpointApplyJobKey` below).
const LARGE_BOM_CHECKPOINT_APPLY_KEY_PREFIX = 'stock-preparation:large-bom:apply:'

const BACKGROUND_PROGRESS_FIELDS = Object.freeze([
  'rowsExpanded',
  'readCount',
  'frontierRemaining',
  'completedChunks',
])

const BACKGROUND_BUDGET_FIELDS = Object.freeze([
  'maxRows',
  'maxPages',
  'maxReadCount',
  'maxElapsedMs',
  'maxDepth',
  'maxArtifactChunks',
])

// A FAILED READ IS A DIAGNOSTIC, NOT A LOG. Twenty is enough to see the shape
// of a failure (one object, one error code, or a scatter across several) and
// small enough that a run whose every read failed cannot turn one job row into
// an unbounded array. Whatever the cap costs is reported: see `attachDetailList`.
const LARGE_BOM_READ_FAILURE_DETAIL_LIMIT = 20

// The per-entry bound. `filterFields` is the only variable-length field that
// survives projection, and its length is adapter-supplied (`metadata.filterFields`),
// so a hostile or broken adapter could otherwise make ONE diagnostic unbounded
// while every other cap here counted it as a single item.
const LARGE_BOM_READ_FAILURE_FILTER_FIELD_LIMIT = 32

// The ceiling on a counter read back OUT of storage. The stored `<key>Total` is
// written by this module today, but a job row is durable state that outlives the
// build that wrote it — so on the way out it is treated as a claim to be bounded,
// not a fact. DON'T TRUST CONTENT AND THEN TRUST ITS COUNTER.
const LARGE_BOM_EVIDENCE_COUNTER_CEILING = 1000000

const APPLY_COUNT_FIELDS = Object.freeze([
  'created',
  'updated',
  'inactive',
  'skipped',
  'held',
  'failed',
])

// `maxArtifactChunks` is a DESCRIPTION of the artifact's shape, not a budget
// that bounds anything. A background expansion is one `expandPlmProjectBom`
// pass sealed into one `job.artifact`, so the count is 1 and raising it would
// mean nothing until a chunked expander exists. Row VOLUME is paced on the
// apply side instead (LARGE_BOM_APPLY_DEFAULT_CHUNK_SIZE below), which is why
// widening the expansion caps does not require widening this.
const LARGE_BOM_ARTIFACT_CHUNK_COUNT = 1
const LARGE_BOM_APPLY_PERMISSIONS = Object.freeze(['write', 'admin'])
const LARGE_BOM_APPLY_DEFAULT_CHUNK_SIZE = 100
const LARGE_BOM_APPLY_MAX_CHUNK_SIZE = 1000
const activeCheckpointApplyRuns = new Set()

class StockPreparationLargeBomJobError extends Error {
  constructor(code, message, details = {}, status = 422) {
    super(message)
    this.name = 'StockPreparationLargeBomJobError'
    this.code = code
    this.status = status
    this.details = details
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function optionalString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function isRedactedMarker(value) {
  return /\[redacted[^\]]*\]|<redacted[^>]*>/i.test(value)
}

function safeEvidenceToken(value, field) {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_EVIDENCE_INVALID',
      `${field} must be a string`,
      { field },
    )
  }
  const token = optionalString(value)
  if (!token) return ''
  if (isRedactedMarker(token) || /<[^>]+>/.test(token) || scrubSecretStringValue(token) !== token) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_EVIDENCE_UNSAFE',
      `${field} must not be secret, redacted, or placeholder-shaped`,
      { field },
    )
  }
  if (!/^[A-Za-z0-9_.:-]+$/.test(token)) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_EVIDENCE_UNSAFE',
      `${field} must be a values-free token`,
      { field },
    )
  }
  return token
}

function safeTokenList(value, field) {
  if (!Array.isArray(value)) return []
  const out = []
  for (let index = 0; index < value.length; index += 1) {
    const token = safeEvidenceToken(value[index], `${field}[${index}]`)
    if (token && !out.includes(token)) out.push(token)
  }
  return out
}

/**
 * DROP-INSTEAD-OF-THROW twin of `safeEvidenceToken`, for the read-failure
 * diagnostics below.
 *
 * `safeEvidenceToken` is right where a caller supplied the token and a bad one
 * is a bug worth refusing. It is WRONG on the failure path: these tokens come
 * from the driver (`error.code`) and from adapter metadata, so an unsafe one is
 * an ordinary Tuesday — and throwing there would replace the diagnostic we are
 * trying to persist with a second, less informative failure. Same safety rules,
 * different verdict: unsafe => the FIELD disappears, the rest of the diagnostic
 * survives.
 */
function evidenceTokenOrUndefined(value) {
  if (typeof value !== 'string') return undefined
  try {
    return safeEvidenceToken(value, 'readFailure') || undefined
  } catch {
    return undefined
  }
}

function evidenceTokenListOrEmpty(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    const token = evidenceTokenOrUndefined(entry)
    if (token && !out.includes(token)) out.push(token)
  }
  return out
}

/**
 * A COUNTER READ BACK FROM STORAGE IS A CLAIM, NOT A FACT.
 *
 * `attachStoredDetailEvidence` already refuses to trust the stored ARRAY — it
 * re-projects every entry through the values-free filter. Trusting the stored
 * COUNT while distrusting the content it counts would be the same mistake one
 * field over: a row written by another build (or hand-edited) could report
 * `readFailuresTotal: 1e12` next to a two-element array, and the public
 * projection would repeat it.
 *
 * So: non-integers and negatives fall back to the floor, absurd values are
 * clamped to the ceiling, and a total that claims FEWER items than we actually
 * projected is raised to what we can see. The result is never smaller than the
 * array it describes.
 */
function clampStoredTotal(value, floor) {
  const number = Number(value)
  const claimed = Number.isInteger(number) && number >= 0
    ? Math.min(number, LARGE_BOM_EVIDENCE_COUNTER_CEILING)
    : floor
  return Math.max(claimed, floor)
}

/**
 * ONE FAILED READ, VALUES-FREE. The allowed key set is closed and enumerated
 * here rather than filtered out of the diagnostic, because the diagnostic grows
 * over time and a deny-list would leak the next field somebody adds.
 *
 * `cursor` is deliberately NOT on the list. It is the one field here whose whole
 * PURPOSE is to carry adapter-opaque state — an offset for the PLM binding
 * today, an encoded key tomorrow — so no token filter can be trusted to vet it,
 * and it is excluded outright rather than filtered. The rest are named things
 * (table names, field names, symbolic codes) that CAN be vetted, and are: every
 * one goes through `evidenceTokenOrUndefined`, because `errorCode` and `source`
 * also arrive from outside this module and a driver is free to put anything in
 * them. `message` is on neither list and never will be: it is the driver's free
 * text and routinely quotes the part number that failed.
 */
function readFailureEntry(entry) {
  if (!isPlainObject(entry)) return {}
  const failure = {}
  const object = evidenceTokenOrUndefined(entry.object)
  if (object) failure.object = object
  const errorCode = evidenceTokenOrUndefined(entry.errorCode)
  if (errorCode) failure.errorCode = errorCode
  const filterFields = evidenceTokenListOrEmpty(entry.filterFields)
    .slice(0, LARGE_BOM_READ_FAILURE_FILTER_FIELD_LIMIT)
  if (filterFields.length > 0) failure.filterFields = filterFields
  if (entry.filtersApplied !== undefined) failure.filtersApplied = entry.filtersApplied === true
  const source = evidenceTokenOrUndefined(entry.source)
  if (source) failure.source = source
  return failure
}

function hasAnyKey(entry) {
  return Object.keys(entry).length > 0
}

/**
 * THE CANDIDATE SET, chosen by a values-free predicate that does not depend on
 * what survives projection. `<key>Total` counts THESE — see `attachDetailList`
 * for why the count is taken here and not after the filter.
 */
function readFailureCandidates(readDiagnostics) {
  if (!Array.isArray(readDiagnostics)) return []
  return readDiagnostics.filter((entry) => isPlainObject(entry) && entry.status === 'failed')
}

/**
 * ONE EXPANSION ERROR, VALUES-FREE. `expansion.errors[]` carries
 * `{ type, object?, causeClass?, message? }` — `causeClass` is the symbolic
 * `error.code || error.name` the expander deliberately kept beside the message
 * precisely so a downstream seam could classify without the message. This is
 * that seam: type + object + causeClass in, message out.
 */
function errorDetailEntry(entry) {
  if (!isPlainObject(entry)) return {}
  const detail = {}
  const type = evidenceTokenOrUndefined(entry.type)
  if (type) detail.type = type
  const object = evidenceTokenOrUndefined(entry.object)
  if (object) detail.object = object
  const causeClass = evidenceTokenOrUndefined(entry.causeClass)
  if (causeClass) detail.causeClass = causeClass
  return detail
}

/**
 * A DETAIL MUST ADD SOMETHING `errorTypes` DOES NOT.
 *
 * The first cut of this projection kept every entry that produced any key at
 * all, which meant `{ type }` alone qualified — and the bounded expansions whose
 * errors carry no object (`max_rows_exceeded` `{maxRows}`, `max_depth_exceeded`
 * `{maxDepth, parentDepth}`, `cycle_detected` `{depth}`) mounted three extra
 * evidence keys holding a verbatim copy of `errorTypes`. That is pure noise on
 * a path with zero failed reads, and it broke the "nothing to report => key set
 * unchanged" promise this feature is supposed to keep.
 *
 * The bar is therefore an OBJECT or a CAUSE CLASS: the two things `errorTypes`
 * cannot express. Note what this does NOT claim — a bounded error that names its
 * object (`read_count_exceeded`, `read_page_limit_exceeded`,
 * `read_time_limit_exceeded`, the three subtree limits) still mounts, and should:
 * "the read budget blew while reading WHICH object" is exactly the question
 * `errorTypes` leaves unanswered.
 */
function carriesObjectOrCauseClass(entry) {
  return entry.object !== undefined || entry.causeClass !== undefined
}

function isNamed(value) {
  return value !== undefined && value !== null && value !== ''
}

/**
 * THE CANDIDATE SET, tested on the RAW error rather than on what survived
 * projection — the same discipline as `readFailureCandidates`, and for the same
 * reason.
 *
 * Counting survivors instead was a real bug, caught in review: two
 * `read_count_exceeded` errors whose objects differ only in that one contains a
 * space (unsafe => the field is dropped) reported `1 / 1 / false` — one detail
 * silently gone while the stanza claimed nothing was missing. An error that
 * NAMES an object or a cause class is a detail we meant to report; whether its
 * token then passed the values-free filter decides if it is LISTED, never
 * whether it is COUNTED.
 */
function errorDetailCandidates(errors) {
  if (!Array.isArray(errors)) return []
  return errors.filter((entry) => isPlainObject(entry) && (isNamed(entry.object) || isNamed(entry.causeClass)))
}

/**
 * CONDITIONAL MOUNT, so a run with nothing to report keeps a byte-identical
 * evidence key set.
 *
 * `total` is the size of the CANDIDATE set, counted before projection — not the
 * length of what survived it. The difference is the whole point: three reads
 * that failed with driver codes too unsafe to project are still three failed
 * reads, and reporting `readFailuresTotal: 0` there would be a wrong answer to
 * the one question this stanza exists to answer. BOTH call sites obey this:
 * `readFailureCandidates` and `errorDetailCandidates` each pick the candidate
 * set off the raw input, and only then is projection allowed to thin the list.
 *
 * `<key>Truncated` is therefore derived as "the array does not list everything
 * counted" (`shown < total`) rather than "the cap fired" — exactly true whether
 * an entry went missing to the cap or to unprojectable content.
 */
function attachDetailList(evidence, key, { items, total }) {
  if (!Number.isInteger(total) || total <= 0) return evidence
  const shown = items.slice(0, LARGE_BOM_READ_FAILURE_DETAIL_LIMIT)
  evidence[key] = shown
  evidence[`${key}Total`] = total
  evidence[`${key}Truncated`] = shown.length < total
  return evidence
}

function attachReadFailureEvidence(evidence, { readDiagnostics, errors } = {}) {
  const failedReads = readFailureCandidates(readDiagnostics)
  attachDetailList(evidence, 'readFailures', {
    items: failedReads.map(readFailureEntry).filter(hasAnyKey),
    total: failedReads.length,
  })
  const namedErrors = errorDetailCandidates(errors)
  attachDetailList(evidence, 'errorDetails', {
    items: namedErrors.map(errorDetailEntry).filter(carriesObjectOrCauseClass),
    total: namedErrors.length,
  })
  return evidence
}

/**
 * The same two stanzas re-projected on the way OUT of storage. A stored job can
 * predate this feature, or have been written by a build that projected more
 * than this one does, so the public projection re-runs the values-free filter
 * instead of trusting what it reads back.
 *
 * KNOWN ASYMMETRY, currently unreachable. The storage side mounts on
 * `total > 0`, so a run whose candidates were ALL unprojectable persists
 * `readFailures: [] / Total: N / Truncated: true` — an honest "N reads failed,
 * none of them yielded a safe field". This function mounts on `items.length`
 * instead and early-returns on an empty list, so it would drop that row's
 * counters rather than republish them. Not a live divergence: every entry this
 * module STORES has already passed the values-free filter, so a stored array is
 * empty here only if the row came from elsewhere. Left as-is deliberately —
 * mounting a bare counter with no array is a public-shape change that wants its
 * own decision, not a side effect of this one.
 */
function attachStoredDetailEvidence(publicEvidence, evidence, key, projectEntry, keepEntry) {
  const stored = Array.isArray(evidence[key]) ? evidence[key] : []
  const items = stored.map(projectEntry).filter(keepEntry)
  if (items.length === 0) return publicEvidence
  const shown = items.slice(0, LARGE_BOM_READ_FAILURE_DETAIL_LIMIT)
  const total = clampStoredTotal(evidence[`${key}Total`], items.length)
  publicEvidence[key] = shown
  publicEvidence[`${key}Total`] = total
  // DERIVED, NEVER COPIED. The stored flag is not consulted: a row could carry
  // `Truncated: false` beside a 40-element array, or a non-boolean like
  // `'maybe'`. `shown < total` is computed from the two numbers this projection
  // just established, so it is a boolean, and it is forced true whenever the
  // slice above actually dropped something.
  publicEvidence[`${key}Truncated`] = shown.length < total
  return publicEvidence
}

function nonNegativeInteger(value, field) {
  if (value === undefined || value === null || value === '') return 0
  const isNumericString = typeof value === 'string' && /^\s*\d+\s*$/.test(value)
  const isSafeNumber = typeof value === 'number' && Number.isInteger(value) && value >= 0
  if (!isNumericString && !isSafeNumber) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_EVIDENCE_INVALID',
      `${field} must be a non-negative integer`,
      { field },
    )
  }
  return Number(value)
}

function nonNegativeProjection(input, fields) {
  const value = isPlainObject(input) ? input : {}
  return Object.fromEntries(fields.map((field) => [field, nonNegativeInteger(value[field], field)]))
}

/**
 * BUDGETS ARE NOT COUNTERS, so they do not share the projection above.
 * `nonNegativeProjection` reports an absent field as 0, which is right for
 * `progress` (nothing has happened yet) and actively WRONG for `budgets`:
 * `maxReadCount` and `maxElapsedMs` have no expander default, so absent means
 * THERE IS NO BOUND — and `maxReadCount: 0` reads as "the bound is zero", the
 * exact opposite. Absent is therefore `null`.
 *
 * The KEY SET stays fixed (every BACKGROUND_BUDGET_FIELDS member is present) so
 * a reader can tell "this budget is unbounded" from "this build does not report
 * that budget at all". Values-free either way: budgets are configured integers.
 */
function budgetProjection(input, fields) {
  const value = isPlainObject(input) ? input : {}
  return Object.fromEntries(fields.map((field) => {
    const raw = value[field]
    if (raw === undefined || raw === null || raw === '') return [field, null]
    return [field, nonNegativeInteger(raw, field)]
  }))
}

function normalizeStatus(value, allowed, field) {
  const status = safeEvidenceToken(value, field)
  if (!allowed.includes(status)) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_STATUS_INVALID',
      `${field} is not supported`,
      { field, status },
    )
  }
  return status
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

function isoNow(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now)
  if (!Number.isFinite(date.getTime())) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_TIMESTAMP_INVALID',
      'job timestamp is invalid',
      {},
    )
  }
  return date.toISOString()
}

function defaultJobId() {
  return `large-bom-expansion-${crypto.randomUUID()}`
}

function defaultApplyJobId() {
  return `large-bom-apply-${crypto.randomUUID()}`
}

function ensureDurableJobStorage(storage) {
  if (!storage || storage.durable !== true) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_STORE_UNAVAILABLE',
      'large-BOM background expansion requires durable job storage',
      { durable: false },
      501,
    )
  }
  for (const method of ['get', 'set']) {
    if (typeof storage[method] !== 'function') {
      throw new StockPreparationLargeBomJobError(
        'LARGE_BOM_JOB_STORE_UNAVAILABLE',
        `large-BOM job storage is missing ${method}`,
        { method },
        501,
      )
    }
  }
  return storage
}

function requiredJobScope(input = {}) {
  const tenantId = safeEvidenceToken(input.tenantId, 'tenantId')
  const workspaceId = safeEvidenceToken(input.workspaceId, 'workspaceId')
  if (!tenantId || !workspaceId) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_SCOPE_REQUIRED',
      'large-BOM job scope is required',
      { tenantIdPresent: Boolean(tenantId), workspaceIdPresent: Boolean(workspaceId) },
    )
  }
  return { tenantId, workspaceId }
}

function backgroundJobKey(input = {}) {
  const { tenantId, workspaceId } = requiredJobScope(input)
  const safeActionId = safeEvidenceToken(input.actionId, 'actionId')
  const safeJobId = safeEvidenceToken(input.jobId, 'jobId')
  if (!safeActionId || !safeJobId) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_ID_INVALID',
      'large-BOM job id is required',
      { actionIdPresent: Boolean(safeActionId), jobIdPresent: Boolean(safeJobId) },
    )
  }
  return `stock-preparation:large-bom:background:${tenantId}:${workspaceId}:${safeActionId}:${safeJobId}`
}

function checkpointApplyJobKey(input = {}) {
  const { tenantId, workspaceId } = requiredJobScope(input)
  const safeActionId = safeEvidenceToken(input.actionId, 'actionId')
  const safeApplyJobId = safeEvidenceToken(input.applyJobId, 'applyJobId')
  if (!safeActionId || !safeApplyJobId) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_APPLY_JOB_ID_INVALID',
      'large-BOM checkpoint apply job id is required',
      { actionIdPresent: Boolean(safeActionId), applyJobIdPresent: Boolean(safeApplyJobId) },
    )
  }
  return `${LARGE_BOM_CHECKPOINT_APPLY_KEY_PREFIX}${tenantId}:${workspaceId}:${safeActionId}:${safeApplyJobId}`
}

/**
 * PRE-ENABLE HARDENING F-3 (step-4 design §23.4): how many OPEN checkpoint-apply jobs target ONE sheet.
 * Read by the pilot readiness check `no_open_large_job`: a large job half-landed across an enablement can
 * be neither resumed (the pilot gate refuses every large route) nor closed (there is no apply-job cancel),
 * so enabling is refused while one exists.
 *
 * WHOLE STORE, EVERY TENANT AND WORKSPACE: the write scope is the sheet (R-52) and sheet ids are globally
 * unique, so a job is this sheet's when its stored target names it, whoever approved it. The answer is two
 * integers — no job id, tenant or sheet leaves this function.
 *
 * FAIL CLOSED: a store that is not the durable one, or lacks `list` / `get`, or whose list / get throws,
 * THROWS (the readiness check reads a throw as not ok). A stored value that is not an object, or an OPEN
 * job whose target sheet cannot be read, counts as open (`unattributed`): nothing proves it is another
 * sheet's. A terminal job is never counted, whatever its target.
 *
 * @returns {Promise<{ open: number, unattributed: number, scanned: number }>}
 */
async function countOpenLargeBomCheckpointApplyJobsForSheet({ storage, sheetId } = {}) {
  const sheet = optionalString(sheetId)
  if (!sheet) {
    throw new StockPreparationLargeBomJobError('LARGE_BOM_APPLY_JOB_SCAN_INVALID', 'the open-job scan needs the sheet it is asked about', { field: 'sheetId' }, 500)
  }
  const store = ensureDurableJobStorage(storage)
  if (typeof store.list !== 'function') {
    throw new StockPreparationLargeBomJobError('LARGE_BOM_JOB_STORE_UNAVAILABLE', 'large-BOM job storage is missing list', { method: 'list' }, 501)
  }
  const keys = await store.list()
  if (!Array.isArray(keys)) {
    throw new StockPreparationLargeBomJobError('LARGE_BOM_JOB_STORE_UNAVAILABLE', 'large-BOM job storage list did not answer a key list', { method: 'list' }, 501)
  }
  let open = 0
  let unattributed = 0
  let scanned = 0
  for (const key of keys) {
    if (typeof key !== 'string' || !key.startsWith(LARGE_BOM_CHECKPOINT_APPLY_KEY_PREFIX)) continue
    scanned += 1
    const job = await store.get(key)
    if (job === null || job === undefined) continue // deleted between the list and the read
    if (!isPlainObject(job)) {
      unattributed += 1
      continue
    }
    if (LARGE_BOM_CHECKPOINT_APPLY_TERMINAL_STATUSES.includes(job.status)) continue
    const jobSheet = isPlainObject(job.target) ? optionalString(job.target.sheetId) : ''
    if (!jobSheet) {
      unattributed += 1
      continue
    }
    if (jobSheet === sheet) open += 1
  }
  return { open, unattributed, scanned }
}

function requiredPrincipal(value) {
  const principal = optionalString(value)
  if (!principal) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_PRINCIPAL_REQUIRED',
      'large-BOM background expansion requires an authenticated principal',
      {},
    )
  }
  return principal
}

function publicBackgroundExpansionJob(job) {
  return {
    jobId: safeEvidenceToken(job && job.jobId, 'jobId'),
    ...summarizeLargeBomBackgroundExpansionJobForEvidence(job),
  }
}

function publicCheckpointApplyJob(job) {
  return {
    jobId: safeEvidenceToken(job && job.jobId, 'jobId'),
    ...summarizeLargeBomCheckpointApplyJobForEvidence(job),
  }
}

async function createLargeBomBackgroundExpansionJob(input = {}) {
  const storage = ensureDurableJobStorage(input.storage)
  const scope = requiredJobScope(input)
  const principal = requiredPrincipal(input.principal)
  // WHO ASKED, recorded apart from WHOSE CREDENTIALS ANSWER. `principal` is the identity the source
  // read is performed under — for the stock-prep pull that is the server-held binding owner, not the
  // caller (see resolveTableActionReadPrincipal) — while `actor` is the human who started this job.
  // Conflating them let any caller who could reach the run route drive a stored job under somebody
  // else's data-source ownership simply by naming its id.
  const actor = optionalString(input.actor) || principal
  const action = isPlainObject(input.action) ? input.action : {}
  const actionId = safeEvidenceToken(action.actionId || input.actionId, 'actionId')
  if (!actionId) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_ACTION_INVALID',
      'large-BOM job actionId is required',
      { actionIdPresent: false },
    )
  }
  const parameters = isPlainObject(input.parameters) ? cloneJson(input.parameters) : {}
  // EXPANSION-TIME GENERATION (Codex review P1-b): the route's observer reads the target sheet's write
  // generation BEFORE the job exists (refused 409 while a live writer holds the sheet — then no job is
  // created). Plan and approval later require it unchanged. Stored ALONGSIDE the job's fields, never in a
  // revision or the public projection. No observer (no lock service wired) -> an UNOBSERVED job, which a
  // lock-wired plan / approval refuses `expansion_unbound`.
  const writeObservation = typeof input.writeGenerationObserver === 'function'
    ? normalizeExpansionWriteObservation(await input.writeGenerationObserver())
    : null
  const jobId = safeEvidenceToken((typeof input.createJobId === 'function' ? input.createJobId() : '') || defaultJobId(), 'jobId')
  const now = isoNow(typeof input.now === 'function' ? input.now() : undefined)
  const job = {
    jobId,
    ...scope,
    actionId,
    status: 'queued',
    authoritative: false,
    projectNoPresent: optionalString(parameters.projectNo) !== '',
    parameters,
    principal,
    actor,
    actionSnapshot: cloneJson(action.projectTarget ? pullActionForRevision(action) : action),
    sourceKind: safeEvidenceToken(action.source && action.source.kind, 'sourceKind') || undefined,
    progress: {
      rowsExpanded: 0,
      readCount: 0,
      frontierRemaining: 0,
      completedChunks: 0,
    },
    budgets: {},
    evidence: {
      sourceKind: safeEvidenceToken(action.source && action.source.kind, 'sourceKind') || undefined,
      readObjects: [],
      errorTypes: [],
      readDiagnosticShapePresent: false,
    },
    createdAt: now,
    updatedAt: now,
    ...(writeObservation ? { writeObservation } : {}),
  }
  await storage.set(backgroundJobKey({ ...scope, actionId, jobId }), job)
  return cloneJson(job)
}

function normalizeExpansionWriteObservation(observation) {
  if (!isPlainObject(observation) || typeof observation.writeScope !== 'string' || !observation.writeScope) {
    throw new StockPreparationProjectWriteLockError(500, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'the expansion write generation observer returned no usable observation', { reason: 'observation_malformed' })
  }
  const expectation = normalizeGenerationExpectation(observation)
  return { writeScope: observation.writeScope, ...expectation }
}

// A pre-upgrade expansion may have lost siblings or counted folder roots twice.
// An approved checkpoint job owns its plan and never goes through this gate.
const EXPANSION_ARTIFACT_VERSION = 1
function assertCurrentExpansion(job) {
  if (job.artifact?.version !== EXPANSION_ARTIFACT_VERSION) {
    throw new StockPreparationProjectWriteLockError(409, PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED,
      'the BOM expansion rules have changed; expand again before planning', { reason: 'expansion_unbound', partial: false })
  }
}

function expansionUnbound() {
  return new StockPreparationProjectWriteLockError(409, PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED, 'this large-BOM expansion predates the sheet write generation; expand again before planning', { reason: 'expansion_unbound', partial: false })
}

function expansionStale(currentGeneration) {
  return new StockPreparationProjectWriteLockError(409, PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED, 'a newer preview or write of this stock-prep sheet exists since this expansion; expand again before planning', {
    reason: 'expansion_stale',
    ...(Number.isInteger(currentGeneration) ? { currentGeneration } : {}),
    partial: false,
  })
}

// The observation a job carries, or null when it carries none (an unobserved / legacy job).
function storedWriteObservation(value) {
  try {
    return isPlainObject(value) ? normalizeExpansionWriteObservation(value) : null
  } catch {
    return null
  }
}

// ── the refresh governance of the large lane (batch-refresh step 4 PR-3b; design §7.1 rows 9-10, D-7, O-1) ──
// The plan route consults the governance reader and plans ONLY a project it answered not governed (a governed one is
// refused 409 STOCK_PREP_REFRESH_LARGE_LANE_REFUSED before the existing-row read); the verdict it hands the plan is
// recorded on the expansion job beside `planWriteObservation`, values-free and closed to three keys. It is NOT part of
// `largeBomPlanRevision` (the plan revision and the artifact stay byte-identical) and the planner is never handed a
// `continuation` (O-1: the call below is an explicit literal), so a large `planArtifact.plan` never carries holds.
const LARGE_PLAN_GOVERNANCE_VERDICT_KEYS = Object.freeze(['consulted', 'generationToken', 'verdict'])

// The one verdict a large plan may carry: consulted, `not_governed`, and the generation token the consult observed —
// a non-blank string, or null for a sheet whose lock row does not exist yet (a never-leased, never-bumped sheet; the
// writer's non-blank rule is a chunk-time rule, checked again by every chunk's own in-lease consult).
function isLargePlanGovernanceVerdict(value) {
  if (!isPlainObject(value)) return false
  if (Object.keys(value).sort().join(',') !== LARGE_PLAN_GOVERNANCE_VERDICT_KEYS.join(',')) return false
  if (value.consulted !== true || value.verdict !== 'not_governed') return false
  return value.generationToken === null || (typeof value.generationToken === 'string' && value.generationToken.trim() !== '')
}

// The plan's input: absent (a direct caller) => the job records none; anything else must be the route's verdict, or the
// route is defective (500, before any IO).
function normalizeLargePlanGovernanceVerdict(value) {
  if (value === undefined) return null
  if (!isLargePlanGovernanceVerdict(value)) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_PLAN_GOVERNANCE_VERDICT_INVALID',
      'the large-BOM plan was handed a governance verdict that is not a consulted not-governed verdict; nothing was planned',
      { partial: false },
      500,
    )
  }
  return { consulted: true, verdict: 'not_governed', generationToken: value.generationToken }
}

// APPROVAL REFUSALS (O-1, E-3; §7.1 row 10), before the binder bumps and before any apply job is stored: a stored plan
// in a GOVERNED shape (suspended, carrying holds or a continuation stanza — the private, values-bearing channel) is never
// copied into an apply job; and an expansion planned without the not-governed verdict (planned before this change, or
// by a caller that never consulted) is never approved — it is re-planned (the plan route consults).
function assertLargePlanApprovable(sourceJob, plan) {
  if (plan.suspended !== undefined || plan.holds !== undefined || plan.continuation !== undefined) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_APPLY_PLAN_SUSPENDED',
      'this large-BOM plan carries refresh holds or a suspension; it is never approved — plan the expansion again',
      { reason: plan.suspended === true ? 'suspended' : (plan.holds !== undefined ? 'holds' : 'projected'), partial: false },
      409,
    )
  }
  const verdict = sourceJob.governanceVerdict
  if (verdict === undefined || verdict === null || !isLargePlanGovernanceVerdict(verdict)) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_APPLY_GOVERNANCE_UNCONSULTED',
      'this large-BOM expansion was planned without a refresh governance verdict; plan it again before approving',
      { reason: verdict === undefined || verdict === null ? 'verdict_absent' : 'verdict_invalid', partial: false },
      409,
    )
  }
}

async function loadLargeBomBackgroundExpansionJob(input = {}) {
  const storage = ensureDurableJobStorage(input.storage)
  const key = backgroundJobKey(input)
  const job = await storage.get(key)
  if (!job) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_NOT_FOUND',
      'large-BOM background expansion job was not found',
      { jobIdPresent: Boolean(optionalString(input.jobId)) },
      404,
    )
  }
  return cloneJson(job)
}

async function cancelLargeBomBackgroundExpansionJob(input = {}) {
  const storage = ensureDurableJobStorage(input.storage)
  requiredPrincipal(input.principal)
  const key = backgroundJobKey(input)
  const job = await storage.get(key)
  if (!job) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_NOT_FOUND',
      'large-BOM background expansion job was not found',
      { jobIdPresent: Boolean(optionalString(input.jobId)) },
      404,
    )
  }
  if (job.status === 'completed') {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_CANCEL_REJECTED',
      'completed large-BOM background expansion job cannot be cancelled',
      { status: 'completed' },
      409,
    )
  }
  if (!['cancelled', 'failed', 'expired'].includes(job.status)) {
    job.status = 'cancelled'
    job.authoritative = false
    job.updatedAt = isoNow(typeof input.now === 'function' ? input.now() : undefined)
    await storage.set(key, job)
  }
  return cloneJson(job)
}

function requireSourceAdapter(adapter) {
  if (!adapter || typeof adapter.read !== 'function') {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_SOURCE_ADAPTER_UNAVAILABLE',
      'large-BOM background expansion requires a source adapter with read()',
      {},
      501,
    )
  }
  return adapter
}

function expansionArtifactRevision({ job, expansion }) {
  return hashJson({
    action: pullActionForRevision(job.actionSnapshot || { actionId: job.actionId }),
    parameters: job.parameters || {},
    principal: job.principal,
    expansion: {
      rows: Array.isArray(expansion.rows) ? expansion.rows : [],
      summary: expansion.summary || {},
    },
  })
}

function dropEmptyBudgets(budgets) {
  for (const key of Object.keys(budgets)) {
    if (budgets[key] === undefined || budgets[key] === null || budgets[key] === '') delete budgets[key]
  }
  return budgets
}

/**
 * The caps THIS RUN will actually enforce, written down before the first source
 * read rather than only after the expansion returns. Two reasons: a run that
 * dies in the adapter (or is still `running` when an operator looks) used to
 * report `budgets: {}`, which is exactly when a deployer needs to know whether
 * the background lane got its own numbers; and an issue report should be able
 * to distinguish "the background cap was too small" from "the background cap
 * was never applied". Values-free — these are configured integers, never
 * customer data.
 *
 * Mirrors the expander's own defaulting so the pre-run and post-run stanzas
 * agree: `maxRows`/`maxPages`/`maxDepth` fall back to the expander defaults,
 * `maxReadCount`/`maxElapsedMs` stay absent when nothing bounds them.
 */
function effectiveExpansionBudgets(expansionOptions) {
  const options = isPlainObject(expansionOptions) ? expansionOptions : {}
  return dropEmptyBudgets({
    maxRows: positiveBudget(options.maxRows) || DEFAULT_MAX_ROWS,
    maxPages: positiveBudget(options.maxPages) || DEFAULT_MAX_PAGES,
    maxReadCount: positiveBudget(options.maxReadCount),
    maxElapsedMs: positiveBudget(options.maxElapsedMs),
    maxDepth: nonNegativeBudget(options.maxDepth, DEFAULT_MAX_DEPTH),
    maxArtifactChunks: LARGE_BOM_ARTIFACT_CHUNK_COUNT,
  })
}

function positiveBudget(value) {
  if (value === undefined || value === null || value === '') return undefined
  const number = Number(value)
  return Number.isInteger(number) && number > 0 ? number : undefined
}

// `maxDepth` alone admits 0 (the expander's `nonNegativeInteger`), so it cannot
// share `positiveBudget`'s truthiness fallback.
function nonNegativeBudget(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  return Number.isInteger(number) && number >= 0 ? number : fallback
}

/**
 * THE ONE PLACE A FAILED LARGE-BOM JOB TALKS TO AN OPERATOR. `logger` is
 * optional (the two call sites below pass `input.logger`, which is `undefined`
 * unless a caller wires one — see http-routes.cjs's `routeLogger`), and a
 * deployment that wires none keeps byte-identical behaviour: this returns
 * before touching `job` at all.
 *
 * The payload is a NARROWER re-projection of `job.evidence` — never a new
 * read — so it can carry only what that stanza already carries, minus the
 * fields `readFailureEntry`/`errorDetailEntry` never let onto `job.evidence`
 * in the first place (`message`, `cursor`, row values). `principal` is
 * excluded on purpose too: it identifies the data-source binding the read ran
 * under, and a pm2 log line is a worse place for that than the stored job row
 * an operator already has to open to see anything else about the failure.
 *
 * Mirrors the module's "nothing to report => key absent" rule: `readFailures`
 * / `errorDetails` / `readFailuresTotal` mount only when `job.evidence`
 * actually has them, so the escaped-throw path (no per-read record — see
 * `runLargeBomBackgroundExpansionJob`'s catch block) logs without them rather
 * than a stray `0` or `[]` that would misstate "nothing failed" as "one read
 * failed at nothing".
 *
 * Never throws: a logger this defensive about its own inputs must not be the
 * reason a job write fails, and a hostile or malformed job row must not be
 * able to turn a diagnostic into a crash.
 *
 * CALLED BEFORE `storage.set(key, job)` at both call sites, on purpose: if the
 * durable write then fails, an operator still gets the diagnostic in pm2 even
 * though the stored job row never reaches `failed`. The alternative order
 * trades that away for the opposite gap — a write failure would swallow the
 * one log line explaining what just failed — which is the worse trade for a
 * feature whose whole point is "don't make failure silent".
 */
function logLargeBomJobFailure(logger, job) {
  if (!logger || typeof logger.warn !== 'function') return
  try {
    const evidence = isPlainObject(job.evidence) ? job.evidence : {}
    // #5514 adversarial review: this is a FAILURE-PATH diagnostic, and `evidence.errorTypes` can in
    // principle arrive from outside this module the same way `readFailures`/`errorDetails` do — so
    // it gets the same drop-instead-of-throw twin they use (`evidenceTokenListOrEmpty`), not the
    // throwing `safeTokenList`. The outer `try/catch` below would otherwise turn one unsafe token
    // into NO log line at all, on the one path where a log line matters most. See the doc comment
    // on `evidenceTokenOrUndefined` above for why "drop the field" is the failure-path verdict.
    const errorTypes = evidenceTokenListOrEmpty(evidence.errorTypes)
    const payload = {
      jobId: evidenceTokenOrUndefined(job.jobId),
      actionId: evidenceTokenOrUndefined(job.actionId),
      tenantId: evidenceTokenOrUndefined(job.tenantId),
      workspaceId: evidenceTokenOrUndefined(job.workspaceId),
      status: evidenceTokenOrUndefined(job.status),
      errorTypes,
      scaleErrorTypes: errorTypes.filter((type) => LARGE_BOM_BOUNDED_ERROR_TYPES.includes(type)),
    }
    if (Number.isInteger(evidence.readFailuresTotal) && evidence.readFailuresTotal > 0) {
      payload.readFailuresTotal = Math.min(evidence.readFailuresTotal, LARGE_BOM_EVIDENCE_COUNTER_CEILING)
    }
    if (Array.isArray(evidence.readFailures) && evidence.readFailures.length > 0) {
      payload.readFailures = evidence.readFailures.slice(0, LARGE_BOM_READ_FAILURE_DETAIL_LIMIT).map((entry) => {
        const projected = {}
        const object = evidenceTokenOrUndefined(entry && entry.object)
        if (object) projected.object = object
        const errorCode = evidenceTokenOrUndefined(entry && entry.errorCode)
        if (errorCode) projected.errorCode = errorCode
        return projected
      })
    }
    if (Array.isArray(evidence.errorDetails) && evidence.errorDetails.length > 0) {
      // #5514 adversarial review: this key set (type/object/causeClass, each through
      // `evidenceTokenOrUndefined`) is IDENTICAL to `errorDetailEntry` above — the public
      // projection's own re-selection of the same stored stanza. Calling it here instead of
      // re-typing the three fields means a future narrowing of `errorDetailEntry` narrows this log
      // line too, instead of silently diverging from it.
      payload.errorDetails = evidence.errorDetails
        .slice(0, LARGE_BOM_READ_FAILURE_DETAIL_LIMIT)
        .map((entry) => errorDetailEntry(entry))
    }
    logger.warn('[plugin-integration-core] large-BOM background expansion job failed', payload)
  } catch {
    // See the doc comment: a broken logger or a malformed job row degrades to
    // "no log line", never to a thrown error out of a state-transition helper.
  }
}

function updateJobFromExpansion(job, expansion, now, logger) {
  const evidence = summarizeBomExpansionForEvidence(expansion)
  const progress = {
    rowsExpanded: Number(evidence.rowsExpanded || 0),
    readCount: Number(evidence.readCount || 0),
    frontierRemaining: 0,
    completedChunks: expansion.valid === true ? 1 : 0,
  }
  const budgets = dropEmptyBudgets({
    maxRows: evidence.maxRows,
    maxPages: evidence.maxPages,
    maxReadCount: evidence.maxReadCount,
    maxElapsedMs: evidence.maxElapsedMs,
    maxDepth: evidence.maxDepth,
    maxArtifactChunks: LARGE_BOM_ARTIFACT_CHUNK_COUNT,
  })
  job.progress = progress
  job.budgets = budgets
  // `readDiagnosticShapePresent` STAYS, byte-identical: it is a boolean other
  // guards may pin, and it answers a different question ("did the expander
  // produce diagnostics at all") from the stanzas below ("which reads failed").
  //
  // Both stanzas are conditionally mounted, so a run with no failed read and no
  // object-bearing error keeps the pre-feature four-key evidence set. That
  // covers the clean path and the object-less bounded ones (`max_rows_exceeded`,
  // `max_depth_exceeded`, `cycle_detected`); see `carriesObjectOrCauseClass` for
  // the bounded errors that DO mount, on purpose.
  job.evidence = attachReadFailureEvidence({
    sourceKind: job.sourceKind,
    readObjects: evidence.readObjects || [],
    errorTypes: evidence.errorTypes || [],
    readDiagnosticShapePresent: Array.isArray(evidence.readDiagnostics) && evidence.readDiagnostics.length > 0,
  }, { readDiagnostics: evidence.readDiagnostics, errors: expansion.errors })
  job.updatedAt = now
  if (expansion.valid === true) {
    const revision = expansionArtifactRevision({ job, expansion })
    job.status = 'completed'
    job.authoritative = true
    job.artifactRevision = revision
    job.artifact = {
      version: EXPANSION_ARTIFACT_VERSION,
      revision,
      status: expansion.status,
      rows: cloneJson(expansion.rows || []),
      summary: cloneJson(expansion.summary || {}),
      sealedAt: now,
    }
    return
  }
  job.status = 'failed'
  job.authoritative = false
  delete job.artifactRevision
  delete job.artifact
  logLargeBomJobFailure(logger, job)
}

function safeErrorType(error) {
  try {
    return safeEvidenceToken(error && (error.code || error.name), 'errorType') || 'read_failed'
  } catch {
    return 'read_failed'
  }
}

/**
 * The escaped throw rendered in `expansion.errors[]`'s shape, so both projection
 * points feed `errorDetailEntry` and the stored stanza means the same thing on
 * either path. `details` is the expander's own error bag
 * (`StockPreparationBomExpansionError`); a raw driver error has neither and
 * contributes only its cause class.
 */
function thrownErrorDetail(error) {
  const details = isPlainObject(error && error.details) ? error.details : {}
  return {
    type: safeErrorType(error),
    object: details.object,
    causeClass: (error && (error.code || error.name)) || undefined,
  }
}

async function runLargeBomBackgroundExpansionJob(input = {}) {
  const storage = ensureDurableJobStorage(input.storage)
  const sourceAdapter = requireSourceAdapter(input.sourceAdapter)
  const key = backgroundJobKey(input)
  const job = await storage.get(key)
  if (!job) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_NOT_FOUND',
      'large-BOM background expansion job was not found',
      { jobIdPresent: Boolean(optionalString(input.jobId)) },
      404,
    )
  }
  if (job.status === 'completed') return cloneJson(job)
  if (!['queued', 'running', 'paused', 'failed'].includes(job.status)) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_RUN_REJECTED',
      'large-BOM background expansion job cannot be run from this status',
      { status: safeEvidenceToken(job.status, 'status') || undefined },
      409,
    )
  }
  requiredPrincipal(job.principal)
  const expansionOptions = isPlainObject(input.expansionOptions) ? input.expansionOptions : {}
  const runningAt = isoNow(typeof input.now === 'function' ? input.now() : undefined)
  job.status = 'running'
  job.authoritative = false
  // The caps this run enforces, recorded BEFORE the first source read — see
  // `effectiveExpansionBudgets`. `updateJobFromExpansion` rewrites the same
  // stanza from the expansion summary afterwards; the two agree by
  // construction, and this one is what survives an adapter throw.
  job.budgets = effectiveExpansionBudgets(expansionOptions)
  job.updatedAt = runningAt
  await storage.set(key, job)

  let expansion
  try {
    expansion = await expandPlmProjectBom({
      sourceAdapter,
      projectNo: job.parameters && job.parameters.projectNo,
      // F1c 根选择规则,taken from the job's STORED ACTION SNAPSHOT (`cloneJson(action)` at enqueue)
      // — the same seam `extensionFieldIds` / `carryPolicy` already use, and the reason it has to be
      // read here: the caller-supplied `expansionOptions` are assembled by the route module from a
      // fixed key set, so a deployment that configured `rootSelection` would otherwise get 老系统
      // roots interactively and pre-F1c roots in the background lane — the SAME project expanding to
      // two different root sets depending only on how big its BOM is.
      //
      // Listed BEFORE the spread so an explicit caller value still wins (the route stays the
      // authority over what it passes); absent on both => `undefined` => the expander's default.
      // #5862: the snapshot carries the WHOLE normalized block (`sheetMetalMatch`,
      // `sheetMetalRequiresMainPrefix` included), and a snapshot taken before those keys existed
      // re-normalizes to the老系统 defaults for them — so both lanes read one rule set.
      rootSelection: job.actionSnapshot && job.actionSnapshot.rootSelection,
      ...expansionOptions,
    })
  } catch (error) {
    const failedAt = isoNow(typeof input.now === 'function' ? input.now() : undefined)
    job.status = 'failed'
    job.authoritative = false
    job.progress = {
      rowsExpanded: 0,
      readCount: 0,
      frontierRemaining: 0,
      completedChunks: 0,
    }
    // NO EXPANSION, so no `readDiagnostics` to project — but the throw itself
    // still names an object and a cause class, and losing those is exactly the
    // hole this change closes. `readFailures` stays absent here (there is no
    // per-read record to report), which is itself the signal that the run died
    // before the expander could summarize.
    job.evidence = attachReadFailureEvidence({
      sourceKind: job.sourceKind,
      readObjects: [],
      errorTypes: [safeErrorType(error)],
      readDiagnosticShapePresent: false,
    }, { errors: [thrownErrorDetail(error)] })
    job.updatedAt = failedAt
    logLargeBomJobFailure(input.logger, job)
    await storage.set(key, job)
    return cloneJson(job)
  }

  const completedAt = isoNow(typeof input.now === 'function' ? input.now() : undefined)
  updateJobFromExpansion(job, expansion, completedAt, input.logger)
  await storage.set(key, job)
  return cloneJson(job)
}

function normalizeExistingRows(rows) {
  if (rows === undefined || rows === null) return []
  if (!Array.isArray(rows)) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_PLAN_EXISTING_ROWS_INVALID',
      'existingRows must be an array',
      { field: 'existingRows' },
    )
  }
  for (let index = 0; index < rows.length; index += 1) {
    if (!isPlainObject(rows[index])) {
      throw new StockPreparationLargeBomJobError(
        'LARGE_BOM_PLAN_EXISTING_ROWS_INVALID',
        'existingRows entries must be objects',
        { field: 'existingRows', index },
      )
    }
  }
  return rows.map(cloneJson)
}

function largeBomPlanRevision({ job, plan, existingRows, conflictPolicyReview }) {
  return hashJson({
    artifactRevision: job.artifactRevision || (job.artifact && job.artifact.revision),
    existingRows,
    conflictPolicyReview: conflictPolicyReview || null,
    plan: {
      valid: plan.valid === true,
      counts: plan.counts || {},
      conflictTypes: plan.summary && plan.summary.conflictTypes,
      ...(plan.summary?.plmSystemFields?.includes('designUnit') ? { designUnitWritable: true } : {}),
      duplicateExpandedKeyDiagnostics: plan.summary && plan.summary.duplicateExpandedKeyDiagnostics,
      duplicateExpandedKeyResolution: plan.summary && plan.summary.duplicateExpandedKeyResolution,
    },
  })
}

function inactiveKeysOf(plan) {
  return new Set(plan.decisions.filter(d => d.decision === 'inactive').map(d => d.idempotencyKey))
}

function hasWrittenRows(job) {
  return job.counts?.created > 0 || job.counts?.updated > 0 || job.counts?.inactive > 0
}

function prepFieldsRequired(reason) {
  if (reason === 'duplicate') {
    return new StockPreparationLargeBomJobError(
      'LARGE_BOM_DUPLICATE_PREP_FIELDS_REQUIRED',
      'a duplicate row from an earlier pull still has preparation entries; nothing was written',
      { partial: false },
      409,
    )
  }
  return new StockPreparationLargeBomJobError(
    'LARGE_BOM_REPARENTED_PREP_FIELDS_REQUIRED',
    'a background pull cannot safely transfer filled preparation fields to a new BOM position',
    { partial: false },
    409,
  )
}

// Someone may fill in a predecessor between planning, approval and the first
// write. Reuse each gate's existing sheet scan and check the actual plan.
function largeBomPrepCheck(expansionJob, applyJob) {
  if (applyJob && hasWrittenRows(applyJob)) return null
  const artifact = expansionJob.planArtifact
  const plan = applyJob ? applyJob.plan : artifact?.planWithIdentityUpdates || artifact?.plan
  const checkMoves = !expansionJob.actionSnapshot?.carryPolicy && plan?.counts?.inactive
  // The same scan can find a committed ADD whose reply never reached this job.
  const retryRunId = ['paused', 'failed'].includes(applyJob?.status) ? plan?.runId : null
  if (!checkMoves && !retryRunId) return null
  const prepared = checkMoves ? preparedPositionIndex(expansionJob.artifact.rows, inactiveKeysOf(plan)) : null
  return {
    retryRunId,
    observe(row) {
      prepared?.observe(row)
    },
    assertSafe(currentPlan) {
      const refusal = prepared?.refusal(inactiveKeysOf(currentPlan))
      if (refusal) throw prepFieldsRequired(refusal)
    },
  }
}

// Keep the complete expansion for a fresh plan, but neither approval variant may survive a refusal.
async function discardLargeBomPlan(storage, key, job) {
  if (!job.planArtifact) return
  delete job.planArtifact
  delete job.planRevision
  delete job.planEvidence
  delete job.planWriteObservation
  delete job.governanceVerdict
  delete job.pullBatchPlan
  await storage.set(key, job)
}

function isAuthoritativeLargeBomPlan(job = {}) {
  if (!isAuthoritativeLargeBomExpansion(job)) return false
  const planArtifact = isPlainObject(job.planArtifact) ? job.planArtifact : {}
  const plan = isPlainObject(planArtifact.plan) ? planArtifact.plan : {}
  return Boolean(optionalString(job.planRevision || planArtifact.revision)) &&
    Array.isArray(plan.decisions)
}

function assertAuthoritativeLargeBomPlan(job = {}) {
  if (!isAuthoritativeLargeBomPlan(job)) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_PLAN_ARTIFACT_NOT_AUTHORITATIVE',
      'large-BOM apply requires a completed authoritative conflict plan artifact',
      {
        status: isPlainObject(job) ? optionalString(job.status) || undefined : undefined,
        authoritative: isPlainObject(job) ? job.authoritative === true : false,
        artifactRevisionPresent: isPlainObject(job)
          ? Boolean(optionalString(job.artifactRevision || (job.artifact && job.artifact.revision)))
          : false,
        planRevisionPresent: isPlainObject(job)
          ? Boolean(optionalString(job.planRevision || (job.planArtifact && job.planArtifact.revision)))
          : false,
      },
    )
  }
  return job
}

function requireApplyPermission(value) {
  const permission = optionalString(value)
  if (!LARGE_BOM_APPLY_PERMISSIONS.includes(permission)) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_APPLY_PERMISSION_REQUIRED',
      'large-BOM checkpoint apply requires Data Factory write/admin permission',
      { permission: permission || undefined },
      403,
    )
  }
  return permission
}

function normalizeChunkSize(value) {
  if (value === undefined || value === null || value === '') return LARGE_BOM_APPLY_DEFAULT_CHUNK_SIZE
  const parsed = nonNegativeInteger(value, 'maxDecisionsPerChunk')
  if (parsed < 1 || parsed > LARGE_BOM_APPLY_MAX_CHUNK_SIZE) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_APPLY_CHUNK_SIZE_INVALID',
      'large-BOM checkpoint apply chunk size is out of range',
      { min: 1, max: LARGE_BOM_APPLY_MAX_CHUNK_SIZE },
    )
  }
  return parsed
}

function emptyApplyCounts() {
  return Object.fromEntries(APPLY_COUNT_FIELDS.map((field) => [field, 0]))
}

function mergeCounts(left = {}, right = {}) {
  const out = emptyApplyCounts()
  for (const field of APPLY_COUNT_FIELDS) {
    out[field] = nonNegativeInteger(left[field], field) + nonNegativeInteger(right[field], field)
  }
  return out
}

function mergeTokenList(left = [], right = []) {
  const out = []
  for (const token of [...left, ...right]) {
    if (typeof token === 'string' && token && !out.includes(token)) out.push(token)
  }
  return out.sort()
}

function countManualConfirmDecisions(plan = {}) {
  return Array.isArray(plan.decisions)
    ? plan.decisions.filter((decision) => decision && decision.decision === 'manual_confirm').length
    : 0
}

/**
 * KEPT DUPLICATES (「几条都留着」): a plan that writes several rows for one material is written only after a person saw
 * how many. Same rule and same code as the small apply (stock-preparation-table-actions.cjs); checked when a checkpoint
 * job is approved, and again before every chunk for a job that carries no acknowledgement.
 */
function assertDuplicateResolutionAccepted(plan, accepted, details = {}) {
  const resolution = plan.summary && plan.summary.duplicateExpandedKeyResolution
  if (!resolution || !(Number(resolution.resolvedGroupCount || 0) > 0)) return false
  if (accepted === true) return true
  throw new StockPreparationLargeBomJobError(
    'TABLE_ACTION_DUPLICATE_RESOLUTION_REVIEW_REQUIRED',
    'resolved duplicate groups require acceptDuplicateResolution=true',
    { ...details, partial: false },
    409,
  )
}

function requireTargetSnapshot(job = {}) {
  const target = job.actionSnapshot && job.actionSnapshot.target
  if (!isPlainObject(target)) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_APPLY_TARGET_REQUIRED',
      'large-BOM checkpoint apply requires a server-configured target binding',
      { targetPresent: false },
    )
  }
  return cloneJson(target)
}

function requireCheckpointRecordsApi(recordsApi) {
  if (
    !recordsApi ||
    typeof recordsApi.queryRecords !== 'function' ||
    typeof recordsApi.createRecord !== 'function' ||
    typeof recordsApi.patchRecord !== 'function'
  ) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_APPLY_RECORDS_API_UNAVAILABLE',
      'large-BOM checkpoint apply requires queryRecords/createRecord/patchRecord records API',
      { field: 'recordsApi' },
      501,
    )
  }
  return recordsApi
}

async function createLargeBomCheckpointApplyJob(input = {}) {
  const storage = ensureDurableJobStorage(input.storage)
  const scope = requiredJobScope(input)
  const principal = requiredPrincipal(input.principal)
  const permission = requireApplyPermission(input.permission)
  const sourceJob = await loadLargeBomBackgroundExpansionJob({
    storage,
    ...scope,
    actionId: input.actionId,
    jobId: input.jobId,
  })
  assertAuthoritativeLargeBomPlan(sourceJob)
  assertCurrentExpansion(sourceJob)
  const planArtifact = sourceJob.planArtifact
  // The person's yes to the held rows that the pull itself can ask about. Without it, or with any other held row, the held
  // plan stays.
  const identityUpdatesAccepted = isPlainObject(planArtifact.planWithIdentityUpdates) && saysYesToIdentityUpdates(input, heldIdentityChangesOf(planArtifact.plan))
  const plan = cloneJson(identityUpdatesAccepted ? planArtifact.planWithIdentityUpdates : planArtifact.plan)
  // Batch-refresh step 4 PR-3b: a governed-shape plan or an unconsulted expansion is refused HERE — before the
  // manual-confirm acknowledgement, before the binder's bump (a refusal supersedes nothing) and before the job is stored.
  assertLargePlanApprovable(sourceJob, plan)
  const manualConfirmCount = countManualConfirmDecisions(plan)
  if (manualConfirmCount > 0 && input.acceptManualConfirmHold !== true) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_APPLY_MANUAL_CONFIRM_ACK_REQUIRED',
      'large-BOM checkpoint apply requires explicit acknowledgement for held manual-confirm rows',
      { manualConfirmCount },
      409,
    )
  }
  // Before the binder's bump and before the job is stored: the same expansion can be approved again with the yes.
  const duplicateResolutionAccepted = assertDuplicateResolutionAccepted(plan, input.acceptDuplicateResolution)
  const target = requireTargetSnapshot(sourceJob)
  // Use the approved variant before superseding any earlier plan or storing a job.
  try {
    input.assertPlanFits?.(plan)
  } catch (error) {
    if (error.code === 'TABLE_ACTION_CAPACITY_EXCEEDED' || error.code === 'LARGE_BOM_REPARENTED_PREP_FIELDS_REQUIRED'
      || error.code === 'LARGE_BOM_DUPLICATE_PREP_FIELDS_REQUIRED') {
      await discardLargeBomPlan(storage, backgroundJobKey(input), sourceJob)
    }
    throw error
  }
  const applyJobId = safeEvidenceToken(
    (typeof input.createApplyJobId === 'function' ? input.createApplyJobId() : '') ||
      optionalString(input.applyJobId) ||
      defaultApplyJobId(),
    'applyJobId',
  )
  const now = isoNow(typeof input.now === 'function' ? input.now() : undefined)
  // PLAN GENERATION (batch-refresh phase 0 step 1): approving a checkpoint job SUPERSEDES every earlier
  // plan of this write scope (small tokens and earlier approved jobs alike). The route's binder bumps
  // (a live writer's acquire moved the epoch, so with the expectation below it is refused 409
  // PLAN_SUPERSEDED `expansion_stale` — then no job is created) and the job records the generation it was
  // approved under, ALONGSIDE planRevision / targetRevision, never inside them.
  // No binder (the lock service is not wired) creates an UNBOUND job, which no chunk will run.
  //
  // P1-b: the bump is CONDITIONAL on the generation the expansion observed and the plan re-checked (token
  // AND fencing epoch unchanged — the binder passes it to the lock as `expect`, which pins it in the CAS).
  // An expansion / plan carrying no observation is refused `expansion_unbound`; a stale one
  // `expansion_stale` (from the lock). Both before any job exists.
  let writeBinding = null
  if (typeof input.writeGenerationBinder === 'function') {
    const observed = storedWriteObservation(sourceJob.planWriteObservation)
    const expansionObserved = storedWriteObservation(sourceJob.writeObservation)
    if (!observed || !expansionObserved || JSON.stringify(observed) !== JSON.stringify(expansionObserved)) {
      throw expansionUnbound()
    }
    // The whole observation — token, epoch and, when the expansion saw an expired lease, that lease's id
    // and seq (review round 4) — is the bump's expectation.
    writeBinding = normalizeLargeBomWriteBinding(await input.writeGenerationBinder({ ...observed }))
    if (writeBinding.writeScope !== observed.writeScope) {
      throw new StockPreparationProjectWriteLockError(409, PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED, 'the approval bound a different sheet than the expansion observed', { reason: 'scope_changed', partial: false })
    }
  }
  const job = {
    jobId: applyJobId,
    ...scope,
    actionId: sourceJob.actionId,
    sourceJobId: sourceJob.jobId,
    status: 'queued',
    planRevision: sourceJob.planRevision || planArtifact.revision,
    targetRevision: hashJson(pullActionForRevision(sourceJob.actionSnapshot, plan).target),
    approvalPresent: true,
    approval: {
      principal,
      permission,
      acceptManualConfirmHold: input.acceptManualConfirmHold === true,
      // Only on a plan with kept duplicates, so every other job is stored byte-identical.
      ...(duplicateResolutionAccepted ? { acceptDuplicateResolution: true } : {}),
      ...(identityUpdatesAccepted ? { acceptIdentityUpdates: true } : {}),
      approvedAt: now,
    },
    permission,
    target,
    template: sourceJob.actionSnapshot && sourceJob.actionSnapshot.template
      ? cloneJson(sourceJob.actionSnapshot.template)
      : undefined,
    plan,
    // OPTIONAL pack-aware ownership band, SNAPSHOTTED at approval time next to planRevision /
    // targetRevision, for the same reason they are: a checkpoint apply advances over many separate
    // HTTP requests, and an input read live inside each chunk would let an install (or a column
    // deleted in the UI) mid-run hand two chunks of ONE approved job two different writable bands —
    // some rows written with the pack's `ext_` columns in the band and some without, inside one
    // apply the operator approved once.
    //
    // Key ABSENT when the resolver returned undefined (no ledger / no pack / read failure), so a
    // job created on a deployment with no pack installed is byte-identical to the pre-wiring job.
    ...(input.installedFieldProperties === undefined || input.installedFieldProperties === null
      ? {}
      : { installedFieldProperties: cloneJson(input.installedFieldProperties) }),
    // 批次标识 BI-1b (design §6.4): the expansion's pull-batch plan rides into the apply job (a conditional key: a job
    // planned while the sheet did not stamp carries none, byte-identical to the pre-BI-1b job). Every chunk stamps from
    // THIS copy, never from a live read, exactly like the ownership band above.
    ...(isPlainObject(sourceJob.pullBatchPlan) ? { pullBatchPlan: cloneJson(sourceJob.pullBatchPlan) } : {}),
    totalDecisions: Array.isArray(plan.decisions) ? plan.decisions.length : 0,
    checkpoint: {
      nextDecisionIndex: 0,
      completedChunks: 0,
    },
    counts: emptyApplyCounts(),
    evidence: {
      resultStatuses: [],
      errorCodes: [],
      fieldCategories: ['plm_system'],
    },
    createdAt: now,
    updatedAt: now,
    // Present only when bound, so an unbound (lock-less) job is byte-identical to the pre-lock job.
    ...(writeBinding || {}),
  }
  await storage.set(checkpointApplyJobKey({ ...scope, actionId: sourceJob.actionId, applyJobId }), job)
  return cloneJson(job)
}

function normalizeLargeBomWriteBinding(binding) {
  if (!isPlainObject(binding)
    || typeof binding.writeScope !== 'string' || !binding.writeScope
    || typeof binding.writeGenerationToken !== 'string' || !binding.writeGenerationToken
    || !Number.isInteger(binding.writeGeneration) || binding.writeGeneration < 0) {
    throw new StockPreparationProjectWriteLockError(500, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'the project write generation binder returned no usable binding', { reason: 'binding_malformed' })
  }
  return Object.fromEntries(WRITE_BINDING_KEYS.map((key) => [key, binding[key]]))
}

function requireLargeBomProjectWriteGuard(guard) {
  if (!guard || typeof guard.beforeWrite !== 'function' || typeof guard.scopeKey !== 'string' || typeof guard.generationToken !== 'string') {
    throw new StockPreparationProjectWriteLockError(501, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'large-BOM checkpoint apply requires the project write lock; nothing is written without it')
  }
  return guard
}

async function loadLargeBomCheckpointApplyJob(input = {}) {
  const storage = ensureDurableJobStorage(input.storage)
  const key = checkpointApplyJobKey({ ...input, applyJobId: input.applyJobId || input.jobId })
  const job = await storage.get(key)
  if (!job) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_APPLY_JOB_NOT_FOUND',
      'large-BOM checkpoint apply job was not found',
      { applyJobIdPresent: Boolean(optionalString(input.applyJobId || input.jobId)) },
      404,
    )
  }
  return cloneJson(job)
}

function nextDecisionIndex(job = {}) {
  return nonNegativeInteger(job.checkpoint && job.checkpoint.nextDecisionIndex, 'checkpoint.nextDecisionIndex')
}

function completedChunks(job = {}) {
  return nonNegativeInteger(job.checkpoint && job.checkpoint.completedChunks, 'checkpoint.completedChunks')
}

function mergeApplyEvidence(job, applyResult) {
  const publicResult = summarizeApplyResultForEvidence(applyResult)
  const evidence = isPlainObject(job.evidence) ? job.evidence : {}
  job.evidence = {
    resultStatuses: mergeTokenList(evidence.resultStatuses, publicResult.resultStatuses),
    errorCodes: mergeTokenList(evidence.errorCodes, publicResult.errorCodes),
    fieldCategories: mergeTokenList(evidence.fieldCategories, ['plm_system']),
  }
}

function terminalApplyStatus(counts = {}) {
  if (nonNegativeInteger(counts.failed, 'failed') > 0 || nonNegativeInteger(counts.held, 'held') > 0) return 'partial'
  return 'succeeded'
}

function acquireCheckpointApplyRun(key) {
  if (activeCheckpointApplyRuns.has(key)) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_APPLY_RUN_IN_PROGRESS',
      'large-BOM checkpoint apply job already has a running chunk',
      { status: 'running' },
      409,
    )
  }
  activeCheckpointApplyRuns.add(key)
  let released = false
  return () => {
    if (released) return
    released = true
    activeCheckpointApplyRuns.delete(key)
  }
}

async function runLargeBomCheckpointApplyJobChunk(input = {}) {
  const storage = ensureDurableJobStorage(input.storage)
  const key = checkpointApplyJobKey({ ...input, applyJobId: input.applyJobId || input.jobId })
  const release = acquireCheckpointApplyRun(key)
  try {
    const job = await storage.get(key)
    if (!job) {
      throw new StockPreparationLargeBomJobError(
        'LARGE_BOM_APPLY_JOB_NOT_FOUND',
        'large-BOM checkpoint apply job was not found',
        { applyJobIdPresent: Boolean(optionalString(input.applyJobId || input.jobId)) },
        404,
      )
    }
    if (['succeeded', 'partial'].includes(job.status)) return cloneJson(job)
    if (job.status === 'running') {
      throw new StockPreparationLargeBomJobError(
        'LARGE_BOM_APPLY_RUN_IN_PROGRESS',
        'large-BOM checkpoint apply job already has a running chunk',
        { status: 'running' },
        409,
      )
    }
    if (!['queued', 'paused', 'failed'].includes(job.status)) {
      throw new StockPreparationLargeBomJobError(
        'LARGE_BOM_APPLY_RUN_REJECTED',
        'large-BOM checkpoint apply job cannot be run from this status',
        { status: safeEvidenceToken(job.status, 'status') || undefined },
        409,
      )
    }
    const plan = isPlainObject(job.plan) && Array.isArray(job.plan.decisions) ? job.plan : null
    if (!plan) {
      throw new StockPreparationLargeBomJobError(
        'LARGE_BOM_APPLY_PLAN_INVALID',
        'large-BOM checkpoint apply job is missing a private conflict plan',
        { planPresent: false },
      )
    }
    const chunkSize = normalizeChunkSize(input.maxDecisionsPerChunk)
    const recordsApi = requireCheckpointRecordsApi(input.recordsApi)
    // PILOT LANE CHECK (batch-refresh step 3 PR B; plan §5.1 / §9.4 L02): the route's pilot gate runs
    // AGAIN here, inside the sheet write lease, BEFORE the generation binding is compared and BEFORE the
    // job turns `running` — so a job approved before its project became a pilot is refused with the pilot
    // code (never PLAN_SUPERSEDED, never a write), and the job is left exactly as it was (status, checkpoint,
    // counts untouched; this request advanced nothing). The route always passes it; a direct lib caller
    // without one keeps the pre-PR-B path.
    if (typeof input.largeLanePilotCheck === 'function') {
      await input.largeLanePilotCheck({ target: cloneJson(job.target), applyJobId: job.jobId })
    }
    // PROJECT WRITE GUARD (batch-refresh phase 0 step 1): the route holds the sheet write lease around
    // this chunk. Required (501), and BEFORE any job write the job's approval binding must be the
    // generation the lease grant observed — a newer preview or approval of this project since then
    // refuses 409 PLAN_SUPERSEDED and leaves the job exactly as it was; a job approved before bindings
    // existed is refused `job_unbound`. Its remedy is a NEW expansion (start -> run -> plan -> approve):
    // re-approving the old expansion is refused `expansion_unbound`, since that expansion carries no
    // write observation either. The orphaned job's landed rows are re-planned as existing rows by their
    // idempotency keys (UPDATE / SKIP, never a second ADD), so nothing is written twice.
    const projectWriteGuard = requireLargeBomProjectWriteGuard(input.projectWriteGuard)
    assertWriteBindingMatchesGuard(job, projectWriteGuard, { unboundReason: 'job_unbound' })
    // P1-a: the chunk's writes are host-fenced; a host that cannot honour the fence refuses here, before
    // the job is touched (the writer re-checks).
    assertHostFencedWriteSupported(recordsApi, projectWriteGuard)
    // REFRESH GOVERNANCE GATE (batch-refresh step 4 PR-3a, LB-1; design §7.1 row 11): INSIDE the lease, after
    // the binding and the host fence, BEFORE the terminal write and before the job turns `running` — every chunk
    // (a resume of a paused / failed job and every job approved before its project became governed included)
    // re-consults. Governed => 409 STOCK_PREP_REFRESH_LARGE_LANE_REFUSED, unreadable => 503, retargeted => 409;
    // a route that did not wire the gate => 501 `chunk_gate_absent`. The verdict is then checked against the
    // plan with the writer's own zero-IO tripwire HERE, so no writer refusal can fire after `running` (a throw
    // there would strand the job — F-7 class). On any refusal the job is untouched: no status, checkpoint or
    // count moves and nothing is stored.
    if (typeof input.refreshGovernanceGate !== 'function') {
      throw new StockPreparationProjectWriteLockError(501, 'STOCK_PREP_REFRESH_GOVERNANCE_UNCONSULTED', 'a large-BOM chunk needs the refresh governance gate; nothing was written', { reason: 'chunk_gate_absent', partial: false })
    }
    const governance = await input.refreshGovernanceGate({ target: cloneJson(job.target), applyJobId: job.jobId })
    assertWriterAdmitsPlan({ plan, governance, writeFence: projectWriteGuard })
    // A job approved before the acknowledgement existed carries none: refused like `job_unbound` above, the job left as
    // it was. Its remedy is a NEW expansion, whose plan reads the rows it already wrote as existing rows.
    assertDuplicateResolutionAccepted(plan, isPlainObject(job.approval) && job.approval.acceptDuplicateResolution, { reason: 'job_unacknowledged' })
    // A chunk of holds can advance the checkpoint without a write. Conversely,
    // a first chunk stopped midway can already have ADDs in the sheet scan.
    const start = nextDecisionIndex(job)
    // A fenced stop retries the decision at start. A paused chunk attempted only those before it.
    if (!hasWrittenRows(job)) input.assertPlanFits?.(plan, job.status === 'failed' ? start + 1 : start)
    // 批次标识 BI-1b (design §6.4): the route's pull-batch gate, INSIDE the lease and BEFORE the job turns `running`, on
    // every chunk (resumes and takeovers included): 409 INSTALL_IN_PROGRESS / JOB_REPLAN_REQUIRED and 503 leave the job
    // untouched. No gate (a direct lib caller) / switch off => null: the chunk is byte-identical.
    const pullBatchRun = typeof input.pullBatchGate === 'function' ? await input.pullBatchGate({ job: cloneJson(job) }) : null
    const decisions = plan.decisions
    // Keep original indexes for abort and resume. Skips need no host write, including those after the last write.
    let end = start
    let writes = 0
    while (end < decisions.length) {
      if (decisions[end]?.decision !== 'skip') {
        if (writes === chunkSize) break
        writes += 1
      }
      end += 1
    }
    // Mark only after all gates pass, before even storing 'running'. A held row changes nothing on the sheet.
    if (typeof input.onRunAdmitted === 'function') {
      const overUnfinishedWrite = await input.onRunAdmitted(decisions.slice(start, end).some(decisionChangesRow))
      // This job's own mark covers the one of an earlier write. Kept for its later batches; absent otherwise.
      if (overUnfinishedWrite === true) job.overUnfinishedWrite = true
    }
    if (start >= decisions.length) {
      job.status = terminalApplyStatus(job.counts)
      job.updatedAt = isoNow(typeof input.now === 'function' ? input.now() : undefined)
      await storage.set(key, job)
      // 批次标识 BI-1b (design §3.6): the link is finished ONCE, at the job's terminal status, with the job's total.
      if (pullBatchRun && pullBatchRun.stamp) await pullBatchRun.finish({ writerStatus: job.status === 'succeeded' ? 'succeeded' : 'partial', createdRowCount: Number.isSafeInteger(job.pullBatchStampedRowCount) ? job.pullBatchStampedRowCount : 0 })
      return cloneJson(job)
    }

    const runningAt = isoNow(typeof input.now === 'function' ? input.now() : undefined)
    job.status = 'running'
    job.updatedAt = runningAt
    await storage.set(key, job)

    const chunkPlan = {
      ...plan,
      decisions: decisions.slice(start, end).map(cloneJson),
    }
    const applyResult = await applyStockPreparationPlan({
      permission: job.permission,
      plan: chunkPlan,
      target: job.target,
      template: job.template,
      // Same OPTIONAL projection the plan was built from. Threading it here too keeps
      // the human wall extended at WRITE time and not only at plan time — a chunked
      // apply must not be the one path where a pack `ext_` human column slips through.
      //
      // THE STORED SNAPSHOT WINS over any per-call input: the band belongs to the approved job, so
      // every chunk of one job writes through the band resolved when that job was approved. The
      // `input` fallback survives only for a job carrying NO snapshot — a direct caller, or a job
      // approved before this key existed — and there it is the pre-existing contract, not a
      // widening: a job that HAS a snapshot can never be widened by its caller.
      installedFieldProperties: Object.prototype.hasOwnProperty.call(job, 'installedFieldProperties')
        ? job.installedFieldProperties
        : input.installedFieldProperties,
      recordsApi,
      // I1: one holder CAS (lease + epoch + seq + generation) immediately before every host write, and the
      // same lease + generation re-checked by the host inside every record write transaction (P1-a).
      writeFence: projectWriteGuard,
      writeFenceRequired: true,
      // PR-3a (LB-2): the gate's verdict (consulted inside this lease) — the writer re-checks it.
      governance,
      // 批次标识 BI-1b: the create leg's side input, keyed large:<apply job id> (absent => byte-identical writer call).
      ...(pullBatchRun && pullBatchRun.stamp ? { pullBatchStamp: pullBatchRun.stamp } : {}),
    })

    job.counts = mergeCounts(job.counts, applyResult.counts)
    mergeApplyEvidence(job, applyResult)
    // 批次标识 BI-1b: conditional job keys (ON only, values-free, never in a public projection): the running total of
    // CONFIRMED stamped creates — what the link records BY VALUE at the terminal status — and the run summary.
    if (pullBatchRun) {
      if (pullBatchRun.stamp && isPlainObject(applyResult.pullBatch) && Number.isSafeInteger(applyResult.pullBatch.stampedRowCount)) {
        job.pullBatchStampedRowCount = (Number.isSafeInteger(job.pullBatchStampedRowCount) ? job.pullBatchStampedRowCount : 0) + applyResult.pullBatch.stampedRowCount
      }
      job.pullBatchRun = mergeLargePullBatchRun(job.pullBatchRun, pullBatchRun, applyResult)
    }
    if (applyResult.status === 'aborted') {
      // FENCED STOP mid-chunk: decisions [start, start + k) ran, k did not. The checkpoint records exactly
      // that, the job is `failed` (resumable from start + k by a later run that holds the lease and whose
      // binding is current), and the stop's code joins the values-free evidence.
      const stoppedAt = start + applyResult.abort.index
      job.checkpoint = {
        nextDecisionIndex: stoppedAt,
        completedChunks: completedChunks(job),
      }
      job.evidence = {
        ...job.evidence,
        errorCodes: mergeTokenList(job.evidence && job.evidence.errorCodes, [applyResult.abort.code]),
      }
      job.status = 'failed'
      job.updatedAt = isoNow(typeof input.now === 'function' ? input.now() : undefined)
      await storage.set(key, job)
      const source = applyResult.abort.error
      throw new StockPreparationProjectWriteLockError(
        source && Number.isInteger(source.status) ? source.status : 409,
        applyResult.abort.code,
        source && source.message ? source.message : 'the large-BOM chunk stopped before finishing',
        {
          ...(source && isPlainObject(source.details) ? source.details : {}),
          // Rows may have landed whenever a host write was attempted (review round 2), not only when one
          // was confirmed.
          partial: countAttemptedHostWrites(applyResult) > 0,
          written: Number(applyResult.written || 0),
          attemptedWrites: countAttemptedHostWrites(applyResult),
          counts: { ...applyResult.counts },
          abortedAtDecisionIndex: stoppedAt,
        },
      )
    }
    job.checkpoint = {
      nextDecisionIndex: end,
      completedChunks: completedChunks(job) + 1,
    }
    job.status = end >= decisions.length ? terminalApplyStatus(job.counts) : 'paused'
    job.updatedAt = isoNow(typeof input.now === 'function' ? input.now() : undefined)
    await storage.set(key, job)
    // 批次标识 BI-1b (design §3.6): finished ONCE, at the terminal status, with the job's total (best effort).
    if (pullBatchRun && pullBatchRun.stamp && LARGE_BOM_CHECKPOINT_APPLY_TERMINAL_STATUSES.includes(job.status)) {
      await pullBatchRun.finish({ writerStatus: job.status === 'succeeded' ? 'succeeded' : 'partial', createdRowCount: Number.isSafeInteger(job.pullBatchStampedRowCount) ? job.pullBatchStampedRowCount : 0 })
    }
    return cloneJson(job)
  } finally {
    release()
  }
}

async function planLargeBomBackgroundExpansionJob(input = {}) {
  const storage = ensureDurableJobStorage(input.storage)
  const key = backgroundJobKey(input)
  // PR-3b: the route's not-governed verdict, checked before any IO (a malformed one is a route defect, 500).
  const governanceVerdict = normalizeLargePlanGovernanceVerdict(input.governanceVerdict)
  const job = await storage.get(key)
  if (!job) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_NOT_FOUND',
      'large-BOM background expansion job was not found',
      { jobIdPresent: Boolean(optionalString(input.jobId)) },
      404,
    )
  }
  assertAuthoritativeLargeBomExpansion(job)
  assertCurrentExpansion(job)
  // P1-b: a plan is made only while the sheet's write generation is still the one the expansion
  // observed (token compared; the epoch is compared at approval, inside the bump's CAS). Stale ->
  // 409 PLAN_SUPERSEDED `expansion_stale`; an unobserved (legacy) expansion -> `expansion_unbound`.
  // Both before the plan is computed or the job is touched. The checked observation is recorded with the
  // plan; approval requires it. No reader (no lock service wired) -> the pre-lock behaviour.
  let planWriteObservation = null
  if (typeof input.writeGenerationReader === 'function') {
    const observed = storedWriteObservation(job.writeObservation)
    if (!observed) throw expansionUnbound()
    const current = await input.writeGenerationReader(observed.writeScope)
    // Token, epoch and (when one was recorded) the expired lease's id + seq — the same rule as approval.
    if (!generationMatchesObservation(current, observed)) {
      throw expansionStale(current && Number.isInteger(current.generation) ? current.generation : undefined)
    }
    planWriteObservation = observed
  }
  const artifact = isPlainObject(job.artifact) ? job.artifact : {}
  const expandedRows = Array.isArray(artifact.rows) ? artifact.rows.map(cloneJson) : []
  const existingRows = normalizeExistingRows(input.existingRows)
  const conflictPolicyReview = isPlainObject(input.conflictPolicyReview) ? cloneJson(input.conflictPolicyReview) : undefined
  // O-1 (batch-refresh step 4 PR-3b): an EXPLICIT literal — no `continuation` key and no spread of `input`, so the large
  // planner never plans a governed project's projection and its plan never carries `holds` (a governed project is
  // refused by the route before this point). Pinned by the step-4 scan suite (SC-7) and the O-1 planner spy.
  const planWith = (acceptIdentityUpdates, plannedAt) => planStockPreparationConflicts({
    template: job.actionSnapshot && job.actionSnapshot.template,
    designUnitWritable: input.designUnitWritable === true,
    targetObjectId: job.actionSnapshot?.target?.objectId,
    conflictStrategy: job.actionSnapshot && job.actionSnapshot.conflictStrategy,
    expandedRows,
    existingRows,
    rowErrors: [],
    runId: input.runId || `large-bom:${job.jobId}`,
    plannedAt,
    acceptIdentityUpdates,
    specificationFromName: !specSlotDeclaredFor(job.actionSnapshot),
    duplicatePolicyReview: conflictPolicyReview,
    // OPTIONAL pack-aware ownership projection, threaded (never fetched — this module
    // does no field I/O). Omitted => the frozen-template bands, i.e. today's behaviour.
    installedFieldProperties: input.installedFieldProperties,
    // F1c/F1c-b: same DECLARED extension band as the interactive path, taken from the job's stored
    // action snapshot (`cloneJson(action)`) — a background apply must fill the same FIVE pack
    // columns an interactive one does (F1c: 当前组件排序号 / 父组件排序号 / 名称及规格; F1c-b:
    // 父组件图号 / 父组件名称), or one project would carry different columns depending on how big
    // its BOM is.
    //
    // DECLARED, NOT YET LANDED on this path. The declaration below is one of two halves; the other
    // is `installedFieldProperties` just above, and the large-BOM HTTP routes do not pass it
    // (`resolveInstalledFieldProperties` appears only on the interactive routes) — so the band this
    // module plans against is template-only and `pickFields` leaves every `ext_` id outside it.
    // Today a project that goes down the background path therefore still gets NONE of the five
    // columns on its sheet; the tests here prove the planner-level wiring, not the route. Wiring
    // that route is an owner item (F1c's pre-existing gap, carried into F1c-b).
    extensionFieldIds: job.actionSnapshot && job.actionSnapshot.extensionFieldIds,
    // W4 carry: threaded from the job's stored action snapshot (cloneJson of the
    // normalized deploy config). Absent => byte-identical pre-wiring planning.
    carryPolicy: job.actionSnapshot && job.actionSnapshot.carryPolicy,
  })
  const plan = planWith(false, input.plannedAt)
  // The existing rows are not kept with the job. Check the retirements a yes would add too.
  const heldIdentityChanges = heldIdentityChangesOf(plan)
  const planWithIdentityUpdates = heldIdentityChanges && heldIdentityChanges.onlyHolds ? planWith(true, plan.plannedAt) : null
  const writablePlan = planWithIdentityUpdates || plan
  // The interactive replacement needs the predecessor's version and one atomic write.
  // A JSON snapshot and independent chunks cannot provide either. A manual_confirm
  // acknowledgement could still release the rest of the plan, so refuse the whole pull.
  if (!job.actionSnapshot?.carryPolicy && writablePlan.counts.inactive > 0) {
    const refusal = prepFieldsRefusal(existingRows, expandedRows, inactiveKeysOf(writablePlan))
    if (refusal) {
      await discardLargeBomPlan(storage, key, job)
      throw prepFieldsRequired(refusal)
    }
  }
  const revision = largeBomPlanRevision({ job, plan, existingRows, conflictPolicyReview })
  // 批次标识 BI-1b (design §6.4, P-3): the route's pull-batch planner, called with the plan and the artifact rows AFTER the
  // revision (never hashed) and BEFORE the job is touched; its answer is the job's SIBLING pullBatchPlan, kept out of
  // every public projection (the evidence summaries are allow-lists). Absent / null => no key. Over the plan of a yes where
  // there is one: it adds the rows of the held plan and more, and the writer refuses an ADD that this does not cover.
  const pullBatchPlan = typeof input.pullBatchPlanFor === 'function'
    ? normalizeStoredPullBatchPlan(await input.pullBatchPlanFor({ plan: writablePlan, artifactRows: expandedRows }))
    : null
  // 未配置来源的项目只在清旧值时留存单位映射。
  if (job.actionSnapshot?.projectTarget && input.projectUnitId && writablePlan.summary.plmSystemFields.includes('designUnit')) {
    job.actionSnapshot.target.fieldIdMap.designUnit = input.projectUnitId
  }
  job.planRevision = revision
  job.planArtifact = {
    revision,
    artifactRevision: job.artifactRevision || artifact.revision,
    plan: cloneJson(plan),
    ...(planWithIdentityUpdates ? { planWithIdentityUpdates: cloneJson(planWithIdentityUpdates) } : {}),
    existingRowCount: existingRows.length,
    plannedAt: plan.plannedAt,
  }
  job.planEvidence = summarizeConflictPlanForEvidence(plan)
  // 批次标识 BI-1b: replaced on every plan, like the write observation below.
  if (pullBatchPlan) job.pullBatchPlan = pullBatchPlan
  else delete job.pullBatchPlan
  // Replaced on every plan: a plan made without the reader carries none (and a lock-wired approval
  // refuses it), never the observation an earlier plan recorded.
  if (planWriteObservation) job.planWriteObservation = planWriteObservation
  else delete job.planWriteObservation
  // PR-3b: the same rule for the governance verdict — a plan made without one carries none (and approval refuses it).
  if (governanceVerdict) job.governanceVerdict = governanceVerdict
  else delete job.governanceVerdict
  job.updatedAt = isoNow(typeof input.now === 'function' ? input.now() : undefined)
  await storage.set(key, job)
  return cloneJson(job)
}

function summarizeLargeBomBackgroundExpansionJobForEvidence(job = {}) {
  if (!isPlainObject(job)) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_INVALID',
      'background expansion job must be an object',
      { field: 'job' },
    )
  }
  const evidence = isPlainObject(job.evidence) ? job.evidence : {}
  const status = normalizeStatus(job.status, LARGE_BOM_BACKGROUND_EXPANSION_STATUSES, 'status')
  const errorTypes = safeTokenList(evidence.errorTypes || job.errorTypes, 'errorTypes')
  const publicEvidence = {
    sourceKind: safeEvidenceToken(evidence.sourceKind || job.sourceKind, 'sourceKind') || undefined,
    readObjects: safeTokenList(evidence.readObjects || job.readObjects, 'readObjects'),
    errorTypes,
    scaleErrorTypes: errorTypes.filter((errorType) => LARGE_BOM_BOUNDED_ERROR_TYPES.includes(errorType)),
    readDiagnosticShapePresent: evidence.readDiagnosticShapePresent === true || job.readDiagnosticShapePresent === true,
  }
  // Conditional on the same rule as the stored stanza, so an evidence object
  // with neither stanza projects to the pre-feature key set. The route
  // (`publicBackgroundExpansionJob` -> `largeBomJobResponse`) spreads whatever
  // this returns, so nothing outside this module gates these keys.
  attachStoredDetailEvidence(publicEvidence, evidence, 'readFailures', readFailureEntry, hasAnyKey)
  attachStoredDetailEvidence(publicEvidence, evidence, 'errorDetails', errorDetailEntry, carriesObjectOrCauseClass)
  if (isPlainObject(job.planEvidence)) publicEvidence.plan = cloneJson(job.planEvidence)
  return {
    jobIdPresent: Boolean(optionalString(job.jobId)),
    actionId: safeEvidenceToken(job.actionId, 'actionId') || undefined,
    status,
    largeBom: true,
    authoritative: status === 'completed' && job.authoritative === true,
    artifactRevisionPresent: Boolean(optionalString(job.artifactRevision || (job.artifact && job.artifact.revision))),
    planRevisionPresent: Boolean(optionalString(job.planRevision || (job.planArtifact && job.planArtifact.revision))),
    projectNoPresent: job.projectNoPresent === true,
    progress: nonNegativeProjection(job.progress, BACKGROUND_PROGRESS_FIELDS),
    budgets: budgetProjection(job.budgets, BACKGROUND_BUDGET_FIELDS),
    evidence: publicEvidence,
  }
}

function isAuthoritativeLargeBomExpansion(job = {}) {
  if (!isPlainObject(job)) return false
  return job.status === 'completed' &&
    job.authoritative === true &&
    Boolean(optionalString(job.artifactRevision || (job.artifact && job.artifact.revision)))
}

function assertAuthoritativeLargeBomExpansion(job = {}) {
  if (!isAuthoritativeLargeBomExpansion(job)) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_ARTIFACT_NOT_AUTHORITATIVE',
      'large-BOM apply requires a completed authoritative expansion artifact',
      {
        status: isPlainObject(job) ? optionalString(job.status) || undefined : undefined,
        authoritative: isPlainObject(job) ? job.authoritative === true : false,
        artifactRevisionPresent: isPlainObject(job)
          ? Boolean(optionalString(job.artifactRevision || (job.artifact && job.artifact.revision)))
          : false,
      },
    )
  }
  return job
}

function summarizeLargeBomCheckpointApplyJobForEvidence(job = {}) {
  if (!isPlainObject(job)) {
    throw new StockPreparationLargeBomJobError(
      'LARGE_BOM_JOB_INVALID',
      'checkpoint apply job must be an object',
      { field: 'job' },
    )
  }
  const evidence = isPlainObject(job.evidence) ? job.evidence : {}
  const acceptedIdentityUpdates = acceptedIdentityUpdateCount(job.plan)
  return {
    jobIdPresent: Boolean(optionalString(job.jobId)),
    status: normalizeStatus(job.status, LARGE_BOM_CHECKPOINT_APPLY_STATUSES, 'status'),
    planRevisionPresent: Boolean(optionalString(job.planRevision)),
    targetRevisionPresent: Boolean(optionalString(job.targetRevision)),
    approvalPresent: job.approvalPresent === true,
    counts: nonNegativeProjection(job.counts, APPLY_COUNT_FIELDS),
    evidence: {
      resultStatuses: safeTokenList(evidence.resultStatuses || job.resultStatuses, 'resultStatuses'),
      errorCodes: safeTokenList(evidence.errorCodes || job.errorCodes, 'errorCodes'),
      fieldCategories: safeTokenList(evidence.fieldCategories || job.fieldCategories, 'fieldCategories'),
      ...(acceptedIdentityUpdates > 0 ? { acceptedIdentityUpdates } : {}),
    },
  }
}

module.exports = {
  LARGE_BOM_ARTIFACT_CHUNK_COUNT,
  LARGE_BOM_BACKGROUND_EXPANSION_STATUSES,
  LARGE_BOM_CHECKPOINT_APPLY_STATUSES,
  LARGE_BOM_CHECKPOINT_APPLY_TERMINAL_STATUSES,
  StockPreparationLargeBomJobError,
  cancelLargeBomBackgroundExpansionJob,
  countOpenLargeBomCheckpointApplyJobsForSheet,
  createLargeBomBackgroundExpansionJob,
  createLargeBomCheckpointApplyJob,
  largeBomPrepCheck,
  loadLargeBomBackgroundExpansionJob,
  loadLargeBomCheckpointApplyJob,
  planLargeBomBackgroundExpansionJob,
  publicBackgroundExpansionJob,
  publicCheckpointApplyJob,
  runLargeBomBackgroundExpansionJob,
  runLargeBomCheckpointApplyJobChunk,
  summarizeLargeBomBackgroundExpansionJobForEvidence,
  summarizeLargeBomCheckpointApplyJobForEvidence,
  isAuthoritativeLargeBomExpansion,
  assertAuthoritativeLargeBomExpansion,
  isAuthoritativeLargeBomPlan,
  assertAuthoritativeLargeBomPlan,
  __internals: {
    backgroundJobKey,
    checkpointApplyJobKey,
    LARGE_BOM_CHECKPOINT_APPLY_KEY_PREFIX,
    effectiveExpansionBudgets,
    ensureDurableJobStorage,
    attachReadFailureEvidence,
    hashJson,
    LARGE_BOM_READ_FAILURE_DETAIL_LIMIT,
    safeEvidenceToken,
    safeTokenList,
    nonNegativeInteger,
    normalizeChunkSize,
    requireCheckpointRecordsApi,
    // PR-3b: the large lane's governance verdict and approval refusals (direct lib tests).
    LARGE_PLAN_GOVERNANCE_VERDICT_KEYS,
    assertLargePlanApprovable,
    isLargePlanGovernanceVerdict,
    normalizeLargePlanGovernanceVerdict,
  },
}
