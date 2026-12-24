const STATES = ['base', 'enabled', 'invalid', 'available', 'unsupported', 'unlocked'] as const

export type RecoveryArchiveSheetScopeState = typeof STATES[number]

export function requireRecoveryArchiveSheetScopeState(value: unknown): RecoveryArchiveSheetScopeState {
  const raw = typeof value === 'object' && value !== null ? (value as { state?: unknown }).state : undefined
  const state = STATES.find((candidate) => candidate === raw)
  if (!state) throw new Error('Invalid recovery archive sheet scope response')
  return state
}
