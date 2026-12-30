'use strict'

const crypto = require('node:crypto')

const { transformRecord } = require('./transform-engine.cjs')
const { checkStoredStagingRow } = require('./adapters/metasheet-staging-source-adapter.cjs')
const { validateRecord } = require('./validator.cjs')
const { computeRecordIdempotencyKey } = require('./idempotency.cjs')
const { deriveNextWatermark, normalizeWatermarkConfig } = require('./watermark.cjs')
const { sanitizeIntegrationPayload, SANITIZATION_MARKER_PATTERN } = require('./payload-redaction.cjs')
// W-1(c) LAYER 2 of TWO. Independent of the adapter's own gate: a caller that reaches this runner
// with a generic-http target is refused at TARGET RESOLUTION — before credentials are reloaded,
// before either adapter is constructed, before the first source read. The DEEP layer (the adapter
// itself) is the one that must hold alone; this one exists so a refused run costs no source read
// and leaves no half-run behind. NOTE the honest bound stated in the gate module: this layer keys
// on the connector KIND roster, so a future kind wired to the generic HTTP adapter factory outruns
// THIS layer and is caught by the adapter layer.
const {
  OUTBOUND_HTTP_WRITE_OPERATION_UPSERT,
  assertOutboundHttpWriteAuthorized,
  evaluateOutboundHttpWrite,
  isGenericHttpWriteKind,
} = require('./outbound-http-write-gate.cjs')
// E4 / G-4 PARITY (20260901). The runner holds the ONE kind-generic `targetAdapter.upsert(...)`
// call in this package, so it is the seam a K3 write actually travels through on a plain pipeline
// run. The K3 gate further down named the WebAPI kind by literal; its SIBLING `erp:k3-wise-sqlserver`
// walked past it. Refusing at target resolution keeps a refused run from costing an adapter, a
// credential reload or a source read.
const {
  K3_EXTERNAL_WRITE_SQLSERVER_TARGET_KIND,
  isK3ExternalWriteTargetKind,
  refuseK3ExternalWritePermanently,
} = require('./k3-external-write-permanent-fence.cjs')
const {
  B2A_AUTHORIZED_RUN_ID,
  B2A_PURPOSE_PIPELINE_RUNNER_READ,
  C6_WRITE_LIFECYCLE_CONTEXT,
  assertB2aReadAuthorization,
  refuseRunnerWriteOutsideC6Lifecycle,
  resolveB2aSourceObjects,
  // H-3 (finding 3): bind the config-bound second-read object between authorization and adapter
  // creation. H-4 (finding 4): refuse an armed artifact replay the config layer permits no count for.
  sourceConfigAuthorizationSnapshot,
  refuseB2aSourceConfigChangedAfterAuthorization,
  refuseB2aArtifactReplayNotAuthorized,
} = require('./b2a-trial-registry.cjs')
// R-69 1b-i: the optional abort signal / checkpoint of a governed entry, and the values-free
// `failureStage` / `errorClass` own properties a failed run's error carries (never inside `details`).
const {
  governedErrorClassOf,
  normalizeGovernedEntryOptions,
  passGovernedCheckpoint,
  tagGovernedFailure,
} = require('./governed-entry-checkpoint.cjs')
const { assertSourcePageComplete } = require('./source-page-completeness.cjs')

class PipelineRunnerError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'PipelineRunnerError'
    this.details = details
  }
}

const SOURCE_INCREMENTAL_UNSUPPORTED = 'SOURCE_INCREMENTAL_UNSUPPORTED'

class SourceIncrementalUnsupportedError extends Error {
  constructor() {
    super(`${SOURCE_INCREMENTAL_UNSUPPORTED}: the legacy read-only bridge does not support incremental reads. Set the pipeline mode to full.`)
    this.name = 'SourceIncrementalUnsupportedError'
    this.code = SOURCE_INCREMENTAL_UNSUPPORTED
  }
}

// REST API request fields like dryRun / allowInactive arrive over JSON, but
// admin tools, curl one-liners, and form helpers commonly serialize booleans
// as strings ("true" / "false") or numerics (0 / 1). Strict `=== true` on
// dryRun would silently fall through to a LIVE run when the operator typed
// dryRun: "true" in their request body. Coerce with a small allow-list so
// known truthy variants enable the flag and unknown values fail loudly.
const TRUE_BOOLEAN_TEXT = new Set(['true', '1', 'yes', 'y', 'on', '是', '启用', '开启'])
const FALSE_BOOLEAN_TEXT = new Set(['false', '0', 'no', 'n', 'off', '否', '禁用', '关闭'])
const DEFAULT_BATCH_SIZE = 1000
const MAX_BATCH_SIZE = 10000
const DEFAULT_MAX_PAGES = 100
const MAX_RUN_PAGES = 10000
const DATA_SOURCE_SQL_READONLY_KIND = 'data-source:sql-readonly'
const SENSITIVE_WATERMARK_CURSOR_PREFIX = 'dswm1:'
// DF-N2-2b: per-run cap on appended provenance events. Keeps the
// integration_runs.provenance_events JSONB column bounded (~300 bytes/event →
// ~150KB) so a large run cannot bloat the row. Overflow is surfaced as a counter
// in run details (provenanceDropped), never as a sentinel event, so the DF-N2-2a
// by-row view stays uniform. Retention/aging stays run-level (DF-N2-2 design).
const MAX_PROVENANCE_EVENTS = 500

// T-77 (D2 feedback recovery). An ERP feedback row the feedback writer could not write because its version kept moving
// (ERP_FEEDBACK_VERSION_CONFLICT after the bounded fenced re-read) is REGISTERED as an open dead letter under this
// error code — the existing integration_dead_letters table, no new storage — carrying the feedback update only
// (sourcePayload = { erpFeedbackPending: true, targetHex, projectId, objectId, keyField, update: { keyHex, fields,
// fieldsHex } }: the row key, the target and every non-message feedback value travel hex-encoded, so neither the
// store's trim nor the payload sanitizer can change them; the row key must match the letter's idempotency_key column). The target write of that row succeeded and the
// watermark advances past it, so the row is NOT fed again; instead the next live run of the same pipeline re-sends the
// registered update FEEDBACK ONLY (erpFeedbackWriter.writePending — no source read, no target adapter: the target write
// happens exactly once; update-only, never re-creating a row), after its first page's governed checkpoint and before
// it reads that page. The newest registration of a row wins and an older one is DISCARDED unsent; a fresher feedback
// that lands for a row discards its registration (createPendingErpFeedbackLedger states the rules).
// A re-sent registration is closed `replayed`. Such a letter is refused by replayDeadLetter: it is not a source record.
const ERP_FEEDBACK_PENDING_ERROR_CODE = 'ERP_FEEDBACK_PENDING'
const MAX_PENDING_ERP_FEEDBACK_PER_RUN = 200
// The drain reads at most this many pages of MAX_PENDING_ERP_FEEDBACK_PER_RUN open registrations per run (newest
// first), so a block of registrations that keep failing (a locked row, a target the pipeline no longer names) does not
// hide older, healthy ones behind it — up to this bound. A registration that keeps failing is retried every run and
// never expires on its own: closing it unsent is an operator decision (the letter stays visible in the dead letters).
const MAX_PENDING_ERP_FEEDBACK_PAGES = 5

function coerceTruthyFlag(value, field) {
  if (value === undefined || value === null) return false
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new PipelineRunnerError(`${field} must be a finite boolean, 0/1, or boolean-like string`, { field })
    }
    if (value === 1) return true
    if (value === 0) return false
    throw new PipelineRunnerError(`${field} must be 0 or 1 when given as a number`, { field, received: value })
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized.length === 0) return false
    if (TRUE_BOOLEAN_TEXT.has(normalized)) return true
    if (FALSE_BOOLEAN_TEXT.has(normalized)) return false
  }
  throw new PipelineRunnerError(`${field} must be a boolean, 0/1, or boolean-like string`, { field })
}

function normalizePositiveIntegerOption(value, { defaultValue, max }) {
  if (value === undefined || value === null || value === '') return defaultValue
  const numeric = Number(value)
  if (!Number.isInteger(numeric) || numeric <= 0) return defaultValue
  return Math.min(numeric, max)
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function trimmedString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

// H-1 (counter-review finding 1): OWN-PROPERTY marker reads, symmetric with the strip.
//
// `index.cjs`'s `withoutServerOnlyRunMarkers` strips both server-only Symbols with own-property
// `hasOwnProperty` semantics. A gate that reads a marker with plain bracket access follows the
// PROTOTYPE CHAIN — so a marker carried on an input's prototype (`Object.create({[SYM]: true})`, or a
// mutated prototype) survives the own-property strip AND satisfies a prototype-following gate. That
// asymmetry is the bypass. Read every authorization-deciding marker the SAME way it is stripped:
// own-property only. `hasOwnServerMarker` for the boolean C6 context; `ownServerMarkerValue` for the
// B2a run-id, whose value is a string rather than `true`.
function hasOwnServerMarker(input, symbol) {
  return Boolean(input) && typeof input === 'object' &&
    Object.prototype.hasOwnProperty.call(input, symbol) && input[symbol] === true
}

function ownServerMarkerValue(input, symbol) {
  if (!input || typeof input !== 'object') return undefined
  return Object.prototype.hasOwnProperty.call(input, symbol) ? input[symbol] : undefined
}

function buildCursorRunDetails(cursor) {
  if (typeof cursor === 'string' && cursor.startsWith(SENSITIVE_WATERMARK_CURSOR_PREFIX)) {
    return {
      nextCursor: null,
      nextCursorRedacted: true,
      nextCursorKind: 'watermark',
    }
  }
  return { nextCursor: cursor }
}

function resolveTargetOptions(pipeline = {}) {
  const targetOptions = pipeline.options && pipeline.options.target
  return isPlainObject(targetOptions) ? { ...targetOptions } : {}
}

function resolveSourceReadOptions(pipeline = {}) {
  const sourceOptions = pipeline.options && pipeline.options.source
  if (sourceOptions === undefined || sourceOptions === null) return { filters: {}, options: {} }
  if (!isPlainObject(sourceOptions)) {
    throw new PipelineRunnerError('pipeline.options.source must be an object', { field: 'pipeline.options.source' })
  }
  if (sourceOptions.filters !== undefined && sourceOptions.filters !== null && !isPlainObject(sourceOptions.filters)) {
    throw new PipelineRunnerError('pipeline.options.source.filters must be an object', { field: 'pipeline.options.source.filters' })
  }
  const filters = isPlainObject(sourceOptions.filters) ? { ...sourceOptions.filters } : {}
  const options = { ...sourceOptions }
  delete options.filters
  delete options.productId
  delete options.product_id
  delete options.limit
  delete options.cursor
  delete options.watermark
  return { filters, options }
}

function requireDependency(deps, name, methods) {
  const value = deps[name]
  if (!value) throw new Error(`createPipelineRunner: ${name} is required`)
  for (const method of methods) {
    if (typeof value[method] !== 'function') {
      throw new Error(`createPipelineRunner: ${name}.${method} is required`)
    }
  }
  return value
}

function createMetrics() {
  return {
    rowsRead: 0,
    rowsCleaned: 0,
    rowsWritten: 0,
    rowsFailed: 0,
    durationMs: 0,
  }
}

function summarizeErrors(errors) {
  if (!errors || errors.length === 0) return null
  return errors.slice(0, 3).map((error) => error.message || error.code || String(error)).join('; ')
}

function formatValidationErrors(errors) {
  return errors.map((error) => `${error.field || 'record'}:${error.code}`).join(', ')
}

function normalizeTargetWriteCount(value, field, invalidCounts) {
  if (value === undefined || value === null || value === '') return 0
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric) || numeric < 0) {
    invalidCounts.push({
      field,
      received: typeof value === 'number' && !Number.isFinite(value) ? String(value) : value,
    })
    return 0
  }
  return numeric
}

