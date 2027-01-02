'use strict'

const { isDeepStrictEqual } = require('node:util')
const { isPlainObject } = require('./stock-preparation-common.cjs')
const { parseStrictVersion } = require('./stock-preparation-sync-run-plan.cjs')
const { holdFingerprint, changePlanFingerprintOf, changePlanRecordsFromHolds, plannedContentDigestOf,
  canonicalChangeValue, isOrdinaryProtectedSpecificationChange, isOrdinarySpecificationOnlyChange } = require('./stock-preparation-continuation-pairing.cjs')
const { CHANGE_PLAN_RECORD_CEILING, holdSetFingerprintOf, __internals: { rowToHold, originalReviewOrigin } } = require('./stock-preparation-continuation-store.cjs')
const { assertExecutionIntent, intentKeyDigest, bandDigest } = require('./stock-preparation-execution-intent.cjs')
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE, normalizeStockPreparationTemplate } = require('./stock-preparation-templates.cjs')
const { __internals: { decode } } = require('./stock-preparation-selected-runtime-source.cjs')

const text = value => typeof value === 'string' && value.length > 0 && value.trim() === value
function validScope(scope) {
  return [scope?.tenantId, scope?.projectNo, scope?.sheetId, scope?.registrationId, scope?.snapshotBatchId].every(text)
    && Number.isSafeInteger(scope.snapshotVersion) && scope.snapshotVersion > 0
}

