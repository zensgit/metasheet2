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

/**
 * An organization id as it is, or nothing when the value is not one. Never trimmed: ids are compared exactly, and
 * JavaScript's `trim` also strips characters (a no-break space) that are part of another organization's id.
 */
export function exactOrgId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}
