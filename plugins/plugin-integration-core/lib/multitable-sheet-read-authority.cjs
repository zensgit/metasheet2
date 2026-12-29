'use strict'

const { AdapterValidationError } = require('./contracts.cjs')

function sheetReadRefusal() {
  const error = new AdapterValidationError('Sheet unavailable. Refresh and try again.')
  error.status = 403
  error.code = 'FORBIDDEN'
  return error
}

async function authorizeSheetRead({ context, operatorId, sheetId, requiredFieldIds = [], purpose }) {
  const authority = context && context.services && context.services.multitableSheetReadAuthority
  if (!authority || typeof authority.authorize !== 'function') throw sheetReadRefusal()
  if (typeof operatorId !== 'string' || operatorId.trim() === '') throw sheetReadRefusal()
  let answer = null
  try {
    answer = await authority.authorize({
      userId: operatorId, sheetId,
      ...(purpose ? { purpose } : {}),
    })
  } catch {
    throw sheetReadRefusal()
  }
  if (!answer || !Array.isArray(answer.readableFieldIds) || !Array.isArray(answer.hiddenFieldIds)) throw sheetReadRefusal()
  const readable = new Set(answer.readableFieldIds)
  const hidden = new Set(answer.hiddenFieldIds)
  if (requiredFieldIds.some(field => !readable.has(field) || hidden.has(field))) throw sheetReadRefusal()
  return { readable, hidden }
}

function authorizeTargetLookup(input) {
  return authorizeSheetRead({ ...input, purpose: 'target-lookup' })
}

module.exports = { authorizeSheetRead, authorizeTargetLookup, sheetReadRefusal }
