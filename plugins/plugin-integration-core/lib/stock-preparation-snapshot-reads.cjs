'use strict'

// #3751 stock-prep MVP — READONLY snapshot-batch LIST + DIFF read endpoints (backs FE view 2,
// "BOM Snapshot Batch & Diff"; contract = apps/web/src/services/integration/stockPreparation/
// bomSnapshotDiff.ts).
//
// This module READS the internal, MetaSheet-provisioned MVP tables (bom_snapshot_batch /
// bom_snapshot_line / run_record / exception_confirmation) through the multitable RECORDS api and
// returns the values-free summary shapes the FE declares. It is structurally READ-ONLY:
//   - it calls ONLY recordsApi.queryRecords — never createRecord / patchRecord / delete,
//   - it never reads PLM and never touches K3 / ERP / any external system / SQL / fetch / HTTP,
//   - every read target objectId is asserted to be a member of the FROZEN MVP object-id set,
//   - the legacy admin LIST + DIFF return only counts / status enums / internal MetaSheet
//     handles (snapshotBatchId / baseSnapshotBatchId / syncRunId / projectId) / booleans — never a
//     drawing number, quantity, unit, path key, version, or fingerprint value.
//   - the separate business projections below require a registered PULL read with a transactional
//     audit in the route. Never expose their internal batch or line maps directly.
// (The forbidden-write tokens named in this header appear ONLY here, in prose, to document the
// boundary — never as code.)
//
// PROJECT-SCOPE SPLIT (load-bearing): the MVP tables are provisioned under the INTERNAL STAGING
// project (`${tenantId}:integration-core`, via resolveIntegrationStagingProjectId in the route), NOT
// under the business project. So a read uses TWO distinct project ids:
//   - `targetProjectId`   locates the provisioned sheet   -> findObjectSheet({ projectId: targetProjectId, ... })
//   - `businessProjectId` filters/echoes the PLM project   -> queryRecords filters { projectId: businessProjectId }
// Passing the business project to findObjectSheet would fail to find the tables (a real bug).

const {
  STOCK_PREPARATION_MVP_TABLE_TEMPLATES,
  STOCK_PREPARATION_MVP_REQUIRED_OBJECT_IDS,
} = require('./stock-preparation-templates.cjs')
const { planBomSnapshotDiffForReview, CHANGE_TYPES, DIFF_TYPES, REVIEW_STATUSES } = require('./stock-preparation-snapshot-diff.cjs')
const { optionalString, isPlainObject } = require('./stock-preparation-common.cjs')
const { createTargetScopedRecordsApi } = require('./stock-preparation-table-actions.cjs')
// The persist module's own strict version parser, so "newest" below means exactly what the persist's
// monotonic-version rule means by it.
const { isDeepStrictEqual } = require('node:util')
const { indexSelectedDispatchOccurrences } = require('./stock-preparation-selected-dispatch-plan.cjs')
const { pathTokensOf, __internals: { expectedKeyForTokens } } = require('./stock-preparation-continuation-pairing.cjs')
const { parseStrictVersion, planBomSnapshotSyncRun } = require('./stock-preparation-sync-run-plan.cjs')
const {
  StockPreparationTargetProvisioningError,
  __internals: { assertAdminPermission },
} = require('./stock-preparation-target-provisioning.cjs')

// Bounded pagination for the readonly scans. A single frozen MVP snapshot batch / line set is small;
// these bounds only guard against an unexpectedly huge sheet (fail closed rather than scan forever).
const READ_PAGE_LIMIT = 500
const READ_MAX_PAGES = 50

// Design-grounded blocking marker (docs/development/stock-preparation-mvp-design-20260707.md §8:
// exception `severity` ∈ {info, warning, blocking}; the generation engine emits severity 'blocking').
// This is a READ of a stored enum value, not an invented rule.
const BLOCKING_EXCEPTION_SEVERITY = 'blocking'

// planBomSnapshotDiffForReview requires a non-empty previousSnapshotBatchId. When a batch has no immutable
// predecessor we still diff its lines against an EMPTY prior (every current line surfaces as `added`),
// so we pass this sentinel purely to satisfy the engine — it only ever rides the engine's internal
// diffId hashing / values-free evidence booleans and NEVER appears in the returned summary.
const NO_PREDECESSOR_SENTINEL = 'stockprep_no_predecessor'

function templateByRole(role) {
  const template = STOCK_PREPARATION_MVP_TABLE_TEMPLATES.find((entry) => entry.role === role)
  if (!template) {
    throw new StockPreparationTargetProvisioningError(
      500,
      'SNAPSHOT_READS_TEMPLATE_MISSING',
      `frozen MVP template for role ${role} is missing`,
      { role },
    )
  }
  return template
}

// Object-id constants come straight from the FROZEN MVP templates (never a hardcoded string), so a
// read target can only ever be one of the provisioned MVP tables.
const BATCH_OBJECT_ID = templateByRole('bom_snapshot_batch').objectId
const LINE_OBJECT_ID = templateByRole('bom_snapshot_line').objectId
const RUN_OBJECT_ID = templateByRole('run_record').objectId
const EXCEPTION_OBJECT_ID = templateByRole('exception_confirmation').objectId
const MVP_OBJECT_ID_SET = new Set(STOCK_PREPARATION_MVP_REQUIRED_OBJECT_IDS)

function requiredString(value, field) {
  const normalized = optionalString(value)
  if (!normalized) {
    throw new StockPreparationTargetProvisioningError(422, 'SNAPSHOT_READS_CONFIG_INVALID', `${field} is required`, { field })
  }
  return normalized
}

// Fail closed if a read target is not a frozen MVP objectId (a mutation that swapped the target away
// from the MVP set is killed here rather than reading an arbitrary sheet).
function assertMvpObjectId(objectId) {
  if (!MVP_OBJECT_ID_SET.has(objectId)) {
    throw new StockPreparationTargetProvisioningError(
      500,
      'SNAPSHOT_READS_OBJECT_ID_NOT_MVP',
      'snapshot read target objectId is not a frozen stock-preparation MVP table',
      { objectId },
    )
  }
  return objectId
}

// READONLY records-api guard: only queryRecords is required (no write methods are needed or used).
function ensureReadOnlyRecordsApi(recordsApi) {
  if (!recordsApi || typeof recordsApi.queryRecords !== 'function') {
    throw new StockPreparationTargetProvisioningError(
      501,
      'SNAPSHOT_READS_RECORDS_API_UNAVAILABLE',
      'stock-preparation snapshot reads require multitable.records.queryRecords',
      { requiredMethods: ['queryRecords'] },
    )
  }
  return recordsApi
}

// #4160: resolveFieldIds is REQUIRED — a read is as fieldId-bound as a write. The records service
// rejects a logical filter key ('Unknown fieldId') and returns rows keyed by PHYSICAL fieldId, so a
// read that skips the translation silently reports every cell as undefined.
function ensureProvisioningApi(provisioning) {
  if (!provisioning || typeof provisioning.findObjectSheet !== 'function' || typeof provisioning.resolveFieldIds !== 'function') {
    throw new StockPreparationTargetProvisioningError(
      501,
      'SNAPSHOT_READS_PROVISIONING_API_UNAVAILABLE',
      'stock-preparation snapshot reads require multitable.provisioning findObjectSheet/resolveFieldIds',
      { requiredMethods: ['findObjectSheet', 'resolveFieldIds'] },
    )
  }
  return provisioning
}

// Records may arrive as { data: {...} } or as a flat object; read the logical cell from whichever
// carries it (mirrors the table-action reader idiom).
function recordData(record) {
  if (isPlainObject(record) && isPlainObject(record.data)) return record.data
  return isPlainObject(record) ? record : {}
}

function readCell(record, key) {
  return recordData(record)[key]
}

function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

// Locate a frozen MVP sheet by objectId (asserting the objectId is in the MVP set first), using the
// STAGING targetProjectId. Returns a READ-ONLY target-scoped records API bound to that sheet AND to
// its logical->physical fieldId map (#4160 — every read goes through the one translating entry point,
// so this module keeps filtering and reading by the frozen templates' logical keys), or null when the
// internal table has not been provisioned yet (tables may be empty — callers degrade gracefully).
async function findMvpSheet(recordsApi, provisioning, targetProjectId, objectId) {
  assertMvpObjectId(objectId)
  const sheet = await provisioning.findObjectSheet({ projectId: targetProjectId, objectId })
  const sheetId = sheet && sheet.id ? sheet.id : null
  if (!sheetId) return null
  const scoped = await createTargetScopedRecordsApi(recordsApi, { sheetId, objectId }, {
    provisioning,
    projectId: targetProjectId,
    readOnly: true,
  })
  return { id: sheetId, scoped }
}

// Bounded readonly scan: page queryRecords until a short page (last page) or the page bound is hit.
// `target` is a findMvpSheet result — the scoped, field-mapped API; filters/rows stay logical.
async function queryAllRecords(target, filters) {
  const rows = []
  for (let page = 0; page < READ_MAX_PAGES; page += 1) {
    const pageRows = await target.scoped.queryRecords({
      filters,
      limit: READ_PAGE_LIMIT,
      offset: page * READ_PAGE_LIMIT,
    })
    if (!Array.isArray(pageRows)) {
      throw new StockPreparationTargetProvisioningError(
        500,
        'SNAPSHOT_READS_RECORDS_API_INVALID',
        'queryRecords must return an array',
        { sheetId: target.id },
      )
    }
    rows.push(...pageRows)
    if (pageRows.length < READ_PAGE_LIMIT) return rows
  }
  throw new StockPreparationTargetProvisioningError(
    422,
    'SNAPSHOT_READS_RESULT_TOO_LARGE',
    'stock-preparation snapshot read exceeded the page bound',
    { maxPages: READ_MAX_PAGES },
  )
}