// Both read paths require the original authenticated member and confirmed hold. Never
// use current target values to reconstruct a historical write, or authorize another dispatch.
async function selectSnapshotEvidence(trx, scope, applied) {
  if (!validScope(scope)) return []
  const { tenantId, projectNo, sheetId, registrationId, snapshotBatchId, snapshotVersion } = scope
  const columns = applied ? `
      c.id AS plan_id, c.execution_id, c.status AS plan_status, c.created_at AS plan_created_at,
      c.recovered_from_change_plan_id, c.record_count, c.write_record_count, c.written_content_digest, c.written_at,
      c.reviewed_at, c.reviewed_content_digest, r.subject_id AS review_subject,
      e.id AS run_id, e.refresh_binding, e.lane, e.status AS run_status, e.settlement_subject, e.started_at, e.finished_at,
      e.written, e.attempted_writes, e.closed_mode, e.pre_close_status, e.verified_result, e.verified_at, e.verified_by,
      e.verify_summary, e.verify_lease_run_id, e.verify_fencing_epoch, e.runbook_ref,
      e.plan_digest, e.intent_digest, e.intent_version, e.intent_entry_count,
      journal.intent_chunks` : `c.invalidated_at, reopened.reopened_holds`
  const proof = applied ? `
    JOIN integration_stock_prep_refresh_execution e ON e.id = c.execution_id AND e.tenant_id = c.tenant_id
      AND e.project_no = c.project_no AND e.sheet_id = c.sheet_id AND e.write_scope_key = c.write_scope_key
      AND e.refresh_binding->>'changePlanId' = c.id AND e.status = 'succeeded' AND e.lane = 'small_apply'
      AND e.written = c.record_count AND e.attempted_writes = c.record_count AND e.intent_entry_count = c.record_count AND e.abort_code IS NULL
      AND c.status IN ('written', 'reviewed') AND c.recovered_from_change_plan_id IS NULL
      AND c.invalidated_at IS NULL AND c.invalidated_reason IS NULL AND c.absorbed_change_plan_ids = '[]'::jsonb
      AND c.created_at = c.confirmed_at AND c.confirmed_at <= e.started_at AND e.started_at <= e.finished_at
      AND c.written_at = e.finished_at AND c.written_content_digest = c.planned_content_digest
    JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('chunkIndex', j.chunk_index, 'entryCount', j.entry_count,
        'entries', j.entries, 'fieldsets', j.fieldsets) ORDER BY j.chunk_index) AS intent_chunks
      FROM integration_stock_prep_refresh_execution_intent j
      WHERE j.execution_id = e.id AND j.tenant_id = e.tenant_id AND j.project_no = e.project_no
        AND j.sheet_id = e.sheet_id AND j.write_scope_key = e.write_scope_key
    ) journal ON true
    LEFT JOIN integration_stock_prep_audit r ON r.tenant_id = c.tenant_id AND r.subject_id = c.id
      AND r.mode = 'change_review_completed'` : `
    JOIN integration_stock_prep_audit i ON i.tenant_id = c.tenant_id AND i.subject_id = c.id
      AND i.action = 'exception_resolve' AND i.mode = 'change_plan_invalidated' AND i.actor IS NULL
      AND i.detail @> jsonb_build_object('operation', 'change_plan_invalidated',
        'reason', 'protected_spec_change', 'recordCount', c.record_count)
    JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('originalHoldId', o.id, 'hold', to_jsonb(p),
        'deferredAt', kept.deferred_at) ORDER BY o.id) AS reopened_holds
      FROM integration_stock_prep_refresh_hold o
      JOIN integration_stock_prep_refresh_hold p ON p.tenant_id = o.tenant_id AND p.project_no = o.project_no
        AND p.sheet_id = o.sheet_id AND p.write_scope_key = o.write_scope_key AND p.kind = o.kind
        AND p.id <> o.id AND p.opened_at = c.invalidated_at AND p.fingerprint = o.fingerprint
        AND p.detail->'recordId' = o.detail->'recordId' AND p.detail->'key' = o.detail->'key'
        AND p.detail->'fields' = o.detail->'fields'
        AND i.detail->>'lane' = p.opened_lane AND p.opened_lane IN ('small_preview', 'small_apply')
      LEFT JOIN LATERAL (
        SELECT max(k.created_at) AS deferred_at FROM integration_stock_prep_audit k
        WHERE k.tenant_id = src.tenant_id AND k.subject_id = p.id AND k.action = 'exception_resolve'
          AND k.mode = 'continuation_hold_kept' AND k.detail->>'operation' = 'continuation_hold_kept'
          AND k.detail->>'kind' = 'content_change' AND btrim(k.actor) <> ''
          AND k.created_at BETWEEN p.opened_at AND coalesce(p.resolved_at, statement_timestamp())
      ) kept ON true
      WHERE o.tenant_id = c.tenant_id AND o.project_no = c.project_no AND o.sheet_id = c.sheet_id
        AND o.write_scope_key = c.write_scope_key AND c.hold_ids ? o.id::text
      HAVING count(*) = c.record_count AND count(DISTINCT o.id) = c.record_count
        AND count(DISTINCT p.id) = c.record_count
    ) reopened ON true
  `
  const status = applied ? `
      AND ((c.status = 'written' AND r.subject_id IS NULL AND c.reviewed_at IS NULL AND c.reviewed_by IS NULL
              AND c.reviewed_content_digest IS NULL AND c.review_conclusion IS NULL)
        OR (c.status = 'reviewed' AND c.reviewed_at >= c.written_at AND c.reviewed_content_digest = c.written_content_digest
              AND r.action = 'exception_resolve' AND r.actor = c.reviewed_by AND btrim(r.actor) <> ''
              AND r.detail @> jsonb_build_object('operation', 'change_review_completed', 'recordCount', c.record_count)
              AND r.detail->>'conclusion' = c.review_conclusion))` : `
      AND c.status = 'invalidated' AND c.invalidated_reason = 'protected_spec_change'
      AND c.execution_id IS NULL AND c.written_at IS NULL AND c.recovered_from_change_plan_id IS NULL
      AND c.absorbed_change_plan_ids = '[]'::jsonb
      AND NOT EXISTS (SELECT 1 FROM integration_stock_prep_refresh_execution e
        WHERE e.sheet_id = c.sheet_id AND e.project_no = c.project_no AND e.refresh_binding->>'changePlanId' = c.id)`
  // Aggregate holds and chunks independently. A flat join would replicate the full archive
  // per hold and per chunk, and LIMIT 2 must detect ambiguous plans, not truncate members.
  const membership = `
    FROM integration_stock_prep_selected_source_member m
    LEFT JOIN integration_stock_prep_refresh_hold o ON o.id = m.hold_id AND o.tenant_id = s.tenant_id
      AND o.project_no = s.project_no AND o.sheet_id = s.sheet_id AND o.write_scope_key = s.write_scope_key
      AND o.kind = 'content_change' AND o.status = 'resolved' AND o.resolution = 'change_plan_confirmed'
      AND o.opened_at >= greatest(t.created_at, t.restored_at)
      AND c.confirmed_by = o.resolved_by AND c.confirmed_at = o.resolved_at
    WHERE m.registration_id = src.registration_id AND m.state_id = src.state_id
      AND m.source_content_digest = src.source_content_digest AND m.occurrence_digest = src.occurrence_digest`
  const holds = `
    JOIN LATERAL (
      SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id) AS original_holds
      ${membership}
      HAVING count(*) = c.record_count AND count(o.id) = c.record_count
    ) h ON true`
  const result = await trx.query(`
    SELECT src.*, c.confirmed_at, c.confirmed_by, c.hold_ids, h.original_holds,
      c.record_set, c.plan_fingerprint, c.hold_set_fingerprint, c.planned_content_digest, ${columns}
    FROM integration_stock_prep_selected_source src
    JOIN integration_stock_prep_project_target t ON t.id = src.registration_id AND t.status = 'active'
      AND t.tenant_id = src.tenant_id AND t.project_no = src.project_no AND t.sheet_id = src.sheet_id
    JOIN integration_stock_prep_refresh_state s ON s.id = src.state_id AND s.tenant_id = src.tenant_id
      AND s.project_no = src.project_no AND s.sheet_id = src.sheet_id
    JOIN integration_stock_prep_change_plan c ON c.tenant_id = s.tenant_id AND c.project_no = s.project_no
      AND c.sheet_id = s.sheet_id AND c.write_scope_key = s.write_scope_key AND c.source_content_digest = src.source_content_digest
      AND c.record_count BETWEEN 1 AND ${applied ? CHANGE_PLAN_RECORD_CEILING : 2}
      AND c.write_record_count = c.record_count AND c.continuation_ids = '[]'::jsonb
    ${holds}
    JOIN integration_stock_prep_audit a ON a.tenant_id = c.tenant_id AND a.subject_id = c.id
      AND a.action = 'exception_resolve' AND a.mode = 'change_plan_confirmed' AND a.actor = c.confirmed_by
      AND a.detail @> jsonb_build_object('operation', 'change_plan_confirmed', 'holdCount', c.record_count,
        'recordCount', c.record_count, 'continuationCount', 0)
    ${proof}
    WHERE src.tenant_id = $1 AND src.project_no = $2 AND src.sheet_id = $3 AND src.registration_id = $4
      AND src.source_batch_id = $5 AND src.source_version = $6
      ${status}
    LIMIT 2`, [tenantId, projectNo, sheetId, registrationId, snapshotBatchId, snapshotVersion])
  const rows = Array.isArray(result) ? result : result?.rows
  if (!Array.isArray(rows)) throw new Error('Invalid specification history result')
  return rows
}

