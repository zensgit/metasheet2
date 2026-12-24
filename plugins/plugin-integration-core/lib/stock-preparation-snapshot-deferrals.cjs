'use strict'

const { isDeepStrictEqual } = require('node:util')
const { holdFingerprint } = require('./stock-preparation-continuation-pairing.cjs')
const { __internals: { rowToHold } } = require('./stock-preparation-continuation-store.cjs')
const { __internals: { decode, matchesDeferredRevision, matchesStandaloneRevision } } = require('./stock-preparation-selected-runtime-source.cjs')
const { sheetWriteScopeKey } = require('./stock-preparation-project-write-lock.cjs')
const { parseStrictVersion } = require('./stock-preparation-sync-run-plan.cjs')

const text = value => typeof value === 'string' && value.length > 0 && value.trim() === value
function validScope(scope) {
  return [scope?.tenantId, scope?.projectNo, scope?.sheetId, scope?.registrationId, scope?.snapshotBatchId].every(text)
    && Number.isSafeInteger(scope.snapshotVersion) && scope.snapshotVersion > 0
}

function receivedPageIds(scope, batch, rows) {
  if (!validScope(scope) || batch?.projectNo !== scope.projectNo || batch.snapshotBatchId !== scope.snapshotBatchId
    || batch.snapshotVersion !== scope.snapshotVersion || !(batch.lines instanceof Map)
    || !Array.isArray(rows) || !rows.length || rows.length > 100) return null
  const ids = new Set(rows.map(row => row?.snapshotLineId))
  return ids.size === rows.length && rows.every(row => batch.lines.has(row?.snapshotLineId)) ? ids : null
}

function archivedSourceForBatch(scope, batch, source, action) {
  if (source?.source_batch_id !== scope.snapshotBatchId || parseStrictVersion(source.source_version) !== scope.snapshotVersion) return null
  const bundle = decode(scope, source, action)
  return bundle && bundle.snapshotBatch.projectId === batch.projectId && bundle.snapshotLines.length === batch.lines.size
    && bundle.snapshotLines.every(item => isDeepStrictEqual(batch.lines.get(item.snapshotLineId), item)) ? bundle : null
}

function matchesArchiveHold(member, hold, verifiedRevision) {
  return !!member && !hold.continuationId
    && (hold.detail?.reason === 'plm_system_refresh' || verifiedRevision === true)
    && holdFingerprint(hold) === hold.fingerprint
    && member.fingerprint === hold.fingerprint && member.key === hold.detail.key && member.recordId === hold.detail.recordId
    && Number.isSafeInteger(member.recordVersion) && member.recordVersion > 0
    && Number.isSafeInteger(hold.detail.recordVersion) && member.recordVersion <= hold.detail.recordVersion
}