// A batch is `incomplete` when the multi-step persist path (batch row -> lines -> run row) did not
// finish: zero lines OR no matching run row. A batch row alone is NOT proof of completeness — an
// orphaned batch (crash mid-commit) must not be presented as normal.
// This single structural predicate backs BOTH the list's `incomplete` flag and the H-1 diff gate
// (readCompleteDiffLines below) — one definition of completeness, not two drifting copies.
function isBatchIncomplete(lineCount, runPresent) {
  return lineCount === 0 || runPresent !== true
}

function batchSummary(batchRecord, lineCount, runPresent) {
  return {
    snapshotBatchId: optionalString(readCell(batchRecord, 'snapshotBatchId')),
    snapshotVersion: toNumber(readCell(batchRecord, 'snapshotVersion')) || 0,
    snapshotStatus: optionalString(readCell(batchRecord, 'snapshotStatus')),
    syncRunId: optionalString(readCell(batchRecord, 'syncRunId')),
    lineCount,
    // Presence of the createdAt stamp only — never the timestamp value itself (values-free).
    createdAtPresent: optionalString(readCell(batchRecord, 'createdAt')) !== null,
    incomplete: isBatchIncomplete(lineCount, runPresent),
  }
}

// Deterministic newest-first ordering (highest snapshotVersion first; snapshotBatchId breaks ties).
function orderBatches(summaries) {
  return summaries.slice().sort((left, right) => {
    if (right.snapshotVersion !== left.snapshotVersion) return right.snapshotVersion - left.snapshotVersion
    return String(left.snapshotBatchId || '').localeCompare(String(right.snapshotBatchId || ''))
  })
}

/**
 * List the immutable BOM snapshot batches for a (business) project.
 * `targetProjectId`   — STAGING project the MVP tables were provisioned under (locates the sheets).
 * `businessProjectId` — PLM business project id; FILTERS the batch rows and is ECHOED back.
 * Empty / unprovisioned batch sheet => { projectId, batchCount: 0, batches: [] }.
 */
async function listSnapshotBatches({ recordsApi, provisioning, targetProjectId, businessProjectId, permission } = {}) {
  assertAdminPermission(permission)
  const api = ensureReadOnlyRecordsApi(recordsApi)
  const prov = ensureProvisioningApi(provisioning)
  const stagingProjectId = requiredString(targetProjectId, 'targetProjectId')
  const projectId = requiredString(businessProjectId, 'businessProjectId')

  const batchSheet = await findMvpSheet(api, prov, stagingProjectId, BATCH_OBJECT_ID)
  if (!batchSheet) {
    return { projectId, batchCount: 0, batches: [] }
  }
  const lineSheet = await findMvpSheet(api, prov, stagingProjectId, LINE_OBJECT_ID)
  const runSheet = await findMvpSheet(api, prov, stagingProjectId, RUN_OBJECT_ID)

  const batchRows = await queryAllRecords(batchSheet, { projectId })
  const summaries = []
  for (const batchRow of batchRows) {
    const snapshotBatchId = optionalString(readCell(batchRow, 'snapshotBatchId'))
    const syncRunId = optionalString(readCell(batchRow, 'syncRunId'))
    let lineCount = 0
    if (lineSheet && snapshotBatchId) {
      const lineRows = await queryAllRecords(lineSheet, { snapshotBatchId })
      lineCount = lineRows.length
    }
    let runPresent = false
    if (runSheet && syncRunId) {
      const runRows = await queryAllRecords(runSheet, { runId: syncRunId })
      runPresent = runRows.length > 0
    }
    summaries.push(batchSummary(batchRow, lineCount, runPresent))
  }
  const batches = orderBatches(summaries)
  return { projectId, batchCount: batches.length, batches }
}

/**
 * #6475 fix round 2 — WHICH BATCH IS THIS PROJECT'S NEWEST, by identity only.
 *
 * Returns `{ snapshotBatchId, syncRunId }` of the project's single highest-`snapshotVersion` batch
 * row, or `null` when there is nothing to name: the batch sheet is not provisioned, the project has no
 * batch row, a row's version is not a strict positive integer, the top version is shared by two rows,
 * or the top row lacks either id. Every `null` means "no candidate", never "no batch": the caller (the
 * table-action mvp-persist route) only uses an answer to ask the persist module, under its own lock and
 * with its full exact-replay check, whether this sync's content IS that batch — so a wrong or missing
 * answer here can cost that shortcut, never store or skip anything on its own.
 *
 * Batch rows only — no line or run scan (`listSnapshotBatches` reads every line of every batch to
 * count them; this runs on every archive). Same admin gate, same frozen-object assertion, same bounded
 * paging and the same staging/business project split as every other read in this module.
 */
async function readNewestSnapshotBatchIdentity({ recordsApi, provisioning, targetProjectId, businessProjectId, permission } = {}) {
  assertAdminPermission(permission)
  const api = ensureReadOnlyRecordsApi(recordsApi)
  const prov = ensureProvisioningApi(provisioning)
  const stagingProjectId = requiredString(targetProjectId, 'targetProjectId')
  const projectId = requiredString(businessProjectId, 'businessProjectId')
  const batchSheet = await findMvpSheet(api, prov, stagingProjectId, BATCH_OBJECT_ID)
  if (!batchSheet) return null
  const batchRows = await queryAllRecords(batchSheet, { projectId })
  let newest = null
  let newestVersion = 0
  let tied = false
  for (const batchRow of batchRows) {
    const version = parseStrictVersion(readCell(batchRow, 'snapshotVersion'))
    if (version === null) return null
    if (version > newestVersion) {
      newest = batchRow
      newestVersion = version
      tied = false
    } else if (version === newestVersion) {
      tied = true
    }
  }
  if (!newest || tied) return null
  // The ids exactly as stored (never trimmed): they are compared and replayed verbatim.
  const storedId = (value) => (typeof value === 'string' && value !== '' ? value : null)
  const snapshotBatchId = storedId(readCell(newest, 'snapshotBatchId'))
  const syncRunId = storedId(readCell(newest, 'syncRunId'))
  if (!snapshotBatchId || !syncRunId) return null
  return { snapshotBatchId, syncRunId }
}

function changeCountsFromEvidence(diff, compareSpecs = true) {
  const byChangeType = (diff && diff.evidence && diff.evidence.result && diff.evidence.result.byChangeType) || {}
  return {
    added: byChangeType[CHANGE_TYPES.ADDED] || 0,
    removed: byChangeType[CHANGE_TYPES.REMOVED] || 0,
    quantityChanged: byChangeType[CHANGE_TYPES.QUANTITY_CHANGED] || 0,
    unitChanged: byChangeType[CHANGE_TYPES.UNIT_CHANGED] || 0,
    versionChanged: byChangeType[CHANGE_TYPES.VERSION_CHANGED] || 0,
    pathChanged: byChangeType[CHANGE_TYPES.PATH_CHANGED] || 0,
    missingChildBom: byChangeType[CHANGE_TYPES.MISSING_CHILD_BOM] || 0,
    fingerprintChanged: byChangeType[CHANGE_TYPES.SOURCE_FINGERPRINT_CHANGED] || 0,
    // Q3c: the fingerprint-decomposition change types (component-code swap / material substitution at
    // an otherwise unchanged path) were computed by the engine (compareMatchedRows) and tallied into
    // evidence.byChangeType all along, but this summary vocabulary never surfaced them — an in-place
    // swap only ever showed up here folded into fingerprintChanged, and a reviewer had to open the
    // row-by-row drill-down to learn WHICH kind of swap it was. Both counts are independent of
    // fingerprintChanged (a row can carry more than one changeType), so adding them here does not
    // change any existing count.
    componentCodeChanged: byChangeType[CHANGE_TYPES.COMPONENT_CODE_CHANGED] || 0,
    materialChanged: byChangeType[CHANGE_TYPES.MATERIAL_CHANGED] || 0,
    ...(compareSpecs ? { specChanged: byChangeType[CHANGE_TYPES.SPEC_CHANGED] || 0 } : {}),
  }
}

