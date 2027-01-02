'use strict'

/**
 * The company timezone: the `timezone` of the organization's OWN default attendance rule.
 *
 * "Not set" means no default rule, an id the platform rejects, or an id that names no place (the
 * built-in `UTC` rule and its aliases). It is the same meaning as
 * `isAttendanceDefaultRulePlaceholderTimezone` in the web client and as
 * `packages/core-backend/src/attendance/company-timezone.ts`; the three are pinned equal by
 * `packages/core-backend/tests/unit/attendance-company-timezone.test.ts`. When it is not set, the
 * deployment's business timezone applies.
 *
 * A failed read throws. Callers here decide dates (a submit window, a digest period that is keyed
 * once), so they must not continue in another zone.
 */

const BUSINESS_TIMEZONE_ENV_KEY = 'MULTITABLE_BUSINESS_TIMEZONE'
// The one deployment default, equal to core's DEFAULT_BUSINESS_TIMEZONE.
const DEFAULT_BUSINESS_TIMEZONE = 'Asia/Shanghai'

const PLACELESS_TIMEZONE_IDS = new Set([
  'utc', 'uct', 'gmt', 'gmt0', 'gmt+0', 'gmt-0', 'greenwich', 'universal', 'zulu',
])

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function isCompanyTimezonePlaceholder(value) {
  const id = trimmed(value).toLowerCase()
  return !id || PLACELESS_TIMEZONE_IDS.has(id) || id.startsWith('etc/')
}

// Mirror of core's resolveMultitableBusinessTimezone: trim; unset, blank or rejected → the default.
function resolveBusinessTimezone(isValidTimeZone, env = process.env) {
  const id = trimmed(env[BUSINESS_TIMEZONE_ENV_KEY])
  return id && isValidTimeZone(id) ? id : DEFAULT_BUSINESS_TIMEZONE
}

function resolveCompanyTimezone(storedTimezone, isValidTimeZone, env = process.env) {
  const id = trimmed(storedTimezone)
  return !isCompanyTimezonePlaceholder(id) && isValidTimeZone(id) ? id : resolveBusinessTimezone(isValidTimeZone, env)
}

// Reads this organization's rule only. It never borrows the rule of another organization.
async function loadCompanyTimezone(db, orgId, isValidTimeZone) {
  if (!trimmed(orgId)) throw new TypeError('Company timezone lookup requires an organization')
  const rows = await db.query(
    `SELECT timezone FROM attendance_rules
      WHERE org_id = $1 AND is_default = true
      ORDER BY created_at DESC
      LIMIT 1`,
    [orgId],
  )
  return resolveCompanyTimezone(rows[0]?.timezone, isValidTimeZone)
}

module.exports = {
  BUSINESS_TIMEZONE_ENV_KEY,
  DEFAULT_BUSINESS_TIMEZONE,
  isCompanyTimezonePlaceholder,
  resolveBusinessTimezone,
  resolveCompanyTimezone,
  loadCompanyTimezone,
}