function normalizeTargetWriteResult(writeResult = {}, cleanRecords = []) {
  const errors = Array.isArray(writeResult.errors) ? writeResult.errors : []
  const invalidCounts = []
  const written = normalizeTargetWriteCount(writeResult.written, 'written', invalidCounts)
  const skipped = normalizeTargetWriteCount(writeResult.skipped, 'skipped', invalidCounts)
  const failed = normalizeTargetWriteCount(writeResult.failed, 'failed', invalidCounts)
  const reportedFailed = Math.max(failed, errors.length)
  const reportedAccounted = written + skipped + reportedFailed
  const unaccountedFailed = Math.max(0, cleanRecords.length - reportedAccounted)
  const overReported = reportedAccounted > cleanRecords.length
  const malformedCounterFailed = invalidCounts.length > 0 && reportedFailed === 0 && unaccountedFailed === 0 ? 1 : 0
  const effectiveFailed = reportedFailed + unaccountedFailed + (overReported && reportedFailed === 0 ? 1 : 0) + malformedCounterFailed
  const accounted = written + skipped + effectiveFailed
  return {
    ...writeResult,
    written,
    skipped,
    failed: effectiveFailed,
    errors,
    inconsistent: invalidCounts.length > 0 || reportedAccounted !== cleanRecords.length || failed !== reportedFailed,
    invalidCounts,
    reportedFailed: failed,
    unaccountedFailed,
    accounted,
  }
}

function errorKey(error = {}) {
  return error.idempotencyKey ||
    error.key ||
    (error.record && error.record._integration_idempotency_key) ||
    (error.record && error.record.idempotencyKey)
}

function findCleanRecordForTargetError(cleanRecords, error = {}) {
  if (!Array.isArray(cleanRecords)) return null
  if (Number.isInteger(error.index) && error.index >= 0 && error.index < cleanRecords.length) {
    return cleanRecords[error.index]
  }
  const key = errorKey(error)
  if (!key) return null
  return cleanRecords.find((item) => (
    item.targetRecord._integration_idempotency_key === key ||
    item.targetRecord.idempotencyKey === key ||
    item.targetRecord.FNumber === key ||
    item.targetRecord.code === key
  )) || null
}

function buildUnmatchedTargetErrorPayload(error = {}) {
  return {
    adapterError: true,
    index: Number.isInteger(error.index) ? error.index : null,
    key: errorKey(error) || null,
    code: error.code || null,
    message: error.message || null,
    responseSummary: error.responseSummary || null,
  }
}

function isTruncatedReplayPayload(value) {
  return Boolean(value && typeof value === 'object' && value.payloadTruncated === true)
}

function resolveWatermarkConfig(pipeline, options = {}) {
  const pipelineOptions = pipeline.options || {}
  return normalizeWatermarkConfig(pipelineOptions.watermark || {
    type: 'updated_at',
    field: 'updatedAt',
  }, {
    requireTiebreaker: options.requireTiebreaker === true,
  })
}

function createReadWatermarkConfig(config) {
  const out = {
    type: config.type,
    field: config.field,
  }
  if (config.tiebreaker) out.tiebreaker = config.tiebreaker
  return out
}

function shouldRequireWatermarkTiebreaker(context, mode) {
  return mode === 'incremental' && context.sourceSystem && context.sourceSystem.kind === DATA_SOURCE_SQL_READONLY_KIND
}

function systemRoleLabel(field) {
  if (field === 'sourceSystem') return 'source'
  if (field === 'targetSystem') return 'target'
  return 'external system'
}

function assertActiveSystem(system, field) {
  if (!system) {
    throw new PipelineRunnerError(`${field} external system not found`, { field })
  }
  if (system.status && system.status !== 'active') {
    // Stale-status legibility: an `error` system usually means a recovered-but-not-retested connection
    // (e.g. the Bridge Agent was restarted) — point the operator at the retest/reactivate action rather
    // than letting them think the dry-run itself broke. `inactive` is deliberate (a test won't reactivate
    // it), so it gets a different hint.
    const role = systemRoleLabel(field)
    const hint = system.status === 'error'
      ? ` — the ${role} connection last failed its test; retest/reactivate it (Workbench 测试连接) then re-run`
      : system.status === 'inactive'
        ? ` — the ${role} is inactive; activate it before running`
        : ` (status=${system.status})`
    throw new PipelineRunnerError(`${field} external system is not active${hint}`, {
      field,
      systemId: system.id,
      status: system.status,
    })
  }
}

function assertPipelineLoaded(pipeline, input) {
  if (!pipeline || typeof pipeline !== 'object' || Array.isArray(pipeline)) {
    throw new PipelineRunnerError('pipeline not found', {
      pipelineId: input.pipelineId,
      tenantId: input.tenantId,
      workspaceId: input.workspaceId ?? null,
    })
  }
}