// Predecessor rule: the batch (same business project) with the HIGHEST snapshotVersion strictly LESS
// than the current batch's version. An existing current batch must have an orderable version.
// Round-5: when the highest predecessor version is carried by MORE THAN ONE distinct snapshotBatchId
// (the substrate has no logical unique index and P4 is not landed — concurrent writers can produce
// such history), the auto-pick would otherwise depend on database return order. That is refused loud
// as 409 {target:'base', reason:'ambiguous'}; an EXPLICIT base keeps the existing rules (the caller
// named one specific batch).
function pickPredecessorIdentity(batchRows, currentSnapshotBatchId, currentVersion) {
  if (currentVersion === null) return null
  let bestVersion = null
  let bestIds = new Set()
  let unorderable = false
  let sawCurrent = false
  for (const row of batchRows) {
    const snapshotBatchId = optionalString(readCell(row, 'snapshotBatchId'))
    const version = parseStrictVersion(readCell(row, 'snapshotVersion'))
    // The project scan need not contain the current batch. If it does, these two reads must agree.
    if (snapshotBatchId === currentSnapshotBatchId) {
      if (sawCurrent) diffBatchAmbiguous('current')
      if (version !== currentVersion) diffBatchIncomplete('current')
      sawCurrent = true
      continue
    }
    if (currentVersion === 1) continue
    if (version === null) {
      unorderable = true
      continue
    }
    if (version >= currentVersion) continue
    if (bestVersion === null || version > bestVersion) {
      bestVersion = version
      bestIds = new Set([snapshotBatchId])
    } else if (version === bestVersion) {
      bestIds.add(snapshotBatchId)
    }
  }
  // An unorderable row could hide a closer predecessor, unless consecutive versions already
  // establish the pair. Never compare against an empty list or skip back across such a gap.
  if (bestIds.has(null) || (unorderable && bestVersion !== currentVersion - 1)) diffBatchIncomplete('base')
  if (bestIds.size === 0) return null
  if (bestIds.size > 1) diffBatchAmbiguous('base')
  return { id: bestIds.values().next().value, version: bestVersion }
}

// Resolve the diff BASE batch id and the version used to select it, if any. An EXPLICIT pair must be
// validated (differ from current -> 400; exist -> 404; same business project -> 409). Without it the
// predecessor rule applies unchanged (highest version strictly below current, same business project).
async function resolveDiffBaseIdentity(batchSheet, { currentSnapshotBatchId, projectId, currentVersion, requestedBase, currentBatchRowPresent }) {
  if (requestedBase) {
    // P2-A1 (review #4019): a caller-chosen pair is only verifiable when the DIFFED batch row exists.
    // Without this gate a ghost/stale current id skips the project-mismatch check entirely (projectId
    // is empty) and another project's rows would surface as a fabricated all-removed diff.
    if (!currentBatchRowPresent) {
      throw new StockPreparationTargetProvisioningError(404, 'SNAPSHOT_DIFF_BASE_NOT_FOUND', 'a caller-chosen base pair requires an existing diffed batch', { field: 'snapshotBatchId' })
    }
    if (requestedBase === currentSnapshotBatchId) {
      throw new StockPreparationTargetProvisioningError(400, 'SNAPSHOT_DIFF_BASE_INVALID', 'baseSnapshotBatchId must differ from the diffed batch', { field: 'baseSnapshotBatchId' })
    }
    const baseRows = batchSheet ? await queryAllRecords(batchSheet, { snapshotBatchId: requestedBase }) : []
    // Round-4: the ambiguity check MUST precede any [0] read — with duplicate base identities the
    // outcome otherwise depended on database return order (first-twin project match vs mismatch).
    if (baseRows.length > 1) diffBatchAmbiguous('base')
    const baseRow = baseRows[0] || null
    if (!baseRow) {
      throw new StockPreparationTargetProvisioningError(404, 'SNAPSHOT_DIFF_BASE_NOT_FOUND', 'base snapshot batch was not found', { field: 'baseSnapshotBatchId' })
    }
    diffBatchProject(baseRow, 'base', projectId)
    return { id: requestedBase, version: null }
  }
  if (batchSheet && projectId) {
    const projectBatchRows = await queryAllRecords(batchSheet, { projectId })
    return pickPredecessorIdentity(projectBatchRows, currentSnapshotBatchId, currentVersion)
  }
  return null
}

function diffBatchIncomplete(target, reason = 'incomplete') {
  throw new StockPreparationTargetProvisioningError(
    409,
    'SNAPSHOT_DIFF_BATCH_INCOMPLETE',
    'snapshot diff refuses an incomplete snapshot batch',
    { target, reason },
  )
}

// A request can constrain a batch's stored owner, never supply a missing one. Check the base
// again on its completeness read, including when it was picked from a project-filtered scan.
function diffBatchProject(row, target, expectedProjectId) {
  const projectId = readCell(row, 'projectId')
  if (typeof projectId !== 'string' || !projectId || projectId.trim() !== projectId) diffBatchIncomplete(target)
  if (expectedProjectId && projectId !== expectedProjectId) {
    if (target === 'current') diffBatchIncomplete(target)
    throw new StockPreparationTargetProvisioningError(409, 'SNAPSHOT_DIFF_BASE_PROJECT_MISMATCH', 'base snapshot batch belongs to a different business project', { field: 'baseSnapshotBatchId' })
  }
  return projectId
}

// The summary and row browser use exactly the same pair and completeness checks. Within each
// request compare the very lines that passed the check, without reading either set a second time.
async function readDiffPair({ api, prov, stagingProjectId, batchSheet, lineSheet, currentSnapshotBatchId, businessProjectId, requestedBase }) {
  const currentRows = batchSheet ? await queryAllRecords(batchSheet, { snapshotBatchId: currentSnapshotBatchId }) : []
  if (currentRows.length > 1) diffBatchAmbiguous('current')
  const currentBatchRow = currentRows[0] || null
  const projectId = currentBatchRow ? diffBatchProject(currentBatchRow, 'current', optionalString(businessProjectId)) : null
  const currentVersion = parseStrictVersion(readCell(currentBatchRow, 'snapshotVersion'))
  // Explicit pairs use identity alone. An empty ghost still follows the existing empty/404 paths.
  if (currentBatchRow && !requestedBase && currentVersion === null) diffBatchIncomplete('current')
  const base = await resolveDiffBaseIdentity(batchSheet, {
    currentSnapshotBatchId,
    projectId,
    currentVersion,
    requestedBase,
    currentBatchRowPresent: Boolean(currentBatchRow),
  })
  if (!currentBatchRow) {
    // #4002: an absent batch is empty only when there are no orphan lines. An explicit pair
    // already failed above because the current batch is missing.
    if (lineSheet && (await queryAllRecords(lineSheet, { snapshotBatchId: currentSnapshotBatchId })).length) {
      diffBatchIncomplete('current')
    }
    return { projectId: null, baseSnapshotBatchId: null, currentLines: [], previousLines: [] }
  }
  const runSheet = await findMvpSheet(api, prov, stagingProjectId, RUN_OBJECT_ID)
  const currentLines = await readCompleteDiffLines({
    lineSheet, runSheet, batchRow: currentBatchRow, snapshotBatchId: currentSnapshotBatchId, target: 'current',
  })
  if (!base) return { projectId, baseSnapshotBatchId: null, currentLines, previousLines: [] }

  const baseRows = await queryAllRecords(batchSheet, { snapshotBatchId: base.id })
  if (baseRows.length > 1) diffBatchAmbiguous('base')
  const baseRow = baseRows[0]
  diffBatchProject(baseRow, 'base', projectId)
  if (base.version !== null && parseStrictVersion(readCell(baseRow, 'snapshotVersion')) !== base.version) {
    diffBatchIncomplete('base')
  }
  const previousLines = await readCompleteDiffLines({
    lineSheet, runSheet, batchRow: baseRow, snapshotBatchId: base.id, target: 'base',
  })
  return { projectId, baseSnapshotBatchId: base.id, currentLines, previousLines }
}

// H-1 (P4 design-lock #4452, round-1 owner ruling): SERVER-SIDE diff completeness gate. The FE only
// DISABLES the diff entry for an incomplete batch (list `incomplete` flag); a deep link or a
// list-vs-diff race can still reach the diff endpoints directly, where an incomplete CURRENT serves a
// silently partial diff and a 0-line orphan BASE fabricates an all-'added' diff. So after base
// resolution BOTH sides are verified against the SAME structural predicate the list uses
// (isBatchIncomplete: at least one line AND the run row named by the batch row's syncRunId exists) and
// any incomplete side fails LOUD: 409 SNAPSHOT_DIFF_BATCH_INCOMPLETE. This applies to the AUTO-picked
// predecessor too — silently skipping past an incomplete predecessor to an older complete batch would
// silently change the diff result; the lock chose loud-409 over silent-skip.
// `batchRow` null (a base row that vanished between resolution and the gate) fails closed the same
// way: no row -> no verifiable run link -> incomplete. An absent RUN sheet likewise leaves runPresent
// false (exactly the list path's semantics).
// The details shape is CLOSED and values-free: ONLY { target: 'current'|'base', reason: 'incomplete'|'ambiguous' }
// — no counts, no ids; the message is a fixed values-free string. The registered /changes read alone
// narrows the reason to 'incomplete_lines' / 'ambiguous_lines' when the lines, not the batch, are at fault.
function diffBatchAmbiguous(target, reason = 'ambiguous') {
  // Round-3: duplicate business identities (no substrate unique index; concurrent writers can
  // produce them — P4 lock §0.3) mean "pick rows[0]" would silently answer from an arbitrary twin.
  throw new StockPreparationTargetProvisioningError(
    409,
    'SNAPSHOT_DIFF_BATCH_INCOMPLETE',
    'snapshot diff refuses an ambiguous snapshot batch identity',
    { target, reason },
  )
}