function projectApplied(source, rows, action, confirmedAt) {
  const count = rows.length
  if (!text(source.plan_id) || source.refresh_binding?.changePlanId !== source.plan_id
    || !text(source.run_id) || source.execution_id !== source.run_id || source.lane !== 'small_apply'
    || source.record_count !== count || source.write_record_count !== count
    || source.written !== count || source.attempted_writes !== count || source.intent_entry_count !== count) return []
  const plan = { ...source, id: source.plan_id, created_at: source.plan_created_at, status: source.plan_status }
  const run = { ...source, id: source.run_id, status: source.run_status }
  if (originalReviewOrigin(plan, run)?.result !== 'succeeded') return []
  const intent = assertExecutionIntent({ version: source.intent_version, digest: source.intent_digest,
    entryCount: source.intent_entry_count, chunks: source.intent_chunks }, { planDigest: source.plan_digest })
  const entries = new Map()
  let lastIndex = -1
  for (const chunk of intent.chunks) {
    const used = new Set()
    for (const entry of chunk.entries) {
      if (entry.d !== 'u' || entry.i <= lastIndex || entries.has(entry.r)) return []
      lastIndex = entry.i
      used.add(entry.f)
      entries.set(entry.r, { entry, fields: chunk.fieldsets[entry.f] })
    }
    if (used.size !== chunk.fieldsets.length) return []
  }
  const writtenAt = new Date(source.written_at).toISOString()
  let reviewedAt = null
  if (plan.status === 'reviewed') {
    if (source.review_subject !== plan.id || !source.reviewed_at || source.reviewed_content_digest !== source.written_content_digest) return []
    reviewedAt = new Date(source.reviewed_at).toISOString()
    if (reviewedAt < writtenAt) return []
  } else if (plan.status !== 'written' || source.reviewed_at !== null || source.reviewed_content_digest !== null
    || source.review_subject !== null) return []
  const times = { confirmedAt, writtenAt, reviewedAt }
  const template = normalizeStockPreparationTemplate(action.template || STOCK_PREPARATION_MAIN_TABLE_TEMPLATE)
  const byId = new Map(template.fields.map(field => [field.id, field]))
  const result = []
  for (const { original, record, fields, snapshotLineId, declaredUnit } of rows) {
    const { detail } = original
    const intentRow = entries.get(detail.recordId)
    if (!intentRow) return []
    const { entry } = intentRow
    const writtenFields = entry.reviewPre ? [...fields, 'designUnit'] : fields
    if (!isDeepStrictEqual(intentRow.fields, writtenFields)) return []
    if (entry.k !== intentKeyDigest(detail.key) || !Number.isSafeInteger(entry.v) || entry.v < detail.recordVersion
      || record.root !== false || !isDeepStrictEqual(Object.keys(record.fields).sort(), fields)) return []
    // Each update hashes its own ordered field band. One failed cell invalidates the whole plan.
    const prior = {}, patch = {}
    for (const field of fields) {
      const { before, after } = detail.fields[field]
      const cell = record.fields[field]
      const definition = byId.get(field)
      if (!definition || (before !== null && typeof before !== 'string') || !text(after)
        || cell.reviewOnly === true || cell.before !== before || cell.after !== after
        || cell.afterCanonical !== canonicalChangeValue(after, definition)
        || cell.afterCanonical === canonicalChangeValue(before, definition)) return []
      prior[field] = before
      patch[field] = after
    }
    if (entry.reviewPre) patch.designUnit = declaredUnit ?? null
    if (entry.pre === entry.post || (entry.reviewPre ?? entry.pre) !== bandDigest(prior, fields, byId)
      || entry.post !== bandDigest(patch, writtenFields, byId)) return []
    for (const field of fields) result.push(field === 'componentName'
      ? { snapshotLineId, beforeName: prior.componentName, afterName: patch.componentName, ...times }
      : { snapshotLineId, beforeSpecification: prior.componentSpec, afterSpecification: patch.componentSpec, ...times })
  }
  return result
}