// Only this page's verified anchor members are queried. NOW() is the transaction timestamp
// on all three inserts. Never infer a batch from the most recent keep on a long-lived hold.
async function selectSelectedDeferralEvidence(trx, scope) {
  if (!validScope(scope)) return []
  const { tenantId, projectNo, sheetId, registrationId, snapshotBatchId, snapshotVersion, payloadDigest, holdIds } = scope
  if (!text(payloadDigest) || !Array.isArray(holdIds) || !holdIds.length || holdIds.length > 100
    || !holdIds.every(text) || new Set(holdIds).size !== holdIds.length) return []
  const result = await trx.query(`
    WITH evidence AS (
      SELECT h.id, to_jsonb(h) AS held, a.created_at AS deferred_at, r.operation_id, r.source_line_id,
        l.hold_id AS selected_id, l.hold_fingerprint, l.prior_record_id, l.prior_record_version, l.generation_token,
        row_number() OVER (PARTITION BY h.id ORDER BY a.created_at DESC) AS position,
        count(*) OVER (PARTITION BY h.id, a.created_at) AS matches
      FROM integration_stock_prep_selected_source src
      JOIN integration_stock_prep_project_target t ON t.id = src.registration_id AND t.status = 'active'
        AND t.tenant_id = src.tenant_id AND t.project_no = src.project_no AND t.sheet_id = src.sheet_id
      JOIN integration_stock_prep_refresh_state s ON s.id = src.state_id AND s.tenant_id = src.tenant_id
        AND s.project_no = src.project_no AND s.sheet_id = src.sheet_id AND s.write_scope_key = $9
      JOIN integration_stock_prep_selected_source_member m ON m.registration_id = src.registration_id
        AND m.state_id = src.state_id AND m.source_content_digest = src.source_content_digest
        AND m.occurrence_digest = src.occurrence_digest AND m.hold_id = ANY($8::text[])
      JOIN integration_stock_prep_refresh_hold h ON h.id = m.hold_id AND h.tenant_id = s.tenant_id
        AND h.project_no = s.project_no AND h.sheet_id = s.sheet_id AND h.write_scope_key = s.write_scope_key
        AND h.kind = 'content_change' AND h.opened_at >= greatest(t.created_at, t.restored_at)
      JOIN integration_stock_prep_audit a ON a.tenant_id = h.tenant_id AND a.subject_id = h.id
        AND a.action = 'exception_resolve' AND a.mode = 'continuation_hold_kept' AND btrim(a.actor) <> ''
        AND a.detail->>'operation' = 'selected_change_plan_deferred'
        AND a.detail->'registrationId' = to_jsonb(src.registration_id)
        AND a.detail->'snapshotVersion' = to_jsonb(src.source_version)
        AND a.created_at >= src.received_at AND a.created_at <= statement_timestamp()
        AND a.created_at BETWEEN h.opened_at AND coalesce(h.resolved_at, statement_timestamp())
      JOIN integration_stock_prep_selected_append_receipt r ON r.registration_id = src.registration_id
        AND r.tenant_id = src.tenant_id AND r.project_no = src.project_no AND r.sheet_id = src.sheet_id
        AND r.source_batch_id = src.source_batch_id AND r.source_version = src.source_version
        AND r.actor_id = a.actor AND r.committed_at = a.created_at
      JOIN integration_stock_prep_selected_hold_receipt l ON l.registration_id = r.registration_id
        AND l.operation_id = r.operation_id AND l.committed_at = r.committed_at AND l.hold_id <> h.id
        AND l.state_id = src.state_id AND l.source_content_digest = src.source_content_digest
      JOIN integration_stock_prep_selected_source_member chosen ON chosen.registration_id = src.registration_id
        AND chosen.state_id = src.state_id AND chosen.source_content_digest = src.source_content_digest
        AND chosen.occurrence_digest = src.occurrence_digest AND chosen.hold_id = l.hold_id
      JOIN integration_stock_prep_refresh_hold resolved ON resolved.id = chosen.hold_id AND resolved.tenant_id = s.tenant_id
        AND resolved.project_no = s.project_no AND resolved.sheet_id = s.sheet_id AND resolved.write_scope_key = s.write_scope_key
        AND resolved.status = 'resolved' AND resolved.resolution = 'selected_append_applied' AND resolved.resolved_by = a.actor
        AND resolved.fingerprint = l.hold_fingerprint AND resolved.detail->>'recordId' = l.prior_record_id
        AND resolved.detail->'recordVersion' = to_jsonb(l.prior_record_version)
      WHERE src.tenant_id = $1 AND src.project_no = $2 AND src.sheet_id = $3 AND src.registration_id = $4
        AND src.source_batch_id = $5 AND src.source_version = $6 AND src.payload_digest = $7
    )
    SELECT * FROM evidence WHERE position = 1 AND matches = 1 LIMIT 101`,
  [tenantId, projectNo, sheetId, registrationId, snapshotBatchId, snapshotVersion, payloadDigest, holdIds, sheetWriteScopeKey(sheetId)])
  const rows = Array.isArray(result) ? result : result?.rows
  if (!Array.isArray(rows)) throw new Error('Invalid selected deferral history result')
  return rows
}