async function readCompleteDiffLines({ lineSheet, runSheet, batchRow, snapshotBatchId, target }) {
  const lineRows = lineSheet ? await queryAllRecords(lineSheet, { snapshotBatchId }) : []
  const syncRunId = optionalString(readCell(batchRow, 'syncRunId'))
  let runPresent = false
  if (runSheet && syncRunId) {
    const runRows = await queryAllRecords(runSheet, { runId: syncRunId })
    // Exactly-one run identity: duplicates are as unanswerable as absence (round-3).
    if (runRows.length > 1) diffBatchAmbiguous(target)
    runPresent = runRows.length > 0
  }
  if (isBatchIncomplete(lineRows.length, runPresent)) diffBatchIncomplete(target)
  return lineRows.map(recordData)
}

/**
 * Values-free diff of a snapshot batch against its immutable predecessor batch.
 * The batch id arrives from the route PATH. `targetProjectId` (STAGING) locates the MVP tables; the
 * business project comes from the stored batch and must match `businessProjectId` when supplied.
 * An optional `baseSnapshotBatchId` overrides the predecessor auto-pick with a validated caller-chosen
 * pair; when absent the original predecessor semantics are preserved unchanged.
 * H-1: both sides are completeness-gated after base resolution — an incomplete current or base
 * (explicit OR auto-picked) fails loud with 409 SNAPSHOT_DIFF_BATCH_INCOMPLETE, never a partial diff.
 */
async function getSnapshotDiff({
  recordsApi, provisioning, targetProjectId, businessProjectId, snapshotBatchId,
  baseSnapshotBatchId: baseOverride, permission, compareSpecs = true,
} = {}) {
  assertAdminPermission(permission)
  const api = ensureReadOnlyRecordsApi(recordsApi)
  const prov = ensureProvisioningApi(provisioning)
  const currentSnapshotBatchId = requiredString(snapshotBatchId, 'snapshotBatchId')
  const stagingProjectId = requiredString(targetProjectId, 'targetProjectId')
  const requestedBase = optionalString(baseOverride)

  const batchSheet = await findMvpSheet(api, prov, stagingProjectId, BATCH_OBJECT_ID)
  const lineSheet = await findMvpSheet(api, prov, stagingProjectId, LINE_OBJECT_ID)
  const exceptionSheet = await findMvpSheet(api, prov, stagingProjectId, EXCEPTION_OBJECT_ID)

  if (!batchSheet && !lineSheet && !exceptionSheet) {
    // An explicit base cannot be verified against an unprovisioned substrate — fail closed instead of
    // silently answering with the empty-diff shape.
    if (requestedBase) {
      throw new StockPreparationTargetProvisioningError(404, 'SNAPSHOT_DIFF_BASE_NOT_FOUND', 'base snapshot batch was not found', { field: 'baseSnapshotBatchId' })
    }
    return {
      snapshotBatchId: currentSnapshotBatchId,
      baseSnapshotBatchId: null,
      changeCounts: changeCountsFromEvidence(null, compareSpecs),
      blockingExceptionCount: 0,
    }
  }

  const { projectId, baseSnapshotBatchId, currentLines, previousLines } = await readDiffPair({
    api, prov, stagingProjectId, batchSheet, lineSheet, currentSnapshotBatchId, businessProjectId, requestedBase,
  })

  const diff = planBomSnapshotDiffForReview({
    previousSnapshotBatchId: baseSnapshotBatchId || NO_PREDECESSOR_SENTINEL,
    currentSnapshotBatchId,
    previousLines,
    currentLines,
  }, { compareSpecs })

  // blockingExceptionCount = exception rows linked to THIS batch (via the exception template's
  // snapshotBatchId link field) whose stored severity is 'blocking'. No status filtering (see the
  // Open-Decision noted in the PR): a resolved-but-blocking-severity row is still counted here.
  let blockingExceptionCount = 0
  // Count exceptions only for the verified project. An orphan exception cannot
  // establish ownership of a missing batch, even when the request names a project.
  if (projectId && exceptionSheet) {
    const exceptionRows = await queryAllRecords(exceptionSheet, { projectId, snapshotBatchId: currentSnapshotBatchId })
    for (const row of exceptionRows) {
      if (readCell(row, 'projectId') === projectId && readCell(row, 'snapshotBatchId') === currentSnapshotBatchId
        && optionalString(readCell(row, 'severity')) === BLOCKING_EXCEPTION_SEVERITY) blockingExceptionCount += 1
    }
  }

  return {
    snapshotBatchId: currentSnapshotBatchId,
    baseSnapshotBatchId,
    changeCounts: changeCountsFromEvidence(diff, compareSpecs),
    blockingExceptionCount,
  }
}

// Per-row projection whitelist: EXACTLY the engine's values-free diff-row keys. makeDiff's output is
// already values-free (handles + sha16 fingerprints + enums), but projecting through this closed list
// means a FUTURE engine key can never leak through this route unreviewed.
const DIFF_ROW_KEYS = Object.freeze([
  'diffId',
  'diffType',
  'reviewStatus',
  'changeTypes',
  'reason',
  'rowCount',
  'previousSnapshotLineId',
  'currentSnapshotLineId',
  'keyFingerprint',
  'previousPathKeyFingerprint',
  'currentPathKeyFingerprint',
])
const MAX_DIFF_ROWS = 2000
const REVIEW_STATUS_VALUES = new Set(Object.values(REVIEW_STATUSES))
const DIFF_TYPE_VALUES = new Set(Object.values(DIFF_TYPES))

function projectDiffRow(diff) {
  const out = {}
  for (const key of DIFF_ROW_KEYS) {
    const value = diff ? diff[key] : undefined
    if (value !== undefined) out[key] = Array.isArray(value) ? value.slice() : value
  }
  return out
}

/**
 * Values-free PER-ROW diff of a snapshot batch (view 2's row browse: diffType / changeTypes /
 * reviewStatus per diff row). Same read flow + base semantics as getSnapshotDiff; each row passes the
 * closed DIFF_ROW_KEYS projection; optional reviewStatus / diffType filters; result capped fail-closed.
 * `heldRowCount` counts held rows over the WHOLE pair (pre-filter) so a filtered read keeps context.
 */
async function listSnapshotDiffRows({
  recordsApi, provisioning, targetProjectId, businessProjectId, snapshotBatchId,
  baseSnapshotBatchId: baseOverride, reviewStatus, diffType, permission, compareSpecs = true,
} = {}) {
  assertAdminPermission(permission)
  const api = ensureReadOnlyRecordsApi(recordsApi)
  const prov = ensureProvisioningApi(provisioning)
  const currentSnapshotBatchId = requiredString(snapshotBatchId, 'snapshotBatchId')
  const stagingProjectId = requiredString(targetProjectId, 'targetProjectId')
  const requestedBase = optionalString(baseOverride)
  // Belt-and-braces enum gates (the route allowlist rejects these first with its own 400 code).
  const reviewStatusFilter = optionalString(reviewStatus)
  if (reviewStatusFilter && !REVIEW_STATUS_VALUES.has(reviewStatusFilter)) {
    throw new StockPreparationTargetProvisioningError(422, 'SNAPSHOT_READS_CONFIG_INVALID', 'reviewStatus must be one of the review-status vocabulary', { field: 'reviewStatus' })
  }
  const diffTypeFilter = optionalString(diffType)
  if (diffTypeFilter && !DIFF_TYPE_VALUES.has(diffTypeFilter)) {
    throw new StockPreparationTargetProvisioningError(422, 'SNAPSHOT_READS_CONFIG_INVALID', 'diffType must be one of the diff-type vocabulary', { field: 'diffType' })
  }

  const batchSheet = await findMvpSheet(api, prov, stagingProjectId, BATCH_OBJECT_ID)
  const lineSheet = await findMvpSheet(api, prov, stagingProjectId, LINE_OBJECT_ID)

  if (!batchSheet && !lineSheet) {
    if (requestedBase) {
      throw new StockPreparationTargetProvisioningError(404, 'SNAPSHOT_DIFF_BASE_NOT_FOUND', 'base snapshot batch was not found', { field: 'baseSnapshotBatchId' })
    }
    return { snapshotBatchId: currentSnapshotBatchId, baseSnapshotBatchId: null, rowCount: 0, heldRowCount: 0, rows: [] }
  }

  const { baseSnapshotBatchId, currentLines, previousLines } = await readDiffPair({
    api, prov, stagingProjectId, batchSheet, lineSheet, currentSnapshotBatchId, businessProjectId, requestedBase,
  })

  const plan = planBomSnapshotDiffForReview({
    previousSnapshotBatchId: baseSnapshotBatchId || NO_PREDECESSOR_SENTINEL,
    currentSnapshotBatchId,
    previousLines,
    currentLines,
  }, { compareSpecs })

  const heldRowCount = plan.diffs.filter((diff) => diff.reviewStatus === REVIEW_STATUSES.HELD).length
  let rows = plan.diffs
  if (reviewStatusFilter) rows = rows.filter((diff) => diff.reviewStatus === reviewStatusFilter)
  if (diffTypeFilter) rows = rows.filter((diff) => diff.diffType === diffTypeFilter)
  if (rows.length > MAX_DIFF_ROWS) {
    throw new StockPreparationTargetProvisioningError(422, 'SNAPSHOT_READS_ROWS_TOO_LARGE', 'snapshot diff row read exceeded the row bound', { maxRows: MAX_DIFF_ROWS })
  }

  return {
    snapshotBatchId: currentSnapshotBatchId,
    baseSnapshotBatchId,
    rowCount: rows.length,
    heldRowCount,
    rows: rows.map(projectDiffRow),
  }
}

