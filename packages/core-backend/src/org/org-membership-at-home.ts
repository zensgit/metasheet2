/**
 * MO-A3a (ADR v5 appendix X.8 E2), shared by every place that takes a membership as authority for an organization.
 * No imports: the realtime, automation and sign-in modules all read it.
 */

/**
 * A predicate a membership row passes: once `single_home` is enforced it is also in the user's home organization.
 * The database keeps the two in step; this is the cross-check where authority is read, so that a membership restored
 * around the triggers gives nothing. `userColumn` and `orgColumn` name the columns of the row being tested.
 */
export function membershipAtHomeSql(userColumn: string, orgColumn: string): string {
  // One line: callers splice it into statements that are matched and compared as a line.
  return 'NOT EXISTS (SELECT 1 FROM org_isolation_rules home_rule'
    + " WHERE home_rule.rule = 'single_home' AND home_rule.mode = 'enforcing'"
    + ` AND NOT EXISTS (SELECT 1 FROM user_home_org home WHERE home.user_id = ${userColumn} AND home.org_id = ${orgColumn}))`
}

// Only these: JavaScript's `trim` also strips a no-break space and other characters that are part of an organization id.
const PLAIN_PADDING = /^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g

/**
 * The organization id a value names, or nothing: ordinary spaces and line breaks around it are dropped, every other
 * character is kept, since ids are compared exactly. A session is issued only for an id this leaves unchanged, so
 * dropping them from a session's organization can never name another one.
 */
export function namedOrgId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const id = value.replace(PLAIN_PADDING, '')
  return id.length > 0 && id.trim().length > 0 ? id : undefined
}

/** Whether a session may carry this organization id: one with ordinary spaces or line breaks around it may not. */
export function isSessionOrgId(value: unknown): value is string {
  return namedOrgId(value) === value
}