async function readSelectedSnapshotDeferralsWithin(trx, scope, batch, { action, rows, receipts } = {}) {
  if (typeof trx?.readSelectedDeferralEvidence !== 'function' || typeof trx.selectOne !== 'function'
    || !action || !Array.isArray(receipts) || !receipts.length) return []
  const pageIds = receivedPageIds(scope, batch, rows)
  if (!pageIds) return []
  const operations = new Map(receipts.map(receipt => [receipt.operationId, receipt.sourceLineId]))
  if (operations.size !== receipts.length || receipts.some(receipt => !text(receipt.operationId)
    || receipt.sourceBatchId !== scope.snapshotBatchId || receipt.sourceVersion !== scope.snapshotVersion)) return []

  let anchor, evidence, bundle, members
  const onPage = new Map()
  try {
    const source = await trx.selectOne('integration_stock_prep_selected_source', {
      tenant_id: scope.tenantId, project_no: scope.projectNo, sheet_id: scope.sheetId, registration_id: scope.registrationId,
      source_batch_id: scope.snapshotBatchId, source_version: scope.snapshotVersion,
    })
    bundle = archivedSourceForBatch(scope, batch, source, action)
    if (!bundle) return []
    // Decode verifies the digest, unique keys and hold ids before we use the archived anchor.
    anchor = JSON.parse(source.payload).anchor
    members = new Map(anchor.members.map(member => [member.id, member]))
    for (const member of members.values()) {
      const id = bundle.sourcesByKey.get(member.key).snapshotLineId
      if (pageIds.has(id)) onPage.set(member.id, id)
    }
    if (!onPage.size) return []
    evidence = await trx.readSelectedDeferralEvidence({ ...scope, payloadDigest: source.payload_digest, holdIds: [...onPage.keys()] })
    if (!Array.isArray(evidence)) throw new Error()
  } catch {
    throw Object.assign(new Error('Selected deferral history could not be verified'), {
      status: 503, code: 'STOCK_PREP_SELECTED_DEFERRALS_UNAVAILABLE',
    })
  }

  const byLine = new Map()
  for (const event of evidence) {
    try {
      const hold = rowToHold(event.held)
      const member = members.get(hold.id)
      const selected = members.get(event.selected_id)
      const snapshotLineId = onPage.get(hold.id)
      if (!snapshotLineId || event.id !== hold.id || !selected || selected.id === hold.id
        || operations.get(event.operation_id) !== event.source_line_id || bundle.sourcesByKey.get(selected.key).snapshotLineId !== event.source_line_id
        || event.generation_token !== anchor.generationToken || selected.fingerprint !== event.hold_fingerprint
        || selected.recordId !== event.prior_record_id || !Number.isSafeInteger(selected.recordVersion)
        || selected.recordVersion < 1 || selected.recordVersion > event.prior_record_version
        || !matchesArchiveHold(member, hold, matchesDeferredRevision(hold, bundle.sourcesByKey.get(member.key))) || !event.deferred_at) continue
      if (byLine.has(snapshotLineId)) return []
      byLine.set(snapshotLineId, { snapshotLineId, deferredAt: new Date(event.deferred_at).toISOString() })
    } catch { /* Incomplete historical evidence must not hide the immutable received lines. */ }
  }
  return [...pageIds].filter(id => byLine.has(id)).map(id => byLine.get(id))
}

