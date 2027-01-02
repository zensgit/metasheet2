/**
 * The company timezone for core code: the `timezone` of an organization's OWN default attendance rule.
 *
 * "Not set" means no default rule, an id the platform rejects, or an id that names no place (the
 * built-in `UTC` rule and its aliases). Same meaning as `isAttendanceDefaultRulePlaceholderTimezone` in
 * the web client and as `plugins/plugin-attendance/lib/attendance-company-timezone.cjs`; the three are
 * pinned equal by `tests/unit/attendance-company-timezone.test.ts`. The caller then uses the
 * deployment's business timezone (`resolveMultitableBusinessTimezone`).
 */
import { Logger } from '../core/logger'
import { isValidIanaTimeZone } from '../multitable/automation-timezone'

const logger = new Logger('AttendanceCompanyTimezone')

const PLACELESS_TIMEZONE_IDS = new Set([
  'utc', 'uct', 'gmt', 'gmt0', 'gmt+0', 'gmt-0', 'greenwich', 'universal', 'zulu',
])

export function isCompanyTimezonePlaceholder(value: unknown): boolean {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return !id || PLACELESS_TIMEZONE_IDS.has(id) || id.startsWith('etc/')
}

/** The company timezone a stored default-rule value stands for, or null when it is not set. */
export function resolveCompanyTimezone(storedTimezone: unknown): string | null {
  if (typeof storedTimezone !== 'string' || isCompanyTimezonePlaceholder(storedTimezone)) return null
  const id = storedTimezone.trim()
  return isValidIanaTimeZone(id) ? id : null
}

type Query = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>

/**
 * The company timezones of all organizations that have one, by organization id. An organization that is not
 * in the map has none set; the caller then uses the business timezone. Never throws: a failed read gives an
 * empty map, so the business timezone applies to every organization.
 */
export async function loadCompanyTimezones(query: Query): Promise<Map<string, string>> {
  const zones = new Map<string, string>()
  try {
    // At most one default rule per organization (unique index `idx_attendance_rules_default`).
    const { rows } = await query('SELECT org_id, timezone FROM attendance_rules WHERE is_default = true')
    for (const row of rows as Array<{ org_id: string; timezone: unknown }>) {
      const timeZone = resolveCompanyTimezone(row.timezone)
      if (timeZone) zones.set(row.org_id, timeZone)
    }
  } catch (error) {
    // Values-free: the error class only.
    logger.warn(`Company timezones unavailable (${error instanceof Error ? error.name : 'unknown'}); using the business timezone for every organization`)
    zones.clear()
  }
  return zones
}

/** How long a card update may wait for the zone. After it, the card shows the business timezone. */
export const APPROVAL_COMPANY_TIMEZONE_TIMEOUT_MS = 300

/**
 * The company timezone of the organization an approval belongs to, for a text written AFTER the decision
 * was committed. Never throws and never waits longer than `timeoutMs`; a missing organization, a missing
 * rule, a failed or a slow read all give null. Pass a pool-level query, never the decision's transaction.
 */
export async function loadApprovalCompanyTimezone(
  query: Query,
  approvalInstanceId: string,
  timeoutMs = APPROVAL_COMPANY_TIMEZONE_TIMEOUT_MS,
): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined
  try {
    const { rows } = await Promise.race([
      query(
        `SELECT rule.timezone
           FROM approval_instances approval
           JOIN attendance_rules rule ON rule.org_id = approval.org_id AND rule.is_default = true
          WHERE approval.id = $1
          ORDER BY rule.created_at DESC
          LIMIT 1`,
        [approvalInstanceId],
      ),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Company timezone read timed out')), timeoutMs)
      }),
    ])
    return resolveCompanyTimezone((rows[0] as { timezone?: unknown } | undefined)?.timezone)
  } catch (error) {
    // Values-free: the error class only.
    logger.warn(`Company timezone unavailable for an approval card (${error instanceof Error ? error.name : 'unknown'}); using the business timezone`)
    return null
  } finally {
    clearTimeout(timer)
  }
}
