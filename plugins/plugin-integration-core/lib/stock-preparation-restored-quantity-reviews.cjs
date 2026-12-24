'use strict'

const { isPlainObject } = require('./stock-preparation-common.cjs')
const { createHash } = require('node:crypto')

// Bound both the original-archive replays under the lock and the public list.
const MAX_RESTORED_REVIEWS = 8
const label = (s, max) => typeof s === 'string' && !!s && s.length <= max && s.trim() === s
  && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(s)

function publicRestoredQuantityReviews(items, { allowIndependentReview = false } = {}) {
  if (!Array.isArray(items) || items.length > MAX_RESTORED_REVIEWS) return []
  const ids = new Set()
  const rows = []
  for (const item of items) {
    if (!isPlainObject(item)) return []
    const { snapshotLineId, componentCode, model, receivedQuantity, comparisonQuantity, designUnit } = item
    if (!label(snapshotLineId, 128) || ids.has(snapshotLineId) || !label(componentCode, 256)
      || !label(model, 256) || !label(designUnit, 32) || !Number.isSafeInteger(receivedQuantity)
      || receivedQuantity < 1 || !Number.isSafeInteger(comparisonQuantity) || comparisonQuantity <= receivedQuantity) return []
    ids.add(snapshotLineId)
    const row = { snapshotLineId, componentCode, model, receivedQuantity, comparisonQuantity, designUnit }
    if (Object.hasOwn(item, 'independentDemand')) {
      const separate = item.independentDemand
      if (!allowIndependentReview || items.length !== 1 || !isPlainObject(separate)
        || !Number.isSafeInteger(separate.snapshotVersion) || separate.snapshotVersion <= 1
        || !label(separate.model, 256) || separate.model === model || separate.quantity !== comparisonQuantity) return []
      row.independentDemand = { snapshotVersion: separate.snapshotVersion, model: separate.model, quantity: separate.quantity }
    }
    rows.push(row)
  }
  return rows
}

// Equality only. A repeated computation increments the state version even
// when the BOM and the (empty) hold set did not change. No write reads this.
function restoredQuantityReviewContext({ scope, action, actorId, registrationId, stateId, version, decisionVersion,
  generationToken, sourceContentDigest }) {
  const keys = [scope.tenantId, scope.projectNo, scope.sheetId, registrationId, actorId, action.actionId,
    action.source?.kind, action.source?.externalSystemId, stateId, generationToken]
  if (!keys.every(value => typeof value === 'string' && !!value && value === value.trim())
    || !Number.isSafeInteger(version) || version < 1 || !Number.isSafeInteger(decisionVersion) || decisionVersion < 1
    || typeof sourceContentDigest !== 'string' || !/^[a-f0-9]{32}$/.test(sourceContentDigest)) return null
  return createHash('sha256').update(JSON.stringify([
    'restored-quantity-review/v1', ...keys, version, decisionVersion, sourceContentDigest,
  ])).digest('hex')
}

module.exports = { MAX_RESTORED_REVIEWS, publicRestoredQuantityReviews, restoredQuantityReviewContext }
