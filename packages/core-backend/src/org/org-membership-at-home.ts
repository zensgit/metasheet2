/**
 * MO-A3a (ADR v5 appendix X.8 E2), shared by every place that takes a membership as authority for an organization.
 * Imports only the multi-organization switch (import-free itself): the realtime, automation and sign-in modules all
 * read this one.
 */

import { isMultiOrgEnabled } from './multi-org-mode'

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
 * The organization id a value names, or nothing. Compatibility mode reads it with `trim`, as it always has. In
 * multi-organization mode it is read as written: ids are compared exactly, and an id that differs from another one only
 * in the white space around it would be turned into that one.
 */
export function namedOrgId(value: unknown, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  return isMultiOrgEnabled(env) ? value : value.trim()
}

/**
 * Whether a session may carry this organization id. In multi-organization mode an id with anything around it that
 * JavaScript reads as white space (a no-break space included) is given no session organization: many readers
 * downstream `trim` what a session names, and trimming such an id would name another organization. Without the switch
 * (compatibility mode) every id is issued as before.
 */
export function isSessionOrgId(value: unknown, env: NodeJS.ProcessEnv = process.env): value is string {
  if (typeof value !== 'string' || value.trim().length === 0) return false
  return !isMultiOrgEnabled(env) || value.trim() === value
}

/** The organization id of a stored row, in every mode as it is stored. Empty when there is none. */
export function storedOrgId(value: unknown): string {
  return typeof value === 'string' && value.trim().length > 0 ? value : ''
}

/**
 * The organization id an administrator names for an activation: with `trim` in compatibility mode, as written in
 * multi-organization mode. It only chooses among the organizations of the sources, whose ids are never trimmed: the
 * membership would be written into another organization. Empty when there is none.
 */
export function activationOrgId(value: unknown, env: NodeJS.ProcessEnv = process.env): string {
  if (typeof value !== 'string' || value.trim().length === 0) return ''
  return isMultiOrgEnabled(env) ? value : value.trim()
}