// Server only. The caller supplies the verified, locked registration and the complete
// server expansion, never fields from a dispatch request. No demand ownership is inferred.
async function readSelectedDispatchSnapshotSource({
  recordsApi, provisioning, permission, targetProjectId, businessProjectId, scope,
  snapshotBatchId, snapshotVersion, snapshotLineId, idempotencyKey, expansionResult,
} = {}) {
  assertAdminPermission(permission)
  const refuse = code => ({ ok: false, code })
  const text = value => typeof value === 'string' && value.length > 0 && value.trim() === value
  const version = parseStrictVersion(snapshotVersion)
  if (!isPlainObject(scope) || ![scope.tenantId, scope.projectNo, scope.registrationId, scope.sheetId,
    businessProjectId, snapshotBatchId, snapshotLineId, idempotencyKey].every(text)
    || targetProjectId !== `${scope.tenantId}:integration-core` || !version) return refuse('SCOPE_MISMATCH')
  const api = ensureReadOnlyRecordsApi(recordsApi)
  const prov = ensureProvisioningApi(provisioning)
  const read = async (objectId, filters) => {
    const sheet = await findMvpSheet(api, prov, targetProjectId, objectId)
    return sheet ? (await queryAllRecords(sheet, filters)).map(recordData) : []
  }
  const projects = await read(templateByRole('project').objectId, { projectId: businessProjectId })
  const project = projects[0]
  if (projects.length !== 1 || project.projectId !== businessProjectId || project.sourceProjectNo !== scope.projectNo
    || project.projectStatus !== 'active' || !text(project.sourceSystem)) return refuse('SCOPE_MISMATCH')
  const batches = await read(BATCH_OBJECT_ID, { snapshotBatchId })
  const batch = batches[0]
  if (batches.length !== 1 || batch.snapshotBatchId !== snapshotBatchId || batch.projectId !== businessProjectId
    || batch.sourceSystem !== project.sourceSystem || parseStrictVersion(batch.snapshotVersion) !== version
    || !text(batch.syncRunId)) return refuse('SOURCE_BATCH_MISMATCH')
  const runs = await read(RUN_OBJECT_ID, { runId: batch.syncRunId })
  const lines = await read(LINE_OBJECT_ID, { snapshotBatchId })
  return bindArchivedSource({ scope, batch, version, runs, lines, snapshotLineId, idempotencyKey, expansionResult })
}

// The historical reader pins the named physical archive batch, not its current predecessor
// or an operational refresh token. This internal result is used only by the audited history route.
async function readDispatchHistoryBatch({
  recordsApi, provisioning, tenantId, targetProjectId, businessProjectId, snapshotBatchId, permission,
} = {}) {
  assertAdminPermission(permission)
  if (!optionalString(tenantId) || targetProjectId !== `${tenantId}:integration-core`
    || !optionalString(snapshotBatchId)) return null
  const api = ensureReadOnlyRecordsApi(recordsApi)
  const prov = ensureProvisioningApi(provisioning)
  const read = async (objectId, filters) => {
    const sheet = await findMvpSheet(api, prov, targetProjectId, objectId)
    return sheet ? (await queryAllRecords(sheet, filters)).map(recordData) : []
  }
  const batches = await read(BATCH_OBJECT_ID, { snapshotBatchId })
  const batch = batches[0]
  const snapshotVersion = parseStrictVersion(batch?.snapshotVersion)
  if (batches.length !== 1 || batch.snapshotBatchId !== snapshotBatchId || !snapshotVersion
    || !optionalString(batch.projectId) || !optionalString(batch.syncRunId)
    || (businessProjectId !== undefined && businessProjectId !== batch.projectId)
    || !['draft', 'active', 'superseded'].includes(batch.snapshotStatus)) return null
  const projects = await read(templateByRole('project').objectId, { projectId: batch.projectId })
  const project = projects[0]
  if (projects.length !== 1 || project.projectId !== batch.projectId || !optionalString(project.sourceProjectNo)
    || !optionalString(project.sourceSystem) || project.sourceSystem !== batch.sourceSystem) return null
  const runs = await read(RUN_OBJECT_ID, { runId: batch.syncRunId })
  const run = runs[0]
  // A source-quality warning can make a run partial even when all its archive rows were received.
  // Physical archive completeness and each dispatched line are verified separately.
  if (runs.length !== 1 || run.runId !== batch.syncRunId || run.runType !== 'plm_sync'
    || !['succeeded', 'partial'].includes(run.status)) return null
  const rows = await read(LINE_OBJECT_ID, { snapshotBatchId })
  let result
  try { result = JSON.parse(run.resultShape) } catch { return null }
  if (!rows.length || result?.snapshotLines !== rows.length) return null
  const lines = new Map()
  for (const row of rows) {
    if (row.snapshotBatchId !== snapshotBatchId || !optionalString(row.snapshotLineId)
      || lines.has(row.snapshotLineId)) return null
    lines.set(row.snapshotLineId, row)
  }
  return { projectNo: project.sourceProjectNo, projectId: batch.projectId, snapshotBatchId, snapshotVersion, lines }
}

// Compare consecutive physical versions only. The project may contain batches that belong to
// an older registration, so the caller must prove BOTH receipts before projecting either side.
// Missing evidence is distinct from a proven version-one baseline.
// A refusal carries a reason code and which side it concerns, never an id or a stored value.
async function readSnapshotChangeComparison(archive, batch) {
  assertAdminPermission(archive.permission)
  const refuse = (reason, target) => ({ refusal: { reason, ...(target ? { target } : {}) } })
  if (!optionalString(archive.tenantId) || archive.targetProjectId !== `${archive.tenantId}:integration-core`
    || archive.snapshotBatchId !== batch.snapshotBatchId) return refuse('archive_unavailable')
  const sheet = await findMvpSheet(ensureReadOnlyRecordsApi(archive.recordsApi),
    ensureProvisioningApi(archive.provisioning), archive.targetProjectId, BATCH_OBJECT_ID)
  if (!sheet) return refuse('archive_unavailable')
  const rows = await queryAllRecords(sheet, { projectId: batch.projectId })
  let current
  let previous
  for (const record of rows) {
    const row = recordData(record)
    const version = parseStrictVersion(row.snapshotVersion)
    if (!version || row.projectId !== batch.projectId) return refuse('version_unclear')
    if (version === batch.snapshotVersion) {
      if (current || row.snapshotBatchId !== batch.snapshotBatchId) return refuse('ambiguous', 'current')
      current = row
    } else if (version === batch.snapshotVersion - 1) {
      if (previous) return refuse('ambiguous', 'base')
      if (!optionalString(row.snapshotBatchId)) return refuse('incomplete', 'base')
      previous = row
    }
  }
  if (!current) return refuse('incomplete', 'current')
  if (batch.snapshotVersion === 1) return { base: null }
  if (!previous) return refuse('base_missing', 'base')
  if (previous.syncRunId === current.syncRunId) return refuse('ambiguous', 'base')
  const base = await readDispatchHistoryBatch({
    ...archive, businessProjectId: batch.projectId, snapshotBatchId: previous.snapshotBatchId,
  })
  return base && base.projectNo === batch.projectNo && base.snapshotVersion === batch.snapshotVersion - 1
    ? { base } : refuse('incomplete', 'base')
}

async function readSnapshotChangeBase(archive, batch) {
  const comparison = await readSnapshotChangeComparison(archive, batch)
  return comparison.refusal ? null : comparison
}

const BUSINESS_SNAPSHOT_PAGE_SIZE = 100

// This business projection is only for the registered, audited snapshot reader.
// Keep the underlying archive identities, metadata and source paths private.
function projectReceivedSnapshot(batch, pageIndex = 0) {
  if (!(batch?.lines instanceof Map) || !Number.isSafeInteger(pageIndex) || pageIndex < 0) return null
  const pageSize = BUSINESS_SNAPSHOT_PAGE_SIZE
  const receivedCount = batch.lines.size
  const count = Math.max(1, Math.ceil(receivedCount / pageSize))
  if (pageIndex >= count) return null
  const start = pageIndex * pageSize
  const storedText = value => typeof value === 'string' ? value : null
  const rows = [...batch.lines.values()].sort((a, b) =>
    (storedText(a.childDrawingNo) ?? '').localeCompare(storedText(b.childDrawingNo) ?? '') || a.snapshotLineId.localeCompare(b.snapshotLineId))
    .slice(start, start + pageSize).map(line => ({
      snapshotLineId: line.snapshotLineId,
      componentCode: storedText(line.childDrawingNo),
      componentName: storedText(line.childName),
      sourceVersion: storedText(line.childVersion),
      specification: storedText(line.spec),
      designUnit: storedText(line.designUnit),
      receivedQuantity: toNumber(line.totalQuantity),
    }))
  return {
    snapshotBatchId: batch.snapshotBatchId, snapshotVersion: batch.snapshotVersion, receivedCount,
    page: { index: pageIndex, count, next: pageIndex + 1 < count ? pageIndex + 1 : null },
    rows,
  }
}