function projectEvidence(scope, batch, action, pageIds, source, applied) {
  if (source?.source_batch_id !== scope.snapshotBatchId || parseStrictVersion(source.source_version) !== scope.snapshotVersion) return []
  const holds = source.original_holds
  if (!Array.isArray(holds) || !holds.length || holds.length > (applied ? CHANGE_PLAN_RECORD_CEILING : 2)
    || !Array.isArray(source.record_set) || source.record_set.length !== holds.length) return []
  const originals = holds.map(rowToHold)
  if (originals.some(hold => !hold) || !isDeepStrictEqual(source.hold_ids, originals.map(hold => hold.id).sort())) return []
  const fingerprint = records => changePlanFingerprintOf({ projectNo: scope.projectNo, sourceContentDigest: source.source_content_digest, records })
  if (holdSetFingerprintOf(originals.map(hold => hold.fingerprint)) !== source.hold_set_fingerprint
    || fingerprint(source.record_set) !== source.plan_fingerprint || fingerprint(changePlanRecordsFromHolds(originals)) !== source.plan_fingerprint
    || plannedContentDigestOf(source.record_set) !== source.planned_content_digest) return []

  // Authenticate the entire original archive before selecting any lines on the requested page.
  const bundle = decode(scope, source, action)
  if (!bundle || bundle.snapshotBatch.projectId !== batch.projectId || bundle.snapshotLines.length !== batch.lines.size
    || bundle.snapshotLines.some(item => !isDeepStrictEqual(batch.lines.get(item.snapshotLineId), item))) return []
  const { members } = JSON.parse(source.payload).anchor
  if (members.length !== originals.length) return []
  const byHold = new Map(originals.map(hold => [hold.id, hold]))
  const records = new Map(source.record_set.map(record => [record.recordId, record]))
  if (byHold.size !== members.length || records.size !== members.length) return []
  const confirmedAt = new Date(source.confirmed_at).toISOString()
  const rows = []
  for (const member of members) {
    const original = byHold.get(member.id)
    const detail = original?.detail
    const record = records.get(member.recordId)
    const fields = isPlainObject(detail?.fields) ? Object.keys(detail.fields).sort() : []
    if (!original || original.kind !== 'content_change' || !fields.length || fields.some(field => field !== 'componentSpec' && field !== 'componentName')
      || fields.some(field => !isPlainObject(detail.fields[field]))
      || (applied ? detail.reason !== (fields.includes('componentName') ? 'component_identity_conflict' : 'plm_system_refresh')
        : !(holds.length === 2 ? isOrdinarySpecificationOnlyChange(detail) : isOrdinaryProtectedSpecificationChange(detail))) || original.continuationId
      || original.status !== 'resolved' || original.resolution !== 'change_plan_confirmed' || original.resolvedAt !== confirmedAt
      || original.resolvedBy !== source.confirmed_by
      || holdFingerprint(original) !== original.fingerprint || member.fingerprint !== original.fingerprint
      || !record || record.inContinuation !== null || record.key !== member.key
      || member.recordId !== detail.recordId || member.key !== detail.key || !Number.isSafeInteger(detail.recordVersion)
      || !Number.isSafeInteger(member.recordVersion) || member.recordVersion < 1 || member.recordVersion > detail.recordVersion) return []
    records.delete(member.recordId)
    const line = bundle.sourcesByKey.get(member.key)
    if (!line || fields.some(field => (field === 'componentName' ? line.line.childName : line.line.spec) !== detail.fields[field].after)) return []
    rows.push({ original, record, fields, snapshotLineId: line.snapshotLineId, declaredUnit: line.declaredUnit })
  }
  if (applied) return projectApplied(source, rows, action, confirmedAt).filter(change => pageIds.has(change.snapshotLineId))
  if (!Array.isArray(source.reopened_holds) || source.reopened_holds.length !== rows.length) return []
  const byOriginal = new Map(source.reopened_holds.map(item => [item.originalHoldId, item]))
  if (byOriginal.size !== rows.length) return []
  const invalidatedAt = new Date(source.invalidated_at).toISOString()
  if (confirmedAt > invalidatedAt) return []
  const reopenedIds = new Set()
  const reviews = []
  for (const { original, snapshotLineId } of rows) {
    const entry = byOriginal.get(original.id)
    const reopened = rowToHold(entry?.hold)
    const { detail } = original
    if (!reopened || reopened.continuationId || byHold.has(reopened.id) || reopenedIds.has(reopened.id)
      || reopened.kind !== original.kind || original.fingerprint !== reopened.fingerprint
      || reopened.openedAt !== invalidatedAt || holdFingerprint(reopened) !== original.fingerprint
      || reopened.detail.reason !== detail.reason || !isDeepStrictEqual(reopened.detail.fields, detail.fields)
      || !Number.isSafeInteger(reopened.detail.recordVersion) || reopened.detail.recordVersion < detail.recordVersion) return []
    reopenedIds.add(reopened.id)
    const deferredAt = entry.deferredAt == null ? null : new Date(entry.deferredAt).toISOString()
    if (deferredAt && (deferredAt < invalidatedAt || (reopened.resolvedAt && deferredAt > reopened.resolvedAt))) return []
    if (pageIds.has(snapshotLineId)) reviews.push({ snapshotLineId, confirmedAt, invalidatedAt, deferredAt,
      ...(rows.length === 2 ? { planRecordCount: 2 } : {}),
    })
  }
  return reviews
}

