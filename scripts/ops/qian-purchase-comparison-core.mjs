// Offline comparison of two supplied observations. "ok" only means they can be
// compared. Neither the identity of the operator nor the correctness of either
// list can be established from the input.
const maxWindow = 200 // PROCUREMENT_PAGE_SIZE in procurementAssistant.ts
const scopeKeys = ['tenantKey', 'userKey', 'projectKey', 'sheetKey', 'viewKey', 'dataVersion', 'purchaseOptionKey']
const scopeFields = [...scopeKeys, 'windowOffset', 'windowLimit', 'intent']
const observationFields = ['scope', 'candidateKeys', 'resultKeys', 'elapsedMs']
const invalid = code => ({ ok: false, code })

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
}

// Keys are opaque aliases for this comparison. Do not trim, fold case, join by
// display name, or collapse separate positions sharing a drawing number.
function validKey(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)
}

function observation(value) {
  if (!exactFields(value, observationFields)) return invalid('INVALID_OBSERVATION')
  const { scope, candidateKeys, resultKeys, elapsedMs } = value
  if (!exactFields(scope, scopeFields) || !scopeKeys.every(key => validKey(scope[key]))
    || !['unanswered_purchases', 'unfinished_purchases'].includes(scope.intent)) return invalid('INVALID_SCOPE')
  if (!Number.isSafeInteger(scope.windowOffset) || scope.windowOffset < 0
    || !Number.isSafeInteger(scope.windowLimit) || scope.windowLimit < 1 || scope.windowLimit > maxWindow
    || !Number.isSafeInteger(scope.windowOffset + scope.windowLimit)) return invalid('INVALID_WINDOW')
  if (!Number.isSafeInteger(elapsedMs) || elapsedMs <= 0) return invalid('INVALID_ELAPSED_MS')
  if (!Array.isArray(candidateKeys) || candidateKeys.length > scope.windowLimit
    || !Array.isArray(resultKeys) || resultKeys.length > scope.windowLimit) return invalid('INVALID_RECORD_LIST')
  const candidates = new Set(candidateKeys)
  const results = new Set(resultKeys)
  if (candidates.size !== candidateKeys.length) return invalid('DUPLICATE_CANDIDATE_KEY')
  if (results.size !== resultKeys.length) return invalid('DUPLICATE_RESULT_KEY')
  for (const key of candidates) if (!validKey(key)) return invalid('INVALID_RECORD_KEY')
  for (const key of results) {
    if (!validKey(key)) return invalid('INVALID_RECORD_KEY')
    if (!candidates.has(key)) return invalid('RESULT_OUTSIDE_CANDIDATES')
  }
  return { ok: true, scope, candidates, results, elapsedMs }
}

export function comparePurchase(input) {
  if (!exactFields(input, ['version', 'manual', 'qian']) || input.version !== 1) return invalid('INVALID_COMPARISON')
  const manual = observation(input.manual)
  if (!manual.ok) return manual
  const qian = observation(input.qian)
  if (!qian.ok) return qian
  if (scopeFields.some(key => manual.scope[key] !== qian.scope[key])) return invalid('SCOPE_MISMATCH')
  if (manual.candidates.size !== qian.candidates.size
    || [...manual.candidates].some(key => !qian.candidates.has(key))) return invalid('CANDIDATE_SET_MISMATCH')

  let both = 0
  for (const key of manual.results) if (qian.results.has(key)) both++
  return {
    ok: true,
    counts: {
      candidates: manual.candidates.size, manual: manual.results.size, qian: qian.results.size, both,
      manualOnly: manual.results.size - both, qianOnly: qian.results.size - both,
    },
    elapsedMs: { manual: manual.elapsedMs, qian: qian.elapsedMs, manualMinusQian: manual.elapsedMs - qian.elapsedMs },
  }
}