const SNAPSHOT_CHANGE_DETAIL_KINDS = Object.freeze(['added', 'removed', 'increased', 'decreased', 'specChanged',
  'unitChanged', 'positionChanged', 'parentChanged', 'versionChanged', 'materialChanged', 'nameChanged',
  'perLevelChanged', 'statusChanged', 'contentChanged'])

// What a position key says about a line: its own PLM part, the parts above it, and the declared
// relationship that tells two uses of one part apart. Null when the key is not a PLM part path.
function bomOccurrence(line) {
  let key
  try { key = JSON.parse(line.pathKey) } catch { return null }
  const tokens = pathTokensOf({ path: isPlainObject(key) ? key.path : key })
  if (!tokens) return null
  const relations = isPlainObject(key) && Array.isArray(key.relationshipConfigs) ? key.relationshipConfigs : []
  return {
    part: tokens.at(-1), above: tokens.slice(0, -1), relation: relations.at(-1),
    place: JSON.stringify([tokens, relations]), parentPlace: JSON.stringify([tokens.slice(0, -1), relations.slice(0, -1)]),
  }
}

// Every archived business field, compared line by line. Lines pair at one unique position with the
// same drawing number, then at the same place under a re-issued parent, then as a move of one part.
// Standard parts share a drawing number, so that number alone never makes two lines one part.
// Anything unclear stays a review item that names the material and never says which one moved.
// Position keys and fingerprints are compared here but never projected.
function collectSnapshotChangeDetails(batch, base) {
  const counts = Object.fromEntries(SNAPSHOT_CHANGE_DETAIL_KINDS.map(kind => [kind, 0]))
  const notCompared = {}
  const rows = []
  const seen = new Set()
  const review = new Map()
  const position = line => optionalString(line.pathKey)
  const drawing = line => optionalString(line.childDrawingNo)
  // The drawing number with the archived name, specification and material. Null when nothing backs the number.
  const content = line => {
    const stored = [line.childName, line.spec, line.material].map(optionalString)
    return drawing(line) && stored.some(Boolean) ? JSON.stringify([drawing(line), ...stored]) : null
  }
  const occurrences = new Map()
  const occurrence = line => occurrences.get(line)
  const sides = [base, batch].map(source => {
    const side = { lines: new Map(), codes: new Map(), places: new Set() }
    for (const line of source.lines.values()) {
      const at = position(line)
      if (at) side.lines.set(at, [...(side.lines.get(at) ?? []), line])
      const own = bomOccurrence(line)
      if (!own) continue
      occurrences.set(line, own)
      side.codes.set(own.part, drawing(line))
      side.places.add(own.place)
    }
    return side
  })
  const skip = field => { notCompared[field] = (notCompared[field] ?? 0) + 1 }
  function add(before, after, changes, fields = []) {
    const line = after ?? before
    if (seen.has(line.snapshotLineId)) diffBatchAmbiguous('current', 'ambiguous_lines')
    seen.add(line.snapshotLineId)
    // A whole line has no other side. Its stored content tells it apart from parts with the same number.
    if (!before || !after) {
      fields = [['sourceVersion', 'childVersion'], ['material', 'material'], ['parentCode', 'parentDrawingNo']]
        .map(([field, key]) => ({ field, before: optionalString(before?.[key]), after: optionalString(after?.[key]) }))
        .filter(field => field.before !== null || field.after !== null)
    }
    for (const change of changes) counts[change]++
    rows.push({
      snapshotLineId: line.snapshotLineId, componentCode: drawing(line), componentName: optionalString(line.childName),
      beforeUnit: optionalString(before?.designUnit), afterUnit: optionalString(after?.designUnit),
      beforeQuantity: toNumber(before?.totalQuantity), afterQuantity: toNumber(after?.totalQuantity),
      beforeSpecification: optionalString(before?.spec), afterSpecification: optionalString(after?.spec),
      changes, fields,
    })
  }
  function hold(reason, before, after) {
    const line = [...after, ...before].find(drawing) ?? after[0] ?? before[0]
    const componentCode = drawing(line)
    const componentName = optionalString(line.childName)
    const key = JSON.stringify([reason, componentCode, componentCode ? null : componentName])
    const item = review.get(key) ?? { componentCode, componentName, reason, beforeLines: 0, afterLines: 0 }
    item.beforeLines += before.length
    item.afterLines += after.length
    review.set(key, item)
  }
  function compare(before, after, moved) {
    const changes = new Set()
    const fields = []
    const note = (kind, field, left, right) => {
      changes.add(kind)
      fields.push({ field, before: left, after: right })
    }
    const prior = toNumber(before.totalQuantity)
    const current = toNumber(after.totalQuantity)
    const units = [optionalString(before.designUnit), optionalString(after.designUnit)]
    if (units[0] !== units[1]) changes.add('unitChanged')
    if (prior === null && current === null) skip('quantity')
    else if (prior !== current) {
      if (prior === null || current === null || prior < 0 || current < 0) hold('quantity_unreadable', [before], [after])
      // Amounts in two different units have no direction. The row shows each with its own unit.
      else if (units[0] === units[1]) {
        if (units[0] === null) hold('unit_missing', [before], [after])
        else changes.add(current > prior ? 'increased' : 'decreased')
      }
    }
    // Both receipts prove that every archived line equals what was mapped from PLM at intake, and these
    // columns are older than receipts. An empty one means that PLM gave no value.
    for (const [kind, field, key, read] of [['versionChanged', 'sourceVersion', 'childVersion', optionalString],
      ['parentChanged', 'parentCode', 'parentDrawingNo', optionalString], ['parentChanged', 'parentVersion', 'parentVersion', optionalString],
      ['specChanged', 'specification', 'spec', optionalString],
      ['nameChanged', 'componentName', 'childName', optionalString], ['materialChanged', 'material', 'material', optionalString],
      ['parentChanged', 'parentName', 'parentName', optionalString], ['positionChanged', 'bomLevel', 'bomLevel', toNumber],
      ['perLevelChanged', 'perLevelQuantity', 'designQty', toNumber], ['statusChanged', 'lineStatus', 'lineStatus', optionalString]]) {
      const [left, right] = [read(before[key]), read(after[key])]
      if (left === right) continue
      if (field === 'specification') changes.add(kind)
      // With no separate per-level quantity this column repeats the total already compared above.
      else if (field !== 'perLevelQuantity' || left !== prior || right !== current) {
        note(moved && kind === 'parentChanged' ? 'positionChanged' : kind, field, left, right)
      }
    }
    const [own, next] = [occurrence(before), occurrence(after)]
    // The row of a moved or re-issued parent covers the lines below it. A line that left a parent
    // which is still in the other batch moved by itself, even between two parents with one number.
    if (moved || (own && next && own.parentPlace !== next.parentPlace
      && (sides[1].places.has(own.parentPlace) || sides[0].places.has(next.parentPlace)))) changes.add('positionChanged')
    // Only the fact that the source content differs is known here, not which part of it. A named
    // change that the fingerprint covers explains a different one.
    if (position(before) === position(after)) {
      const marks = [optionalString(before.sourceFingerprint), optionalString(after.sourceFingerprint)]
      if ((marks[0] === null) !== (marks[1] === null)) skip('sourceContent')
      else if (marks[0] !== marks[1] && prior === current
        && !['versionChanged', 'materialChanged', 'positionChanged', 'perLevelChanged'].some(kind => changes.has(kind))) {
        changes.add('contentChanged')
      }
    // The fingerprint covers the path, so at two paths it always differs. Compare the line's own PLM record.
    } else if (own && next && !changes.has('versionChanged') && !changes.has('materialChanged')
      && (own.part !== next.part || (own.parentPlace === next.parentPlace && own.relation && next.relation && own.relation !== next.relation))) {
      changes.add('contentChanged')
    }
    if (changes.size) add(before, after, SNAPSHOT_CHANGE_DETAIL_KINDS.filter(kind => changes.has(kind)), fields)
  }

  let pending = [[], []]
  for (const [side, source] of [base, batch].entries()) {
    for (const line of source.lines.values()) {
      const own = sides[side].lines.get(position(line)) ?? []
      const other = sides[1 - side].lines.get(position(line)) ?? []
      const match = own.length === 1 && other.length === 1 ? other[0] : null
      if (match && drawing(line) === drawing(match)) {
        if (side === 0) compare(line, match, false)
      } else if (match && (!drawing(line) || !drawing(match))) {
        if (side === 0) hold('code_missing', [line], [match])
      } else pending[side].push(line)
    }
  }
  const repeated = (line, side) => (sides[side].lines.get(position(line)) ?? []).length > 1
  const unplaced = new Set(pending.flat().filter(line => !position(line)).map(drawing))
  // Pair the lines whose key occurs exactly once on each side. Every pending line counts.
  function pair(keyOf, moved) {
    const groups = new Map()
    for (const [side, lines] of pending.entries()) {
      for (const line of lines) {
        const parts = keyOf(line, occurrence(line), side)
        if (parts.some(part => part === null || part === undefined)) continue
        const key = JSON.stringify([drawing(line), ...parts])
        const group = groups.get(key) ?? [[], []]
        group[side].push(line)
        groups.set(key, group)
      }
    }
    const paired = new Set()
    for (const [before, after] of groups.values()) {
      if (before.length !== 1 || after.length !== 1 || unplaced.has(drawing(before[0]))
        || repeated(before[0], 0) || repeated(after[0], 1)) continue
      compare(before[0], after[0], moved)
      paired.add(before[0]).add(after[0])
    }
    pending = pending.map(lines => lines.filter(line => !paired.has(line)))
  }
  // A re-issued parent changes the PLM path of every line below it although nothing moved. The
  // drawing numbers above a line say so exactly, then its parent drawing number and level.
  const chain = (own, side) => {
    const codes = own?.above.map(part => sides[side].codes.get(part) ?? null)
    return codes && !codes.includes(null) ? codes : null
  }
  const seat = line => {
    const [parent, level] = [optionalString(line.parentDrawingNo), toNumber(line.bomLevel)]
    return level !== null && (parent || level === 0) ? [parent, level] : null
  }
  for (const place of [(line, own, side) => chain(own, side), seat]) {
    pair((line, own, side) => [own?.part, place(line, own, side)], false)
    pair((line, own, side) => [content(line), place(line, own, side)], false)
  }
  pair((line, own) => [drawing(line), own?.part], true)

  // Split the lines of one drawing number into parts that are provably different: another PLM part
  // with another name, specification or material. Without that evidence they stay together.
  function splitParts(group) {
    if (group.flat().some(line => !occurrence(line) || !content(line))) return [group]
    const parts = new Map()
    for (const [side, lines] of group.entries()) {
      for (const line of lines) {
        const keys = ['part ' + occurrence(line).part, 'content ' + content(line)]
        const [target = { keys: [], lines: [[], []] }, linked] = new Set(keys.map(key => parts.get(key)).filter(Boolean))
        target.lines[side].push(line)
        if (linked) target.lines = target.lines.map((own, i) => own.concat(linked.lines[i]))
        for (const key of [...keys, ...(linked?.keys ?? [])]) {
          if (parts.get(key) === target) continue
          parts.set(key, target)
          target.keys.push(key)
        }
      }
    }
    return [...new Set(parts.values())].map(part => part.lines)
  }
  const unresolved = new Map()
  for (const [side, lines] of pending.entries()) {
    for (const line of lines) {
      const code = drawing(line)
      if (!code) {
        hold('code_missing', side === 0 ? [line] : [], side === 1 ? [line] : [])
        continue
      }
      const group = unresolved.get(code) ?? [[], []]
      group[side].push(line)
      unresolved.set(code, group)
    }
  }
  for (const [before, after] of [...unresolved.values()].flatMap(splitParts)) {
    if (before.length && after.length) {
      const single = before.length === 1 && after.length === 1
      const reason = [...before, ...after].some(line => !position(line)) ? 'position_missing'
        : before.some(line => repeated(line, 0)) || after.some(line => repeated(line, 1)) ? 'position_duplicate'
          : !single ? 'position_ambiguous' : content(before[0]) && content(before[0]) === content(after[0]) ? null : 'part_unclear'
      if (reason) hold(reason, before, after)
      else compare(before[0], after[0], true)
      continue
    }
    for (const [side, lines] of [before, after].entries()) {
      for (const line of lines) {
        const held = !position(line) ? 'position_missing'
          : repeated(line, side) || repeated(line, 1 - side) ? 'position_duplicate' : null
        if (held) hold(held, side === 0 ? [line] : [], side === 1 ? [line] : [])
        else if (side === 0) add(line, null, ['removed'])
        else add(null, line, ['added'])
      }
    }
  }
  return { counts, notCompared, rows, reviewItems: [...review.values()] }
}

