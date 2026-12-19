/**
 * Multi-organization mode (ADR v5 A.2, C.0 shared module, MO-A2b).
 *
 * Two layers decide how the application behaves. The persisted switches in `org_isolation_rules` (MO-A1a, MO-A2a)
 * decide the database rules; this module decides the application's way of working:
 *
 * - STRICT = the environment switch `MULTI_ORG_ENABLED` is exactly `'true'` AND the seal constant
 *   `MULTI_ORG_ISOLATION_BUILD_COMPLETE` is true. The seal stays false until MO-S3 (the way AOI-10 seals attendance),
 *   so strict mode cannot be turned on in production before then. Anything else is COMPATIBILITY mode, which behaves
 *   as today. The switch is registered in the global flag manifest by MO-S1; this slice only builds the decision.
 * - The LATCH is the persisted `multi_org_data` switch. Once it is `latched` (isolation enforced while two or more
 *   organizations exist), a process that is not strict must not serve business data, take realtime work or consume
 *   jobs: it would read and write without an organization predicate. Turning the environment switch off can stop the
 *   service; it can never reopen global reads (B.1 "闩"). The latch is read fail-closed: a database where the
 *   registry exists but the latch row (or the switch table) is missing counts as latched. A read that cannot reach the
 *   database at all is `unreachable`: such a process can read and write nothing, and its next successful read decides
 *   (multi-org-fence.ts re-reads every few seconds).
 *
 * Tests reach strict mode only through `buildCompleteOverride`, which code passes to a router or server factory;
 * production entry points never pass it, and tests/unit/multi-org-mode.guard.test.ts pins that no other production
 * code names it.
 */

/** Flipped by MO-S3 only, once every isolation slice has merged. */
export const MULTI_ORG_ISOLATION_BUILD_COMPLETE = false

/** Passed by code only (router and server factories); never read from a request, the environment or the database. */
export interface MultiOrgModeOptions {
  readonly buildCompleteOverride?: boolean
}

/** STRICT: the switch is exactly 'true' and the build is sealed (or a test factory says so). */
export function isMultiOrgStrict(env: NodeJS.ProcessEnv = process.env, options: MultiOrgModeOptions = {}): boolean {
  const sealed = options.buildCompleteOverride === undefined ? MULTI_ORG_ISOLATION_BUILD_COMPLETE : options.buildCompleteOverride === true
  return env.MULTI_ORG_ENABLED === 'true' && sealed
}

/**
 * The persisted latch as this process reads it.
 * - `not_installed`: the registry does not exist yet (an image that runs before the MO-A2a migration); nothing can be
 *   latched there.
 * - `absent` / `latched`: the row's mode.
 * - `unknown`: the registry exists but the row or the switch table is missing. Treated as latched (fail closed).
 * - `unreachable`: the read failed (no database). Not fenced by itself; the next successful read decides.
 */
export type MultiOrgLatch = 'not_installed' | 'absent' | 'latched' | 'unknown' | 'unreachable'

export type LatchQuery = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>

/** One read, no lock: the latch only ever moves from `absent` to `latched`. */
export async function readMultiOrgLatch(query: LatchQuery): Promise<MultiOrgLatch> {
  try {
    const present = (await query(`SELECT to_regclass('public.orgs') IS NOT NULL AS registry,
      to_regclass('public.org_isolation_rules') IS NOT NULL AS rules`)).rows[0]
    if (present?.registry !== true) return 'not_installed'
    if (present?.rules !== true) return 'unknown'
    const row = (await query(`SELECT mode FROM org_isolation_rules WHERE rule = 'multi_org_data'`)).rows[0]
    if (row?.mode === 'absent') return 'absent'
    if (row?.mode === 'latched') return 'latched'
    return 'unknown'
  } catch {
    return 'unreachable'
  }
}

/** A process that is not strict is fenced once the latch is (or may be) down. */
export function isFencedByLatch(latch: MultiOrgLatch, strict: boolean): boolean {
  return !strict && (latch === 'latched' || latch === 'unknown')
}
