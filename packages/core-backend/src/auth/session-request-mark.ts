/**
 * Which requests came in on a session token (MO-S1). The session gates mark a request once they have verified it; the
 * optional public-form authentication does not, and neither do the other ways in (API token, form, embed). A symbol
 * key is out of reach of anything a request brings.
 */
const SESSION_JWT = Symbol('sessionJwtRequest')

export function markSessionJwtRequest(req: object): void {
  (req as { [SESSION_JWT]?: true })[SESSION_JWT] = true
}

export function isSessionJwtRequest(req: object): boolean {
  return (req as { [SESSION_JWT]?: true })[SESSION_JWT] === true
}
