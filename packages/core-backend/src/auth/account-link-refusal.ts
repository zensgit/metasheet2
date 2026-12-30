/**
 * Strict mode: what an administrator may not do to an account that exists. They decide where somebody works; how that
 * person signs in is for the person to confirm. Fixed codes and sentences, without a name in them.
 */
const REFUSALS = {
  /** Also the answer for an account that does not exist: the two are not told apart. */
  LINK_TARGET_NOT_IN_ORG: [422, 'The local user was not found among the members of this organization.'],
  LINK_TARGET_PRIVILEGED: [409, 'The local user holds administrative rights and cannot be linked by an administrator.'],
  LOGIN_IDENTITY_CONFIRMATION_REQUIRED: [409, 'This would give the user a new way to sign in, which they have to confirm themselves; nothing was changed.'],
} as const

export type AccountLinkRefusalCode = keyof typeof REFUSALS

export class AccountLinkRefusedError extends Error {
  readonly status: 409 | 422

  constructor(readonly code: AccountLinkRefusalCode) {
    super(REFUSALS[code][1])
    this.name = 'AccountLinkRefusedError'
    this.status = REFUSALS[code][0]
  }
}
