'use strict'

// ---------------------------------------------------------------------------
// Sheet read check - plugin-integration-core
//
// The host records API reads as the plugin and knows no user. Before a row of an ordinary sheet is read for somebody,
// the host is asked whether that person may read the whole sheet. No host answer, no operator, a refusal and a failed
// check all end in the same error, which says neither which sheet nor why.
// ---------------------------------------------------------------------------

const { AdapterValidationError } = require('./contracts.cjs')

function sheetReadRefusal() {
  const error = new AdapterValidationError('permission denied: reading this sheet needs read access to all of it')
  error.status = 403
  error.code = 'FORBIDDEN'
  return error
}

/** `readable`: the columns the operator may read; `hidden`: the existing columns nobody sees. Throws the one refusal otherwise. */
async function authorizeSheetRead({ context, operatorId, sheetId }) {
  const authority = context && context.services && context.services.multitableSheetReadAuthority
  if (!authority || typeof authority.authorize !== 'function') throw sheetReadRefusal()
  if (typeof operatorId !== 'string' || operatorId.trim() === '') throw sheetReadRefusal()
  let answer = null
  try {
    answer = await authority.authorize({ userId: operatorId, sheetId })
  } catch {
    throw sheetReadRefusal()
  }
  if (!answer || !Array.isArray(answer.readableFieldIds) || !Array.isArray(answer.hiddenFieldIds)) throw sheetReadRefusal()
  return { readable: new Set(answer.readableFieldIds), hidden: new Set(answer.hiddenFieldIds) }
}

module.exports = { authorizeSheetRead, sheetReadRefusal }
