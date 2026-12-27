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

// Only these: JavaScript's `trim` also strips a no-break space and other characters that are part of an organization id.
const PLAIN_PADDING: ReadonlySet<string> = new Set(['\t', '\n', '\v', '\f', '\r', ' '])

// Cut from the two ends one character at a time, so the time is linear whatever is in between. The value can be a
// request's own (sign-in reads it before the password is checked); an end-anchored pattern retries at every position
// of a long run of spaces in the middle.
function withoutPlainPadding(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && PLAIN_PADDING.has(value[start])) start += 1
  while (end > start && PLAIN_PADDING.has(value[end - 1])) end -= 1
  return value.slice(start, end)
}

/**
 * The organization id a value names, or nothing. Compatibility mode reads it with `trim`, as it always has. In
 * multi-organization mode only ordinary spaces and line breaks are dropped and every other character is kept, since
 * ids are compared exactly and `trim` also strips characters (a no-break space) that are part of another id.
 */
export function namedOrgId(value: unknown, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (typeof value !== 'string') return undefined
  const id = isMultiOrgEnabled(env) ? withoutPlainPadding(value) : value.trim()
  return id.trim().length > 0 ? id : undefined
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

/**
 * An organization id as activation compares it, the source's and the one an administrator names alike: with `trim` in
 * compatibility mode; exactly as written in multi-organization mode, where trimming would write the membership into
 * another organization. Empty when there is none.
 */
export function activationOrgId(value: unknown, env: NodeJS.ProcessEnv = process.env): string {
  if (typeof value !== 'string' || value.trim().length === 0) return ''
  return isMultiOrgEnabled(env) ? value : value.trim()
}
