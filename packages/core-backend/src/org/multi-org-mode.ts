/**
 * Multi-organization mode (ADR v5 A.2, C.0 shared module, MO-A2b).
 *
 * Two layers decide how the application behaves. The persisted switches in `org_isolation_rules` (MO-A1a, MO-A2a)
 * decide the database rules; this module decides the application's way of working:
 *
 * - STRICT = the environment switch `MULTI_ORG_ENABLED` is exactly `'true'` AND the seal constant
 *   `MULTI_ORG_ISOLATION_BUILD_COMPLETE` is true. The seal stays false until MO-S3 (the way AOI-10 seals attendance),
 *   so strict mode cannot be turned on in production before then. Anything else is COMPATIBILITY mode, which behaves
 *   as today. The switch is registered in the global flag manifest (scripts/ops/global-history-flag-manifest.mjs).
 * - The LATCH is the persisted `multi_org_data` switch. Once it is `latched` (isolation enforced while two or more
 *   organizations exist), a process that is not strict must not serve business data, take realtime work or consume
 *   jobs: it would read and write without an organization predicate. Turning the environment switch off can stop the
 *   service; it can never reopen global reads (B.1 "闩"). The latch is read fail-closed: a database where the
 *   registry exists but the latch row (or the switch table) is missing counts as latched. A read that cannot reach the
 *   database at all is `unreachable`: at startup such a process is fenced as well (it cannot tell that the latch is
 *   not down), and its first successful read decides (multi-org-fence.ts re-reads every few seconds).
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

/**
 * The environment switch, exactly `'true'` (no trim, no case folding), read on every call. On its own it makes nothing
 * strict (the seal decides that); it is also what the platform's one-way registry command requires (admin-orgs.ts).
 */
export function isMultiOrgEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MULTI_ORG_ENABLED === 'true'
}

/** STRICT: the switch is exactly 'true' and the build is sealed (or a test factory says so). */
export function isMultiOrgStrict(env: NodeJS.ProcessEnv = process.env, options: MultiOrgModeOptions = {}): boolean {
  const sealed = options.buildCompleteOverride === undefined ? MULTI_ORG_ISOLATION_BUILD_COMPLETE : options.buildCompleteOverride === true
  return isMultiOrgEnabled(env) && sealed
}

/**
 * The mode of one request. The server records its own (switch, seal and any override its factory was given) on every
 * request before anything else reads it; a symbol key is out of reach of anything a request brings. A request that no
 * server marked (a router mounted on its own) answers from the process's switch and seal.
 */
const REQUEST_STRICT = Symbol('multiOrgStrict')

export function markRequestStrict(req: object, strict: boolean): void {
  (req as { [REQUEST_STRICT]?: boolean })[REQUEST_STRICT] = strict
}

export function isRequestStrict(req: object): boolean {
  return (req as { [REQUEST_STRICT]?: boolean })[REQUEST_STRICT] ?? isMultiOrgStrict()
}

/**
 * The mode of one request inside a router that takes options. A router given its own override answers from it (tests
 * that mount a router alone). Mounted in a server it is given none, and the request carries the server's mode, the one
 * every other surface reads; a request no server marked answers from the process's switch and seal.
 */
export function isRouterRequestStrict(req: object, options: MultiOrgModeOptions = {}): boolean {
  return options.buildCompleteOverride === undefined ? isRequestStrict(req) : isMultiOrgStrict(process.env, options)
}

/**
 * The persisted latch as this process reads it.
 * - `not_installed`: the registry does not exist yet (an image that runs before the MO-A2a migration); nothing can be
 *   latched there.
 * - `absent` / `latched`: the row's mode.
 * - `unknown`: the registry exists but the row or the switch table is missing. Treated as latched (fail closed).
 * - `unreachable`: the read failed although a database is configured. Fences a process that is starting (it cannot
 *   tell the latch is not down); a running process keeps its state until a read succeeds.
 * - `no_database`: the read failed and no database is configured at all (unit tests, an image started without one):
 *   there is no data such a process could serve, so nothing to fence. Decided by the server's default reader.
 */
export type MultiOrgLatch = 'not_installed' | 'absent' | 'latched' | 'unknown' | 'unreachable' | 'no_database'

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

/**
 * At startup a process that is not strict is fenced as well when it cannot read the latch (round 6 A2B-1b): it would
 * otherwise start every consumer and serve every endpoint on a database whose latch may be down. Its first successful
 * read decides (multi-org-fence.ts).
 */
export function isFencedAtStartup(latch: MultiOrgLatch, strict: boolean): boolean {
  return isFencedByLatch(latch, strict) || (!strict && latch === 'unreachable')
}