function projectSnapshotChangeDetails(batch, base, pageIndex) {
  const { counts, notCompared, rows, reviewItems } = collectSnapshotChangeDetails(base ? batch : { lines: new Map() }, base ?? { lines: new Map() })
  const byCode = (a, b) => (a.componentCode ?? '').localeCompare(b.componentCode ?? '')
  rows.sort((a, b) => byCode(a, b) || a.snapshotLineId.localeCompare(b.snapshotLineId))
  reviewItems.sort((a, b) => byCode(a, b) || a.reason.localeCompare(b.reason)
    || (a.componentName ?? '').localeCompare(b.componentName ?? ''))
  const count = Math.max(1, Math.ceil(Math.max(rows.length, reviewItems.length) / BUSINESS_SNAPSHOT_PAGE_SIZE))
  const start = pageIndex * BUSINESS_SNAPSHOT_PAGE_SIZE
  return {
    counts, reviewCount: reviewItems.length, notCompared,
    page: { index: pageIndex, count, next: pageIndex + 1 < count ? pageIndex + 1 : null },
    rows: rows.slice(start, start + BUSINESS_SNAPSHOT_PAGE_SIZE),
    reviewItems: reviewItems.slice(start, start + BUSINESS_SNAPSHOT_PAGE_SIZE),
  }
}

// Quantities are the archived rollups, never a dispatch recommendation or a sent amount.
// Reuse the review planner for occurrence matching and its two-sided specification evidence.
// `counts`, `reviewCount`, `page` and `rows` keep the shape and meaning a page one version older
// validates strictly. Everything newer is in `details`, which such a page ignores.
function projectSnapshotChanges(batch, base, pageIndex = 0) {
  if (!Number.isSafeInteger(pageIndex) || pageIndex < 0) return null
  if (base ? base.snapshotVersion !== batch.snapshotVersion - 1 || base.projectId !== batch.projectId
    || base.projectNo !== batch.projectNo : batch.snapshotVersion !== 1) diffBatchIncomplete('base')
  const counts = { added: 0, removed: 0, increased: 0, decreased: 0, specChanged: 0 }
  let reviewCount = 0
  const rows = []
  const seen = new Set()
  const knownText = value => typeof value === 'string' && value.trim().length > 0
  function add(before, after, changes) {
    const line = after ?? before
    if (seen.has(line.snapshotLineId)) diffBatchAmbiguous('current', 'ambiguous_lines')
    seen.add(line.snapshotLineId)
    for (const change of changes) counts[change]++
    rows.push({
      snapshotLineId: line.snapshotLineId, componentCode: optionalString(line.childDrawingNo),
      componentName: optionalString(line.childName), designUnit: optionalString(line.designUnit),
      beforeQuantity: toNumber(before?.totalQuantity), afterQuantity: toNumber(after?.totalQuantity),
      beforeSpecification: optionalString(before?.spec), afterSpecification: optionalString(after?.spec),
      changes,
    })
  }
  if (base) {
    const positions = new Map()
    const unmatchedDrawings = new Map()
    for (const [target, source] of [['base', base], ['current', batch]]) {
      const paths = new Map()
      positions.set(source, paths)
      for (const line of source.lines.values()) {
        // A synthetic incomplete-child marker cannot prove that a component was added or removed.
        if (line.missingChildBom === true || line.lineStatus === 'incomplete'
          || !knownText(line.snapshotLineId) || line.snapshotLineId.trim() !== line.snapshotLineId) diffBatchIncomplete(target, 'incomplete_lines')
        const path = optionalString(line.pathKey)
        paths.set(path, (paths.get(path) ?? 0) + 1)
      }
    }
    // An already matched occurrence of a repeated drawing does not make a new position
    // ambiguous. Only unresolved occurrences on the opposite side can be possible moves.
    for (const source of [base, batch]) {
      const codes = new Set()
      unmatchedDrawings.set(source, codes)
      for (const line of source.lines.values()) {
        const path = optionalString(line.pathKey)
        if (!path || positions.get(base).get(path) !== 1 || positions.get(batch).get(path) !== 1) {
          codes.add(optionalString(line.childDrawingNo))
        }
      }
    }
    const plan = planBomSnapshotDiffForReview({
      previousSnapshotBatchId: base.snapshotBatchId, currentSnapshotBatchId: batch.snapshotBatchId,
      previousLines: [...base.lines.values()], currentLines: [...batch.lines.values()],
    })
    for (const diff of plan.diffs) {
      // A held path group does not identify a line. A drawing alone cannot establish
      // which occurrence moved between positions or relationship keys.
      const before = base.lines.get(diff.previousSnapshotLineId)
      const after = batch.lines.get(diff.currentSnapshotLineId)
      if ((diff.previousSnapshotLineId && !before) || (diff.currentSnapshotLineId && !after)) diffBatchIncomplete('current')
      if (diff.diffType === DIFF_TYPES.HELD || (before && !knownText(before.childDrawingNo))
        || (after && !knownText(after.childDrawingNo))) {
        reviewCount++
        continue
      }
      if (!before || !after) {
        // A duplicate on the other side can leave a lone apparent addition/removal.
        // Do not count it as a proven change or pair it by drawing number.
        const other = before ? batch : base
        const line = before ?? after
        if (positions.get(other).has(optionalString(line.pathKey)) || unmatchedDrawings.get(other).has(optionalString(line.childDrawingNo))) {
          reviewCount++
          continue
        }
        add(before, after, [before ? 'removed' : 'added'])
        continue
      }
      if (before.pathKey !== after.pathKey) {
        reviewCount++
        continue
      }
      if (before.childDrawingNo !== after.childDrawingNo) {
        add(before, null, ['removed'])
        add(null, after, ['added'])
        continue
      }
      const changes = []
      const prior = toNumber(before.totalQuantity)
      const current = toNumber(after.totalQuantity)
      if (before.designUnit !== after.designUnit || (prior !== current && (!knownText(after.designUnit)
        || prior === null || current === null || prior < 0 || current < 0))) {
        reviewCount++
        continue
      }
      if (prior !== current) changes.push(current > prior ? 'increased' : 'decreased')
      if (diff.changeTypes.includes(CHANGE_TYPES.SPEC_CHANGED)) changes.push('specChanged')
      if (changes.length) add(before, after, changes)
    }
  }
  const count = Math.max(1, Math.ceil(rows.length / BUSINESS_SNAPSHOT_PAGE_SIZE))
  const details = projectSnapshotChangeDetails(batch, base, pageIndex)
  if (pageIndex >= Math.max(count, details.page.count)) return null
  rows.sort((a, b) => (a.componentCode ?? '').localeCompare(b.componentCode ?? '')
    || a.snapshotLineId.localeCompare(b.snapshotLineId))
  const start = pageIndex * BUSINESS_SNAPSHOT_PAGE_SIZE
  return {
    snapshotBatchId: batch.snapshotBatchId, snapshotVersion: batch.snapshotVersion,
    baseSnapshotVersion: base?.snapshotVersion ?? null, counts, reviewCount,
    page: { index: pageIndex, count, next: pageIndex + 1 < count ? pageIndex + 1 : null },
    rows: rows.slice(start, start + BUSINESS_SNAPSHOT_PAGE_SIZE),
    details,
  }
}

