/**
 * Which requests came in on a session token (MO-S1). The session gates mark a request once they have verified it; a
 * session picked up on the way through a public form is marked apart, because the form's own token is what admits that
 * request. API token and embed requests are marked by neither. A symbol key is out of reach of anything a request
 * brings.
 */
import type { Response } from 'express'

const SESSION_JWT = Symbol('sessionJwtRequest')
const PUBLIC_FORM_SESSION = Symbol('publicFormSessionRequest')
const SET_ASIDE = Symbol('setAsideSessionRefusal')

/** What the gate would have answered a session it set aside. */
export type SetAsideSessionRefusal = (res: Response) => void

export function markSessionJwtRequest(req: object): void {
  (req as { [SESSION_JWT]?: true })[SESSION_JWT] = true
}

export function isSessionJwtRequest(req: object): boolean {
  return (req as { [SESSION_JWT]?: true })[SESSION_JWT] === true
}

export function markPublicFormSession(req: object): void {
  (req as { [PUBLIC_FORM_SESSION]?: true })[PUBLIC_FORM_SESSION] = true
}

export function isPublicFormSession(req: object): boolean {
  return (req as { [PUBLIC_FORM_SESSION]?: true })[PUBLIC_FORM_SESSION] === true
}

export function markSessionSetAside(req: object, refuse: SetAsideSessionRefusal): void {
  (req as { [SET_ASIDE]?: SetAsideSessionRefusal })[SET_ASIDE] = refuse
}

export function setAsideSessionRefusal(req: object): SetAsideSessionRefusal | undefined {
  return (req as { [SET_ASIDE]?: SetAsideSessionRefusal })[SET_ASIDE]
}
