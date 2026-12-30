/** The refusal of a person, a member group or a role a request names that is not of the organization, or does not exist. */
export const PRINCIPAL_NOT_IN_ORG = 'PRINCIPAL_NOT_IN_ORG'

export class PrincipalNotInOrgError extends Error {
  readonly code = PRINCIPAL_NOT_IN_ORG
  readonly statusCode = 422
  /** The error handlers of plugins read this name. */
  readonly status = this.statusCode
  constructor(named = 'person or member group') {
    super(`A ${named} named here does not belong to this organization`)
    this.name = 'PrincipalNotInOrgError'
  }
}
