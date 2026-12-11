'use strict'

// The deployment attests the correspondence to a frozen source. The current in-lease expansion
// and writer supply all target record handles and run stamps. No user request supplies either.
const locusFields = ['projectNo', 'componentSourceId', 'parentSourceId', 'path', 'sourceVersion']
// The writer stores numeric SQL SysVer values in the template's string column.
const locus = row => JSON.stringify(locusFields.map(field =>
  field === 'sourceVersion' && Number.isFinite(row[field]) ? String(row[field]) : row[field]))
const present = value => typeof value === 'string' && value.trim().length > 0

function occurrenceLocus(row, id, config) {
  return JSON.stringify([locus(row), id ?? null, config ?? null])
}

function uniqueIndex(rows, identity) {
  const out = new Map()
  for (const row of rows) {
    const key = identity(row)
    out.set(key, out.has(key) ? null : row)
  }
  return out
}

function bomReviewRules(configured, scope, externalSystemId, sourceContentDigest) {
  if (!configured || !scope || !present(externalSystemId) || !/^[0-9a-f]{32}$/.test(sourceContentDigest)) return []
  let rules
  try { rules = JSON.parse(configured) } catch { return [] }
  if (!Array.isArray(rules)) return []
  const candidates = rules.filter(rule => rule && rule.tenantId === scope.tenantId && rule.projectNo === scope.projectNo
    && rule.sheetId === scope.sheetId && rule.sourceContentDigest === sourceContentDigest && rule.externalSystemId === externalSystemId
    && typeof rule.key === 'string' && /^[0-9a-f]{32}$/.test(rule.key) && !('recordId' in rule) && !('lastPlmRefreshRunId' in rule)
    && !('executionId' in rule) && !('lastPlmRefreshAt' in rule) && !('idempotencyKey' in rule)
    && ((!('sourceLineId' in rule) && !('sourceLineConfig' in rule)) || (present(rule.sourceLineId) && present(rule.sourceLineConfig)))
    && present(rule.viewId) && locusFields.every(field => present(rule[field])))
  const byKey = uniqueIndex(rules.filter(r => r && typeof r.key === 'string'), r => r.key)
  const ruleLocus = rule => occurrenceLocus(rule, rule.sourceLineId, rule.sourceLineConfig)
  const byLocus = uniqueIndex(candidates, ruleLocus)
  return candidates.filter(rule => byKey.get(rule.key) && byLocus.get(ruleLocus(rule)))
}

function bomReviewReceipts({ rules, dryRun, applyResult, recordRef }) {
  if (!rules.length || applyResult.status !== 'succeeded' || !dryRun.refresh?.complete
    || dryRun.expansion.summary?.duplicateSiblingsCollapsed > 0) return undefined
  const expanded = uniqueIndex(dryRun.expansion.rows, row => occurrenceLocus(row, row.sourceRelationship?.id, row.sourceRelationship?.config))
  const uniqueExpandedKeys = uniqueIndex(dryRun.expansion.rows, r => r.idempotencyKey)
  const decisions = uniqueIndex(dryRun.plan.decisions.map((decision, index) => ({ decision, index })), e => e.decision.idempotencyKey)
  const prior = uniqueIndex(dryRun.existingRows, r => r.idempotencyKey)
  const receipts = {}
  for (const rule of rules) {
    const identity = locus(rule)
    const row = expanded.get(occurrenceLocus(rule, rule.sourceLineId, rule.sourceLineConfig))
    if (!row || row.active !== true
      || !present(row.idempotencyKey) || uniqueExpandedKeys.get(row.idempotencyKey) !== row) continue
    if (prior.get(row.idempotencyKey) === null) continue
    const entry = decisions.get(row.idempotencyKey)
    if (!entry) continue
    const { decision, index } = entry
    const result = applyResult.results[index]
    if (result?.index !== index || result.decision !== decision.decision) continue
    if (decision.decision !== 'skip' && result.idempotencyKey !== row.idempotencyKey) continue
    let written
    let recordId
    if (decision.decision === 'skip' && result.status === 'skipped' && decision.conflictSummary?.type === 'unchanged') {
      written = prior.get(row.idempotencyKey)
      recordId = written && recordRef(written)?.id
    } else if (decision.decision === 'add' && (result.status === 'created' || result.status === 'updated')) {
      written = decision.record
      recordId = result.recordId
    } else if (decision.decision === 'update' && result.status === 'updated') {
      const existing = prior.get(row.idempotencyKey)
      if (!existing || recordRef(existing)?.id !== result.recordId) continue
      written = { ...existing, ...decision.patch }
      recordId = result.recordId
    }
    if (!present(recordId) || !written || written.active !== true || locus(written) !== identity
      || (row.sourceRelationship && written.idempotencyKey !== row.idempotencyKey)
      || !present(written.lastPlmRefreshRunId) || !present(written.lastPlmRefreshAt)) continue
    receipts[rule.key] = { recordId, runId: written.lastPlmRefreshRunId, writtenAt: written.lastPlmRefreshAt,
      sourceContentDigest: rule.sourceContentDigest, externalSystemId: rule.externalSystemId,
      ...(row.sourceRelationship ? { sourceLineId: row.sourceRelationship.id, sourceLineConfig: row.sourceRelationship.config,
        idempotencyKey: row.idempotencyKey } : {}) }
  }
  return Object.keys(receipts).length ? receipts : undefined
}
module.exports = { bomReviewRules, bomReviewReceipts }