// A standalone keep has no append receipt. Only its explicitly bound audit is eligible.
// Fetch the large private payload only when such evidence exists for this version.
async function selectStandaloneDeferralEvidence(trx, scope) {
  if (!validScope(scope)) return []
  const { tenantId, projectNo, sheetId, registrationId, snapshotBatchId, snapshotVersion } = scope
  const result = await trx.query(`
    SELECT to_jsonb(src) AS source, keep.events
    FROM integration_stock_prep_selected_source src
    JOIN integration_stock_prep_project_target t ON t.id = src.registration_id AND t.status = 'active'
      AND t.tenant_id = src.tenant_id AND t.project_no = src.project_no AND t.sheet_id = src.sheet_id
    JOIN integration_stock_prep_refresh_state s ON s.id = src.state_id AND s.tenant_id = src.tenant_id
      AND s.project_no = src.project_no AND s.sheet_id = src.sheet_id AND s.write_scope_key = $7
    JOIN LATERAL (
      SELECT jsonb_agg(event) AS events FROM (
        SELECT to_jsonb(h) AS held, max(a.created_at) AS deferred_at
        FROM integration_stock_prep_selected_source_member m
        JOIN integration_stock_prep_refresh_hold h ON h.id = m.hold_id AND h.tenant_id = s.tenant_id
          AND h.project_no = s.project_no AND h.sheet_id = s.sheet_id AND h.write_scope_key = s.write_scope_key
          AND h.kind = 'content_change' AND h.opened_at >= greatest(t.created_at, t.restored_at)
        JOIN integration_stock_prep_audit a ON a.tenant_id = h.tenant_id AND a.subject_id = h.id
          AND a.action = 'exception_resolve' AND a.mode = 'continuation_hold_kept' AND btrim(a.actor) <> ''
          AND a.detail @> '{"operation":"continuation_hold_kept","kind":"content_change"}'::jsonb
          AND a.detail->'registrationId' = to_jsonb(src.registration_id)
          AND a.detail->'snapshotVersion' = to_jsonb(src.source_version)
          AND a.created_at >= src.received_at AND a.created_at <= statement_timestamp()
          AND a.created_at BETWEEN h.opened_at AND coalesce(h.resolved_at, statement_timestamp())
        WHERE m.registration_id = src.registration_id AND m.state_id = src.state_id
          AND m.source_content_digest = src.source_content_digest AND m.occurrence_digest = src.occurrence_digest
        GROUP BY h.id
        ORDER BY h.id
        LIMIT 1000
      ) event
    ) keep ON keep.events IS NOT NULL
    WHERE src.tenant_id = $1 AND src.project_no = $2 AND src.sheet_id = $3 AND src.registration_id = $4
      AND src.source_batch_id = $5 AND src.source_version = $6`,
  [tenantId, projectNo, sheetId, registrationId, snapshotBatchId, snapshotVersion, sheetWriteScopeKey(sheetId)])
  const rows = Array.isArray(result) ? result : result?.rows
  if (!Array.isArray(rows)) throw new Error('Invalid standalone deferral history result')
  return rows
}

async function readStandaloneSnapshotDeferralsWithin(trx, scope, batch, { action, rows } = {}) {
  if (typeof trx?.readStandaloneDeferralEvidence !== 'function' || !action) return []
  const pageIds = receivedPageIds(scope, batch, rows)
  if (!pageIds) return []
  let evidence
  try {
    evidence = await trx.readStandaloneDeferralEvidence(scope)
    if (!Array.isArray(evidence)) throw new Error()
  } catch {
    throw Object.assign(new Error('Standalone deferral history could not be verified'), {
      status: 503, code: 'STOCK_PREP_STANDALONE_DEFERRALS_UNAVAILABLE',
    })
  }
  if (evidence.length !== 1) return []
  try {
    const [{ source, events }] = evidence
    const bundle = archivedSourceForBatch(scope, batch, source, action)
    if (!bundle || !Array.isArray(events) || !events.length || events.length >= 1000) return []
    const { anchor } = JSON.parse(source.payload)
    const members = new Map(anchor.members.map(member => [member.id, member]))
    if (events.length > members.size) return []
    const byLine = new Map()
    for (const event of events) {
      const hold = rowToHold(event?.held)
      const member = members.get(hold?.id)
      if (!hold || !event.deferred_at || !matchesArchiveHold(member, hold, matchesStandaloneRevision(hold, bundle, source, anchor, member))) continue
      const snapshotLineId = bundle.sourcesByKey.get(member.key)?.snapshotLineId
      if (!pageIds.has(snapshotLineId)) continue
      if (byLine.has(snapshotLineId)) return []
      byLine.set(snapshotLineId, { snapshotLineId, deferredAt: new Date(event.deferred_at).toISOString() })
    }
    return [...pageIds].filter(id => byLine.has(id)).map(id => byLine.get(id))
  } catch {
    return []
  }
}

module.exports = { readSelectedSnapshotDeferralsWithin, selectSelectedDeferralEvidence,
  readStandaloneSnapshotDeferralsWithin, selectStandaloneDeferralEvidence }
