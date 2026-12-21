export const ExitCode = {
  ok: 0,
  internal: 1,
  usage: 2,
  auth: 3,
  forbidden: 4,
  notFound: 5,
  conflict: 6,
  unavailable: 7,
} as const

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode]

const namedExitCodes = {
  INVALID_RESPONSE: ExitCode.internal,
  CREDENTIAL_STORE_UNAVAILABLE: ExitCode.internal,
  INVALID_ARGUMENT: ExitCode.usage,
  PROFILE_REQUIRED: ExitCode.usage,
  INTERACTION_REQUIRED: ExitCode.usage,
  AUTH_REQUIRED: ExitCode.auth,
  PASSWORD_CHANGE_REQUIRED: ExitCode.auth,
  FORBIDDEN: ExitCode.forbidden,
  ORG_REQUIRED: ExitCode.forbidden,
  ORG_MISMATCH: ExitCode.forbidden,
  NOT_FOUND: ExitCode.notFound,
  LEDGER_NOT_READY: ExitCode.conflict,
  LIST_LIMIT_EXCEEDED: ExitCode.conflict,
  BATCH_INCOMPLETE: ExitCode.conflict,
  TIMEOUT: ExitCode.unavailable,
  RATE_LIMITED: ExitCode.unavailable,
  SERVICE_UNAVAILABLE: ExitCode.unavailable,
} as const

export type CliErrorCode = keyof typeof namedExitCodes

export function isCliErrorCode(code: string): code is CliErrorCode {
  return Object.prototype.hasOwnProperty.call(namedExitCodes, code)
}

export function exitCodeForCliError(code: CliErrorCode): ExitCode {
  return namedExitCodes[code]
}

/** Named codes win. HTTP status is only the fallback. */
export function exitCodeForHttp(status: number, code?: string): ExitCode {
  if (code === 'authentication_changed') return ExitCode.auth
  if (code && isCliErrorCode(code)) return exitCodeForCliError(code)
  if (status === 400 || status === 422) return ExitCode.usage
  if (status === 401) return ExitCode.auth
  if (status === 403) return ExitCode.forbidden
  if (status === 404) return ExitCode.notFound
  if (status === 409 || status === 413) return ExitCode.conflict
  if (status === 429 || status >= 500) return ExitCode.unavailable
  return ExitCode.internal
}