async function readSnapshotEvidence(trx, scope, batch, { action, rows } = {}, applied) {
  const read = applied ? 'readAppliedSnapshotSpecEvidence' : 'readProtectedSnapshotSpecEvidence'
  if (typeof trx?.[read] !== 'function' || !validScope(scope) || !action
    || batch?.projectNo !== scope.projectNo || batch.snapshotBatchId !== scope.snapshotBatchId
    || batch.snapshotVersion !== scope.snapshotVersion || !(batch.lines instanceof Map) || !Array.isArray(rows) || !rows.length) return []
  const pageIds = new Set(rows.map(row => row?.snapshotLineId))
  if (pageIds.size !== rows.length || rows.some(row => !batch.lines.has(row?.snapshotLineId))) return []
  let evidence
  try {
    evidence = await trx[read](scope)
    if (!Array.isArray(evidence)) throw new Error()
  } catch {
    throw Object.assign(new Error('Specification history could not be verified'), {
      status: 503, code: 'STOCK_PREP_PROTECTED_SPEC_HISTORY_UNAVAILABLE',
    })
  }
  if (evidence.length !== 1) return []
  // An incomplete or inconsistent historical receipt cannot invalidate the immutable received lines.
  try { return projectEvidence(scope, batch, action, pageIds, evidence[0], applied) } catch { return [] }
}

async function readAppliedSnapshotChangesWithin(trx, scope, batch, options) {
  const changes = await readSnapshotEvidence(trx, scope, batch, options, true)
  return {
    appliedSpecChanges: changes.filter(change => Object.hasOwn(change, 'afterSpecification')),
    appliedNameChanges: changes.filter(change => Object.hasOwn(change, 'afterName')),
  }
}

module.exports = {
  readProtectedSnapshotSpecReviewsWithin: (trx, scope, batch, options) => readSnapshotEvidence(trx, scope, batch, options, false),
  readAppliedSnapshotChangesWithin,
  readAppliedSnapshotSpecChangesWithin: async (trx, scope, batch, options) =>
    (await readAppliedSnapshotChangesWithin(trx, scope, batch, options)).appliedSpecChanges,
  selectProtectedSnapshotSpecEvidence: (trx, scope) => selectSnapshotEvidence(trx, scope, false),
  selectAppliedSnapshotSpecEvidence: (trx, scope) => selectSnapshotEvidence(trx, scope, true),
}
