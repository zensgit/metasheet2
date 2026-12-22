'use strict'

const { isPlainObject } = require('./stock-preparation-common.cjs')
const { reductionRequestDigest, recoveredReduction } = require('./stock-preparation-selected-reduction.cjs')
const { StockPreparationRefreshDecisionError } = require('./stock-preparation-refresh-decisions.cjs')

const positive = value => Number.isSafeInteger(value) && value > 0
const text = value => typeof value === 'string' && !!value && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value)
const operationIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const pageSize = 20
const validQuery = new Set(['tenantId', 'page', 'snapshotBatchId', 'snapshotVersion'])

function invalid() {
  throw new StockPreparationRefreshDecisionError(400, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID',
    'invalid reduction history selector')
}

function unverified() {
  throw new StockPreparationRefreshDecisionError(409, 'STOCK_PREP_REDUCTION_RECEIPT_UNVERIFIED',
    'the reduction receipt could not be verified')
}

function normalizeReductionHistoryQuery(query) {
  if (!isPlainObject(query) || Object.keys(query).some(key => !validQuery.has(key) || !text(query[key]))) invalid()
  const { page = '0', snapshotBatchId, snapshotVersion, tenantId } = query
  if (!/^(0|[1-9][0-9]*)$/.test(page) || !Number.isSafeInteger(Number(page) * pageSize)) invalid()
  if (snapshotBatchId !== undefined || snapshotVersion !== undefined) {
    if (!text(snapshotBatchId) || Buffer.byteLength(snapshotBatchId) > 255
      || !/^[1-9][0-9]*$/.test(snapshotVersion) || !positive(Number(snapshotVersion))) invalid()
  }
  return { page: Number(page), ...(tenantId ? { tenantId } : {}),
    ...(snapshotBatchId ? { snapshotBatchId, snapshotVersion: Number(snapshotVersion) } : {}) }
}

// This selector restores committed records across sessions without storing
// original commands or accepting an actor/registration from the browser.
function normalizeMyReductionRequest(body) {
  if (!isPlainObject(body) || Object.keys(body).some(k => !['tenantId', 'page', 'operationId'].includes(k))
    || !Number.isSafeInteger(body.page) || body.page < 0 || !Number.isSafeInteger(body.page * pageSize)
    || ('tenantId' in body && !text(body.tenantId))
    || ('operationId' in body && (!text(body.operationId) || !operationIdPattern.test(body.operationId) || body.page !== 0))) invalid()
  return { mine: true, page: body.page, ...(body.tenantId ? { tenantId: body.tenantId } : {}),
    ...(body.operationId ? { operationId: body.operationId } : {}) }
}