function projectDispatchHistory(batch, receipts) {
  if (!(batch?.lines instanceof Map) || !Array.isArray(receipts)) return null
  const seen = new Set()
  const rows = []
  for (const receipt of receipts) {
    const { sourceBatchId, sourceVersion, sourceLineId, designUnit, mode, quantity, sourceQuantity, recordId,
      comparisonBasisBatchVersion, modelChange } = receipt
    const line = batch.lines.get(sourceLineId)
    if (!line || seen.has(sourceLineId) || sourceBatchId !== batch.snapshotBatchId || sourceVersion !== batch.snapshotVersion
      || typeof designUnit !== 'string' || !designUnit || line.designUnit !== designUnit
      || line.totalQuantity !== sourceQuantity || !Number.isSafeInteger(quantity) || !Number.isSafeInteger(sourceQuantity)
      || quantity <= 0 || !optionalString(recordId)
      || !['supplement', 'independent'].includes(mode)
      || (comparisonBasisBatchVersion !== undefined && (mode !== 'supplement'
        || !Number.isSafeInteger(comparisonBasisBatchVersion) || comparisonBasisBatchVersion < 1
        || comparisonBasisBatchVersion >= sourceVersion))
      || (modelChange !== undefined && (mode !== 'supplement' || comparisonBasisBatchVersion !== undefined
        || !optionalString(modelChange?.priorModel) || !optionalString(modelChange?.receivedModel)
        || modelChange.priorModel === modelChange.receivedModel || modelChange.receivedModel !== line.spec))
      || (mode === 'supplement' ? quantity >= sourceQuantity : quantity !== sourceQuantity)) return null
    seen.add(sourceLineId)
    rows.push({
      snapshotLineId: sourceLineId,
      componentCode: line.childDrawingNo ?? null,
      designUnit,
      receivedQuantity: sourceQuantity,
      comparisonQuantity: mode === 'supplement' ? sourceQuantity - quantity : null,
      ...(comparisonBasisBatchVersion === undefined ? {} : { comparisonBasisBatchVersion }),
      ...(modelChange ? { modelChange: { priorModel: modelChange.priorModel, receivedModel: modelChange.receivedModel } } : {}),
      dispatchedQuantity: quantity,
      recordId,
      mode,
    })
  }
  return {
    snapshotBatchId: batch.snapshotBatchId,
    snapshotVersion: batch.snapshotVersion,
    dispatchedCount: rows.length,
    rows,
  }
}


function bindArchivedSource({ scope, batch, version, runs, lines, snapshotLineId, idempotencyKey, expansionResult }) {
  const { snapshotBatchId } = batch
  const run = runs[0]
  const bad = { ok: false, code: 'SOURCE_UNVERIFIED' }
  const rows = expansionResult?.rows
  if (runs.length !== 1 || run.runId !== batch.syncRunId || run.runType !== 'plm_sync'
    || !['draft', 'active', 'superseded'].includes(batch.snapshotStatus)
    || expansionResult?.valid !== true || expansionResult.status !== 'expanded' || !Array.isArray(rows)
    || !lines.length || rows.length !== lines.length || expansionResult.summary?.rowsExpanded !== rows.length
    || expansionResult.summary.duplicateSiblingsCollapsed || expansionResult.summary.rowErrorsTruncated
    || !Array.isArray(expansionResult.errors) || expansionResult.errors.length
    || !Array.isArray(expansionResult.rowErrors) || expansionResult.rowErrors.length
    || rows.some(row => !isPlainObject(row) || row.projectNo !== scope.projectNo || row.active !== true
      || 'sourceFingerprint' in row || 'snapshotLineId' in row)) return bad
  const plan = planBomSnapshotSyncRun({ permission: 'admin', projectId: batch.projectId, snapshotBatchId,
    snapshotVersion: version, syncRunId: batch.syncRunId, sourceSystem: batch.sourceSystem, expansionResult })
  if (run.status !== plan.syncRun.status || plan.flags.missingChildBom || plan.flags.incomplete
    || plan.flags.duplicatePathKeys || plan.flags.missingDesignQty) return bad
  let result
  try { result = JSON.parse(run.resultShape) } catch { return bad }
  if (result?.snapshotLines !== lines.length || !isDeepStrictEqual(result.flags, JSON.parse(plan.syncRun.resultShape).flags)) return bad
  const indexed = new Map(lines.map(line => [line.snapshotLineId, line]))
  if (indexed.size !== lines.length || plan.snapshotLines.some(line => !isDeepStrictEqual(indexed.get(line.snapshotLineId), line))) return bad
  const i = plan.snapshotLines.findIndex(line => line.snapshotLineId === snapshotLineId)
  const line = indexed.get(snapshotLineId)
  const row = rows[i]
  if (!row || row.idempotencyKey !== idempotencyKey || rows.filter(r => r.idempotencyKey === idempotencyKey).length !== 1
    || !line.designUnit || !line.childDrawingNo || !line.childVersion || !line.spec || line.lineStatus !== 'active'
    || !Number.isSafeInteger(line.totalQuantity) || line.totalQuantity < 0) return bad
  const units = ['unit', 'designUnit'].filter(key => Object.hasOwn(row, key))
  if (!units.length || units.some(key => row[key] !== line.designUnit)) return bad
  const source = { ...scope, snapshotBatchId, snapshotVersion: version, snapshotLineId, matchCount: 1,
    line, declaredUnit: line.designUnit }
  if (row.sourceRelationship) {
    source.occurrence = indexSelectedDispatchOccurrences({ scope, snapshotBatch: batch, snapshotLines: lines, expansionResult }).get(snapshotLineId)
    if (!source.occurrence) return bad
  } else {
    const tokens = pathTokensOf(row)
    if (!tokens || tokens.length < 2 || new Set(tokens).size !== tokens.length || row.path !== JSON.stringify(tokens)
      || line.pathKey !== row.path || row.depth !== tokens.length - 1 || row.componentSourceId !== tokens.at(-1)
      || row.parentSourceId !== tokens.at(-2) || expectedKeyForTokens(scope.projectNo, tokens) !== idempotencyKey
      || rows.some(r => r.sourceRelationship)) return bad
  }
  return { ok: true, source }
}


module.exports = {
  readSelectedDispatchSnapshotSource,
  readDispatchHistoryBatch,
  readSnapshotChangeBase,
  readSnapshotChangeComparison,
  projectSnapshotChanges,
  projectDispatchHistory,
  projectReceivedSnapshot,
  listSnapshotBatches,
  readNewestSnapshotBatchIdentity,
  getSnapshotDiff,
  listSnapshotDiffRows,
  BATCH_OBJECT_ID,
  LINE_OBJECT_ID,
  RUN_OBJECT_ID,
  EXCEPTION_OBJECT_ID,
  BLOCKING_EXCEPTION_SEVERITY,
  __internals: {
    // Keep the existing id-only test helpers and never expose raw line data through the gate.
    resolveDiffBase: async (_api, batchSheet, options) => (await resolveDiffBaseIdentity(batchSheet, options))?.id ?? null,
    projectDiffRow,
    DIFF_ROW_KEYS,
    MAX_DIFF_ROWS,
    templateByRole,
    assertMvpObjectId,
    ensureReadOnlyRecordsApi,
    ensureProvisioningApi,
    recordData,
    readCell,
    toNumber,
    queryAllRecords,
    batchSummary,
    isBatchIncomplete,
    assertDiffBatchComplete: async (options) => { await readCompleteDiffLines(options) },
    orderBatches,
    changeCountsFromEvidence,
    pickPredecessor: (...args) => pickPredecessorIdentity(...args)?.id ?? null,
    NO_PREDECESSOR_SENTINEL,
    READ_PAGE_LIMIT,
    READ_MAX_PAGES,
  },
}