function createPipelineRunner(deps = {}) {
  const pipelineRegistry = requireDependency(deps, 'pipelineRegistry', ['getPipeline'])
  // G4/M2 (#5553 §3): the runner has its OWN dependency check, and the route layer's hard
  // dependency cannot reach it — index.cjs builds this runner directly, and dead-letter replay
  // re-enters through it, so `pipelineRunner` is a second, independent adapter-load entry point.
  // `getExternalSystemForAdapter` is REQUIRED here for the same reason it is required at route
  // registration: without it `loadExternalSystemForAdapter` below used to fall back to the
  // credential-stripped PUBLIC projection for the pipeline source, the pipeline target AND the
  // replay target check — silently, with nothing failing at construction time.
  const externalSystemRegistry = requireDependency(deps, 'externalSystemRegistry', ['getExternalSystem', 'getExternalSystemForAdapter'])
  const adapterRegistry = requireDependency(deps, 'adapterRegistry', ['createAdapter'])
  const deadLetterStore = requireDependency(deps, 'deadLetterStore', ['createDeadLetter'])
  const watermarkStore = requireDependency(deps, 'watermarkStore', ['getWatermark', 'setWatermark'])
  const runLogger = requireDependency(deps, 'runLogger', ['startRun', 'finishRun'])
  const erpFeedbackWriter = deps.erpFeedbackWriter && typeof deps.erpFeedbackWriter.writeBack === 'function'
    ? deps.erpFeedbackWriter
    : null
  const clock = typeof deps.clock === 'function' ? deps.clock : () => Date.now()
  // R-69 1c: the optional run-finished notifier (lib/integration-run-events.cjs createRunFinishedNotifier, wired by
  // index.cjs to the host's publish port). Absent ⇒ nothing is published and the runner is the one it was. It is
  // called ONCE per run, after `finishRun` returned — never per page or per row — and never awaited.
  const notifyRunFinished = typeof deps.notifyRunFinished === 'function' ? deps.notifyRunFinished : null
  function notifyFinishedRun(run, context, status, metrics, triggeredBy, errorClass) {
    if (!notifyRunFinished) return
    try {
      notifyRunFinished({
        runId: run && run.id,
        pipelineId: context.pipeline.id,
        tenantId: context.tenantId,
        status,
        metrics,
        triggeredBy,
        ...(errorClass ? { errorClass } : {}),
      })
    } catch {
      // A summary never changes a run's result.
    }
  }
  // ─── B2a READ AUTHORIZATION, SUNK BELOW THE HTTP LAYER (W-2) ──────────────
  //
  // Both are OPTIONAL, and absent means DORMANT — the same two states the registry itself has, and
  // the same guarantee: a runner constructed without them behaves byte-identically to the runner
  // that shipped before this fence existed, down to the number of platform reads it makes.
  //
  // `b2aTrialRegistry` is built by `createB2aRegistry` in index.cjs from the SAME server config
  // http-routes builds its copy from, so the two cannot disagree about what is registered (the
  // builder is pure in its config, and a malformed registry throws at activation in either place).
  // `b2aClaimStore` MUST be the same durable store the routes hand the guard (`context.storage`):
  // the one-time operation claim is a record in that store, and two stores would mean two claims.
  const b2aTrialRegistry = deps.b2aTrialRegistry || null
  const b2aClaimStore = deps.b2aClaimStore || null
  // MERGE-TRAIN (W-3 x W-2). Migration 078 made the DB-enforced one-shot claim MANDATORY for every
  // armed read: `assertB2aReadAuthorization` refuses with `operation_claim_unavailable` rather than
  // degrading to the kv-only read-then-write path it replaced. W-2 sank the fence into this runner
  // and W-3 added that requirement on separate branches, so neither wired this dependency here.
  // Without it every ARMED run — including the legitimate HTTP-initiated one the route already
  // authorized — would be refused at this layer. index.cjs hands over the SAME claim the routes
  // use, for the same reason `b2aClaimStore` must be the same store: one operation, one claim.
  //
  // DORMANT IS UNCHANGED. `b2aTrialRegistry === null` returns from the fence before this value is
  // ever read, so a runner constructed without any of the three is byte-identical to the one that
  // shipped before either fence existed.
  const b2aOperationClaim = deps.b2aOperationClaim || null

  // NO PUBLIC-PROJECTION FALLBACK (G4/M2). The accessor is a construction-time dependency (above),
  // so the existence check this function used to make could only ever have had one effect: turn a
  // misassembled runner into a silently credential-less one that read the public projection and
  // built adapters from it. Its three call sites are the pipeline SOURCE, the pipeline TARGET and
  // the dead-letter REPLAY target's kind check; all three now read the same decrypting accessor the
  // route layer reads, or the runner is not constructed at all.
  async function loadExternalSystemForAdapter(input) {
    return externalSystemRegistry.getExternalSystemForAdapter(input)
  }

  /**
   * @param {object|null} b2aAuthorization the stanza `assertB2aPipelineSourceReadAuthorized` returned
   *        for THIS run, or `null` when dormant/unarmed. See the source-adapter creation below.
   * @param {string|null} sourceConfigSnapshot H-3 (finding 3): the digest of the config-bound
   *        second-read object captured at authorization time from the non-decrypting config. Null when
   *        dormant, or when the source kind has no config-bound second read. When present, it is
   *        re-derived from the DECRYPTING reload below and any mismatch refuses fail-closed BEFORE the
   *        source adapter is created — so the object the adapter reads is the one authorization saw.
   */
  async function loadPipelineContext(input, b2aAuthorization = null, sourceConfigSnapshot = null) {
    const tenantId = input.tenantId
    const workspaceId = input.workspaceId ?? null
    const pipeline = await pipelineRegistry.getPipeline({
      tenantId,
      workspaceId,
      id: input.pipelineId,
      includeFieldMappings: true,
    })
    assertPipelineLoaded(pipeline, input)
    if (pipeline.status !== 'active' && !coerceTruthyFlag(input.allowInactive, 'input.allowInactive')) {
      throw new PipelineRunnerError('pipeline is not active', {
        pipelineId: pipeline.id,
        status: pipeline.status,
      })
    }
    // Runner calls are service-shaped unless the governed HTTP surface stamps
    // explicit user delegation. The communication API overwrites this field to
    // service, so in-process callers cannot self-promote into the tenantless
    // legacy owner path.
    const connectionRunAs = input.runAs === 'user' ? 'user' : 'service'
    const operatorId = connectionRunAs === 'user' ? input.operatorId : undefined
    const sourceSystem = await loadExternalSystemForAdapter({
      tenantId,
      workspaceId,
      id: pipeline.sourceSystemId,
      principal: pipeline.createdBy,
      runAs: connectionRunAs,
    })
    const targetSystem = await loadExternalSystemForAdapter({
      tenantId,
      workspaceId,
      id: pipeline.targetSystemId,
      principal: pipeline.createdBy,
      runAs: connectionRunAs,
    })
    assertActiveSystem(sourceSystem, 'sourceSystem')
    assertActiveSystem(targetSystem, 'targetSystem')
    // H-3 (finding 3): close the config TOCTOU. Authorization resolved the config-bound second-read
    // object through the non-decrypting accessor; this decrypting reload is a SECOND read of the same
    // row, and between the two the `lookupProjection` could change — so the table the adapter is about
    // to read could differ from the one that was authorized. Re-derive the snapshot from THIS read and
    // refuse fail-closed on any mismatch, before the source adapter (and therefore the second read) is
    // built. Only runs when armed AND the kind is config-bound (snapshot non-null); a null snapshot —
    // dormant, or a kind with no config-bound second read — makes no comparison and costs nothing.
    if (sourceConfigSnapshot !== null && sourceConfigSnapshot !== undefined) {
      const currentSnapshot = sourceConfigAuthorizationSnapshot(
        sourceSystem && sourceSystem.kind,
        sourceSystem && sourceSystem.config,
      )
      if (currentSnapshot !== sourceConfigSnapshot) {
        refuseB2aSourceConfigChangedAfterAuthorization()
      }
    }
    // OWNER REVIEW P1 (20260805): the plain pipeline run was still a token-less live write to
    // K3 — the C6 dry-run -> approval-token -> apply lifecycle is the ONLY sanctioned K3 write
    // entry. Fail closed HERE (target resolution, before any adapter/read/write), which also
    // covers replay (it calls runPipeline) as a second fence behind K3_WISE_REPLAY_DISABLED.
    // dryRun stays allowed: previews are read-only and the C6 planner needs nothing from here.
    if (targetSystem.kind === 'erp:k3-wise-webapi' && input.dryRun !== true) {
      throw new PipelineRunnerError('K3 WISE live writes are C6-only: use external-write dry-run + apply', {
        code: 'K3_WISE_PIPELINE_RUN_DISABLED',
        pipelineId: pipeline.id,
      })
    }
    // E4 / G-4 PARITY (20260901) — the SIBLING K3 kind, refused at the SAME seam.
    //
    // The gate directly above names `erp:k3-wise-webapi` as a literal, so `erp:k3-wise-sqlserver`
    // passed it and travelled on to `adapterRegistry.createAdapter(targetSystem)` and then to the
    // kind-generic `targetAdapter.upsert(...)` below — the only generic external-write dispatch in
    // this runner. What stopped it there was not a fence but the DEFAULT injection of a read-only
    // query executor, which a deployment can replace. This refusal does not depend on that.
    //
    // It carries the PERMANENT token rather than the redirect above, and that difference is
    // deliberate: the WebAPI message points at the C6 dry-run + apply lifecycle, but no C6 write
    // profile resolves to the sqlserver kind, so for this kind there is no sanctioned write path
    // to point at. Naming one would be a lie a future reader would try to follow.
    //
    // `dryRun !== true` matches both neighbouring gates for the reason they state: a dry run
    // performs no write, and refusing it would break a read-only preview (the E4-05 failure mode).
    if (targetSystem.kind === K3_EXTERNAL_WRITE_SQLSERVER_TARGET_KIND && input.dryRun !== true) {
      refuseK3ExternalWritePermanently(
        (status, code, message, details) => new PipelineRunnerError(message, { ...details, code, status }),
        K3_EXTERNAL_WRITE_SQLSERVER_TARGET_KIND,
      )
    }
    // W-1(c), owner ruling 20260829: generic outbound HTTP write is default-deny. Same seam and the
    // same `dryRun !== true` shape as the K3 guard directly above, for the same reason — a dry run
    // performs NO write, so refusing it would break a read-only preview (the E4-05 failure mode).
    // What a dry run gets instead is an honest `canApply: false` stanza, attached in `runPipeline`.
    //
    // This is NOT the K3 ban. It is an authorization gate: a deployment that names this target in
    // INTEGRATION_CORE_OUTBOUND_HTTP_WRITE_TARGETS passes here and writes normally.
    if (isGenericHttpWriteKind(targetSystem.kind) && input.dryRun !== true) {
      assertOutboundHttpWriteAuthorized(
        (status, code, message, details) => new PipelineRunnerError(message, { ...details, code, status }),
        {
          systemId: targetSystem.id,
          systemName: targetSystem.name,
          kind: targetSystem.kind,
          object: pipeline.targetObject,
          operation: OUTBOUND_HTTP_WRITE_OPERATION_UPSERT,
        },
      )
    }
    return {
      tenantId,
      workspaceId,
      pipeline,
      sourceSystem,
      targetSystem,
      operatorId,
      // C2a: thread the pipeline owner (createdBy) as the SOURCE read principal. Source adapters that
      // read a per-owner-scoped backend (the data-source:sql-readonly bridge) authorize reads with it;
      // adapters that don't need it (staging/k3/http) ignore the extra dep. A null createdBy stays
      // null here, so an owner-scoped source fails closed downstream — no fallback identity.
      //
      // W-5 x R-wave (external review finding 2): the B2a authorization stanza rides along on the
      // SOURCE side only. W-5 armed two SQL-Server read floors inside
      // `data-source-sql-readonly-source-adapter.cjs` — refuse `connection.requestTimeoutMs=0`
      // pre-connect, and force strict offset ordering — but both are OPT-IN: the adapter enforces
      // them only when a caller forwards this stanza. The four stock-preparation routes and the
      // reconcile route forward it; THIS caller captured it and threw it away, so every
      // runner-initiated armed read ran with those floors silently off. That was W-5's own disclosed
      // residual, and this is its closure.
      //
      // SOURCE ONLY, deliberately: a B2a registration authorizes a READ, and the floors it turns on
      // are read floors. Attaching it to the target adapter would imply a write authorization this
      // stanza does not carry.
      //
      // DORMANT IS BYTE-IDENTICAL: `null` omits the key ENTIRELY — not `undefined`, no key at all —
      // so every adapter factory sees exactly the `deps` object it saw before this dep existed.
      sourceAdapter: adapterRegistry.createAdapter(sourceSystem, {
        role: 'source',
        principal: pipeline.createdBy,
        ...(b2aAuthorization ? { b2aAuthorization } : {}),
        ...(operatorId ? { operatorId } : {}),
      }),
      // C6: write-gated data-source targets use the same owner-scoped boundary. Existing targets
      // ignore this dep; the C6 target requires it and fails closed instead of inventing a service
      // identity for legacy/null createdBy pipelines.
      targetAdapter: adapterRegistry.createAdapter(targetSystem, {
        role: 'target',
        principal: pipeline.createdBy,
        ...(targetSystem.kind === 'metasheet:multitable' && operatorId ? { operatorId } : {}),
      }),
    }
  }

  /**
   * THE RUNNER-LEVEL B2a READ FENCE (W-2) — the choke point sunk below HTTP.
   *
   * WHAT THIS CLOSES, stated as the gap it was. PR-C put entry point (3) at the ROUTE and said so in
   * as many words: "a future in-process caller that invokes `runner.runPipeline` directly would
   * bypass both fences. Every caller that exists today ... is a route and is covered." That second
   * sentence was not true when it was written. `index.cjs` registers a cross-plugin communication
   * namespace whose `runPipeline` and `replayDeadLetter` call THIS runner directly, with no route,
   * no `requireAccess`, and — until this fence — no B2a guard. Any plugin holding
   * `context.communication.call('integration-core', 'runPipeline', ...)` read an armed deployment's
   * source without presenting a registration.
   *
   * WHERE IT SITS. Before `loadPipelineContext`, which is the first thing `runPipeline` does and
   * which resolves BOTH systems through the credential-DECRYPTING accessor and creates BOTH adapters
   * as one act. So the fence lands before any source connection, credential reload, source query or
   * `sourceAdapter.read` — which is what §13 PR-C asks of it, and it is asserted rather than argued:
   * the armed refusal tests drive a call-recording registry and require the decrypting accessor to
   * have been called exactly zero times.
   *
   * ONLY TWO PLATFORM READS, AND ONLY WHEN ARMED. The registration key needs the pipeline row (its
   * tenant, source binding, project scope and source object) and the source system's KIND. The kind
   * comes through `getExternalSystem` — the credential-STRIPPED accessor, which never decrypts — so
   * the registration keeps its full key without the fence itself doing the thing it exists to gate.
   * `includeFieldMappings: false` keeps the pipeline read to the one row the key needs.
   *
   * DORMANT COSTS NOTHING. `b2aTrialRegistry === null` returns before either read, so an unarmed
   * deployment makes the same platform calls, in the same order, that it made before this existed.
   *
   * NO DOUBLE BURN. See `B2A_AUTHORIZED_RUN_ID`: an HTTP-initiated run arrives carrying the run id
   * the route already claimed under, and this guard CONTINUES that claim instead of taking a second
   * one. An in-process caller carries no marker, gets a server-generated run id, and claims in its
   * own right — one call, one operation, which is what `sourceReadOperationLimit: 1` means.
   *
   * `pipeline.projectId` IS NULLABLE, and a null data scope is refused (`missing_scope`) rather than
   * treated as a wildcard — the same deliberate choice the route-level helper documents.
   */
  async function assertB2aPipelineSourceReadAuthorized(input) {
    // DORMANT: no authorization and no snapshot to bind. `authorization: null` keeps the source-side
    // stanza byte-identical to what a dormant runner threaded before this fence, and the caller
    // reads `sourceConfigSnapshot` only when armed.
    if (!b2aTrialRegistry) return { authorization: null, sourceConfigSnapshot: null }
    const tenantId = input.tenantId
    const workspaceId = input.workspaceId ?? null
    const pipeline = await pipelineRegistry.getPipeline({
      tenantId,
      workspaceId,
      id: input.pipelineId,
      includeFieldMappings: false,
    })
    // A missing pipeline is the runner's own 'pipeline not found', raised here exactly as
    // `loadPipelineContext` would have raised it a moment later. It is not a B2a refusal and must
    // not be reported as one.
    assertPipelineLoaded(pipeline, input)
    const sourceSystem = await externalSystemRegistry.getExternalSystem({
      tenantId,
      workspaceId,
      id: pipeline.sourceSystemId,
    })
    // R-02 (external review finding 3): `pipeline.sourceObject` is what the PIPELINE names, and for a
    // `data-source:sql-readonly` source it is not everything the read touches — that adapter's
    // server-config-bound `lookupProjection` reads a second, distinct table on every page. The
    // resolver adds it so an armed registration that does not enumerate it is refused
    // (`object_out_of_scope`) instead of being silently widened. It resolves the private config
    // through the NON-DECRYPTING accessor, so the fence still precedes every credential reload; a
    // registry that cannot offer one refuses fail-closed rather than authorizing the narrow list.
    // H-3 (external review finding 3): capture the config the object-scope resolver loads through the
    // NON-DECRYPTING accessor, so the config-bound second-read object (`lookupProjection`) authorized
    // HERE can be bound against the one the adapter will actually read from the DECRYPTING reload in
    // `loadPipelineContext`. Only the config-bound lookup kinds cause `resolveB2aSourceObjects` to load
    // a config at all — for every other kind `capturedSourceConfig` stays null and there is no binding
    // to make (and none needed: no second read to move).
    let capturedSourceConfig = null
    const sourceObjects = await resolveB2aSourceObjects({
      sourceObjects: [pipeline.sourceObject],
      sourceSystemType: sourceSystem && sourceSystem.kind,
      loadSourceSystemConfig: typeof externalSystemRegistry.getExternalSystemAdapterConfig === 'function'
        ? async () => {
          const loaded = await externalSystemRegistry.getExternalSystemAdapterConfig({
            tenantId,
            workspaceId,
            id: pipeline.sourceSystemId,
          })
          capturedSourceConfig = loaded
          return loaded
        }
        : null,
    })
    const authorization = await assertB2aReadAuthorization({
      registry: b2aTrialRegistry,
      store: b2aClaimStore,
      // Migration 078 (W-3): REQUIRED when armed, never defaulted. The marker's continue leg runs
      // through this claim's same-run continuation (`holderRunId === runId` -> continue), which is
      // what keeps the route and the runner on ONE operation instead of two.
      operationClaim: b2aOperationClaim,
      // The PIPELINE ROW's own tenant, not the caller's carrier — the tenant this read is authorized
      // against must be the one that owns the record.
      tenantScope: trimmedString(pipeline.tenantId) || trimmedString(tenantId),
      sourceSystemType: sourceSystem && sourceSystem.kind,
      sourceBindingRef: pipeline.sourceSystemId,
      dataScopeRef: pipeline.projectId,
      sourceObjects,
      purpose: B2A_PURPOSE_PIPELINE_RUNNER_READ,
      // H-1: own-property read. A run id carried on the input's PROTOTYPE must not be honoured — the
      // strip cannot remove it, so a prototype-following read here would let it ride another run's claim.
      runId: trimmedString(ownServerMarkerValue(input, B2A_AUTHORIZED_RUN_ID)) || `pipeline-runner:${crypto.randomUUID()}`,
      now: Date.now(),
    })
    // H-3: a values-free digest of the authorization-relevant config subtree (the config-bound
    // second read). `getExternalSystemAdapterConfig` returns `{ id, kind, config }`; the resolver and
    // the adapter both read the `config` subtree, so that is the slice to bind. `null` for a kind with
    // no config-bound second read — `loadPipelineContext` then makes no comparison.
    const sourceConfigSnapshot = sourceConfigAuthorizationSnapshot(
      sourceSystem && sourceSystem.kind,
      capturedSourceConfig ? capturedSourceConfig.config : null,
    )
    return { authorization, sourceConfigSnapshot }
  }

  /**
   * THE RUNNER-LEVEL C6 WRITE-LIFECYCLE FENCE (external review finding 4).
   *
   * WHAT IT REFUSES: a run that will WRITE and did not arrive through a governed write surface. The
   * HTTP routes run `assertPipelineRunAllowed` — the E3-01 multitable write fence plus the B2a read
   * authorization — and then attach `C6_WRITE_LIFECYCLE_CONTEXT`. The cross-plugin communication
   * API runs none of that and, by `index.cjs`'s stripper, cannot present the marker. So the default
   * posture for `context.communication.call('integration-core', 'runPipeline'|'replayDeadLetter')`
   * on an armed deployment is: a dry run proceeds, a WRITE is refused. A plugin that needs a write
   * goes through the governed HTTP surface, which is where the lifecycle lives.
   *
   * "WOULD WRITE" IS `dryRun !== true`, and that is exact rather than approximate: the only call to
   * `targetAdapter.upsert` in this module is guarded by `if (!dryRun && cleanRecords.length > 0)`,
   * and `dryRun` there is this same `coerceTruthyFlag` reading — the SAME coercion, so a run this
   * fence treats as a write is precisely a run that can reach the upsert. (Strict `!== true`, which
   * the K3 and W-1c gates above use, would refuse a `dryRun: "true"` preview: a blanket deny that
   * kills a read-only path is the E4-05 failure mode, not a fence.)
   *
   * WHERE IT SITS: FIRST, ahead of the B2a read fence. A run that is going to be refused for want of
   * the lifecycle context must not spend the registration's single operation on its way to that
   * refusal — the same rule the K3 replay ordering follows a few hundred lines below. It therefore
   * costs zero platform reads: it inspects the input and the registry handle, nothing else.
   *
   * ARMED-SCOPED, mirroring the route fence it doubles: `assertPipelineRunAllowed` returns before
   * its own E3-01 check when the registry is unset, so a dormant deployment has no route-level
   * lifecycle for this door to bypass — and a dormant runner stays byte-identical, down to the
   * absence of this check.
   */
  function assertC6WriteLifecycleContext(input = {}) {
    if (!b2aTrialRegistry) return
    if (coerceTruthyFlag(input.dryRun, 'input.dryRun')) return
    // H-1: own-property read. A lifecycle marker on the input's PROTOTYPE survives the own-property
    // strip in index.cjs; reading it prototype-first here would let that survivor satisfy the gate.
    if (hasOwnServerMarker(input, C6_WRITE_LIFECYCLE_CONTEXT)) return
    refuseRunnerWriteOutsideC6Lifecycle()
  }

  /**
   * THE RUNTIME ARTIFACT-REPLAY REFUSAL (counter-review finding 4).
   *
   * WHAT THIS CLOSES. `artifactReplayLimit` is refused-if-nonzero at CONFIG LOAD (b2a-trial-registry
   * enforces it may only be 0 in this cut, pending an O4 authorization this codebase cannot record),
   * but nothing consumed it at REPLAY time. So a FRESH registration (limit 0) could replay an OLD
   * stored dead-letter artifact: the one-shot claim `runPipeline` takes lands on the NEW source-read
   * operation, never on the artifact, so §6.1's "artifact replay defaults to 0, requires an explicit
   * O4" was enforced nowhere at runtime. Here it is.
   *
   * WHY REFUSING EVERY ARMED REPLAY IS EXACTLY "unless artifactReplayLimit permits it". Config load
   * guarantees `artifactReplayLimit === 0` for EVERY registration in this cut, so no armed deployment
   * can hold a registration that permits an artifact replay — refusing every armed live replay is the
   * same set, provable from that invariant rather than resolved per registration (which would need a
   * claim this refusal must precede). Reversible the moment O4 has a representation.
   *
   * SCOPE, precisely. This gates the ARTIFACT-REPLAY path (`replayDeadLetter`, which re-feeds a stored
   * payload) — NOT `runPipeline`, the ordinary re-run. DORMANT returns before the refusal (byte-
   * identical). A dry run — no live re-write — is untouched; a replay is a live write and has none.
   */
  function assertB2aArtifactReplayAuthorized(input = {}) {
    if (!b2aTrialRegistry) return
    if (coerceTruthyFlag(input.dryRun, 'input.dryRun')) return
    refuseB2aArtifactReplayNotAuthorized()
  }

  async function writeDeadLetter(input) {
    if (input.dryRun) return
    // T-77: ERP_FEEDBACK_PENDING is reserved for the runner's own feedback registrations (written by the ledger, never
    // through here). A target adapter's error code is adapter- (and, for a generic HTTP target, remote-) supplied, so
    // one that names the reserved code is recorded as a plain target failure, never as a re-sendable registration.
    if (typeof input.errorCode === 'string' && input.errorCode.trim().toUpperCase() === ERP_FEEDBACK_PENDING_ERROR_CODE) {
      await deadLetterStore.createDeadLetter({ ...input, errorCode: 'TARGET_WRITE_FAILED' })
      return
    }
    await deadLetterStore.createDeadLetter(input)
  }

  async function writeErpFeedback({ context, run, writeResult, cleanRecords }) {
    if (!erpFeedbackWriter || cleanRecords.length === 0) return null
    // T-77: filled by the feedback writer row by row as it writes (lib/erp-feedback.cjs, `rowReport`): the resolved
    // target, the rows that landed, the rows left conflicted, the rows read without a version — whatever happens after.
    const rows = { target: null, writtenKeys: [], pendingUpdates: [], unreadableKeys: [] }
    try {
      const feedback = await erpFeedbackWriter.writeBack({
        operatorId: context.operatorId,
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
        runId: run.id,
        pipeline: context.pipeline,
        cleanRecords,
        writeResult,
        rowReport: rows,
      })
      // A staging writer that does not fill the row report (a custom one) still hands back its conflicted rows on the
      // result: register those (nothing is proven landed, so nothing is closed).
      if (rows.pendingUpdates.length === 0 && Array.isArray(feedback.pendingUpdates) && feedback.pendingUpdates.length > 0 &&
          feedback.projectId && feedback.objectId && feedback.keyField) {
        rows.target = { projectId: String(feedback.projectId), objectId: String(feedback.objectId), keyField: String(feedback.keyField) }
        rows.pendingUpdates = feedback.pendingUpdates
      }
      return {
        summary: {
          ok: feedback.ok !== false,
          skipped: feedback.skipped === true,
          reason: feedback.reason || null,
          projectId: feedback.projectId || null,
          objectId: feedback.objectId || null,
          keyField: feedback.keyField || null,
          items: Array.isArray(feedback.items) ? feedback.items.length : 0,
          written: feedback.result && Number.isFinite(Number(feedback.result.written))
            ? Number(feedback.result.written)
            : undefined,
        },
        rows,
      }
    } catch (error) {
      return {
        summary: {
          ok: false,
          skipped: false,
          reason: 'ERP_FEEDBACK_THROWN',
          error: error && error.message ? error.message : String(error),
        },
        rows,
      }
    }
  }

  // Milliseconds of a stored created_at (node-postgres returns TIMESTAMPTZ as a Date; a fake store may return an ISO
  // string); NaN when it cannot be read. Never compared as a string: String(Date) sorts by weekday name.
  function createdAtMillis(value) {
    if (value instanceof Date) return value.getTime()
    if (typeof value === 'string' && value !== '') return Date.parse(value)
    if (typeof value === 'number') return value
    return NaN
  }

  // The registration's row key travels hex-encoded: the dead-letter store trims idempotency_key and the payload goes
  // through the payload sanitizer, either of which may change a key; hex survives both unchanged.
  const encodeRowKey = (key) => Buffer.from(String(key), 'utf8').toString('hex')
  function decodeRowKey(hex) {
    if (typeof hex !== 'string' || hex === '' || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) return null
    const key = Buffer.from(hex, 'hex').toString('utf8')
    return encodeRowKey(key) === hex ? key : null
  }
  const encodeTarget = (target) => encodeRowKey(JSON.stringify([target.projectId, target.objectId, target.keyField]))
  function decodeTarget(hex) {
    const text = decodeRowKey(hex)
    if (text === null) return null
    try {
      const parsed = JSON.parse(text)
      if (!Array.isArray(parsed) || parsed.length !== 3 || !parsed.every((part) => typeof part === 'string' && part !== '')) return null
      return { projectId: parsed[0], objectId: parsed[1], keyField: parsed[2] }
    } catch {
      return null
    }
  }

  /**
   * T-77: the per-run ledger of pending ERP feedback (see ERP_FEEDBACK_PENDING_ERROR_CODE). Never throws: a failure
   * to read, register or close a registration is counted in the run details and never fails the run — the target
   * writes are committed by then, and failing the run would hold the watermark and repeat them.
   *
   * ONE OPEN REGISTRATION PER ROW, THE NEWEST — and a registration is only ever closed for a row whose feedback is
   * accounted for:
   *   (1) a re-send takes the newest registration of a row (created_at as an instant) and discards the older ones;
   *   (2) after a fresh send, a row that LANDED closes its older registration; a row left conflicted is registered
   *       anew FIRST and only then closes the older one; a row not written for any other reason (refused, unreadable,
   *       not reached because an earlier row threw) keeps its registration — nothing is closed on a hope;
   *   (3) when the drain could not see every registration (its listing failed or filled the window), (1) and (2) look
   *       the row up by key.
   * Behind them, the writer's re-send guard: a row whose feedback timestamp is a later instant than the registration's
   * is left alone, so a close that could not be written cannot let a stale update land.
   */
  function createPendingErpFeedbackLedger({ context, getRun }) {
    const stats = {
      resent: 0,
      stillPending: 0,
      superseded: 0,
      gone: 0,
      invalid: 0,
      skipped: 0,
      registered: 0,
      registerFailed: 0,
      closeFailed: 0,
      reasons: [],
    }
    // row id -> the open registration this run knows of (from the drain's listing, or registered this run)
    const openByRow = new Map()
    // A held incremental watermark can return a row whose target write already has a feedback receipt.
    const targetWrites = new Set()
    const writtenThisRun = []
    let usePendingReceipts = true
    let waitingForFeedback = false
    const closed = new Set()
    let mayHaveUnlisted = false
    let touched = false
    let wrote = false
    const rowId = (target, key) => JSON.stringify([target.projectId, target.objectId, target.keyField, key])
    const noteReason = (reason) => {
      if (reason && !stats.reasons.includes(reason) && stats.reasons.length < 10) stats.reasons.push(reason)
    }
    const canList = typeof deadLetterStore.listDeadLetters === 'function'
    const canReplay = typeof deadLetterStore.markReplayed === 'function'
    const canDiscard = typeof deadLetterStore.markDiscarded === 'function'
    const listOpen = (extra) => deadLetterStore.listDeadLetters({
      tenantId: context.tenantId,
      workspaceId: context.workspaceId,
      pipelineId: context.pipeline.id,
      status: 'open',
      errorCode: ERP_FEEDBACK_PENDING_ERROR_CODE,
      ...extra,
    })

    // Pending feedback covers only unfinished rows. A held run can also contain completed rows and pages.
    async function restoreTargetWrites() {
      if (typeof pipelineRegistry.listPipelineRuns !== 'function') return
      const limit = 5
      for (let offset = 0; ; offset += limit) {
        const runs = await pipelineRegistry.listPipelineRuns({
          tenantId: context.tenantId, workspaceId: context.workspaceId, pipelineId: context.pipeline.id, limit, offset,
        })
        for (const previous of runs) {
          if (previous.id === getRun().id || previous.details?.dryRun) continue
          if (previous.details?.watermarkAdvanced) {
            usePendingReceipts = false
            return
          }
          if (previous.mode !== 'incremental') continue
          const keys = previous.details?.erpFeedbackTargetWrites
          if (previous.status === 'failed' && !keys) continue
          // Earlier runs stored receipts only on pending updates.
          usePendingReceipts = previous.status === 'partial' && !Array.isArray(keys)
          if (previous.details?.targetObject === context.pipeline.targetObject && Array.isArray(keys)) {
            for (const key of keys) targetWrites.add(key)
          }
          return
        }
        if (runs.length < limit) return
      }
    }

    // 'replayed' for a registration whose feedback landed; 'discarded' for one closed unsent (superseded, gone, invalid).
    async function close(letter, counter) {
      if (!letter || !letter.id || closed.has(letter.id)) return true
      touched = true
      wrote = true
      try {
        if (counter === 'resent') {
          if (!canReplay) throw new Error('markReplayed unavailable')
          await deadLetterStore.markReplayed({
            tenantId: letter.tenantId,
            workspaceId: letter.workspaceId,
            id: letter.id,
            replayRunId: getRun().id,
            retryCount: (letter.retryCount || 0) + 1,
          })
        } else {
          if (!canDiscard) throw new Error('markDiscarded unavailable')
          await deadLetterStore.markDiscarded({
            tenantId: letter.tenantId,
            workspaceId: letter.workspaceId,
            id: letter.id,
            discardRunId: getRun().id,
          })
        }
        closed.add(letter.id)
        stats[counter] += 1
        return true
      } catch {
        stats.closeFailed += 1
        return false
      }
    }

    // The registration as stored, or null when it cannot be re-sent faithfully: the row key is decoded from the
    // payload's hex copy and must match the letter's idempotency_key column (which the store trims). Field values are
    // handed on as stored; the writer decides what a sanitizer-rewritten value may become (writePending).
    function payloadOf(letter) {
      const payload = letter && letter.sourcePayload
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || isTruncatedReplayPayload(payload)) return null
      if (payload.erpFeedbackPending !== true) return null
      const update = payload.update
      if (!update || typeof update !== 'object' || Array.isArray(update) || !isPlainObject(update.fields)) return null
      const key = decodeRowKey(update.keyHex)
      if (!key || typeof letter.idempotencyKey !== 'string' || key.trim() !== letter.idempotencyKey) return null
      // The target is read from its hex copy only (the readable projectId / objectId / keyField beside it are for an
      // operator and may have been rewritten by the sanitizer).
      const target = decodeTarget(payload.targetHex)
      if (!target) return null
      if (update.fieldsHex !== undefined && !isPlainObject(update.fieldsHex)) return null
      return {
        target,
        update: { key, fields: update.fields, ...(update.fieldsHex ? { fieldsHex: update.fieldsHex } : {}) },
      }
    }

    // (3): the open registrations of one row this run does not already hold — looked up by key, same target only.
    async function closeUnlisted(target, key, keepId) {
      let letters
      try {
        letters = await listOpen({ idempotencyKey: key.trim(), limit: 50 })
      } catch {
        stats.closeFailed += 1
        return
      }
      for (const letter of Array.isArray(letters) ? letters : []) {
        if (!letter || !letter.id || letter.id === keepId || closed.has(letter.id)) continue
        const payload = payloadOf(letter)
        if (!payload || payload.update.key !== key) continue
        if (rowId(payload.target, key) !== rowId(target, key)) continue
        await close(letter, 'superseded')
      }
    }

    // Before the first page: re-send every open registration of this pipeline (newest per row), feedback only.
    // Answers true when it wrote anything (a re-send or a close), so the runner passes its governed checkpoint again.
    async function drain() {
      if (!erpFeedbackWriter || typeof erpFeedbackWriter.writePending !== 'function' || !canList || !canReplay || !canDiscard) {
        return false
      }
      const letters = []
      for (let pageIndex = 0; pageIndex < MAX_PENDING_ERP_FEEDBACK_PAGES; pageIndex += 1) {
        let page
        try {
          page = await listOpen({ limit: MAX_PENDING_ERP_FEEDBACK_PER_RUN, offset: pageIndex * MAX_PENDING_ERP_FEEDBACK_PER_RUN })
        } catch {
          touched = true
          mayHaveUnlisted = true
          noteReason('ERP_FEEDBACK_PENDING_UNREADABLE')
          if (letters.length === 0) return false
          break
        }
        if (!Array.isArray(page)) break
        letters.push(...page)
        if (page.length < MAX_PENDING_ERP_FEEDBACK_PER_RUN) break
        if (pageIndex === MAX_PENDING_ERP_FEEDBACK_PAGES - 1) mayHaveUnlisted = true
      }
      if (letters.length === 0) return false
      touched = true
      const ordered = letters
        .map((letter, index) => ({ letter, index, at: createdAtMillis(letter && letter.createdAt) }))
        .sort((a, b) => {
          if (Number.isFinite(a.at) && Number.isFinite(b.at) && a.at !== b.at) return b.at - a.at
          return a.index - b.index
        })
        .map(({ letter }) => letter)
      const groups = new Map()
      for (const letter of ordered) {
        if (!letter || letter.errorCode !== ERP_FEEDBACK_PENDING_ERROR_CODE || letter.status !== 'open') continue
        const payload = payloadOf(letter)
        if (!payload) {
          await close(letter, 'invalid')
          continue
        }
        const id = rowId(payload.target, payload.update.key)
        if (openByRow.has(id)) {
          await close(letter, 'superseded')
          continue
        }
        openByRow.set(id, letter)
        const groupId = rowId(payload.target, '')
        if (!groups.has(groupId)) groups.set(groupId, { target: payload.target, entries: [] })
        groups.get(groupId).entries.push({ id, letter, update: payload.update })
      }
      for (const group of groups.values()) {
        let result
        const rowReport = {}
        try {
          wrote = true
          result = await erpFeedbackWriter.writePending({
            operatorId: context.operatorId,
            tenantId: context.tenantId,
            workspaceId: context.workspaceId,
            runId: getRun().id,
            pipeline: context.pipeline,
            rowReport,
            ...group.target,
            updates: group.entries.map((entry) => entry.update),
          })
        } catch {
          result = null
        }
        if (!result || typeof result !== 'object') result = { ok: false, skipped: false, reason: 'ERP_FEEDBACK_THROWN' }
        noteReason(result.reason)
        const keySet = (value) => new Set(Array.isArray(value) ? value.map(String) : [])
        const written = keySet(result.writtenKeys)
        const gone = keySet(result.goneKeys)
        const superseded = keySet(result.supersededKeys)
        const skipped = keySet(result.skippedKeys)
        for (const entry of group.entries) {
          const key = entry.update.key
          const counter = written.has(key) ? 'resent' : gone.has(key) ? 'gone' : superseded.has(key) ? 'superseded' : null
          const targetWriteKey = entry.letter.sourcePayload.targetWriteKey
          if (usePendingReceipts && typeof targetWriteKey === 'string' && targetWriteKey) targetWrites.add(targetWriteKey)
          if (rowReport.readFailed && targetWrites.has(targetWriteKey) && !counter && !skipped.has(key)) waitingForFeedback = true
          if (counter) {
            if (await close(entry.letter, counter)) openByRow.delete(entry.id)
            if (mayHaveUnlisted) await closeUnlisted(group.target, key, entry.letter.id)
          } else if (result.skipped === true || skipped.has(key)) {
            stats.skipped += 1
          } else {
            stats.stillPending += 1
          }
        }
      }
      return wrote
    }

    // A row's fields as the registration stores them: the writer's encoding (message clear, the rest hex) when it has
    // one, else as they are.
    function encodeFields(fields) {
      if (erpFeedbackWriter && typeof erpFeedbackWriter.encodePendingFields === 'function') {
        try {
          const encoded = erpFeedbackWriter.encodePendingFields({ pipeline: context.pipeline, fields })
          if (encoded && isPlainObject(encoded.fields) && isPlainObject(encoded.fieldsHex)) return encoded
        } catch {
          // fall through: stored as they are
        }
      }
      return { fields }
    }

    // (2), after each fresh feedback send, from the writer's row report (whatever the send's outcome).
    async function afterFreshFeedback(rows) {
      const target = rows && rows.target
      if (!target || !target.projectId || !target.objectId || !target.keyField) return
      // A row that landed: its older registration is now stale.
      for (const key of Array.isArray(rows.writtenKeys) ? rows.writtenKeys : []) {
        if (typeof key !== 'string' || key === '') continue
        const id = rowId(target, key)
        const older = openByRow.get(id)
        if (older && await close(older, 'superseded')) openByRow.delete(id)
        if (mayHaveUnlisted) await closeUnlisted(target, key, null)
      }
      // A row left conflicted: registered anew first, then its older registration is closed.
      for (const update of Array.isArray(rows.pendingUpdates) ? rows.pendingUpdates : []) {
        if (!update || typeof update.key !== 'string' || update.key === '' || !isPlainObject(update.fields)) continue
        touched = true
        const id = rowId(target, update.key)
        let created
        try {
          created = await deadLetterStore.createDeadLetter({
            tenantId: context.tenantId,
            workspaceId: context.workspaceId,
            runId: getRun().id,
            pipelineId: context.pipeline.id,
            idempotencyKey: update.key,
            sourcePayload: {
              erpFeedbackPending: true,
              ...(update.targetWriteKey ? { targetWriteKey: update.targetWriteKey } : {}),
              targetHex: encodeTarget(target),
              projectId: target.projectId,
              objectId: target.objectId,
              keyField: target.keyField,
              update: { keyHex: encodeRowKey(update.key), ...encodeFields(update.fields) },
            },
            transformedPayload: null,
            errorCode: ERP_FEEDBACK_PENDING_ERROR_CODE,
            errorMessage: 'ERP 反馈待补写，下次运行时重试。',
          })
          stats.registered += 1
        } catch {
          stats.registerFailed += 1
          continue // the older registration (if any) stays open: it is the only record left
        }
        if (!created || !created.id) continue
        const older = openByRow.get(id)
        if (older && older.id !== created.id) await close(older, 'superseded')
        if (mayHaveUnlisted) await closeUnlisted(target, update.key, created.id)
        openByRow.set(id, created)
      }
      // A row read without a version, refused, or not reached: nothing is closed.
    }

    function details(held = false) {
      const receipts = held && (targetWrites.size || writtenThisRun.length)
        ? { erpFeedbackTargetWrites: [...targetWrites, ...writtenThisRun] } : {}
      if (!touched) return receipts
      const counts = Object.fromEntries(Object.entries(stats).filter(([key, value]) => key !== 'reasons' && value > 0))
      return {
        ...receipts,
        erpFeedbackPending: {
          ...counts,
          ...(stats.reasons.length > 0 ? { reasons: stats.reasons.slice() } : {}),
        },
      }
    }

    return {
      drain, afterFreshFeedback, details, restoreTargetWrites, targetWrites, writtenThisRun,
      get waitingForFeedback() { return waitingForFeedback },
    }
  }

  async function processRecord({ context, run, sourceRecord, cleanRecords, metrics, preview, dryRun }) {
    metrics.rowsRead += 1
    if (sourceRecord === null || sourceRecord === undefined ||
        typeof sourceRecord !== 'object' || Array.isArray(sourceRecord)) {
      metrics.rowsFailed += 1
      const failure = {
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
        runId: run.id,
        pipelineId: context.pipeline.id,
        sourcePayload: sourceRecord === null || sourceRecord === undefined
          ? { _adapterReturnedNullRecord: true }
          : sanitizeIntegrationPayload({ _adapterReturnedNonObject: true, value: sourceRecord }),
        transformedPayload: null,
        errorCode: 'INVALID_SOURCE_RECORD',
        errorMessage: `adapter returned ${
          sourceRecord === null ? 'null'
          : sourceRecord === undefined ? 'undefined'
          : Array.isArray(sourceRecord) ? 'array'
          : typeof sourceRecord
        } instead of a record object`,
        dryRun,
      }
      await writeDeadLetter(failure)
      if (preview) preview.errors.push({ ...failure, dryRun: undefined })
      return
    }
    const transformed = transformRecord(sourceRecord, context.pipeline.fieldMappings || [])
    if (!transformed.ok) {
      metrics.rowsFailed += 1
      const failure = {
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
        runId: run.id,
        pipelineId: context.pipeline.id,
        sourcePayload: sanitizeIntegrationPayload(sourceRecord),
        transformedPayload: sanitizeIntegrationPayload(transformed.value),
        errorCode: 'TRANSFORM_FAILED',
        errorMessage: summarizeErrors(transformed.errors) || 'transform failed',
        dryRun,
      }
      await writeDeadLetter(failure)
      if (preview) preview.errors.push({ ...failure, dryRun: undefined })
      return
    }

    const validation = validateRecord(transformed.value, context.pipeline.fieldMappings || [])
    if (!validation.ok) {
      metrics.rowsFailed += 1
      const failure = {
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
        runId: run.id,
        pipelineId: context.pipeline.id,
        sourcePayload: sanitizeIntegrationPayload(sourceRecord),
        transformedPayload: sanitizeIntegrationPayload(transformed.value),
        errorCode: 'VALIDATION_FAILED',
        errorMessage: formatValidationErrors(validation.errors),
        dryRun,
      }
      await writeDeadLetter(failure)
      if (preview) preview.errors.push({ ...failure, dryRun: undefined })
      return
    }

    let idempotencyKey
    try {
      idempotencyKey = computeRecordIdempotencyKey({
        record: sourceRecord,
        pipeline: context.pipeline,
        sourceSystem: context.sourceSystem,
        targetSystem: context.targetSystem,
      })
    } catch (error) {
      metrics.rowsFailed += 1
      const failure = {
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
        runId: run.id,
        pipelineId: context.pipeline.id,
        sourcePayload: sanitizeIntegrationPayload(sourceRecord),
        transformedPayload: sanitizeIntegrationPayload(transformed.value),
        errorCode: 'IDEMPOTENCY_FAILED',
        errorMessage: error.message || 'idempotency key failed',
        dryRun,
      }
      await writeDeadLetter(failure)
      if (preview) preview.errors.push({ ...failure, dryRun: undefined })
      return
    }
    cleanRecords.push({
      sourceRecord,
      targetRecord: {
        ...transformed.value,
        _integration_idempotency_key: idempotencyKey,
      },
    })
    if (preview) {
      preview.records.push({
        source: sanitizeIntegrationPayload(sourceRecord),
        transformed: sanitizeIntegrationPayload({
          ...transformed.value,
          _integration_idempotency_key: idempotencyKey,
        }),
      })
    }
    metrics.rowsCleaned += 1
  }

  async function attachDryRunTargetPreview({ context, cleanRecords, metrics, preview }) {
    if (!preview || cleanRecords.length === 0 || typeof context.targetAdapter.previewUpsert !== 'function') return
    try {
      const targetPreview = await context.targetAdapter.previewUpsert({
        object: context.pipeline.targetObject,
        records: cleanRecords.map((item) => item.targetRecord),
        keyFields: ['_integration_idempotency_key'],
        options: resolveTargetOptions(context.pipeline),
      })
      const previewOffset = Math.max(0, preview.records.length - cleanRecords.length)
      const records = Array.isArray(targetPreview.records) ? targetPreview.records : []
      for (let index = 0; index < cleanRecords.length; index += 1) {
        const previewRecord = preview.records[previewOffset + index]
        if (!previewRecord) continue
        const targetRecord = records[index] || {}
        previewRecord.targetPayload = sanitizeIntegrationPayload(targetRecord.body || null)
        previewRecord.targetRequest = sanitizeIntegrationPayload({
          operation: targetRecord.operation || 'save',
          method: targetRecord.method || 'POST',
          path: targetRecord.path || null,
          query: targetRecord.query || {},
        })
      }
    } catch (error) {
      metrics.rowsFailed += cleanRecords.length
      preview.errors.push({
        pipelineId: context.pipeline.id,
        errorCode: 'TARGET_PREVIEW_FAILED',
        errorMessage: error && error.message ? error.message : String(error),
      })
    }
  }

  // R-69 1b-i: the optional second argument is `{ signal, checkpoint }` from a governed entry
  // (http-routes.cjs `runGovernedPipeline`). Neither given => `governedEntry` is null and every
  // checkpoint below is a no-op: the run is the one it was before 1b-i. Every caller that existed
  // before 1b-i passes one argument.
  async function runPipeline(input, governedEntryOptions, checkReplay) {
    const governedEntry = normalizeGovernedEntryOptions(governedEntryOptions)
    // The stage a failure is attributed to (own `failureStage` on the thrown error; see the catch).
    let failureStage = 'authorize'
    try {
      return await runPipelineStages(input, governedEntry, (stage) => { failureStage = stage }, checkReplay)
    } catch (error) {
      // Own, non-enumerable, never in `details`: the HTTP envelope serializes `details` only, so no
      // response changes. An error that already carries a stage (the governed abort) keeps its own.
      throw tagGovernedFailure(error, failureStage)
    }
  }

  async function runPipelineStages(input, governedEntry, enterStage, checkReplay) {
    // R-wave (finding 4): the C6 write-lifecycle fence, FIRST — before the read fence, so a write
    // that will be refused for want of the lifecycle context never spends the registration's one
    // operation, and before any platform read of any kind.
    assertC6WriteLifecycleContext(input)
    // W-2: the B2a read fence, BEFORE `loadPipelineContext` decrypts either system's credentials or
    // creates either adapter. Dormant deployments return from it without a single platform read.
    // R-wave (finding 2): its RETURN VALUE is the authorization stanza, and it is threaded into the
    // source adapter below — armed read floors are opt-in on that stanza, so discarding it left them
    // off for every runner-initiated read.
    // R-wave (finding 2) + H-3 (finding 3): the read fence returns BOTH the authorization stanza
    // (threaded into the source adapter to arm its read floors) AND a snapshot of the config-bound
    // second-read object, which `loadPipelineContext` binds against the decrypting reload.
    const { authorization: b2aAuthorization, sourceConfigSnapshot } =
      await assertB2aPipelineSourceReadAuthorized(input)
    enterStage('load')
    const context = await loadPipelineContext(input, b2aAuthorization, sourceConfigSnapshot)
    if (checkReplay) await checkReplay(context)
    enterStage('read')
    const mode = input.mode || context.pipeline.mode || 'manual'
    const triggeredBy = input.triggeredBy || 'manual'
    const dryRun = coerceTruthyFlag(input.dryRun, 'input.dryRun')
    const started = clock()
    const metrics = createMetrics()
    const preview = dryRun ? { records: [], errors: [] } : null
    // W-1(c): a dry run against a generic-http target must not read like a plan that can be applied.
    // The read/transform legs keep working exactly as before (that is the whole point — a blanket
    // deny that killed the preview would be the E4-05 FAIL, not a pass); what changes is that the
    // preview now CARRIES the apply verdict. `evaluate…` never throws, so a malformed allowlist file
    // degrades this stanza into an honest refusal instead of taking the read leg down.
    if (preview && isGenericHttpWriteKind(context.targetSystem.kind)) {
      const decision = evaluateOutboundHttpWrite({
        systemId: context.targetSystem.id,
        systemName: context.targetSystem.name,
        kind: context.targetSystem.kind,
        object: context.pipeline.targetObject,
        operation: OUTBOUND_HTTP_WRITE_OPERATION_UPSERT,
      })
      preview.outboundHttpWrite = {
        canApply: decision.canApply,
        refusalCode: decision.code,
        reason: decision.reason,
      }
    }

    // Best-effort: recover any runs left stuck in 'running' by a previous crash.
    // Wrapped in try-catch so a transient DB failure here never blocks the main run.
    if (typeof pipelineRegistry.abandonStaleRuns === 'function') {
      try {
        await pipelineRegistry.abandonStaleRuns({
          tenantId: context.tenantId,
          workspaceId: context.workspaceId,
          pipelineId: context.pipeline.id,
        })
      } catch {
        // Non-fatal — stale-run cleanup is best-effort; proceed with the pipeline run.
      }
    }

    let run = await runLogger.startRun({
      tenantId: context.tenantId,
      workspaceId: context.workspaceId,
      pipelineId: context.pipeline.id,
      mode,
      triggeredBy,
      details: {
        sourceObject: context.pipeline.sourceObject,
        targetObject: context.pipeline.targetObject,
        dryRun,
      },
    })

    // DF-N2-2b: collect per-row write-outcome provenance in-memory; normalized +
    // redacted at finishRun before persist. Declared outside the try so the
    // failed-run path (catch → finishRun 'failed') still records lineage for rows
    // that succeeded before a mid-run throw.
    const provenanceEvents = []
    let provenanceDropped = 0
    let provenanceAttributionSkipped = 0
    const appendProvenanceEvent = (rowId, eventType, attrs) => {
      if (!rowId) return
      if (provenanceEvents.length >= MAX_PROVENANCE_EVENTS) {
        provenanceDropped += 1
        return
      }
      provenanceEvents.push({
        runId: run.id,
        rowId: String(rowId),
        eventType,
        at: new Date(clock()).toISOString(),
        attrs: attrs || {},
      })
    }
    const buildProvenanceDetails = () => ({
      ...(provenanceEvents.length > 0 || provenanceDropped > 0 ? { provenanceCap: MAX_PROVENANCE_EVENTS } : {}),
      ...(provenanceDropped > 0 ? { provenanceDropped } : {}),
      ...(provenanceAttributionSkipped > 0 ? { provenanceAttributionSkipped } : {}),
    })

    // T-77: pending ERP feedback — re-sent (feedback only) before the first page, registered after each send. Declared
    // outside the try so a failed run still reports what its ledger did.
    const pendingErpFeedback = dryRun ? null : createPendingErpFeedbackLedger({ context, getRun: () => run })
    const incrementalFeedback = !dryRun && mode === 'incremental' && typeof erpFeedbackWriter?.preflight === 'function'
    let feedbackIncomplete = false
    const feedbackDetails = held => pendingErpFeedback?.details(
      incrementalFeedback && held && (feedbackIncomplete || pendingErpFeedback.targetWrites.size > 0),
    )
    const isLegacyBridge = context.sourceSystem.kind === 'bridge:legacy-sql-readonly'

    try {
      if (isLegacyBridge && mode === 'incremental' && !dryRun && !Array.isArray(input.sourceRecords)) {
        throw new SourceIncrementalUnsupportedError()
      }
      const watermarkConfig = resolveWatermarkConfig(context.pipeline, {
        requireTiebreaker: shouldRequireWatermarkTiebreaker(context, mode),
      })
      const readWatermarkConfig = mode === 'incremental' ? createReadWatermarkConfig(watermarkConfig) : {}
      const currentWatermark = mode === 'incremental'
        ? await watermarkStore.getWatermark(context.pipeline.id)
        : null
      const batchSize = normalizePositiveIntegerOption(context.pipeline.options?.batchSize, {
        defaultValue: DEFAULT_BATCH_SIZE,
        max: MAX_BATCH_SIZE,
      })
      const effectiveBatchSize = dryRun && Number.isInteger(input.sampleLimit) && input.sampleLimit > 0
        ? Math.min(input.sampleLimit, batchSize)
        : batchSize
      const maxPages = normalizePositiveIntegerOption(context.pipeline.options?.maxPages, {
        defaultValue: DEFAULT_MAX_PAGES,
        max: MAX_RUN_PAGES,
      })
      let cursor = input.cursor || null
      const seenCursors = new Set(cursor ? [String(cursor).trim()] : [])
      let page = 0
      let lastSuccessfulWatermark = null
      let exitedNormally = false
      const erpFeedback = []
      const targetWriteSummaries = []
      let remainingDryRunSamples = dryRun && Number.isInteger(input.sampleLimit) && input.sampleLimit > 0
        ? input.sampleLimit
        : null

      while (page < maxPages) {
        // R-69 1b-i — BEFORE EACH PAGE (the first one is the source read): the signal, then
        // `await checkpoint()`. A refusal throws inside this try, so the run row is closed `failed`
        // below and no further page is read. No-op without a governed entry.
        enterStage('read')
        await passGovernedCheckpoint(governedEntry, 'read')
        if (page === 0 && pendingErpFeedback) {
          if (incrementalFeedback) await pendingErpFeedback.restoreTargetWrites()
          // T-77: after the first checkpoint (a refused or aborted run re-sends nothing), before the first read, so a
          // re-sent update always lands before any fresher feedback this run writes for the same row. A drain that
          // wrote passes the checkpoint once more, so an abort that fired while it ran stops the run before the read.
          let drained = false
          try {
            drained = await pendingErpFeedback.drain()
          } catch {
            drained = true // never fails the run; the checkpoint below still runs
          }
          if (drained) await passGovernedCheckpoint(governedEntry, 'read')
        }
        page += 1
        const sourceReadOptions = resolveSourceReadOptions(context.pipeline)
        const readResult = Array.isArray(input.sourceRecords)
          ? {
              records: input.sourceRecords,
              done: true,
              nextCursor: null,
            }
          : await context.sourceAdapter.read({
              object: context.pipeline.sourceObject,
              limit: effectiveBatchSize,
              cursor,
              watermark: currentWatermark ? { [watermarkConfig.field]: currentWatermark.value } : {},
              watermarkConfig: readWatermarkConfig,
              filters: sourceReadOptions.filters,
              options: sourceReadOptions.options,
            })
        // Before transform and write: at the loop's exit below, a short read is already in the target.
        // A dry run writes nothing and may be a sample; supplied records are not a source page.
        if (!dryRun && !Array.isArray(input.sourceRecords)) {
          assertSourcePageComplete(readResult, { page, requestedLimit: effectiveBatchSize, seenCursors })
        }
        enterStage('transform')
        let cleanRecords = []
        const records = remainingDryRunSamples === null
          ? readResult.records
          : readResult.records.slice(0, remainingDryRunSamples)
        for (const sourceRecord of records) {
          await processRecord({ context, run, sourceRecord, cleanRecords, metrics, preview, dryRun })
          if (remainingDryRunSamples !== null) remainingDryRunSamples -= 1
        }

        if (dryRun) {
          await attachDryRunTargetPreview({ context, cleanRecords, metrics, preview })
        }

        if (!dryRun && cleanRecords.length > 0) {
          enterStage('write')
          try {
            await erpFeedbackWriter?.preflight?.({ pipeline: context.pipeline, operatorId: context.operatorId, tenantId: context.tenantId })
          } catch (error) {
            feedbackIncomplete = true
            throw error
          }
          if (mode === 'incremental' && pendingErpFeedback.targetWrites.size) {
            cleanRecords = cleanRecords.filter(item => !pendingErpFeedback.targetWrites.has(item.targetRecord._integration_idempotency_key))
          }
        }
        if (!dryRun && cleanRecords.length > 0) {
          const writeResult = normalizeTargetWriteResult(await context.targetAdapter.upsert({
            object: context.pipeline.targetObject,
            records: cleanRecords.map((item) => item.targetRecord),
            keyFields: ['_integration_idempotency_key'],
            options: resolveTargetOptions(context.pipeline),
          }), cleanRecords)
          if (writeResult.metadata && Array.isArray(writeResult.metadata.businessResponses) && targetWriteSummaries.length < 50) {
            const remainingTargetWriteSummarySlots = 50 - targetWriteSummaries.length
            targetWriteSummaries.push(...writeResult.metadata.businessResponses.slice(0, remainingTargetWriteSummarySlots).map((summary) => sanitizeIntegrationPayload(summary, {
              maxDepth: 4,
              maxArrayItems: 20,
              maxStringLength: 500,
              maxBytes: 12000,
            })))
          }
          metrics.rowsWritten += writeResult.written || 0
          metrics.rowsFailed += writeResult.failed || 0
          const targetErrors = writeResult.errors || []
          const erroredProvenanceKeys = new Set()
          for (const error of targetErrors) {
            const matched = findCleanRecordForTargetError(cleanRecords, error)
            const rowKey = errorKey(error) || matched?.targetRecord?._integration_idempotency_key
            const failureErrorCode = matched ? (error.code || 'TARGET_WRITE_FAILED') : 'TARGET_WRITE_UNMATCHED_ERROR'
            const failureErrorMessage = error.message || 'target write failed'
            await writeDeadLetter({
              tenantId: context.tenantId,
              workspaceId: context.workspaceId,
              runId: run.id,
              pipelineId: context.pipeline.id,
              idempotencyKey: rowKey,
              sourcePayload: sanitizeIntegrationPayload(matched?.sourceRecord || error.sourcePayload || buildUnmatchedTargetErrorPayload(error)),
              transformedPayload: sanitizeIntegrationPayload(error.record || matched?.targetRecord || null),
              errorCode: failureErrorCode,
              errorMessage: failureErrorMessage,
            })
            // DF-N2-2b: per-row target_write_failed provenance. Only when a stable
            // rowId (idempotency key) resolves; attrs reuse the dead-letter code/
            // message verbatim (redacted by normalizeAttrs at finishRun).
            if (rowKey) {
              erroredProvenanceKeys.add(rowKey)
              appendProvenanceEvent(rowKey, 'target_write_failed', {
                errorCode: failureErrorCode,
                errorMessage: failureErrorMessage,
              })
            }
          }
          const unitemizedFailures = Math.max(0, (writeResult.failed || 0) - targetErrors.length)
          if (unitemizedFailures > 0) {
            await writeDeadLetter({
              tenantId: context.tenantId,
              workspaceId: context.workspaceId,
              runId: run.id,
              pipelineId: context.pipeline.id,
              sourcePayload: {
                aggregateTargetFailure: true,
                failed: unitemizedFailures,
                reportedFailed: writeResult.reportedFailed,
                unaccountedFailed: writeResult.unaccountedFailed || 0,
                inconsistent: writeResult.inconsistent === true,
                invalidCounts: writeResult.invalidCounts || [],
                cleanRecords: cleanRecords.length,
              },
              transformedPayload: null,
              errorCode: 'TARGET_WRITE_AGGREGATE_FAILED',
              errorMessage: `target write failed for ${unitemizedFailures} record(s) without itemized errors`,
            })
          }
          // DF-N2-2b: emit target_write_succeeded only when per-row attribution is
          // unambiguous (no unitemized failures AND consistent counts) — never infer
          // "succeeded" from "absent from the error list", which would silently
          // mislabel unattributed failures as writes. When attribution is unclear,
          // skip success events for the batch and record the gap in run details.
          const cleanAttribution = unitemizedFailures === 0 && writeResult.inconsistent !== true
          for (const item of cleanRecords) {
            const rowKey = item.targetRecord && item.targetRecord._integration_idempotency_key
            if (!rowKey || erroredProvenanceKeys.has(rowKey)) continue
            if (cleanAttribution) {
              appendProvenanceEvent(rowKey, 'target_write_succeeded', {})
              if (incrementalFeedback) pendingErpFeedback.writtenThisRun.push(rowKey)
            } else {
              provenanceAttributionSkipped += 1
            }
          }
          const feedback = await writeErpFeedback({ context, run, writeResult, cleanRecords })
          if (feedback) {
            erpFeedback.push(feedback.summary)
            if (feedback.rows.readFailed) feedbackIncomplete = true
            if (pendingErpFeedback) {
              try {
                await pendingErpFeedback.afterFreshFeedback(feedback.rows)
              } catch {
                // never fails the run: the target writes are committed
              }
            }
          }
        }

        if (feedbackIncomplete) break
        if (metrics.rowsFailed === 0) {
          lastSuccessfulWatermark = deriveNextWatermark(records, watermarkConfig) || lastSuccessfulWatermark
        }
        if (remainingDryRunSamples !== null && remainingDryRunSamples <= 0) {
          exitedNormally = true
          break
        }
        if (readResult.done || !readResult.nextCursor) {
          cursor = null
          exitedNormally = true
          break
        }
        cursor = readResult.nextCursor
        seenCursors.add(String(cursor).trim())
      }
      const maxPagesReached = !feedbackIncomplete && !exitedNormally && page >= maxPages
      const partial = metrics.rowsFailed > 0 || maxPagesReached || feedbackIncomplete || pendingErpFeedback?.waitingForFeedback
      const watermarkMayAdvance = !isLegacyBridge && !dryRun && !partial

      if (watermarkMayAdvance && lastSuccessfulWatermark) {
        enterStage('write')
        const advance = typeof watermarkStore.advanceWatermark === 'function'
          ? watermarkStore.advanceWatermark.bind(watermarkStore)
          : watermarkStore.setWatermark.bind(watermarkStore)
        await advance({
          pipelineId: context.pipeline.id,
          type: lastSuccessfulWatermark.type,
          value: lastSuccessfulWatermark.value,
        })
      }

      metrics.durationMs = Math.max(0, clock() - started)
      const status = partial ? 'partial' : 'succeeded'
      let finishRunWarning = null
      try {
        run = await runLogger.finishRun(run, metrics, status, {
          provenanceEvents,
          details: {
            dryRun,
            watermarkAdvanced: watermarkMayAdvance && Boolean(lastSuccessfulWatermark),
            ...buildCursorRunDetails(cursor),
            erpFeedback,
            ...feedbackDetails(!watermarkMayAdvance || !lastSuccessfulWatermark),
            ...(targetWriteSummaries.length > 0 && {
              targetWriteSummaries,
            }),
            ...buildProvenanceDetails(),
            maxPagesReached,
            pagesProcessed: page,
          },
        })
      } catch (finishError) {
        // ERP writes already committed — don't propagate to catch block where
        // callers would see a failure and potentially retry (duplicate writes).
        finishRunWarning = {
          code: 'FINISH_RUN_FAILED',
          message: finishError.message || String(finishError),
        }
      }
      // R-69 1c: one summary for this run, after finishRun returned (the run row is terminal).
      if (!finishRunWarning) notifyFinishedRun(run, context, status, metrics, triggeredBy)
      return {
        run,
        metrics,
        preview,
        ...(finishRunWarning && { warning: finishRunWarning }),
      }
    } catch (error) {
      metrics.durationMs = Math.max(0, clock() - started)
      // Best-effort: mark the run as failed. If finishRun itself fails (e.g. DB
      // is down) we suppress that secondary error and still throw the original.
      // The stuck 'running' run will be recovered by abandonStaleRuns on next trigger.
      try {
        run = await runLogger.finishRun(run, metrics, 'failed', {
          provenanceEvents,
          errorSummary: error.message || String(error),
          details: {
            ...buildProvenanceDetails(),
            ...feedbackDetails(true),
            ...(isLegacyBridge ? { watermarkAdvanced: false } : {}),
          },
        })
        // R-69 1c: one summary for this failed run, after finishRun returned; the class only, never the message.
        notifyFinishedRun(run, context, 'failed', metrics, triggeredBy, governedErrorClassOf(error))
      } catch {
        // Secondary failure — original error takes priority
      }
      // R-69 1b-i: the wrapped error says WHERE (the stage the run was in) and WHAT CLASS of failure
      // (the governed abort class, else the cause's constructor name) as own, non-enumerable
      // properties — `details` (the only part a response serializes) is exactly what it was.
      throw tagGovernedFailure(new PipelineRunnerError('pipeline run failed', {
        run,
        cause: error.message || String(error),
      }), error && typeof error.failureStage === 'string' ? error.failureStage : undefined, governedErrorClassOf(error))
    }
  }

  async function replayDeadLetter(input = {}) {
    // R-wave (finding 4). A replay re-enters `runPipeline` with NO `dryRun`, so it is always a live
    // write and always needs the lifecycle context its own governed route attaches. Asserted HERE as
    // well as inside `runPipeline` for the reason the K3 fence below is: everything between this
    // line and that one — the dead-letter row read, the pipeline read, and the K3 fence's own
    // target-kind lookup, which uses the credential-DECRYPTING accessor — would otherwise run for a
    // caller that is going to be refused anyway.
    assertC6WriteLifecycleContext(input)
    // H-4 (finding 4): on an armed deployment a live artifact replay is refused — the config layer
    // permits no non-zero replay count in this cut, so nothing here authorizes replaying a stored
    // artifact. First, ahead of the dead-letter read / K3 fence / the internal run's operation claim,
    // so a refused replay spends nothing. Dormant and dry-run return before it; the ordinary re-run
    // path (`runPipeline`) is untouched.
    assertB2aArtifactReplayAuthorized(input)
    if (typeof deadLetterStore.getDeadLetter !== 'function' || typeof deadLetterStore.markReplayed !== 'function') {
      throw new PipelineRunnerError('dead-letter replay requires getDeadLetter() and markReplayed()')
    }
    const deadLetter = await deadLetterStore.getDeadLetter(input)
    if (!deadLetter) {
      throw new PipelineRunnerError('dead letter not found', { id: input.id })
    }
    // Only 'open' letters can be replayed. 'replayed' or 'discarded' letters must not
    // trigger another live ERP write — idempotency would block the write but the run
    // record and K3 WISE session calls still fire, polluting the run log.
    if (deadLetter.status !== 'open') {
      throw new PipelineRunnerError('dead letter cannot be replayed: status is not open', {
        id: deadLetter.id,
        status: deadLetter.status,
      })
    }
    // T-77: a pending-ERP-feedback registration holds a feedback update, not a source record — re-entering
    // `runPipeline` with it would push it through transform and the TARGET write. The next run of its pipeline
    // re-sends it, feedback only (ERP_FEEDBACK_PENDING_ERROR_CODE).
    if (deadLetter.errorCode === ERP_FEEDBACK_PENDING_ERROR_CODE) {
      throw new PipelineRunnerError('a pending ERP feedback registration is not replayed through the pipeline: the next run of its pipeline re-sends it as feedback only', {
        id: deadLetter.id,
        errorCode: deadLetter.errorCode,
      })
    }
    if (isTruncatedReplayPayload(deadLetter.sourcePayload)) {
      throw new PipelineRunnerError('dead letter payload is truncated and cannot be replayed safely', {
        id: deadLetter.id,
        reason: 'PAYLOAD_TRUNCATED',
      })
    }
    if (deadLetter.sourcePayload === null || deadLetter.sourcePayload === undefined) {
      throw new PipelineRunnerError('dead letter source payload is null and cannot be replayed', {
        id: deadLetter.id,
        reason: 'NULL_PAYLOAD',
      })
    }
    if (typeof deadLetter.sourcePayload !== 'object' || Array.isArray(deadLetter.sourcePayload)) {
      throw new PipelineRunnerError('dead letter source payload is not a record object and cannot be replayed', {
        id: deadLetter.id,
        reason: 'INVALID_PAYLOAD_TYPE',
      })
    }
    // RATIFIED (owner, 20260805): dead-letter replay is DISABLED for K3 WISE targets.
    // After the C6 content-bound approval landed, replay was the only K3 write entry that
    // carried no approval token, and with no row-level idempotency ledger a replay is a
    // re-write. The first-version recovery for a failed K3 row is to re-run the chain from
    // dry-run with fresh human approval. Fail-closed HERE (before any read, any run record,
    // any K3 session) rather than at the route, so a future second route cannot bypass it.
    {
      const replayPipeline = await pipelineRegistry.getPipeline({
        tenantId: deadLetter.tenantId,
        workspaceId: deadLetter.workspaceId,
        id: deadLetter.pipelineId,
      })
      const replayTarget = replayPipeline && await loadExternalSystemForAdapter({
        tenantId: deadLetter.tenantId,
        workspaceId: deadLetter.workspaceId,
        id: replayPipeline.targetSystemId,
      })
      // E4 / G-4 PARITY (20260901): widened from the `erp:k3-wise-webapi` literal to BOTH K3 kinds.
      // The code and message are unchanged and are accurate for both — replay is disabled for K3
      // WISE targets, whichever transport they use. The sqlserver kind would also be refused one
      // level down (replay re-enters `runPipeline`), but refusing HERE is what keeps a doomed
      // replay from spending the registration's single source-read operation claim on its way to
      // the refusal, exactly as the ordering note below describes for the WebAPI kind.
      if (replayTarget && isK3ExternalWriteTargetKind(replayTarget.kind)) {
        throw new PipelineRunnerError('dead-letter replay is disabled for K3 WISE targets', {
          code: 'K3_WISE_REPLAY_DISABLED',
          id: deadLetter.id,
        })
      }
    }
    // W-2: replay's SOURCE-READ leg is `runPipeline`, and that is where its B2a fence lives — before
    // `loadPipelineContext` reloads the source credentials and builds the source adapter. Replay
    // re-reads no rows off the wire (it re-feeds the stored payload), but it DOES reload the source
    // system's credentials and construct its adapter, which is squarely inside what the fence is
    // written against, so an armed unauthorized replay is refused there.
    //
    // ORDERING, deliberately: the K3 fence above runs FIRST. A replay that will be refused for a K3
    // target must not spend the registration's single operation on its way to that refusal — the
    // same rule the C6 safe-lifecycle fence follows at the route. The cost is stated rather than
    // hidden: that fence's own target-kind lookup uses the adapter-capable accessor, so an armed
    // replay reloads the TARGET system's credentials before the read fence runs. Narrowing it to the
    // credential-stripped accessor would change what a DORMANT deployment does, which this change
    // may not do; it is recorded as a residual instead of quietly re-ordered.
    // H-1: read the forwarded run id own-property-only (see the forward below). On an armed
    // deployment `assertB2aArtifactReplayAuthorized` has already refused above, so this only ever
    // carries a marker on a DORMANT replay — where it is absent anyway — but the read stays symmetric.
    const replayForwardRunId = trimmedString(ownServerMarkerValue(input, B2A_AUTHORIZED_RUN_ID))
    const result = await runPipeline({
      tenantId: deadLetter.tenantId,
      workspaceId: deadLetter.workspaceId,
      pipelineId: deadLetter.pipelineId,
      mode: 'replay',
      triggeredBy: input.triggeredBy || 'replay',
      runAs: input.runAs === 'user' ? 'user' : 'service',
      ...(input.runAs === 'user' && input.operatorId ? { operatorId: input.operatorId } : {}),
      allowInactive: input.allowInactive,
      sourceRecords: [deadLetter.sourcePayload],
      // Carry the route's already-asserted run marker through, so an HTTP-initiated replay CONTINUES
      // the claim the route took instead of being refused as a second run on a spent registration.
      // H-1: own-property read on BOTH forwards, so a prototype-borne marker cannot be laundered into
      // an OWN property on the object handed to the internal `runPipeline` (where its own gate would
      // then accept it as own-property-present). `replayForwardRunId` captured just above.
      ...(replayForwardRunId ? { [B2A_AUTHORIZED_RUN_ID]: replayForwardRunId } : {}),
      // R-wave (finding 4): and the write-lifecycle context the governed replay route attached, for
      // the same reason — the internal `runPipeline` re-asserts it, and a replay that passed the
      // check above must not then fail it one layer down. Forwarded only when genuinely present, so
      // a dormant replay hands the runner exactly the object it handed it before.
      ...(hasOwnServerMarker(input, C6_WRITE_LIFECYCLE_CONTEXT) ? { [C6_WRITE_LIFECYCLE_CONTEXT]: true } : {}),
    }, undefined, ({ pipeline, operatorId, sourceSystem }) => checkStoredStagingRow({
      context: deps.context, pipeline, operatorId, config: sourceSystem.config,
      record: deadLetter.sourcePayload, transformed: deadLetter.transformedPayload,
    }))
    if (result.metrics.rowsFailed > 0) return { deadLetter, replay: result }
    // Best-effort bookkeeping: the ERP write already succeeded, so even if
    // markReplayed fails (DB down at cleanup time) we must NOT throw — the
    // caller would see 500 and retry, causing a duplicate ERP write.
    let replayed = deadLetter
    let markReplayedWarning = null
    try {
      replayed = await deadLetterStore.markReplayed({
        tenantId: deadLetter.tenantId,
        workspaceId: deadLetter.workspaceId,
        id: deadLetter.id,
        replayRunId: result.run.id,
        retryCount: (deadLetter.retryCount || 0) + 1,
      })
    } catch (markError) {
      markReplayedWarning = {
        code: 'MARK_REPLAYED_FAILED',
        message: markError.message || String(markError),
      }
    }
    return {
      deadLetter: replayed,
      replay: result,
      ...(markReplayedWarning && { warning: markReplayedWarning }),
    }
  }

  return {
    runPipeline,
    replayDeadLetter,
  }
}

module.exports = {
  PipelineRunnerError,
  createPipelineRunner,
  ERP_FEEDBACK_PENDING_ERROR_CODE,
  MAX_PENDING_ERP_FEEDBACK_PER_RUN,
  MAX_PENDING_ERP_FEEDBACK_PAGES,
  // Exported for unit tests of the stale-status legibility hint (error→retest / inactive→activate).
  assertActiveSystem,
}