// No signer, actor, request digest, idempotency key, write binding or private
// proof is a history column. A malformed row invalidates the entire page.
function publicReductionPage(data, scope, input) {
  const { registrationId, projectNo, sheetId } = scope
  const { page: index, snapshotBatchId, snapshotVersion } = input
  const next = data?.page?.next
  if (!Array.isArray(data?.rows) || data.page?.index !== index || data.rows.length > pageSize
    || (next !== null && (next !== index + 1 || data.rows.length !== pageSize))) unverified()
  const seen = new Set()
  const lines = new Set()
  const rows = data.rows.map((item, index) => {
    const previous = data.rows[index - 1]
    if (!isPlainObject(item) || ['tenantId', 'registrationId', 'projectNo', 'sheetId'].some(k => item[k] !== scope[k])
      || (snapshotBatchId && (item.sourceBatchId !== snapshotBatchId || item.sourceVersion !== snapshotVersion))
      || ![item.operationId, item.sourceBatchId, item.sourceLineId, item.designUnit, item.committedAt].every(text)
      || !Number.isFinite(Date.parse(item.committedAt)) || new Date(item.committedAt).toISOString() !== item.committedAt
      || !operationIdPattern.test(item.operationId) || seen.has(item.operationId)
      || (previous && (previous.sourceVersion < item.sourceVersion || (previous.sourceVersion === item.sourceVersion
        && (previous.sourceBatchId !== item.sourceBatchId || previous.operationId >= item.operationId))))
      || ![item.sourceVersion, item.basis, item.requestedReduction, item.sourceQuantity].every(positive)
      || item.basis - item.requestedReduction !== item.sourceQuantity || !Array.isArray(item.allocations)) unverified()
    const line = JSON.stringify([item.sourceBatchId, item.sourceLineId])
    if (lines.has(line)) unverified()
    lines.add(line)
    seen.add(item.operationId)
    let before = 0, removed = 0
    const ids = new Set()
    const allocations = item.allocations.map(row => {
      if (!isPlainObject(row) || !text(row.recordId) || !text(row.componentSpec) || ids.has(row.recordId)
        || ![row.recordVersion, row.afterVersion, row.totalQuantity, row.afterQuantity].every(positive)
        || !Number.isSafeInteger(row.reduceBy) || row.reduceBy < 0 || row.totalQuantity - row.reduceBy !== row.afterQuantity
        || row.afterVersion !== row.recordVersion + (row.reduceBy ? 1 : 0)) unverified()
      ids.add(row.recordId)
      before += row.totalQuantity
      removed += row.reduceBy
      const { recordId, recordVersion, afterVersion, componentSpec: model, totalQuantity: beforeQuantity, reduceBy, afterQuantity } = row
      return { recordId, recordVersion, afterVersion, model, beforeQuantity, reduceBy, afterQuantity }
    })
    if (before !== item.basis || removed !== item.requestedReduction) unverified()
    const { operationId, committedAt, designUnit, requestedReduction } = item
    return { operationId, committedAt, snapshotBatchId: item.sourceBatchId, snapshotVersion: item.sourceVersion,
      snapshotLineId: item.sourceLineId, designUnit, beforeQuantity: before, requestedReduction,
      afterQuantity: item.sourceQuantity, allocations }
  })
  return { registeredTarget: { projectNo, sheetId, registrationId }, page: { index, next }, rows }
}

// Deliberately accepts only read capabilities. No fallback to apply, no lease,
// and no reliance on a still-open hold or a still-cached page read receipt.
async function readReductionWithin(trx, history, ctx, input, recover) {
  const { tenantId, projectNo, sheetId } = ctx.scope
  const scope = { tenantId, projectNo, sheetId, actorId: ctx.actorId, registrationId: ctx.registrationId }
  try {
    if (recover) {
      const requestDigest = reductionRequestDigest(scope, input)
      const receipt = await history.findReductionWithin(trx, { ...scope, operationId: input.operationId, requestDigest })
      if (receipt === null) return null
      return recoveredReduction(receipt, scope, input, requestDigest) ?? unverified()
    }
    const { page, snapshotBatchId, snapshotVersion, mine, operationId } = input
    const selector = mine ? { mine: true, ...(operationId ? { operationId } : {}) }
      : snapshotBatchId ? { snapshotBatchId, snapshotVersion } : {}
    const data = await history.readReductionsWithin(trx, { ...scope, page, ...selector })
    const result = publicReductionPage(data, scope, input)
    if (!mine) return result
    if (!text(scope.actorId) || data.rows.some(row => row.actorId !== scope.actorId)) unverified()
    if (operationId) {
      // A missing receipt might still be in flight. Audit the empty lookup,
      // then refuse outside the transaction without claiming a failed write.
      if (!result.rows.length) return null
      if (result.rows.length !== 1 || result.rows[0].operationId !== operationId || result.page.next !== null) unverified()
    }
    return { view: 'my_reductions', ...result }
  } catch (error) {
    if (error?.code === 'STOCK_PREP_SELECTED_REDUCTION_CONFLICT') unverified()
    throw error
  }
}

module.exports = { normalizeMyReductionRequest, normalizeReductionHistoryQuery, publicReductionPage, readReductionWithin, unverified }
