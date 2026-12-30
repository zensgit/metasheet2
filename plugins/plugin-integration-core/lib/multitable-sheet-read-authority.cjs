'use strict'

const { AdapterValidationError } = require('./contracts.cjs')

function sheetReadRefusal(message = 'Sheet unavailable. Refresh and try again.') {
  const error = new AdapterValidationError(message)
  error.status = 403
  error.code = 'FORBIDDEN'
  return error
}

function checkColumns({ readable, hidden }, requiredFieldIds) {
  if (requiredFieldIds.some(field => !readable.has(field) || hidden.has(field))) throw sheetReadRefusal()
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
  const columns = { readable: new Set(answer.readableFieldIds), hidden: new Set(answer.hiddenFieldIds) }
  checkColumns(columns, requiredFieldIds)
  return columns
}

function authorizeTargetLookup(input) {
  return authorizeSheetRead({ ...input, purpose: 'target-lookup' })
}

function createTargetLookupCheck(input) {
  let columns
  let checkedAt
  let stopped
  return async function check(requiredFieldIds) {
    if (stopped) throw stopped
    const now = Date.now()
    if (!columns || now < checkedAt || now - checkedAt > 5000) {
      try {
        columns = await authorizeTargetLookup(input)
        checkedAt = Date.now()
      } catch (error) {
        stopped = error
        throw error
      }
    }
    if (requiredFieldIds) checkColumns(columns, requiredFieldIds)
    return columns
  }
}

module.exports = { authorizeSheetRead, authorizeTargetLookup, createTargetLookupCheck, sheetReadRefusal }
