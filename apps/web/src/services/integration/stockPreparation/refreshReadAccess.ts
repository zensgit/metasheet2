import { StockPreparationConfirmApiError } from './confirmApi'

export type RefreshReadRefusal = { status: number; code: string }

// Only pass a known, values-free reason to the owning queue. Never forward an error,
// a field name, the server message or any part of the previous response.
const scopeCodes = new Set([
  'OPERATOR_SCOPE_UNAUTHENTICATED', 'OPERATOR_SCOPE_TIER_REQUIRED',
  'OPERATOR_SCOPE_TENANT_REQUIRED', 'OPERATOR_SCOPE_TENANT_CONTRADICTED',
  'OPERATOR_SCOPE_TENANT_MISMATCH', 'OPERATOR_SCOPE_PRINCIPAL_UNKNOWN',
  'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED', 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE',
])

export function refreshReadRefusal(error: unknown): RefreshReadRefusal | null {
  if (!(error instanceof StockPreparationConfirmApiError)) return null
  const { status, code } = error
  if (status !== 401 && status !== 403 && code !== 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE') return null
  return { status, code: scopeCodes.has(code) ? code : status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN' }
}

// Optional history endpoints may forbid that feature alone. Only a lost session
// or a refusal of the common operator scope invalidates unrelated pull controls.
export function sharedScopeRefusal(error: unknown): RefreshReadRefusal | null {
  const refusal = refreshReadRefusal(error)
  return refusal && (refusal.status === 401 || scopeCodes.has(refusal.code)) ? refusal : null
}
